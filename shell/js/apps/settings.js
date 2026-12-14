import { icons } from '../icons.js';

export default {
  id: 'settings',
  name: 'Settings',
  desc: 'Theme, effects, controls',
  icon: icons.settings,
  width: 600, height: 620,
  single: true,

  mount(win, ctx) {
    const { settings, themes } = ctx;
    const sw = Object.entries(themes).map(([k, t]) =>
      `<button title="${t.name}" data-t="${k}" style="background:linear-gradient(135deg, ${t.grid}, ${t.horizon} 60%, ${t.top})"></button>`).join('');
    win.body.innerHTML = `<div class="settings">
      <h3>Look</h3>
      <div class="set-row"><label>Theme</label><div class="swatches">${sw}</div></div>
      <div class="set-row"><label>CRT scanlines</label><input type="checkbox" data-k="crt"></div>
      <div class="set-row"><label>Window opacity</label><input type="range" min="0.5" max="1" step="0.01" data-k="opacity"></div>
      <h3>World</h3>
      <div class="set-row"><label>Grid plane</label><input type="checkbox" data-k="grid"></div>
      <div class="set-row"><label>Stars</label><input type="checkbox" data-k="stars"></div>
      <div class="set-row"><label>Drifting planes &amp; dust</label><input type="checkbox" data-k="motion"></div>
      <h3>Navigation</h3>
      <div class="set-row"><label>Field of view</label><input type="range" min="40" max="90" step="1" data-k="fov"></div>
      <div class="set-row"><label>Flight speed</label><input type="range" min="0.3" max="3" step="0.1" data-k="flySpeed"></div>
      <h3>Reset</h3>
      <div class="set-row"><label>Reset settings</label><button class="btn ghost rs">Reset</button></div>
      <div class="set-row"><label>Close all windows &amp; reset layout</label><button class="btn ghost rl">Reset layout</button></div>
    </div>`;
    const $$ = (s) => win.body.querySelectorAll(s);
    const sync = () => {
      $$('.swatches button').forEach((b) => b.classList.toggle('on', b.dataset.t === settings.get('theme')));
      $$('[data-k]').forEach((i) => { if (i.type === 'checkbox') i.checked = settings.get(i.dataset.k); else i.value = settings.get(i.dataset.k); });
    };
    $$('.swatches button').forEach((b) => (b.onclick = () => { settings.set('theme', b.dataset.t); sync(); }));
    $$('[data-k]').forEach((i) => (i.oninput = () => settings.set(i.dataset.k, i.type === 'checkbox' ? i.checked : parseFloat(i.value))));
    win.body.querySelector('.rs').onclick = () => { settings.reset(); sync(); };
    win.body.querySelector('.rl').onclick = () => { ctx.wm.reset(); ctx.wm.open('welcome'); };
    sync();
  },
};
