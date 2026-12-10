// Builds public/network.json from data/network.yaml + data/avoid.yaml.
// Routes each segment once with the free FOSSGIS OSRM foot router, counts traffic
// lights from OpenStreetMap (Overpass), and checks every segment against avoid zones.
// Raw responses are cached in data/cache so re-runs don't hit the services.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import {
  type LatLon,
  haversine,
  lineLength,
  pointInPolygon,
  pointToLine,
  sampleLine,
  simplify,
} from '../src/geo';
import type { AvoidZone, NetNode, NetSegment, Network } from '../src/types';

const UA = 'dockrun-build/1.0';
const OSRM = 'https://routing.openstreetmap.de/routed-foot';
const OVERPASS = 'https://overpass-api.de/api/interpreter';
const CACHE = 'data/cache';
mkdirSync(CACHE, { recursive: true });

interface RawSeg {
  id: string;
  group: string;
  from: string;
  to: string;
  lit: boolean;
  rush: boolean;
  loop?: boolean;
  verify?: boolean;
  via?: LatLon[];
  corridor: string[];
  fwd: string;
  rev: string;
}

const raw = parse(readFileSync('data/network.yaml', 'utf8')) as {
  nodes: Record<string, { name: string; at: LatLon; door?: boolean }>;
  segments: RawSeg[];
  lines: Record<string, string>;
};
const avoid = (parse(readFileSync('data/avoid.yaml', 'utf8')) as { zones: AvoidZone[] }).zones;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cached<T>(name: string, key: string, fetcher: () => Promise<T>): Promise<T> {
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 10);
  const file = `${CACHE}/${name}-${hash}.json`;
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as T;
  const data = await fetcher();
  writeFileSync(file, JSON.stringify(data));
  await sleep(1100); // be polite: ~1 request per second
  return data;
}

async function getJson(url: string, init?: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, headers: { 'User-Agent': UA, Accept: 'application/json', ...(init?.headers ?? {}) } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res.json();
}

const ll = (p: LatLon) => `${p[1].toFixed(6)},${p[0].toFixed(6)}`;

// 1. Snap nodes to the nearest walkable way.
const nodes: Record<string, NetNode> = {};
for (const [id, n] of Object.entries(raw.nodes)) {
  const url = `${OSRM}/nearest/v1/driving/${ll(n.at)}?number=1`;
  const r = await cached('nearest', url, () => getJson(url));
  const [lon, lat] = r.waypoints[0].location as [number, number];
  const snapped: LatLon = [lat, lon];
  const moved = haversine(n.at, snapped);
  if (moved > 150) console.warn(`! node ${id} snapped ${moved.toFixed(0)} m away`);
  nodes[id] = { id, name: n.name, at: snapped };
}

// 2. Traffic signals, one query for the whole area.
const bbox = '43.61,-79.50,43.69,-79.28';
const oq = `[out:json][timeout:60];(node[highway=traffic_signals](${bbox});node[crossing=traffic_signals](${bbox}););out;`;
async function overpass(q: string): Promise<any> {
  const mirrors = [OVERPASS, 'https://overpass.private.coffee/api/interpreter', OVERPASS];
  let last: unknown;
  for (const m of mirrors) {
    try {
      return await getJson(m, { method: 'POST', body: new URLSearchParams({ data: q }) });
    } catch (e) {
      last = e;
      console.warn(`overpass retry: ${(e as Error).message}`);
      await sleep(5000);
    }
  }
  throw last;
}
const signalsRaw = await cached('overpass', oq, () => overpass(oq));
const signals: LatLon[] = signalsRaw.elements.map((e: any) => [e.lat, e.lon] as LatLon);
console.log(`signals in area: ${signals.length}`);

