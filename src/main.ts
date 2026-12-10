import * as maplibregl from 'maplibre-gl';
import './style.css';
import { loadDocks, type DockData } from './docks';
import type { LatLon } from './geo';
import { bikeRoute, createMap, dotEl, PlanLayer, type Focus } from './mapview';
import { planFromSpec, planRun, sunFor, type Plan, type PlanResult, type Settings } from './plan';
import { store, type SavedRoute } from './store';
import type { Network } from './types';

// ---------- state ----------

const app = document.getElementById('app')!;
let net: Network;
let settings: Settings = store.settings();
let duration = settings.lastDuration;
let whenAt: Date | null = null; // null = now
let recent: string[] = [];
let current: Plan | null = null;
let lastResult: PlanResult | null = null;
let docks: DockData | null = null;
let savedMode: SavedRoute | null = null;
let planMap: maplibregl.Map | null = null;
let planLayers: PlanLayer | null = null;
/** Where this trip starts and ends. null = your set location (home). Not saved: resets on reload. */
let startAt: { label: string; ll: LatLon } | null = null;

const DOWNTOWN: LatLon = [43.65, -79.38];

// ---------- small helpers ----------

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function time(d: Date): string {
  return d
    .toLocaleTimeString('en-US', { timeZone: 'America/Toronto', hour: 'numeric', minute: '2-digit' })
    .replace(' AM', ' am')
    .replace(' PM', ' pm');
}

function dayLabel(d: Date): string {
  return d.toLocaleDateString('en-US', { timeZone: 'America/Toronto', weekday: 'short' });
}

function directions(from: LatLon, to: LatLon): string {
  return `https://www.google.com/maps/dir/?api=1&origin=${from[0]},${from[1]}&destination=${to[0]},${to[1]}&travelmode=bicycling`;
}

