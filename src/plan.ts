// The plan generator. Pure: no DOM, no fetch. Everything it needs comes in as input.

import * as SunCalc from "suncalc";
import {
  type LatLon,
  haversine,
  lineLength,
  pointAlong,
  pointToLine,
  sliceLine,
} from "./geo";
import type { NetSegment, Network } from "./types";

export interface Settings {
  home: { lat: number; lon: number } | null;
  paceSecPerKm: number;
  capWeekday: number;
  capWeekend: number;
  passMinutes: 30 | 45;
  lastDuration: number;
}

export const DEFAULT_SETTINGS: Settings = {
  home: null,
  paceSecPerKm: 420,
  capWeekday: 12,
  capWeekend: 25,
  passMinutes: 30,
  lastDuration: 30,
};

export interface LiveStation {
  id: string;
  name: string;
  at: LatLon;
  classicBikes: number;
  freeDocks: number;
  canRent: boolean;
  canReturn: boolean;
}

export interface Step {
  seg: string;
  dir: 1 | -1;
}

export interface PlanSpec {
  type: "ow" | "oab";
  start: string;
  end: string;
  steps: Step[];
  turnaroundM?: number;
}

export interface Dock {
  station: LiveStation;
  backup: LiveStation | null;
}

export interface Ride {
  minutes: number;
  from: LatLon;
  to: LatLon;
  /** Station you take the bike from / leave it at, if the feed is up. */
  pickup: LiveStation | null;
  dropoff: LiveStation | null;
}

export interface Cue {
  km: number;
  name: string;
  text?: string;
}

export interface Crossing {
  km: number;
  at: LatLon;
  name: string;
}

/** A jog between your start point and the run: it counts as part of the run. */
export interface Jog {
  from: LatLon;
  to: LatLon;
  m: number; // estimated
}

export interface Plan extends PlanSpec {
  key: string;
  name: string;
  /** One sentence you can remember: "East along the water to Sugar Beach". */
  line: string;
  /** Big and short for the card: "Waterfront to Coronation Park". */
  title: string;
  /** Small line above it: "Out and back · west". */
  kind: string;
  runM: number; // the run line itself
  totalM: number; // run line + jogs
  runMin: number;
  geometry: LatLon[];
  turnaround?: { at: LatLon; km: number; near: string | null };
  cues: Cue[];
  crossings: Crossing[]; // streets you cross on the run (way out only for out-and-back)
  lights: LatLon[];
  startDock: Dock | null; // where you drop the bike before running
  endDock: Dock | null; // where you grab a bike after running
  rideIn: Ride | null; // null = you jog there (jogIn)
  rideOut: Ride | null; // null = you jog home (jogOut)
  jogIn: Jog | null;
  jogOut: Jog | null;
  runStart: Date;
  homeBy: Date;
  daytimeOnly: boolean;
  darkWarning: boolean;
}

export interface PlanInput {
  net: Network;
  settings: Settings;
  durationMin: number;
  when: Date;
  stations: LiveStation[] | null;
  hidden?: Set<string>;
  recent?: string[];
  random?: () => number;
  /** 'ab' (default): run from A to a different B, out-and-back only if nothing else fits. 'any': both. */
  shape?: "ab" | "any";
}

export interface SunInfo {
  sunset: Date;
  dusk: Date;
  dawn: Date;
}

export interface PlanResult {
  plan: Plan | null;
  candidates: number;
  relaxed: 0 | 1 | 2;
  requireLit: boolean;
  sun: SunInfo;
  noBikesNearHome: boolean;
}

const TORONTO: LatLon = [43.65, -79.38];
const DOCK_RADIUS = 500;
/** Closer than this, you jog to the start (or home from the finish) instead of biking. */
export const JOG_RADIUS = 1500;
/** Streets aren't straight lines: rough factor from crow-flies to running distance. */
const JOG_FACTOR = 1.3;
const MAX_SWITCHES = 1; // one turn, onto a second line, at most

// ---------- time helpers (always Toronto time, whatever the device says) ----------

