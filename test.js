import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, pollOnce, parseUtc, parseCsvLine, ensureSummits, pruneRaw, checkArgs } from './poller.js';
import { resolveDbPath, projectDir } from './paths.js';

const pota = [
  { spotId: 1, activator: 'iu2uvq', frequency: '14028', mode: 'CW', reference: 'IT-1241',
    name: 'Test Park', spotTime: '2026-12-11T11:10:12', spotter: 'W1AW', comments: 'hi',
    invalid: null, grid6: 'JN45aa', latitude: 45.1, longitude: 9.2, locationDesc: 'IT-25' },
  { spotId: 2, activator: 'K1ABC', frequency: '7200', mode: 'SSB', reference: 'US-0001',
    spotTime: '2026-12-11T11:12:00', invalid: true }, // should be skipped
];
const sota = [
  { id: 99, timeStamp: '2026-12-11T11:11:30.5', activatorCallsign: 'w7xyz ', callsign: 'N0CALL',
    associationCode: 'W7W', summitCode: 'LC-001', frequency: '14.0625', mode: 'cw',
    summitDetails: 'Some Peak, 1500m, 4 points', comments: '' },
];

const summitsCsv = [
  'SOTA Summits List (Date=11/12/2026)',
  'SummitCode,AssociationName,RegionName,SummitName,AltM,AltFt,GridRef1,GridRef2,Longitude,Latitude,Points,BonusPoints,ValidFrom,ValidTo,ActivationCount,ActivationDate,ActivationCall',
  'W7W/LC-001,"USA, Washington",Cascades,"Some Peak, North",1500,4921,x,y,-121.2,47.5,4,0,01/01/2000,31/12/2099,3,01/01/2026,W7XYZ',
  'VK3/VN-001,Australia,Victoria,Mount Foo,1000,3281,x,y,146.5,-37.1,2,0,01/01/2000,31/12/2099,0,,',
  'XX/BAD-001,Nowhere,None,No Coords,1,1,x,y,,,1,0,01/01/2000,31/12/2099,0,,',
].join('\r\n');

let csvCalls = 0;
let sotaFeedCalls = 0;
let epochValue = '100';
const mockFetch = async (url) => {
  const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => String(body) });
  if (url.includes('pota.app')) return ok(pota);
  if (url.includes('summitslist.csv')) { csvCalls++; return ok(summitsCsv); }
  if (url.endsWith('/spots/epoch')) return ok(epochValue);
  if (url.includes('api-db2.sota.org.uk') && url.includes('/spots/')) { sotaFeedCalls++; return ok(sota); }
  return { ok: false, status: 404, json: async () => ({}) };
};

const db = openDb(':memory:');

assert.equal(parseUtc('2026-12-11T11:10:12'), Date.UTC(2026, 11, 11, 11, 10, 12) / 1000);
assert.equal(parseUtc('2026-12-11T11:10:12Z'), parseUtc('2026-12-11T11:10:12'));

const r1 = await pollOnce(db, mockFetch);
assert.deepEqual(r1.pota, { seen: 2, added: 1 });
assert.deepEqual(r1.sota, { seen: 1, added: 1 });

const r2 = await pollOnce(db, mockFetch); // same feeds again: nothing new
assert.equal(r2.pota.added, 0);
assert.equal(r2.sota.added, 0);
assert.equal(csvCalls, 1, 'summit list downloaded once, then reused');
assert.equal(r1.summits.loaded, 2, 'row without coordinates is skipped');
assert.deepEqual(parseCsvLine('a,"b, c","d ""q"""'), ['a', 'b, c', 'd "q"']);

const rows = db.prepare('SELECT * FROM spots ORDER BY spot_time').all();
assert.equal(rows.length, 2);
assert.equal(rows[0].activator, 'IU2UVQ');
assert.equal(rows[0].freq_khz, 14028);
assert.equal(rows[1].activator, 'W7XYZ');
assert.equal(rows[1].freq_khz, 14062.5);
assert.equal(rows[1].ref, 'W7W/LC-001');
assert.equal(rows[1].lat, 47.5);

// unchanged epoch: the SOTA feed is not fetched again
assert.equal(sotaFeedCalls, 1);
assert.equal(r2.sota.unchanged, true);
epochValue = '101';
await pollOnce(db, mockFetch);
assert.equal(sotaFeedCalls, 2, 'new epoch triggers a fetch');

