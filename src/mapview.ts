// Map rendering with MapLibre + OpenFreeMap vector tiles (free, no key, smooth zoom, crisp labels).
// The map is the part that stays detailed: streets, the streets you cross, every Bike Share dock.

import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { type LatLon, lineLength, pointAlong, haversine } from './geo';
import type { LiveStation, Plan } from './plan';

// MapLibre builds its worker path at runtime, which bundlers can't see. Point it at the shipped file.
maplibregl.setWorkerUrl(workerUrl);

export const MAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const FONT = ['Noto Sans Regular'];
const INK = '#1f1f1f';
/** The run's colour: one bright line you can find at a glance. */
export const RUN = '#16a571';

const ll = (p: LatLon): [number, number] => [p[1], p[0]];
const EMPTY = { type: 'FeatureCollection', features: [] } as GeoJSON.FeatureCollection;

/** Shops, cafés and 3D buildings add noise; streets and parks stay. */
function quietStyle(map: maplibregl.Map) {
  for (const l of map.getStyle().layers) {
    if (l.id.startsWith('poi_') || l.id === 'building-3d') map.setLayoutProperty(l.id, 'visibility', 'none');
  }
  // street names a bit darker than the default
  for (const id of ['highway-name-minor', 'highway-name-major', 'highway-name-path']) {
    if (!map.getLayer(id)) continue;
    map.setPaintProperty(id, 'text-color', '#3a3a3a');
    map.setPaintProperty(id, 'text-halo-color', '#ffffff');
    map.setPaintProperty(id, 'text-halo-width', 1.5);
  }
}

