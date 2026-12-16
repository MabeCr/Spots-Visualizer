// Where the page gets its spots from. Two modes, picked automatically:
//   server  api/range and api/spots from server.js (running on the Pi or your computer)
//   static  data/index.json and the day files under data/ (GitHub Pages, or any static host)
// Both give the page the same calls:
//   range()                   { min, max } of archived spot times
//   spots(t, windowMinutes)   latest spot per activator in the window ending at t
//   rovers(t)                 spots of activators seen at 2+ references in the day before t
//   heat(from, to)            [{ ref, lat, lon, n }] activations per location in [from, to)
//   wx(from, to)              space-weather readings in [from, to]
// All URLs are relative, so the page works from a sub-path like /Spots-Visualizer/.

import { ROVE } from './roving.js';

export const dayOf = (epoch) => new Date(epoch * 1000).toISOString().slice(0, 10);

export function parseJsonl(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { rows.push(JSON.parse(line)); } catch { /* skip a damaged line */ }
  }
  return rows;
}

// Latest spot per (source, activator) within (from, to], newest first. Same rule as server.js.
export function latestPerActivator(rows, from, to) {
  const best = new Map();
  for (const r of rows) {
    if (!(r.spot_time > from && r.spot_time <= to)) continue;
    const key = `${r.source}\u0000${r.activator}`;
    const cur = best.get(key);
    if (!cur || r.spot_time > cur.spot_time ||
        (r.spot_time === cur.spot_time && String(r.spot_id) > String(cur.spot_id))) best.set(key, r);
  }
  return [...best.values()].sort((a, b) => b.spot_time - a.spot_time);
}

// Activations per location from spot rows: one activation = one activator at one reference on one UTC day.
export function heatFromRows(rows, from, to) {
  const seen = new Map(); // activation key -> row
  for (const r of rows) {
    if (!(r.spot_time >= from && r.spot_time < to) || r.lat == null || r.lon == null || !r.ref) continue;
    const key = `${r.source}\u0000${r.activator}\u0000${r.ref}\u0000${dayOf(r.spot_time)}`;
    if (!seen.has(key)) seen.set(key, r);
  }
  const byRef = new Map();
  for (const r of seen.values()) {
    const e = byRef.get(r.ref) ?? { ref: r.ref, lat: 0, lon: 0, n: 0 };
    e.lat += r.lat; e.lon += r.lon; e.n++;
    byRef.set(r.ref, e);
  }
  return [...byRef.values()].map((e) => ({ ref: e.ref, lat: e.lat / e.n, lon: e.lon / e.n, n: e.n }))
    .sort((a, b) => b.n - a.n).slice(0, 5000);
}

// Spots of activators who were at two or more different references: candidates for roving.
export function roverCandidates(rows, from, to) {
  const refs = new Map();
  const inWindow = rows.filter((r) => r.spot_time > from && r.spot_time <= to && r.ref);
  for (const r of inWindow) {
    if (!refs.has(r.activator)) refs.set(r.activator, new Set());
    refs.get(r.activator).add(r.ref);
  }
  return inWindow.filter((r) => refs.get(r.activator).size > 1)
    .sort((a, b) => a.activator.localeCompare(b.activator) || a.spot_time - b.spot_time);
}

function serverSource(fetchFn) {
  const list = async (url) => { const res = await fetchFn(url); return res.ok ? res.json() : []; };
  return {
    mode: 'server',
    async range() { return (await fetchFn('api/range')).json(); },
    async spots(t, windowMin) { return (await fetchFn(`api/spots?t=${t}&window=${windowMin}`)).json(); },
    rovers: (t) => list(`api/rovers?t=${t}`),
    heat: (from, to) => list(`api/heat?from=${from}&to=${to}`),
    wx: (from, to) => list(`api/wx?from=${from}&to=${to}`),
  };
}

function staticSource(fetchFn) {
  let index = null;
  const cache = new Map(); // date -> rows
  const loadIndex = async () => {
    const res = await fetchFn('data/index.json');
    if (!res.ok) return { days: [] };
    return res.json();
  };
  const loadDay = async (entry) => {
    if (!cache.has(entry.date)) {
      const res = await fetchFn(`data/${entry.path}`);
      cache.set(entry.date, res.ok ? parseJsonl(await res.text()) : []);
    }
    return cache.get(entry.date);
  };
  const wxCache = new Map();
  const loadWxDay = async (entry) => {
    if (!wxCache.has(entry.date)) {
      const res = await fetchFn(`data/${entry.path}`);
      wxCache.set(entry.date, res.ok ? parseJsonl(await res.text()) : []);
    }
    return wxCache.get(entry.date);
  };
  // Rows of every archived day that overlaps [from, to].
  const rowsBetween = async (from, to) => {
    if (!index) index = await loadIndex();
    const rows = [];
    for (const entry of index.days) if (entry.last >= from && entry.first <= to) rows.push(...await loadDay(entry));
    return rows;
  };
  return {
    mode: 'static',
    async rovers(t) {
      const from = t - ROVE.LOOKBACK_S;
      return roverCandidates(await rowsBetween(from, t), from, t);
    },
    async heat(from, to) { return heatFromRows(await rowsBetween(from, to), from, to); },
    async wx(from, to) {
      if (!index) index = await loadIndex();
      const rows = [];
      for (const entry of index.wx ?? []) if (entry.last >= from && entry.first <= to) rows.push(...await loadWxDay(entry));
      return rows.filter((r) => r.ts >= from && r.ts <= to);
    },
    async range() {
      index = await loadIndex();
      if (!index.days.length) return { min: null, max: null };
      return { min: index.days[0].first, max: index.days[index.days.length - 1].last };
    },
    async spots(t, windowMin) {
      if (!index) index = await loadIndex();
      const from = t - windowMin * 60;
      const wanted = new Set([dayOf(from), dayOf(t)]);
      const rows = [];
      for (const entry of index.days) if (wanted.has(entry.date)) rows.push(...await loadDay(entry));
      return latestPerActivator(rows, from, t);
    },
  };
}

export async function createSource(fetchFn = (...a) => fetch(...a)) {
  try {
    const res = await fetchFn('api/range');
    if (res.ok && (res.headers.get('content-type') ?? '').includes('json')) {
      const body = await res.json();
      if (body && 'min' in body) return serverSource(fetchFn);
    }
  } catch { /* no server here */ }
  return staticSource(fetchFn);
}
