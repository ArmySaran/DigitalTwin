import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { isLowPower, onLowPowerChange } from './quality.js';

/** Above ~1.5 the GPU cost grows fast and the visual gain is small. */
const MAX_PIXEL_RATIO = 1.5;
/** Cap the frame delta so a stalled tab does not make the simulation jump. */
const MAX_DT = 0.05;
/** Pointer travel (px) below which a press/release counts as a click, not an orbit. */
const CLICK_SLOP = 6;

/**
 * One wrapper that owns the renderer, camera, controls, sun, HTML label layer
 * and the render loop. Everything else registers a tick with `onTick`.
 *
 * Lifecycle: `new Stage()` → `start()` → … → `dispose()`.
 * Create it when the view is shown and dispose it when it is hidden, so the
 * page holds at most one live WebGL context.
 */
export class Stage {
  /**
   * @param {HTMLElement} host
   * @param {{ home: { pos: number[], target: number[] }, background?: number,
   *           fov?: number, shadowMapSize?: number, shadowExtent?: number }} opts
   */
  constructor(host, opts) {
    this.host = host;
    this.home = opts.home;
    this.scene = new THREE.Scene();
    this.fps = 0;
    this.lowPower = false;
    this.playing = false;
    this._raf = 0;
    this._ticks = new Set();
    this._last = 0;
    this._warm = 0;

    // Renderer ------------------------------------------------------------
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: false });
    this.renderer.setPixelRatio(this.pixelRatio());
    this.renderer.setClearColor(opts.background ?? 0xf1f5f9, 1);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    // Shadows of a mostly static plant do not need 60 Hz: callers request updates.
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true;
    host.appendChild(this.renderer.domElement);

    // HTML labels: crisp text, selectable, readable by screen readers.
    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = 'l3d';
    host.appendChild(this.labels.domElement);

    // Camera + controls (controls listen on the label layer, which is on top).
    this.camera = new THREE.PerspectiveCamera(opts.fov ?? 40, 1, 0.1, 500);
    this.controls = new OrbitControls(this.camera, this.labels.domElement);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI * 0.48;
    this.controls.minDistance = 4;
    this.controls.maxDistance = 120;

    // Lights ----------------------------------------------------------------
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0xcbd5e1, 1.6));
    this.sun = new THREE.DirectionalLight(0xffffff, 2.2);
    this.sun.position.set(18, 30, 14);
    this.sun.castShadow = true;
    const size = opts.shadowMapSize ?? 2048;
    this.sun.shadow.mapSize.set(size, size);
    const ext = opts.shadowExtent ?? 30;
    Object.assign(this.sun.shadow.camera, { left: -ext, right: ext, top: ext, bottom: -ext, far: Math.max(120, ext * 4) });
    this.sun.shadow.bias = -0.0005;
    this.scene.add(this.sun);

    this.resetView();

    // Resize: observe the host, not the window. The window listener only catches
    // devicePixelRatio changes (browser dragged to another monitor, zoom).
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(host);
    this._onWinResize = () => {
      if (Math.abs(this.pixelRatio() - this.renderer.getPixelRatio()) > 0.001) this.resize();
    };
    addEventListener('resize', this._onWinResize);
    this.resize();

    // Pause the loop while the tab is hidden.
    this._onVisibility = () => (document.hidden ? this._stopLoop() : this.playing && this._run());
    document.addEventListener('visibilitychange', this._onVisibility);

    // Global low-power flag (persisted, shared by every stage on the page).
    if (isLowPower()) this.setLowPower(true);
    this._offLowPower = onLowPowerChange((on) => this.setLowPower(on));
  }

  pixelRatio() {
    const cssScale = parseFloat(getComputedStyle(this.host).getPropertyValue('--stage-scale')) || 1;
    return Math.min((devicePixelRatio || 1) * cssScale, this.lowPower ? 1 : MAX_PIXEL_RATIO);
  }

  resize() {
    const pr = this.pixelRatio();
    if (Math.abs(pr - this.renderer.getPixelRatio()) > 0.001) this.renderer.setPixelRatio(pr);
    const w = this.host.clientWidth || 800;
    const h = this.host.clientHeight || 500;
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Low power: pixel ratio 1, no shadows. Materials recompile without shadow code. */
  setLowPower(on) {
    if (on === this.lowPower) return;
    this.lowPower = on;
    this.renderer.shadowMap.enabled = !on;
    this.sun.castShadow = !on;
    this.scene.traverse((o) => {
      if (!o.material) return;
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) m.needsUpdate = true;
    });
    this.requestShadowUpdate();
    this.resize();
  }

  requestShadowUpdate() {
    this.renderer.shadowMap.needsUpdate = true;
  }

  resetView() {
    this.camera.position.set(...this.home.pos);
    this.controls.target.set(...this.home.target);
    this.controls.update();
  }

  /** Register a per-frame callback `(dt, now) => void`. Returns an unsubscribe function. */
  onTick(fn) {
    this._ticks.add(fn);
    return () => this._ticks.delete(fn);
  }

  render() {
    this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);
  }

  start() {
    this.playing = true;
    if (!document.hidden) this._run();
  }

  stop() {
    this.playing = false;
    this._stopLoop();
  }

  _run() {
    if (this._raf) return;
    this._last = performance.now();
    this._warm = 3; // the first frames after (re)start include compile/upload hitches
    const frame = () => {
      this._raf = requestAnimationFrame(frame);
      const now = performance.now();
      const raw = (now - this._last) / 1000;
      this._last = now;
      if (this._warm > 0) this._warm--;
      else if (raw > 0) this.fps = this.fps ? this.fps * 0.92 + (1 / raw) * 0.08 : 1 / raw;
      const dt = Math.min(raw, MAX_DT);
      for (const t of this._ticks) t(dt, now);
      this.controls.update();
      this.render();
    };
    frame();
  }

  _stopLoop() {
    cancelAnimationFrame(this._raf);
    this._raf = 0;
  }

  /** Raycast from a pointer event against `targets`. Returns the first hit or null. */
  pick(ev, targets, recursive = true) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    return ray.intersectObjects(targets, recursive)[0] ?? null;
  }

  /** Click handler that ignores drags (orbiting must never select). Returns an unsubscribe. */
  onClick(fn) {
    const el = this.labels.domElement;
    let down = null;
    const pd = (e) => { down = e.button === 0 ? { x: e.clientX, y: e.clientY } : null; };
    const pu = (e) => {
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < CLICK_SLOP) fn(e);
      down = null;
    };
    el.addEventListener('pointerdown', pd);
    el.addEventListener('pointerup', pu);
    return () => {
      el.removeEventListener('pointerdown', pd);
      el.removeEventListener('pointerup', pu);
    };
  }

  /** HTML label anchored in 3D. */
  label(html, className = '') {
    const div = document.createElement('div');
    div.className = `tag3d ${className}`.trim();
    div.innerHTML = html;
    return new CSS2DObject(div);
  }

  /** PNG of the current view (for print, reports, thumbnails). */
  snapshot() {
    this.controls.update();
    this.requestShadowUpdate();
    this.render();
    return this.renderer.domElement.toDataURL('image/png');
  }

  /** Free every GPU resource and the WebGL context itself. */
  dispose() {
    this.stop();
    this._offLowPower();
    document.removeEventListener('visibilitychange', this._onVisibility);
    removeEventListener('resize', this._onWinResize);
    this._ro.disconnect();
    this.controls.dispose();

    const geometries = new Set();
    const materials = new Set();
    this.scene.traverse((o) => {
      if (o.geometry) geometries.add(o.geometry);
      if (o.material) for (const m of [].concat(o.material)) materials.add(m);
      if (o.isInstancedMesh) o.dispose();
    });
    geometries.forEach((g) => g.dispose());
    materials.forEach((m) => {
      for (const v of Object.values(m)) if (v?.isTexture) v.dispose();
      m.dispose();
    });
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.host.innerHTML = '';
  }
}
