// Tests for space weather, roving, bands, heat and the new endpoints. Offline: fetch is mocked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fetchSnapshot, collectSpaceWeather, parseHamqslUpdated, wxBetween, gfz } from './spacewx.js';
import { detectRoving, detectAll, buildSites, haversineKm, ROVE } from './public/roving.js';
import { bandOf, countByBand } from './public/bands.js';
import { heatFromRows, roverCandidates, createSource } from './public/source.js';
import { exportDays } from './export.js';

const NOW = Date.UTC(2026, 11, 16, 12, 30) / 1000;
const iso = (s) => new Date(s * 1000).toISOString().slice(0, 19);
const ok = (body, text) => ({ ok: true, status: 200, json: async () => body, text: async () => text ?? JSON.stringify(body) });
const bad = (status = 503) => ({ ok: false, status, json: async () => ({}), text: async () => '' });

// ---------- providers ----------
const swpcFixtures = (over = {}) => ({
  'planetary_k_index_1m': [{ time_tag: iso(NOW - 60), kp_index: 1, estimated_kp: 1.33, kp: '1Z' }],
  'noaa-planetary-k-index': [{ time_tag: iso(NOW - 3600), Kp: 1, a_running: 4, station_count: 8 }],
  '10cm-flux': [{ flux: 93, time_tag: iso(NOW - 3600) }],
  'solar-wind-speed': [{ proton_speed: 369, time_tag: iso(NOW - 120) + 'Z' }],
  'solar-wind-mag-field': [{ bt: 6, bz_gsm: -2, time_tag: iso(NOW - 120) + 'Z' }],
  'xrays-6-hour': [
    { time_tag: iso(NOW - 60), energy: '0.05-0.4nm', flux: 1e-9 },
    { time_tag: iso(NOW - 60), energy: '0.1-0.8nm', flux: 2.5e-6 },
  ],
  ...over,
});
const hamqslXml = (updated = '16 Dec 2026 1221 GMT') => `<solar><solardata><updated>${updated}</updated>
<solarflux>101</solarflux><aindex>6</aindex><kindex>2</kindex><xray>B2.5</xray><solarwind>410.2</solarwind>
<magneticfield>-1.4</magneticfield></solardata></solar>`;

function mockFetch({ swpc = swpcFixtures(), hamqsl = hamqslXml(), gfzData = null, fail = [] } = {}) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    if (url.includes('swpc.noaa.gov')) {
      const key = Object.keys(swpc).find((k) => url.includes(k));
      return fail.includes('swpc') || !key ? bad() : ok(swpc[key]);
    }
    if (url.includes('hamqsl')) return fail.includes('hamqsl') ? bad() : ok(null, hamqsl);
    if (url.includes('kp.gfz.de')) {
      if (fail.includes('gfz') || !gfzData) return bad();
      const index = new URL(url).searchParams.get('index');
      return ok({ datetime: gfzData.datetime, [index]: gfzData[index] });
    }
    return bad(404);
  };
  fn.calls = calls;
  return fn;
}

