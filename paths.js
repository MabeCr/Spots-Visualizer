// Shared by the poller, server and check script so they always agree on where spots.db is.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectDir = path.dirname(fileURLToPath(import.meta.url));

// An explicit path (--db flag or SPOTS_DB env) is resolved against the current directory,
// as people expect. With neither, the database lives next to the code, so it does not
// matter what directory a service manager starts the processes in.
export function resolveDbPath(explicit) {
  const value = explicit ?? process.env.SPOTS_DB;
  return value ? path.resolve(value) : path.join(projectDir, 'spots.db');
}