function torontoParts(d: Date): {
  y: number;
  m: number;
  day: number;
  weekday: number;
  minutes: number;
} {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(
    f.formatToParts(d).map((x) => [x.type, x.value]),
  );
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
    p.weekday,
  );
  return {
    y: +p.year,
    m: +p.month,
    day: +p.day,
    weekday: wd,
    minutes: +p.hour * 60 + +p.minute,
  };
}

export function isWeekend(d: Date): boolean {
  const w = torontoParts(d).weekday;
  return w === 0 || w === 6;
}

export function sunFor(d: Date): SunInfo {
  const p = torontoParts(d);
  // Toronto midday of that calendar day, so SunCalc picks the right day.
  const noon = new Date(Date.UTC(p.y, p.m - 1, p.day, 17, 0));
  const t = SunCalc.getTimes(noon, TORONTO[0], TORONTO[1]);
  // Toronto always has a sunset, so these are never null here.
  return { sunset: t.sunset!, dusk: t.dusk!, dawn: t.dawn! };
}

function inRush(start: Date, end: Date): boolean {
  const s = torontoParts(start);
  if (s.weekday === 0 || s.weekday === 6) return false;
  const a = s.minutes;
  const b = a + Math.round((end.getTime() - start.getTime()) / 60000);
  const windows = [
    [420, 570],
    [960, 1110],
  ];
  return windows.some(([w0, w1]) => a < w1 && b > w0);
}

// ---------- distance helpers ----------

export function rideMinutes(a: LatLon, b: LatLon): number {
  return Math.ceil(((haversine(a, b) / 1000) * 1.25 * 60) / 15);
}

function near(
  stations: LiveStation[],
  at: LatLon,
  radius = DOCK_RADIUS,
): LiveStation[] {
  return stations
    .map((s) => ({ s, d: haversine(s.at, at) }))
    .filter((x) => x.d <= radius)
    .sort((x, y) => x.d - y.d)
    .map((x) => x.s);
}

// ---------- the network as a graph ----------

interface Ctx {
  net: Network;
  seg: Map<string, NetSegment>;
}

function ctxOf(net: Network): Ctx {
  return { net, seg: new Map(net.segments.map((s) => [s.id, s])) };
}

function oriented(s: NetSegment, dir: 1 | -1): LatLon[] {
  return dir === 1 ? s.geometry : [...s.geometry].reverse();
}

function stepEnd(s: NetSegment, dir: 1 | -1): string {
  return dir === 1 ? s.to : s.from;
}

function joinGeometry(ctx: Ctx, steps: Step[]): LatLon[] {
  const out: LatLon[] = [];
  for (const st of steps) {
    const g = oriented(ctx.seg.get(st.seg)!, st.dir);
    out.push(...(out.length ? g.slice(1) : g));
  }
  return out;
}

function compass(a: LatLon, b: LatLon): string {
  const dy = b[0] - a[0];
  const dx = (b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180);
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? "East" : "West";
  return dy > 0 ? "North" : "South";
}

/** "East along the water, then north on the Lower Don Trail to Pottery Rd" */
function describe(ctx: Ctx, spec: PlanSpec): string {
  const n = ctx.net.nodes;
  const chunks: { group: string; steps: Step[] }[] = [];
  for (const st of spec.steps) {
    const g = ctx.seg.get(st.seg)!.group;
    const last = chunks[chunks.length - 1];
    if (last && last.group === g) last.steps.push(st);
    else chunks.push({ group: g, steps: [st] });
  }
  const parts = chunks.map((c, i) => {
    const phrase = ctx.net.lines?.[c.group] ?? "along the path";
    const first = ctx.seg.get(c.steps[0].seg)!;
    if (first.loop) return `Once ${phrase}`;
    const g = joinGeometry(ctx, c.steps);
    const dir = compass(g[0], g[g.length - 1]);
    return `${i === 0 ? dir : dir.toLowerCase()} ${phrase}`;
  });
  const end = spec.type === "oab" ? lastNode(ctx, spec) : spec.end;
  const tail =
    spec.type === "oab"
      ? ` to ${n[end].name} and back`
      : spec.start === spec.end
        ? ""
        : ` to ${n[end].name}`;
  return parts.join(", then ") + tail;
}