const svg = (d: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const I = {
  run: svg('<circle cx="13" cy="4" r="1"/><path d="M4 17l5 1l.75-1.5"/><path d="M15 21v-4l-4-3l1-6"/><path d="M7 12V9l5-1l3 3l3 1"/>'),
  light: svg('<rect x="7" y="2" width="10" height="20" rx="5"/><circle cx="12" cy="7" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="17" r="1"/>'),
  bike: svg('<circle cx="5" cy="18" r="3"/><circle cx="19" cy="18" r="3"/><path d="M12 19v-4l-3-3l5-4l2 3h3"/><circle cx="17" cy="5" r="1"/>'),
  home: svg('<path d="M5 12H3l9-9l9 9h-2"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/><path d="M9 21v-6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v6"/>'),
  heart: svg('<path d="M19.5 12.572L12 20l-7.5-7.428A5 5 0 1 1 12 6.006a5 5 0 1 1 7.5 6.572"/>'),
  left: svg('<path d="M5 12h14M5 12l6 6M5 12l6-6"/>'),
  flag: svg('<path d="M5 5a5 5 0 0 1 7 0a5 5 0 0 0 7 0v9a5 5 0 0 1-7 0a5 5 0 0 0-7 0z"/><path d="M5 21v-7"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>'),
};

const ICON = {
  star: '<svg viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>',
  gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
};

function homeLL(): LatLon {
  if (startAt) return startAt.ll;
  return settings.home ? [settings.home.lat, settings.home.lon] : DOWNTOWN;
}

/** Settings with the trip's start standing in for home. */
function tripSettings(): Settings {
  return startAt ? { ...settings, home: { lat: startAt.ll[0], lon: startAt.ll[1] } } : settings;
}

const backWord = () => (startAt ? 'back' : 'home');

function destroyPlanMap() {
  document.body.classList.remove('mapmode');
  planMap?.remove();
  planMap = null;
  planLayers = null;
}

// ---------- plan screen ----------
// Full-screen map, one chip to tweak, one small card. Go walks through the plan a step at a time.

const DURATIONS = [20, 30, 45, 60, 90];

function whenOptions(): { label: string; at: Date | null }[] {
  const now = new Date();
  const out: { label: string; at: Date | null }[] = [{ label: 'Now', at: null }];
  const h = new Date(now);
  h.setMinutes(0, 0, 0);
  for (let i = 1; i <= 3; i++) {
    const d = new Date(h.getTime() + i * 3600000);
    out.push({ label: time(d).replace(':00', ''), at: d });
  }
  // tomorrow 7 am, Toronto time (the phone is in Toronto, so local time is fine)
  const t = new Date(now);
  t.setDate(t.getDate() + 1);
  t.setHours(7, 0, 0, 0);
  out.push({ label: `${dayLabel(t)} 7 am`, at: t });
  return out;
}

function renderPlanShell() {
  destroyPlanMap();
  document.body.classList.add('mapmode');
  app.innerHTML = `
    <div class="mapfull" id="map"></div>
    <div class="topbar">
      <div class="durs" id="durs"></div>
      <div class="tb-right">
        <button class="chip round" id="tweak" aria-label="When and where from">${I.clock}</button>
        <button class="chip round" id="go-settings" aria-label="Settings">${ICON.gear}</button>
      </div>
    </div>
    <div class="tweakrow" id="tweakrow" hidden></div>
    <button class="mapkey" id="mapkey" hidden></button>
    <div class="bottom" id="card"></div>
  `;
  planMap = createMap('map', homeLL(), 14);
  planLayers = new PlanLayer(planMap);
  planMap.on('click', () => {
    if (!document.body.classList.contains('picking')) setSheet(false);
  });
  document.getElementById('go-settings')!.onclick = () => renderSettings(false);
  document.getElementById('tweak')!.onclick = () => toggleTweak();
  updateControls();
}

/** Minutes up top as one row of chips; a saved route shows its own chip instead. */
function updateControls() {
  const box = document.getElementById('durs');
  if (!box) return;
  document.getElementById('tweak')?.classList.toggle('flag', !!(whenAt || startAt));
  if (savedMode) {
    box.innerHTML = `<button class="chip" id="unsave">Saved route ✕</button>`;
    document.getElementById('unsave')!.onclick = () => {
      savedMode = null;
      recent = [];
      updateControls();
      void replan();
    };
    return;
  }
  const durs = DURATIONS.includes(duration) ? DURATIONS : [...DURATIONS, duration].sort((a, b) => a - b);
  box.innerHTML = durs.map((d) => `<button class="${d === duration ? 'on' : ''}" data-dur="${d}">${d}</button>`).join('');
  box.querySelectorAll<HTMLElement>('[data-dur]').forEach((b) => {
    b.onclick = () => {
      if (+b.dataset.dur! === duration) return;
      duration = +b.dataset.dur!;
      settings = { ...settings, lastDuration: duration };
      store.saveSettings(settings);
      afterTweak();
    };
  });
}

function toggleTweak(open?: boolean) {
  const row = document.getElementById('tweakrow')!;
  const show = open ?? row.hidden;
  row.hidden = !show;
  if (!show) return;
  const whens = whenOptions();
  const isWhen = (w: Date | null) => (w === null ? whenAt === null : !!whenAt && Math.abs(whenAt.getTime() - w.getTime()) < 60000);
  row.innerHTML = `
    <div class="chips">${whens.map((w, i) => `<button class="chip${isWhen(w.at) ? ' on' : ''}" data-when="${i}">${w.label}</button>`).join('')}</div>
    <div class="chips"><button class="chip${!startAt ? ' on' : ''}" data-from="home">From home</button><button class="chip${startAt?.label === 'here' ? ' on' : ''}" data-from="here">From here</button><button class="chip${startAt?.label === 'pin' ? ' on' : ''}" data-from="pin">Pick on map</button></div>`;
  row.querySelectorAll<HTMLElement>('[data-when]').forEach((b) => {
    b.onclick = () => {
      whenAt = whens[+b.dataset.when!].at;
      afterTweak();
    };
  });
  row.querySelectorAll<HTMLElement>('[data-from]').forEach((b) => {
    b.onclick = () => {
      const f = b.dataset.from;
      if (f === 'home') {
        startAt = null;
        afterTweak();
      } else if (f === 'here') {
        b.textContent = 'Finding you…';
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            startAt = { label: 'here', ll: [+pos.coords.latitude.toFixed(5), +pos.coords.longitude.toFixed(5)] };
            afterTweak();
          },
          () => {
            b.textContent = "Can't find you";
          },
          { enableHighAccuracy: true, timeout: 10000 },
        );
      } else {
        startPicking();
      }
    };
  });
}

