// Browser side of the controller. Talks to the conductor over HTTP:
//   EventSource('/events')  live updates pushed by the server (Server-Sent Events)
//   fetch POST /api/...     operator commands
// Browsers cannot open raw TCP/UDP sockets, which is why this bridge exists.
import { StadiumView } from './stadium-view.js';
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
  srv: null,          // conductor state: transport, loss, look, metronome ...
  metrics: null,
  palette: {},
  cues: new Map(),    // seq -> cue (+ when it reached the browser)
  skew: Infinity,     // browser clock minus conductor clock (+ SSE delay), smallest seen
  selected: -1,
  hover: -1,
  hoverPos: null,
  stats: null,
  lastCue: null,
};

// ------------------------------------------------------------------ server commands
async function post(cmd, body = {}) {
  try {
    const r = await fetch(`/api/${cmd}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    if (j.result && j.result.transport) applyServerState(j.result);
    return j.result;
  } catch (e) {
    showBanner(`Command failed: ${esc(e.message)}`, 'warn', 4000);
    return null;
  }
}

// ------------------------------------------------------------------ banner
let bannerTimer = null;
function showBanner(html, level = 'bad', ms = 0) {
  const b = $('#banner');
  b.innerHTML = html;
  b.dataset.level = level;
  b.hidden = false;
  clearTimeout(bannerTimer);
  if (ms) bannerTimer = setTimeout(() => { b.hidden = true; }, ms);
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
  },
  onStats(s) {
    state.stats = s;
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
}
prefersReducedMotion.addEventListener?.('change', updateReduce);

// ------------------------------------------------------------------ palette and look controls
let palette = {};
try {
  const show = await (await fetch('/data/setlist.json')).json();
  palette = show.palette || {};
} catch {
  showBanner('Could not load <code>data/setlist.json</code>, using a basic palette.', 'warn', 5000);
  palette = { red: { name: 'Red', hex: '#e53935' }, white: { name: 'White', hex: '#ffffff' }, blue: { name: 'Blue', hex: '#1e66ff' } };
}
state.palette = palette;
const colorName = (hex) => resolveColor(palette, hex)?.name ?? hex;

const swatchBox = $('#swatches');
Object.entries(palette).forEach(([key, p], k) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'swatch-btn';
  b.dataset.hex = p.hex.toLowerCase();
  b.setAttribute('aria-pressed', 'false');
  b.setAttribute('aria-label', `${p.name}${k < 9 ? ` (key ${k + 1})` : ''}`); // the colour name, never colour alone
  b.innerHTML = `<span class="chip" style="background:${p.hex}"></span><span>${esc(p.name)}</span>${k < 9 ? `<span class="key" aria-hidden="true">${k + 1}</span>` : ''}`;
  b.onclick = () => post('look', { look: { color: p.hex, blackout: false } });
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
  b.onclick = () => post('look', { look: { pattern: name, param: PATTERN_INFO[name].defaultParam || 0, intensity: 1, fadeMs: 450, blackout: false } });
  patternBox.append(b);
}
$('#flash-btn').onclick = () => post('cue', { pulse: true, intensity: 1, fadeMs: 450 });
$('#blackout-btn').onclick = () => post('look', { look: { blackout: !state.srv?.look?.blackout, fadeMs: 600 } });
$('#beat-btn').onclick = () => {
  if (state.srv?.metronome) post('metronome', { bpm: 0 });
  else post('metronome', { bpm: Number($('#bpm').value), look: { intensity: 1, fadeMs: 450 } });
};
$('#bpm').onchange = () => { if (state.srv?.metronome) post('metronome', { bpm: Number($('#bpm').value) }); };
$('#reduce').onchange = (e) => post('config', { reduceFlashing: e.target.checked });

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
  const look = s.look || {};
  for (const b of swatchBox.children) b.setAttribute('aria-pressed', String(b.dataset.hex === String(look.color).toLowerCase() && !look.blackout));
  for (const b of patternBox.children) b.setAttribute('aria-pressed', String(b.dataset.pattern === look.pattern));
  $('#blackout-btn').setAttribute('aria-pressed', String(!!look.blackout));
  $('#beat-btn').textContent = s.metronome ? 'Stop beat' : 'Start beat';
  $('#beat-btn').setAttribute('aria-pressed', String(!!s.metronome));
  if (s.metronome) $('#bpm').value = String(s.metronome.bpm);
  $('#net-text').textContent = `Cues via ${s.transport.toUpperCase()} · loss ${s.lossPct}% (simulated)`;
  updateReduce();
  renderNow();
}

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

// ------------------------------------------------------------------ now bar + header
function renderNow() {
  const look = state.srv?.look;
  if (look) {
    $('#now-swatch').style.background = look.blackout ? '#000' : look.color;
    const beat = state.srv.metronome ? ` · beat ${state.srv.metronome.bpm} BPM${state.srv.metronome.div > 1 ? ` (pulse every ${state.srv.metronome.div})` : ''}` : ' · hold';
    $('#now-text').textContent = look.blackout ? 'Blackout' : `${colorName(look.color)} · ${PATTERN_INFO[look.pattern]?.label ?? look.pattern}${beat}`;
  }
  const c = state.lastCue;
  if (c) $('#cue-text').textContent = `#${c.seq} via ${c.transport.toUpperCase()} to ${c.gateways} gateways${c.refresh ? ' (refresh)' : ''}`;
}

function renderMetrics() {
  const m = state.metrics;
  if (!m) return;
  const g = m.gateways;
  const pill = $('#gw-pill');
  pill.dataset.state = g.ready === g.total ? 'ok' : g.ready > 0 ? 'warn' : 'bad';
  $('#gw-text').textContent = `Gateways ${g.ready}/${g.total}`;
  const t = m.totals;
  $('#delivery-text').textContent = t.done
    ? `${fmtPct(t.onTimePct)} on time · ${fmtPct(t.latePct)} late · ${fmtPct(t.missedPct)} missed · ${m.rates.udpPackets} UDP pkt/s`
    : 'No cues delivered yet';
  if (state.connected) {
    if (g.ready === 0) showBanner('No section gateways are connected. Start them with <code>npm start</code> or <code>node src/gateway.js</code>.', 'warn');
    else if (g.ready < g.total) showBanner(`${g.total - g.ready} of ${g.total} sections are offline: their gateways have no TCP connection. They stay dark until they reconnect.`, 'warn');
    else if ($('#banner').dataset.level === 'warn' && !bannerTimer) hideBanner();
  }
  renderInspector();
  if (state.hover >= 0) renderTooltip();
}

function setConn(kind) {
  const pill = $('#conn-pill');
  pill.dataset.state = kind === 'ok' ? 'ok' : kind === 'connecting' ? 'warn' : 'bad';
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
    if ($('#sec-select').options.length <= 1) fillSectionSelect();
    applyServerState(h.state);
    $('#empty').hidden = true;
  });
  es.addEventListener('state', (e) => applyServerState(JSON.parse(e.data)));
  es.addEventListener('metrics', (e) => { state.metrics = JSON.parse(e.data); renderMetrics(); });
  es.addEventListener('cue', (e) => {
    const c = JSON.parse(e.data);
    const now = nowMs();
    state.skew = Math.min(state.skew + 0.05, now - c.sentAt); // smallest delay seen, slowly forgiving
    state.cues.set(c.seq, c);
    if (state.cues.size > 800) state.cues.delete(state.cues.keys().next().value);
    state.lastCue = c;
    renderNow();
  });
  es.addEventListener('flash', (e) => {
    // [sectionId, seq, lateMs, viaTcp, late, limited] reported by the gateways over TCP
    for (const [sid, seq, lateMs, , , limited] of JSON.parse(e.data)) {
      const c = state.cues.get(seq);
      if (!c) continue;
      view.applyCue(sid, c, c.sentAt + (Number.isFinite(state.skew) ? state.skew : 0) + lateMs, !!limited);
    }
  });
  es.addEventListener('gateway', () => { /* metrics carry the counts; nothing extra yet */ });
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
window.lightstick = { view, state }; // handy for debugging in the browser console

// ------------------------------------------------------------------ first-run safety warning
function safetyGate() {
  const dlg = $('#safety');
  if (store.get('ls.safetyAck') || typeof dlg.showModal !== 'function') return;
  const close = (reduced) => {
    store.set('ls.safetyAck', reduced ? 'reduced' : 'ok');
    dlg.close();
    if (reduced) post('config', { reduceFlashing: true });
  };
  $('#safety-ok').onclick = () => close(false);
  $('#safety-reduced').onclick = () => close(true);
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(true); }); // Esc = the safer choice
  dlg.showModal();
  (prefersReducedMotion.matches ? $('#safety-reduced') : $('#safety-ok')).focus();
}

// ------------------------------------------------------------------ keyboard shortcuts (more in M4)
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.target.isContentEditable || $('#safety').open) return;
  if (/^[1-9]$/.test(e.key)) swatchBox.children[Number(e.key) - 1]?.click();
  else if (e.key === 'b' || e.key === 'B') $('#blackout-btn').click();
  else if (e.key === 't' || e.key === 'T') post('net', { transport: state.srv?.transport === 'udp' ? 'tcp' : 'udp' });
  else return;
  e.preventDefault();
});

safetyGate();
connect();
