// Browser side of the controller. Talks to the conductor over HTTP:
//   EventSource('/events')  live updates pushed by the server (Server-Sent Events)
//   fetch POST /api/...     operator commands
// Browsers cannot open raw TCP/UDP sockets, which is why this bridge exists.
import { StadiumView } from './stadium-view.js';
import { initConsole } from './console.js';
import { initLab } from './lab.js';
import { initDemo } from './demo-ui.js';
import { initTour } from './tour.js';
import { initDirector } from './director-ui.js';
import { initAudio } from './audio-ui.js';
import { nowMs } from '/src/protocol.js';
import { PATTERNS, PATTERN_INFO } from '/src/patterns.js';
import { TIER_NAMES } from '/src/stadium.js';
import { resolveColor } from '/src/setlist.js';

const $ = (sel) => document.querySelector(sel);
const fmtPct = (v) => (v == null ? '–' : `${v.toFixed(1)}%`);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode etc. */ } },
};

const CAUSES = {
  'udp-drop': 'Last problem: a UDP cue was lost (simulated). This section skipped that beat; nothing is resent.',
  'tcp-retransmit': 'Last problem: a TCP segment was lost and retransmitted after a timeout (simulated), so the cue came late.',
  'tcp-hol': 'Last problem: head-of-line blocking. This cue arrived fine but had to wait behind a retransmitted one.',
  latency: 'Last problem: simulated latency or jitter made the cue late.',
  offline: 'Gateway not connected (no TCP control connection).',
  reorder: 'Last problem: a UDP datagram arrived after a newer one and was dropped as stale.',
  unexplained: 'Last problem: sent but never arrived. That would be a real loss on this machine.',
};

const state = {
  everConnected: false,
  connected: false,
  srv: null,          // conductor state: transport, loss, config ...
  metrics: null,
  show: null,         // the setlist (owned by the conductor)
  library: null,
  player: null,       // show player state: status, song, position, look ...
  cues: new Map(),    // seq -> cue, to match the gateways' reports
  skew: Infinity,     // browser clock minus conductor clock (+ SSE delay), smallest seen
  selected: -1,
  hover: -1,
  hoverPos: null,
  lastCue: null,
};