/** Drag the map under a fixed pin to set where this trip starts. */
function startPicking() {
  toggleTweak(false);
  document.body.classList.add('picking');
  void planLayers?.clear();
  const card = document.getElementById('card')!;
  card.innerHTML = `<div class="card"><div class="big">Move the map to where you're starting</div><div class="actions"><button class="btn" id="pick-cancel">Cancel</button><button class="btn primary" id="pick-ok">Start here</button></div></div>`;
  const pin = document.createElement('div');
  pin.className = 'pickpin';
  pin.innerHTML = '<svg viewBox="0 0 24 36"><path d="M12 35s10-12.4 10-22A10 10 0 0 0 2 13c0 9.6 10 22 10 22z"/><circle cx="12" cy="13" r="3.6"/></svg>';
  document.body.appendChild(pin);
  const done = () => {
    pin.remove();
    document.body.classList.remove('picking');
  };
  document.getElementById('pick-cancel')!.onclick = () => {
    done();
    renderPlan();
  };
  document.getElementById('pick-ok')!.onclick = () => {
    const c = planMap!.getCenter();
    done();
    startAt = { label: 'pin', ll: [+c.lat.toFixed(5), +c.lng.toFixed(5)] };
    afterTweak();
  };
}

function afterTweak() {
  recent = [];
  toggleTweak(false);
  updateControls();
  void replan();
}

async function replan() {
  const when = whenAt ?? new Date();
  const card = document.getElementById('card');
  if (card && !current) card.innerHTML = `<div class="deck"><div class="card runcard empty">Finding a run…</div></div>`;
  docks = await loadDocks();
  void planLayers?.setDocks(docks?.stations ?? null);
  const stations = docks?.stations ?? null;
  if (savedMode) {
    current = planFromSpec({ net, settings: tripSettings(), when, stations }, savedMode.spec);
    lastResult = null;
  } else {
    lastResult = planRun({ net, settings: tripSettings(), durationMin: duration, when, stations, hidden: store.hidden(), recent });
    current = lastResult.plan;
    if (current) {
      recent = [...recent.filter((k) => k !== current!.key), current.key].slice(-5);
    }
  }
  renderPlan();
}

/** Fit the map above the card, so nothing hides under it. */
function fitAboveCard(focus: Focus, animate: boolean) {
  const card = document.getElementById('card');
  if (!planLayers || !card) return;
  const key = document.getElementById('mapkey');
  const keyBottom = key && !key.hidden ? key.offsetTop + key.offsetHeight + 12 : 72;
  planLayers.pad = { top: Math.max(72, keyBottom), bottom: card.offsetHeight + 24 };
  planLayers.focus(focus, animate);
}

let sheetOpen = false;

function renderPlan() {
  const card = document.getElementById('card')!;
  if (!current) {
    const msg = !tripSettings().home
      ? 'Set your home first.'
      : `Nothing fits ${duration} min right now. Try a shorter run or a different time.`;
    card.innerHTML = `<div class="deck"><div class="card runcard empty">${msg}</div></div>`;
    renderKey();
    void planLayers?.clear(homeLL());
    return;
  }
  renderCard();
  renderKey();
  void planLayers?.draw(current, homeLL(), 'all', startAt ? 'Start' : 'Home').then(() => fitAboveCard('all', false));
}

const kmTxt = (m: number) => `${(m / 1000).toFixed(1)} km`;

// ---------- map key: what each line and dot means, as an instruction ----------