{
  // main source alone is enough and the backups are never contacted
  const f = mockFetch();
  const s = await fetchSnapshot(f, NOW);
  assert.equal(s.source, 'swpc');
  assert.equal(s.values.kp, 1.33);
  assert.equal(s.values.a_index, 4);
  assert.equal(s.values.sfi, 93);
  assert.equal(s.values.wind_speed, 369);
  assert.equal(s.values.bz, -2);
  assert.equal(s.values.xray, 2.5e-6);
  assert.ok(!f.calls.some((u) => u.includes('hamqsl') || u.includes('gfz')));
}
{
  // main down: HamQSL fills everything
  const s = await fetchSnapshot(mockFetch({ fail: ['swpc'] }), NOW);
  assert.equal(s.source, 'hamqsl');
  assert.equal(s.values.kp, 2);
  assert.equal(s.values.sfi, 101);
  assert.equal(s.values.bz, -1.4);
  assert.ok(Math.abs(s.values.xray - 2.5e-7) < 1e-12, `xray ${s.values.xray}`);
  assert.ok(s.errors.length > 0);
}
{
  // main and first backup down: GFZ supplies kp, a and sfi only; no other field is invented
  const t = (h) => iso(NOW - h * 3600) + 'Z';
  const gfzData = { datetime: [t(6), t(3)], Kp: [2.0, 3.0], Ap: [-1, 12], Fobs: [90, 95] };
  const s = await fetchSnapshot(mockFetch({ fail: ['swpc', 'hamqsl'], gfzData }), NOW);
  assert.equal(s.source, 'gfz');
  assert.equal(s.values.kp, 3);
  assert.equal(s.values.a_index, 12, '-1 is "missing" so the latest valid Ap is used');
  assert.equal(s.values.sfi, 95);
  assert.equal(s.values.wind_speed, undefined);
}
{
  // field-level fallback: only one SWPC field broken, only that field comes from the backup
  const s = await fetchSnapshot(mockFetch({ swpc: swpcFixtures({ 'solar-wind-speed': undefined }) }), NOW);
  assert.equal(s.values.wind_speed, 410.2);
  assert.equal(s.values.kp, 1.33, 'kp still from the main source');
  assert.equal(s.source, 'swpc+hamqsl');
}
{
  // stale data is rejected, not shown as current
  const old = swpcFixtures({ 'planetary_k_index_1m': [{ time_tag: iso(NOW - 8 * 3600), estimated_kp: 7 }] });
  const s = await fetchSnapshot(mockFetch({ swpc: old, hamqsl: hamqslXml('16 Dec 2026 1221 GMT') }), NOW);
  assert.equal(s.values.kp, 2, 'stale SWPC kp replaced by the backup');
  // a backup that is itself stale gives nothing
  const s2 = await fetchSnapshot(mockFetch({ swpc: old, hamqsl: hamqslXml('10 Dec 2026 1221 GMT') }), NOW);
  assert.equal(s2.values.kp, undefined);
  // a timestamp from the future is rejected
  const fut = swpcFixtures({ '10cm-flux': [{ flux: 999, time_tag: iso(NOW + 7200) }] });
  const s3 = await fetchSnapshot(mockFetch({ swpc: fut, fail: ['hamqsl'] }), NOW);
  assert.equal(s3.values.sfi, undefined);
}
{
  // old array-of-arrays format still parses
  const legacy = swpcFixtures({ '10cm-flux': [['flux', 'time_tag'], [88, iso(NOW - 60)]] });
  const s = await fetchSnapshot(mockFetch({ swpc: legacy }), NOW);
  assert.equal(s.values.sfi, 88);
}
assert.equal(parseHamqslUpdated('16 Dec 2026 1221 GMT'), Date.UTC(2026, 11, 16, 12, 21) / 1000);
assert.equal(parseHamqslUpdated('garbage'), null);

// ---------- storing ----------
{
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE space_wx (ts INTEGER PRIMARY KEY, kp REAL, a_index REAL, sfi REAL, wind_speed REAL, bz REAL, xray REAL, source TEXT)');
  const r = await collectSpaceWeather(db, mockFetch(), NOW);
  assert.equal(r.stored, true);
  const rows = wxBetween(db, NOW - 10, NOW + 10);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kp, 1.33);
  assert.equal(rows[0].source, 'swpc');
  const none = await collectSpaceWeather(db, mockFetch({ fail: ['swpc', 'hamqsl', 'gfz'] }), NOW + 900);
  assert.equal(none.stored, false);
  assert.match(none.error, /swpc/);
  assert.equal(wxBetween(db, 0, NOW + 5000).length, 1, 'nothing stored when every provider fails');
  const bogus = await gfz(async () => ok({ nothing: 1 }), NOW);
  assert.equal(Object.keys(bogus.fields).length, 0, 'unexpected GFZ shape yields errors, not garbage');
}

// ---------- roving ----------
const T0 = Date.UTC(2026, 11, 16, 14, 0) / 1000;
const sp = (activator, ref, minutes, lat, lon, extra = {}) =>
  ({ spot_id: `${activator}${ref}${minutes}`, source: 'pota', activator, ref, spot_time: T0 + minutes * 60, lat, lon, ...extra });
