// First-run onboarding: three short steps, each pointing at a part of the screen.
// Esc or "Skip" ends it; "Take the tour" in the help dialog starts it again.
const STEPS = [
  {
    target: '#canvas-wrap',
    title: '1 of 3 · The crowd',
    body: '87,423 lightsticks in an approximate, original model of Bukit Jalil National Stadium. Each of the 60 sections is driven by its own <strong>gateway</strong> with one TCP socket and one UDP socket. Hover or click a section to see how its cues arrive.',
  },
  {
    target: '#console',
    title: '2 of 3 · The show',
    body: 'Pick a song in the setlist and press <strong>Play</strong> (Space) or <strong>GO</strong> (G). The song\'s colours sit on the timeline: click the lane to add a cue, drag to move it. The live pads (keys 1–9) override the colours; <strong>R</strong> goes back.',
  },
  {
    target: '#demo-btn',
    title: '3 of 3 · The network',
    body: 'Press <strong>L</strong> for the Network Lab: switch the cues between UDP and TCP and add simulated packet loss. Or press <strong>Run demo</strong> for the 90-second UDP vs TCP comparison with captions.',
  },
];

export function initTour({ $, store }) {
  const dlg = $('#tour');
  const ring = $('#tour-ring');
  let i = 0;

  function place() {
    const step = STEPS[i];
    const el = $(step.target);
    if (!el) return;
    const r = el.getBoundingClientRect();
    ring.hidden = false;
    Object.assign(ring.style, { left: `${r.left - 4}px`, top: `${r.top - 4}px`, width: `${r.width + 8}px`, height: `${r.height + 8}px` });
    const w = Math.min(360, window.innerWidth - 24);
    const h = dlg.offsetHeight || 180;
    let top = r.bottom + 12;
    if (top + h > window.innerHeight - 12) top = Math.max(12, r.top - h - 12);
    if (top < 12 || r.height > window.innerHeight * 0.6) top = Math.max(12, r.top + 24); // big targets: sit inside them
    const left = Math.min(window.innerWidth - w - 12, Math.max(12, r.left + (r.width - w) / 2));
    Object.assign(dlg.style, { left: `${left}px`, top: `${top}px`, width: `${w}px` });
  }

  function render() {
    const step = STEPS[i];
    $('#tour-title').textContent = step.title;
    $('#tour-body').innerHTML = step.body;
    $('#tour-back').disabled = i === 0;
    $('#tour-next').textContent = i === STEPS.length - 1 ? 'Done' : 'Next';
    place();
    requestAnimationFrame(place); // once more after the dialog has its real height
    $('#tour-next').focus();
  }

  function end() {
    dlg.close();
    ring.hidden = true;
    store.set('ls.toured', '1');
    window.removeEventListener('resize', place);
  }

  $('#tour-next').onclick = () => { if (i < STEPS.length - 1) { i++; render(); } else end(); };
  $('#tour-back').onclick = () => { if (i > 0) { i--; render(); } };
  $('#tour-skip').onclick = end;
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); end(); });
  dlg.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); end(); } });

  return {
    start() {
      i = 0;
      dlg.show(); // non-modal: the page stays visible around it
      window.addEventListener('resize', place);
      render();
    },
    get seen() { return !!store.get('ls.toured'); },
  };
}
