// Polls POTA and SOTA spot feeds and appends new spots to SQLite.
// Needs Node >= 22.13 (built-in fetch and node:sqlite, no npm install).
//
//   node poller.js                 loop forever, every 120 s
//   node poller.js --once          one pass, then exit
//   node poller.js --db my.db --interval 90
//   node poller.js --help          list all options

import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { resolveDbPath } from './paths.js';
import { collectSpaceWeather } from './spacewx.js';

const POTA_URL = 'https://api.pota.app/spot/activator';
// SOTA: how many recent spots to ask for each pass. Raise it if you poll slowly.
const SOTA_SPOTS = 50;
// The old api2.sota.org.uk host is deprecated; this is its replacement.
// Docs: https://api-db2.sota.org.uk/docs (read the terms of service there).
const SOTA_BASE = 'https://api-db2.sota.org.uk/api';
const SOTA_URL = `${SOTA_BASE}/spots/${SOTA_SPOTS}/all/all`;
const SOTA_EPOCH_URL = `${SOTA_BASE}/spots/epoch`; // cheap "has anything changed?" check
// SOTA publishes the full summit list daily as one CSV (~4 MB); we use it for coordinates.
const SOTA_SUMMITS_CSV = 'https://storage.sota.org.uk/summitslist.csv';
const SUMMITS_MAX_AGE_S = 7 * 24 * 3600;
const USER_AGENT = 'spotscrub/0.1 (personal spot archive)';

// ---------- database ----------

