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
//   2. Leak pass: one warm-up cycle through all scenes, then N more; live WebGL
//      objects, texture memory, live contexts and JS heap must not grow.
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

const { minSettleMs, maxSettleMs } = budgets.sampling;
const SAMPLE_FRAMES = budgets.sampling.frames;

// ---------------------------------------------------------------- in-page probe
// Wraps WebGL entry points once, before any app code runs.
function installProbe() {
  const G = (window.__gate = { recs: [], autoLowPower: 0 });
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
      r = { gl: new WeakRef(gl), draws: 0, tris: 0, offTris: 0, drawFb: null, unit: 0, bound: {}, rb: null,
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
      heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 2 ** 20).toFixed(2) : null,
    };
  };

  // Per-frame deltas across attached contexts. Our rAF callback and the app's each
  // run once per frame, so consecutive callbacks bracket exactly one app frame.
  G.sample = (n) => new Promise((resolve) => {
    const snap = () => G.recs.filter(attached).reduce((s, r) => ({ d: s.d + r.draws, t: s.t + r.tris, o: s.o + r.offTris }), { d: 0, t: 0, o: 0 });
    const frames = [];
    let prev = snap(), prevT = performance.now(), idle = 0;
    const step = () => {
      const cur = snap(), now = performance.now();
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

// Wait out entrance animations: after a minimum, sample short windows until two
// in a row have the same peak draw-call count (or give up at maxSettleMs).
async function settle(page) {
  const t0 = Date.now();
  await page.waitForTimeout(minSettleMs);
  let prev = -1;
  while (Date.now() - t0 < maxSettleMs) {
    const f = await page.evaluate(() => window.__gate.sample(10));
    const peak = Math.max(0, ...f.map((x) => x.draws));
    if (peak > 0 && peak === prev) return { settledMs: Date.now() - t0, stable: true };
    prev = peak;
  }
  return { settledMs: Date.now() - t0, stable: false };
}

async function gc(page) {
  await page.evaluate(() => { window.gc?.(); });
  await page.waitForTimeout(100);
  await page.evaluate(() => { window.gc?.(); });
}

async function gotoScene(page, s) {
  if (s.hash) {
    await page.evaluate((h) => { location.hash = h; }, s.hash);
  } else {
    await page.evaluate((h) => { if (location.hash !== '#3') location.hash = '#3'; }, null);
    await page.waitForTimeout(300);
    await page.evaluate((id) => document.querySelector(`section[data-id="gallery"] button[data-scene="${id}"]`).click(), s.scene);
  }
}

// ---------------------------------------------------------------- main
(async () => {
  const browser = await chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--js-flags=--expose-gc', '--enable-precise-memory-info'],
  });
  const page = await browser.newPage({ viewport: budgets.sampling.viewport, deviceScaleFactor: 1 });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 200)));
  page.on('console', (m) => { if (/too many active webgl contexts|context lost/i.test(m.text())) pageErrors.push(m.text().slice(0, 200)); });
  await page.route(/^https?:/, (r) => r.abort()); // no network: analytics and any remote fetch are out of scope
  await page.addInitScript(installProbe);
  await page.goto(`file://${htmlPath}#1`);
  await page.waitForTimeout(1000);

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
    await gotoScene(page, s);
    const st = await settle(page);
    const frames = await page.evaluate((n) => window.__gate.sample(n), SAMPLE_FRAMES);
    const m = { scene: s.id, ...st, ...summarize(frames), texMB: (await page.evaluate(() => window.__gate.census())).texMB };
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
    for (const s of scenes.slice(1)) { await gotoScene(page, s); await page.waitForTimeout(budgets.leak.dwellMs); }
    await gotoScene(page, anchor);
    await settle(page);
    await gc(page);
    return page.evaluate(() => window.__gate.census());
  };
  const base = await cycle();
  const leak = { anchor: anchor.id, baseline: base, cycles: [] };
  for (let c = 1; c <= cycles; c++) {
    const now = await cycle();
    const delta = Object.fromEntries(Object.keys(base.objects).map((k) => [k, now.objects[k] - base.objects[k]]));
    leak.cycles.push({ cycle: c, delta, contextsLive: now.contextsLive, texMBDelta: +(now.texMB - base.texMB).toFixed(2), heapMBDelta: +(now.heapMB - base.heapMB).toFixed(2) });
    console.log(`leak cycle ${c}: objects ${JSON.stringify(delta)}  contexts live ${now.contextsLive}  tex Δ ${(now.texMB - base.texMB).toFixed(2)} MB  heap Δ ${(now.heapMB - base.heapMB).toFixed(2)} MB`);
  }
  const L = budgets.leak;
  const last = leak.cycles[leak.cycles.length - 1];
  if (last) {
    for (const [k, d] of Object.entries(last.delta)) if (d > L.maxObjectDelta) failures.push(`leak: ${k} +${d} after ${cycles} cycles`);
    if (last.texMBDelta > L.maxTexMBDelta) failures.push(`leak: texture memory +${last.texMBDelta} MB`);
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