// a SOTA spot with no id still gets a stable id and is not duplicated
sota.push({ id: null, timeStamp: '2026-12-11T11:20:00', activatorCallsign: 'VK3ABC',
  associationCode: 'VK3', summitCode: 'VN-001', frequency: '7.032', mode: 'CW' });
epochValue = '102';
await pollOnce(db, mockFetch);
epochValue = '103';
await pollOnce(db, mockFetch);
assert.equal(db.prepare("SELECT COUNT(*) c FROM spots WHERE activator='VK3ABC'").get().c, 1);

// the deprecation notice must surface as an error, not as data
const dep = [{ id: null, timeStamp: '2026-12-11T21:39:31', associationCode: 'DEPRECATED',
  summitCode: 'DEPRECATED', activatorCallsign: 'DEPRECATED', frequency: '', mode: '' }];
const db2 = openDb(':memory:');
const rd = await pollOnce(db2, async (u) =>
  u.includes('api-db2.sota') && u.includes('/spots/') && !u.endsWith('epoch')
    ? { ok: true, status: 200, json: async () => dep, text: async () => '1' }
    : mockFetch(u));
assert.match(rd.sota.error, /deprecated/);
assert.equal(db2.prepare("SELECT COUNT(*) c FROM spots WHERE source='sota'").get().c, 0);

// spots stored earlier without coordinates get backfilled when the summit list loads
const db3 = openDb(':memory:');
db3.prepare(`INSERT INTO spots (source,spot_id,activator,ref,spot_time,fetched_at)
             VALUES ('sota','old','W7OLD','W7W/LC-001',1,1)`).run();
await ensureSummits(db3, mockFetch);
assert.equal(db3.prepare("SELECT lat FROM spots WHERE spot_id='old'").get().lat, 47.5);

// if the summit list cannot be fetched, SOTA spots are still stored (without positions)
const db4 = openDb(':memory:');
const r4 = await pollOnce(db4, async (u) =>
  u.includes('summitslist') ? { ok: false, status: 500 } : mockFetch(u));
assert.match(r4.summits.error, /500/);
assert.equal(r4.sota.added, sota.length); // every SOTA fixture spot stored despite the summit failure
assert.equal(db4.prepare("SELECT COUNT(*) c FROM spots WHERE source='sota' AND lat IS NOT NULL").get().c, 0);

// a feed that errors must not stop the other
const r3 = await pollOnce(db, async (u) =>
  u.includes('pota.app') ? { ok: false, status: 503 } : mockFetch(u));
assert.match(r3.pota.error, /503/);
assert.equal(r3.sota.error, undefined);

// ---------- raw JSON pruning ----------
const dbp = openDb(':memory:');
const insP = dbp.prepare(`INSERT INTO spots (source,spot_id,activator,spot_time,fetched_at,raw)
                          VALUES ('pota',?,'K1ABC',1,?,'{"x":1}')`);
const nowP = 1_800_000_000;
insP.run('old', nowP - 40 * 86400);
insP.run('new', nowP - 2 * 86400);
assert.equal(pruneRaw(dbp, 30, nowP), 1);
assert.equal(dbp.prepare("SELECT raw FROM spots WHERE spot_id='old'").get().raw, null);
assert.equal(dbp.prepare("SELECT raw FROM spots WHERE spot_id='new'").get().raw, '{"x":1}');
assert.equal(pruneRaw(dbp, 30, nowP), 0, 'second run changes nothing');

// ---------- argument checking and database path ----------
assert.equal(checkArgs(['--keep-raw-days', '0']), null);
assert.match(checkArgs(['--keep-raw-days', '-1']), /keep-raw-days/);
assert.match(checkArgs(['--keep-raw-days']), /needs a value/);
assert.equal(resolveDbPath(undefined), path.join(projectDir, 'spots.db'), 'default is next to the code');
assert.equal(resolveDbPath('x.db'), path.resolve('x.db'), 'explicit paths are relative to the cwd');

// ---------- the server, run for real ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spotscrub-'));
const dbFile = path.join(tmp, 'spots.db');
const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js', '--port', '0', '--db', dbFile],
  { cwd: projectDir, stdio: ['ignore', 'pipe', 'inherit'] });
