// Serves public/ and a tiny read-only JSON API over spots.db.
//
//   node server.js [--port 3000] [--host 127.0.0.1] [--db path]
//
// Environment equivalents: PORT, HOST, SPOTS_DB. The default host only accepts connections
// from this machine; pass --host 0.0.0.0 to reach it from other devices on your network.
// There is no authentication, so do not expose it to the internet.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { projectDir, resolveDbPath } from './paths.js';
import { wxBetween } from './spacewx.js';
import { ROVE } from './public/roving.js';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : def;
};
const PORT = Number(arg('port', process.env.PORT ?? 3000));
const HOST = arg('host', process.env.HOST ?? '127.0.0.1');
const DB_PATH = resolveDbPath(arg('db'));
const PUBLIC = path.join(projectDir, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// The database may not exist yet (the poller creates it on first run), so open it lazily
// and keep trying on later requests instead of crashing at startup.
// A query parameter as a number; NaN when it is absent (Number(null) would be 0).
const param = (url, name) => (url.searchParams.has(name) ? Number(url.searchParams.get(name)) : NaN);

let queries = null;
let rawDb = null;
function getQueries() {
  if (queries) return queries;
  if (!fs.existsSync(DB_PATH)) return null;
  let db;
  try {
    db = new DatabaseSync(DB_PATH, { readOnly: true });
    rawDb = db;
    queries = {
      // Spots of activators who were at 2+ different references in (from, to]: candidates for roving.
      rovers: db.prepare(`
        SELECT spot_id, source, activator, ref, ref_name, freq_khz, spot_time, lat, lon FROM spots
         WHERE spot_time > ? AND spot_time <= ? AND activator IN (
               SELECT activator FROM spots
                WHERE spot_time > ? AND spot_time <= ? AND ref IS NOT NULL
                GROUP BY activator HAVING COUNT(DISTINCT ref) > 1)
         ORDER BY activator, spot_time`),
      // Activations (one activator at one reference on one UTC day) counted per location.
      heat: db.prepare(`
        SELECT ref, AVG(lat) lat, AVG(lon) lon, COUNT(*) n FROM (
          SELECT source, activator, ref, date(spot_time, 'unixepoch') d, MAX(lat) lat, MAX(lon) lon FROM spots
           WHERE spot_time >= ? AND spot_time < ? AND lat IS NOT NULL AND lon IS NOT NULL AND ref IS NOT NULL
           GROUP BY source, activator, ref, d)
        GROUP BY ref ORDER BY n DESC LIMIT 5000`),
      range: db.prepare('SELECT MIN(spot_time) min, MAX(spot_time) max FROM spots'),
      // Latest spot per (source, activator) within (t - window, t].
      at: db.prepare(`
        SELECT s.* FROM spots s
        JOIN (
          SELECT source, activator, MAX(spot_time) mt
            FROM spots WHERE spot_time > ? AND spot_time <= ?
           GROUP BY source, activator
        ) m ON m.source = s.source AND m.activator = s.activator AND m.mt = s.spot_time
        GROUP BY s.source, s.activator
        ORDER BY s.spot_time DESC`),
    };
    return queries;
  } catch {
    try { db?.close(); } catch { /* ignore */ }
    return null; // file exists but the schema is not there yet; retry next request
  }
}

const json = (res, obj, code = 200) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/range') {
      const q = getQueries();
      return json(res, q ? { ...q.range.get() } : { min: null, max: null });
    }
    if (url.pathname === '/api/wx') {
      const from = param(url, 'from'), to = param(url, 'to');
      if (!Number.isFinite(from) || !Number.isFinite(to)) return json(res, { error: 'bad from or to' }, 400);
      const q = getQueries();
      if (!q) return json(res, []);
      try { return json(res, wxBetween(rawDb, from, to)); } catch { return json(res, []); } // table not there yet
    }
    if (url.pathname === '/api/rovers') {
      const t = param(url, 't');
      if (!Number.isFinite(t)) return json(res, { error: 'bad t' }, 400);
      const q = getQueries();
      if (!q) return json(res, []);
      const from = t - ROVE.LOOKBACK_S;
      return json(res, q.rovers.all(from, t, from, t).map((r) => ({ ...r })));
    }
    if (url.pathname === '/api/heat') {
      const from = param(url, 'from'), to = param(url, 'to');
      if (!Number.isFinite(from) || !Number.isFinite(to)) return json(res, { error: 'bad from or to' }, 400);
      const q = getQueries();
      if (!q) return json(res, []);
      return json(res, q.heat.all(from, to).map((r) => ({ ...r })));
    }
    if (url.pathname === '/api/spots') {
      const t = Number(url.searchParams.get('t'));
      const win = Number(url.searchParams.get('window') ?? 30) * 60;
      if (!Number.isFinite(t) || !Number.isFinite(win)) return json(res, { error: 'bad t or window' }, 400);
      const q = getQueries();
      if (!q) return json(res, []);
      return json(res, q.at.all(t - win, t).map(({ raw, ...r }) => r));
    }

    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end('bad path'); }
    if (rel === '/') rel = '/index.html';
    const full = path.resolve(PUBLIC, '.' + rel);
    if (!full.startsWith(PUBLIC + path.sep)) { res.writeHead(404); return res.end('not found'); }
    let body;
    try { body = fs.readFileSync(full); } catch { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': rel.startsWith('/vendor/') ? 'public, max-age=86400' : 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (e) {
    json(res, { error: e.message }, 500);
  }
});

server.on('error', (e) => { console.error(`server: ${e.message}`); process.exit(1); });
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

server.listen(PORT, HOST, () => {
  const { address, port } = server.address();
  console.log(`spots visualizer: http://${address === '0.0.0.0' ? '<this-machine>' : address}:${port}  (db: ${DB_PATH})`);
});
