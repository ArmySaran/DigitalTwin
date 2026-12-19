#!/usr/bin/env node
// Frame-budget and leak gate for the built index.html.
//
// Measures at the WebGL API level (not through app hooks), so it works on the
// minified single-file build:
//   1. Budget pass: visits every 3D scene (profile, twin, each gallery scene),
//      waits until its draw-call count stops changing (entrance animations),
//      samples rendered frames, and checks draw calls, triangles and texture
//      memory against tools/budgets.json. Offscreen (shadow / render-target)
//      triangle share is reported only.
//   2. Leak pass: one warm-up cycle through all scenes, then N more. In contexts
//      that stay alive across every cycle, a WebGL object count or texture memory
//      fails if it grows on every cycle (a one-off step, e.g. lazy init on a second
//      visit, is not a leak). Contexts that come and go (the app caches some scenes
//      and force-loses the rest) free their objects with them; they are bounded by
//      the live-context ceiling instead. JS heap growth per switch is capped too.
//
// Time is virtual: performance.now(), Date.now(), rAF timestamps, setTimeout,
// setInterval and requestIdleCallback all run on a clock that advances by a fixed
// step per rendered frame, Math.random is seeded, and parallel shader compile is
// hidden so scene builds never wait on real GPU time. Every machine then
// renders the same frames, so a slow CI runner measures the same animation states
// as a fast laptop. Waits are counted in frames, not milliseconds.
//
// Frame time is reported but not gated: CI renders on SwiftShader (CPU), so
// milliseconds there say nothing about a real GPU. Counts and memory do.
//
// Usage: node tools/budget-gate.cjs [--html index.html] [--budgets tools/budgets.json]
//          [--out budget-report.json] [--cycles N] [--only a,b] [--update]
// --update rewrites the per-scene budgets from this run's measurements plus headroom
// (use after an intended change; review the diff of tools/budgets.json).

const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const root = path.resolve(__dirname, '..');
const htmlPath = path.resolve(root, arg('html', 'index.html'));
const budgetsPath = path.resolve(root, arg('budgets', 'tools/budgets.json'));
const budgets = JSON.parse(fs.readFileSync(budgetsPath, 'utf8'));
const update = process.argv.includes('--update');
const outPath = path.resolve(arg('out', 'budget-report.json'));
const cycles = Number(arg('cycles', budgets.leak.cycles));
const only = arg('only', '') ? arg('only').split(',') : null;

const { stepMs, seed, minSettleFrames, maxSettleFrames, windowFrames, frames: SAMPLE_FRAMES } = budgets.sampling;

