// Free-flying camera: drag empty space to look, WASD/QE to fly, wheel to
// glide forward/back, and smooth animated flights to windows/workspaces.
import * as THREE from '../vendor/three.module.min.js';
import { settings } from './settings.js';

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

export class CameraRig {
  constructor(camera, dom) {
    this.camera = camera;
    this.dom = dom;
    this.pos = new THREE.Vector3(0, 80, 420);
    this.yaw = 0;
    this.pitch = -0.03;
    this.vel = new THREE.Vector3();
    this.keys = new Set();
    this.tween = null;
    this.onMove = null;
    this.bind();
    this.apply();
  }

  bind() {
    let drag = null;
    this.dom.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.button !== 2) return;
      document.activeElement?.blur?.();
      drag = { x: e.clientX, y: e.clientY };
      this.dom.setPointerCapture(e.pointerId);
      this.dom.classList.add('dragging');
      this.tween = null;
    });
    this.dom.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag = { x: e.clientX, y: e.clientY };
      this.yaw += dx * 0.0026;
      this.pitch = THREE.MathUtils.clamp(this.pitch + dy * 0.0026, -1.45, 1.45);
    });
    const end = () => { drag = null; this.dom.classList.remove('dragging'); };
    this.dom.addEventListener('pointerup', end);
    this.dom.addEventListener('pointercancel', end);
    this.dom.addEventListener('contextmenu', (e) => e.preventDefault());
    this.dom.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.tween = null;
      this.pos.addScaledVector(this.forward(), -e.deltaY * 2.2 * settings.get('flySpeed'));
    }, { passive: false });

    const typing = () => {
      const a = document.activeElement;
      return a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable);
    };
    addEventListener('keydown', (e) => {
      if (typing() || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if ('wasdqe'.includes(k) && k.length === 1 || k === 'shift' || k.startsWith('arrow')) {
        this.keys.add(k);
        this.tween = null;
      }
    });
    addEventListener('keyup', (e) => this.keys.delete(e.key.toLowerCase()));
    addEventListener('blur', () => this.keys.clear());
  }

  forward(out = new THREE.Vector3()) {
    const cp = Math.cos(this.pitch);
    return out.set(-Math.sin(this.yaw) * cp, Math.sin(this.pitch), -Math.cos(this.yaw) * cp);
  }

  /** Fly to a position, looking along (yaw, pitch). */
  flyTo(pos, yaw, pitch = 0, duration = 1.1) {
    const dist = this.pos.distanceTo(pos);
    duration = Math.min(2.6, duration + dist / 12000);
    this.tween = {
      from: { pos: this.pos.clone(), yaw: this.yaw, pitch: this.pitch },
      to: { pos: pos.clone(), yaw: this.yaw + wrap(yaw - this.yaw), pitch },
      t: 0, duration,
      // arc upward for long flights so you sail over the plane
      lift: Math.min(1400, dist * 0.12),
    };
  }

  /** Point the camera straight at a plane facing `normal` (world) at `point`. */
  lookAtPanel(point, normal, w, h) {
    const fov = THREE.MathUtils.degToRad(this.camera.fov);
    const tan = Math.tan(fov / 2);
    const fitH = (h / 2 + 40) / tan;
    const fitW = (w / 2 + 60) / (tan * this.camera.aspect);
    const native = (innerHeight / 2) / tan; // 1 CSS px == 1 screen px: crisp text
    const d = Math.max(fitH, fitW, native);
    const pos = point.clone().addScaledVector(normal, d);
    const yaw = Math.atan2(normal.x, normal.z);
    const pitch = Math.asin(THREE.MathUtils.clamp(-normal.y, -1, 1));
    this.flyTo(pos, yaw, pitch, 0.9);
  }

  update(dt) {
    if (this.tween) {
      const tw = this.tween;
      tw.t = Math.min(1, tw.t + dt / tw.duration);
      const k = ease(tw.t);
      this.pos.lerpVectors(tw.from.pos, tw.to.pos, k);
      this.pos.y += Math.sin(k * Math.PI) * tw.lift;
      this.yaw = tw.from.yaw + (tw.to.yaw - tw.from.yaw) * k;
      this.pitch = tw.from.pitch + (tw.to.pitch - tw.from.pitch) * k;
      if (tw.t >= 1) this.tween = null;
    } else {
      const speed = 2400 * settings.get('flySpeed') * (this.keys.has('shift') ? 3.5 : 1);
      const f = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
      const r = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
      const want = new THREE.Vector3();
      if (this.keys.has('w') || this.keys.has('arrowup')) want.add(f);
      if (this.keys.has('s') || this.keys.has('arrowdown')) want.sub(f);
      if (this.keys.has('d') || this.keys.has('arrowright')) want.add(r);
      if (this.keys.has('a') || this.keys.has('arrowleft')) want.sub(r);
      if (this.keys.has('e')) want.y += 1;
      if (this.keys.has('q')) want.y -= 1;
      if (want.lengthSq()) want.normalize().multiplyScalar(speed);
      this.vel.lerp(want, 1 - Math.exp(-dt * 8));
      this.pos.addScaledVector(this.vel, dt);
    }
    this.pos.y = Math.max(this.pos.y, -600);
    this.apply();
  }

  apply() {
    this.camera.position.copy(this.pos);
    this.camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ');
    this.camera.updateMatrixWorld();
  }
}
