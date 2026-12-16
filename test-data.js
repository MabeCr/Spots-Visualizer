// Tests for the archive pipeline: export.js, the static data source, and deploy/sync-data.sh.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from './poller.js';
import { exportDays, toLine, dayPath } from './export.js';
import { createSource, latestPerActivator, parseJsonl } from './public/source.js';
import { projectDir } from './paths.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spotscrub-data-'));
const utc = (s) => Date.parse(s) / 1000;
const insert = (db) => {
  const st = db.prepare(`INSERT OR IGNORE INTO spots
    (source,spot_id,activator,ref,ref_name,freq_khz,mode,spot_time,spotter,comments,lat,lon,fetched_at,raw)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  return (source, id, act, time, extra = {}) => st.run(source, String(id), act, extra.ref ?? 'US-1', null,
    extra.freq ?? 14000, extra.mode ?? 'CW', utc(time), null, extra.comments ?? null, extra.lat ?? 40, extra.lon ?? -70, 1, '{"big":"raw"}');
};

// ---------- export ----------
{
  const db = openDb(':memory:');
  const add = insert(db);
  add('pota', 2, 'W1AW', '2026-12-10T23:59:59Z');
  add('pota', 1, 'K1ABC', '2026-12-11T00:00:00Z', { comments: 'hello' });
  add('sota', 5, 'N0CALL', '2026-12-11T12:00:00Z', { ref: 'W7W/LC-001' });
  add('pota', 3, 'K1ABC', '2026-12-12T08:30:00Z');
  const out = path.join(tmp, 'export');

  const r1 = exportDays(db, out, { all: true });
  assert.deepEqual(r1.written, ['2026-12-10', '2026-12-11', '2026-12-12']);
  const d11 = fs.readFileSync(path.join(out, dayPath('2026-12-11')), 'utf8');
  assert.equal(dayPath('2026-12-11'), '2026/12/2026-12-11.jsonl');
  const rows11 = parseJsonl(d11);
  assert.deepEqual(rows11.map((r) => r.activator), ['K1ABC', 'N0CALL'], 'sorted by time; midnight spot lands on the new day');
  assert.equal('raw' in rows11[0], false);
  assert.equal('fetched_at' in rows11[0], false);
  assert.equal('ref_name' in rows11[0], false, 'null fields are left out');
  assert.equal(rows11[0].comments, 'hello');
  const index = JSON.parse(fs.readFileSync(path.join(out, 'index.json'), 'utf8'));
  assert.deepEqual(index.days.map((d) => [d.date, d.count]), [['2026-12-10', 1], ['2026-12-11', 2], ['2026-12-12', 1]]);
  assert.equal(index.days[1].first, utc('2026-12-11T00:00:00Z'));
  assert.equal(index.days[1].last, utc('2026-12-11T12:00:00Z'));

  // a second run changes nothing, so git would see no diff
  const r2 = exportDays(db, out, { all: true });
  assert.deepEqual(r2.written, []);
  assert.equal(r2.indexChanged, false);

  // a new spot at the end of a day only appends lines to that day's file
  const before = fs.readFileSync(path.join(out, dayPath('2026-12-12')), 'utf8');
  add('pota', 4, 'K9XYZ', '2026-12-12T09:00:00Z');
  const r3 = exportDays(db, out, { days: 1, now: utc('2026-12-12T10:00:00Z') });
  assert.deepEqual(r3.written, ['2026-12-12']);
  assert.ok(fs.readFileSync(path.join(out, dayPath('2026-12-12')), 'utf8').startsWith(before), 'append-only');

  // days that are gone from the database stay in the index and on disk
  db.exec("DELETE FROM spots WHERE spot_time < " + utc('2026-12-12T00:00:00Z'));
  exportDays(db, out, { days: 1, now: utc('2026-12-12T10:00:00Z') });
  const idx2 = JSON.parse(fs.readFileSync(path.join(out, 'index.json'), 'utf8'));
  assert.equal(idx2.days.length, 3);
  assert.ok(fs.existsSync(path.join(out, dayPath('2026-12-10'))));

  assert.equal(toLine({ source: 'pota', spot_id: '1', lat: 0, comments: '', mode: null }), '{"source":"pota","spot_id":"1","lat":0}');
}

// ---------- static data source ----------
{
  const day = (date, rows) => rows.map((r) => JSON.stringify({ source: 'pota', ...r })).join('\n') + '\n';
  const files = {
    'data/index.json': JSON.stringify({ version: 1, days: [
      { date: '2026-12-11', count: 2, first: utc('2026-12-11T22:00:00Z'), last: utc('2026-12-11T23:50:00Z'), path: '2026/12/2026-12-11.jsonl' },
      { date: '2026-12-12', count: 3, first: utc('2026-12-12T00:10:00Z'), last: utc('2026-12-12T01:00:00Z'), path: '2026/12/2026-12-12.jsonl' },
    ] }),
    'data/2026/12/2026-12-11.jsonl': day('', [
      { spot_id: '1', activator: 'K1ABC', spot_time: utc('2026-12-11T22:00:00Z') },
      { spot_id: '2', activator: 'K1ABC', spot_time: utc('2026-12-11T23:50:00Z') }]),
    'data/2026/12/2026-12-12.jsonl': day('', [
      { spot_id: '3', activator: 'K1ABC', spot_time: utc('2026-12-12T00:10:00Z') },
      { spot_id: '4', activator: 'W1AW', spot_time: utc('2026-12-12T00:20:00Z') },
      { spot_id: '5', activator: 'N0CALL', spot_time: utc('2026-12-12T01:00:00Z') }]),
  };
  const calls = [];
  const staticFetch = async (url) => {
    calls.push(url);
    if (url in files) return { ok: true, status: 200, headers: { get: () => 'text/plain' }, json: async () => JSON.parse(files[url]), text: async () => files[url] };
    return { ok: false, status: 404, headers: { get: () => 'text/html' }, json: async () => { throw new Error('not json'); }, text: async () => 'nope' };
  };
  const src = await createSource(staticFetch);
  assert.equal(src.mode, 'static');
  assert.deepEqual(await src.range(), { min: utc('2026-12-11T22:00:00Z'), max: utc('2026-12-12T01:00:00Z') });

  // a 30-minute window just after midnight UTC reads across two day files
  const rows = await src.spots(utc('2026-12-12T00:20:00Z'), 30);
  assert.deepEqual(rows.map((r) => `${r.activator}@${r.spot_id}`), ['W1AW@4', 'K1ABC@3'], 'latest per activator, newest first');
  // the 23:50 spot is 30 min old at 00:20 on the dot, so it is excluded (window is open at the start)
  const later = await src.spots(utc('2026-12-12T00:10:00Z'), 30);
  assert.deepEqual(later.map((r) => r.spot_id), ['3']);
  const before = calls.length;
  await src.spots(utc('2026-12-12T00:10:00Z'), 30);
  assert.equal(calls.length, before, 'day files are cached after the first read');

  // an empty or missing archive is reported as empty, not as an error
  const empty = await createSource(async () => ({ ok: false, status: 404, headers: { get: () => '' }, json: async () => ({}), text: async () => '' }));
  assert.deepEqual(await empty.range(), { min: null, max: null });

  // server mode is chosen when api/range answers with JSON, even an empty archive
  const serverFetch = async (url) => url === 'api/range'
    ? { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ min: null, max: null }) }
    : { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => [{ spot_id: 'x' }] };
  const srv = await createSource(serverFetch);
  assert.equal(srv.mode, 'server');
  assert.deepEqual(await srv.spots(1, 30), [{ spot_id: 'x' }]);

  assert.deepEqual(latestPerActivator([], 0, 1), []);
}

// ---------- sync-data.sh against a real (local) git remote ----------
{
  // Dates relative to now: the script re-exports the last few days, so fixed dates would go stale.
  const Y = new Date(Date.now() - 86400e3).toISOString().slice(0, 10);
  const [Yy, Ym] = Y.split('-');
  const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  const git = (cwd, ...args) => run('git', args, { cwd });
  const remote = path.join(tmp, 'remote.git');
  assert.equal(run('git', ['init', '--bare', '-q', '-b', 'main', remote]).status, 0);

  const dbFile = path.join(tmp, 'sync.db');
  const db = openDb(dbFile);
  const add = insert(db);
  add('pota', 1, 'K1ABC', `${Y}T10:00:00Z`);
  add('sota', 2, 'N0CALL', `${Y}T11:00:00Z`, { ref: 'W7W/LC-001' });

  const env = { ...process.env, SPOTS_DB: dbFile, SPOTSCRUB_DATA_REMOTE: remote,
    SPOTSCRUB_DATA_DIR: path.join(tmp, 'clone'), NODE: process.execPath };
  const sync = () => run('bash', [path.join(projectDir, 'deploy/sync-data.sh')], { env });
  const remoteLog = () => git(remote, 'log', '--format=%s', 'data').stdout.trim().split('\n').filter(Boolean);

  // first run creates the orphan data branch and pushes everything
  let r = sync();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /pushed data/);
  assert.equal(remoteLog().length, 1);
  const files = git(remote, 'ls-tree', '-r', '--name-only', 'data').stdout.split('\n');
  assert.ok(files.includes('data/index.json'));
  assert.ok(files.includes(`data/${Yy}/${Ym}/${Y}.jsonl`));
  assert.ok(files.includes('README.md'));
  assert.equal(git(remote, 'rev-parse', '--verify', '--quiet', 'main').status, 1, 'main is not touched');

  // nothing changed: no new commit
  r = sync();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /nothing new/);
  assert.equal(remoteLog().length, 1);

  // a new spot makes exactly one new commit that adds a line to the day file
  add('pota', 3, 'W1AW', `${Y}T12:00:00Z`);
  r = sync();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(remoteLog().length, 2);
  const day = git(remote, 'show', `data:data/${Yy}/${Ym}/${Y}.jsonl`).stdout;
  assert.equal(parseJsonl(day).length, 3);

  // a commit made while the push fails goes out on the next run
  const brokenEnv = { ...env, SPOTSCRUB_DATA_REMOTE: remote };
  add('pota', 4, 'K9XYZ', `${Y}T13:00:00Z`);
  git(path.join(tmp, 'clone'), 'remote', 'set-url', '--push', 'origin', path.join(tmp, 'does-not-exist.git'));
  r = run('bash', [path.join(projectDir, 'deploy/sync-data.sh')], { env: brokenEnv });
  assert.notEqual(r.status, 0, 'a failed push is reported, not hidden');
  assert.equal(remoteLog().length, 2);
  git(path.join(tmp, 'clone'), 'remote', 'set-url', '--push', 'origin', remote);
  r = sync();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(remoteLog().length, 3, 'the commit left over from the failed push was sent');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('all data tests passed');
