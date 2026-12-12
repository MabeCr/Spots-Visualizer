// Serves public/ and a tiny JSON API over spots.db (read-only).
// Usage: node server.js [--port 3000] [--db spots.db]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : def;
};
const PORT = Number(arg('port', 3000));
const db = new DatabaseSync(path.resolve(here, arg('db', 'spots.db')), { readOnly: true });

const qRange = db.prepare('SELECT MIN(spot_time) min, MAX(spot_time) max FROM spots');
// Latest spot per (source, activator) within (t - window, t], only those with a position.
const qAt = db.prepare(`
  SELECT s.* FROM spots s
  JOIN (
    SELECT source, activator, MAX(spot_time) mt
      FROM spots WHERE spot_time > ? AND spot_time <= ?
     GROUP BY source, activator
  ) m ON m.source = s.source AND m.activator = s.activator AND m.mt = s.spot_time
  GROUP BY s.source, s.activator
  ORDER BY s.spot_time DESC`);

const json = (res, obj, code = 200) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/range') return json(res, { ...qRange.get() });
    if (url.pathname === '/api/spots') {
      const t = Number(url.searchParams.get('t'));
      const win = Number(url.searchParams.get('window') ?? 30) * 60;
      if (!Number.isFinite(t)) return json(res, { error: 'bad t' }, 400);
      const rows = qAt.all(t - win, t).map(({ raw, comments, ...r }) => ({ ...r, comments }));
      return json(res, rows);
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const full = path.join(here, 'public', file);
    if (!full.startsWith(path.join(here, 'public')) || !fs.existsSync(full)) {
      res.writeHead(404); return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(full));
  } catch (e) {
    json(res, { error: e.message }, 500);
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`spots visualizer: http://localhost:${PORT}`));
