import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { haversine, type LatLon } from "../src/geo";
import {
  DEFAULT_SETTINGS,
  JOG_RADIUS,
  planRun,
  type LiveStation,
  type PlanInput,
  type Settings,
} from "../src/plan";
import type { Network } from "../src/types";

const net: Network = JSON.parse(readFileSync("public/network.json", "utf8"));
// Test home: Union Station, a public landmark.
const home = { lat: 43.6453, lon: -79.3806 };
const settings: Settings = { ...DEFAULT_SETTINGS, home };

/** One healthy station ~50 m from every node, plus one near home. */
function fixtureStations(
  over: (s: LiveStation) => Partial<LiveStation> = () => ({}),
): LiveStation[] {
  const list: LiveStation[] = Object.values(net.nodes).map((n) => ({
    id: `st-${n.id}`,
    name: `Dock near ${n.name}`,
    at: [n.at[0] + 0.00045, n.at[1]] as LatLon,
    classicBikes: 5,
    freeDocks: 10,
    canRent: true,
    canReturn: true,
  }));
  list.push({
    id: "st-home",
    name: "Home dock",
    at: [home.lat, home.lon + 0.0005],
    classicBikes: 6,
    freeDocks: 8,
    canRent: true,
    canReturn: true,
  });
  return list.map((s) => ({ ...s, ...over(s) }));
}

// Toronto is UTC-5 in December, UTC-4 in summer.
const weekday1730 = new Date("2026-12-03T22:30:00Z"); // Thu 17:30
const weekday2000 = new Date("2026-12-04T01:00:00Z"); // Thu 20:00
const saturday1100 = new Date("2026-12-05T16:00:00Z"); // Sat 11:00

function base(over: Partial<PlanInput> = {}): PlanInput {
  return {
    net,
    settings,
    durationMin: 30,
    when: weekday1730,
    stations: fixtureStations(),
    ...over,
  };
}

/** Run many picks with a sweep of random values; return every plan seen. */
function sweep(input: PlanInput, n = 120) {
  const plans = [];
  for (let i = 0; i < n; i++) {
    const r = planRun({ ...input, random: () => (i + 0.5) / n });
    if (r.plan) plans.push(r.plan);
  }
  return plans;
}

const segsOf = (plans: ReturnType<typeof sweep>) =>
  new Set(plans.flatMap((p) => p.steps.map((s) => s.seg)));

