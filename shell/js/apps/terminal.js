import { icons } from '../icons.js';

const LOGO = String.raw`
        *     .   ______   .     *
   .        _.-'------'-._        .
       *  .'   .-''''-.   '.    *
         /    /  ___   \    \
  ======|====|==(___)===|====|======
         \    \        /    /
       .  '.   '-....-'   .'  .
   *        '-.________.-'        *
`;

const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const fmtB = (b) => (b / 2 ** 30).toFixed(1) + ' GiB';

export default {
  id: 'terminal',
  name: 'Terminal',
  desc: 'A shell floating in space',
  icon: icons.terminal,
  width: 820, height: 520,

  mount(win, ctx, state) {
    const { api } = ctx;
    let cwd = state.cwd || api.home;
    const hist = state.hist || [];
    let hi = hist.length;

    win.body.innerHTML = `<div class="term"><div class="term-out"></div><div class="term-line"><span class="term-prompt"></span><input spellcheck="false" autocomplete="off"></div></div>`;
    const out = win.body.querySelector('.term-out');
    const input = win.body.querySelector('input');
    const prompt = win.body.querySelector('.term-prompt');
    const short = () => (cwd.startsWith(api.home) ? '~' + cwd.slice(api.home.length) : cwd);
    const setPrompt = () => { prompt.innerHTML = `<b>space@openspace</b>:${esc(short())}$`; win.setTitle(`Terminal — ${short()}`); };
    const print = (html) => { out.insertAdjacentHTML('beforeend', html); out.scrollTop = out.scrollHeight; };
    win.body.querySelector('.term').addEventListener('click', () => { if (!getSelection().toString()) input.focus(); });

    async function neofetch() {
      const s = await api.sys();
      const up = Math.floor(s.uptime / 3600) + 'h ' + Math.floor((s.uptime % 3600) / 60) + 'm';
      const info = [
        `<span class="acc2">${s.user}</span>@<span class="acc2">${s.hostname}</span>`,
        '-----------------',
        `<span class="acc">OS</span>: ${esc(s.os)}`,
        `<span class="acc">Kernel</span>: ${esc(s.kernel)}`,
        `<span class="acc">Uptime</span>: ${up}`,
        `<span class="acc">Shell</span>: openspace-term`,
        `<span class="acc">DE</span>: OpenSpace 3D (retro)`,
        `<span class="acc">CPU</span>: ${s.cpus} cores @ ${s.cpu}%`,
        `<span class="acc">Memory</span>: ${fmtB(s.mem.used)} / ${fmtB(s.mem.total)}`,
        '',
        '<span style="background:#ff2a6d">   </span><span style="background:#ff3ec8">   </span><span style="background:#b967ff">   </span><span style="background:#00f0ff">   </span><span style="background:#33ff66">   </span><span style="background:#ffb000">   </span>',
      ];
      const logo = LOGO.split('\n').slice(1);
      const rows = Math.max(logo.length, info.length);
      let txt = '';
      for (let i = 0; i < rows; i++) txt += `<span class="acc">${esc((logo[i] || '').padEnd(36))}</span>  ${info[i] || ''}\n`;
      print(`<div class="ascii">${txt}</div>`);
    }

    const builtins = {
      help: () => print(`<span class="dim">OpenSpace terminal. Runs real commands on your system (demo mode: simulated).
built-ins: help, clear, neofetch, open &lt;app&gt;, fly &lt;1-4&gt;, theme &lt;name&gt;, exit</span>\n`),
      clear: () => { out.innerHTML = ''; },
      neofetch, fastfetch: neofetch,
      exit: () => win.close(),
      open: (a) => {
        const id = (a[0] || '').toLowerCase();
        if (ctx.wm.apps[id]) ctx.wm.open(id); else print(`<span class="err">open: no app '${esc(id)}'. apps: ${Object.keys(ctx.wm.apps).join(', ')}</span>\n`);
      },
      fly: (a) => { const n = parseInt(a[0], 10) - 1; if (n >= 0 && n < 4) ctx.wm.setCurrent(n); },
      theme: (a) => {
        const t = a[0];
        if (t && ctx.themes[t]) ctx.settings.set('theme', t);
        else print(`<span class="dim">themes: ${Object.keys(ctx.themes).join(', ')}</span>\n`);
      },
    };

    async function run(line) {
      print(`<span class="term-prompt"><b>space@openspace</b>:${esc(short())}$</span> ${esc(line)}\n`);
      if (!line.trim()) return;
      hist.push(line); hi = hist.length;
      const [cmd, ...args] = line.trim().split(/\s+/);
      if (builtins[cmd]) return builtins[cmd](args);
      input.disabled = true;
      try {
        const r = await api.exec(line, cwd);
        if (r.stdout) print(esc(r.stdout));
        if (r.stderr) print(`<span class="err">${esc(r.stderr)}</span>`);
        cwd = r.cwd || cwd;
        setPrompt();
      } catch (e) {
        print(`<span class="err">${esc(e.message)}</span>\n`);
      }
      input.disabled = false;
      input.focus();
    }

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { const v = input.value; input.value = ''; run(v); }
      else if (e.key === 'ArrowUp') { if (hi > 0) input.value = hist[--hi]; e.preventDefault(); }
      else if (e.key === 'ArrowDown') { hi = Math.min(hist.length, hi + 1); input.value = hist[hi] || ''; e.preventDefault(); }
      else if (e.key === 'l' && e.ctrlKey) { out.innerHTML = ''; e.preventDefault(); }
    });

    setPrompt();
    if (state.fresh !== false) {
      print(`<span class="acc">OPENSPACE</span> <span class="dim">terminal · ${api.demo ? 'DEMO MODE (simulated system)' : 'connected to local system'}</span>\n<span class="dim">type 'help' for built-ins</span>\n\n`);
    }
    return { serialize: () => ({ cwd, hist: hist.slice(-50), fresh: true }) };
  },
};
