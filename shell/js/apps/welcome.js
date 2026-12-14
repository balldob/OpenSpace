import { icons } from '../icons.js';

export default {
  id: 'welcome',
  name: 'Welcome',
  desc: 'Start here',
  icon: icons.welcome,
  width: 760, height: 600,
  single: true,

  mount(win, ctx) {
    win.body.innerHTML = `<div class="welcome">
      <div class="tag muted">OPENSPACE 1.0 "HORIZON"</div>
      <h1>WELCOME TO <b>OPEN SPACE</b></h1>
      <p>No desktop, no walls. Your windows are panels floating over an endless neon grid. Fly around and put things wherever you like.</p>
      <div class="keys">
        <kbd>drag empty space</kbd><span>look around</span>
        <kbd>W A S D</kbd><span>fly · <kbd>Q</kbd>/<kbd>E</kbd> down/up · <kbd>Shift</kbd> boost</span>
        <kbd>scroll</kbd><span>glide forward / back</span>
        <kbd>double-click title</kbd><span>fly to a window</span>
        <kbd>drag title</kbd><span>slide a window · <kbd>Shift</kbd>+drag to push/pull &amp; swivel</span>
        <kbd>Esc</kbd><span>back to sector overview</span>
        <kbd>1 – 4</kbd><span>jump between sectors</span>
        <kbd>Ctrl Space</kbd><span>launch anything</span>
        <kbd>Ctrl [ / ]</kbd><span>cycle windows</span>
      </div>
      <div class="actions">
        <button class="btn" data-o="terminal">Open terminal</button>
        <button class="btn ghost tour">Take the tour</button>
        <button class="btn ghost" data-o="settings">Pick a theme</button>
      </div></div>`;
    win.body.querySelectorAll('[data-o]').forEach((b) => (b.onclick = () => ctx.wm.open(b.dataset.o)));
    win.body.querySelector('.tour').onclick = () => {
      const seq = [1, 2, 3, 0];
      seq.forEach((ws, i) => setTimeout(() => ctx.wm.setCurrent(ws), i * 3200));
    };
  },
};
