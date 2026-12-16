// Collects space-weather numbers that matter for HF: Kp, A index, solar flux, solar wind speed,
// Bz and X-ray flux. Several sources are tried in order, and a later source is only asked for the
// fields that earlier ones could not supply (or supplied too stale to trust).
//
//   1. NOAA SWPC (main)   official US source, JSON, no key. Covers every field.
//   2. HamQSL / N0NBH     one XML file with every field, but it republishes NOAA data, so it protects
//                         against an SWPC endpoint or format problem rather than a NOAA outage.
//   3. GFZ Potsdam        independent (German) geomagnetic service; only Kp, A and solar flux.
//                         Data is CC BY 4.0: credit "GFZ Helmholtz Centre for Geosciences".
import { FIELDS, classToFlux } from './public/wx.js';

const UA = 'spotscrub/0.2 (personal spot archive)';

// A value older than this is treated as missing rather than shown as current.
export const MAX_AGE_S = {
  kp: 6 * 3600, a_index: 36 * 3600, sfi: 72 * 3600,
  wind_speed: 3 * 3600, bz: 3 * 3600, xray: 3 * 3600,
};

const num = (v) => {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
};
const utc = (s) => {
  if (!s) return null;
  const t = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : `${s}Z`);
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
};

async function get(url, fetchFn, asText = false) {
  const res = await fetchFn(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return asText ? res.text() : res.json();
}

// SWPC changed several files from array-of-arrays (names in the first row) to array-of-objects
// in 2026; accept both so a rollback or a stale mirror does not break collection.
function rowsOf(j) {
  if (Array.isArray(j) && Array.isArray(j[0])) {
    const [head, ...rest] = j;
    return rest.map((r) => Object.fromEntries(head.map((k, i) => [k, r[i]])));
  }
  return Array.isArray(j) ? j : j && typeof j === 'object' ? [j] : [];
}
const last = (arr) => arr[arr.length - 1];

// ---------- 1. NOAA SWPC ----------
const SWPC = 'https://services.swpc.noaa.gov';

export async function swpc(fetchFn) {
  const jobs = {
    kp: async () => {
      const r = last(rowsOf(await get(`${SWPC}/json/planetary_k_index_1m.json`, fetchFn)));
      return { value: num(r.estimated_kp), time: utc(r.time_tag) };
    },
    a_index: async () => {
      const r = last(rowsOf(await get(`${SWPC}/products/noaa-planetary-k-index.json`, fetchFn)));
      return { value: num(r.a_running), time: utc(r.time_tag) };
    },
    sfi: async () => {
      const r = rowsOf(await get(`${SWPC}/products/summary/10cm-flux.json`, fetchFn))[0];
      return { value: num(r.flux), time: utc(r.time_tag) };
    },
    wind_speed: async () => {
      const r = rowsOf(await get(`${SWPC}/products/summary/solar-wind-speed.json`, fetchFn))[0];
      return { value: num(r.proton_speed), time: utc(r.time_tag) };
    },
    bz: async () => {
      const r = rowsOf(await get(`${SWPC}/products/summary/solar-wind-mag-field.json`, fetchFn))[0];
      return { value: num(r.bz_gsm), time: utc(r.time_tag) };
    },
    xray: async () => {
      // two wavelength bands per minute; flare classes use the long band, 0.1-0.8 nm
      const rows = rowsOf(await get(`${SWPC}/json/goes/primary/xrays-6-hour.json`, fetchFn))
        .filter((r) => r.energy === '0.1-0.8nm');
      const r = last(rows);
      return { value: num(r.flux), time: utc(r.time_tag) };
    },
  };
  return runJobs(jobs);
}

// ---------- 2. HamQSL (N0NBH) ----------
const HAMQSL = 'https://www.hamqsl.com/solarxml.php';
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

const tag = (xml, name) => xml.match(new RegExp(`<${name}[^>]*>([^<]*)</${name}>`, 'i'))?.[1].trim() ?? null;

// "16 Dec 2026 1221 GMT"
export function parseHamqslUpdated(text) {
  const m = /(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})\s+(\d{2})(\d{2})/.exec(text ?? '');
  if (!m || !(m[2].toLowerCase() in MONTHS)) return null;
  return Math.floor(Date.UTC(+m[3], MONTHS[m[2].toLowerCase()], +m[1], +m[4], +m[5]) / 1000);
}

