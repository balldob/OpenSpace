// 2D overlay: top bar (sectors, tray, clock, power), dock, launcher palette, toasts.
import { WORKSPACES } from './wm.js';

export function toast(msg, ms = 3200) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.getElementById('toasts').append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
}

export function setupHud(ctx) {
  const { wm, api, rig } = ctx;
  const $ = (s) => document.querySelector(s);

  // --- sectors ---------------------------------------------------------
  const wsNav = $('#workspaces');
  WORKSPACES.forEach((w, i) => {
    const b = document.createElement('button');
    b.innerHTML = `<span class="dot"></span>${i + 1} ${w.name}`;
    b.onclick = () => wm.setCurrent(i);
    wsNav.append(b);
  });

  // --- dock ------------------------------------------------------------
  const dock = $('#dock');
  const dockApps = ['terminal', 'files', 'editor', 'monitor', 'notes', 'native', 'wifi', 'settings'];
  dockApps.forEach((id, i) => {
    if (i === 5) dock.insertAdjacentHTML('beforeend', '<div class="sep"></div>');
    const a = wm.apps[id];
    const b = document.createElement('button');
    b.className = 'dock-btn';
    b.dataset.app = id;
    b.innerHTML = `${a.icon}<span class="label">${a.name}</span>`;
    b.onclick = () => wm.open(id);
    dock.append(b);
  });

  const refresh = () => {
    [...wsNav.children].forEach((b, i) => {
      b.classList.toggle('current', i === wm.current);
      b.classList.toggle('has', wm.windows.some((w) => w.ws === i));
    });
    dock.querySelectorAll('.dock-btn').forEach((b) => b.classList.toggle('running', wm.windows.some((w) => w.app.id === b.dataset.app)));
    $('#active-title').textContent = wm.active ? wm.active.title : '';
  };
  wm.on(refresh);
  refresh();

  $('#tray-mode').textContent = api.demo ? 'demo' : '';

  // --- clock + cpu -----------------------------------------------------
  const clock = $('#clock');
  const tickClock = () => { clock.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); };
  tickClock(); setInterval(tickClock, 5000);
  clock.onclick = () => wm.open('monitor');
  $('#wifi-btn').onclick = () => wm.open('wifi');

  const cpuCv = $('#tray-cpu canvas'), cpuTxt = $('#tray-cpu span'), hist = [];
  const tickCpu = async () => {
    try {
      const s = await api.sys();
      hist.push(s.cpu); if (hist.length > 24) hist.shift();
      cpuTxt.textContent = Math.round(s.cpu) + '%';
      const g = cpuCv.getContext('2d');
      g.clearRect(0, 0, 48, 16);
      g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent');
      hist.forEach((v, i) => { const h = Math.max(1, Math.round(v / 100 * 16)); g.fillRect(i * 2, 16 - h, 1, h); });
    } catch {}
  };
  tickCpu(); setInterval(tickCpu, 2000);

  // --- power -----------------------------------------------------------
  const pm = $('#power-menu');
  $('#power-btn').onclick = (e) => { e.stopPropagation(); pm.classList.toggle('hidden'); };
  addEventListener('pointerdown', (e) => { if (!pm.contains(e.target) && e.target.closest('#power-btn') == null) pm.classList.add('hidden'); });
  pm.querySelectorAll('[data-power]').forEach((b) => (b.onclick = async () => {
    pm.classList.add('hidden');
    const act = b.dataset.power;
    if ((act === 'poweroff' || act === 'reboot') && !confirm(`${b.textContent}?`)) return;
    try { await api.power(act); toast(b.textContent + '…'); } catch (e) { toast(e.message); }
  }));

  // --- palette ---------------------------------------------------------
  const pal = $('#palette'), input = $('#pal-input'), list = $('#pal-list');
  let items = [], sel = 0, natives = null;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const build = () => {
    const q = input.value.toLowerCase().trim();
    const all = [
      ...Object.values(wm.apps).map((a) => ({ name: a.name, desc: a.desc, icon: a.icon, kind: 'space app', run: () => wm.open(a.id) })),
      ...WORKSPACES.map((w, i) => ({ name: `Fly to ${w.name}`, desc: `Sector 0${i + 1}`, icon: wm.apps.welcome.icon, kind: 'sector', run: () => wm.setCurrent(i) })),
      ...wm.windows.map((w) => ({ name: w.title, desc: `window in ${WORKSPACES[w.ws].name}`, icon: w.app.icon, kind: 'window', run: () => w.focus() })),
      ...(natives || []).map((a) => ({ name: a.name, desc: a.comment, icon: wm.apps.native.icon, kind: 'native', run: () => ctx.launchNative(a) })),
    ];
    items = all.filter((i) => !q || (i.name + ' ' + (i.desc || '')).toLowerCase().includes(q)).slice(0, 40);
    sel = Math.min(sel, Math.max(0, items.length - 1));
    list.innerHTML = items.map((it, i) => `<div class="pal-item ${i === sel ? 'sel' : ''}" data-i="${i}"><div class="ic">${it.icon}</div><div><div class="nm">${esc(it.name)}</div><div class="ds">${esc(it.desc || '')}</div></div><span class="kind">${it.kind}</span></div>`).join('');
    list.querySelectorAll('.pal-item').forEach((el) => (el.onclick = () => { close(); items[+el.dataset.i].run(); }));
    list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  };
  const open = async () => {
    pal.classList.remove('hidden'); input.value = ''; sel = 0; build(); input.focus();
    if (!natives) { try { natives = await api.apps(); build(); } catch { natives = []; } }
  };
  const close = () => { pal.classList.add('hidden'); input.blur(); };
  ctx.palette = { open, close, isOpen: () => !pal.classList.contains('hidden') };
  $('#logo').onclick = open;
  pal.addEventListener('pointerdown', (e) => { if (e.target === pal) close(); });
  input.oninput = () => { sel = 0; build(); };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown') { sel = Math.min(items.length - 1, sel + 1); build(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); build(); e.preventDefault(); }
    else if (e.key === 'Enter') { const it = items[sel]; close(); it?.run(); }
    else if (e.key === 'Escape' || (e.key === ' ' && e.ctrlKey)) { close(); e.preventDefault(); }
  });

  // --- coords + compass ------------------------------------------------
  const coords = $('#hud-coords'), needle = $('#compass .needle');
  ctx.hudFrame = () => {
    const p = rig.pos;
    coords.textContent = `X ${p.x.toFixed(0).padStart(7)}  Y ${p.y.toFixed(0).padStart(6)}  Z ${p.z.toFixed(0).padStart(7)}\nHDG ${(((-rig.yaw * 180 / Math.PI) % 360 + 360) % 360).toFixed(0).padStart(3, '0')}°  SECTOR ${WORKSPACES[wm.current].name.toUpperCase()}`;
    needle.style.transform = `rotate(${rig.yaw}rad)`;
  };
}
