// Live Bike Share Toronto data (public GBFS v2 feed, open to browsers).

import type { LiveStation } from './plan';

const BASE = 'https://toronto.publicbikesystem.net/customer/gbfs/v2/en';
const DAY = 24 * 60 * 60 * 1000;

async function fetchJson(url: string, timeoutMs = 6000): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/** Slow-changing feeds are kept for a day in localStorage. */
async function cachedDaily(key: string, url: string): Promise<any> {
  try {
    const hit = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (hit && Date.now() - hit.fetchedAt < DAY) return hit.data;
  } catch {
    /* ignore a broken cache */
  }
  const data = await fetchJson(url);
  try {
    localStorage.setItem(key, JSON.stringify({ fetchedAt: Date.now(), data }));
  } catch {
    /* storage full: fine, just don't cache */
  }
  return data;
}

export interface DockData {
  stations: LiveStation[];
  asOf: Date;
}

let last: DockData | null = null;

/** Returns live stations, or null if the feed can't be reached. Reuses data under 60 s old. */
export async function loadDocks(force = false): Promise<DockData | null> {
  if (!force && last && Date.now() - last.asOf.getTime() < 60_000) return last;
  try {
    const [info, types, status] = await Promise.all([
      cachedDaily('dockrun.cache.stationInfo', `${BASE}/station_information`),
      cachedDaily('dockrun.cache.vehicleTypes', `${BASE}/vehicle_types`),
      fetchJson(`${BASE}/station_status`),
    ]);
    const classic = new Set<string>(
      types.data.vehicle_types
        .filter((v: any) => v.propulsion_type === 'human' && !String(v.vehicle_type_id).includes('TRAILER'))
        .map((v: any) => v.vehicle_type_id),
    );
    const byId = new Map<string, any>(status.data.stations.map((s: any) => [s.station_id, s]));
    const stations: LiveStation[] = [];
    for (const i of info.data.stations) {
      const s = byId.get(i.station_id);
      if (!s || s.status !== 'IN_SERVICE' || !s.is_installed) continue;
      const classicBikes = (s.vehicle_types_available ?? [])
        .filter((v: any) => classic.has(v.vehicle_type_id))
        .reduce((a: number, v: any) => a + v.count, 0);
      stations.push({
        id: i.station_id,
        name: String(i.name).replace(/\s+/g, ' ').trim(),
        at: [i.lat, i.lon],
        classicBikes,
        freeDocks: s.num_docks_available ?? 0,
        canRent: !!s.is_renting,
        canReturn: !!s.is_returning,
      });
    }
    last = { stations, asOf: new Date() };
    return last;
  } catch {
    return null;
  }
}