// ------------------------------------------------------------------ server commands
/** POST a command. Never throws: returns { ok, result, error, errors }. */
async function call(cmd, body = {}) {
  try {
    const r = await fetch(`/api/${cmd}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) return { ok: false, error: j.error || r.statusText, errors: j.errors };
    if (j.result && j.result.transport) applyServerState(j.result);
    return { ok: true, result: j.result };
  } catch (e) {
    return { ok: false, error: state.connected ? e.message : 'the conductor is offline' };
  }
}
function showError(r) { showBanner(`Command failed: ${esc((r.errors || [r.error]).slice(0, 3).join(' · '))}`, 'warn', 6000); }
async function post(cmd, body = {}) {
  const r = await call(cmd, body);
  if (!r.ok) showError(r);
  return r.ok ? r.result : null;
}
const showCmd = (action, args = {}) => post('show', { action, ...args });

// ------------------------------------------------------------------ banner
let bannerTimer = null;
function showBanner(html, level = 'bad', ms = 0) {
  const b = $('#banner');
  b.innerHTML = html;
  b.dataset.level = level;
  b.hidden = false;
  clearTimeout(bannerTimer);
  bannerTimer = ms ? setTimeout(() => { b.hidden = true; bannerTimer = null; }, ms) : null;
}
function hideBanner() { $('#banner').hidden = true; }

// ------------------------------------------------------------------ stadium view
const view = new StadiumView($('#stadium'), {
  onHover(id, x, y) {
    state.hover = id;
    state.hoverPos = id >= 0 ? { x, y } : null;
    renderTooltip();
  },
  onSelect(id) {
    state.selected = id;
    $('#sec-select').value = String(id);
    renderInspector();
    if (id >= 0 && document.body.dataset.mode === 'lab') {
      $('#watch').value = String(id); // the packet log follows the section you pick
      post('watch', { sectionId: id });
    }
  },
  onStats(s) {
    $('#perf').textContent = `${s.fps.toFixed(0)} fps · ${s.ms.toFixed(1)} ms/frame · ${s.seats.toLocaleString('en')} lightsticks`;
  },
});
$('#zoom-in').onclick = () => view.zoomBy(1.4);
$('#zoom-out').onclick = () => view.zoomBy(1 / 1.4);
$('#zoom-reset').onclick = () => view.resetView();

function updateReduce() {
  const on = !!state.srv?.config?.reduceFlashing;
  $('#reduce').checked = on;
  view.setReduceFlashing(on || prefersReducedMotion.matches);
  $('#flash-hint').textContent = on ? 'Reduce flashing is on: flash pulses once per second, as a gentle dip.' : 'Flash pulses at most 2.5 times per second while held (key F).';
}
prefersReducedMotion.addEventListener?.('change', updateReduce);

// ------------------------------------------------------------------ palette and live pads
let palette = {};
try {
  palette = (await (await fetch('/data/setlist.json')).json()).palette || {};
} catch {
  showBanner('Could not load <code>data/setlist.json</code>, using a basic palette.', 'warn', 5000);
  palette = { red: { name: 'Red', hex: '#e53935' }, white: { name: 'White', hex: '#ffffff' }, blue: { name: 'Blue', hex: '#1e66ff' } };
}
const colorName = (hex) => resolveColor(state.show?.palette || palette, hex)?.name ?? hex;

const swatchBox = $('#swatches');
Object.entries(palette).forEach(([key, p], k) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'swatch-btn';
  b.dataset.hex = p.hex.toLowerCase();
  b.setAttribute('aria-pressed', 'false');
  b.setAttribute('aria-label', `${p.name}${k < 9 ? ` (key ${k + 1})` : ''}`); // the colour name, never colour alone
  b.innerHTML = `<span class="chip" style="background:${p.hex}"></span><span>${esc(p.name)}</span>${k < 9 ? `<span class="key" aria-hidden="true">${k + 1}</span>` : ''}`;
  b.onclick = () => showCmd('override', { patch: { color: key, blackout: false } });
  swatchBox.append(b);
});
const patternBox = $('#patterns');
for (const name of PATTERNS) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'pattern-btn';
  b.dataset.pattern = name;
  b.textContent = PATTERN_INFO[name].label;
  b.title = PATTERN_INFO[name].desc;
  b.setAttribute('aria-label', `${PATTERN_INFO[name].label} pattern`);
  b.setAttribute('aria-pressed', 'false');
  b.onclick = () => showCmd('override', { patch: { pattern: name, blackout: false } });
  patternBox.append(b);
}
$('#blackout-btn').onclick = () => showCmd('blackout');
$('#release-btn').onclick = () => showCmd('release');
$('#reduce').onchange = (e) => post('config', { reduceFlashing: e.target.checked });

// Hold to flash: pointer, or Space/Enter on the button, or the F key.
let flashing = false;
function setFlash(on) {
  if (on === flashing) return;
  flashing = on;
  showCmd('flash', { on });
}
const fb = $('#flash-btn');
fb.addEventListener('pointerdown', (e) => { fb.setPointerCapture(e.pointerId); setFlash(true); });
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) fb.addEventListener(ev, () => setFlash(false));
fb.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); setFlash(true); } });
fb.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') setFlash(false); });
window.addEventListener('blur', () => setFlash(false)); // never leave a flash running

function renderPads() {
  const o = state.player?.override || {};
  for (const b of swatchBox.children) b.setAttribute('aria-pressed', String(!!o.color && b.dataset.hex === o.color.toLowerCase() && !o.blackout));
  for (const b of patternBox.children) b.setAttribute('aria-pressed', String(b.dataset.pattern === o.pattern));
  $('#blackout-btn').setAttribute('aria-pressed', String(!!o.blackout));
  $('#release-btn').disabled = !state.player?.override;
}

// ------------------------------------------------------------------ network controls
for (const r of document.querySelectorAll('input[name="transport"]')) r.onchange = () => post('net', { transport: r.value });
function bindSlider(id, unit, key) {
  const input = $(`#${id}`);
  const out = $(`#${id}-out`);
  let t = null;
  input.oninput = () => {
    out.textContent = `${input.value}${unit}`;
    input.setAttribute('aria-valuetext', `${input.value}${unit}`);
    clearTimeout(t);
    t = setTimeout(() => post('net', { [key]: Number(input.value) }), 120); // debounce while dragging
  };
}
bindSlider('loss', '%', 'lossPct');
bindSlider('latency', ' ms', 'latencyMs');
bindSlider('jitter', ' ms', 'jitterMs');

function applyServerState(s) {
  state.srv = s;
  for (const r of document.querySelectorAll('input[name="transport"]')) r.checked = r.value === s.transport;
  for (const [id, unit, key] of [['loss', '%', 'lossPct'], ['latency', ' ms', 'latencyMs'], ['jitter', ' ms', 'jitterMs']]) {
    if (document.activeElement !== $(`#${id}`)) $(`#${id}`).value = s[key];
    $(`#${id}-out`).textContent = `${s[key]}${unit}`;
  }
  $('#net-text').textContent = `${s.transport.toUpperCase()} · ${s.lossPct}% loss (simulated)`;
  $('#net-pill').title = `Cue transport ${s.transport.toUpperCase()}, simulated packet loss ${s.lossPct}%`;
  updateReduce();
  lab?.onState(s);
}

// ------------------------------------------------------------------ show console
const consoleUi = initConsole({ $, esc, state, call, post, showBanner, showError, initialPalette: palette });
const lab = initLab({ $, esc, state, post, view });

// ------------------------------------------------------------------ Show mode / Network Lab mode
function setMode(mode) {
  if (mode !== 'show' && mode !== 'lab') mode = 'show';
  document.body.dataset.mode = mode;
  for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = r.value === mode;
  store.set('ls.mode', mode);
  lab.setVisible(mode === 'lab');
}
for (const r of document.querySelectorAll('input[name="mode"]')) r.onchange = () => setMode(r.value);
setMode(store.get('ls.mode') || 'show');
const demoUi = initDemo({ $, esc, post, setMode, showBanner });
const tour = initTour({ $, store });
initDirector({ $, esc, state, call });
const music = initAudio({ $, esc, state, call, post, showBanner });

// ------------------------------------------------------------------ section inspector + tooltip
function sectionDetails(id) {
  const m = state.metrics?.sections?.[id];
  const sec = view.st?.sections[id];
  if (!sec) return '';
  const look = view.sectionLook(id);
  const done = m ? m.onTime + m.late + m.missed : 0;
  const pct = (n) => (done ? `${((100 * n) / done).toFixed(0)}%` : '–');
  const lookText = look ? (look.blackout ? 'Blackout' : `${esc(colorName(look.color))} · ${esc(PATTERN_INFO[look.pattern]?.label ?? look.pattern)}`) : 'No cue yet';
  return `
    <dl class="kv">
      <dt>Tier</dt><dd>${esc(TIER_NAMES[sec.tier])}</dd>
      <dt>Places</dt><dd>${sec.seats.toLocaleString('en')}</dd>
      <dt>Gateway</dt><dd>${m ? esc(m.state) : '–'}${m?.rttMs != null ? ` · RTT ${m.rttMs} ms` : ''}</dd>
      <dt>Showing</dt><dd>${lookText}</dd>
      <dt>On time</dt><dd>${m ? `${m.onTime} (${pct(m.onTime)})` : '–'}</dd>
      <dt>Late</dt><dd>${m ? `${m.late} (${pct(m.late)})` : '–'}</dd>
      <dt>Missed</dt><dd>${m ? `${m.missed} (${pct(m.missed)})` : '–'}</dd>
      <dt>Gaps seen</dt><dd>${m ? m.gaps : '–'}</dd>
      <dt>Last lateness</dt><dd>${m?.lastLateMs != null ? `${m.lastLateMs} ms` : '–'}</dd>
    </dl>
    ${m ? `<div class="health" title="Recent health"><span style="width:${Math.round(m.health * 100)}%;background:${m.health > 0.9 ? 'var(--ok)' : m.health > 0.6 ? 'var(--warn)' : 'var(--bad)'}"></span></div>` : ''}
    ${m?.cause ? `<p class="cause">${esc(CAUSES[m.cause] || m.cause)}</p>` : ''}`;
}

function renderTooltip() {
  const tip = $('#tooltip');
  const id = state.hover;
  if (id < 0 || !state.hoverPos || !view.st) { tip.hidden = true; return; }
  const sec = view.st.sections[id];
  tip.innerHTML = `<h3>${esc(sec.code)} · ${esc(sec.name)}</h3>${sectionDetails(id)}`;
  tip.hidden = false;
  const wrap = $('#canvas-wrap').getBoundingClientRect();
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  let x = state.hoverPos.x + 16;
  let y = state.hoverPos.y + 16;
  if (x + w > wrap.width - 8) x = state.hoverPos.x - w - 16;
  if (y + h > wrap.height - 8) y = Math.max(8, wrap.height - h - 8);
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${y}px`;
}

function renderInspector() {
  const id = state.selected;
  $('#sec-info').innerHTML = id >= 0 && view.st
    ? `<h3>${esc(view.st.sections[id].code)} · ${esc(view.st.sections[id].name)}</h3>${sectionDetails(id)}`
    : '<p class="hint">Click a section on the map or choose one here.</p>';
}
$('#sec-select').onchange = (e) => view.select(Number(e.target.value));

function fillSectionSelect() {
  const sel = $('#sec-select');
  sel.innerHTML = '<option value="-1">Choose a section…</option>';
  for (let t = 0; t < TIER_NAMES.length; t++) {
    const secs = view.st.sections.filter((s) => s.tier === t);
    if (!secs.length) continue;
    const g = document.createElement('optgroup');
    g.label = TIER_NAMES[t][0].toUpperCase() + TIER_NAMES[t].slice(1);
    for (const s of secs) g.append(new Option(`${s.code} · ${s.name}`, String(s.id)));
    sel.append(g);
  }
}

// ------------------------------------------------------------------ header + delivery
function renderMetrics() {
  const m = state.metrics;
  if (!m) return;
  const g = m.gateways;
  $('#gw-pill').dataset.state = g.ready === g.total ? 'ok' : g.ready > 0 ? 'warn' : 'bad';
  $('#gw-text').textContent = `Gateways ${g.ready}/${g.total}`;
  const t = m.totals;
  $('#delivery-text').textContent = t.done
    ? `${fmtPct(t.onTimePct)} on time · ${fmtPct(t.latePct)} late · ${fmtPct(t.missedPct)} missed`
    : 'No cues delivered yet';
  if (state.connected) {
    if (g.ready === 0) showBanner('No section gateways are connected. Start them with <code>npm start</code> or <code>node src/gateway.js</code>.', 'warn');
    else if (g.ready < g.total) showBanner(`${g.total - g.ready} of ${g.total} sections are offline: their gateways have no TCP connection. They stay dark until they reconnect.`, 'warn');
    else if ($('#banner').dataset.level === 'warn' && !bannerTimer && !$('#banner').hidden) hideBanner();
  }
  renderInspector();
  if (state.hover >= 0) renderTooltip();
}

function setConn(kind) {
  $('#conn-pill').dataset.state = kind === 'ok' ? 'ok' : kind === 'connecting' ? 'warn' : 'bad';
  $('#conn-text').textContent = kind === 'ok' ? 'Conductor online' : kind === 'connecting' ? 'Connecting…' : 'Conductor offline';
}

// ------------------------------------------------------------------ live connection (SSE)
let retryMs = 1000;
function connect() {
  const es = new EventSource('/events');
  if (!state.everConnected) setConn('connecting');
  const failTimer = setTimeout(() => {
    if (!state.connected && !state.everConnected) {
      $('#empty-text').innerHTML = 'Cannot reach the conductor. Start everything with <code>npm start</code>.';
    }
  }, 3000);

  es.addEventListener('hello', (e) => {
    const h = JSON.parse(e.data);
    clearTimeout(failTimer);
    retryMs = 1000;
    state.connected = true;
    state.everConnected = true;
    setConn('ok');
    hideBanner();
    view.setStadium(h.stadium);
    if (h.stadium.layout === 'classic') {
      $('.sub').innerHTML = `<span class="tag">classic mode</span> ${view.st.sections.length} lightsticks, one gateway (1 TCP + 1 UDP socket) each`;
      $('.map-note').textContent = 'Classic mode: every lightstick has its own gateway';
    }
    if ($('#sec-select').options.length <= 1) fillSectionSelect();
    lab.setVisible(document.body.dataset.mode === 'lab');
    applyServerState(h.state);
    if (h.show) { state.show = h.show; state.library = h.library; }
    if (h.player) setPlayer(h.player);
    if (h.demo) demoUi.onDemo(h.demo);
    state.director = h.director; // which AI Show Director engine the conductor will use
    consoleUi.renderShow();
    $('#empty').hidden = true;
  });
  es.addEventListener('state', (e) => applyServerState(JSON.parse(e.data)));
  es.addEventListener('metrics', (e) => { state.metrics = JSON.parse(e.data); renderMetrics(); lab.onMetrics(state.metrics); });
  es.addEventListener('packets', (e) => lab.onPackets(JSON.parse(e.data)));
  es.addEventListener('demo', (e) => demoUi.onDemo(JSON.parse(e.data)));
  es.addEventListener('show', (e) => { state.show = JSON.parse(e.data); consoleUi.renderShow(); music.onShow(); });
  es.addEventListener('player', (e) => setPlayer(JSON.parse(e.data)));
  es.addEventListener('cue', (e) => {
    const c = JSON.parse(e.data);
    state.skew = Math.min(state.skew + 0.05, nowMs() - c.sentAt); // smallest delay seen, slowly forgiving
    state.cues.set(c.seq, c);
    if (state.cues.size > 800) state.cues.delete(state.cues.keys().next().value);
    state.lastCue = c;
  });
  es.addEventListener('flash', (e) => {
    // [sectionId, seq, lateMs, viaTcp, late, limited] reported by the gateways over TCP
    for (const [sid, seq, lateMs, , , limited] of JSON.parse(e.data)) {
      const c = state.cues.get(seq);
      if (!c) continue;
      view.applyCue(sid, c, c.sentAt + (Number.isFinite(state.skew) ? state.skew : 0) + lateMs, !!limited);
    }
  });
  es.onerror = () => {
    // EventSource would retry every 1.5 s forever (and the browser logs each failure).
    // Close it and retry ourselves with exponential backoff instead: 1 s, 2 s, 4 s ... 10 s.
    es.close();
    clearTimeout(failTimer);
    if (state.connected || !state.everConnected) setConn('bad');
    if (state.connected) {
      state.connected = false;
      showBanner('Conductor offline. Reconnecting automatically… If it does not come back, run <code>npm start</code>.', 'bad');
    }
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 10000);
  };
}

function setPlayer(p) {
  p.recvPerf = performance.now();
  state.player = p;
  consoleUi.renderPlayer();
  renderPads();
  music.onPlayer();
}

// ------------------------------------------------------------------ first-run safety warning + help
function safetyGate() {
  const dlg = $('#safety');
  const tourIfNew = () => { if (!tour.seen) setTimeout(() => tour.start(), 400); };
  if (store.get('ls.safetyAck') || typeof dlg.showModal !== 'function') { tourIfNew(); return; }
  const close = (reduced) => {
    store.set('ls.safetyAck', reduced ? 'reduced' : 'ok');
    dlg.close();
    if (reduced) post('config', { reduceFlashing: true });
    tourIfNew(); // first run: safety warning first, then the 3-step tour
  };
  $('#safety-ok').onclick = () => close(false);
  $('#safety-reduced').onclick = () => close(true);
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(true); }); // Esc = the safer choice
  dlg.showModal();
  (prefersReducedMotion.matches ? $('#safety-reduced') : $('#safety-ok')).focus();
}
const help = $('#help');
$('#help-btn').onclick = () => help.showModal();
$('#help-close').onclick = () => help.close();
$('#help-tour').onclick = () => { help.close(); tour.start(); };
$('#help-demo').onclick = () => { help.close(); post('demo', { action: 'start' }); };

// ------------------------------------------------------------------ keyboard shortcuts
const anyDialogOpen = () => [...document.querySelectorAll('dialog')].some((d) => d.open);
// Only fields you type into turn the shortcuts off. After dragging a slider, Space still plays/pauses.
const TEXT_INPUTS = new Set(['text', 'number', 'search', 'email', 'url', 'password', 'tel', 'date', 'time']);
const isTyping = (el) => el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && TEXT_INPUTS.has(el.type));
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || anyDialogOpen() || isTyping(e.target)) return;
  const k = e.key;
  // Space on a focused button keeps its normal meaning (press the button)
  if (k === ' ' && (e.target.tagName === 'BUTTON' || e.target.type === 'checkbox' || e.target.type === 'radio')) return;
  if (e.repeat && k !== 'f' && k !== 'F') return;
  if (k === ' ') showCmd('toggle');
  else if (/^[1-9]$/.test(k)) swatchBox.children[Number(k) - 1]?.click();
  else if (k === 'b' || k === 'B') showCmd('blackout');
  else if (k === 'r' || k === 'R') showCmd('release');
  else if (k === 'n' || k === 'N') showCmd('next');
  else if (k === 'p' || k === 'P') showCmd('prev');
  else if (k === 'g' || k === 'G') showCmd('go');
  else if (k === 's' || k === 'S') showCmd('stop');
  else if (k === 't' || k === 'T') post('net', { transport: state.srv?.transport === 'udp' ? 'tcp' : 'udp' });
  else if (k === 'l' || k === 'L') setMode(document.body.dataset.mode === 'lab' ? 'show' : 'lab');
  else if (k === 'f' || k === 'F') { if (!e.repeat) setFlash(true); }
  else if (k === '?' || (k === '/' && e.shiftKey)) help.showModal();
  else if (k === 'Escape' && consoleUi.selectedCue >= 0) consoleUi.deselectCue();
  else return;
  e.preventDefault();
});
document.addEventListener('keyup', (e) => { if (e.key === 'f' || e.key === 'F') setFlash(false); });
// After a mouse click, take focus off the button so Space goes back to play/pause.
// (Keyboard "clicks" have detail 0 and keep focus, so keyboard users are not affected.)
document.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b && e.detail > 0 && !b.closest('dialog') && !b.classList.contains('cue-mark') && !b.classList.contains('song')) b.blur();
});

window.lightstick = { view, state, music }; // handy for debugging in the browser console
safetyGate();
connect();