export function createMap(container: HTMLElement | string, center: LatLon, zoom: number): maplibregl.Map {
  const map = new maplibregl.Map({
    container,
    style: MAP_STYLE,
    center: ll(center),
    zoom,
    attributionControl: { compact: true },
    dragRotate: false,
    pitchWithRotate: false,
    fadeDuration: 0,
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  map.once('load', () => quietStyle(map));
  if (import.meta.env.DEV) (window as any).__maps = [...((window as any).__maps ?? []), map];
  return map;
}

function loaded(map: maplibregl.Map): Promise<void> {
  if (map.isStyleLoaded()) return Promise.resolve();
  return new Promise((r) => map.once('load', () => r()));
}

export function dotEl(cls: string, title = ''): HTMLElement {
  const el = document.createElement('div');
  el.className = `mk ${cls}`;
  if (title) el.title = title;
  return el;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The first m metres of a line. */
function sliceTo(g: LatLon[], m: number): LatLon[] {
  const out: LatLon[] = [g[0]];
  let acc = 0;
  for (let i = 1; i < g.length; i++) {
    const d = haversine(g[i - 1], g[i]);
    if (acc + d >= m) {
      const f = d ? (m - acc) / d : 0;
      out.push([g[i - 1][0] + (g[i][0] - g[i - 1][0]) * f, g[i - 1][1] + (g[i][1] - g[i - 1][1]) * f]);
      return out;
    }
    acc += d;
    out.push(g[i]);
  }
  return out;
}

function tagEl(text: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'tagmk';
  el.innerHTML = `<span class="dot"></span><span class="t">${esc(text)}</span>`;
  return el;
}

// ---------- real routes (FOSSGIS OSRM, open CORS) ----------

export interface BikeRoute {
  line: LatLon[];
  via: string[]; // main streets, longest first
}

/** Busy roads: fine in a pinch, but a ride that avoids them wins unless it's much longer. */
const BUSY = /^(Spadina Avenue|King Street|Queen Street|University Avenue|Lake Shore Boulevard|Bathurst Street|Dundas Street|Front Street|Gardiner)/;
/** Spots on quiet streets and bike lanes downtown; a ride may bend through one if it's on the way. */
const QUIET: LatLon[] = [
  [43.6465, -79.3925], // Peter St
  [43.6430, -79.399], // Portland St
  [43.646, -79.3855], // Simcoe St
  [43.6475, -79.399], // Richmond St bike lane
  [43.6466, -79.3985], // Adelaide St bike lane
  [43.6383, -79.392], // Martin Goodman Trail at Spadina
  [43.6355, -79.404], // Martin Goodman Trail west of Bathurst
  [43.6405, -79.378], // Martin Goodman Trail at York
];

const OSRM = 'https://routing.openstreetmap.de';
const routeCache = new Map<string, Promise<BikeRoute | null>>();

const shortSt = (n: string) =>
  n.replace(/Waterfront Recreational Trail|Martin Goodman Trail/, 'the waterfront trail').replace(/\bStreet\b/, 'St').replace(/\bAvenue\b/, 'Ave').replace(/\bBoulevard\b/, 'Blvd').replace(/\bWest\b/, 'W').replace(/\bEast\b/, 'E');

interface Option {
  line: LatLon[];
  duration: number;
  distance: number;
  busy: number; // metres on busy roads
  byName: Map<string, number>;
}

async function osrm(profile: 'bike' | 'foot', pts: LatLon[], alternatives: boolean): Promise<Option[]> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 7000);
  try {
    const url = `${OSRM}/routed-${profile}/route/v1/driving/${pts.map((p) => `${p[1]},${p[0]}`).join(';')}?overview=full&geometries=geojson&steps=true${alternatives ? '&alternatives=3' : ''}`;
    const r = await fetch(url, { signal: ctrl.signal }).then((x) => x.json());
    return (r.routes ?? []).map((route: any) => {
      const byName = new Map<string, number>();
      let busy = 0;
      for (const leg of route.legs)
        for (const st of leg.steps) {
          if (st.name) byName.set(st.name, (byName.get(st.name) ?? 0) + st.distance);
          if (st.name && BUSY.test(st.name)) busy += st.distance;
        }
      return {
        line: route.geometry.coordinates.map(([lo, la]: [number, number]) => [la, lo] as LatLon),
        duration: route.duration,
        distance: route.distance,
        busy,
        byName,
      };
    });
  } catch {
    return [];
  } finally {
    clearTimeout(t);
  }
}

/** A bike ride on real streets, leaning off busy roads when a quiet way isn't much longer. */
export function bikeRoute(from: LatLon, to: LatLon): Promise<BikeRoute | null> {
  return cachedRoute('bike', from, to, async () => {
    const direct = haversine(from, to);
    const bends = QUIET.filter((q) => haversine(from, q) + haversine(q, to) <= direct * 1.2 + 150)
      .sort((a, b) => haversine(from, a) + haversine(a, to) - (haversine(from, b) + haversine(b, to)))
      .slice(0, 3);
    const all = (await Promise.all([osrm('bike', [from, to], true), ...bends.map((q) => osrm('bike', [from, q, to], false))])).flat();
    if (!all.length) return null;
    // soft rule: every metre on a busy road counts double
    const cost = (o: Option) => o.duration * (1 + o.busy / Math.max(1, o.distance));
    const best = all.reduce((a, b) => (cost(b) < cost(a) ? b : a));
    const via = [...best.byName.entries()]
      .filter(([, d]) => d > 150)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([n]) => shortSt(n));
    return { line: best.line, via };
  });
}

/** The jog to the start or home, on footpaths. */
export function jogRoute(from: LatLon, to: LatLon): Promise<BikeRoute | null> {
  return cachedRoute('foot', from, to, async () => {
    const [o] = await osrm('foot', [from, to], false);
    return o ? { line: o.line, via: [] } : null;
  });
}

function cachedRoute(kind: string, from: LatLon, to: LatLon, make: () => Promise<BikeRoute | null>) {
  const key = `${kind}:${from[0].toFixed(5)},${from[1].toFixed(5)};${to[0].toFixed(5)},${to[1].toFixed(5)}`;
  const hit = routeCache.get(key);
  if (hit) return hit;
  const p = make().then((r) => {
    if (!r) routeCache.delete(key);
    return r;
  });
  routeCache.set(key, p);
  return p;
}

// ---------- the plan layer ----------

export type Focus = 'all' | 'in' | 'run' | 'out';

/** Draws one plan: run line, bike legs on real streets, crossings, lights, all docks, the docks you use. */
const bikesTxt = (n?: number) => `${n} bike${n === 1 ? '' : 's'}`;

