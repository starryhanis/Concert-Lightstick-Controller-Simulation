// Network Lab: what the network is doing right now, and why.
//  - "Why did this happen?"  plain-language explanation from the live numbers
//  - Delivery chart          one stacked column per cue: on time / late / missed / not yet
//  - Traffic tiles           packets/s, bytes/s, retransmissions, reports
//  - Section health map      which sections went dark or late, and why
//  - Packet log + anatomy    real packets for one watched section, both directions
import { PACKET_LAYOUT, decodeCue, FLAG, nowMs } from '/src/protocol.js';
import { PATTERN_INFO } from '/src/patterns.js';
import { resolveColor } from '/src/setlist.js';

const STATUS = { ok: '#0ca30c', late: '#fab219', miss: '#d03b3b', wait: '#3a4154' }; // reserved status colours
const MAX_LOG = 80;
const fmtMs = (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
const pct = (v) => (v == null || Number.isNaN(v) ? '–' : `${v.toFixed(v >= 10 || v === 0 ? 0 : 1)}%`);

function fromHex(hex) {
  return Uint8Array.from(hex.trim().split(/\s+/), (h) => parseInt(h, 16));
}

function flagNames(f) {
  const n = [];
  if (f & FLAG.PULSE) n.push('PULSE');
  if (f & FLAG.BLACKOUT) n.push('BLACKOUT');
  if (f & FLAG.REDUCED) n.push('REDUCED');
  if (f & FLAG.MANUAL) n.push('MANUAL');
  return n.length ? n.join('|') : 'none (hold)';
}

/** Summary of the last cues, counting only cues whose outcome is known (all reported, or past the 4 s deadline). */
export function windowStats(m) {
  const now = m.at;
  let n = 0, onTime = 0, late = 0, missed = 0, cues = 0, waiting = 0;
  const transports = new Set();
  for (const c of m.recentCues || []) {
    const known = c.onTime + c.late + c.missed;
    if (known < c.n && now - c.t >= 4500) waiting += c.n - known; // TCP cues still stuck behind retransmissions
    if (known < c.n && now - c.t < 4500) continue;
    cues++;
    n += known; onTime += c.onTime; late += c.late; missed += c.missed;
    transports.add(c.transport);
  }
  return { cues, n, waiting, onTimePct: n ? (100 * onTime) / n : null, latePct: n ? (100 * late) / n : null, missedPct: n ? (100 * missed) / n : null, transports };
}

export function initLab(ctx) {
  const { $, esc, state, post, view } = ctx;
  let visible = false;
  let paused = false;
  let missedWhilePaused = 0;
  let healthOn = false;
  const colorName = (hex) => resolveColor(state.show?.palette || {}, hex)?.name ?? hex;

  // ------------------------------------------------------------------ watched section
  function fillWatch() {
    const sel = $('#watch');
    if (!view.st || sel.options.length) return;
    for (const s of view.st.sections) sel.append(new Option(`${s.code} · ${s.name}`, String(s.id)));
  }
  $('#watch').onchange = (e) => { post('watch', { sectionId: Number(e.target.value) }); $('#packet-log').innerHTML = ''; };
  $('#log-pause').onclick = () => {
    paused = !paused;
    $('#log-pause').setAttribute('aria-pressed', String(paused));
    $('#log-pause').textContent = paused ? 'Resume log' : 'Pause log';
    if (!paused) missedWhilePaused = 0;
  };
  for (const cb of document.querySelectorAll('.filters input')) {
    cb.onchange = () => $('#packet-log').classList.toggle(`hide-${cb.dataset.kind}`, !cb.checked);
    $('#packet-log').classList.toggle(`hide-${cb.dataset.kind}`, !cb.checked);
  }
  $('#lab-reset').onclick = () => post('metrics/reset', {});
  $('#health-overlay').onchange = (e) => { healthOn = e.target.checked; view.setHealthOverlay(healthOn ? lastHealth : null); };

  // ------------------------------------------------------------------ why did this happen?
  function renderWhy(m) {
    const s = state.srv;
    if (!s) return;
    const w = windowStats(m);
    const tr = s.transport;
    const p = [];
    const offline = m.gateways.total - m.gateways.ready;
    const p95 = m.recentLate?.p95 ?? 0;
    if (!w.cues) {
      p.push('No cues have been sent recently. Press <strong>Play</strong> (or <kbd>G</kbd>) on a song with a BPM, such as MIC Drop, to see one cue per beat.');
    } else if (tr === 'udp') {
      if (s.lossPct === 0 && !s.latencyMs && !s.jitterMs) {
        p.push(`<strong>UDP, no loss.</strong> Each cue is one 28-byte datagram, sent to every gateway with no handshake and no waiting. ${pct(w.onTimePct)} of deliveries were on time (p95 ${fmtMs(p95)}).`);
      } else if (s.lossPct > 0) {
        p.push(`<strong>UDP with ${s.lossPct}% loss (simulated: those datagrams are simply not sent).</strong> ${pct(w.missedPct)} of deliveries in the last ${w.cues} cues were missed. Those sections skip that beat and stay at their resting glow, which is why you see dim patches.`);
        p.push(`Nothing is resent: a resent cue would arrive too late to be useful. The next cue, one beat later, carries the full colour again, so the sections recover by themselves. Everything that does arrive is on time (late: ${pct(w.latePct)}). The gateways noticed <strong>${m.totals.gaps}</strong> gaps in the sequence numbers.`);
      }
    } else if (s.lossPct === 0) {
      p.push(`<strong>TCP, no loss.</strong> On this machine TCP is as fast as UDP (p95 ${fmtMs(p95)}). The difference only shows when packets are lost. Each cue is a JSON line of about 150 bytes instead of 28.`);
    } else {
      p.push(`<strong>TCP with ${s.lossPct}% loss.</strong> TCP never loses a cue (missed: ${pct(w.missedPct)}), but a lost segment waits for a retransmission timeout: 200 ms, then 400, 800 … (simulated).`);
      p.push(`TCP also delivers bytes <em>in order</em>, so every later cue to that gateway waits behind the lost one (<strong>head-of-line blocking</strong>). ${pct(w.latePct)} of deliveries were late, p95 <strong>${fmtMs(p95)}</strong>: those sections pulse out of rhythm.${w.waiting ? ` ${w.waiting} deliveries are still on their way after more than 4 s, stuck behind repeated retransmissions.` : ''} For a light show a late cue is as bad as a lost one, which is why cues normally go over UDP.`);
    }
    if (w.cues && (s.latencyMs || s.jitterMs)) {
      let t = '';
      if (s.latencyMs) t += `Latency (${s.latencyMs} ms) delays every cue the same amount: the crowd stays together but behind the music${s.latencyMs > 80 ? `, and anything over 80 ms counts as late` : ''}. `;
      if (s.jitterMs) t += `Jitter (up to ${s.jitterMs} ms) gives every packet a different delay, so sections drift apart${tr === 'udp' ? '; a delayed UDP datagram can even arrive after a newer one, and the gateway then drops it as stale' : ''}.`;
      p.push(t);
    }
    if (offline > 0) p.push(`<strong>${offline}</strong> gateway${offline > 1 ? 's are' : ' is'} offline (no TCP control connection, or no heartbeat for 3.5 s). Their sections stay dark until they reconnect.`);
    if (s.config?.reduceFlashing) p.push('Reduce flashing is on: pulses are gentle 12% dips at most once per second.');
    $('#why').innerHTML = p.map((x) => `<p>${x}</p>`).join('');
  }

  // ------------------------------------------------------------------ tiles
  function tile(label, value, sub = '', icon = '') {
    return `<div class="tile"><span class="tile-label">${icon ? `<span aria-hidden="true">${icon}</span> ` : ''}${label}</span><span class="tile-value">${value}</span>${sub ? `<span class="tile-sub">${sub}</span>` : ''}</div>`;
  }
  function renderTiles(m) {
    const w = windowStats(m);
    $('#delivery-window').textContent = `last ${w.cues} cues · ${w.n} deliveries`;
    $('#delivery-tiles').innerHTML = [
      tile('On time', pct(w.onTimePct), '≤ 80 ms', '✓'),
      tile('Late', pct(w.latePct), 'out of rhythm', '◔'),
      tile('Missed', pct(w.missedPct), 'never applied', '✕'),
      tile('p95 lateness', fmtMs(m.recentLate?.p95 ?? 0), `max ${fmtMs(m.recentLate?.max ?? 0)}`, '⏱'),
    ].join('');
    const r = m.rates;
    const cueB = r.udpBytes + r.tcpCueBytes;
    $('#traffic-tiles').innerHTML = [
      tile('UDP datagrams', r.udpPackets.toLocaleString('en'), `${r.udpDropped} not sent (simulated)`),
      tile('Cue bytes', `${cueB.toLocaleString('en')} B`, state.srv?.transport === 'tcp' ? 'JSON lines over TCP' : '28 B per datagram'),
      tile('TCP retransmits', r.retransmits.toLocaleString('en'), 'simulated RTO waits'),
      tile('Gateway reports', r.reports.toLocaleString('en'), 'FLASH over TCP'),
      tile('Gaps seen', m.totals.gaps.toLocaleString('en'), 'since reset (seq jumps)'),
      tile('Control bytes', `${r.tcpCtrlBytes.toLocaleString('en')} B`, 'heartbeats, config'),
    ].join('');
  }

  // ------------------------------------------------------------------ delivery chart (SVG)
  let chartCues = [];
  function renderChart(m) {
    const svg = $('#delivery-chart');
    const W = Math.max(200, svg.clientWidth || 380);
    const H = 130;
    const L = 34; const R = 4; const T = 14; const B = 16;
    const cues = (m.recentCues || []).slice(-60);
    chartCues = cues;
    const slots = 60;
    const cw = (W - L - R) / slots;
    const ph = H - T - B;
    let g = '';
    for (const f of [0, 0.5, 1]) {
      const y = T + ph * (1 - f);
      g += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" class="grid"/><text x="${L - 6}" y="${y + 3}" class="tick" text-anchor="end">${f * 100}%</text>`;
    }
    const x0 = L + (slots - cues.length) * cw;
    cues.forEach((c, i) => {
      const x = x0 + i * cw;
      const bw = Math.max(1, cw - 2); // 2px surface gap between columns
      const n = Math.max(1, c.n);
      const wait = Math.max(0, c.n - c.onTime - c.late - c.missed);
      let y = T + ph;
      const segs = [[c.onTime, 'ok'], [c.late, 'late'], [c.missed, 'miss'], [wait, 'wait']].filter(([v]) => v > 0);
      segs.forEach(([v, k], j) => {
        const h = (v / n) * ph;
        const top = j === segs.length - 1;
        const gap = top ? 0 : 2; // 2px surface gap on top of every segment that has one above it
        y -= h;
        g += `<rect x="${x.toFixed(1)}" y="${(y + gap).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0.5, h - gap).toFixed(1)}" rx="${top ? Math.min(2, bw / 2) : 0}" fill="${STATUS[k]}"/>`;
      });
      if (i > 0 && cues[i - 1].transport !== c.transport) {
        g += `<line x1="${(x - 1).toFixed(1)}" x2="${(x - 1).toFixed(1)}" y1="${T - 2}" y2="${T + ph}" class="switch-line"/><text x="${(x + 2).toFixed(1)}" y="${T - 4}" class="tick">${c.transport.toUpperCase()}</text>`;
      }
    });
    if (cues.length) g += `<text x="${x0}" y="${H - 3}" class="tick">older</text><text x="${W - R}" y="${H - 3}" class="tick" text-anchor="end">newer · via ${cues[cues.length - 1].transport.toUpperCase()}</text>`;
    else g += `<text x="${(L + W) / 2}" y="${T + ph / 2}" class="tick" text-anchor="middle">No cues yet. Press Play.</text>`;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('height', H);
    svg.innerHTML = g;
    svg.dataset.geom = JSON.stringify({ x0, cw, n: cues.length });
    // table view (accessible alternative)
    $('#chart-table').innerHTML = cues.slice(-12).reverse().map((c) =>
      `<tr><td>#${c.seq}</td><td>${c.transport.toUpperCase()}</td><td>${c.onTime}</td><td>${c.late}</td><td>${c.missed}</td><td>${Math.max(0, c.n - c.onTime - c.late - c.missed)}</td></tr>`).join('');
  }
  const svg = $('#delivery-chart');
  svg.addEventListener('mousemove', (e) => {
    const geom = JSON.parse(svg.dataset.geom || '{}');
    const r = svg.getBoundingClientRect();
    const scale = (svg.viewBox.baseVal?.width || r.width) / r.width;
    const x = (e.clientX - r.left) * scale;
    const i = Math.floor((x - geom.x0) / geom.cw);
    const c = chartCues[i];
    const tip = $('#chart-tip');
    if (!c) { tip.hidden = true; return; }
    const wait = Math.max(0, c.n - c.onTime - c.late - c.missed);
    tip.innerHTML = `<strong>Cue #${c.seq}</strong> via ${c.transport.toUpperCase()} to ${c.n} gateways<br>✓ ${c.onTime} on time · ◔ ${c.late} late · ✕ ${c.missed} missed${wait ? ` · … ${wait} waiting` : ''}`;
    tip.hidden = false;
    const left = Math.min(r.width - tip.offsetWidth - 4, Math.max(4, e.clientX - r.left - tip.offsetWidth / 2));
    tip.style.left = `${left}px`;
  });
  svg.addEventListener('mouseleave', () => { $('#chart-tip').hidden = true; });

  // ------------------------------------------------------------------ section health map
  let lastHealth = null;
  function sectionKind(s) {
    if (s.state !== 'ready') return 'off';
    const h = s.recent || '';
    if (!h.length) return 'ok';
    const miss = [...h].filter((c) => c === '2').length / h.length;
    const late = [...h].filter((c) => c === '1').length / h.length;
    if (miss >= 0.1) return 'miss';
    if (late >= 0.1) return 'late';
    return 'ok';
  }
  const KIND = { ok: ['✓', 'on time'], late: ['◔', 'often late'], miss: ['✕', 'missing cues'], off: ['⊘', 'offline'] };
  const CAUSE_SHORT = {
    'udp-drop': 'UDP datagram lost (simulated)', 'tcp-retransmit': 'TCP retransmission wait', 'tcp-hol': 'waited behind a retransmitted cue (head-of-line)',
    latency: 'latency / jitter', offline: 'no TCP connection', reorder: 'UDP arrived out of order, dropped as stale', unexplained: 'real loss',
  };
  function renderHeatmap(m) {
    const box = $('#heatmap');
    const health = {};
    const cells = m.sections.map((s) => {
      const kind = sectionKind(s);
      health[s.id] = kind;
      const pctOk = s.recent.length ? Math.round((100 * [...s.recent].filter((c) => c === '0').length) / s.recent.length) : 100;
      const why = kind === 'ok' ? '' : ` Last problem: ${CAUSE_SHORT[s.cause] || s.cause || 'unknown'}.`;
      const label = `${s.code}: ${KIND[kind][1]}, ${pctOk}% on time in its last ${s.recent.length || 0} cues.${why}`;
      return `<button type="button" class="hm-cell" data-kind="${kind}" data-id="${s.id}" aria-label="${esc(label)}" title="${esc(label)}"><span>${esc(s.code)}</span><span>${KIND[kind][0]} ${pctOk}%</span></button>`;
    }).join('');
    if (box.dataset.html !== cells) { box.innerHTML = cells; box.dataset.html = cells; }
    lastHealth = health;
    if (healthOn) view.setHealthOverlay(health);
  }
  $('#heatmap').addEventListener('click', (e) => {
    const b = e.target.closest('.hm-cell');
    if (!b) return;
    const id = Number(b.dataset.id);
    view.select(id);
    $('#watch').value = String(id);
    post('watch', { sectionId: id });
    $('#packet-log').innerHTML = '';
  });

  // ------------------------------------------------------------------ packet anatomy + log
  function renderAnatomy(p) {
    const box = $('#anatomy');
    if (p.proto === 'udp' && p.hex) {
      const bytes = fromHex(p.hex);
      const d = decodeCue(bytes);
      if (!d.ok) { box.innerHTML = `<p class="hint">Could not decode: ${esc(d.error)}</p>`; return; }
      const c = d.cue;
      const val = {
        magic: '"LS"', version: '1', flags: flagNames(c.flags), seq: c.seq.toLocaleString('en'),
        sentAt: `${new Date(c.sentAt).toTimeString().slice(0, 8)}.${String(Math.floor(c.sentAt % 1000)).padStart(3, '0')} (local)`, color: `<i class="mini-swatch" style="background:${c.color}"></i>${esc(colorName(c.color))}`,
        pattern: `${PATTERN_INFO[c.pattern]?.label ?? c.pattern}`, param: c.param, intensity: `${Math.round(c.intensity * 100)}%`,
        song: c.song === 255 ? 'none' : `#${c.song + 1}`, fadeMs: `${c.fadeMs} ms`, beat: c.beat,
      };
      box.innerHTML = `<div class="anatomy-head">${p.dropped ? '<strong class="dropped">✕ NOT SENT</strong> (simulated loss). This is the packet that would have gone out:' : `<strong>UDP cue #${c.seq}</strong>, 28 bytes, as sent to section ${esc(view.st?.sections[p.sectionId]?.code ?? p.sectionId)}:`}</div>
        <div class="fields">${PACKET_LAYOUT.map((f) => `<div class="field"><span class="f-name">${f.name}</span><code>${[...bytes.subarray(f.offset, f.offset + f.size)].map((b) => b.toString(16).padStart(2, '0')).join(' ')}</code><span class="f-val">${val[f.name]}</span></div>`).join('')}</div>`;
    } else if (p.proto === 'tcp' && p.kind === 'cue') {
      box.innerHTML = `<div class="anatomy-head"><strong>TCP cue #${p.seq}</strong>, ${p.bytes} bytes of JSON (the same cue is 28 bytes as a UDP datagram):</div><pre class="json">${esc(p.line)}</pre>`;
    }
  }

  function summary(p) {
    if (p.proto === 'udp') {
      if (p.dropped) return `cue #${p.seq} <strong class="dropped">NOT SENT</strong> (simulated loss)`;
      const d = decodeCue(fromHex(p.hex));
      return d.ok ? `cue #${d.cue.seq} · ${esc(colorName(d.cue.color))} · ${esc(PATTERN_INFO[d.cue.pattern]?.label ?? d.cue.pattern)} · ${flagNames(d.cue.flags)}` : `bad packet: ${esc(d.error)}`;
    }
    let m;
    try { m = JSON.parse(p.line); } catch { return esc(p.line.slice(0, 80)); }
    if (p.dir === 'out' && m.t === 'CUE') {
      let s = `CUE #${m.seq} · ${esc(colorName(m.color))}`;
      if (p.retries) s += ` · <strong>${p.retries} retransmission${p.retries > 1 ? 's' : ''}</strong>`;
      if (p.holWaitMs > 0) s += ` · waited ${fmtMs(p.holWaitMs)} behind an earlier cue`;
      return s;
    }
    if (m.t === 'FLASH') return m.stale ? `FLASH #${m.seq} stale (arrived after a newer cue, dropped)` : `FLASH #${m.seq} applied ${m.lateMs} ms after it was sent${m.gap ? ` · <strong>gap ${m.gap}</strong>` : ''}${m.limited ? ' · flash limited' : ''}`;
    if (m.t === 'PING' || m.t === 'PONG') return `${m.t} #${m.id}`;
    if (m.t === 'STATS') return `STATS rx ${m.udpPackets} datagrams, ${m.gaps} gaps, ${m.stale} stale`;
    return esc(p.line.slice(0, 90));
  }

  function onPackets(list) {
    if (!visible) return;
    for (const p of list) {
      if (p.proto === 'udp' || (p.proto === 'tcp' && p.kind === 'cue')) renderAnatomy(p);
    }
    if (paused) { missedWhilePaused += list.length; $('#log-pause').textContent = `Resume log (${missedWhilePaused} new)`; return; }
    const ol = $('#packet-log');
    const frag = document.createDocumentFragment();
    for (const p of list.slice().reverse()) {
      const li = document.createElement('li');
      li.dataset.kind = p.kind || 'ctrl';
      const t = new Date(p.at).toISOString().slice(17, 23);
      const arrow = p.dir === 'out' ? '→' : '←';
      const who = p.dir === 'out' ? 'conductor → gateway' : 'gateway → conductor';
      const raw = p.proto === 'udp' ? p.hex : p.line;
      li.innerHTML = `<details><summary><span class="t">${t}</span> <span class="dir" title="${who}" aria-label="${who}">${arrow}</span> <span class="proto ${p.proto}">${p.proto.toUpperCase()}</span> <span class="bytes">${p.bytes} B</span> <span class="sum">${summary(p)}</span></summary><pre>${esc(raw || '')}</pre></details>`;
      frag.prepend(li);
    }
    ol.prepend(frag);
    while (ol.children.length > MAX_LOG) ol.lastChild.remove();
  }

  // ------------------------------------------------------------------ public
  return {
    setVisible(v) {
      visible = v;
      fillWatch();
      if (v && state.metrics) this.onMetrics(state.metrics);
      view.setHealthOverlay(v && healthOn ? lastHealth : null);
    },
    onMetrics(m) {
      if (!visible) return;
      renderTiles(m);
      renderChart(m);
      renderHeatmap(m);
      renderWhy(m);
    },
    onState(s) {
      fillWatch();
      if (document.activeElement !== $('#watch')) $('#watch').value = String(s.watchSection ?? 0);
      if (visible && state.metrics) renderWhy(state.metrics);
    },
    onPackets,
  };
}
