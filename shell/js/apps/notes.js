import { icons } from '../icons.js';

export default {
  id: 'notes',
  name: 'Notes',
  desc: 'A sticky note in orbit',
  icon: icons.notes,
  width: 460, height: 460,

  mount(win, ctx, state) {
    const key = 'openspace.note.' + (state.key || (state.key = Date.now().toString(36)));
    win.body.innerHTML = `<div class="notes" style="height:100%"><textarea placeholder="Write something, astronaut…"></textarea></div>`;
    const ta = win.body.querySelector('textarea');
    ta.value = localStorage.getItem(key) || '';
    const title = () => win.setTitle((ta.value.split('\n')[0] || 'Notes').slice(0, 40));
    title();
    ta.addEventListener('input', () => { localStorage.setItem(key, ta.value); title(); });
    return { serialize: () => ({ key: state.key }), destroy: () => localStorage.removeItem(key) };
  },
};