// Two parks about 30 km apart (Boston-ish area)
const A = [42.36, -71.06], B = [42.60, -71.20], FAR = [34.05, -118.24];
assert.ok(Math.abs(haversineKm({ lat: 0, lon: 0 }, { lat: 0, lon: 1 }) - 111.2) < 0.5);
{
  // one park, many spots: not roving
  const r = detectRoving([sp('W1A', 'K-1', 0, ...A), sp('W1A', 'K-1', 30, ...A), sp('W1A', 'K-1', 90, ...A)]);
  assert.equal(r.rove, false);
  assert.equal(r.sites.length, 1);
}
{
  // two parks an hour apart: roving
  const r = detectRoving([sp('W1A', 'K-1', 0, ...A), sp('W1A', 'K-2', 60, ...B)]);
  assert.equal(r.rove, true);
  assert.deepEqual(r.sites.map((s) => s.refs[0]), ['K-1', 'K-2']);
}
{
  // two-fer: two refs spotted within 10 minutes is ONE site
  const r = detectRoving([sp('W1A', 'K-1', 0, ...A), sp('W1A', 'K-2', 5, ...A)]);
  assert.equal(r.rove, false);
  assert.equal(r.sites[0].multi, true);
  // exactly at the threshold counts as travel
  const r2 = detectRoving([sp('W1A', 'K-1', 0, ...A), sp('W1A', 'K-2', 10, 42.37, -71.07)]);
  assert.equal(r2.rove, true);
}
{
  // returning to an earlier park after another one is a new site
  const r = detectRoving([sp('W1A', 'K-1', 0, ...A), sp('W1A', 'K-2', 60, ...B), sp('W1A', 'K-1', 180, ...A)]);
  assert.equal(r.sites.length, 3);
}
{
  // impossible speed (Boston then Los Angeles 30 min later): conflict, not a rove
  const r = detectRoving([sp('CLUB', 'K-1', 0, ...A), sp('CLUB', 'K-9', 30, ...FAR)]);
  assert.equal(r.rove, false);
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.sites.length, 1);
  assert.deepEqual(r.sites[0].refs, ['K-9'], 'session restarts at the later site');
  // the same trip over two days is plausible
  const ok2 = detectRoving([sp('W1A', 'K-1', 0, ...A), sp('W1A', 'K-9', 9 * 60, ...FAR)]);
  assert.equal(ok2.conflicts.length, 1, '4,200 km in 9 h is still above 150 km/h');
}
{
  // long gap starts a new session (yesterday's park is not part of today's rove)
  const r = detectRoving([sp('W1A', 'K-1', 0, ...A), sp('W1A', 'K-2', 11 * 60, ...B)]);
  assert.equal(r.rove, false);
  // missing coordinates: speed check skipped, still a rove
  const r2 = detectRoving([sp('W1A', 'K-1', 0, null, null), sp('W1A', 'K-2', 60, ...B)]);
  assert.equal(r2.rove, true);
}
{
  // scrubbing: only spots up to t count
  const spots = [sp('W1A', 'K-1', 0, ...A), sp('W1A', 'K-2', 60, ...B)];
  assert.equal(detectRoving(spots, T0 + 30 * 60).rove, false);
  assert.equal(detectRoving(spots, T0 + 61 * 60).rove, true);
  // unordered input is fine
  assert.equal(detectRoving([...spots].reverse()).rove, true);
  const all = detectAll([...spots, sp('N1X', 'K-5', 0, ...A)]);
  assert.deepEqual([...all.keys()], ['W1A']);
  assert.equal(buildSites([]).length, 0);
  assert.equal(ROVE.MIN_TRAVEL_GAP_S, 600);
}

// ---------- bands ----------
assert.equal(bandOf(14074), '20m');
assert.equal(bandOf(7200), '40m');
assert.equal(bandOf(146520), '2m');
assert.equal(bandOf(50313), '6m');
assert.equal(bandOf(1500), 'other');
assert.equal(bandOf(null), null);
assert.equal(bandOf('abc'), null);
{
  const rows = [
    { freq_khz: 7200, source: 'pota' }, { freq_khz: 7100, source: 'sota' }, { freq_khz: 14250, source: 'pota' },
    { freq_khz: null, source: 'pota' }, { freq_khz: 999, source: 'pota' },
  ];
  assert.deepEqual(countByBand(rows).map((r) => [r.band, r.total, r.pota, r.sota]),
    [['40m', 2, 1, 1], ['20m', 1, 1, 0], ['other', 1, 1, 0]]);
}

// ---------- heat (activations, not spots) ----------
{
  const rows = [
    sp('W1A', 'K-1', 0, ...A), sp('W1A', 'K-1', 30, ...A), sp('W1A', 'K-1', 60, ...A), // one activation
    sp('W1B', 'K-1', 10, ...A),                                                         // second
    sp('W1A', 'K-1', 24 * 60 + 5, ...A),                                                // next day: third
    sp('W1C', 'K-2', 20, ...B), sp('W1D', 'K-3', 20, null, null),                       // no position: ignored
  ];
  const h = heatFromRows(rows, T0 - 3600, T0 + 3 * 86400);
  assert.deepEqual(h.map((x) => [x.ref, x.n]), [['K-1', 3], ['K-2', 1]]);
  assert.equal(heatFromRows(rows, T0 - 3600, T0 + 3600).find((x) => x.ref === 'K-1').n, 2, 'range limits the days counted');
  const c = roverCandidates([...rows, sp('W1A', 'K-2', 100, ...B)], T0 - 86400, T0 + 86400);
  assert.ok(c.every((r) => r.activator === 'W1A'), 'only multi-reference activators are candidates');
}

