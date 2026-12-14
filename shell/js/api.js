// Talks to the local openspace-shell server. If it isn't there (e.g. the
// shell is opened as a static page), everything falls back to a simulated
// "demo" system so the desktop is still fully explorable.

const H = { 'X-OpenSpace': '1', 'Content-Type': 'application/json' };

export const api = {
  demo: true,
  home: '/home/space',

  async init() {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 1200);
      const r = await fetch('/api/ping', { headers: H, signal: ctl.signal });
      clearTimeout(t);
      if (r.ok) {
        const j = await r.json();
        this.demo = false;
        this.home = j.home;
      }
    } catch { /* demo mode */ }
    return this;
  },

  async get(path, params = {}) {
    if (this.demo) return demo.get(path, params);
    const q = new URLSearchParams(params).toString();
    const r = await fetch(`/api/${path}${q ? '?' + q : ''}`, { headers: H });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  },

  async post(path, body = {}) {
    if (this.demo) return demo.post(path, body);
    const r = await fetch(`/api/${path}`, { method: 'POST', headers: H, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  },

  sys() { return this.get('sys'); },
  ls(path) { return this.get('fs', { path }); },
  read(path) { return this.get('read', { path }); },
  write(path, content) { return this.post('write', { path, content }); },
  exec(cmd, cwd) { return this.post('exec', { cmd, cwd }); },
  apps() { return this.get('apps'); },
  launch(id) { return this.post('launch', { id }); },
  power(action) { return this.post('power', { action }); },
  wifi() { return this.get('wifi'); },
  wifiConnect(ssid, password) { return this.post('wifi/connect', { ssid, password }); },
  wifiRadio(on) { return this.post('wifi/radio', { on }); },
};

// --------------------------------------------------------------------------
// demo system
// --------------------------------------------------------------------------
const boot = Date.now() / 1000 - 1337;
let cpu = 12;
const files = {
  '/': ['home/', 'etc/', 'usr/', 'var/', 'tmp/'],
  '/home': ['space/'],
  '/home/space': ['Documents/', 'Pictures/', 'Music/', 'Projects/', '.config/', 'welcome.txt', 'mission-log.md'],
  '/home/space/Documents': ['flight-plan.txt', 'notes.md'],
  '/home/space/Pictures': ['nebula.png', 'earthrise.jpg'],
  '/home/space/Music': ['ambient-orbit.ogg'],
  '/home/space/Projects': ['openspace/', 'hello.py'],
  '/home/space/Projects/openspace': ['README.md', 'shell/', 'build/'],
  '/home/space/.config': ['openspace/'],
  '/etc': ['os-release', 'hostname'],
};
const contents = {
  '/home/space/welcome.txt': 'Welcome aboard OpenSpace.\n\nEverything here floats. Drag the empty space to look around,\nWASD to fly, double-click a title bar to zoom to a window.\n',
  '/home/space/mission-log.md': '# Mission log\n\n- Day 1: booted into open space. No walls. Excellent.\n- Day 2: put the terminal next to the planet. Vibes.\n',
  '/home/space/Documents/flight-plan.txt': '1. Boot\n2. Float\n3. Profit\n',
  '/home/space/Documents/notes.md': '## Notes\nWindows are planes. Planes are windows.\n',
  '/home/space/Projects/hello.py': 'print("hello from open space")\n',
  '/etc/os-release': 'PRETTY_NAME="OpenSpace 1.0 (Horizon)"\nNAME="OpenSpace"\nVERSION_ID="1.0"\nID=openspace\nID_LIKE=debian\n',
  '/etc/hostname': 'openspace\n',
};
const demoWifi = [
  { ssid: 'Mothership', signal: 86, secure: true, active: false },
  { ssid: 'Orbital Cafe', signal: 64, secure: false, active: false },
  { ssid: 'NEBULA-5G', signal: 51, secure: true, active: false },
  { ssid: 'Definitely Not A Satellite', signal: 22, secure: true, active: false },
];
const norm = (p) => {
  const out = [];
  for (const s of p.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') out.pop(); else out.push(s);
  }
  return '/' + out.join('/');
};
const resolve = (p, cwd) => norm(p.startsWith('/') ? p : p.startsWith('~') ? '/home/space' + p.slice(1) : cwd + '/' + p);

const demo = {
  async get(path, q) {
    await new Promise((r) => setTimeout(r, 40));
    if (path === 'sys') {
      cpu = Math.max(2, Math.min(96, cpu + (Math.random() - 0.5) * 14));
      return {
        hostname: 'openspace', user: 'space', os: 'OpenSpace 1.0 (Horizon) — demo', kernel: '6.12.0-openspace',
        arch: 'x86_64', cpu: Math.round(cpu * 10) / 10, cpus: 8, load: [cpu / 40, cpu / 45, cpu / 50],
        mem: { total: 16e9, used: 4.2e9 + cpu * 2e7 }, disk: { total: 256e9, used: 61e9 },
        uptime: Date.now() / 1000 - boot, time: Date.now() / 1000,
      };
    }
    if (path === 'fs') {
      const p = norm(q.path || '/home/space');
      const list = files[p];
      if (!list) throw new Error(`No such directory: ${p}`);
      return {
        path: p, parent: p === '/' ? null : norm(p + '/..'),
        entries: list.map((n) => ({ name: n.replace(/\/$/, ''), dir: n.endsWith('/'), size: (contents[p + '/' + n] || 'x'.repeat(2048)).length, hidden: n.startsWith('.') }))
          .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name)),
      };
    }
    if (path === 'read') {
      const p = norm(q.path);
      if (/\.(png|jpg|ogg)$/.test(p)) return { path: p, binary: true, content: '' };
      return { path: p, binary: false, content: contents[p] ?? '' };
    }
    if (path === 'wifi') {
      return { radio: true, networks: demoWifi.map((n) => ({ ...n, signal: Math.max(5, Math.min(99, n.signal + Math.round((Math.random() - 0.5) * 8))) })) };
    }
    if (path === 'apps') {
      return [
        { id: 'firefox-esr.desktop', name: 'Firefox', comment: 'Browse the World Wide Web' },
        { id: 'foot.desktop', name: 'Foot', comment: 'Native Wayland terminal' },
        { id: 'org.gnome.Calculator.desktop', name: 'Calculator', comment: 'Perform arithmetic' },
        { id: 'htop.desktop', name: 'Htop', comment: 'Interactive process viewer' },
        { id: 'mpv.desktop', name: 'mpv', comment: 'Media player' },
      ];
    }
    throw new Error('not available in demo');
  },
  async post(path, b) {
    await new Promise((r) => setTimeout(r, 60));
    if (path === 'write') { contents[norm(b.path)] = b.content; return { path: b.path, size: b.content.length }; }
    if (path === 'exec') return demoExec(b.cmd, b.cwd || '/home/space');
    if (path === 'wifi/connect') {
      await new Promise((r) => setTimeout(r, 900));
      const n = demoWifi.find((x) => x.ssid === b.ssid);
      if (n && n.secure && (b.password || '').length < 8) throw new Error('Secrets were required, but not provided (password too short)');
      demoWifi.forEach((x) => (x.active = x.ssid === b.ssid));
      return { ok: true };
    }
    if (path === 'wifi/radio') return { ok: true };
    if (path === 'launch' || path === 'power') throw new Error('Not available in demo mode — boot the OpenSpace ISO for the real thing');
    throw new Error('not available in demo');
  },
};

