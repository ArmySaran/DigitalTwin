import { kpi, resetWindow, run } from './model.js';
import { stream } from './rng.js';

/**
 * What-if scenarios. `apply` mutates a state (its params and, for one-off
 * events, its station state). The same function is used for the offline
 * comparison and for applying the scenario to the live twin.
 */
export const SCENARIOS = {
  speedUpBottleneck: {
    title: 'Bottleneck cycle −15%',
    apply(s) {
      const ps = s.params.stations;
      const b = ps.reduce((a, p, i) => (p.cycleMin > ps[a].cycleMin ? i : a), 0);
      ps[b].cycleMin *= 0.85;
    },
  },
  biggerBuffers: {
    title: 'Buffers +3 places',
    apply(s) {
      for (const b of s.params.buffers) b.cap += 3;
    },
  },
  fasterRepair: {
    title: 'Repair time −40% (spares at line)',
    apply(s) {
      for (const p of s.params.stations) p.mttrMin *= 0.6;
    },
  },
  breakdown: {
    title: 'Station 2 down for 45 min now',
    apply(s) {
      const x = s.stations[1];
      x.down = true;
      x.state = 'down';
      x.ttr = 45;
    },
  },
};

const average = (list) => {
  const keys = ['throughputPerHour', 'wip', 'leadTimeMin', 'oee'];
  return Object.fromEntries(keys.map((k) => [k, list.reduce((a, x) => a + x[k], 0) / list.length]));
};

/**
 * Compare baseline vs scenario from the CURRENT state with common random
 * numbers: both copies of replication r draw identical random streams, so the
 * difference is caused by the scenario, not by luck. Averaging several
 * replications smooths the rest.
 *
 * @param {object} live current model state (not modified)
 * @param {keyof typeof SCENARIOS} id
 */
export function evaluate(live, id, { reps = 6, horizonMin = 5 * 8 * 60 } = {}) {
  const sc = SCENARIOS[id];
  if (!sc) throw new Error(`Unknown scenario: ${id}`);
  const base = [];
  const alt = [];
  for (let r = 0; r < reps; r++) {
    const a = prepare(live, r);
    const b = prepare(live, r);
    sc.apply(b);
    base.push(runAndMeasure(a, horizonMin));
    alt.push(runAndMeasure(b, horizonMin));
  }
  const baseline = average(base);
  const scenario = average(alt);
  const delta = Object.fromEntries(Object.keys(baseline).map((k) => [k, scenario[k] - baseline[k]]));
  return { id, title: sc.title, reps, horizonMin, baseline, scenario, delta };
}

/** Independent copy, quiet, reseeded per (station, replication, current minute). */
function prepare(live, r) {
  const s = structuredClone(live);
  s.quiet = true;
  s.events = [];
  const minute = Math.floor(s.t);
  s.stations.forEach((x, i) => {
    x.rng = stream(s.seed, 'whatif', i, r, minute);
  });
  resetWindow(s);
  return s;
}

/** KPIs over the whole run. The live model only keeps an 8 h window, so pin the start mark. */
function runAndMeasure(s, minutes) {
  const start = s.marks[0];
  run(s, minutes);
  s.marks = [start];
  return kpi(s);
}
