# three.js Digital Twin Starter

A small, dependency-light starter for browser digital twins built with **three.js only**
(no React, no game engine, no chart library). It shows a 5-station production line driven
by a deterministic simulation, with a live dashboard, what-if analysis and a 3D view.

The patterns come from the main portfolio twin in this repository, rewritten as
readable, reusable modules.

```bash
cd starter
npm install
npm run dev      # http://localhost:5173
npm test         # simulation tests (node:test, no browser)
npm run build    # static files in dist/ (relative paths, works on GitHub Pages)
```

The repository's Pages workflow (`.github/workflows/pages.yml`) runs the tests, builds this
starter and publishes it at `/starter/` next to the portfolio. Opening `index.html` without a
build doesn't work: the browser can't resolve `import 'three'`.

## Architecture

```
layout.js ──► sim/  (model: plain-data state, fixed step) ──► snapshot JSON ──► scene/ (3D view)
   │                                                                     └──► ui/    (dashboard)
   └──────────► scene/plant.js builds geometry from the same layout data
```

* **The model never touches three.js.** It publishes plain-JSON snapshots. Replace
  `sim/twin.js` with an MQTT / OPC UA / REST adapter that emits the same snapshot shape
  and the 3D view and dashboard keep working unchanged.
* **The 3D view is optional.** The dashboard runs without WebGL. The 3D view is created
  when it scrolls into view and disposed when it leaves. The model keeps running.

## Make it your own

1. **New plant:** edit `src/layout.js` (stations, sizes, cycle/MTBF/MTTR, buffers, camera
   views). Geometry, simulation and cameras all read from it.
2. **Real models:** in `scene/plant.js`, replace the box geometry with `GLTFLoader`
   (and `DRACOLoader`/`KTX2Loader` for compression). Keep the station `Group` with
   `userData.stationId` so picking, tinting and edges keep working.
3. **Live data:** write an adapter with the same interface as `createTwin`
   (`subscribe`, `tick`, `setPaused`…) that maps your tags to the snapshot. Keep the
   simulation for what-if.
4. **New scenarios:** add an entry to `SCENARIOS` in `sim/whatif.js`. One `apply(state)`
   function is used for both the offline comparison and the live twin.

## Techniques, and where to find them

### Renderer lifecycle — `src/stage/Stage.js`
| Technique | Why |
|---|---|
| One `Stage` class owning renderer, camera, controls, sun, label layer and loop; features register with `onTick()` (returns an unsubscribe) | One place for lifecycle, no scattered `requestAnimationFrame` loops |
| Pixel ratio `min(dpr × --stage-scale, lowPower ? 1 : 1.5)` | Above 1.5 costs a lot of GPU for little visible gain |
| `ResizeObserver` on the host, plus a window listener only for DPR changes | Correct size inside any layout; reacts when moved to another monitor |
| Pause on `visibilitychange`; skip warm-up frames in FPS; clamp `dt` to 50 ms | No work in hidden tabs; no jumps after a stall |
| Click vs drag: select only if the pointer moved < 6 px | Orbiting never selects |
| `dispose()`: unique geometries/materials/textures, then `forceContextLoss()` | Browsers cap live WebGL contexts (~16) |
| `shadowMap.autoUpdate = false` + `requestShadowUpdate()` | Shadows update at the data rate (10 Hz), not 60 Hz |

### Quality and robustness — `src/stage/`
| File | Technique |
|---|---|
| `quality.js` | Page-wide low-power flag: saved in `localStorage`, broadcast with a `CustomEvent`. It also switches on automatically, once, when FPS stays below 30 for 3 s after a 4 s grace period |
| `warmup.js` | `renderer.compileAsync()` plus one throw-away shadow pass, so shaders compile before the first visible frame |
| `webgl.js` | WebGL2 check that releases its test context, plus a readable fallback |
| `lifecycle.js` | `mountWhenVisible`: create on enter, dispose on leave (IntersectionObserver). Print support swaps the canvas for a PNG snapshot |
| `flyTo.js` | Camera flights to named views: cancelled when the user grabs the controls, instant with reduced motion. `fitToWidth` frames the line at any aspect ratio |

### Scene — `src/scene/`
| File | Technique |
|---|---|
| `instancing.js` | `InstancePool` (fixed capacity, `mesh.count`, colours created up front so warm-up shaders stay valid). `mergeStatic` with a non-indexed fallback. `notPickable` (`raycast = () => {}`) |
| `edges.js` | Outline edges: `EdgesGeometry` cached per (geometry, angle) in a `WeakMap`, baked into one `LineSegments` per group, depth bias via `onBeforeCompile` **with** `customProgramCacheKey` |
| `tint.js` | State tint by material *swap* to cached clones; never mutate shared materials; exact restore |
| `palette.js` | One semantic palette for 3D and CSS. Each state has a colour **and** a glyph (▶ ❚❚ ■ ✕), so it reads without colour vision |
| `plant.js` | Geometry from layout data; static vs dynamic split; instanced rollers (static, correct bounding sphere) vs pooled units (dynamic, `frustumCulled = false`); andon lamps as one `InstancedMesh` with per-instance colour; HTML labels (CSS2DRenderer); seeded procedural decor |

### Simulation — `src/sim/`
| File | Technique |
|---|---|
| `model.js` | Serial line with finite buffers and random breakdowns. **Plain-data state**: `structuredClone` copies it and the copy continues identically. Fixed time step, downstream-first update. KPIs over a rolling 8 h window via hourly checkpoints: throughput, time-averaged WIP, lead time (Little's law), line OEE |
| `rng.js` | Counter-based streams `stream(seed, 'station', i, rep)`: each station has its own random sequence |
| `whatif.js` | **Common random numbers**: baseline and scenario copies of the current state get identical streams per replication, so the difference is the scenario's, not luck. Quiet mode, 6 replications, the live state is untouched |
| `history.js` | Run-length state tracks with a rolling window, used for the timeline |
| `twin.js` | Fixed-step clock decoupled from frame rate with a capped backlog (no catch-up spiral); publish/subscribe snapshots; scenario apply/revert by restoring saved params |

### UX and accessibility — `src/ui/`
* A polite `aria-live` announcer (`announcer.js`) speaks breakdowns and recoveries, not every tick.
* Keyboard: <kbd>Space</kbd> pause, <kbd>W</kbd> what-if, <kbd>L</kbd> low power,
  <kbd>R</kbd> reset view, <kbd>Esc</kbd> deselect (ignored while typing in a field).
* `aria-pressed`, `aria-keyshortcuts`, a table with proper headers for what-if results,
  focus moved to the result heading, and visible focus rings.

### URL parameters (deep links and repeatable screenshots)
| Param | Effect |
|---|---|
| `?seed=42` | simulation and decor seed |
| `?t=600` | fast-forward N simulated minutes before showing |
| `?shot=1` | paused, no automatic low-power switch: identical screenshots every time |
| `?lowpower=1` | force low-power mode (`0` forces full quality) |
| `?view=weld` | start at a named camera view |

## Not included (next steps for a production twin)
* Real CAD/GLB assets with Draco/KTX2 compression and level of detail (`THREE.LOD`).
* A live data adapter (MQTT over WebSockets, OPC UA via a gateway) and data-age indicators.
* Running heavy what-if replications in a Web Worker (the model is plain data, so it can be posted to one as is).
* Persisting scenarios and comparing more than one at a time.
