// Amateur bands by frequency (kHz). Ranges are the union of the ITU regions, a little generous,
// so a spot on a regional variation still lands on the right band.
export const BANDS = [
  { name: '160m', lo: 1800, hi: 2000 },
  { name: '80m', lo: 3500, hi: 4000 },
  { name: '60m', lo: 5250, hi: 5450 },
  { name: '40m', lo: 7000, hi: 7300 },
  { name: '30m', lo: 10100, hi: 10150 },
  { name: '20m', lo: 14000, hi: 14350 },
  { name: '17m', lo: 18068, hi: 18168 },
  { name: '15m', lo: 21000, hi: 21450 },
  { name: '12m', lo: 24890, hi: 24990 },
  { name: '10m', lo: 28000, hi: 29700 },
  { name: '6m', lo: 50000, hi: 54000 },
  { name: '2m', lo: 144000, hi: 148000 },
  { name: '1.25m', lo: 219000, hi: 225000 },
  { name: '70cm', lo: 420000, hi: 450000 },
  { name: '33cm', lo: 902000, hi: 928000 },
  { name: '23cm', lo: 1240000, hi: 1300000 },
];

export const OTHER = 'other';

// freq in kHz -> band name; OTHER for a frequency outside the bands; null if there is no frequency.
export function bandOf(khz) {
  if (khz == null || !Number.isFinite(Number(khz))) return null;
  const f = Number(khz);
  return BANDS.find((b) => f >= b.lo && f <= b.hi)?.name ?? OTHER;
}

// Spots -> one row per band that has any, in frequency order, split by source:
// [{ band, total, pota, sota }]. Spots with no frequency are left out.
export function countByBand(rows) {
  const counts = new Map();
  for (const r of rows) {
    const band = bandOf(r.freq_khz);
    if (band == null) continue;
    const c = counts.get(band) ?? { band, total: 0, pota: 0, sota: 0 };
    c.total++;
    if (r.source === 'pota') c.pota++; else if (r.source === 'sota') c.sota++;
    counts.set(band, c);
  }
  const order = [...BANDS.map((b) => b.name), OTHER];
  return [...counts.values()].sort((a, b) => order.indexOf(a.band) - order.indexOf(b.band));
}