const SW = {
  home: '<svg viewBox="0 0 28 14"><circle cx="14" cy="7" r="4.5" fill="#6b6b6b" stroke="#fff" stroke-width="2"/></svg>',
  start: '<svg viewBox="0 0 28 14"><circle cx="14" cy="7" r="5.5" fill="#16a571" stroke="#fff" stroke-width="2"/></svg>',
  run: '<svg viewBox="0 0 28 14"><path d="M3 7h22" stroke="#fff" stroke-width="9" stroke-linecap="round"/><path d="M3 7h22" stroke="#16a571" stroke-width="5.5" stroke-linecap="round"/></svg>',
  turn: '<svg viewBox="0 0 28 14"><circle cx="14" cy="7" r="4.6" fill="#fff" stroke="#16a571" stroke-width="3"/></svg>',
  jog: '<svg viewBox="0 0 28 14"><path d="M3 7h22" stroke="#16a571" stroke-width="3.5" stroke-dasharray="5 3.5"/></svg>',
  bike: '<svg viewBox="0 0 28 14"><path d="M4 7h21" stroke="#2f6fb0" stroke-width="3.5" stroke-linecap="round" stroke-dasharray="0.1 6"/></svg>',
  dock: '<svg viewBox="0 0 28 14"><circle cx="14" cy="7" r="4" fill="#fff" stroke="#2f6fb0" stroke-width="2"/></svg>',
  light: '<svg viewBox="0 0 28 14"><circle cx="14" cy="7" r="4" fill="#fff" stroke="#d4452f" stroke-width="2"/></svg>',
};
let keyOpen = localStorage.getItem('dockrun.key') !== 'closed';

function renderKey() {
  const el = document.getElementById('mapkey');
  if (!el) return;
  const p = current;
  el.hidden = !p;
  if (!p) return;
  if (!keyOpen) {
    el.className = 'mapkey closed';
    el.innerHTML = 'Key';
  } else {
    const jog = p.jogIn && p.jogOut ? 'Jog there and back' : p.jogIn ? 'Jog to the start' : p.jogOut ? `Jog ${backWord()}` : '';
    const bike = p.rideIn && p.rideOut ? 'Bike there and back' : p.rideIn ? 'Bike to the start' : p.rideOut ? `Bike ${backWord()}` : '';
    const rows: [string, string][] = [
      [SW.home, startAt ? 'Your start point' : 'Home'],
      [SW.start, 'Start running here'],
      [SW.run, 'Run this'],
      [SW.turn, p.type === 'oab' ? 'Turn around, run back' : 'Finish'],
      ...(jog ? [[SW.jog, jog] as [string, string]] : []),
      ...(bike ? [[SW.bike, bike] as [string, string]] : []),
      [SW.light, 'Traffic light'],
      [SW.dock, 'Bike Share dock'],
    ];
    el.className = 'mapkey';
    el.innerHTML = rows.map(([sw, t]) => `<span>${sw}${t}</span>`).join('');
  }
  el.onclick = () => {
    keyOpen = !keyOpen;
    localStorage.setItem('dockrun.key', keyOpen ? 'open' : 'closed');
    renderKey();
  };
}

const bikes = (n: number) => `${n} bike${n === 1 ? '' : 's'}`;
const clock = (d: Date) => time(d).replace(/ (am|pm)$/, '');

/** Sun fact for the small line above the title. */
function sunBit(p: Plan): string {
  const sun = sunFor(whenAt ?? new Date());
  const end = new Date(p.runStart.getTime() + p.runMin * 60000);
  if (p.darkWarning || end > sun.dusk || p.runStart < sun.dawn) return `dark by ${clock(sun.dusk)}`;
  if (Math.abs(end.getTime() - sun.dusk.getTime()) < 2 * 3600 * 1000) return `sunset ${clock(sun.sunset)}`;
  return '';
}

let enterFrom: 'right' | null = null;