export function openDb(path = 'spots.db') {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    -- NORMAL is the usual pairing with WAL: far fewer fsyncs (kinder to an SD card). A power cut
    -- can lose the last few seconds of spots but cannot corrupt the database.
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS spots (
      source     TEXT NOT NULL,      -- 'pota' | 'sota'
      spot_id    TEXT NOT NULL,      -- id from the source feed
      activator  TEXT NOT NULL,
      ref        TEXT,               -- park (e.g. US-1234) or summit (e.g. W7W/LC-001)
      ref_name   TEXT,
      freq_khz   REAL,
      mode       TEXT,
      spot_time  INTEGER NOT NULL,   -- unix seconds, UTC
      spotter    TEXT,
      comments   TEXT,
      lat        REAL,
      lon        REAL,
      grid       TEXT,
      loc_desc   TEXT,
      fetched_at INTEGER NOT NULL,   -- when we first saw it
      raw        TEXT,               -- original JSON, in case we want more later
      PRIMARY KEY (source, spot_id)
    );
    CREATE INDEX IF NOT EXISTS spots_time ON spots (spot_time);
    CREATE INDEX IF NOT EXISTS spots_activator ON spots (activator, spot_time);
    CREATE TABLE IF NOT EXISTS summits (
      ref  TEXT PRIMARY KEY,
      lat  REAL,
      lon  REAL,
      name TEXT
    );
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS space_wx (
      ts         INTEGER PRIMARY KEY,  -- when we collected it (unix seconds, UTC)
      kp         REAL,                 -- planetary K (estimated, 0-9)
      a_index    REAL,                 -- planetary A
      sfi        REAL,                 -- 10.7 cm solar flux
      wind_speed REAL,                 -- solar wind speed, km/s
      bz         REAL,                 -- interplanetary magnetic field Bz, nT
      xray       REAL,                 -- GOES 0.1-0.8 nm flux, W/m^2
      source     TEXT                  -- which providers supplied it, e.g. 'swpc' or 'swpc+gfz'
    );
  `);
  return db;
}

// ---------- normalizing ----------

// Feeds give UTC timestamps, often without a trailing Z.
export function parseUtc(s) {
  if (!s) return null;
  const hasZone = /(Z|[+-]\d\d:?\d\d)$/.test(s);
  const t = Date.parse(hasZone ? s : s + 'Z');
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}

const num = (v) => {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

export function normalizePota(s) {
  const spot_time = parseUtc(s.spotTime);
  if (s.spotId == null || !s.activator || spot_time == null) return null;
  if (s.invalid) return null;
  return {
    source: 'pota',
    spot_id: String(s.spotId),
    activator: String(s.activator).toUpperCase(),
    ref: s.reference ?? null,
    ref_name: s.name ?? s.parkName ?? null,
    freq_khz: num(s.frequency), // POTA reports kHz
    mode: s.mode ?? null,
    spot_time,
    spotter: s.spotter ?? null,
    comments: s.comments ?? null,
    lat: num(s.latitude),
    lon: num(s.longitude),
    grid: s.grid6 || s.grid4 || null,
    loc_desc: s.locationDesc ?? null,
    raw: JSON.stringify(s),
  };
}

export function normalizeSota(s) {
  const spot_time = parseUtc(s.timeStamp);
  if (!s.activatorCallsign || s.associationCode === 'DEPRECATED' || !s.summitCode || spot_time == null) return null;
  const mhz = num(s.frequency); // SOTA reports MHz
  // New API: summitCode is the full ref (W0C/FR-216). Old API: separate associationCode + summitCode.
  const ref = s.associationCode ? `${s.associationCode}/${s.summitCode}` : String(s.summitCode);
  const lat = num(s.latitude), lon = num(s.longitude);
  // Use the feed's id when present; otherwise build a stable one from the spot's content.
  const spot_id = s.id != null
    ? String(s.id)
    : `${spot_time}-${s.activatorCallsign}-${ref}-${s.frequency}`;
  return {
    source: 'sota',
    spot_id,
    activator: String(s.activatorCallsign).toUpperCase().trim(),
    ref,
    ref_name: s.summitDetails ?? null,
    freq_khz: mhz == null ? null : Math.round(mhz * 1000 * 10) / 10,
    mode: s.mode ?? null,
    spot_time,
    spotter: s.callsign ?? null,
    comments: s.comments ?? null,
    lat, // new feed supplies these; otherwise filled from the summits cache
    lon,
    grid: null,
    loc_desc: s.associationCode ?? ref.split("/")[0],
    raw: JSON.stringify(s),
  };
}

// ---------- fetching ----------

async function getJson(url, fetchFn) {
  const res = await fetchFn(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

// Minimal CSV line splitter that handles quoted fields containing commas.
export function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

// Load the summit list into the summits table if it is empty or older than a week,
// then fill in coordinates for any stored SOTA spots that lack them.
export async function ensureSummits(db, fetchFn = fetch, now = Math.floor(Date.now() / 1000)) {
  const have = db.prepare('SELECT COUNT(*) c FROM summits').get().c;
  const last = Number(db.prepare("SELECT value FROM meta WHERE key='summits_loaded_at'").get()?.value ?? 0);
  if (have > 0 && now - last < SUMMITS_MAX_AGE_S) return { loaded: 0 };

  const res = await fetchFn(SOTA_SUMMITS_CSV, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${SOTA_SUMMITS_CSV}`);
  const lines = (await res.text()).split(/\r?\n/);

  // First line is a title ("SOTA Summits List (Date=...)"); find the real header by name.
  const h = lines.findIndex((l) => /summitcode/i.test(l));
  if (h < 0) throw new Error('summit CSV has no SummitCode header');
  const cols = parseCsvLine(lines[h]).map((c) => c.trim().toLowerCase());
  const iCode = cols.indexOf('summitcode');
  const iName = cols.indexOf('summitname');
  const iLat = cols.indexOf('latitude');
  const iLon = cols.indexOf('longitude');
  if (iCode < 0 || iLat < 0 || iLon < 0) throw new Error('summit CSV is missing expected columns');

  const ins = db.prepare('INSERT OR REPLACE INTO summits (ref, lat, lon, name) VALUES (?,?,?,?)');
  let loaded = 0;
  db.exec('BEGIN');
  try {
    for (let i = h + 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      const f = parseCsvLine(lines[i]);
      const lat = num(f[iLat]);
      const lon = num(f[iLon]);
      if (!f[iCode] || lat == null || lon == null) continue;
      ins.run(f[iCode].trim(), lat, lon, iName >= 0 ? f[iName] : null);
      loaded++;
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('summits_loaded_at', ?)").run(String(now));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  db.exec(`
    UPDATE spots
       SET lat = (SELECT lat FROM summits WHERE summits.ref = spots.ref),
           lon = (SELECT lon FROM summits WHERE summits.ref = spots.ref)
     WHERE source = 'sota' AND lat IS NULL
       AND ref IN (SELECT ref FROM summits)`);
  return { loaded };
}

function summitCoords(db, ref) {
  return db.prepare('SELECT lat, lon, name FROM summits WHERE ref = ?').get(ref)
    ?? { lat: null, lon: null, name: null };
}

// ---------- one pass ----------

// Last SOTA epoch seen, kept in memory per database handle.
const lastSotaEpoch = new WeakMap();

// Run fn inside one transaction: one commit (and one set of disk writes) per feed per pass,
// instead of one per spot. Never call this with an await inside fn.
function inTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}

const safely = (fn, item) => { try { return fn(item); } catch { return null; } };

export async function pollOnce(db, fetchFn = fetch) {
  const now = Math.floor(Date.now() / 1000);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO spots
      (source, spot_id, activator, ref, ref_name, freq_khz, mode, spot_time,
       spotter, comments, lat, lon, grid, loc_desc, fetched_at, raw)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const store = (r) => {
    const info = insert.run(
      r.source, r.spot_id, r.activator, r.ref, r.ref_name, r.freq_khz, r.mode,
      r.spot_time, r.spotter, r.comments, r.lat, r.lon, r.grid, r.loc_desc, now, r.raw);
    return Number(info.changes);
  };
  const result = {};

  try {
    const s = await ensureSummits(db, fetchFn, now);
    if (s.loaded) result.summits = s;
  } catch (e) {
    result.summits = { error: e.message }; // SOTA spots still get stored, just without positions
  }

  try {
    const feed = await getJson(POTA_URL, fetchFn);
    const added = inTransaction(db, () => {
      let n = 0;
      for (const s of feed) {
        const r = safely(normalizePota, s); // one malformed item must not lose the whole pass
        if (r) n += store(r);
      }
      return n;
    });
    result.pota = { seen: feed.length, added };
  } catch (e) {
    result.pota = { error: e.message };
  }

  try {
    // Ask the epoch endpoint first; skip the full fetch if nothing changed.
    let epoch = null;
    try {
      const res = await fetchFn(SOTA_EPOCH_URL, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(20_000) });
      if (res.ok) epoch = (await res.text()).trim();
    } catch { /* fall through to a normal fetch */ }
    if (epoch && epoch === lastSotaEpoch.get(db)) {
      result.sota = { seen: 0, added: 0, unchanged: true };
      return result;
    }

    const feed = await getJson(SOTA_URL, fetchFn);
    if (!Array.isArray(feed)) throw new Error('SOTA feed was not a list');
    if (feed.some((s) => s.associationCode === 'DEPRECATED')) {
      throw new Error('SOTA endpoint reports it is deprecated; check https://api-db2.sota.org.uk/docs');
    }
    const isKnown = db.prepare('SELECT 1 FROM spots WHERE source=? AND spot_id=?');
    const added = inTransaction(db, () => {
      let n = 0;
      for (const s of feed) {
        const r = safely(normalizeSota, s);
        if (!r) continue;
        if (isKnown.get(r.source, r.spot_id)) continue; // skip the summit lookup for spots we already have
        const c = summitCoords(db, r.ref);
        r.lat = c.lat;
        r.lon = c.lon;
        n += store(r);
      }
      return n;
    });
    result.sota = { seen: feed.length, added };
    if (epoch) lastSotaEpoch.set(db, epoch);
  } catch (e) {
    result.sota = { error: e.message };
  }
  return result;
}

// Clear the stored original JSON on spots first seen more than `days` days ago.
// The parsed columns stay. Freed space is reused by later rows, so the file stops growing
// from this source of data rather than shrinking.
export function pruneRaw(db, days, now = Math.floor(Date.now() / 1000)) {
  const info = db.prepare('UPDATE spots SET raw = NULL WHERE raw IS NOT NULL AND fetched_at < ?')
    .run(now - days * 86400);
  return Number(info.changes);
}

// ---------- main ----------

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const HELP = `spotscrub poller: archive POTA and SOTA spots into a SQLite database.

Usage:
  node poller.js [options]

Options:
  --once            Poll once, then exit (default: loop forever)
  --interval <sec>  Seconds between polls (default: 120, minimum: 60)
  --db <path>       SQLite database file (default: spots.db next to the code,
                    or the SPOTS_DB environment variable)
  --keep-raw-days <n>
                    Each spot stores its original JSON. After n days (default: 30)
                    that copy is cleared to keep the database small; the parsed
                    columns are kept forever. 0 keeps the raw JSON forever.
  --wx-interval <sec>
                    Seconds between space-weather collections (default: 900, minimum: 300)
  --no-wx           Do not collect space weather
  -h, --help        Show this help and exit
  -v, --version     Show the version and exit

Examples:
  node poller.js                       Poll every 2 minutes until Ctrl+C
  node poller.js --once                Single pass, handy for testing
  node poller.js --interval 300 --db archive.db

Related:
  node check.js                        Summarize what is in spots.db
  node server.js                       Browse the archive at http://localhost:3000

Needs Node 22.13 or newer. Add --disable-warning=ExperimentalWarning after
'node' to hide the node:sqlite warning.`;

const FLAGS_WITH_VALUE = new Set(['--db', '--interval', '--keep-raw-days', '--wx-interval']);
const FLAGS = new Set(['--once', '--no-wx', '--help', '-h', '--version', '-v']);

// Returns an error message for bad command-line input, or null when it is fine.
export function checkArgs(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (FLAGS_WITH_VALUE.has(a)) {
      const v = argv[i + 1];
      if (v == null || v.startsWith('--')) return `${a} needs a value`;
      if (a === '--interval' && !(Number(v) >= 60)) return '--interval must be a number of seconds, 60 or more (be polite to the feeds)';
      if (a === '--wx-interval' && !(Number(v) >= 300)) return '--wx-interval must be a number of seconds, 300 or more';
      if (a === '--keep-raw-days' && !(Number(v) >= 0)) return '--keep-raw-days must be a number of days, 0 or more (0 keeps the raw JSON forever)';
      i++;
    } else if (!FLAGS.has(a)) {
      return `unknown option: ${a}`;
    }
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) { console.log(HELP); return; }
  if (args.includes('--version') || args.includes('-v')) {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    console.log(pkg.version ?? 'unknown');
    return;
  }
  const problem = checkArgs(args);
  if (problem) { console.error(`poller: ${problem}\n\nRun 'node poller.js --help' for usage.`); process.exit(2); }
  const dbPath = resolveDbPath(arg('db'));
  const intervalS = Number(arg('interval', 120));
  const keepRawDays = Number(arg('keep-raw-days', 30));
  const wxEnabled = !process.argv.includes('--no-wx');
  const wxIntervalS = Number(arg('wx-interval', 900));
  const once = process.argv.includes('--once');
  const db = openDb(dbPath);

  const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z';
  const fmt = (name, r) => (r.error ? `${name}: ERROR ${r.error}` : `${name}: +${r.added}/${r.seen}`);

  let running = false; // a slow pass (say, the first summit-list download) must not overlap the next
  let lastPrune = 0;
  let lastWx = 0;
  const pass = async () => {
    if (running) { console.log(`${stamp()}  previous pass still running, skipping this one`); return; }
    running = true;
    try {
      const r = await pollOnce(db);
      console.log(`${stamp()}  ${fmt('pota', r.pota)}  ${fmt('sota', r.sota)}`);
      if (r.summits?.loaded) console.log(`${stamp()}  loaded ${r.summits.loaded} SOTA summits`);
      if (r.summits?.error) console.log(`${stamp()}  summit list: ERROR ${r.summits.error}`);
      const now = Math.floor(Date.now() / 1000);
      if (wxEnabled && now - lastWx >= wxIntervalS - 5) {
        lastWx = now;
        const w = await collectSpaceWeather(db);
        const show = (k, label, unit = '') => (w.values?.[k] == null ? '' : ` ${label} ${Number(w.values[k].toPrecision(3))}${unit}`);
        console.log(`${stamp()}  space wx: ${w.stored
          ? `(${w.source})${show('kp', 'Kp')}${show('a_index', 'A')}${show('sfi', 'SFI')}${show('wind_speed', 'wind', ' km/s')}${show('bz', 'Bz', ' nT')}${show('xray', 'X-ray', ' W/m2')}`
          : `ERROR ${w.error}`}`);
        if (w.stored && w.errors.length) console.log(`${stamp()}  space wx: used a backup because: ${w.errors.join('; ')}`);
      }
      if (keepRawDays > 0 && now - lastPrune > 86400) {
        lastPrune = now;
        const n = pruneRaw(db, keepRawDays, now);
        if (n) console.log(`${stamp()}  cleared raw JSON from ${n} spots older than ${keepRawDays} days`);
      }
    } finally {
      running = false;
    }
  };

  // A failed pass is logged, not fatal: the loop (or the service manager) carries on.
  try {
    await pass();
  } catch (e) {
    console.error(`${stamp()}  pass failed:`, e);
    if (once) process.exitCode = 1;
  }
  if (once) return db.close();

  let stopping = false;
  const timer = setInterval(() => {
    if (!stopping) pass().catch((e) => console.error(`${stamp()}  pass failed:`, e));
  }, intervalS * 1000);
  const stop = () => { stopping = true; clearInterval(timer); db.close(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(`Polling every ${intervalS}s into ${dbPath}. Ctrl+C to stop.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
