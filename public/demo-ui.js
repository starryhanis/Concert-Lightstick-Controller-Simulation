// Demo mode (browser side): captions over the stadium, a progress bar, and the summary card.
// The script itself runs on the conductor (src/demo.js), so its timing does not depend on the browser.
const STATUS = { ok: '#0ca30c', late: '#fab219', miss: '#d03b3b', wait: '#3a4154' };

export function initDemo({ $, esc, post, setMode, showBanner }) {
  let progressTimer = null;
  let last = null;
  let recvAt = 0;

  $('#demo-btn').onclick = () => {
    if (last?.status === 'running') post('demo', { action: 'stop' });
    else post('demo', { action: 'start' });
  };
  $('#demo-stop').onclick = () => post('demo', { action: 'stop' });
  $('#summary-close').onclick = () => $('#demo-summary').close();
  $('#summary-again').onclick = () => { $('#demo-summary').close(); post('demo', { action: 'start' }); };

  function tickProgress() {
    if (!last || last.status !== 'running') return;
    const elapsed = last.elapsed + (performance.now() - recvAt) / 1000;
    const f = Math.min(1, elapsed / last.length);
    $('#demo-progress > span').style.width = `${(f * 100).toFixed(1)}%`;
    $('#demo-progress').setAttribute('aria-valuenow', String(Math.round(f * 100)));
    $('#demo-time').textContent = `${Math.floor(elapsed)} / ${last.length} s`;
  }

  function fmtMs(v) { return v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`; }
  const pct = (v) => `${v.toFixed(v === 0 || v >= 10 ? 0 : 1)}%`;

  function summary(results) {
    const rows = results.map((r) => {
      const bar = [['ok', r.onTimePct], ['late', r.latePct], ['miss', r.missedPct], ['wait', r.waitingPct]]
        .filter(([, v]) => v > 0.05).map(([k, v]) => `<span style="width:${v}%;background:${STATUS[k]}"></span>`).join('');
      return `<tr><th scope="row">${esc(r.title)}</th>
        <td><div class="sum-bar" aria-hidden="true">${bar}</div></td>
        <td>${pct(r.onTimePct)}</td><td>${pct(r.latePct)}</td><td>${pct(r.missedPct)}</td>
        <td>${fmtMs(r.p95)}</td><td>${r.gaps}</td><td>${r.retransmits}</td><td>${r.bytesPerCue} B</td></tr>`;
    }).join('');
    const u = results.find((r) => r.id === 'udp30');
    const t = results.find((r) => r.id === 'tcp30');
    const lines = [];
    if (u) lines.push(`<strong>UDP with 30% loss:</strong> ${pct(u.missedPct)} of deliveries were missed and ${pct(u.latePct)} were late. Sections that missed a beat went dim for a moment, but every pulse that arrived was on time. The crowd stayed in rhythm.`);
    if (t) lines.push(`<strong>TCP with 30% loss:</strong> ${pct(t.missedPct)} missed, but ${pct(t.latePct)} late (p95 ${fmtMs(t.p95)}, worst ${fmtMs(t.maxLate)}). Nothing was lost, but retransmissions and head-of-line blocking made sections pulse out of rhythm.`);
    lines.push('<strong>So:</strong> beat cues go over <strong>UDP</strong> (a late cue is useless, and the next beat repairs a lost one), while registration, heartbeats, settings and delivery reports go over <strong>TCP</strong> (they must arrive).');
    $('#summary-body').innerHTML = `
      <table class="data-table summary-table">
        <thead><tr><th>Phase</th><th><span class="visually-hidden">Bar</span></th><th>✓ On time</th><th>◔ Late</th><th>✕ Missed</th><th>p95 late</th><th>Gaps</th><th>Retransmits</th><th>Bytes/cue</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${lines.map((l) => `<p>${l}</p>`).join('')}
      <p class="hint">Measured live on this machine. Loss is simulated at the conductor; on time means applied at most 80 ms after the cue was sent.</p>`;
    $('#demo-summary').showModal();
  }

  return {
    onDemo(d) {
      const wasRunning = last?.status === 'running';
      last = d;
      recvAt = performance.now();
      const running = d.status === 'running';
      document.body.dataset.demo = running ? 'running' : 'idle'; // hides the "press R" override badge during the demo
      $('#demo-caption').hidden = !running;
      $('#demo-btn').textContent = running ? '■ Stop demo' : '▶ Run demo';
      $('#demo-btn').setAttribute('aria-pressed', String(running));
      clearInterval(progressTimer);
      if (running) {
        if (!wasRunning) setMode('lab'); // the lab shows the numbers while the crowd shows the effect
        $('#demo-title').textContent = d.title || 'Demo';
        $('#demo-text').textContent = d.caption || '';
        $('#demo-color').textContent = d.color ? `Colour: ${d.color}` : '';
        progressTimer = setInterval(tickProgress, 200);
        tickProgress();
      } else if (d.step === 'done' && d.results) {
        summary(d.results);
      } else if (d.step === 'stopped' && wasRunning) {
        showBanner('Demo stopped. Network settings were restored.', 'warn', 4000);
      }
    },
  };
}