const SHORT: Record<string, string> = {
  waterfront: "Waterfront",
  cherry: "Cherry St",
  don: "Don Trail",
  humber: "Humber trail",
  queenspark: "Queen's Park",
};

function groupsOf(ctx: Ctx, spec: PlanSpec): string[] {
  const out: string[] = [];
  for (const st of spec.steps) {
    const g = ctx.seg.get(st.seg)!.group;
    if (out[out.length - 1] !== g) out.push(g);
  }
  return out;
}

function titleOf(ctx: Ctx, spec: PlanSpec): string {
  const n = ctx.net.nodes;
  const head = groupsOf(ctx, spec)
    .map((g) => SHORT[g] ?? g)
    .join(" + ");
  if (spec.type === "ow" && spec.start === spec.end) return `${head} loop`;
  const end = spec.type === "oab" ? lastNode(ctx, spec) : spec.end;
  return `${head} to ${n[end].name}`;
}

function kindOf(ctx: Ctx, spec: PlanSpec): string {
  const first = ctx.seg.get(spec.steps[0].seg)!;
  if (first.loop) return "Loop";
  const g = joinGeometry(ctx, spec.steps);
  const dir = compass(g[0], g[g.length - 1]).toLowerCase();
  if (spec.type === "oab") return `Out and back · ${dir}`;
  return spec.start === spec.end ? "Loop" : `One way · ${dir}`;
}

function lastNode(ctx: Ctx, spec: PlanSpec): string {
  let node = spec.start;
  for (const st of spec.steps) node = stepEnd(ctx.seg.get(st.seg)!, st.dir);
  return node;
}

function cueText(s: NetSegment, dir: 1 | -1): string {
  return dir === 1 ? s.fwd : s.rev;
}

/** Streets crossed along the run, in order, up to stopAtM. */
function buildCrossings(
  ctx: Ctx,
  spec: PlanSpec,
  stopAtM?: number,
): Crossing[] {
  const out: Crossing[] = [];
  let acc = 0;
  for (const st of spec.steps) {
    const s = ctx.seg.get(st.seg)!;
    const g = oriented(s, st.dir);
    const xs = (s.crossings ?? [])
      .map((c) => ({ m: st.dir === 1 ? c.m : s.length - c.m, name: c.name }))
      .sort((a, b) => a.m - b.m);
    for (const c of xs) {
      const m = acc + c.m;
      if (stopAtM !== undefined && m > stopAtM) break;
      if (out.some((o) => o.name === c.name && Math.abs(o.km * 1000 - m) < 120))
        continue;
      out.push({ km: m / 1000, at: pointAlong(g, c.m), name: c.name });
    }
    acc += s.length;
    if (stopAtM !== undefined && acc >= stopAtM) break;
  }
  return out;
}

/** Cue list: the nodes passed with cumulative km, merging repeated cues. */
function buildCues(ctx: Ctx, spec: PlanSpec, stopAtM?: number): Cue[] {
  const nodes = ctx.net.nodes;
  const cues: Cue[] = [];
  let acc = 0;
  let node = spec.start;
  let lastText = "";
  for (const st of spec.steps) {
    const s = ctx.seg.get(st.seg)!;
    const text = cueText(s, st.dir);
    if (stopAtM !== undefined && acc >= stopAtM) break;
    const showText = text !== lastText;
    cues.push({
      km: acc / 1000,
      name: nodes[node].name,
      ...(showText ? { text } : {}),
    });
    lastText = text;
    acc += s.length;
    node = stepEnd(s, st.dir);
  }
  if (stopAtM === undefined)
    cues.push({ km: acc / 1000, name: nodes[node].name, text: "finish" });
  // Drop consecutive pass-through rows with no cue in the middle? Keep them: they're landmarks.
  return cues;
}

