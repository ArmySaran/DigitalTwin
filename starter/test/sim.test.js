import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createState, run, kpi } from '../src/sim/model.js';
import { evaluate } from '../src/sim/whatif.js';
import { stream, next } from '../src/sim/rng.js';
import { History } from '../src/sim/history.js';
import { createTwin } from '../src/sim/twin.js';
import { LAYOUT, lineParams } from '../src/layout.js';

const params = lineParams(LAYOUT);

test('same seed gives identical results', () => {
  const a = createState(params, { seed: 3 });
  const b = createState(params, { seed: 3 });
  run(a, 600);
  run(b, 600);
  assert.deepEqual(kpi(a), kpi(b));
});

test('a cloned state continues identically (plain-data state)', () => {
  const a = createState(params, { seed: 5 });
  run(a, 300);
  const b = structuredClone(a);
  run(a, 300);
  run(b, 300);
  assert.deepEqual(kpi(a), kpi(b));
});

test('random streams are independent per key', () => {
  const s1 = stream(1, 'station', 0, 0);
  const s2 = stream(1, 'station', 1, 0);
  const s1again = stream(1, 'station', 0, 0);
  const x = [next(s1), next(s1)];
  assert.deepEqual(x, [next(s1again), next(s1again)]);
  assert.notEqual(x[0], next(s2));
});

test('KPIs are plausible and obey Little’s law', () => {
  const s = createState(params, { seed: 9 });
  run(s, 8 * 60);
  const k = kpi(s);
  const ideal = 60 / Math.max(...params.stations.map((p) => p.cycleMin));
  assert.ok(k.throughputPerHour > 0 && k.throughputPerHour <= ideal + 1e-9, `throughput ${k.throughputPerHour}`);
  assert.ok(k.oee > 0 && k.oee <= 1);
  assert.ok(Math.abs(k.leadTimeMin - k.wip / (k.throughputPerHour / 60)) < 1e-9);
});

test('what-if is deterministic and does not touch the live state', () => {
  const live = createState(params, { seed: 11 });
  run(live, 240);
  const before = JSON.stringify(live);
  const r1 = evaluate(live, 'speedUpBottleneck', { reps: 3, horizonMin: 960 });
  const r2 = evaluate(live, 'speedUpBottleneck', { reps: 3, horizonMin: 960 });
  assert.equal(JSON.stringify(live), before);
  assert.deepEqual(r1, r2);
  assert.ok(r1.delta.throughputPerHour > 0, 'a faster bottleneck should raise throughput');
});

test('a breakdown lowers throughput', () => {
  const live = createState(params, { seed: 2 });
  run(live, 120);
  const r = evaluate(live, 'breakdown', { reps: 4, horizonMin: 480 });
  assert.ok(r.delta.throughputPerHour < 0);
});

test('history stores changes only and trims to its window', () => {
  const h = new History(1, 100);
  h.record(0, 0, 'run');
  h.record(1, 0, 'run');
  h.record(50, 0, 'down');
  h.record(150, 0, 'run');
  assert.equal(h.tracks[0].length, 3);
  h.trim(260);
  assert.deepEqual(h.tracks[0], [[150, 'run']]);
  assert.deepEqual(h.segments(0, 160, 200), [{ from: 160, to: 200, state: 'run' }]);
});

test('twin applies and reverts a scenario', () => {
  const twin = createTwin(params, { seed: 1 });
  let snap;
  twin.subscribe((s) => { snap = s; });
  const cycle = snap.stations[1].cycleMin;
  twin.applyScenario('speedUpBottleneck');
  assert.equal(snap.scenario, 'speedUpBottleneck');
  assert.ok(snap.stations[1].cycleMin < cycle);
  twin.applyScenario(null);
  assert.equal(snap.stations[1].cycleMin, cycle);
});
