// Exports spots.db into plain text day files that git and the static viewer can use.
//
//   node export.js --out DIR            re-export the last 3 UTC days
//   node export.js --out DIR --days 7   re-export the last 7 days
//   node export.js --out DIR --all      export everything in the database
//   node export.js --out DIR --db path  use a different database
//
// Layout under DIR:
//   index.json                         list of days: date, spot count, first/last spot time, file path
//   2026/12/2026-12-12.jsonl           one JSON object per line, sorted by time
//
// Output is deterministic and rewritten only when it changed, so repeated runs create no
// git changes, and a day file only ever gains lines at the end while it is still current.
// Days already in the index but absent from this run (for example pruned from the local
// database) are left alone.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { resolveDbPath } from './paths.js';

const COLUMNS = ['source', 'spot_id', 'activator', 'ref', 'ref_name', 'freq_khz', 'mode',
  'spot_time', 'spotter', 'comments', 'lat', 'lon', 'grid', 'loc_desc'];

// raw JSON and fetched_at are left out: the first is bulky, the second differs per machine.
export function toLine(row) {
  const o = {};
  for (const c of COLUMNS) if (row[c] != null && row[c] !== '') o[c] = row[c];
  return JSON.stringify(o);
}

export const dayOf = (epoch) => new Date(epoch * 1000).toISOString().slice(0, 10);
const dayStart = (date) => Date.parse(`${date}T00:00:00Z`) / 1000;
export const dayPath = (date) => `${date.slice(0, 4)}/${date.slice(5, 7)}/${date}.jsonl`;

function writeIfChanged(file, text) {
  try { if (fs.readFileSync(file, 'utf8') === text) return false; } catch { /* new file */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return true;
}

export function exportDays(db, outDir, { days = 3, all = false, now = Math.floor(Date.now() / 1000) } = {}) {
  const since = all ? 0 : dayStart(dayOf(now)) - (days - 1) * 86400;
  const dates = db.prepare(`SELECT DISTINCT date(spot_time, 'unixepoch') d FROM spots
                             WHERE spot_time >= ? ORDER BY d`).all(since).map((r) => r.d);
  const byDay = db.prepare(`SELECT * FROM spots WHERE spot_time >= ? AND spot_time < ?
                             ORDER BY spot_time, source, spot_id`);

  const indexFile = path.join(outDir, 'index.json');
  let index = { version: 1, days: [] };
  try { index = JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch { /* first run */ }
  const entries = new Map(index.days.map((d) => [d.date, d]));

  const written = [];
  for (const date of dates) {
    const start = dayStart(date);
    const rows = byDay.all(start, start + 86400);
    if (!rows.length) continue;
    const rel = dayPath(date);
    if (writeIfChanged(path.join(outDir, rel), rows.map(toLine).join('\n') + '\n')) written.push(date);
    entries.set(date, { date, count: rows.length, first: rows[0].spot_time, last: rows[rows.length - 1].spot_time, path: rel });
  }

  const next = { version: 1, days: [...entries.values()].sort((a, b) => a.date.localeCompare(b.date)) };
  const indexChanged = writeIfChanged(indexFile, JSON.stringify(next, null, 1) + '\n');
  return { written, indexChanged, days: next.days.length };
}

function main() {
  const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : undefined; };
  const out = arg('out');
  if (!out) { console.error('export: --out DIR is required'); process.exit(2); }
  const days = Number(arg('days') ?? 3);
  if (!(days >= 1)) { console.error('export: --days must be 1 or more'); process.exit(2); }
  const dbPath = resolveDbPath(arg('db'));
  if (!fs.existsSync(dbPath)) { console.log(`export: no database at ${dbPath} yet, nothing to do`); return; }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const r = exportDays(db, path.resolve(out), { days, all: process.argv.includes('--all') });
  db.close();
  console.log(`export: ${r.written.length ? `wrote ${r.written.join(', ')}` : 'no day files changed'}${r.indexChanged ? '; index updated' : ''} (${r.days} days indexed)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