export function keyOf(spec: PlanSpec): string {
  const segs = spec.steps
    .map((s) => `${s.seg}${s.dir === 1 ? "+" : "-"}`)
    .join(",");
  return spec.type === "ow"
    ? `ow:${spec.start}:${segs}:${spec.end}`
    : `oab:${spec.start}:${segs}`;
}

function nameOf(ctx: Ctx, spec: PlanSpec): string {
  const n = ctx.net.nodes;
  if (spec.type === "oab")
    return `${n[spec.start].name} → ${n[lastNode(ctx, spec)].name} and back`;
  if (spec.start === spec.end) return `${n[spec.start].name} loop`;
  return `${n[spec.start].name} → ${n[spec.end].name}`;
}

// ---------- anchors: how you get to each start, and home from each finish ----------

interface Anchor {
  startDock: Dock | null;
  endDock: Dock | null;
  rideIn: Ride | null; // null = jog
  rideOut: Ride | null;
  jogIn: Jog | null;
  jogOut: Jog | null;
  jogM: number; // jog distance each way (0 if biking)
  canStart: boolean;
  canEnd: boolean;
}

function anchors(
  ctx: Ctx,
  home: LatLon,
  stations: LiveStation[] | null,
  cap: number,
): { map: Map<string, Anchor>; noBikesNearHome: boolean } {
  const map = new Map<string, Anchor>();
  const homeStations = stations ? near(stations, home) : [];
  const homePickup =
    homeStations.find((s) => s.canRent && s.classicBikes >= 1) ?? null;
  const homeReturn =
    homeStations.find((s) => s.canReturn && s.freeDocks >= 1) ?? null;
  const noBikesNearHome = !!stations && !homePickup;

  for (const node of Object.values(ctx.net.nodes)) {
    const crow = haversine(home, node.at);
    if (crow * JOG_FACTOR <= JOG_RADIUS) {
      // close enough to just run there: no bikes, it's part of the run
      const m = Math.round(crow * JOG_FACTOR);
      map.set(node.id, {
        startDock: null,
        endDock: null,
        rideIn: null,
        rideOut: null,
        jogIn: { from: home, to: node.at, m },
        jogOut: { from: node.at, to: home, m },
        jogM: m,
        canStart: true,
        canEnd: true,
      });
      continue;
    }
    let startDock: Dock | null = null;
    let endDock: Dock | null = null;
    let hasAny = true;
    if (stations) {
      const around = near(stations, node.at);
      hasAny = around.length > 0;
      const drops = around.filter((s) => s.canReturn && s.freeDocks >= 2);
      if (drops.length)
        startDock = { station: drops[0], backup: drops[1] ?? null };
      const rents = around.filter((s) => s.canRent);
      const withBike = rents.find((s) => s.classicBikes >= 1) ?? rents[0];
      if (withBike)
        endDock = {
          station: withBike,
          backup: rents.find((s) => s !== withBike) ?? null,
        };
    }
    const inFrom = homePickup?.at ?? home;
    const inTo = startDock?.station.at ?? node.at;
    const outFrom = endDock?.station.at ?? node.at;
    const outTo = homeReturn?.at ?? home;
    const rideIn: Ride = {
      minutes: rideMinutes(inFrom, inTo),
      from: inFrom,
      to: inTo,
      pickup: homePickup,
      dropoff: startDock?.station ?? null,
    };
    const rideOut: Ride = {
      minutes: rideMinutes(outFrom, outTo),
      from: outFrom,
      to: outTo,
      pickup: endDock?.station ?? null,
      dropoff: homeReturn,
    };
    const canStart = (stations ? !!startDock : true) && rideIn.minutes <= cap;
    const canEnd =
      (stations ? hasAny && !!endDock : true) && rideOut.minutes <= cap;
    map.set(node.id, {
      startDock,
      endDock,
      rideIn,
      rideOut,
      jogIn: null,
      jogOut: null,
      jogM: 0,
      canStart,
      canEnd,
    });
  }
  return { map, noBikesNearHome };
}

// ---------- materialise a spec into a full plan ----------

