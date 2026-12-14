import { icons } from '../icons.js';

const gib = (b) => (b / 2 ** 30).toFixed(1);
const dur = (s) => { const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60); return (d ? d + 'd ' : '') + h + 'h ' + m + 'm'; };

export default {
  id: 'monitor',
  name: 'System Monitor',
  desc: 'CPU, memory, disk and uptime',
  icon: icons.monitor,
  width: 640, height: 560,
  single: true,

  mount(win, ctx) {
    win.body.innerHTML = `<div class="mon">
      <div class="card"><div class="k">CPU</div><div class="v cpu">–</div><canvas class="gc"></canvas></div>
      <div class="card"><div class="k">Memory</div><div class="v mem">–</div><canvas class="gm"></canvas></div>
      <div class="card"><div class="k">Disk /</div><div class="v disk">–</div><div class="bar"><i class="db"></i></div></div>
      <div class="card"><div class="k">Uptime</div><div class="v up">–</div><div class="muted load"></div></div>
      <div class="card wide"><div class="k">System</div><dl class="info"></dl></div></div>`;
    const $ = (s) => win.body.querySelector(s);
    const hc = [], hm = [];
    const css = getComputedStyle(document.documentElement);

    function graph(cv, data, color) {
      const r = devicePixelRatio || 1, w = cv.clientWidth * r, h = cv.clientHeight * r;
      cv.width = w; cv.height = h;
      const g = cv.getContext('2d');
      g.clearRect(0, 0, w, h);
      // retro bar graph
      const n = 40, bw = w / n;
      g.fillStyle = color;
      data.slice(-n).forEach((v, i) => {
        const bh = Math.max(2 * r, (v / 100) * h);
        for (let y = h - bh; y < h; y += 4 * r) g.fillRect(i * bw + 1, y, bw - 2, 3 * r);
      });
    }

    async function tick() {
      let s;
      try { s = await ctx.api.sys(); } catch { return; }
      hc.push(s.cpu); hm.push((100 * s.mem.used) / s.mem.total);
      if (hc.length > 60) { hc.shift(); hm.shift(); }
      $('.cpu').innerHTML = `${s.cpu.toFixed(0)}<small>% of ${s.cpus} cores</small>`;
      $('.mem').innerHTML = `${gib(s.mem.used)}<small> / ${gib(s.mem.total)} GiB</small>`;
      $('.disk').innerHTML = `${gib(s.disk.used)}<small> / ${gib(s.disk.total)} GiB</small>`;
      $('.db').style.width = (100 * s.disk.used / s.disk.total) + '%';
      $('.up').textContent = dur(s.uptime);
      $('.load').textContent = 'load ' + s.load.map((l) => l.toFixed(2)).join('  ');
      $('.info').innerHTML = `<dt>Host</dt><dd>${s.hostname}</dd><dt>OS</dt><dd>${s.os}</dd><dt>Kernel</dt><dd>${s.kernel} (${s.arch})</dd><dt>User</dt><dd>${s.user}</dd>`;
      graph($('.gc'), hc, css.getPropertyValue('--accent').trim());
      graph($('.gm'), hm, css.getPropertyValue('--accent-2').trim());
    }
    tick();
    const iv = setInterval(tick, 1500);
    return { destroy: () => clearInterval(iv) };
  },
};
