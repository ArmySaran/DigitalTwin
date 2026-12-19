import { createState, step, kpi } from './model.js';
import { History } from './history.js';
import { SCENARIOS, evaluate } from './whatif.js';

const STEP_MIN = 0.05; // fixed simulation step (minutes)
const PUBLISH_SEC = 0.1; // views refresh 10×/s; the sim itself steps every 0.05 simulated minutes

/**
 * The twin controller: owns the model, advances it on a FIXED step decoupled
 * from the frame rate, and publishes plain-JSON snapshots to subscribers.
 *
 * Views (3D scene, HUD, charts) only ever see snapshots. Swap the simulation
 * for a live data feed (MQTT, OPC UA, REST) by producing the same snapshot
 * shape, and no view code changes.
 *
 * @param {import('./model.js').LineParams} params
 */
export function createTwin(params, { seed = 1, speed = 20 } = {}) {
  let state = createState(params, { seed });
  const history = new History(params.stations.length);
  const listeners = new Set();
  let acc = 0;
  let sincePublish = 0;
  let paused = false;
  let active = null; // { id, savedParams }

  const advance = (minutes) => {
    const steps = Math.round(minutes / STEP_MIN);
    for (let k = 0; k < steps; k++) {
      step(state, STEP_MIN);
      state.stations.forEach((x, i) => history.record(state.t, i, x.state));
    }
    history.trim(state.t);
  };

  function snapshot() {
    const k = kpi(state);
    return {
      t: state.t,
      paused,
      speed,
      scenario: active?.id ?? null,
      stations: state.params.stations.map((p, i) => {
        const x = state.stations[i];
        return {
          id: p.id,
          name: p.name,
          state: x.state,
          progress: x.hasUnit ? Math.min(1, x.progress / p.cycleMin) : 0,
          hasUnit: x.hasUnit,
          utilization: k.utilization[i],
          cycleMin: p.cycleMin,
          mtbfMin: p.mtbfMin,
          mttrMin: p.mttrMin,
        };
      }),
      buffers: state.params.buffers.map((b, i) => ({ id: b.id, cap: b.cap, wip: state.buffers[i].wip })),
      kpi: { throughputPerHour: k.throughputPerHour, wip: k.wip, leadTimeMin: k.leadTimeMin, oee: k.oee, completed: k.completed, windowMin: k.windowMin },
      events: state.events.slice(-8).reverse(),
    };
  }

  const publish = () => {
    const snap = snapshot();
    listeners.forEach((fn) => fn(snap));
  };

  return {
    /** Call once per frame with real seconds. */
    tick(dt) {
      if (paused) return;
      // Cap the backlog so a slow frame never triggers a catch-up spiral.
      acc = Math.min(acc + dt * speed, speed * 0.25);
      const minutes = Math.floor(acc / STEP_MIN) * STEP_MIN;
      if (minutes > 0) {
        advance(minutes);
        acc -= minutes;
      }
      sincePublish += dt;
      if (sincePublish >= PUBLISH_SEC) {
        sincePublish = 0;
        publish();
      }
    },
    /** Jump ahead (deep links, deterministic screenshots). */
    fastForward(minutes) {
      advance(minutes);
      publish();
    },
    /** @returns {() => void} unsubscribe */
    subscribe(fn) {
      listeners.add(fn);
      fn(snapshot());
      return () => listeners.delete(fn);
    },
    setPaused(p) {
      paused = p;
      publish();
    },
    isPaused: () => paused,
    setSpeed(v) {
      speed = v;
      publish();
    },
    /** Offline comparison; the live twin keeps running untouched. */
    evaluate: (id, opts) => evaluate(state, id, opts),
    /** Apply a scenario to the live twin (null = back to baseline). */
    applyScenario(id) {
      if (active) {
        state.params = active.savedParams;
        active = null;
      }
      if (id) {
        active = { id, savedParams: structuredClone(state.params) };
        SCENARIOS[id].apply(state);
      }
      publish();
    },
    history,
    /** Raw state for debugging or export (JSON-safe). */
    exportState: () => structuredClone(state),
    reset(newSeed = seed) {
      seed = newSeed;
      state = createState(params, { seed });
      history.restore(params.stations.map(() => []));
      active = null;
      publish();
    },
  };
}