function materialise(
  ctx: Ctx,
  spec: PlanSpec,
  anchor: Map<string, Anchor>,
  when: Date,
  paceSecPerKm: number,
  sun: SunInfo,
): Plan {
  const a = anchor.get(spec.start)!;
  const b = anchor.get(spec.end)!;
  const full = joinGeometry(ctx, spec.steps);
  let geometry: LatLon[];
  let runM: number;
  let turnaround: Plan["turnaround"];
  let cues: Cue[];
  let crossings: Crossing[];
  let lights: LatLon[];
  const segLights = spec.steps.flatMap((s) => ctx.seg.get(s.seg)!.lights);

  if (spec.type === "oab") {
    const half = Math.min(
      spec.turnaroundM ?? lineLength(full),
      lineLength(full),
    );
    const out = sliceLine(full, half);
    geometry = [...out, ...[...out].reverse().slice(1)];
    runM = half * 2;
    const node = ctx.net.nodes[lastNode(ctx, spec)];
    turnaround = { at: node.at, km: half / 1000, near: node.name };
    cues = buildCues(ctx, spec, half);
    crossings = buildCrossings(ctx, spec, half);
    lights = segLights.filter((l) => pointToLine(l, out) <= 15);
  } else {
    geometry = full;
    runM = lineLength(full);
    cues = buildCues(ctx, spec);
    crossings = buildCrossings(ctx, spec);
    lights = segLights;
  }
  // de-duplicate lights shared at segment joins
  const uniq: LatLon[] = [];
  for (const l of lights)
    if (!uniq.some((u) => haversine(u, l) < 40)) uniq.push(l);

  const jogIn = a.jogIn;
  const jogOut = spec.type === "oab" ? a.jogOut : b.jogOut;
  const totalM = runM + (jogIn?.m ?? 0) + (jogOut?.m ?? 0);
  const runMin = Math.round((totalM / 1000) * (paceSecPerKm / 60));
  const rideInMin = a.rideIn?.minutes ?? 0;
  const rideOutMin = (spec.type === "oab" ? a : b).rideOut?.minutes ?? 0;
  const runStart = new Date(when.getTime() + rideInMin * 60000);
  const runEnd = new Date(runStart.getTime() + runMin * 60000);
  const homeBy = new Date(runEnd.getTime() + rideOutMin * 60000);
  const daytimeOnly = spec.steps.some((s) => !ctx.seg.get(s.seg)!.lit);
  const dark = runEnd > sun.dusk || runStart < sun.dawn;

  return {
    ...spec,
    key: keyOf(spec),
    name: nameOf(ctx, spec),
    line: describe(ctx, spec),
    title: titleOf(ctx, spec),
    kind: kindOf(ctx, spec),
    runM,
    totalM,
    runMin,
    geometry,
    turnaround,
    cues,
    crossings,
    lights: uniq,
    startDock: a.startDock,
    endDock: spec.type === "oab" ? a.endDock : b.endDock,
    rideIn: a.rideIn,
    rideOut: spec.type === "oab" ? a.rideOut : b.rideOut,
    jogIn,
    jogOut,
    runStart,
    homeBy,
    daytimeOnly,
    darkWarning: dark && daytimeOnly,
  };
}

// ---------- candidate search ----------

interface Candidate {
  spec: PlanSpec;
  length: number;
  lights: number;
  switches: number; // times the route changes street/path group
}