// 2b. Named streets and paths, to say which street you're on and which ones you cross.
interface Way {
  name: string;
  road: boolean; // a street cars use (crossing it is an intersection)
  g: LatLon[];
}
const wq = `[out:json][timeout:120];way[highway~"^(primary|secondary|tertiary|unclassified|residential|living_street|pedestrian|footway|cycleway|path)$"][name](${bbox});out geom;`;
const ROADS = new Set(['primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'living_street']);
const ways: Way[] = await cached('streets', wq, async () => {
  const r = await overpass(wq);
  return r.elements
    .filter((e: any) => e.geometry?.length > 1)
    .map((e: any) => ({
      name: e.tags.name as string,
      road: ROADS.has(e.tags.highway),
      g: e.geometry.map((p: any) => [+p.lat.toFixed(6), +p.lon.toFixed(6)]),
    }));
});
console.log(`named ways in area: ${ways.length}`);

const SHORT: [RegExp, string][] = [
  [/\bStreet\b/g, 'St'],
  [/\bAvenue\b/g, 'Ave'],
  [/\bBoulevard\b/g, 'Blvd'],
  [/\bDrive\b/g, 'Dr'],
  [/\bCrescent\b/g, 'Cres'],
  [/\bWest\b/g, 'W'],
  [/\bEast\b/g, 'E'],
  [/\bRecreational\b/g, ''],
];
function shortName(n: string): string {
  let out = n;
  for (const [re, to] of SHORT) out = out.replace(re, to);
  return out.replace(/\s+/g, ' ').trim();
}

// local flat metres around downtown
const KX = 111320 * Math.cos((43.65 * Math.PI) / 180);
const KY = 110540;
const xy = (p: LatLon): [number, number] => [p[1] * KX, p[0] * KY];

function cross(a: [number, number], b: [number, number], c: [number, number], d: [number, number]): number | null {
  // returns t along a->b where it crosses c->d, or null
  const r = [b[0] - a[0], b[1] - a[1]];
  const s = [d[0] - c[0], d[1] - c[1]];
  const den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < 1e-9) return null;
  const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / den;
  const u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? t : null;
}

function angleDiff(a: number, b: number): number {
  let d = Math.abs(a - b) % Math.PI;
  if (d > Math.PI / 2) d = Math.PI - d;
  return d;
}

/** Which named street/path the route follows (runs), and which streets it crosses. */
function streetsAlong(line: LatLon[]): { streets: { m: number; name: string }[]; crossings: { m: number; name: string }[] } {
  const L = line.map(xy);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of L) {
    minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  }
  const pad = 40;
  const local = ways
    .map((w) => ({ ...w, p: w.g.map(xy) }))
    .filter((w) => w.p.some(([x, y]) => x > minX - pad && x < maxX + pad && y > minY - pad && y < maxY + pad));

  // cumulative distance along the route
  const cum = [0];
  for (let i = 1; i < L.length; i++) cum.push(cum[i - 1] + Math.hypot(L[i][0] - L[i - 1][0], L[i][1] - L[i - 1][1]));
  const total = cum[cum.length - 1];

  // 1. along: sample every 15 m
  const labels: { m: number; name: string }[] = [];
  let i = 0;
  for (let m = 0; m <= total; m += 15) {
    while (i < L.length - 2 && cum[i + 1] < m) i++;
    const seg = cum[i + 1] - cum[i] || 1;
    const t = (m - cum[i]) / seg;
    const px = L[i][0] + (L[i + 1][0] - L[i][0]) * t;
    const py = L[i][1] + (L[i + 1][1] - L[i][1]) * t;
    const ang = Math.atan2(L[i + 1][1] - L[i][1], L[i + 1][0] - L[i][0]);
    let best = { d: 22, name: '' };
    for (const w of local) {
      for (let k = 1; k < w.p.length; k++) {
        const [ax, ay] = w.p[k - 1];
        const [bx, by] = w.p[k];
        const vx = bx - ax, vy = by - ay;
        const len2 = vx * vx + vy * vy || 1;
        const u = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2));
        const d = Math.hypot(px - (ax + u * vx), py - (ay + u * vy));
        if (d < best.d && angleDiff(Math.atan2(vy, vx), ang) < 0.45) best = { d, name: shortName(w.name) };
      }
    }
    labels.push({ m, name: best.name });
  }
  const runs: { m: number; len: number; name: string }[] = [];
  for (const l of labels) {
    const last = runs[runs.length - 1];
    if (last && last.name === l.name) last.len += 15;
    else runs.push({ m: l.m, len: 15, name: l.name });
  }
  const streets: { m: number; name: string }[] = [];
  for (const r of runs) {
    if (!r.name || r.len < 75) continue;
    if (streets.length && streets[streets.length - 1].name === r.name) continue;
    streets.push({ m: Math.round(r.m), name: r.name });
  }
  const alongAt = (m: number) => {
    let n = '';
    for (const s of streets) if (s.m <= m + 30) n = s.name;
    return n;
  };

  // 2. crossings with streets cars use
  const hits: { m: number; name: string }[] = [];
  for (const w of local) {
    if (!w.road) continue;
    const name = shortName(w.name);
    for (let a = 1; a < L.length; a++) {
      for (let k = 1; k < w.p.length; k++) {
        const t = cross(L[a - 1], L[a], w.p[k - 1], w.p[k]);
        if (t !== null) hits.push({ m: cum[a - 1] + t * (cum[a] - cum[a - 1]), name });
      }
    }
  }
  hits.sort((x, y) => x.m - y.m);
  const crossings: { m: number; name: string }[] = [];
  for (const h of hits) {
    if (h.m < 20 || h.m > total - 20) continue; // ends are nodes, not crossings
    if (alongAt(h.m) === h.name) continue;
    if (crossings.some((c) => c.name === h.name && Math.abs(c.m - h.m) < 120)) continue; // dual carriageways
    crossings.push({ m: Math.round(h.m), name: h.name });
  }
  return { streets, crossings };
}

function countLights(line: LatLon[]): LatLon[] {
  const near = signals.filter((s) => pointToLine(s, line) <= 15);
  const clusters: LatLon[][] = [];
  for (const s of near) {
    const c = clusters.find((cl) => cl.some((p) => haversine(p, s) <= 40));
    if (c) c.push(s);
    else clusters.push([s]);
  }
  return clusters.map((cl) => [
    cl.reduce((a, p) => a + p[0], 0) / cl.length,
    cl.reduce((a, p) => a + p[1], 0) / cl.length,
  ]);
}

