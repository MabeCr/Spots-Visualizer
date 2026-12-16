// Deciding from spots alone whether an activator is "roving": moving between parks or summits
// during one outing. Pure functions, used by the page and the tests.
//
// RULES (all thresholds are in ROVE below)
//
//  1. A SITE is where the activator operated. Spots are read in time order. A spot belongs to the
//     current site if it is for a reference already in that site, OR if it is for a new reference
//     but comes less than MIN_TRAVEL_GAP_S after the site's latest spot. Nobody changes parks in
//     under ten minutes, so that is a multi-reference activation (a "two-fer", or a SOTA summit
//     inside a POTA park) or a spotter correcting a mistyped reference. It is ONE site, not a rove.
//  2. A NEW SITE starts at a spot for a different reference that comes MIN_TRAVEL_GAP_S or more after
//     the current site's latest spot. Returning to an earlier reference later counts as a new site.
//  3. A SESSION is a chain of sites with no more than MAX_SESSION_GAP_S between the end of one and
//     the start of the next. A longer gap (say overnight) starts a new session. Only the most recent
//     session is looked at, so yesterday's park is not part of today's rove.
//  4. The trip between consecutive sites must be physically possible: straight-line distance divided
//     by the time between them must not exceed MAX_SPEED_KMH. If it does, the callsign was spotted
//     in two distant places too quickly (a club or shared callsign, or a wrong reference). It is
//     NOT treated as a rove: the session restarts at the later site and the pair is reported in
//     `conflicts`. If either site has no coordinates this check is skipped.
//  5. ROVING means the current session has at least MIN_SITES (2) sites. Only spots up to the time
//     being viewed are used, so scrubbing back shows how the rove looked at that moment.

export const ROVE = {
  MIN_TRAVEL_GAP_S: 10 * 60,
  MAX_SESSION_GAP_S: 10 * 3600,
  MAX_SPEED_KMH: 150,
  MIN_SITES: 2,
  LOOKBACK_S: 24 * 3600, // how far back callers should fetch spots (covers a session)
};

export function haversineKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const hasPos = (s) => s.lat != null && s.lon != null;

// Rules 1 and 2: spots (one activator) -> sites, in time order.
export function buildSites(spots, cfg = ROVE) {
  const sorted = spots.filter((s) => s.ref && s.spot_time != null)
    .sort((a, b) => a.spot_time - b.spot_time || String(a.spot_id).localeCompare(String(b.spot_id)));
  const sites = [];
  let cur = null;
  for (const s of sorted) {
    if (cur && (cur.refs.includes(s.ref) || s.spot_time - cur.end < cfg.MIN_TRAVEL_GAP_S)) {
      if (!cur.refs.includes(s.ref)) cur.refs.push(s.ref);
      cur.end = s.spot_time;
      cur.spots++;
      if (!hasPos(cur) && hasPos(s)) { cur.lat = s.lat; cur.lon = s.lon; }
      if (!cur.sources.includes(s.source)) cur.sources.push(s.source);
      continue;
    }
    cur = { refs: [s.ref], start: s.spot_time, end: s.spot_time, lat: s.lat ?? null, lon: s.lon ?? null,
      sources: [s.source], spots: 1, name: s.ref_name ?? null };
    sites.push(cur);
  }
  for (const site of sites) site.multi = site.refs.length > 1;
  return sites;
}

// Rules 3 and 4: sites -> the current session of mutually possible sites.
export function currentSession(sites, cfg = ROVE) {
  const conflicts = [];
  let session = [];
  for (const site of sites) {
    const prev = session[session.length - 1];
    if (!prev) { session = [site]; continue; }
    const gap = site.start - prev.end;
    if (gap > cfg.MAX_SESSION_GAP_S) { session = [site]; continue; }
    if (hasPos(prev) && hasPos(site)) {
      const km = haversineKm(prev, site);
      const kmh = km / (gap / 3600);
      if (kmh > cfg.MAX_SPEED_KMH) {
        conflicts.push({ from: prev.refs, to: site.refs, km: Math.round(km), minutes: Math.round(gap / 60) });
        session = [site];
        continue;
      }
    }
    session.push(site);
  }
  return { session, conflicts };
}

// One activator's spots -> { rove, sites, conflicts }. `t` (optional) ignores spots after that time.
export function detectRoving(spots, t = Infinity, cfg = ROVE) {
  const sites = buildSites(spots.filter((s) => s.spot_time <= t), cfg);
  const { session, conflicts } = currentSession(sites, cfg);
  return { rove: session.length >= cfg.MIN_SITES, sites: session, conflicts };
}

// Many activators' spots -> Map(activator -> result), keeping only those that are roving.
export function detectAll(spots, t = Infinity, cfg = ROVE) {
  const byActivator = new Map();
  for (const s of spots) {
    if (!byActivator.has(s.activator)) byActivator.set(s.activator, []);
    byActivator.get(s.activator).push(s);
  }
  const roving = new Map();
  for (const [activator, list] of byActivator) {
    const r = detectRoving(list, t, cfg);
    if (r.rove) roving.set(activator, r);
  }
  return roving;
}

// Plain-language one-liner for popups and tooltips.
export function describeRove(r) {
  const names = r.sites.map((s) => s.refs.join('+'));
  return `Roving: ${r.sites.length} sites so far (${names.join(' → ')})`;
}
