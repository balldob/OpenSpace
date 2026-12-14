// Window manager: every app window is a real DOM panel placed in 3D space via
// CSS3DRenderer. Windows live on arcs around workspace "sectors" spread over
// the open plane. Drag a title bar to slide a panel, Shift+drag to push/pull
// and swivel it, drag the corner to resize, double-click to fly to it.
import * as THREE from '../vendor/three.module.min.js';
import { CSS3DObject } from '../vendor/CSS3DRenderer.js';
import { icons } from './icons.js';

export const WORKSPACES = [
  { name: 'Orbit',   center: new THREE.Vector3(0, 0, 0) },
  { name: 'Nebula',  center: new THREE.Vector3(7500, 0, -9000) },
  { name: 'Horizon', center: new THREE.Vector3(-8000, 0, -17000) },
  { name: 'Deep',    center: new THREE.Vector3(1500, 0, -27000) },
];
const RADIUS = 1500;
const SLOT_ANGLES = [0, -34, 34, -68, 68, -102, 102].map((d) => THREE.MathUtils.degToRad(d));
const SAVE_KEY = 'openspace.layout.v1';

let nextId = 1;

export class Win {
  constructor(wm, app, opts = {}) {
    this.wm = wm;
    this.app = app;
    this.id = nextId++;
    this.ws = opts.ws ?? wm.current;
    this.w = opts.w ?? app.width ?? 760;
    this.h = opts.h ?? app.height ?? 500;
    this.slot = null;

    const anchor = document.createElement('div');
    anchor.className = 'os-win-anchor';
    anchor.style.width = this.w + 'px';
    anchor.style.height = this.h + 'px';
    anchor.innerHTML = `
      <div class="os-win">
        <div class="os-titlebar">
          <span class="os-win-icon">${app.icon}</span>
          <span class="os-win-title"></span>
          <div class="os-win-actions">
            <button data-act="send" title="Send to next sector">${icons.send}</button>
            <button data-act="focus" title="Fly to window (double-click title)">${icons.focus}</button>
            <button data-act="close" title="Close">${icons.close}</button>
          </div>
        </div>
        <div class="os-win-body"></div>
        <div class="os-win-resize"></div>
      </div>`;
    this.anchor = anchor;
    this.el = anchor.firstElementChild;
    this.body = this.el.querySelector('.os-win-body');
    this.titleEl = this.el.querySelector('.os-win-title');
    this.setTitle(opts.title || app.name);

    this.obj = new CSS3DObject(anchor);
    wm.scene.add(this.obj);

    if (opts.position) {
      this.obj.position.fromArray(opts.position);
      this.obj.quaternion.fromArray(opts.quaternion);
      this.slot = opts.slot ?? null;
    } else {
      this.place();
    }
    this.bind();
    this.ctl = app.mount(this, wm.ctx, opts.state || {}) || {};
  }

  setTitle(t) { this.title = t; this.titleEl.textContent = t; if (this.wm.active === this) this.wm.emit(); }

  /** Put the window in the first free slot on its workspace arc. */
  place() {
    const used = new Set(this.wm.windows.filter((w) => w !== this && w.ws === this.ws).map((w) => w.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    this.slot = slot;
    const row = Math.floor(slot / SLOT_ANGLES.length);
    const a = SLOT_ANGLES[slot % SLOT_ANGLES.length] + row * 0.17;
    const c = WORKSPACES[this.ws].center;
    const y = row === 0 ? 30 : row % 2 ? 640 : -560;
    this.obj.position.set(c.x - Math.sin(a) * RADIUS, c.y + y, c.z - Math.cos(a) * RADIUS);
    this.obj.lookAt(c.x, c.y + y * 0.6, c.z);
  }

  normal() { return new THREE.Vector3(0, 0, 1).applyQuaternion(this.obj.quaternion); }

  bind() {
    const bar = this.el.querySelector('.os-titlebar');
    const cam = this.wm.camera;

    this.el.addEventListener('pointerdown', () => this.wm.activate(this), true);
    bar.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) this.focus(); });
    bar.querySelector('[data-act=close]').onclick = () => this.close();
    bar.querySelector('[data-act=focus]').onclick = () => this.focus();
    bar.querySelector('[data-act=send]').onclick = () => this.wm.moveToWorkspace(this, (this.ws + 1) % WORKSPACES.length, true);

