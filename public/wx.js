// Small pure helpers for space-weather values. Used by the collector (Node) and by the page.

export const FIELDS = ['kp', 'a_index', 'sfi', 'wind_speed', 'bz', 'xray'];

const CLASSES = [['X', 1e-4], ['M', 1e-5], ['C', 1e-6], ['B', 1e-7], ['A', 1e-8]];

// GOES long-wave (0.1-0.8 nm) X-ray flux in W/m^2 -> flare class such as "M1.2".
export function xrayClass(flux) {
  if (!(flux > 0)) return null;
  for (let i = 0; i < CLASSES.length; i++) {
    const [letter, base] = CLASSES[i];
    if (flux >= base || i === CLASSES.length - 1) {
      const n = flux / base;
      // 9.96 would print as "10.0": show it as the next class up instead
      if (Number(n.toFixed(1)) >= 10 && i > 0) return `${CLASSES[i - 1][0]}1.0`;
      return `${letter}${n.toFixed(1)}`;
    }
  }
  return null;
}

// "B2.5" -> 2.5e-7. Returns null for anything that is not a flare class.
export function classToFlux(text) {
  const m = /^([ABCMX])\s*(\d+(?:\.\d+)?)$/i.exec(String(text ?? '').trim());
  if (!m) return null;
  const base = CLASSES.find(([l]) => l === m[1].toUpperCase())[1];
  return Number(m[2]) * base;
}

// Quiet below Kp 4, active at 4, storm from 5 (the NOAA G1 threshold).
export function kpLevel(kp) {
  if (kp == null || !Number.isFinite(kp)) return { label: 'no data', color: '#8a94a6' };
  if (kp < 4) return { label: 'quiet', color: '#1a8f3c' };
  if (kp < 5) return { label: 'active', color: '#c98a00' };
  return { label: 'storm', color: '#c2271d' };
}

// The newest row at or before t, if it is not older than maxAgeS. Rows are sorted by ts.
export function pickAt(rows, t, maxAgeS = 3600) {
  let lo = 0, hi = rows.length - 1, found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].ts <= t) { found = rows[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return found && t - found.ts <= maxAgeS ? found : null;
}
