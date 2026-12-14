import { icons } from '../icons.js';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const bars = (sig) => { const n = sig > 75 ? 4 : sig > 50 ? 3 : sig > 25 ? 2 : 1; return '▮'.repeat(n) + '<span class="off">' + '▮'.repeat(4 - n) + '</span>'; };

export default {
  id: 'wifi',
  name: 'Wi-Fi',
  desc: 'Connect to a wireless network',
  icon: icons.wifi,
  width: 520, height: 560,
  single: true,

  mount(win, ctx) {
    win.body.innerHTML = `<div class="wifi">
      <div class="wifi-head"><span class="st muted">scanning…</span><button class="btn ghost rescan">Rescan</button></div>
      <div class="wifi-list"></div></div>`;
    const list = win.body.querySelector('.wifi-list');
    const st = win.body.querySelector('.st');
    let open = null, busy = false;

    async function load() {
      if (busy) return;
      let r;
      try { r = await ctx.api.wifi(); } catch (e) { st.textContent = e.message; list.innerHTML = ''; return; }
      if (!r.radio) {
        st.textContent = 'Wi-Fi is off';
        list.innerHTML = '<button class="btn on">Turn Wi-Fi on</button>';
        list.querySelector('.on').onclick = async () => { await ctx.api.wifiRadio(true); setTimeout(load, 2500); };
        return;
      }
      const cur = r.networks.find((n) => n.active);
      st.innerHTML = cur ? `Connected to <b>${esc(cur.ssid)}</b>` : r.networks.length ? 'Not connected' : 'No networks found (is there a Wi-Fi adapter?)';
      list.innerHTML = r.networks.map((n, i) => `
        <div class="net ${n.active ? 'active' : ''}" data-i="${i}">
          <div class="row"><span class="sig">${bars(n.signal)}</span><span class="nm">${esc(n.ssid)}</span>
          <span class="muted">${n.active ? 'connected' : n.secure ? '🔒' : 'open'}</span></div>
          ${open === n.ssid && !n.active ? `<div class="pw">${n.secure ? '<input type="password" placeholder="Password" autocomplete="off">' : ''}<button class="btn go">Connect</button></div>` : ''}
        </div>`).join('');
      list.querySelectorAll('.net').forEach((el) => {
        const n = r.networks[+el.dataset.i];
        el.querySelector('.row').onclick = () => { open = open === n.ssid ? null : n.ssid; load(); };
        const go = el.querySelector('.go');
        if (!go) return;
        const pw = el.querySelector('input');
        pw?.focus();
        const connect = async () => {
          busy = true; go.disabled = true; go.textContent = 'Connecting…';
          try { await ctx.api.wifiConnect(n.ssid, pw ? pw.value : ''); ctx.toast(`Connected to ${n.ssid}`); open = null; }
          catch (e) { ctx.toast('Wi-Fi: ' + e.message, 5000); }
          busy = false; load();
        };
        go.onclick = connect;
        pw?.addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); });
      });
    }
    win.body.querySelector('.rescan').onclick = () => { st.textContent = 'scanning…'; load(); };
    load();
    const iv = setInterval(() => { if (!open) load(); }, 10000);
    return { destroy: () => clearInterval(iv) };
  },
};