export async function hamqsl(fetchFn) {
  const xml = await get(HAMQSL, fetchFn, true);
  const time = parseHamqslUpdated(tag(xml, 'updated'));
  if (time == null) throw new Error('HamQSL data has no readable update time');
  const f = (name, convert = num) => ({ value: convert(tag(xml, name)), time });
  return {
    fields: {
      kp: f('kindex'),
      a_index: f('aindex'),
      sfi: f('solarflux'),
      wind_speed: f('solarwind'),
      bz: f('magneticfield'), // N0NBH publishes the Bz component under this name
      xray: f('xray', classToFlux),
    },
    errors: {},
  };
}

// ---------- 3. GFZ Potsdam ----------
const GFZ = 'https://kp.gfz.de/app/json/';

async function gfzLatest(fetchFn, index, now) {
  const iso = (s) => new Date(s * 1000).toISOString().slice(0, 19) + 'Z';
  const j = await get(`${GFZ}?start=${iso(now - 3 * 86400)}&end=${iso(now)}&index=${index}`, fetchFn);
  const times = j?.datetime, values = j?.[index];
  if (!Array.isArray(times) || !Array.isArray(values)) throw new Error(`GFZ ${index}: unexpected response`);
  for (let i = values.length - 1; i >= 0; i--) {
    const v = num(values[i]);
    if (v != null && v >= 0) return { value: v, time: utc(times[i]) }; // GFZ marks missing data as -1
  }
  return { value: null, time: null };
}

export async function gfz(fetchFn, now = Math.floor(Date.now() / 1000)) {
  return runJobs({
    kp: () => gfzLatest(fetchFn, 'Kp', now),
    a_index: () => gfzLatest(fetchFn, 'Ap', now),
    sfi: () => gfzLatest(fetchFn, 'Fobs', now),
  });
}

// Run each field's request independently so one broken endpoint does not lose the others.
async function runJobs(jobs) {
  const names = Object.keys(jobs);
  const settled = await Promise.allSettled(names.map((n) => jobs[n]()));
  const fields = {}, errors = {};
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') fields[names[i]] = s.value;
    else errors[names[i]] = s.reason?.message ?? String(s.reason);
  });
  return { fields, errors };
}

export const PROVIDERS = [
  { name: 'swpc', fetch: swpc },
  { name: 'hamqsl', fetch: hamqsl },
  { name: 'gfz', fetch: gfz },
];

// ---------- combining ----------

// Ask providers in order; each later one is only asked about fields still missing.
export async function fetchSnapshot(fetchFn = fetch, now = Math.floor(Date.now() / 1000), providers = PROVIDERS) {
  const values = {}, used = [], errors = [];
  for (const p of providers) {
    const missing = FIELDS.filter((f) => values[f] == null);
    if (!missing.length) break;
    let got;
    try {
      got = await p.fetch(fetchFn, now);
    } catch (e) {
      errors.push(`${p.name}: ${e.message}`);
      continue;
    }
    for (const [field, msg] of Object.entries(got.errors ?? {})) errors.push(`${p.name} ${field}: ${msg}`);
    for (const f of missing) {
      const v = got.fields?.[f];
      if (!v || v.value == null || v.time == null) continue;
      if (now - v.time > MAX_AGE_S[f] || v.time > now + 600) continue; // stale, or from the future
      values[f] = v.value;
      if (!used.includes(p.name)) used.push(p.name);
    }
  }
  return { values, source: used.join('+'), errors };
}

// ---------- storage ----------

export async function collectSpaceWeather(db, fetchFn = fetch, now = Math.floor(Date.now() / 1000), providers = PROVIDERS) {
  const snap = await fetchSnapshot(fetchFn, now, providers);
  if (!Object.keys(snap.values).length) {
    return { stored: false, errors: snap.errors, error: snap.errors.join('; ') || 'no provider returned usable data' };
  }
  const v = snap.values;
  db.prepare(`INSERT OR REPLACE INTO space_wx (ts, kp, a_index, sfi, wind_speed, bz, xray, source)
              VALUES (?,?,?,?,?,?,?,?)`)
    .run(now, v.kp ?? null, v.a_index ?? null, v.sfi ?? null, v.wind_speed ?? null, v.bz ?? null, v.xray ?? null, snap.source);
  return { stored: true, source: snap.source, values: v, errors: snap.errors };
}

export function wxBetween(db, from, to, limit = 5000) {
  return db.prepare(`SELECT ts, kp, a_index, sfi, wind_speed, bz, xray, source FROM space_wx
                      WHERE ts >= ? AND ts <= ? ORDER BY ts LIMIT ?`).all(from, to, limit).map((r) => ({ ...r }));
}
