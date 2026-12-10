// Small geometry helpers shared by the build script and the app.
// Points are [lat, lon]. Distances are metres.

export type LatLon = [number, number];

const R = 6371000;
const rad = (d: number) => (d * Math.PI) / 180;

export function haversine(a: LatLon, b: LatLon): number {
  const dLat = rad(b[0] - a[0]);
  const dLon = rad(b[1] - a[1]);
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Local flat projection around a reference latitude (fine for a city). */
function project(p: LatLon, refLat: number): [number, number] {
  return [rad(p[1]) * R * Math.cos(rad(refLat)), rad(p[0]) * R];
}

export function lineLength(line: LatLon[]): number {
  let total = 0;
  for (let i = 1; i < line.length; i++) total += haversine(line[i - 1], line[i]);
  return total;
}

/** Distance from point p to segment ab, metres. */
export function pointToSegment(p: LatLon, a: LatLon, b: LatLon): number {
  const ref = p[0];
  const [px, py] = project(p, ref);
  const [ax, ay] = project(a, ref);
  const [bx, by] = project(b, ref);
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function pointToLine(p: LatLon, line: LatLon[]): number {
  let best = Infinity;
  for (let i = 1; i < line.length; i++) best = Math.min(best, pointToSegment(p, line[i - 1], line[i]));
  return best;
}

/** Point at a given distance along a line (clamped to the ends). */
export function pointAlong(line: LatLon[], dist: number): LatLon {
  if (dist <= 0) return line[0];
  let acc = 0;
  for (let i = 1; i < line.length; i++) {
    const d = haversine(line[i - 1], line[i]);
    if (acc + d >= dist) {
      const t = d === 0 ? 0 : (dist - acc) / d;
      const a = line[i - 1];
      const b = line[i];
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
    acc += d;
  }
  return line[line.length - 1];
}

/** The part of a line from 0 to dist. */
export function sliceLine(line: LatLon[], dist: number): LatLon[] {
  const out: LatLon[] = [line[0]];
  let acc = 0;
  for (let i = 1; i < line.length; i++) {
    const d = haversine(line[i - 1], line[i]);
    if (acc + d >= dist) {
      out.push(pointAlong([line[i - 1], line[i]], dist - acc));
      return out;
    }
    out.push(line[i]);
    acc += d;
  }
  return out;
}

/** Sample points every `step` metres along a line. */
export function sampleLine(line: LatLon[], step = 5): LatLon[] {
  const total = lineLength(line);
  const pts: LatLon[] = [];
  for (let d = 0; d <= total; d += step) pts.push(pointAlong(line, d));
  return pts;
}

export function pointInPolygon(p: LatLon, poly: LatLon[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [yi, xi] = poly[i];
    const [yj, xj] = poly[j];
    if (yi > p[0] !== yj > p[0] && p[1] < ((xj - xi) * (p[0] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Douglas–Peucker simplification with a metre tolerance. */
export function simplify(line: LatLon[], tolerance = 5): LatLon[] {
  if (line.length < 3) return line;
  let maxD = 0;
  let idx = 0;
  for (let i = 1; i < line.length - 1; i++) {
    const d = pointToSegment(line[i], line[0], line[line.length - 1]);
    if (d > maxD) {
      maxD = d;
      idx = i;
    }
  }
  if (maxD <= tolerance) return [line[0], line[line.length - 1]];
  const left = simplify(line.slice(0, idx + 1), tolerance);
  const right = simplify(line.slice(idx), tolerance);
  return [...left.slice(0, -1), ...right];
}
