# DigitalTwin

## 3D budget gate

`npm run gate` loads the built `index.html` in headless Chromium and checks every 3D scene
(profile, plant twin, and each gallery scene) against `tools/budgets.json`:

- **Per scene:** peak draw calls and triangles per frame (shadow pass included), and
  texture + renderbuffer memory. Measured at the WebGL API, so it works on the minified build.
  The gate waits for entrance animations to finish and holds full quality (it blocks the
  automatic low-power switch, which always fires on CPU rendering).
- **Leaks:** after one warm-up cycle through all scenes, two more cycles. In contexts that
  stay alive throughout, a WebGL object count or texture memory that grows on every cycle
  fails. Live contexts are capped at 3, and JS heap growth at 0.25 MB per scene switch.
- **Same result on any machine:** the page runs on a virtual clock (`performance.now`,
  `Date.now`, animation frames and timers advance 50 ms per rendered frame), `Math.random`
  is seeded, and shaders compile synchronously. A slow CI runner renders exactly the same
  frames as a fast laptop.

Frame time is reported, not gated: CI renders on SwiftShader (CPU), so milliseconds there
don't reflect a real GPU. The gate renders at half resolution to keep CI fast; draw calls,
triangles and texture memory don't depend on resolution.

After an intended change to a scene, re-baseline with `npm run gate:update` and review the
diff of `tools/budgets.json` (budgets are the measured value plus 15%; texture memory plus 10%).
Results are written to `budget-report.json`. CI runs the gate on every change to
`index.html` (`.github/workflows/budget-gate.yml`).