function search(
  ctx: Ctx,
  anchor: Map<string, Anchor>,
  T: number,
  tol: number,
  segAllowed: (s: NetSegment, start: string) => boolean,
): Candidate[] {
  const out: Candidate[] = [];
  const lo = T * (1 - tol);
  const hi = T * (1 + tol);
  const adj = new Map<string, { s: NetSegment; dir: 1 | -1 }[]>();
  for (const s of ctx.net.segments) {
    if (!adj.has(s.from)) adj.set(s.from, []);
    if (!adj.has(s.to)) adj.set(s.to, []);
    adj.get(s.from)!.push({ s, dir: 1 });
    if (!s.loop) adj.get(s.to)!.push({ s, dir: -1 });
  }

  for (const [start, a] of anchor) {
    if (!a.canStart) continue;
    const dfs = (
      node: string,
      used: Set<string>,
      steps: Step[],
      len: number,
      lights: number,
      hasLoop: boolean,
      switches: number,
      group: string | null,
    ) => {
      for (const { s, dir } of adj.get(node) ?? []) {
        if (used.has(s.id) || !segAllowed(s, start)) continue;
        const newSwitches =
          switches + (group !== null && group !== s.group ? 1 : 0);
        if (newSwitches > MAX_SWITCHES) continue; // more turns than you'd remember
        const next = stepEnd(s, dir);
        const newLen = len + s.length;
        const newSteps = [...steps, { seg: s.id, dir }];
        const newLights = lights + s.lights.length;
        const loopNow = hasLoop || s.loop;
        // out and back: turn around at a landmark (a node), never mid-path
        const oabTotal = 2 * (a.jogM + newLen);
        if (!loopNow && a.canEnd && oabTotal >= lo && oabTotal <= hi) {
          out.push({
            spec: {
              type: "oab",
              start,
              end: start,
              steps: newSteps,
              turnaroundM: newLen,
            },
            length: oabTotal,
            lights: newLights,
            switches: newSwitches,
          });
        }
        const b = anchor.get(next);
        const owTotal = a.jogM + newLen + (b?.jogM ?? 0);
        if (
          owTotal >= lo &&
          owTotal <= hi &&
          b?.canEnd &&
          (next !== start || loopNow)
        ) {
          out.push({
            spec: { type: "ow", start, end: next, steps: newSteps },
            length: owTotal,
            lights: newLights,
            switches: newSwitches,
          });
        }
        if (a.jogM + newLen < hi) {
          used.add(s.id);
          dfs(
            next,
            used,
            newSteps,
            newLen,
            newLights,
            loopNow,
            newSwitches,
            s.group,
          );
          used.delete(s.id);
        }
      }
    };
    dfs(start, new Set(), [], 0, 0, false, 0, null);
  }
  return out;
}

function rideTotal(c: Candidate, anchor: Map<string, Anchor>): number {
  const a = anchor.get(c.spec.start)!;
  const b = c.spec.type === "oab" ? a : anchor.get(c.spec.end)!;
  return (a.rideIn?.minutes ?? 0) + (b.rideOut?.minutes ?? 0);
}

function weight(
  c: Candidate,
  T: number,
  tol: number,
  ride: number,
  runMin: number,
): number {
  const fit = 1 - (0.5 * Math.abs(c.length - T)) / (tol * T);
  const lightsFactor = 0.65 ** c.lights; // fewer lights wins, strongly
  const typeFactor = c.spec.type === "ow" ? 1.3 : 1;
  const straightFactor = 0.5 ** c.switches; // one straight line beats a turn
  const rideFactor = 0.5 ** (ride / runMin); // less time on the bike wins
  return (
    Math.max(0.01, fit) *
    lightsFactor *
    typeFactor *
    straightFactor *
    rideFactor
  );
}

// ---------- public API ----------