try {
  const base = await new Promise((resolve, reject) => {
    let buf = '';
    srv.stdout.on('data', (d) => { buf += d; const m = buf.match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    srv.on('exit', (c) => reject(new Error(`server exited early (${c})`)));
    setTimeout(() => reject(new Error('server did not start')), 8000);
  });
  const get = (p) => fetch(base + p);

  // starts fine with no database, and answers with empty data instead of crashing
  assert.deepEqual(await (await get('/api/range')).json(), { min: null, max: null });
  assert.deepEqual(await (await get('/api/spots?t=1000&window=30')).json(), []);

  // once the poller creates it, the same running server picks it up
  const dbs = openDb(dbFile);
  const nowS = Math.floor(Date.now() / 1000);
  dbs.prepare(`INSERT INTO spots (source,spot_id,activator,ref,spot_time,fetched_at,lat,lon,raw)
               VALUES ('pota','1','K1ABC','US-1',?,?,40,-70,'{"secret":1}')`).run(nowS, nowS);
  const range = await (await get('/api/range')).json();
  assert.equal(range.max, nowS);
  const rows = await (await get(`/api/spots?t=${nowS}&window=30`)).json();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].activator, 'K1ABC');
  assert.equal('raw' in rows[0], false, 'raw JSON is not sent to the browser');
  assert.equal((await get('/api/spots?t=abc')).status, 400);
  dbs.close();

  // static files: right content types, nothing outside public/
  assert.match((await get('/')).headers.get('content-type'), /text\/html/);
  assert.match((await get('/vendor/leaflet/leaflet.js')).headers.get('content-type'), /javascript/);
  assert.match((await get('/vendor/leaflet/leaflet.css')).headers.get('content-type'), /text\/css/);
  assert.equal((await get('/vendor/leaflet/images/layers.png')).headers.get('content-type'), 'image/png');
  assert.equal((await get('/nope.html')).status, 404);
  assert.equal((await get('/%2e%2e/package.json')).status, 404);
  assert.equal((await get('/..%2fpackage.json')).status, 404);
  assert.equal((await get('/vendor/')).status, 404, 'a directory is not a file');
  assert.equal((await fetch(base + '/', { method: 'POST' })).status, 405);
} finally {
  srv.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------- write load: transactions and pragmas ----------
{
  const dbw = openDb(':memory:');
  assert.equal(dbw.prepare('PRAGMA synchronous').get().synchronous, 1, 'synchronous=NORMAL');

  // a malformed item in a feed loses only itself, not the rest of the pass
  const odd = [null, { spotId: 7, activator: 'K7OK', frequency: '7100', mode: 'SSB', reference: 'US-7',
    spotTime: '2026-12-11T11:00:00', latitude: 1, longitude: 2 }, 'junk', 42];
  const fetchOdd = async (url) => {
    const ok = (b) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => b, text: async () => '' });
    return url.includes('pota.app') ? ok(odd) : ok([]);
  };
  const ro = await pollOnce(dbw, fetchOdd);
  assert.equal(ro.pota.added, 1);
  assert.equal(dbw.prepare("SELECT COUNT(*) c FROM spots WHERE activator='K7OK'").get().c, 1);
  dbw.exec('BEGIN'); dbw.exec('ROLLBACK'); // would throw if a pass left a transaction open

  // if storing fails part-way, nothing from that feed is half-written, and the next pass still works
  const dbf = openDb(':memory:');
  dbf.exec(`CREATE TRIGGER boom BEFORE INSERT ON spots WHEN NEW.spot_id = '9' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  const feedBoom = [1, 2, 9, 3].map((i) => ({ spotId: i, activator: 'K' + i, frequency: '7100', mode: 'CW',
    reference: 'US-1', spotTime: '2026-12-11T11:0' + i + ':00', latitude: 1, longitude: 2 }));
  const fetchBoom = async (url) => ({ ok: true, status: 200, headers: { get: () => 'application/json' },
    json: async () => (url.includes('pota.app') ? feedBoom : []), text: async () => '' });
  const rb = await pollOnce(dbf, fetchBoom);
  assert.match(rb.pota.error, /boom/);
  assert.equal(dbf.prepare('SELECT COUNT(*) c FROM spots').get().c, 0, 'rolled back, no partial pass');
  dbf.exec('DROP TRIGGER boom');
  assert.equal((await pollOnce(dbf, fetchBoom)).pota.added, 4, 'next pass recovers');
}

console.log('all tests passed');
