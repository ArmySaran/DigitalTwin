import { stream, exponential } from './rng.js';

/**
 * A serial production line: stations separated by finite buffers.
 * Station 0 is never starved (infinite supply); the last station ships.
 *
 * The whole state is PLAIN DATA (numbers, strings, arrays, objects):
 * - `structuredClone(state)` gives an independent copy that continues
 *   exactly the same way (used by what-if and scenario revert);
 * - it serialises to JSON for logging or sending to a server;
 * - the same view code could be fed by live MES/PLC data instead.
 *
 * Time unit: minutes.
 */

const HOUR = 60;
const KPI_WINDOW_H = 8; // KPIs cover the last shift
const BLOCKED_ALERT_MIN = 5; // log a blockage only once it lasts this long (avoid andon spam)

/** @typedef {{ id: string, name: string, cycleMin: number, mtbfMin: number, mttrMin: number }} StationParams */
/** @typedef {{ id: string, cap: number }} BufferParams */
/** @typedef {{ stations: StationParams[], buffers: BufferParams[] }} LineParams */

/** @param {LineParams} params */
export function createState(params, { seed = 1, rep = 0, quiet = false } = {}) {
  const s = {
    t: 0,
    seed,
    rep,
    quiet, // quiet runs (what-if replications) skip the event log
    params: structuredClone(params),
    stations: params.stations.map((p, i) => {
      const rng = stream(seed, 'station', i, rep);
      return {
        state: 'idle',
        hasUnit: false,
        progress: 0,
        down: false,
        ttf: exponential(rng, p.mtbfMin), // operating minutes until the next failure
        ttr: 0,
        rng,
        blockedFor: 0,
        acc: { run: 0, idle: 0, blocked: 0, down: 0 },
      };
    }),
    buffers: params.buffers.map(() => ({ wip: 0 })),
    completed: 0,
    wipInt: 0, // ∫ WIP dt, for time-averaged WIP
    marks: [],
    events: [],
  };
  s.marks.push(mark(s));
  return s;
}

/** A cumulative-counter checkpoint; KPIs are differences between now and a mark. */
export function mark(s) {
  return { t: s.t, completed: s.completed, wipInt: s.wipInt, acc: s.stations.map((x) => ({ ...x.acc })) };
}

/** Restart the KPI window at the current time (used before what-if runs). */
export function resetWindow(s) {
  s.marks = [mark(s)];
}

function log(s, i, level, text) {
  if (s.quiet) return;
  s.events.push({ t: s.t, station: s.params.stations[i].id, level, text });
  if (s.events.length > 50) s.events.shift();
}

/** Advance the line by `dt` minutes (fixed small step, e.g. 0.05). */
export function step(s, dt) {
  const n = s.stations.length;
  // Downstream first: a station frees its space before its upstream neighbour tries to push.
  for (let i = n - 1; i >= 0; i--) {
    const p = s.params.stations[i];
    const x = s.stations[i];

    if (x.down) {
      x.ttr -= dt;
      if (x.ttr > 0) {
        x.state = 'down';
        x.acc.down += dt;
        continue;
      }
      x.down = false;
      x.ttf = exponential(x.rng, p.mtbfMin);
      log(s, i, 'ok', `${p.name} back in production`);
    }

    if (!x.hasUnit) {
      if (i === 0) x.hasUnit = true;
      else if (s.buffers[i - 1].wip > 0) {
        s.buffers[i - 1].wip--;
        x.hasUnit = true;
      }
      if (x.hasUnit) x.progress = 0;
    }
    if (!x.hasUnit) {
      x.state = 'idle';
      x.acc.idle += dt;
      continue;
    }

    if (x.progress < p.cycleMin) {
      x.progress += dt;
      x.ttf -= dt;
      x.state = 'run';
      x.acc.run += dt;
      if (x.ttf <= 0) {
        x.down = true;
        x.ttr = exponential(x.rng, p.mttrMin);
        log(s, i, 'bad', `${p.name} breakdown`);
      }
      if (x.progress < p.cycleMin) continue;
    }

    // Cycle complete: push downstream.
    if (i === n - 1) {
      s.completed++;
      x.hasUnit = false;
    } else if (s.buffers[i].wip < s.params.buffers[i].cap) {
      s.buffers[i].wip++;
      x.hasUnit = false;
    } else {
      x.state = 'blocked';
      x.acc.blocked += dt;
      const before = x.blockedFor;
      x.blockedFor += dt;
      if (before < BLOCKED_ALERT_MIN && x.blockedFor >= BLOCKED_ALERT_MIN) {
        log(s, i, 'warn', `${p.name} blocked ${BLOCKED_ALERT_MIN}+ min (downstream full)`);
      }
    }
    if (x.state !== 'blocked') x.blockedFor = 0;
  }

  let wip = 0;
  for (const b of s.buffers) wip += b.wip;
  for (const x of s.stations) if (x.hasUnit) wip++;
  s.wipInt += wip * dt;

  const prevHour = Math.floor(s.t / HOUR);
  s.t += dt;
  if (Math.floor(s.t / HOUR) !== prevHour) {
    s.marks.push(mark(s));
    if (s.marks.length > KPI_WINDOW_H + 1) s.marks.shift();
  }
}

export function run(s, minutes, dt = 0.05) {
  const steps = Math.round(minutes / dt);
  for (let k = 0; k < steps; k++) step(s, dt);
}

/** KPIs over the window since the oldest mark (up to the last 8 hours). */
export function kpi(s) {
  const m = s.marks[0];
  const T = s.t - m.t;
  const made = s.completed - m.completed;
  const bottleneck = Math.max(...s.params.stations.map((p) => p.cycleMin));
  const throughputPerHour = T > 0 ? (made / T) * HOUR : 0;
  const wip = T > 0 ? (s.wipInt - m.wipInt) / T : 0;
  return {
    windowMin: T,
    completed: s.completed,
    throughputPerHour,
    wip,
    // Little's law: lead time = WIP / throughput.
    leadTimeMin: throughputPerHour > 0 ? wip / (throughputPerHour / HOUR) : 0,
    // Line OEE against the ideal rate of the slowest station.
    oee: T > 0 ? Math.min(1, (made * bottleneck) / T) : 0,
    utilization: s.stations.map((x, i) => (T > 0 ? (x.acc.run - m.acc[i].run) / T : 0)),
  };
}