export class PlanLayer {
  private markers: maplibregl.Marker[] = [];
  private seq = 0; // newest draw wins; older async draws stop
  private ready: Promise<void>;
  private plan: Plan | null = null;
  private home: LatLon | null = null;
  private legs: { in: LatLon[] | null; out: LatLon[] | null } = { in: null, out: null };
  private jogs: { in: LatLon[] | null; out: LatLon[] | null } = { in: null, out: null };
  pad = { top: 70, bottom: 200 };

  constructor(private map: maplibregl.Map) {
    this.ready = loaded(map).then(() => {
      for (const id of ['docks', 'bike', 'jog', 'run', 'lights', 'crossings']) map.addSource(id, { type: 'geojson', data: EMPTY });
      map.addLayer({
        id: 'docks',
        type: 'circle',
        source: 'docks',
        minzoom: 12.5,
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 2.5, 16, 5.5],
          'circle-color': '#ffffff',
          'circle-stroke-color': '#2f6fb0',
          'circle-stroke-width': 2,
        },
      });
      map.addLayer({
        id: 'docks-count',
        type: 'symbol',
        source: 'docks',
        minzoom: 15.3,
        layout: {
          'text-field': ['concat', ['to-string', ['get', 'bikes']], ['case', ['==', ['get', 'bikes'], 1], ' bike', ' bikes']],
          'text-font': FONT,
          'text-size': 11,
          'text-offset': [0, 0.9],
          'text-anchor': 'top',
          'text-optional': true,
        },
        paint: { 'text-color': '#2f6fb0', 'text-halo-color': '#fff', 'text-halo-width': 1.5 },
      });
      map.addLayer({
        id: 'bike',
        type: 'line',
        source: 'bike',
        paint: {
          'line-color': '#2f6fb0',
          'line-width': ['interpolate', ['linear'], ['zoom'], 12, 3.5, 17, 6],
          'line-dasharray': [0.1, 1.8],
        },
        layout: { 'line-cap': 'round', 'line-join': 'round' },
      });
      map.addLayer({
        id: 'jog-casing',
        type: 'line',
        source: 'jog',
        paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 6, 17, 11] },
        layout: { 'line-cap': 'round', 'line-join': 'round' },
      });
      map.addLayer({
        id: 'jog',
        type: 'line',
        source: 'jog',
        paint: {
          'line-color': RUN,
          'line-width': ['interpolate', ['linear'], ['zoom'], 12, 3.5, 17, 6.5],
          'line-dasharray': [1.1, 1],
        },
        layout: { 'line-join': 'round' },
      });
      // the run: a soft shadow, a white edge and a thick coloured line, so it reads over busy streets
      map.addLayer({
        id: 'run-shadow',
        type: 'line',
        source: 'run',
        paint: {
          'line-color': 'rgba(0,0,0,0.22)',
          'line-width': ['interpolate', ['linear'], ['zoom'], 12, 11, 17, 21],
          'line-blur': 3,
          'line-translate': [0, 1.5],
        },
        layout: { 'line-cap': 'round', 'line-join': 'round' },
      });
      map.addLayer({
        id: 'run-casing',
        type: 'line',
        source: 'run',
        paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 9, 17, 18] },
        layout: { 'line-cap': 'round', 'line-join': 'round' },
      });
      map.addLayer({
        id: 'run',
        type: 'line',
        source: 'run',
        paint: { 'line-color': RUN, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 5.5, 17, 12] },
        layout: { 'line-cap': 'round', 'line-join': 'round' },
      });
      map.addLayer({
        id: 'lights',
        type: 'circle',
        source: 'lights',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 3.5, 17, 6],
          'circle-color': '#ffffff',
          'circle-stroke-color': '#d4452f',
          'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 12, 2, 17, 3],
        },
      });
      map.addLayer({
        id: 'crossings',
        type: 'symbol',
        source: 'crossings',
        minzoom: 13.5,
        layout: {
          'text-field': ['get', 'name'],
          'text-font': FONT,
          'text-size': 12,
          'text-variable-anchor': ['left', 'right', 'top', 'bottom'],
          'text-radial-offset': 0.9,
          'text-justify': 'auto',
          'text-optional': true,
        },
        paint: { 'text-color': INK, 'text-halo-color': '#fff', 'text-halo-width': 2 },
      });

      // tap any dock: name and live counts
      map.on('click', 'docks', (e) => {
        const f = e.features?.[0];
        if (!f) return;
        const p = f.properties as { name: string; bikes: number; free: number };
        new maplibregl.Popup({ closeButton: false, offset: 8, className: 'dockpop' })
          .setLngLat((f.geometry as GeoJSON.Point).coordinates as [number, number])
          .setHTML(`<b>${esc(p.name)}</b><br>${p.bikes} classic bikes · ${p.free} free docks`)
          .addTo(map);
      });
      map.on('mouseenter', 'docks', () => (map.getCanvas().style.cursor = 'pointer'));
      map.on('mouseleave', 'docks', () => (map.getCanvas().style.cursor = ''));
    });
  }

  private src(id: string) {
    return this.map.getSource(id) as maplibregl.GeoJSONSource;
  }

  private add(at: LatLon, el: HTMLElement, anchor: maplibregl.PositionAnchor = 'center') {
    this.markers.push(new maplibregl.Marker({ element: el, anchor }).setLngLat(ll(at)).addTo(this.map));
  }

  async setDocks(stations: LiveStation[] | null) {
    await this.ready;
    this.src('docks').setData({
      type: 'FeatureCollection',
      features: (stations ?? []).map((s) => ({
        type: 'Feature',
        properties: { name: s.name, bikes: s.classicBikes, free: s.freeDocks },
        geometry: { type: 'Point', coordinates: ll(s.at) },
      })),
    });
  }

  async clear(center?: LatLon) {
    const mine = ++this.seq;
    await this.ready;
    if (mine !== this.seq) return;
    this.wipe();
    this.plan = null;
    if (center) this.map.jumpTo({ center: ll(center), zoom: 14 });
  }

  private wipe() {
    for (const m of this.markers) m.remove();
    this.markers = [];
    for (const id of ['bike', 'jog', 'run', 'lights', 'crossings']) this.src(id).setData(EMPTY);
  }

  private setBike() {
    const lines = [this.legs.in, this.legs.out].filter((x): x is LatLon[] => !!x).map((l) => l.map(ll));
    this.src('bike').setData({ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: lines } });
  }

  private setJog() {
    const lines = [this.jogs.in, this.jogs.out].filter((x): x is LatLon[] => !!x).map((l) => l.map(ll));
    this.src('jog').setData({ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: lines } });
  }

  async draw(p: Plan, home: LatLon, focus: Focus = 'all', homeLabel = 'Home') {
    const mine = ++this.seq;
    await this.ready;
    if (mine !== this.seq) return;
    this.wipe();
    this.plan = p;
    this.home = home;

    // home stands in for the home dock when there's no live data
    const inFrom = p.rideIn?.pickup?.at ?? p.rideIn?.from;
    const outTo = p.rideOut?.dropoff?.at ?? p.rideOut?.to;

    // straight lines first, real streets as soon as the router answers
    this.legs = {
      in: p.rideIn && inFrom ? [inFrom, p.rideIn.to] : null,
      out: p.rideOut && outTo ? [p.rideOut.from, outTo] : null,
    };
    this.setBike();
    void Promise.all([
      this.legs.in ? bikeRoute(this.legs.in[0], this.legs.in[1]) : null,
      this.legs.out ? bikeRoute(this.legs.out[0], this.legs.out[1]) : null,
    ]).then(([a, b]) => {
      if (mine !== this.seq) return;
      if (a) this.legs.in = a.line;
      if (b) this.legs.out = b.line;
      this.setBike();
    });

    // jogs to the start and home: part of the run, drawn dashed
    const jogOutFrom = p.geometry[p.geometry.length - 1];
    this.jogs = {
      in: p.jogIn ? [p.jogIn.from, p.geometry[0]] : null,
      out: p.jogOut ? [jogOutFrom, p.jogOut.to] : null,
    };
    this.setJog();
    void Promise.all([
      this.jogs.in ? jogRoute(this.jogs.in[0], this.jogs.in[1]) : null,
      this.jogs.out ? jogRoute(this.jogs.out[0], this.jogs.out[1]) : null,
    ]).then(([a, b]) => {
      if (mine !== this.seq) return;
      if (a) this.jogs.in = a.line;
      if (b) this.jogs.out = b.line;
      this.setJog();
    });

    this.drawIn(p.geometry, mine);
    this.src('lights').setData({
      type: 'Feature',
      properties: {},
      geometry: { type: 'MultiPoint', coordinates: p.lights.map(ll) },
    });
    this.src('crossings').setData({
      type: 'FeatureCollection',
      features: p.crossings.map((c) => ({
        type: 'Feature',
        properties: { name: c.name },
        geometry: { type: 'Point', coordinates: ll(c.at) },
      })),
    });

    // km markers along the way out
    const path = p.turnaround ? p.geometry.slice(0, Math.ceil(p.geometry.length / 2)) : p.geometry;
    const len = lineLength(path);
    for (let k = 1000; k < len - 150; k += 1000) {
      const el = document.createElement('div');
      el.className = 'km';
      el.textContent = `${k / 1000} km`;
      this.add(pointAlong(path, k), el);
    }

    // home, and the docks you actually use, labelled
    this.add(home, dotEl('home', homeLabel));
    // one label per dock; a dock you both drop at and grab from says both
    const tags = new Map<string, { at: LatLon; parts: string[] }>();
    const tag = (s: { id: string; at: LatLon } | null | undefined, text: string) => {
      if (!s) return;
      const t = tags.get(s.id) ?? { at: s.at, parts: [] };
      if (!t.parts.includes(text)) t.parts.push(text);
      tags.set(s.id, t);
    };
    tag(p.rideIn?.pickup, `Grab · ${bikesTxt(p.rideIn?.pickup?.classicBikes)}`);
    tag(p.startDock?.station, `Drop · ${p.startDock?.station.freeDocks} free`);
    tag(p.endDock?.station, `Grab · ${bikesTxt(p.endDock?.station.classicBikes)}`);
    tag(p.rideOut?.dropoff, `Drop · ${p.rideOut?.dropoff?.freeDocks} free`);
    for (const t of tags.values()) this.add(t.at, tagEl(t.parts.join(', ')), 'left');

    if (p.turnaround) this.add(p.turnaround.at, dotEl('turn', 'Turn around'));
    else if (haversine(p.geometry[0], p.geometry[p.geometry.length - 1]) > 30)
      this.add(p.geometry[p.geometry.length - 1], dotEl('finish', 'Finish'));
    this.add(p.geometry[0], dotEl('start', 'Start'));

    this.focus(focus, false);
  }

  /** Draw the run line from start to finish over a moment, like it's being traced. */
  private drawIn(geom: LatLon[], mine: number) {
    const set = (g: LatLon[]) =>
      this.src('run').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: g.map(ll) } });
    const total = lineLength(geom);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || total < 50) return set(geom);
    const t0 = performance.now();
    const MS = 900;
    const tick = (now: number) => {
      if (mine !== this.seq) return;
      const k = Math.min(1, (now - t0) / MS);
      const e = 1 - Math.pow(1 - k, 3);
      set(k >= 1 ? geom : sliceTo(geom, total * e));
      if (k < 1) requestAnimationFrame(tick);
    };
    set(geom.slice(0, 1).concat(geom.slice(0, 1)));
    requestAnimationFrame(tick);
  }

  /** Frame part of the plan: the whole thing, one bike leg, or the run. */
  focus(what: Focus, animate = true) {
    const p = this.plan;
    if (!p || !this.home) return;
    const pts: LatLon[] = [];
    const inLeg = this.legs.in ?? this.jogs.in;
    const outLeg = this.legs.out ?? this.jogs.out;
    if (what === 'in' && inLeg) pts.push(...inLeg, this.home, p.geometry[0]);
    else if (what === 'out' && outLeg) pts.push(...outLeg, this.home);
    else if (what === 'run') pts.push(...p.geometry);
    else {
      pts.push(...p.geometry, this.home);
      for (const l of [this.legs.in, this.legs.out, this.jogs.in, this.jogs.out]) if (l) pts.push(...l);
    }
    const b = new maplibregl.LngLatBounds();
    for (const pt of pts) b.extend(ll(pt));
    this.map.fitBounds(b, {
      padding: { top: this.pad.top, bottom: this.pad.bottom, left: 30, right: 120 },
      duration: animate ? 600 : 0,
      maxZoom: 16.5,
    });
  }
}
