import type { LatLon } from './geo';

export interface NetNode {
  id: string;
  name: string;
  at: LatLon;
}

export interface NetSegment {
  id: string;
  group: string;
  from: string;
  to: string;
  loop: boolean;
  lit: boolean;
  rush: boolean;
  fwd: string;
  rev: string;
  length: number; // metres
  geometry: LatLon[]; // from -> to
  lights: LatLon[];
  streets: { m: number; name: string }[]; // named street/path you're on, from offset m (from `from`)
  crossings: { m: number; name: string }[]; // streets you cross, at offset m
}

export interface AvoidZone {
  id: string;
  why: string;
  polygon?: LatLon[];
  circle?: { center: LatLon; radius: number };
  line?: LatLon[];
}

export interface Network {
  builtAt: string;
  nodes: Record<string, NetNode>;
  segments: NetSegment[];
  /** group id -> how the line reads, e.g. "along the water" */
  lines: Record<string, string>;
  avoid: AvoidZone[];
  dropped: { id: string; reason: string }[];
}
