import { icons } from '../icons.js';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export default {
  id: 'native',
  name: 'Native Apps',
  desc: 'Launch installed Linux applications',
  icon: icons.native,
  width: 720, height: 520,
  single: true,

  async mount(win, ctx) {
    win.body.innerHTML = `<div class="native"><input placeholder="Search installed apps…"></div>`;
    const box = win.body.querySelector('.native');
    const q = box.querySelector('input');
    let apps = [];
    try { apps = await ctx.api.apps(); } catch (e) { ctx.toast(e.message); }
    const render = () => {
      box.querySelectorAll('.na').forEach((n) => n.remove());
      const f = q.value.toLowerCase();
      for (const a of apps.filter((a) => !f || (a.name + a.comment).toLowerCase().includes(f))) {
        const d = document.createElement('div');
        d.className = 'na';
        d.innerHTML = `<b>${esc(a.name)}</b><span>${esc(a.comment || '')}</span>`;
        d.onclick = () => ctx.launchNative(a);
        box.append(d);
      }
    };
    q.oninput = render;
    render();
  },
};
