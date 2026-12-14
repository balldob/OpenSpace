import { icons } from '../icons.js';

export default {
  id: 'editor',
  name: 'Text Editor',
  desc: 'Edit text files',
  icon: icons.editor,
  width: 760, height: 540,

  mount(win, ctx, state) {
    const { api } = ctx;
    let path = state.path || '';
    let dirty = false;
    win.body.innerHTML = `<div class="editor"><textarea spellcheck="false"></textarea>
      <div class="bar"><span class="path"></span><span class="st muted"></span><button class="btn save">Save</button></div></div>`;
    const ta = win.body.querySelector('textarea');
    const st = win.body.querySelector('.st');
    const pathEl = win.body.querySelector('.path');
    const name = () => (path ? path.split('/').pop() : 'untitled');
    const upd = () => { win.setTitle(`${dirty ? '● ' : ''}${name()}`); pathEl.textContent = path || '(not saved)'; };

    async function load() {
      if (!path) { ta.value = state.text || ''; upd(); return; }
      try {
        const r = await api.read(path);
        if (r.binary) { ta.value = ''; ta.placeholder = 'Binary file — cannot edit.'; ta.disabled = true; }
        else ta.value = r.content;
        st.textContent = r.truncated ? 'truncated (large file)' : '';
      } catch (e) { ctx.toast(e.message); }
      dirty = false; upd();
    }
    async function save() {
      if (!path) {
        const p = prompt('Save as', api.home + '/untitled.txt');
        if (!p) return;
        path = p;
      }
      try { await api.write(path, ta.value); dirty = false; st.textContent = 'saved ' + new Date().toLocaleTimeString(); upd(); ctx.wm.save(); }
      catch (e) { ctx.toast('Save failed: ' + e.message); }
    }
    ta.addEventListener('input', () => { if (!dirty) { dirty = true; upd(); } });
    ta.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); }
      if (e.key === 'Tab') { e.preventDefault(); document.execCommand('insertText', false, '    '); }
    });
    win.body.querySelector('.save').onclick = save;
    load();
    return {
      serialize: () => ({ path }),
      open(p) { path = p; load(); },
    };
  },
};