function demoExec(cmd, cwd) {
  const [c, ...args] = cmd.trim().split(/\s+/);
  const out = (stdout, code = 0, ncwd = cwd) => ({ stdout, stderr: '', code, cwd: ncwd });
  const err = (stderr, code = 1) => ({ stdout: '', stderr, code, cwd });
  switch (c) {
    case 'pwd': return out(cwd + '\n');
    case 'cd': {
      const t = resolve(args[0] || '~', cwd);
      return files[t] ? out('', 0, t) : err(`cd: ${args[0]}: No such file or directory\n`);
    }
    case 'ls': {
      const t = resolve(args.find((a) => !a.startsWith('-')) || '.', cwd);
      const l = files[t];
      if (!l) return err(`ls: cannot access '${args[0]}': No such file or directory\n`);
      const all = args.some((a) => a.includes('a'));
      return out(l.filter((n) => all || !n.startsWith('.')).join('  ') + '\n');
    }
    case 'cat': {
      const t = resolve(args[0] || '', cwd);
      return t in contents ? out(contents[t]) : err(`cat: ${args[0]}: No such file or directory\n`);
    }
    case 'echo': return out(args.join(' ') + '\n');
    case 'whoami': return out('space\n');
    case 'hostname': return out('openspace\n');
    case 'uname': return out(args.includes('-a') ? 'Linux openspace 6.12.0-openspace #1 SMP PREEMPT_DYNAMIC x86_64 GNU/Linux\n' : 'Linux\n');
    case 'date': return out(new Date().toString() + '\n');
    case 'uptime': return out(` ${new Date().toLocaleTimeString()} up ${Math.round((Date.now() / 1000 - boot) / 60)} min,  1 user,  load average: 0.42, 0.38, 0.30\n`);
    case 'sudo': return err('space is not in the sudoers file. This incident will be reported to mission control.\n');
    case 'python3': case 'python': return out('hello from open space\n');
    case 'touch': case 'mkdir': return out('');
    case '': return out('');
    default: return err(`${c}: command not found (demo mode — try: ls, cd, cat, neofetch, open monitor)\n`, 127);
  }
}
