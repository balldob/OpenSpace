import { icons } from '../icons.js';

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export default {
  id: 'files',
  name: 'Files',
  desc: 'Browse the file system',
  icon: icons.files,
  width: 780, height: 500,

  mount(win, ctx, state) {
    const { api } = ctx;
    let path = state.path || api.home;
    let showHidden = !!state.hidden;
    win.body.innerHTML = `<div class="files">
      <div class="files-bar"><button class="btn ghost up">↑</button><div class="crumbs"></div>
      <label class="muted"><input type="checkbox" class="hid"> hidden</label></div>
      <div class="files-grid"></div></div>`;
    const grid = win.body.querySelector('.files-grid');
    const crumbs = win.body.querySelector('.crumbs');
    const hid = win.body.querySelector('.hid');
    hid.checked = showHidden;
    hid.onchange = () => { showHidden = hid.checked; load(path); };

    async function load(p) {
      let r;
      try { r = await api.ls(p); } catch (e) { ctx.toast(e.message); return; }
      path = r.path;
      win.setTitle(`Files — ${path}`);
      const parts = path.split('/').filter(Boolean);
      crumbs.innerHTML = `<span data-p="/">/</span>` + parts.map((n, i) => `<span data-p="/${parts.slice(0, i + 1).join('/')}">${esc(n)}</span>`).join('');
      crumbs.querySelectorAll('span').forEach((s) => (s.onclick = () => load(s.dataset.p)));
      win.body.querySelector('.up').onclick = () => r.parent && load(r.parent);
      grid.innerHTML = r.entries.filter((e) => showHidden || !e.hidden).map((e) =>
        `<div class="file ${e.hidden ? 'hidden-file' : ''}" data-n="${esc(e.name)}" data-d="${e.dir ? 1 : 0}">${e.dir ? icons.folder : icons.file}<div class="fn">${esc(e.name)}</div></div>`).join('')
        || '<div class="muted">(empty)</div>';
      grid.querySelectorAll('.file').forEach((el) => {
        el.onclick = () => { grid.querySelector('.sel')?.classList.remove('sel'); el.classList.add('sel'); };
        el.ondblclick = () => {
          const full = (path === '/' ? '' : path) + '/' + el.dataset.n;
          if (el.dataset.d === '1') load(full); else ctx.openFile(full);
        };
      });
      ctx.wm.save();
    }
    load(path);
    return { serialize: () => ({ path, hidden: showHidden }) };
  },
};
