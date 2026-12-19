import { LAYOUT, lineParams } from './layout.js';
import { createTwin } from './sim/twin.js';
import { Stage } from './stage/Stage.js';
import { hasWebGL2, renderFallback } from './stage/webgl.js';
import { warmUp } from './stage/warmup.js';
import { createCameraRig, fitToWidth } from './stage/flyTo.js';
import { isLowPower, setLowPower, onLowPowerChange, watchFrameRate } from './stage/quality.js';
import { mountWhenVisible, enablePrintSnapshot } from './stage/lifecycle.js';
import { buildPlant } from './scene/plant.js';
import { applyPaletteToCss, STATES } from './scene/palette.js';
import { createHud } from './ui/hud.js';
import { createAnnouncer } from './ui/announcer.js';

/*
 * URL parameters (deep links and reproducible screenshots):
 *   ?seed=42        random seed for the simulation and procedural decor
 *   ?t=600          fast-forward the simulation by N minutes before showing
 *   ?shot=1         screenshot mode: paused, no automatic low-power switch
 *   ?lowpower=1|0   force the low-power flag
 *   ?view=weld      start the camera at a named view
 */
const q = new URLSearchParams(location.search);
const seed = Number(q.get('seed') ?? 7);
const shot = q.get('shot') === '1';
if (q.has('lowpower')) setLowPower(q.get('lowpower') === '1', 'url');

applyPaletteToCss();
const host = document.getElementById('stage');
const announce = createAnnouncer(document.getElementById('announcer'));

// --- Model: runs whether or not the 3D view exists ----------------------------
const twin = createTwin(lineParams(LAYOUT), { seed, speed: 6 });
if (q.has('t')) twin.fastForward(Number(q.get('t')) || 0);
if (shot) twin.setPaused(true);

// Model clock: independent of the 3D view, so the HUD keeps working without WebGL.
let lastT = performance.now();
const clockLoop = (now) => {
  twin.tick(Math.min((now - lastT) / 1000, 0.05));
  lastT = now;
  requestAnimationFrame(clockLoop);
};
requestAnimationFrame(clockLoop);

// --- View state shared between HUD and 3D -------------------------------------
let view = null; // { stage, plant, rig } while mounted
let selected = null;

const select = (id) => {
  selected = id;
  view?.plant.select(id);
  hud.setSelected(id);
  if (id) announce(`Selected ${LAYOUT.stations.find((s) => s.id === id).name}`);
};
const flyTo = (id) => view?.rig.flyTo(id ?? 'overview');

const hud = createHud(document.getElementById('hud'), {
  history: twin.history,
  isLowPower,
  onSelect: select,
  onFly: flyTo,
  onPause: () => twin.setPaused(!twin.isPaused()),
  onSpeed: (v) => twin.setSpeed(v),
  onLowPower: () => setLowPower(!isLowPower()),
  onResetView: () => flyTo('overview'),
  onEvaluate: (id) => twin.evaluate(id),
  onApply: (id) => {
    twin.applyScenario(id);
    announce(id ? 'Scenario applied to the live twin' : 'Back to baseline');
  },
});

// Announce state changes (not every tick) for screen-reader users.
const lastStates = new Map();
twin.subscribe((snap) => {
  hud.update(snap);
  for (const s of snap.stations) {
    const prev = lastStates.get(s.id);
    if (prev && prev !== s.state && (s.state === 'down' || prev === 'down')) {
      announce(`${s.name}: ${STATES[s.state].label}`);
    }
    lastStates.set(s.id, s.state);
  }
});

onLowPowerChange((on, reason) => {
  hud.refresh();
  announce(on ? (reason === 'auto' ? 'Low frame rate detected: switched to low-power 3D' : 'Low-power mode on') : 'Full quality');
});

// --- 3D view: mounted only while visible and only with WebGL 2 ------------------
async function mount3d() {
  const stage = new Stage(host, { home: LAYOUT.cameras[q.get('view')] ?? LAYOUT.cameras.overview, background: 0xf1f5f9 });
  const plant = buildPlant(stage, LAYOUT, { seed });
  const first = LAYOUT.stations[0];
  const lastSt = LAYOUT.stations[LAYOUT.stations.length - 1];
  const lineWidth = lastSt.x + lastSt.size[0] / 2 - (first.x - first.size[0] / 2) + 2;
  const rig = createCameraRig(stage, {
    ...LAYOUT.cameras,
    overview: () => fitToWidth(LAYOUT.cameras.overview, stage.camera, lineWidth),
  });
  if (!q.get('view')) rig.flyTo('overview', 0);
  const offs = [];

  offs.push(twin.subscribe((snap) => plant.update(snap)));
  plant.select(selected);

  offs.push(stage.onClick((e) => {
    const id = plant.stationFromHit(stage.pick(e, plant.pickTargets));
    select(id);
  }));
  const onDbl = (e) => {
    const id = plant.stationFromHit(stage.pick(e, plant.pickTargets));
    if (id) rig.flyTo(id);
  };
  stage.labels.domElement.addEventListener('dblclick', onDbl);
  offs.push(() => stage.labels.domElement.removeEventListener('dblclick', onDbl));

  offs.push(watchFrameRate(stage, { enabled: !shot }));
  offs.push(enablePrintSnapshot(host, () => stage.snapshot()));

  await warmUp(stage); // compile shaders before the first visible frame
  stage.start();
  view = { stage, plant, rig };
  return {
    dispose() {
      offs.forEach((off) => off());
      rig.dispose();
      stage.dispose();
      view = null;
    },
  };
}

if (hasWebGL2()) {
  mountWhenVisible(host, mount3d);
} else {
  renderFallback(host, 'The 3D view needs WebGL 2. The dashboard on the right shows the same live data.');
  hud.disable3dControls();
}

// --- Keyboard shortcuts (ignored while typing in a field) -----------------------
addEventListener('keydown', (e) => {
  if (e.target.closest?.('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === ' ' && !e.target.closest?.('button')) { e.preventDefault(); twin.setPaused(!twin.isPaused()); }
  else if (k === 'w') { e.preventDefault(); hud.focusWhatIf(); }
  else if (k === 'l') setLowPower(!isLowPower());
  else if (k === 'r') flyTo('overview');
  else if (k === 'escape') select(null);
});

// Handy for debugging and for tests: window.twin.exportState()
window.twin = twin;