// ---------------------------------------------------------------- in-page probe
// Runs before any app code: installs the virtual clock and seeded random, and
// wraps WebGL entry points.
function installProbe({ stepMs, seed }) {
  const G = (window.__gate = { recs: [], autoLowPower: 0, frame: 0 });

  // Virtual clock. Our rAF loop is registered first, so it runs first in every
  // frame and advances time before the app's callbacks read it.
  const realNow = performance.now.bind(performance);
  const raf = window.requestAnimationFrame.bind(window);
  let vt = realNow();
  const dateOffset = Date.now() - vt;
  performance.now = () => vt;
  Date.now = () => Math.floor(dateOffset + vt);
  // Virtual timers: fire from our first-in-frame callback in due order (ties in
  // creation order). Timers created or re-armed during a pass wait for the next frame.
  const timers = new Map();
  let nextId = 1;
  const add = (cb, ms, args, every) => {
    const id = nextId++;
    timers.set(id, { due: vt + Math.max(0, Number(ms) || 0), fn: typeof cb === 'function' ? () => cb(...args) : () => {}, every });
    return id;
  };
  window.setTimeout = (cb, ms, ...args) => add(cb, ms, args, 0);
  window.setInterval = (cb, ms, ...args) => add(cb, ms, args, Math.max(1, Number(ms) || 0));
  window.clearTimeout = window.clearInterval = (id) => { timers.delete(id); };
  window.requestIdleCallback = (cb) => add(cb, 0, [{ didTimeout: false, timeRemaining: () => 10 }], 0);
  window.cancelIdleCallback = window.clearTimeout;
  const runTimers = () => {
    const limit = nextId, ran = new Set();
    for (;;) {
      let pick = null;
      for (const [id, t] of timers) if (id < limit && !ran.has(id) && t.due <= vt && (!pick || t.due < pick[1].due)) pick = [id, t];
      if (!pick) return;
      const [id, t] = pick;
      ran.add(id);
      if (t.every) t.due += t.every; else timers.delete(id);
      try { t.fn(); } catch (e) { queueMicrotask(() => { throw e; }); }
    }
  };
  const tick = () => { vt += stepMs; G.frame++; raf(tick); runTimers(); };
  raf(tick);
  window.requestAnimationFrame = (cb) => raf(() => cb(vt));
  G.frames = (n) => new Promise((resolve) => { const end = G.frame + n; const f = () => (G.frame >= end ? resolve() : raf(f)); raf(f); });

  // Seeded Math.random (mulberry32).
  let rs = seed >>> 0;
  Math.random = () => {
    rs = (rs + 0x6d2b79f5) | 0;
    let t = Math.imul(rs ^ (rs >>> 15), 1 | rs);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const recOf = new WeakMap();
  const KINDS = ['Buffer', 'Texture', 'Program', 'Shader', 'Framebuffer', 'Renderbuffer', 'VertexArray'];
  const deleted = new WeakSet();
  const texBytes = new WeakMap(); // texture -> Map(faceTarget -> bytes)
  const rbBytes = new WeakMap();

  // Approximate bytes per texel for common sized internal formats (GL enums).
  const BPP = {
    0x8229: 1, 0x822b: 2, 0x8051: 3, 0x8058: 4, 0x8c43: 4, 0x1908: 4, 0x1907: 3, 0x1909: 1, 0x190a: 2, 0x1906: 1,
    0x822d: 2, 0x822f: 4, 0x881a: 8, 0x881b: 6, 0x822e: 4, 0x8230: 8, 0x8814: 16, 0x8815: 12,
    0x81a5: 2, 0x81a6: 4, 0x8cac: 4, 0x88f0: 4, 0x8cad: 8, 0x1902: 4, 0x84f9: 4, 0x8d48: 1,
  };
  const bpp = (f) => BPP[f] || 4;

  const rec = (gl) => {
    let r = recOf.get(gl);
    if (!r) {
      r = { id: G.recs.length, gl: new WeakRef(gl), draws: 0, tris: 0, offTris: 0, drawFb: null, unit: 0, bound: {}, rb: null,
            live: Object.fromEntries(KINDS.map((k) => [k, 0])), texBytes: 0, rbBytes: 0 };
      recOf.set(gl, r);
      G.recs.push(r);
    }
    return r;
  };
  const tris = (mode, count, inst = 1) =>
    (mode === 4 ? Math.floor(count / 3) : mode === 5 || mode === 6 ? Math.max(0, count - 2) : 0) * inst;
  const onDraw = (gl, mode, count, inst) => {
    const r = rec(gl);
    const t = tris(mode, count, inst);
    r.draws++;
    r.tris += t;
    if (r.drawFb) r.offTris += t;
  };

  const wrap = (proto, name, after) => {
    const orig = proto[name];
    if (!orig) return;
    proto[name] = function (...a) {
      const res = orig.apply(this, a);
      after(this, a, res);
      return res;
    };
  };

  const setTexFace = (gl, target, bytes) => {
    const r = rec(gl);
    const cube = target >= 0x8515 && target <= 0x851a;
    const tex = r.bound[`${r.unit}:${cube ? 0x8513 : target}`];
    if (!tex) return;
    let faces = texBytes.get(tex);
    if (!faces) texBytes.set(tex, (faces = new Map()));
    r.texBytes += bytes - (faces.get(target) || 0);
    faces.set(target, bytes);
  };
  const texTotal = (tex) => [...(texBytes.get(tex)?.values() || [])].reduce((s, b) => s + b, 0);

  for (const C of [window.WebGL2RenderingContext, window.WebGLRenderingContext]) {
    if (!C) continue;
    const P = C.prototype;
    wrap(P, 'drawArrays', (gl, [m, , c]) => onDraw(gl, m, c, 1));
    wrap(P, 'drawElements', (gl, [m, c]) => onDraw(gl, m, c, 1));
    wrap(P, 'drawArraysInstanced', (gl, [m, , c, n]) => onDraw(gl, m, c, n));
    wrap(P, 'drawElementsInstanced', (gl, [m, c, , , n]) => onDraw(gl, m, c, n));
    wrap(P, 'drawRangeElements', (gl, [m, , , c]) => onDraw(gl, m, c, 1));
    wrap(P, 'bindFramebuffer', (gl, [t, fb]) => { if (t !== 0x8ca8) rec(gl).drawFb = fb; });
    wrap(P, 'activeTexture', (gl, [u]) => { rec(gl).unit = u; });
    wrap(P, 'bindTexture', (gl, [t, tex]) => { rec(gl).bound[`${rec(gl).unit}:${t}`] = tex; });
    wrap(P, 'bindRenderbuffer', (gl, [, rb]) => { rec(gl).rb = rb; });
    for (const k of KINDS) {
      wrap(P, `create${k}`, (gl, a, obj) => { if (obj) rec(gl).live[k]++; });
      wrap(P, `delete${k}`, (gl, [obj]) => {
        if (!obj || deleted.has(obj)) return;
        deleted.add(obj);
        const r = rec(gl);
        r.live[k]--;
        if (k === 'Texture') r.texBytes -= texTotal(obj);
        if (k === 'Renderbuffer') r.rbBytes -= rbBytes.get(obj) || 0;
      });
    }
    wrap(P, 'texImage2D', (gl, a) => {
      if (a[1] !== 0) return; // level 0 only; mips are covered by generateMipmap
      const [w, h] = a.length >= 9 ? [a[3], a[4]] : [a[5]?.width || a[5]?.videoWidth || 0, a[5]?.height || a[5]?.videoHeight || 0];
      setTexFace(gl, a[0], w * h * bpp(a[2]));
    });
    wrap(P, 'compressedTexImage2D', (gl, a) => { if (a[1] === 0) setTexFace(gl, a[0], a[6]?.byteLength || 0); });
    wrap(P, 'texImage3D', (gl, a) => { if (a[1] === 0) setTexFace(gl, a[0], a[3] * a[4] * a[5] * bpp(a[2])); });
    wrap(P, 'texStorage2D', (gl, [t, lv, f, w, h]) => {
      const faces = t === 0x8513 ? 6 : 1;
      setTexFace(gl, t, w * h * bpp(f) * faces * (lv > 1 ? 4 / 3 : 1));
    });
    wrap(P, 'texStorage3D', (gl, [t, lv, f, w, h, d]) => setTexFace(gl, t, w * h * d * bpp(f) * (lv > 1 ? 4 / 3 : 1)));
    wrap(P, 'generateMipmap', (gl, [t]) => {
      const r = rec(gl);
      const tex = r.bound[`${r.unit}:${t}`];
      const faces = tex && texBytes.get(tex);
      if (!faces || faces.mipped) return;
      faces.mipped = true;
      for (const [k, b] of faces) { faces.set(k, b * 4 / 3); r.texBytes += b / 3; }
    });
    const rbStore = (gl, f, w, h, s) => {
      const r = rec(gl);
      if (!r.rb) return;
      const b = w * h * bpp(f) * Math.max(1, s);
      r.rbBytes += b - (rbBytes.get(r.rb) || 0);
      rbBytes.set(r.rb, b);
    };
    wrap(P, 'renderbufferStorage', (gl, [, f, w, h]) => rbStore(gl, f, w, h, 1));
    wrap(P, 'renderbufferStorageMultisample', (gl, [, s, f, w, h]) => rbStore(gl, f, w, h, s));
    // Hide parallel shader compile: its completion follows real GPU time, which
    // would make async scene builds finish on different frames on different machines.
    // Without it three.js compiles synchronously.
    const getExt = P.getExtension, getSupported = P.getSupportedExtensions;
    P.getExtension = function (name) { return name === 'KHR_parallel_shader_compile' ? null : getExt.call(this, name); };
    P.getSupportedExtensions = function () { return (getSupported.call(this) || []).filter((n) => n !== 'KHR_parallel_shader_compile'); };
    // three.js BatchedMesh uses WEBGL_multi_draw: count each multi-draw as one call.
    wrap(P, 'getExtension', (gl, [name], ext) => {
      if (name !== 'WEBGL_multi_draw' || !ext || ext.__gate) return;
      ext.__gate = true;
      const sum = (list, off, n, inst, instOff) => {
        let s = 0;
        for (let i = 0; i < n; i++) s += list[off + i] * (inst ? inst[instOff + i] : 1);
        return s;
      };
      const w = (fn, after) => { const o = ext[fn]; if (o) ext[fn] = function (...a) { const r = o.apply(this, a); after(a); return r; }; };
      w('multiDrawArraysWEBGL', ([m, , , c, co, n]) => onDraw(gl, m, sum(c, co, n), 1));
      w('multiDrawElementsWEBGL', ([m, c, co, , , , n]) => onDraw(gl, m, sum(c, co, n), 1));
      w('multiDrawArraysInstancedWEBGL', ([m, , , c, co, ic, io, n]) => onDraw(gl, m, sum(c, co, n, ic, io), 1));
      w('multiDrawElementsInstancedWEBGL', ([m, c, co, , , , ic, io, n]) => onDraw(gl, m, sum(c, co, n, ic, io), 1));
    });
  }

  const alive = (r) => { const gl = r.gl.deref(); return gl && !gl.isContextLost() ? gl : null; };
  const attached = (r) => { const gl = alive(r); return gl && gl.canvas.isConnected; };

  G.census = () => {
    const live = G.recs.filter(alive);
    const objects = Object.fromEntries(KINDS.map((k) => [k, live.reduce((s, r) => s + r.live[k], 0)]));
    return {
      contextsCreated: G.recs.length,
      contextsLive: live.length,
      contextsAttached: G.recs.filter(attached).length,
      objects,
      texMB: +(live.reduce((s, r) => s + r.texBytes + r.rbBytes, 0) / 2 ** 20).toFixed(2),
      perContext: live.map((r) => ({ id: r.id, objects: { ...r.live }, texMB: (r.texBytes + r.rbBytes) / 2 ** 20 })),
      heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 2 ** 20).toFixed(2) : null,
    };
  };

  // Per-frame deltas across attached contexts. Our rAF callback and the app's each
  // run once per frame, so consecutive callbacks bracket exactly one app frame.
  G.sample = (n) => new Promise((resolve) => {
    const snap = () => G.recs.filter(attached).reduce((s, r) => ({ d: s.d + r.draws, t: s.t + r.tris, o: s.o + r.offTris }), { d: 0, t: 0, o: 0 });
    const frames = [];
    let prev = snap(), prevT = realNow(), idle = 0;
    const step = () => {
      const cur = snap(), now = realNow();
      const f = { draws: cur.d - prev.d, tris: cur.t - prev.t, off: cur.o - prev.o, ms: now - prevT };
      prev = cur; prevT = now;
      if (f.draws > 0) frames.push(f); else idle++;
      if (frames.length >= n || idle > n * 3) return resolve(frames);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });

  // Keep full quality: the app switches itself to low-power mode when fps < 30,
  // which always happens on CPU rendering. Swallow the switch before scenes see
  // it, then flip the app's own toggle back so new scenes also start at full quality.
  addEventListener('lowpower:change', (e) => {
    if (!e.detail?.on) return;
    e.stopImmediatePropagation();
    G.autoLowPower++;
    queueMicrotask(() => document.querySelector('#chrome [data-a="lp"]')?.click());
  }, true);
}

// App-specific navigation, plus switch/settle/sample run entirely in the page so
// the sample always starts on the same frame (no Node round-trips in between).
function installNav() {
  const G = window.__gate;
  G.go = async (t) => {
    if (t.hash) { location.hash = t.hash; return; }
    if (location.hash !== '#3') { location.hash = '#3'; await G.frames(5); }
    document.querySelector(`section[data-id="gallery"] button[data-scene="${t.scene}"]`).click();
  };
  // Wait out entrance animations: after a minimum, sample short windows until two
  // in a row have the same peak draw-call count (or give up at maxSettle).
  G.settle = async (o) => {
    const f0 = G.frame;
    await G.frames(o.minSettleFrames);
    let prev = -1;
    for (;;) {
      const w = await G.sample(o.windowFrames);
      const peak = Math.max(0, ...w.map((x) => x.draws));
      if (peak > 0 && peak === prev) return { settledFrames: G.frame - f0, stable: true };
      if (G.frame - f0 >= o.maxSettleFrames) return { settledFrames: G.frame - f0, stable: false };
      prev = peak;
    }
  };
  G.measure = async (t, o) => {
    await G.go(t);
    const st = await G.settle(o);
    return { ...st, frames: await G.sample(o.frames) };
  };
  G.visit = async (t, o) => { await G.go(t); return G.settle(o); };
}

// ---------------------------------------------------------------- helpers
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; };
const p95 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] : 0; };