export function planRun(input: PlanInput): PlanResult {
  const { net, settings, durationMin, when, stations } = input;
  const ctx = ctxOf(net);
  const random = input.random ?? Math.random;
  const hidden = input.hidden ?? new Set<string>();
  const recent = input.recent ?? [];
  const sun = sunFor(when);
  const empty = {
    plan: null,
    candidates: 0,
    relaxed: 0 as const,
    requireLit: false,
    sun,
    noBikesNearHome: false,
  };
  if (!settings.home) return empty;
  const home: LatLon = [settings.home.lat, settings.home.lon];
  const T = (durationMin * 60 * 1000) / settings.paceSecPerKm; // metres
  const baseCap = Math.min(
    isWeekend(when) ? settings.capWeekend : settings.capWeekday,
    settings.passMinutes - 5,
  );
  const runMs = durationMin * 60000;

  const attempts: { tol: number; cap: number }[] = [
    { tol: 0.12, cap: baseCap },
    { tol: 0.22, cap: baseCap },
    { tol: 0.3, cap: Math.min(baseCap + 5, settings.passMinutes - 3) },
  ];

  let anyLit = false;
  let noBikes = false;
  // A to B first, through every tolerance; out-and-back is the fallback.
  const isAB = (c: Candidate) =>
    c.spec.type === "ow" && c.spec.start !== c.spec.end;
  const passes = input.shape === "any" ? [false] : [true, false];
  for (const abOnly of passes)
    for (let i = 0; i < attempts.length; i++) {
      const { tol, cap } = attempts[i];
      const { map, noBikesNearHome } = anchors(ctx, home, stations, cap);
      noBikes = noBikesNearHome;
      // Lit / rush depend on when this start's run happens.
      const windowFor = (start: string) => {
        const rideIn = map.get(start)!.rideIn?.minutes ?? 0;
        const s = new Date(when.getTime() + rideIn * 60000);
        return { s, e: new Date(s.getTime() + runMs) };
      };
      const litNeeded = new Map<string, boolean>();
      const rushNow = new Map<string, boolean>();
      for (const id of map.keys()) {
        const { s, e } = windowFor(id);
        litNeeded.set(id, e > sun.dusk || s < sun.dawn);
        rushNow.set(id, inRush(s, e));
      }
      anyLit = [...litNeeded.values()].some(Boolean);
      const allowed = (s: NetSegment, start: string) => {
        if (litNeeded.get(start) && !s.lit) return false;
        if (rushNow.get(start) && s.rush) return false;
        return true;
      };
      let cands = search(ctx, map, T, tol, allowed).filter(
        (c) =>
          !hidden.has(keyOf(c.spec)) &&
          rideTotal(c, map) <= Math.max(durationMin, 20), // never bike longer than you run
      );
      if (abOnly) cands = cands.filter(isAB);
      if (!cands.length) continue;
      const fresh = cands.filter((c) => !recent.includes(keyOf(c.spec)));
      if (fresh.length) cands = fresh;
      // finishing close enough to jog home beats another bike ride
      const endBonus = (c: Candidate) =>
        isAB(c) && map.get(c.spec.end)!.jogOut ? 1.6 : 1;
      const weights = cands.map(
        (c) => weight(c, T, tol, rideTotal(c, map), durationMin) * endBonus(c),
      );
      const total = weights.reduce((x, y) => x + y, 0);
      let r = random() * total;
      let pick = cands[cands.length - 1];
      for (let j = 0; j < cands.length; j++) {
        r -= weights[j];
        if (r <= 0) {
          pick = cands[j];
          break;
        }
      }
      const plan = materialise(
        ctx,
        pick.spec,
        map,
        when,
        settings.paceSecPerKm,
        sun,
      );
      return {
        plan,
        candidates: cands.length,
        relaxed: i as 0 | 1 | 2,
        requireLit: litNeeded.get(pick.spec.start) ?? false,
        sun,
        noBikesNearHome: noBikes,
      };
    }
  return { ...empty, requireLit: anyLit, noBikesNearHome: noBikes };
}

/** Rebuild a saved route for a given time, with live docks. Ignores the duration stepper. */
export function planFromSpec(
  input: Omit<PlanInput, "durationMin" | "hidden" | "recent" | "random">,
  spec: PlanSpec,
): Plan | null {
  const { net, settings, when, stations } = input;
  if (!settings.home) return null;
  const ctx = ctxOf(net);
  if (spec.steps.some((s) => !ctx.seg.has(s.seg))) return null;
  const home: LatLon = [settings.home.lat, settings.home.lon];
  const { map } = anchors(ctx, home, stations, Infinity);
  if (!map.has(spec.start) || !map.has(spec.end)) return null;
  return materialise(ctx, spec, map, when, settings.paceSecPerKm, sunFor(when));
}

/** Exposed for tests. */
export const _internal = { torontoParts, inRush, search, anchors, ctxOf };
