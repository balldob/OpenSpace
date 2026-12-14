// OpenSpace shell entry point.
import * as THREE from '../vendor/three.module.min.js';
import { CSS3DRenderer } from '../vendor/CSS3DRenderer.js';
import { api } from './api.js';
import { settings, themes } from './settings.js';
import { World } from './world.js';
import { CameraRig } from './camera.js';
import { WindowManager, WORKSPACES } from './wm.js';
import { apps } from './apps/index.js';
import { setupHud, toast } from './hud.js';

await api.init();

// --- renderers ---------------------------------------------------------
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(settings.get('fov'), innerWidth / innerHeight, 1, 300000);

// Machines (and VMs) without usable GPU acceleration may have no WebGL at
// all: fall back to a flat backdrop so the desktop still comes up. Windows
// keep working in 3D because they are CSS3D, not WebGL.
function flatRenderer() {
  const el = document.createElement('div');
  el.className = 'flat-world';
  document.body.classList.add('no-webgl');
  return {
    domElement: el, setPixelRatio() {}, setSize() {}, render() {},
    setAnimationLoop(fn) { const loop = () => { fn(); requestAnimationFrame(loop); }; requestAnimationFrame(loop); },
  };
}
let gl;
try {
  gl = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
} catch (e) {
  console.warn('OpenSpace: WebGL unavailable, using the flat backdrop:', e);
  gl = flatRenderer();
  setTimeout(() => toast('No 3D acceleration here: running with a flat backdrop'), 1500);
}
gl.setPixelRatio(Math.min(devicePixelRatio, 2));
gl.setSize(innerWidth, innerHeight);
document.getElementById('world').append(gl.domElement);

const css = new CSS3DRenderer();
css.setSize(innerWidth, innerHeight);
document.getElementById('space').append(css.domElement);

const rig = new CameraRig(camera, gl.domElement);
const world = new World(scene);
WORKSPACES.forEach((w, i) => world.addMarker(w.center, w.name, i));

// --- window manager + apps --------------------------------------------
const wm = new WindowManager(scene, camera, rig);
apps.forEach((a) => wm.register(a));

const ctx = {
  api, wm, rig, settings, themes, toast,
  openFile(path) {
    const ed = wm.open('editor', { state: { path } });
    return ed;
  },
  async launchNative(app) {
    try { await api.launch(app.id); toast(`Launching ${app.name}…`); }
    catch (e) { toast(e.message); }
  },
};
wm.ctx = ctx;
setupHud(ctx);

// --- settings wiring ---------------------------------------------------
const applySetting = (k) => {
  if (k === 'crt') document.body.classList.toggle('no-crt', !settings.get('crt'));
  if (k === 'opacity') document.documentElement.style.setProperty('--win-opacity', settings.get('opacity'));
  if (k === 'fov') { camera.fov = settings.get('fov'); camera.updateProjectionMatrix(); }
};
['crt', 'opacity', 'fov'].forEach(applySetting);
settings.on(applySetting);

// --- initial layout ----------------------------------------------------
if (!wm.restore() || !wm.windows.length) {
  wm.open('welcome', { ws: 0, fly: false });
  wm.open('terminal', { ws: 0, fly: false });
  wm.open('monitor', { ws: 0, fly: false });
  wm.open('files', { ws: 1, fly: false });
  wm.open('notes', { ws: 1, fly: false });
  wm.open('settings', { ws: 2, fly: false });
  wm.open('about', { ws: 3, fly: false });
  wm.activate(wm.windows[0]);
}
wm.setCurrent(0, false);

// --- keyboard ----------------------------------------------------------
const typing = () => {
  const a = document.activeElement;
  return a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable);
};
addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.code === 'Space') { e.preventDefault(); ctx.palette.isOpen() ? ctx.palette.close() : ctx.palette.open(); return; }
  if (e.ctrlKey && e.key === '[') { e.preventDefault(); wm.cycle(-1); return; }
  if (e.ctrlKey && e.key === ']') { e.preventDefault(); wm.cycle(1); return; }
  if (e.ctrlKey && e.shiftKey && /^Digit[1-4]$/.test(e.code) && wm.active) {
    e.preventDefault(); wm.moveToWorkspace(wm.active, +e.code.slice(5) - 1, true); return;
  }
  if (e.key === 'Escape') {
    if (typing()) document.activeElement.blur();
    else wm.overview();
    return;
  }
  if (typing() || e.ctrlKey || e.altKey || e.metaKey) return;
  if (/^[1-4]$/.test(e.key)) wm.setCurrent(+e.key - 1);
});

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  gl.setSize(innerWidth, innerHeight);
  css.setSize(innerWidth, innerHeight);
});

// --- loop --------------------------------------------------------------
const clock = new THREE.Clock();
let frames = 0, slow = 0, flat = document.body.classList.contains('no-webgl');
const hideBoot = () => document.getElementById('boot').classList.add('done');
setTimeout(hideBoot, 15000); // never leave the loading screen up forever
// WebGL that only works through slow software rendering (VMs, missing GPU
// drivers) can take seconds per frame: detect that and use the flat backdrop.
function goFlat() {
  if (flat) return;
  flat = true;
  gl.setAnimationLoop(null);
  gl.domElement.remove();
  const f = flatRenderer();
  document.getElementById('world').append(f.domElement);
  f.setAnimationLoop(frame);
  toast('3D rendering is too slow here (no GPU acceleration?): switched to a flat backdrop');
}
function frame() {
  const raw = clock.getDelta();
  const dt = Math.min(raw, 0.1);
  const t = clock.elapsedTime;
  rig.update(dt);
  if (!flat) {
    if (frames > 2 && frames < 40 && raw > 0.4 && ++slow >= 3) return goFlat();
    world.update(t, dt, camera);
    gl.render(scene, camera);
  }
  wm.cull();
  css.render(scene, camera);
  ctx.hudFrame();
  if (++frames === 3) setTimeout(hideBoot, 400);
}
gl.setAnimationLoop(frame);

window.openspace = ctx; // handy for poking around in devtools
