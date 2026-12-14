import { icons } from '../icons.js';

export default {
  id: 'about',
  name: 'About OpenSpace',
  desc: 'Version and system info',
  icon: icons.about,
  width: 520, height: 480,
  single: true,

  async mount(win, ctx) {
    win.body.innerHTML = `<div class="about"><div class="orb"></div><h2>OpenSpace</h2><p class="muted">1.0 "Horizon" · a retro 3D Linux desktop</p><dl></dl></div>`;
    const s = await ctx.api.sys().catch(() => null);
    if (!s) return;
    win.body.querySelector('dl').innerHTML = `<dt>Base</dt><dd>Debian 13 (trixie)</dd><dt>System</dt><dd>${s.os}</dd><dt>Kernel</dt><dd>${s.kernel}</dd>
      <dt>Arch</dt><dd>${s.arch}</dd><dt>Shell mode</dt><dd>${ctx.api.demo ? 'demo (browser)' : 'native'}</dd><dt>Renderer</dt><dd>WebGL + CSS3D</dd>`;
  },
};