/** The card: what the run is in big type, the numbers as icons. Tap for how to get there; swipe for another. */
function renderCard() {
  const p = current!;
  const card = document.getElementById('card')!;
  const lights = p.lights.length;
  const startName = net.nodes[p.start].name;
  const fromWhere = startAt ? 'your start' : 'home';
  const note =
    (p.darkWarning && "Parts of this are unlit and it'll be dark.") ||
    (!docks && "Can't reach Bike Share right now, so no dock counts.") ||
    (lastResult?.relaxed && 'Nothing fit exactly, so this one stretches a little.') ||
    '';

  const extra = [whenAt ? `${dayLabel(whenAt)} ${time(whenAt)}` : '', startAt ? (startAt.label === 'here' ? 'from here' : 'from pin') : '', sunBit(p)]
    .filter(Boolean)
    .map((t) => ` · ${t}`)
    .join('');
  const bikeMin = (p.rideIn?.minutes ?? 0) + (p.rideOut?.minutes ?? 0);

  const there = p.jogIn
    ? `<b>Jog ${kmTxt(p.jogIn.m)}</b> to ${esc(startName)}`
    : p.rideIn
      ? `<b>Bike ${p.rideIn.minutes} min</b> to ${esc(startName)}<span data-leg="in"></span>
        <div class="secondary">${p.rideIn.pickup ? `Grab at ${esc(p.rideIn.pickup.name)} · ${bikes(p.rideIn.pickup.classicBikes)}` : lastResult?.noBikesNearHome ? `No bikes near ${fromWhere} right now` : `Grab one near ${fromWhere}`}${p.startDock ? ` → dock at ${esc(p.startDock.station.name)} · ${p.startDock.station.freeDocks} free` : ''}
        · <a class="dir" href="${directions(p.rideIn.pickup?.at ?? p.rideIn.from, p.rideIn.to)}" target="_blank" rel="noopener">Directions</a></div>`
      : '';
  const turn =
    p.type === 'oab'
      ? `<b>Turn around at ${esc(p.turnaround?.near ?? 'the far end')}</b>`
      : `<b>Finish at ${esc(net.nodes[p.end].name)}</b>`;
  const back = p.jogOut
    ? `<b>Jog ${kmTxt(p.jogOut.m)}</b> ${backWord()}`
    : p.rideOut
      ? `<b>Bike ${p.rideOut.minutes} min</b> ${backWord()}<span data-leg="out"></span>
        <div class="secondary">${p.endDock ? `Grab at ${esc(p.endDock.station.name)} · ${bikes(p.endDock.station.classicBikes)}` : 'Grab one at the nearest dock'}${p.rideOut.dropoff ? ` → dock at ${esc(p.rideOut.dropoff.name)} · ${p.rideOut.dropoff.freeDocks} free` : ''}
        · <a class="dir" href="${directions(p.endDock?.station.at ?? p.rideOut.from, p.rideOut.dropoff?.at ?? p.rideOut.to)}" target="_blank" rel="noopener">Directions</a></div>`
      : '';

  const saved = store.saved().some((s) => s.key === p.key);
  card.innerHTML = `
    <div class="deck">
      <div class="ghost"></div>
      <div class="card runcard${sheetOpen ? ' open' : ''}${enterFrom ? ' enter' : ''}" id="runcard">
        <div class="kind">${esc(p.kind)}${esc(extra)}</div>
        <div class="title">${esc(p.title)}</div>
        <div class="stats">
          <span>${I.run}${kmTxt(p.totalM)}</span>
          <span>${I.light}${lights}</span>
          ${bikeMin ? `<span>${I.bike}${bikeMin} min</span>` : ''}
          <span>${I.home}${clock(p.homeBy)}</span>
        </div>
        ${
          sheetOpen
            ? `<div class="legs">
          ${there ? `<div class="leg" data-focus="in">${p.jogIn ? I.run : I.bike}<div>${there}</div></div>` : ''}
          <div class="leg" data-focus="run">${I.flag}<div>${turn}</div></div>
          ${back ? `<div class="leg" data-focus="out">${p.jogOut ? I.run : I.bike}<div>${back}</div></div>` : ''}
          ${note ? `<div class="note">${esc(note)}</div>` : ''}
          <button class="link quiet" id="hide">Never show this one</button>
        </div>`
            : ''
        }
        <div class="swipe">
          <button id="another">${I.left}Swipe for another</button>
          <button id="save" class="${saved ? 'on' : ''}">${I.heart}${saved ? 'Saved' : 'Save'}</button>
        </div>
      </div>
    </div>`;
  enterFrom = null;

  const el = document.getElementById('runcard')!;
  let dragged = false;
  el.onclick = (e) => {
    const t = e.target as HTMLElement;
    if (dragged || t.closest('a,button,[data-focus]')) return;
    setSheet(!sheetOpen);
  };
  document.getElementById('another')!.onclick = () => flyAway(el);
  document.getElementById('save')!.onclick = () => toggleSave(p);
  document.getElementById('hide')?.addEventListener('click', () => {
    if (!confirm('Never show this route again?')) return;
    store.hide(p.key);
    store.setSaved(store.saved().filter((s) => s.key !== p.key));
    savedMode = null;
    updateControls();
    flyAway(el);
  });
  card.querySelectorAll<HTMLElement>('[data-focus]').forEach((row) => {
    row.onclick = (e) => {
      if ((e.target as HTMLElement).closest('a')) return;
      fitAboveCard(row.dataset.focus as Focus, true);
    };
  });
  // fill in "via ..." when the bike router answers
  card.querySelectorAll<HTMLElement>('[data-leg]').forEach((span) => {
    const leg = span.dataset.leg === 'in' ? p.rideIn : p.rideOut;
    if (!leg) return;
    const from = span.dataset.leg === 'in' ? (leg.pickup?.at ?? leg.from) : leg.from;
    const to = span.dataset.leg === 'in' ? leg.to : (leg.dropoff?.at ?? leg.to);
    void bikeRoute(from, to).then((r) => {
      if (r?.via.length) span.textContent = ` via ${r.via.join(' and ')}`;
    });
  });

  // swipe: left for another, right to save
  let x0 = 0;
  let y0 = 0;
  let dx = 0;
  let id: number | null = null;
  el.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('a,button')) return;
    id = e.pointerId;
    x0 = e.clientX;
    y0 = e.clientY;
    dx = 0;
    dragged = false;
  });
  el.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    dx = e.clientX - x0;
    if (!dragged && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(e.clientY - y0)) {
      dragged = true;
      el.setPointerCapture(e.pointerId);
      el.classList.add('drag');
    }
    if (dragged) el.style.transform = `translateX(${dx}px) rotate(${dx / 22}deg)`;
  });
  const up = (e: PointerEvent) => {
    if (e.pointerId !== id) return;
    id = null;
    el.classList.remove('drag');
    if (!dragged) return;
    if (dx < -80) return flyAway(el);
    el.style.transform = '';
    if (dx > 80 && !store.saved().some((s) => s.key === p.key)) toggleSave(p);
    setTimeout(() => (dragged = false), 0);
  };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}