// ---------- export + static source ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spots-feat-'));
const mkDb = (file) => {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE spots (source TEXT, spot_id TEXT, activator TEXT, ref TEXT, ref_name TEXT, freq_khz REAL, mode TEXT,
    spot_time INTEGER, spotter TEXT, comments TEXT, lat REAL, lon REAL, grid TEXT, raw TEXT, PRIMARY KEY (source, spot_id));
    CREATE TABLE space_wx (ts INTEGER PRIMARY KEY, kp REAL, a_index REAL, sfi REAL, wind_speed REAL, bz REAL, xray REAL, source TEXT);`);
  return db;
};
{
  const db = mkDb(path.join(tmp, 'a.db'));
  const ins = db.prepare('INSERT INTO space_wx VALUES (?,?,?,?,?,?,?,?)');
  ins.run(NOW - 900, 2, 5, 90, 400, -1, 1e-6, 'swpc');
  ins.run(NOW, 3, 5, 90, null, null, 2e-6, 'swpc+hamqsl');
  db.prepare(`INSERT INTO spots (source, spot_id, activator, ref, spot_time, freq_khz, lat, lon) VALUES ('pota','1','W1A','K-1',?,7200,42,-71)`).run(NOW - 100);
  const out = path.join(tmp, 'out');
  const r = exportDays(db, out, { all: true, now: NOW });
  assert.deepEqual(r.wxWritten, ['2026-12-16']);
  const idx = JSON.parse(fs.readFileSync(path.join(out, 'index.json'), 'utf8'));
  assert.equal(idx.wx.length, 1);
  assert.equal(idx.wx[0].count, 2);
  const lines = fs.readFileSync(path.join(out, 'wx/2026/12/2026-12-16.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines[1].wind_speed, undefined, 'null fields are left out');
  assert.equal(lines[1].source, 'swpc+hamqsl');
  assert.equal(exportDays(db, out, { all: true, now: NOW }).wxWritten.length, 0, 're-export changes nothing');
  assert.equal(exportDays(db, out, { all: true, now: NOW }).indexChanged, false);

  // static source reads it back through plain fetch of files
  const files = (u) => {
    const f = path.join(out, u.replace(/^data\//, ''));
    return fs.existsSync(f) ? ok(null, fs.readFileSync(f, 'utf8')) : bad(404);
  };
  const json = async (u) => JSON.parse(fs.readFileSync(path.join(out, u.replace(/^data\//, '')), 'utf8'));
  const fetchFn = async (u) => (u === 'api/range' ? bad(404) : u.endsWith('.json') ? { ...ok(await json(u)) } : files(u));
  const src = await createSource(fetchFn);
  assert.equal(src.mode, 'static');
  const wx = await src.wx(NOW - 3600, NOW);
  assert.equal(wx.length, 2);
  assert.equal(wx[0].kp, 2);
  assert.equal((await src.heat(NOW - 3600, NOW + 60)).length, 1);
  assert.deepEqual(await src.rovers(NOW), []);
}

// ---------- the real server ----------
{
  const dbFile = path.join(tmp, 'live.db');
  const db = mkDb(dbFile);
  db.exec('PRAGMA journal_mode=WAL');
  const ins = db.prepare(`INSERT INTO spots (source, spot_id, activator, ref, spot_time, freq_khz, lat, lon) VALUES (?,?,?,?,?,?,?,?)`);
  ins.run('pota', '1', 'W1A', 'K-1', NOW - 7200, 7200, ...A);
  ins.run('pota', '2', 'W1A', 'K-2', NOW - 3600, 14250, ...B);
  ins.run('pota', '3', 'W1A', 'K-2', NOW - 3000, 14250, ...B);
  ins.run('pota', '4', 'N1X', 'K-1', NOW - 1000, 7200, ...A);
  db.prepare('INSERT INTO space_wx VALUES (?,?,?,?,?,?,?,?)').run(NOW - 60, 2, 4, 90, 400, -1, 1e-6, 'swpc');
  const port = 34000 + Math.floor(Math.random() * 2000);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js', '--port', String(port), '--db', dbFile], { stdio: 'ignore' });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(`http://127.0.0.1:${port}/api/range`)).ok; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(up, 'server did not start');
    const get = async (p) => (await fetch(`http://127.0.0.1:${port}${p}`)).json();
    const wx = await get(`/api/wx?from=${NOW - 600}&to=${NOW}`);
    assert.equal(wx.length, 1);
    assert.equal(wx[0].bz, -1);
    const rov = await get(`/api/rovers?t=${NOW}`);
    assert.deepEqual([...new Set(rov.map((r) => r.activator))], ['W1A'], 'N1X was at one reference only');
    assert.equal(detectRoving(rov, NOW).rove, true);
    const heat = await get(`/api/heat?from=${NOW - 86400}&to=${NOW + 1}`);
    assert.deepEqual(heat.map((h) => [h.ref, h.n]).sort(), [['K-1', 2], ['K-2', 1]]);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/heat?from=x&to=y`)).status, 400);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/wx`)).status, 400);
  } finally { child.kill(); }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log('all feature tests passed');