function avoidViolations(line: LatLon[]): string[] {
  const pts = sampleLine(line, 5);
  const out: string[] = [];
  for (const z of avoid) {
    if (z.polygon) {
      const inside = pts.filter((p) => pointInPolygon(p, z.polygon!)).length * 5;
      if (inside > 0) out.push(`${z.id} (${inside} m inside)`);
    } else if (z.circle) {
      const inside = pts.filter((p) => haversine(p, z.circle!.center) <= z.circle!.radius).length * 5;
      if (inside > 0) out.push(`${z.id} (${inside} m inside)`);
    } else if (z.line) {
      const inside = pts.filter((p) => pointToLine(p, z.line!) <= 30).length * 5;
      if (inside > 60) out.push(`${z.id} (${inside} m along)`);
    }
  }
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');

// 3. Route each segment.
const segments: NetSegment[] = [];
const dropped: { id: string; reason: string }[] = [];
let hardFail = false;

for (const s of raw.segments) {
  const a = nodes[s.from].at;
  const b = nodes[s.to].at;
  const pts = [a, ...(s.via ?? []), b];
  const url = `${OSRM}/route/v1/driving/${pts.map(ll).join(';')}?overview=full&geometries=geojson&steps=true`;
  let r: any;
  try {
    r = await cached('route', url, () => getJson(url));
  } catch (e) {
    const reason = `routing failed: ${(e as Error).message}`;
    if (s.verify) {
      dropped.push({ id: s.id, reason });
      continue;
    }
    console.error(`✗ ${s.id} ${reason}`);
    hardFail = true;
    continue;
  }
  if (r.code !== 'Ok' || !r.routes?.length) {
    dropped.push({ id: s.id, reason: `no route (${r.code})` });
    continue;
  }
  const route = r.routes[0];
  const geometry: LatLon[] = route.geometry.coordinates.map(([lon, lat]: [number, number]) => [lat, lon]);

  // Corridor check: share of length on matching or unnamed ways.
  const wanted = s.corridor.map(norm);
  let ok = 0;
  let total = 0;
  const names = new Map<string, number>();
  for (const leg of route.legs) {
    for (const st of leg.steps) {
      total += st.distance;
      const n = norm(st.name ?? '');
      names.set(st.name || '(unnamed path)', (names.get(st.name || '(unnamed path)') ?? 0) + st.distance);
      if (n === '' || wanted.some((w) => n.includes(w) || w.includes(n))) ok += st.distance;
    }
  }
  const share = total ? ok / total : 0;
  const breakdown = [...names.entries()]
    .sort((x, y) => y[1] - x[1])
    .map(([n, d]) => `${n} ${d.toFixed(0)}m`)
    .join(', ');

  // Out-and-back spurs: the route shouldn't be much longer than the straight line.
  const straight = haversine(a, b) + (s.via ?? []).length * 0;
  const length = lineLength(geometry);
  const issues: string[] = [];
  if (share < 0.7) issues.push(`corridor ${(share * 100).toFixed(0)}% [${breakdown}]`);
  if (!s.loop && straight > 0 && length / straight > 2.2) issues.push(`detour ${(length / straight).toFixed(1)}x`);
  const v = avoidViolations(geometry);
  if (v.length) issues.push(`avoid: ${v.join(', ')}`);

  if (issues.length) {
    if (s.verify) {
      dropped.push({ id: s.id, reason: issues.join('; ') });
      console.warn(`– dropped ${s.id}: ${issues.join('; ')}`);
      continue;
    }
    console.error(`✗ ${s.id}: ${issues.join('; ')}`);
    hardFail = true;
  }

  const lights = countLights(geometry);
  segments.push({
    ...streetsAlong(geometry),
    id: s.id,
    group: s.group,
    from: s.from,
    to: s.to,
    loop: !!s.loop,
    lit: s.lit,
    rush: s.rush,
    fwd: s.fwd,
    rev: s.rev,
    length: Math.round(length),
    geometry: simplify(geometry, 5).map(([la, lo]) => [+la.toFixed(6), +lo.toFixed(6)] as LatLon),
    lights: lights.map(([la, lo]) => [+la.toFixed(6), +lo.toFixed(6)] as LatLon),
  });
  console.log(
    `✓ ${s.id.padEnd(4)} ${(length / 1000).toFixed(2)} km · ${lights.length} lights · corridor ${(share * 100).toFixed(0)}%`,
  );
}

const network: Network = { builtAt: new Date().toISOString(), nodes, segments, lines: raw.lines, avoid, dropped };
writeFileSync('public/network.json', JSON.stringify(network));
console.log(`\n${segments.length} segments written, ${dropped.length} dropped.`);
for (const d of dropped) console.log(`  dropped ${d.id}: ${d.reason}`);
if (hardFail) {
  console.error('\nSome non-VERIFY segments failed checks. Fix waypoints in data/network.yaml.');
  process.exit(1);
}
