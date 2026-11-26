// AI Show Director dialog (browser side). The design, the checks and the revisions run on the
// conductor (src/director.js); this dialog shows which engine ran, every round, and the result.
import { resolveColor, songTimeline } from '/src/setlist.js';
import { PATTERN_INFO } from '/src/patterns.js';

const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function initDirector({ $, esc, state, call }) {
  const dlg = $('#director-dialog');
  let result = null;
  let index = -1;
  const colorOf = (c) => resolveColor(state.show?.palette || {}, c) || { name: c, hex: '#ffffff' };

  function engineText(info, ran) {
    if (!info) return 'Engine: unknown';
    if (ran?.fellBack) return `Engine: Rule-based fallback. Claude was requested but failed: ${ran.fellBack}`;
    if ((ran?.engine || info.engine) === 'claude') return `Engine: Claude (${ran?.model || info.model}). This sends the song's title, colours and structure to the Claude API.`;
    return 'Engine: Rule-based fallback (no ANTHROPIC_API_KEY set). Deterministic rules written in code, not an AI model.';
  }

  function open() {
    index = state.player?.index ?? 0;
    const song = state.show?.songs[index];
    if (!song) return;
    result = null;
    $('#dir-song').textContent = `${index + 1}. ${song.title}`;
    const badge = $('#dir-engine');
    badge.textContent = engineText(state.director);
    badge.dataset.engine = state.director?.engine || '';
    $('#dir-result').hidden = true;
    $('#dir-apply').disabled = true;
    $('#dir-status').textContent = song.bpm ? `${song.bpm} BPM, ${song.colors.length} colour(s)` : `No BPM (holds and fades only), ${song.colors.length} colour(s)`;
    dlg.showModal();
    $('#dir-generate').focus();
  }

  function render(r) {
    const song = state.show.songs[index];
    const badge = $('#dir-engine');
    badge.textContent = engineText(state.director, r);
    badge.dataset.engine = r.engine;
    $('#dir-notes').textContent = r.notes || '';
    const label = { claude: 'Claude', 'rule-based': 'Rule-based', repair: 'Repair (rule-based fixes)' };
    $('#dir-rounds').innerHTML = r.rounds.map((round, k) => {
      const ok = round.problems.length === 0;
      const list = ok ? '' : `<ul>${round.problems.slice(0, 6).map((p) => `<li>${esc(p.msg)}</li>`).join('')}${round.problems.length > 6 ? `<li>… and ${round.problems.length - 6} more</li>` : ''}</ul>`;
      return `<li><strong>Round ${k + 1} · ${esc(label[round.by] || round.by)}:</strong> <span class="${ok ? 'ok' : 'bad'}">${ok ? '✓ passed every check' : `${round.problems.length} problem(s), sent back for revision`}</span>${list}</li>`;
    }).join('') + (r.fixes?.length ? `<li><strong>Repairs made:</strong> ${esc(r.fixes.join('; '))}</li>` : '');
    const D = song.durationSec;
    const cues = r.sheet.cues;
    $('#dir-strip').innerHTML = cues.map((q, i) => {
      const end = i + 1 < cues.length ? cues[i + 1].at : D;
      return `<span style="left:${(100 * q.at) / D}%;width:${(100 * (end - q.at)) / D}%;background:${colorOf(q.color).hex};opacity:${0.35 + 0.65 * q.intensity}"></span>`;
    }).join('');
    const sections = songTimeline(song).sections;
    const sectionAt = (t) => sections.filter((s) => s.start <= t).pop()?.type ?? '';
    $('#dir-cues').innerHTML = cues.map((q) => {
      const c = colorOf(q.color);
      return `<tr><td>${fmt(q.at)}</td><td>${esc(sectionAt(q.at))}</td>
        <td><i class="mini-swatch" style="background:${c.hex}"></i>${esc(c.name)}</td>
        <td>${esc(PATTERN_INFO[q.pattern]?.label ?? q.pattern)}</td><td>${q.pulse ? 'pulse' : 'hold'}</td><td>${esc(q.reason || '')}</td></tr>`;
    }).join('');
    $('#dir-result').hidden = false;
    $('#dir-apply').disabled = !r.valid;
    $('#dir-status').textContent = r.valid ? `${cues.length} cues, all checks passed.` : 'The sheet still has problems and cannot be applied.';
  }

  $('#director-btn').onclick = open;
  $('#dir-close').onclick = () => dlg.close();
  $('#dir-generate').onclick = async () => {
    $('#dir-generate').disabled = true;
    $('#dir-apply').disabled = true;
    $('#dir-status').textContent = state.director?.engine === 'claude' ? 'Asking Claude… (this can take up to a minute)' : 'Designing…';
    const r = await call('director', { action: 'suggest', index });
    $('#dir-generate').disabled = false;
    if (!r.ok) { $('#dir-status').textContent = `Failed: ${r.error}`; return; }
    result = r.result;
    render(result);
    $('#dir-generate').textContent = 'Generate again';
  };
  $('#dir-apply').onclick = async () => {
    if (!result) return;
    $('#dir-apply').disabled = true;
    const r = await call('director', { action: 'apply', index, sheet: result.sheet, engine: result.engine });
    if (!r.ok) { $('#dir-status').textContent = `Not applied: ${(r.errors || [r.error]).join(' · ')}`; $('#dir-apply').disabled = false; return; }
    $('#dir-status').textContent = `Applied ${r.result.applied} cues to the timeline.`;
    setTimeout(() => dlg.close(), 700);
  };
  return { open };
}
