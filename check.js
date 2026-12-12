// Quick sanity check of spots.db: node check.js [path-to-db]
import { DatabaseSync } from 'node:sqlite';
import { resolveDbPath } from './paths.js';

const db = new DatabaseSync(resolveDbPath(process.argv[2]), { readOnly: true });
console.table(db.prepare(`
  SELECT source,
         COUNT(*)                         AS spots,
         SUM(lat IS NOT NULL)             AS with_position,
         datetime(MIN(spot_time),'unixepoch') AS oldest_utc,
         datetime(MAX(spot_time),'unixepoch') AS newest_utc
  FROM spots GROUP BY source`).all());
console.log('summits cached:', db.prepare('SELECT COUNT(*) c FROM summits').get().c,
  '(with coords:', db.prepare('SELECT COUNT(*) c FROM summits WHERE lat IS NOT NULL').get().c + ')');
