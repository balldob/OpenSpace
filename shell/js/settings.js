// Tiny persisted settings store with change listeners.
const KEY = 'openspace.settings.v1';

export const defaults = {
  theme: 'synthwave',  // sky palette preset
  crt: true,           // scanlines + vignette + flicker
  grid: true,
  stars: true,
  motion: true,        // drifting decor planes / dust
  opacity: 0.88,       // window glass opacity
  fov: 60,
  flySpeed: 1,
};

export const themes = {
  synthwave: { name: 'Synthwave', top: '#0b0221', horizon: '#ff2a6d', bottom: '#05010f', grid: '#ff3ec8', glow: '#00f0ff', sun1: '#ffe45e', sun2: '#ff2a8a' },
  outrun:    { name: 'Outrun',    top: '#06021a', horizon: '#ff6c11', bottom: '#020008', grid: '#2de2e6', glow: '#f6019d', sun1: '#ffd319', sun2: '#ff2975' },
  vapor:     { name: 'Vapor',     top: '#1a0b2e', horizon: '#ff71ce', bottom: '#0a0414', grid: '#01cdfe', glow: '#b967ff', sun1: '#fffb96', sun2: '#ff71ce' },
  phosphor:  { name: 'Phosphor',  top: '#000800', horizon: '#0f5f1f', bottom: '#000300', grid: '#33ff66', glow: '#7dff9a', sun1: '#b6ffc4', sun2: '#1f9f3f' },
  amber:     { name: 'Amber',     top: '#0a0500', horizon: '#7a3f00', bottom: '#030100', grid: '#ffb000', glow: '#ffcc55', sun1: '#ffe9a8', sun2: '#ff8c00' },
};

const listeners = new Set();
let state = { ...defaults };
try { Object.assign(state, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}

export const settings = {
  get: (k) => state[k],
  all: () => ({ ...state }),
  set(k, v) {
    state[k] = v;
    localStorage.setItem(KEY, JSON.stringify(state));
    listeners.forEach((fn) => fn(k, v, state));
  },
  reset() {
    state = { ...defaults };
    localStorage.setItem(KEY, JSON.stringify(state));
    Object.keys(state).forEach((k) => listeners.forEach((fn) => fn(k, state[k], state)));
  },
  on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
};