/** Toss the card off to the left and deal the next one. */
function flyAway(el: HTMLElement) {
  if (savedMode) {
    savedMode = null;
    recent = [];
    updateControls();
  }
  el.classList.remove('drag');
  el.classList.add('gone');
  sheetOpen = false;
  setTimeout(() => {
    enterFrom = 'right';
    void replan();
  }, 220);
}

function setSheet(open: boolean) {
  if (open === sheetOpen || !current) return;
  sheetOpen = open;
  renderCard();
  fitAboveCard('all', true);
}

function toggleSave(p: Plan) {
  const list = store.saved();
  const i = list.findIndex((s) => s.key === p.key);
  if (i >= 0) list.splice(i, 1);
  else {
    list.unshift({
      key: p.key,
      name: p.name,
      km: Math.round(p.runM / 100) / 10,
      daytimeOnly: p.daytimeOnly,
      spec: { type: p.type, start: p.start, end: p.end, steps: p.steps, turnaroundM: p.turnaroundM },
    });
  }
  store.setSaved(list);
  const btn = document.getElementById('save');
  if (btn) {
    btn.classList.toggle('on', i < 0);
    btn.innerHTML = `${I.heart}${i < 0 ? 'Saved' : 'Save'}`;
    if (i < 0) {
      btn.classList.remove('pop');
      void btn.offsetWidth;
      btn.classList.add('pop');
    }
  }
}

// ---------- saved screen ----------

function renderSaved() {
  destroyPlanMap();
  const list = store.saved();
  app.innerHTML = `
    <div class="top"><button class="back" id="back">‹ Settings</button><div></div></div>
    <h1 class="page">Saved routes</h1>
    ${
      list.length
        ? `<div class="group">${list
            .map(
              (s, i) => `
          <div class="item saved-item" data-i="${i}">
            <div><span class="name">${esc(s.name)}</span>${s.daytimeOnly ? '<span class="tag">Daytime only</span>' : ''}
              <div class="secondary">${s.km.toFixed(1)} km</div></div>
            <button class="link" data-remove="${i}">Remove</button>
          </div>`,
            )
            .join('')}</div>`
        : `<p class="lead">Nothing saved yet. Swipe a route right to save it.</p>`
    }`;
  document.getElementById('back')!.onclick = () => renderSettings(false);
  app.querySelectorAll<HTMLElement>('[data-remove]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      const l = store.saved();
      l.splice(+b.dataset.remove!, 1);
      store.setSaved(l);
      renderSaved();
    };
  });
  app.querySelectorAll<HTMLElement>('.saved-item').forEach((row) => {
    row.onclick = () => {
      savedMode = store.saved()[+row.dataset.i!];
      current = null;
      renderPlanShell();
      void replan();
    };
  });
}