    // world units per screen pixel at this window's distance
    const pxScale = () => {
      const d = cam.position.distanceTo(this.obj.position);
      return (2 * d * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2)) / innerHeight;
    };

    bar.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      bar.setPointerCapture(e.pointerId);
      let last = { x: e.clientX, y: e.clientY };
      const k = pxScale();
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.obj.quaternion);
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.obj.quaternion);
      const move = (ev) => {
        const dx = ev.clientX - last.x, dy = ev.clientY - last.y;
        last = { x: ev.clientX, y: ev.clientY };
        if (ev.shiftKey) {
          // push/pull along the view ray, swivel around Y
          const toCam = cam.position.clone().sub(this.obj.position).normalize();
          this.obj.position.addScaledVector(toCam, dy * k * 2.5);
          this.obj.rotateY(dx * 0.004);
        } else {
          this.obj.position.addScaledVector(right, dx * k).addScaledVector(up, -dy * k);
        }
      };
      const up_ = () => {
        bar.removeEventListener('pointermove', move);
        bar.removeEventListener('pointerup', up_);
        this.wm.save();
      };
      bar.addEventListener('pointermove', move);
      bar.addEventListener('pointerup', up_);
    });

    const grip = this.el.querySelector('.os-win-resize');
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault(); e.stopPropagation();
      grip.setPointerCapture(e.pointerId);
      const k = pxScale();
      const start = { x: e.clientX, y: e.clientY, w: this.w, h: this.h };
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.obj.quaternion);
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.obj.quaternion);
      const p0 = this.obj.position.clone();
      const move = (ev) => {
        const w = Math.max(320, start.w + (ev.clientX - start.x) * k);
        const h = Math.max(200, start.h + (ev.clientY - start.y) * k);
        this.resize(w, h);
        // keep the top-left corner pinned
        this.obj.position.copy(p0).addScaledVector(right, (w - start.w) / 2).addScaledVector(up, -(h - start.h) / 2);
      };
      const up_ = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up_);
        this.wm.save();
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up_);
    });
  }

  resize(w, h) {
    this.w = Math.round(w); this.h = Math.round(h);
    this.anchor.style.width = this.w + 'px';
    this.anchor.style.height = this.h + 'px';
    this.ctl.resize?.();
  }

  focus() {
    this.wm.activate(this);
    this.wm.setCurrent(this.ws, false);
    this.wm.rig.lookAtPanel(this.obj.position, this.normal(), this.w, this.h);
  }

  close() {
    this.ctl.destroy?.();
    this.el.classList.add('closing');
    this.wm.windows = this.wm.windows.filter((w) => w !== this);
    if (this.wm.active === this) this.wm.active = null;
    this.wm.emit();
    this.wm.save();
    setTimeout(() => this.wm.scene.remove(this.obj), 260);
  }

  serialize() {
    return {
      app: this.app.id, ws: this.ws, slot: this.slot, w: this.w, h: this.h, title: this.title,
      position: this.obj.position.toArray(), quaternion: this.obj.quaternion.toArray(),
      state: this.ctl.serialize?.() || {},
    };
  }
}

export class WindowManager {
  constructor(scene, camera, rig) {
    this.scene = scene;
    this.camera = camera;
    this.rig = rig;
    this.windows = [];
    this.active = null;
    this.current = 0;
    this.apps = {};
    this.listeners = new Set();
    this.ctx = null; // set by main: shared services for apps
    this._fwd = new THREE.Vector3();
    this._tmp = new THREE.Vector3();
  }

  register(app) { this.apps[app.id] = app; }
  on(fn) { this.listeners.add(fn); }
  emit() { this.listeners.forEach((fn) => fn(this)); }

  open(appId, opts = {}) {
    const app = this.apps[appId];
    if (!app) throw new Error(`unknown app ${appId}`);
    if (app.single) {
      const existing = this.windows.find((w) => w.app.id === appId);
      if (existing) { existing.focus(); return existing; }
    }
    const win = new Win(this, app, opts);
    this.windows.push(win);
    this.activate(win);
    if (!opts.position && opts.fly !== false) {
      // glance toward the new window without leaving the sector
      const c = WORKSPACES[win.ws].center;
      if (win.ws !== this.current || this.rig.pos.distanceTo(c) > 2500) this.setCurrent(win.ws);
    }
    this.save();
    return win;
  }

  activate(win) {
    if (this.active === win) return;
    this.active?.el.classList.remove('active');
    this.active = win;
    win?.el.classList.add('active');
    this.emit();
  }

  setCurrent(i, fly = true) {
    this.current = i;
    if (fly) {
      const c = WORKSPACES[i].center;
      this.rig.flyTo(new THREE.Vector3(c.x, c.y + 80, c.z + 420), 0, -0.03);
    }
    this.emit();
  }

  overview() { this.setCurrent(this.current); }

  moveToWorkspace(win, ws, follow = false) {
    win.ws = ws;
    win.place();
    this.save();
    if (follow) this.setCurrent(ws);
    this.emit();
  }

  cycle(dir = 1) {
    const list = this.windows;
    if (!list.length) return;
    const i = list.indexOf(this.active);
    list[(i + dir + list.length) % list.length].focus();
  }

  /** Hide panels behind the camera or very far away (CSS3D doesn't cull). */
  cull() {
    const cam = this.camera.position;
    this.rig.forward(this._fwd);
    for (const w of this.windows) {
      this._tmp.subVectors(w.obj.position, cam);
      const d = this._tmp.length();
      const ahead = this._tmp.dot(this._fwd);
      w.obj.visible = d < 45000 && ahead > -Math.max(w.w, w.h) * 0.6;
    }
  }

  save() {
    clearTimeout(this._saveT);
    this._saveT = setTimeout(() => {
      localStorage.setItem(SAVE_KEY, JSON.stringify(this.windows.map((w) => w.serialize())));
    }, 300);
  }

  restore() {
    let data;
    try { data = JSON.parse(localStorage.getItem(SAVE_KEY) || 'null'); } catch { data = null; }
    if (!Array.isArray(data)) return false;
    for (const d of data) {
      if (!this.apps[d.app]) continue;
      const win = new Win(this, this.apps[d.app], d);
      this.windows.push(win);
    }
    this.emit();
    return true;
  }

  reset() {
    for (const w of [...this.windows]) w.close();
    localStorage.removeItem(SAVE_KEY);
  }
}