describe("plan generator", () => {
  it("1. weekday 17:30 in December: lit only, no rush segments, rides within 12 min", () => {
    const plans = sweep(base());
    expect(plans.length).toBeGreaterThan(0);
    const segs = segsOf(plans);
    for (const banned of [
      "W1",
      "W2",
      "W3",
      "E1",
      "E2",
      "E5",
      "E6",
      "D1",
      "D2",
      "H1",
      "H2",
    ])
      expect(segs.has(banned)).toBe(false);
    for (const p of plans) {
      expect(p.rideIn?.minutes ?? 0).toBeLessThanOrEqual(12);
      expect(p.rideOut?.minutes ?? 0).toBeLessThanOrEqual(12);
      expect(p.daytimeOnly).toBe(false);
    }
  });

  it("2. Saturday 11:00, 60 min: unlit allowed, reaches west of Ontario Place, rides within 25 min", () => {
    const plans = sweep(base({ when: saturday1100, durationMin: 60 }), 300);
    const segs = segsOf(plans);
    expect(["W1", "W2", "W3"].some((s) => segs.has(s))).toBe(true);
    for (const p of plans) {
      expect(p.rideIn?.minutes ?? 0).toBeLessThanOrEqual(25);
      expect(p.rideOut?.minutes ?? 0).toBeLessThanOrEqual(25);
    }
  });

  it("3. never more than one turn onto a second line", () => {
    const groupOf = new Map(net.segments.map((s) => [s.id, s.group]));
    for (const when of [weekday1730, weekday2000, saturday1100]) {
      for (const p of sweep(base({ when, durationMin: 60 }), 200)) {
        const groups = p.steps.map((s) => groupOf.get(s.seg));
        const switches = groups.filter(
          (g, i) => i > 0 && g !== groups[i - 1],
        ).length;
        expect(switches).toBeLessThanOrEqual(1);
      }
    }
  });

  it("4. a 10 minute run still gets a plan", () => {
    expect(planRun(base({ durationMin: 10 })).plan).not.toBeNull();
  });

  it("5. feed down: still plans, without docks", () => {
    const r = planRun(base({ stations: null }));
    expect(r.plan).not.toBeNull();
    expect(r.plan!.startDock).toBeNull();
    expect(r.plan!.endDock).toBeNull();
  });

  it("6. a hidden route never comes back", () => {
    const first = planRun(base({ random: () => 0.3 })).plan!;
    const plans = sweep(base({ hidden: new Set([first.key]) }));
    expect(plans.some((p) => p.key === first.key)).toBe(false);
  });

  it('7. "Another one" five times gives five different routes', () => {
    const recent: string[] = [];
    for (let i = 0; i < 5; i++) {
      const p = planRun(
        base({ recent: [...recent], random: () => 0.37 }),
      ).plan!;
      expect(recent).not.toContain(p.key);
      recent.push(p.key);
      if (recent.length > 5) recent.shift();
    }
    expect(new Set(recent).size).toBe(5);
  });

  it("8. home far away: door off, nothing fits, no crash", () => {
    const far: Settings = { ...settings, home: { lat: 43.78, lon: -79.23 } }; // Scarborough
    const r = planRun({
      ...base(),
      settings: far,
      stations: fixtureStations(),
    });
    expect(r.plan).toBeNull();
  });

  it("9. no free docks near Ontario Place: never a start there", () => {
    const op = net.nodes.ONTPL.at;
    const stations = fixtureStations((s) =>
      haversine(s.at, op) < 500 ? { freeDocks: 0 } : {},
    );
    const plans = sweep(
      base({ stations, when: saturday1100, durationMin: 45 }),
      300,
    );
    expect(plans.length).toBeGreaterThan(0);
    expect(plans.some((p) => p.start === "ONTPL")).toBe(false);
  });

  it("10. out and back turns around at a landmark, never mid-path", () => {
    const plans = sweep(
      { ...base({ when: saturday1100, durationMin: 40 }), shape: "any" },
      300,
    ).filter((p) => p.type === "oab");
    expect(plans.length).toBeGreaterThan(0);
    for (const p of plans) {
      const d = Math.min(
        ...Object.values(net.nodes).map((n) =>
          haversine(n.at, p.turnaround!.at),
        ),
      );
      expect(d).toBeLessThan(30);
    }
  });

  it("12. by default you run from A to a different B", () => {
    for (const when of [saturday1100, base().when]) {
      const plans = sweep(base({ when }), 200);
      expect(plans.length).toBeGreaterThan(0);
      for (const p of plans) {
        expect(p.type).toBe("ow");
        expect(p.end).not.toBe(p.start);
      }
    }
  });

  it("11. a start close to home is a jog, not a bike ride, and biking never outlasts the run", () => {
    const plans = sweep(base({ when: saturday1100 }), 300);
    const homeLL: LatLon = [home.lat, home.lon];
    const jogs = plans.filter(
      (p) => haversine(homeLL, net.nodes[p.start].at) * 1.3 <= JOG_RADIUS,
    );
    expect(jogs.length).toBeGreaterThan(0);
    for (const p of jogs) {
      expect(p.rideIn).toBeNull();
      expect(p.jogIn).not.toBeNull();
    }
    for (const p of plans)
      expect(
        (p.rideIn?.minutes ?? 0) + (p.rideOut?.minutes ?? 0),
      ).toBeLessThanOrEqual(30);
  });
});