function summarize(frames) {
  const share = frames.map((f) => (f.tris ? f.off / f.tris : 0));
  return {
    frames: frames.length,
    drawCalls: Math.max(0, ...frames.map((f) => f.draws)),
    drawCallsMedian: median(frames.map((f) => f.draws)),
    triangles: Math.max(0, ...frames.map((f) => f.tris)),
    trianglesMedian: median(frames.map((f) => f.tris)),
    offscreenShare: +Math.max(0, ...share).toFixed(3),
    msPerFrameP95: +p95(frames.map((f) => f.ms)).toFixed(1),
  };
}

const frames = (page, n) => page.evaluate((k) => window.__gate.frames(k), n);
const settleOpts = { minSettleFrames, maxSettleFrames, windowFrames, frames: SAMPLE_FRAMES };
const visitOpts = { minSettleFrames: budgets.leak.minVisitFrames, windowFrames: budgets.leak.windowFrames, maxSettleFrames };

async function gc(page) {
  await page.evaluate(() => { window.gc?.(); });
  await page.waitForTimeout(100);
  await page.evaluate(() => { window.gc?.(); });
}


// ---------------------------------------------------------------- main
(async () => {
  const browser = await chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--js-flags=--expose-gc', '--enable-precise-memory-info'],
  });
  const page = await browser.newPage({ viewport: budgets.sampling.viewport, deviceScaleFactor: budgets.sampling.deviceScaleFactor });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 200)));
  page.on('console', (m) => { if (/too many active webgl contexts|context lost/i.test(m.text())) pageErrors.push(m.text().slice(0, 200)); });
  await page.route(/^https?:/, (r) => r.abort()); // no network: analytics and any remote fetch are out of scope
  await page.addInitScript(installProbe, { stepMs, seed });
  await page.addInitScript(installNav);
  await page.goto(`file://${htmlPath}#1`);
  await frames(page, 20);

  const gallery = await page.evaluate(() =>
    [...new Set([...document.querySelectorAll('section[data-id="gallery"] button[data-scene]')].map((b) => b.dataset.scene))]);
  let scenes = [
    { id: 'profile', hash: '#1' },
    { id: 'twin', hash: '#2' },
    ...gallery.map((g) => ({ id: g, scene: g })),
  ];
  if (only) scenes = scenes.filter((s) => only.includes(s.id));

  const failures = [];
  const results = [];
  const limitsFor = (id) => ({ ...budgets.defaults, ...(budgets.scenes[id] || {}) });
  const LIMITED = ['drawCalls', 'triangles', 'texMB'];

  // ---- pass 1: per-scene budgets
  for (const s of scenes) {
    const { frames: sampled, ...st } = await page.evaluate(([t, o]) => window.__gate.measure(t, o), [s, settleOpts]);
    await gc(page); // let the previous scene's context be collected before counting memory
    const m = { scene: s.id, ...st, ...summarize(sampled), texMB: (await page.evaluate(() => window.__gate.census())).texMB };
    const lim = limitsFor(s.id);
    m.fail = [];
    if (m.frames === 0) m.fail.push('rendered no frames');
    for (const k of LIMITED) {
      if (lim[k] != null && m[k] > lim[k]) m.fail.push(`${k} ${m[k]} > ${lim[k]}`);
    }
    m.fail.forEach((f) => failures.push(`${s.id}: ${f}`));
    results.push(m);
    process.stdout.write(`${m.fail.length ? 'FAIL' : 'ok  '} ${s.id.padEnd(12)} dc ${String(m.drawCalls).padStart(4)}  tris ${String(m.triangles).padStart(8)}  off ${(m.offscreenShare * 100).toFixed(0).padStart(3)}%  tex ${String(m.texMB).padStart(6)} MB  p95 ${m.msPerFrameP95} ms${m.stable ? '' : '  (never settled)'}\n`);
  }

  // ---- pass 2: leak cycles, measured at the first scene after a warm-up cycle
  const anchor = scenes[0];
  const cycle = async () => {
    // Every scene finishes building before the next (a scene left mid-build may or
    // may not stay cached, which would make the census flip between cycles).
    for (const s of scenes.slice(1)) await page.evaluate(([t, o]) => window.__gate.visit(t, o), [s, visitOpts]);
    await page.evaluate(([t, o]) => window.__gate.visit(t, o), [anchor, settleOpts]);
    await gc(page);
    return page.evaluate(() => window.__gate.census());
  };
  const censuses = [await cycle()];
  for (let c = 1; c <= cycles; c++) censuses.push(await cycle());
  const base = censuses[0];
  // Contexts alive at every census; sum their objects and texture memory per census.
  const persistent = base.perContext.map((p) => p.id).filter((id) => censuses.every((c) => c.perContext.some((p) => p.id === id)));
  const kinds = Object.keys(base.objects);
  const sums = censuses.map((c) => {
    const ps = c.perContext.filter((p) => persistent.includes(p.id));
    return { objects: Object.fromEntries(kinds.map((k) => [k, ps.reduce((s, p) => s + p.objects[k], 0)])), texMB: ps.reduce((s, p) => s + p.texMB, 0) };
  });
  const leak = { anchor: anchor.id, persistentContexts: persistent.length, baseline: { ...base, perContext: undefined }, cycles: [] };
  for (let c = 1; c <= cycles; c++) {
    const now = censuses[c];
    const delta = Object.fromEntries(kinds.map((k) => [k, sums[c].objects[k] - sums[0].objects[k]]));
    const texMBDelta = +(sums[c].texMB - sums[0].texMB).toFixed(2);
    leak.cycles.push({ cycle: c, delta, texMBDelta, contextsLive: now.contextsLive, objectsAllContexts: now.objects, heapMBDelta: +(now.heapMB - base.heapMB).toFixed(2) });
    console.log(`leak cycle ${c}: persistent-context objects ${JSON.stringify(delta)}  tex Δ ${texMBDelta} MB  contexts live ${now.contextsLive}  heap Δ ${(now.heapMB - base.heapMB).toFixed(2)} MB`);
  }
  const L = budgets.leak;
  const last = leak.cycles[leak.cycles.length - 1];
  if (last) {
    // Steps between consecutive censuses (baseline -> cycle 1 -> ... -> cycle N).
    const steps = (get) => sums.slice(1).map((c, i) => +(get(c) - get(sums[i])).toFixed(2));
    for (const k of kinds) {
      const st = steps((c) => c.objects[k]);
      if (st.every((d) => d > L.maxObjectDelta)) failures.push(`leak: ${k} grew every cycle (${st.map((d) => '+' + d).join(', ')})`);
    }
    const texSt = steps((c) => c.texMB);
    if (texSt.every((d) => d > L.maxTexMBDelta)) failures.push(`leak: texture memory grew every cycle (${texSt.map((d) => '+' + d + ' MB').join(', ')})`);
    const perSwap = last.heapMBDelta / (cycles * scenes.length); // each cycle switches scene scenes.length times
    leak.heapMBPerSwap = +perSwap.toFixed(3);
    if (perSwap > L.maxHeapMBPerSwap) failures.push(`leak: JS heap +${perSwap.toFixed(3)} MB per scene switch > ${L.maxHeapMBPerSwap}`);
  }
  const maxLive = Math.max(base.contextsLive, ...leak.cycles.map((c) => c.contextsLive));
  if (maxLive > L.maxLiveContexts) failures.push(`leak: ${maxLive} live WebGL contexts > ${L.maxLiveContexts}`);
  pageErrors.forEach((e) => failures.push(`page: ${e}`));

  const autoLowPower = await page.evaluate(() => window.__gate.autoLowPower);
  await browser.close();

  if (update) {
    const up = (x, h, step) => Math.ceil((x * h) / step) * step;
    for (const m of results) {
      budgets.scenes[m.scene] = { drawCalls: up(m.drawCalls, 1.15, 5), triangles: up(m.triangles, 1.15, 1000), texMB: up(m.texMB, 1.1, 5) };
    }
    fs.writeFileSync(budgetsPath, JSON.stringify(budgets, null, 2) + '\n');
    console.log(`updated ${path.relative(root, budgetsPath)} for ${results.length} scenes`);
  }

  const report = { html: path.relative(root, htmlPath), date: new Date().toISOString(), autoLowPowerSuppressed: autoLowPower, scenes: results, leak, failures };
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`\nreport: ${outPath}`);
  if (failures.length) {
    console.log(`\nBUDGET GATE FAILED (${failures.length}):\n  ${failures.join('\n  ')}`);
    process.exit(1);
  }
  console.log('\nBUDGET GATE PASSED');
})().catch((e) => { console.error(e); process.exit(2); });