// ---------- settings / onboarding ----------

function stepperHtml(id: string, label: string) {
  return `<div class="pill stepper"><button data-step="${id}" data-d="-1" aria-label="Less">−</button><span id="v-${id}">${label}</span><button data-step="${id}" data-d="1" aria-label="More">+</button></div>`;
}

function paceLabel(sec: number) {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')} /km`;
}

function renderSettings(onboarding: boolean) {
  destroyPlanMap();
  let draft: Settings = { ...settings };
  let pin: LatLon = settings.home ? [settings.home.lat, settings.home.lon] : DOWNTOWN;

  app.innerHTML = `
    ${onboarding ? `<div class="top"><div class="title">Dockrun 🏃</div></div>` : `<div class="top"><button class="back" id="back">‹ Back</button><div></div></div>`}
    <h1 class="page">${onboarding ? "Where's home?" : 'Settings'}</h1>
    ${onboarding ? '<p class="lead">Drag the pin to your place. It stays on this phone.</p>' : ''}
    <div class="group">
      <div class="homemap" id="homemap"></div>
      <div class="item">${onboarding ? '<button class="btn" id="locate" style="flex:1">Use my location</button>' : '<span>Home</span><button class="btn" id="locate">Use my location</button>'}</div>
    </div>
    ${
      onboarding
        ? `<div class="actions"><button class="btn primary" id="save-home">Save</button></div>`
        : `
    <div class="group">
      <div class="item"><div>Easy pace<div class="secondary">The pace you can chat at.</div></div>${stepperHtml('pace', paceLabel(draft.paceSecPerKm))}</div>
      <div class="item"><span>Max bike ride, weekdays</span>${stepperHtml('wk', `${draft.capWeekday} min`)}</div>
      <div class="item"><span>Max bike ride, weekends</span>${stepperHtml('we', `${draft.capWeekend} min`)}</div>
      <div class="item"><span>Bike Share pass</span><div class="seg">
        <button data-pass="30" class="${draft.passMinutes === 30 ? 'on' : ''}">Annual 30</button>
        <button data-pass="45" class="${draft.passMinutes === 45 ? 'on' : ''}">Annual 45</button></div></div>
    </div>
    <div class="group">
      <div class="item saved-link" id="go-saved"><span>Saved routes</span><span class="secondary">${store.saved().length} ›</span></div>
      <div class="item"><span>Backup</span><div style="display:flex;gap:8px">
        <button class="btn" id="export">Export</button><button class="btn" id="import">Import</button></div></div>
    </div>
    <div class="group">
      <div class="item"><div>Home is only saved on this phone<div class="secondary">Never sent anywhere. Clear it before you hand your phone over.</div></div><button class="btn" id="forget">Forget</button></div>
    </div>
    <input type="file" id="import-file" accept="application/json,.json" hidden />
    <p class="lead" style="margin-top:12px">Bike rides are capped 5 min under your pass so you never pay extra.</p>`
    }`;

  const map = createMap('homemap', pin, 15);
  const marker = new maplibregl.Marker({ element: dotEl('pin'), draggable: true }).setLngLat([pin[1], pin[0]]).addTo(map);
  const commitHome = () => {
    draft = { ...draft, home: { lat: +pin[0].toFixed(5), lon: +pin[1].toFixed(5) } };
    if (!onboarding) save();
  };
  marker.on('dragend', () => {
    const p = marker.getLngLat();
    pin = [p.lat, p.lng];
    commitHome();
  });
  map.on('click', (e: maplibregl.MapMouseEvent) => {
    pin = [e.lngLat.lat, e.lngLat.lng];
    marker.setLngLat([pin[1], pin[0]]);
    commitHome();
  });
  document.getElementById('locate')!.onclick = () => {
    navigator.geolocation?.getCurrentPosition(
      (pos) => {
        pin = [pos.coords.latitude, pos.coords.longitude];
        marker.setLngLat([pin[1], pin[0]]);
        map.easeTo({ center: [pin[1], pin[0]], zoom: 16 });
        commitHome();
      },
      () => alert("Couldn't get your location. Drag the pin instead."),
      { enableHighAccuracy: true, timeout: 10000 },
    );
  };

  const save = () => {
    settings = draft;
    store.saveSettings(settings);
  };

  const leave = () => {
    map.remove();
    recent = [];
    current = null;
    renderPlanShell();
    void replan();
  };

  if (onboarding) {
    document.getElementById('save-home')!.onclick = () => {
      draft = { ...draft, home: { lat: +pin[0].toFixed(5), lon: +pin[1].toFixed(5) } };
      save();
      leave();
    };
    return;
  }

  document.getElementById('back')!.onclick = leave;
  document.getElementById('forget')!.onclick = () => {
    if (!confirm('Forget your home on this phone? Saved routes stay.')) return;
    settings = { ...settings, home: null };
    store.saveSettings(settings);
    startAt = null;
    current = null;
    map.remove();
    renderSettings(true);
  };
  document.getElementById('go-saved')!.onclick = () => {
    map.remove();
    renderSaved();
  };
  app.querySelectorAll<HTMLButtonElement>('[data-step]').forEach((b) => {
    b.onclick = () => {
      const d = +b.dataset.d!;
      const maxCap = draft.passMinutes - 5;
      if (b.dataset.step === 'pace') draft.paceSecPerKm = Math.min(540, Math.max(300, draft.paceSecPerKm + d * 15));
      if (b.dataset.step === 'wk') draft.capWeekday = Math.min(maxCap, Math.max(5, draft.capWeekday + d));
      if (b.dataset.step === 'we') draft.capWeekend = Math.min(maxCap, Math.max(5, draft.capWeekend + d));
      document.getElementById('v-pace')!.textContent = paceLabel(draft.paceSecPerKm);
      document.getElementById('v-wk')!.textContent = `${draft.capWeekday} min`;
      document.getElementById('v-we')!.textContent = `${draft.capWeekend} min`;
      save();
    };
  });
  app.querySelectorAll<HTMLButtonElement>('[data-pass]').forEach((b) => {
    b.onclick = () => {
      draft.passMinutes = +b.dataset.pass! as 30 | 45;
      const maxCap = draft.passMinutes - 5;
      draft.capWeekday = Math.min(draft.capWeekday, maxCap);
      draft.capWeekend = Math.min(draft.capWeekend, maxCap);
      app.querySelectorAll<HTMLButtonElement>('[data-pass]').forEach((x) => x.classList.toggle('on', x === b));
      document.getElementById('v-wk')!.textContent = `${draft.capWeekday} min`;
      document.getElementById('v-we')!.textContent = `${draft.capWeekend} min`;
      save();
    };
  });
  document.getElementById('export')!.onclick = () => {
    const blob = new Blob([store.exportAll()], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'dockrun-backup.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const file = document.getElementById('import-file') as HTMLInputElement;
  document.getElementById('import')!.onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files?.[0];
    if (!f) return;
    try {
      store.importAll(await f.text());
      settings = store.settings();
      duration = settings.lastDuration;
      renderSettings(false);
    } catch {
      alert("That file didn't look like a Dockrun backup.");
    }
  };
}

// ---------- boot ----------

async function boot() {
  app.innerHTML = `<div class="top"><div class="title">Dockrun 🏃</div></div><div class="card empty">Loading…</div>`;
  net = await fetch(`${import.meta.env.BASE_URL}network.json`).then((r) => r.json());
  if (!settings.home) {
    renderSettings(true);
    return;
  }
  renderPlanShell();
  await replan();
}

// Refresh when coming back to the app (it often stays open in the background).
// Same route, fresh dock counts; never swap the plan under you.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && planMap && !whenAt) void refreshCounts();
});

async function refreshCounts() {
  if (!current) return void replan();
  const p = current;
  docks = await loadDocks();
  void planLayers?.setDocks(docks?.stations ?? null);
  if (current !== p) return;
  current = planFromSpec(
    { net, settings: tripSettings(), when: new Date(), stations: docks?.stations ?? null },
    { type: p.type, start: p.start, end: p.end, steps: p.steps, turnaroundM: p.turnaroundM },
  );
  renderPlan();
}

void boot();
