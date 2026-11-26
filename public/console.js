// Show console: setlist, transport, timeline editor, song editor, save/load, tap tempo.
// The conductor owns the show. Every change here is a POST /api/show { action, ... };
// the server validates it and pushes the new show back over SSE, and we redraw from that.
import { songTimeline, cueIndexAt, resolveColor, SECTION_TYPES } from '/src/setlist.js';
import { PATTERNS, PATTERN_INFO } from '/src/patterns.js';

export const fmtTime = (s) => {
  s = Math.max(0, Math.floor(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const parseTime = (str) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(str).trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
/** Short colour tag for a cue marker: "Golden yellow" -> "GY", "Pink" -> "Pi". */
const abbr = (name) => {
  const words = String(name).replace(/^Custom /, '').split(/\s+/);
  return words.length > 1 ? words.map((w) => w[0]).join('').toUpperCase().slice(0, 2) : words[0].slice(0, 2);
};
/** Black or white text, whichever reads better on this background. */
const inkFor = (hex) => {
  const [r, g, b] = hex.match(/\w\w/g).map((h) => parseInt(h, 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#0b0b0b' : '#ffffff';
};
const STATUS_TEXT = { preshow: 'Pre-show', playing: 'Playing', paused: 'Paused', stopped: 'Ready', ended: 'Show ended' };

export function initConsole(ctx) {
  const { $, esc, state, call, post } = ctx;
  const showCmd = (action, args = {}) => post('show', { action, ...args });
  const palette = () => state.show?.palette || {};
  const colorName = (c) => resolveColor(palette(), c)?.name ?? c;
  const colorHex = (c) => resolveColor(palette(), c)?.hex ?? '#ffffff';
  const patternLabel = (p) => PATTERN_INFO[p]?.label ?? p;
  let selCue = -1;
  let tlKey = '';
  let setlistKey = '';

  const curIndex = () => state.player?.index ?? 0;
  const curSong = () => state.show?.songs[curIndex()];
  /** Song position now, moved forward smoothly between the server's 4-per-second updates. */
  function position() {
    const p = state.player;
    if (!p) return 0;
    if (p.status !== 'playing') return p.pos;
    return Math.min(p.duration, p.pos + (performance.now() - p.recvPerf) / 1000);
  }

  // ================================================================ setlist
  function badges(song) {
    const b = [];
    if (song.colorSource === 'unverified') b.push('<span class="badge unverified" title="Colours not verified: no reliable source yet">⚠ Unverified</span>');
    else if (song.colorSource === 'review') b.push('<span class="badge review" title="Colours from a single concert review">Review</span>');
    if (song.surprise) b.push('<span class="badge surprise" title="Varies nightly: pick a song from the library in Edit song">Surprise</span>');
    return b.join(' ');
  }

  function renderSetlist() {
    const sh = state.show;
    if (!sh) return;
    $('#unsaved').hidden = !sh.dirty;
    const p = state.player || {};
    const key = `${sh.version}:${p.index}:${p.status}`;
    if (key === setlistKey) return;
    setlistKey = key;
    const focused = document.activeElement?.classList.contains('song') ? document.activeElement.dataset.index : null;
    let html = '';
    for (const act of sh.acts) {
      html += `<section class="act"><h3>Act ${act.id} · ${esc(act.name)}</h3><ol class="songs">`;
      sh.songs.forEach((song, i) => {
        if (song.act !== act.id) return;
        const names = song.colors.map(colorName);
        const chips = song.colors.map((c) => `<span style="background:${colorHex(c)}"></span>`).join('');
        const current = i === p.index;
        html += `<li><button type="button" class="song" data-index="${i}" aria-current="${current}" title="Click to cue up, double-click to play">
          <span class="num">${i + 1}</span><span class="title">${esc(song.title)}</span>
          <span class="playing-icon" aria-hidden="true">${current && p.status === 'playing' ? '▶' : ''}</span>
          <span class="meta"><span class="strip" role="img" aria-label="Colours: ${esc(names.join(', '))}" title="${esc(names.join(' → '))}">${chips}</span>
          <span class="bpm-small">${song.bpm ? `${song.bpm} BPM` : 'no BPM'}</span>${badges(song)}</span>
          ${current ? `<span class="visually-hidden">${p.status === 'playing' ? '(playing)' : '(current)'}</span>` : ''}
        </button></li>`;
      });
      html += '</ol></section>';
    }
    $('#setlist').innerHTML = html;
    if (focused !== null) $(`#setlist .song[data-index="${focused}"]`)?.focus();
    $('#setlist .song[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }
  $('#setlist').addEventListener('click', (e) => {
    const b = e.target.closest('.song');
    if (b && e.detail <= 1) showCmd('load', { index: Number(b.dataset.index), play: false });
  });
  $('#setlist').addEventListener('dblclick', (e) => {
    const b = e.target.closest('.song');
    if (b) showCmd('load', { index: Number(b.dataset.index), play: true });
  });

  // ================================================================ transport + now/next
  $('#t-play').onclick = () => showCmd('toggle');
  $('#t-stop').onclick = () => showCmd('stop');
  $('#t-next').onclick = () => showCmd('next');
  $('#t-prev').onclick = () => showCmd('prev');
  $('#t-go').onclick = () => showCmd('go');
  $('#halftime').onchange = (e) => showCmd('song', { index: curIndex(), patch: { halfTime: e.target.checked } });

  function renderTransport() {
    const p = state.player;
    const song = curSong();
    if (!p || !song) return;
    const playing = p.status === 'playing';
    const play = $('#t-play');
    play.textContent = playing ? '❚❚' : '▶';
    play.dataset.playing = String(playing);
    play.setAttribute('aria-label', playing ? 'Pause (Space)' : 'Play (Space)');
    $('#song-title').textContent = `${p.index + 1}. ${song.title}`;
    $('#song-badges').innerHTML = badges(song);
    $('#song-status').textContent = STATUS_TEXT[p.status] || p.status;
    $('#song-section').textContent = p.status === 'playing' || p.status === 'paused' ? (p.section || '–') : 'pre-show look';
    if (p.bpm) {
      const how = p.div === 1 ? 'pulse every beat' : p.div === 2 ? `pulses at half-time (${(p.bpm / 2).toFixed(0)}/min)` : `pulse every ${p.div} beats`;
      $('#bpm-text').textContent = `${p.bpm} BPM · ${how}`;
    } else {
      $('#bpm-text').textContent = 'No BPM · colour changes only';
    }
    const ht = $('#halftime');
    ht.checked = !!p.halfTime;
    ht.disabled = !p.bpm;
    // Now / Next
    const look = p.look;
    $('#now-swatch').style.background = look.blackout ? '#000' : look.color;
    $('#now-text').textContent = look.blackout
      ? 'Blackout'
      : `${look.colorName} · ${patternLabel(look.pattern)}${p.status === 'playing' || p.status === 'paused' ? ` · ${p.section ?? ''}` : ' · pre-show'}${p.override ? ' (live override)' : ''}`;
    $('#override-badge').hidden = !p.override;
    renderNext();
    $('#flash-btn').setAttribute('aria-pressed', String(!!p.flashing));
  }

  function renderNext() {
    const p = state.player;
    const n = p?.next;
    if (!n) { $('#next-swatch').style.background = 'transparent'; $('#next-text').textContent = '–'; return; }
    $('#next-swatch').style.background = n.color;
    if (n.at !== undefined) {
      const inSec = n.at - position();
      $('#next-text').textContent = `in ${fmtTime(inSec)} · ${n.colorName} · ${patternLabel(n.pattern)} · ${n.section ?? ''}`;
    } else {
      $('#next-text').textContent = `Next song: ${n.title} · ${n.colorName}`;
    }
  }

  // ================================================================ timeline
  function renderTimeline() {
    const song = curSong();
    if (!song) return;
    const key = `${state.show.version}:${curIndex()}:${selCue}`;
    if (key !== tlKey) {
      tlKey = key;
      const tl = songTimeline(song);
      const D = song.durationSec;
      const pct = (t) => `${(100 * t) / D}%`;
      $('#tl-sections').innerHTML = tl.sections.map((s, i) =>
        `<div class="tl-section" data-i="${i}" data-type="${s.type}" style="left:${pct(s.start)};width:calc(${pct(s.dur)} - 2px)">${esc(s.type)}</div>`).join('');
      const focusedCue = document.activeElement?.classList.contains('cue-mark') ? Number(document.activeElement.dataset.i) : null;
      $('#tl-lane').innerHTML = tl.cues.map((q, i) => {
        const label = `Cue ${i + 1} at ${fmtTime(q.at)}: ${colorName(q.color)}, ${patternLabel(q.pattern)}${q.pulse ? ', pulse on beat' : ', hold'}`;
        const hex = colorHex(q.color);
        return `<button type="button" class="cue-mark" data-i="${i}" data-pulse="${!!q.pulse}" aria-pressed="${i === selCue}"
          style="left:${pct(q.at)};background:${hex};color:${inkFor(hex)}" aria-label="${esc(label)}" title="${esc(label)}"><span aria-hidden="true">${esc(abbr(colorName(q.color)))}</span></button>`;
      }).join('');
      const step = D > 300 ? 60 : 30;
      let ruler = '';
      for (let t = 0; t <= D; t += step) ruler += `<span style="left:${pct(t)}">${fmtTime(t)}</span>`;
      $('#tl-ruler').innerHTML = ruler;
      if (focusedCue !== null) $(`#tl-lane .cue-mark[data-i="${Math.min(focusedCue, tl.cues.length - 1)}"]`)?.focus();
      renderCueEditor();
    }
    const p = state.player;
    const active = p && (p.status === 'playing' || p.status === 'paused') ? p.cueIdx : -1;
    for (const el of $('#tl-lane').children) el.dataset.active = String(Number(el.dataset.i) === active);
    for (const el of $('#tl-sections').children) el.dataset.current = String(Number(el.dataset.i) === p?.sectionIdx && active >= 0);
  }

  const timeAt = (el, clientX) => {
    const r = el.getBoundingClientRect();
    return Math.max(0, Math.min(curSong().durationSec, ((clientX - r.left) / r.width) * curSong().durationSec));
  };

  $('#tl-sections').addEventListener('click', (e) => showCmd('seek', { t: timeAt($('#tl-sections'), e.clientX) }));

  async function addCueAt(t) {
    const song = curSong();
    const tl = songTimeline(song);
    const base = tl.cues[Math.max(0, cueIndexAt(tl, t))] || { color: song.colors[0], pattern: 'ALL', pulse: true };
    const r = await call('show', { action: 'cue-add', index: curIndex(), cue: { at: t, color: base.color, pattern: base.pattern, pulse: base.pulse, intensity: base.intensity ?? 1, fadeMs: base.fadeMs ?? 450 } });
    if (r.ok) { selCue = r.result.cue; tlKey = ''; renderTimeline(); $(`#tl-lane .cue-mark[data-i="${selCue}"]`)?.focus(); } else ctx.showError(r);
  }
  $('#add-cue').onclick = () => addCueAt(Math.round(position() * 10) / 10);

  // lane: click to add, drag cues to move
  let drag = null;
  $('#tl-lane').addEventListener('pointerdown', (e) => {
    const mark = e.target.closest('.cue-mark');
    if (!mark) return;
    mark.setPointerCapture(e.pointerId);
    drag = { mark, i: Number(mark.dataset.i), x0: e.clientX, moved: false };
  });
  $('#tl-lane').addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.moved && Math.abs(e.clientX - drag.x0) < 4) return;
    drag.moved = true;
    drag.mark.classList.add('dragging');
    const t = timeAt($('#tl-lane'), e.clientX);
    drag.t = Math.round(t * 10) / 10;
    drag.mark.style.left = `${(100 * drag.t) / curSong().durationSec}%`;
    drag.mark.title = `Move to ${fmtTime(drag.t)}`;
  });
  $('#tl-lane').addEventListener('pointerup', async (e) => {
    if (!drag) {
      if (e.target === $('#tl-lane')) addCueAt(Math.round(timeAt($('#tl-lane'), e.clientX) * 10) / 10);
      return;
    }
    const d = drag;
    drag = null;
    d.mark.classList.remove('dragging');
    if (d.moved && d.t !== undefined) {
      const r = await call('show', { action: 'cue-update', index: curIndex(), cue: d.i, patch: { at: d.t } });
      if (r.ok) selCue = r.result.cue; else ctx.showError(r);
      tlKey = '';
      renderTimeline();
    } else {
      selCue = selCue === d.i ? -1 : d.i;
      tlKey = '';
      renderTimeline();
      $(`#tl-lane .cue-mark[data-i="${d.i}"]`)?.focus();
    }
  });
  $('#tl-lane').addEventListener('keydown', async (e) => {
    const mark = e.target.closest('.cue-mark');
    if (!mark) return;
    const i = Number(mark.dataset.i);
    const q = songTimeline(curSong()).cues[i];
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      const step = (e.shiftKey ? 0.1 : 1) * (e.key === 'ArrowLeft' ? -1 : 1);
      const r = await call('show', { action: 'cue-update', index: curIndex(), cue: i, patch: { at: Math.round((q.at + step) * 10) / 10 } });
      if (r.ok) { selCue = r.result.cue; tlKey = ''; renderTimeline(); $(`#tl-lane .cue-mark[data-i="${selCue}"]`)?.focus(); } else ctx.showError(r);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      e.stopPropagation();
      deleteCue(i);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      selCue = i;
      tlKey = '';
      renderTimeline();
      $('#cue-at').focus();
    }
  });

  async function deleteCue(i) {
    const r = await call('show', { action: 'cue-delete', index: curIndex(), cue: i });
    if (!r.ok) return ctx.showError(r);
    selCue = -1;
    tlKey = '';
    renderTimeline();
  }

  // ================================================================ cue editor
  $('#cue-color').innerHTML = Object.entries(ctx.initialPalette).map(([k, p]) => `<option value="${k}">${esc(p.name)}</option>`).join('');
  $('#cue-pattern').innerHTML = PATTERNS.map((p) => `<option value="${p}">${esc(PATTERN_INFO[p].label)}</option>`).join('');

  function renderCueEditor() {
    const ed = $('#cue-editor');
    const q = songTimeline(curSong()).cues[selCue];
    if (!q) { ed.hidden = true; return; }
    ed.hidden = false;
    $('#cue-title').textContent = `Cue ${selCue + 1}`;
    if (document.activeElement !== $('#cue-at')) $('#cue-at').value = q.at;
    const key = resolveColor(palette(), q.color)?.key ?? q.color;
    if (![...$('#cue-color').options].some((o) => o.value === key)) $('#cue-color').append(new Option(colorName(q.color), key));
    $('#cue-color').value = key;
    $('#cue-pattern').value = q.pattern;
    $('#cue-pulse').checked = !!q.pulse;
    $('#cue-intensity').value = Math.round((q.intensity ?? 1) * 100);
    if (document.activeElement !== $('#cue-fade')) $('#cue-fade').value = q.fadeMs ?? 450;
  }
  let cueTimer = null;
  function updateSelCue(patch, delay = 0) {
    clearTimeout(cueTimer);
    cueTimer = setTimeout(async () => {
      const r = await call('show', { action: 'cue-update', index: curIndex(), cue: selCue, patch });
      if (r.ok) { selCue = r.result.cue; tlKey = ''; renderTimeline(); } else ctx.showError(r);
    }, delay);
  }
  $('#cue-at').oninput = (e) => { if (e.target.value !== '') updateSelCue({ at: Number(e.target.value) }, 500); };
  $('#cue-color').onchange = (e) => updateSelCue({ color: e.target.value });
  $('#cue-pattern').onchange = (e) => updateSelCue({ pattern: e.target.value });
  $('#cue-pulse').onchange = (e) => updateSelCue({ pulse: e.target.checked });
  $('#cue-intensity').oninput = (e) => updateSelCue({ intensity: Number(e.target.value) / 100 }, 250);
  $('#cue-fade').oninput = (e) => { if (e.target.value !== '') updateSelCue({ fadeMs: Number(e.target.value) }, 500); };
  $('#cue-delete').onclick = () => deleteCue(selCue);
  $('#cue-close').onclick = () => { const i = selCue; selCue = -1; tlKey = ''; renderTimeline(); $(`#tl-lane .cue-mark[data-i="${i}"]`)?.focus(); };

  // ================================================================ tap tempo
  let taps = [];
  let tapTimer = null;
  $('#tap-btn').onclick = () => {
    const now = performance.now();
    if (taps.length && now - taps[taps.length - 1] > 2000) taps = [];
    taps.push(now);
    if (taps.length > 9) taps.shift();
    if (taps.length < 4) { $('#tap-out').textContent = `tap ${4 - taps.length} more…`; return; }
    const iv = taps.slice(1).map((t, k) => t - taps[k]).sort((a, b) => a - b);
    const median = iv[iv.length >> 1];
    const bpm = Math.round((60000 / median) * 10) / 10;
    $('#tap-out').textContent = `${bpm} BPM (${taps.length} taps)`;
    clearTimeout(tapTimer);
    tapTimer = setTimeout(async () => {
      const r = await showCmd('tap', { bpm, msAgo: performance.now() - taps[taps.length - 1] });
      if (r?.kept) $('#tap-out').textContent = `beats lined up with your taps (kept ${r.bpm} BPM)`;
    }, 350);
  };

  // ================================================================ song editor
  const dlg = $('#song-dialog');
  let form = null;
  function openSongEditor() {
    const song = curSong();
    if (!song) return;
    const tl = songTimeline(song);
    form = { colors: [...song.colors], sections: tl.sections.map((s) => ({ type: s.type, start: s.start })) };
    $('#song-dialog-title').textContent = `Edit song ${curIndex() + 1}`;
    $('#sf-title').value = song.title;
    $('#sf-library-row').hidden = !song.surprise;
    $('#sf-library').innerHTML = '<option value="">Keep as is</option>' + (state.library?.songs || []).map((s) => `<option value="${esc(s.id)}">${esc(s.title)}${s.bpm ? ` (${s.bpm} BPM)` : ''}</option>`).join('');
    $('#sf-source').value = song.colorSource;
    $('#sf-bpm').value = song.bpm ?? '';
    $('#sf-halftime').checked = !!(song.halfTime ?? song.bpm > 140);
    $('#sf-duration').value = fmtTime(song.durationSec);
    $('#sf-notes').value = song.notes || '';
    $('#sf-respread').checked = false;
    $('#sf-color-add').innerHTML = Object.entries(palette()).map(([k, p]) => `<option value="${k}">${esc(p.name)}</option>`).join('');
    $('#sf-error').hidden = true;
    renderFormLists();
    dlg.showModal();
    $('#sf-title').focus();
  }
  function renderFormLists() {
    $('#sf-colors').innerHTML = form.colors.map((c, i) => `<span class="color-item"><span class="chip" style="background:${colorHex(c)}"></span>${esc(colorName(c))}
      <button type="button" class="mini" data-act="left" data-i="${i}" aria-label="Move ${esc(colorName(c))} earlier">←</button>
      <button type="button" class="mini" data-act="right" data-i="${i}" aria-label="Move ${esc(colorName(c))} later">→</button>
      <button type="button" class="mini" data-act="del" data-i="${i}" aria-label="Remove ${esc(colorName(c))}">✕</button></span>`).join('') || '<span class="hint">No colours yet</span>';
    $('#sf-sections').innerHTML = form.sections.map((s, i) => `<span class="section-item">
      <select data-i="${i}" data-field="type" aria-label="Section ${i + 1} type">${SECTION_TYPES.map((t) => `<option ${t === s.type ? 'selected' : ''}>${t}</option>`).join('')}</select>
      <input type="number" min="0" step="0.1" value="${s.start}" data-i="${i}" data-field="start" aria-label="Section ${i + 1} start (seconds)">
      <button type="button" class="mini" data-act="sdel" data-i="${i}" aria-label="Remove section ${i + 1}">✕</button></span>`).join('');
  }
  $('#sf-colors').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const i = Number(b.dataset.i);
    const c = form.colors;
    if (b.dataset.act === 'del') c.splice(i, 1);
    if (b.dataset.act === 'left' && i > 0) [c[i - 1], c[i]] = [c[i], c[i - 1]];
    if (b.dataset.act === 'right' && i < c.length - 1) [c[i + 1], c[i]] = [c[i], c[i + 1]];
    renderFormLists();
  });
  $('#sf-color-add-btn').onclick = () => { form.colors.push($('#sf-color-add').value); renderFormLists(); };
  $('#sf-sections').addEventListener('change', (e) => {
    const i = Number(e.target.dataset.i);
    if (e.target.dataset.field === 'type') form.sections[i].type = e.target.value;
    if (e.target.dataset.field === 'start') form.sections[i].start = Number(e.target.value);
  });
  $('#sf-sections').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act="sdel"]');
    if (b && form.sections.length > 1) { form.sections.splice(Number(b.dataset.i), 1); renderFormLists(); }
  });
  $('#sf-section-add').onclick = () => {
    const last = form.sections[form.sections.length - 1];
    form.sections.push({ type: 'chorus', start: Math.min(curSong().durationSec - 5, (last?.start ?? 0) + 15) });
    renderFormLists();
  };
  $('#sf-library').onchange = (e) => {
    const lib = state.library?.songs.find((s) => s.id === e.target.value);
    if (!lib) return;
    $('#sf-title').value = lib.title;
    $('#sf-bpm').value = lib.bpm ?? '';
    $('#sf-source').value = lib.colorSource;
    $('#sf-notes').value = lib.notes || '';
    $('#sf-duration').value = fmtTime(lib.durationSec);
    form.colors = [...lib.colors];
    renderFormLists();
  };
  $('#sf-cancel').onclick = () => dlg.close();
  // If the browser's own form check blocks Save, say which field and why (its bubble can be scrolled out of view).
  $('#song-form').addEventListener('invalid', (e) => {
    const name = e.target.getAttribute('aria-label') || e.target.closest('label')?.firstChild?.textContent?.trim() || 'A field';
    $('#sf-error').textContent = `${name}: ${e.target.validationMessage}`;
    $('#sf-error').hidden = false;
  }, true);
  $('#song-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const index = curIndex();
    const song = curSong();
    const fail = (msg) => { $('#sf-error').textContent = msg; $('#sf-error').hidden = false; };
    const duration = parseTime($('#sf-duration').value);
    if (Number.isNaN(duration)) return fail('Length must look like 3:30.');
    const bpmText = $('#sf-bpm').value.trim();
    const patch = {
      title: $('#sf-title').value.trim(), colors: form.colors, colorSource: $('#sf-source').value,
      bpm: bpmText === '' ? null : Number(bpmText), halfTime: $('#sf-halftime').checked,
      durationSec: duration, notes: $('#sf-notes').value,
    };
    let r = await call('show', { action: 'song', index, patch });
    if (!r.ok) return fail(r.errors?.join(' · ') || r.error);
    const before = JSON.stringify(songTimeline(song).sections.map((s) => ({ type: s.type, start: s.start })));
    if (JSON.stringify(form.sections) !== before) {
      r = await call('show', { action: 'sections', index, sections: form.sections });
      if (!r.ok) return fail(r.errors?.join(' · ') || r.error);
    }
    if ($('#sf-respread').checked) {
      r = await call('show', { action: 'respread', index });
      if (!r.ok) return fail(r.errors?.join(' · ') || r.error);
    }
    selCue = -1;
    dlg.close();
  });
  $('#edit-song').onclick = openSongEditor;

  // ================================================================ save / load
  $('#save-show').onclick = async () => {
    try {
      const r = await fetch('/api/show');
      if (!r.ok) throw new Error(r.statusText);
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `lightstick-show-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (err) { ctx.showBanner(`Could not save: ${esc(err.message)}`, 'warn', 5000); }
  };
  $('#load-show').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    let json;
    try { json = JSON.parse(await file.text()); } catch { return ctx.showBanner(`${esc(file.name)} is not valid JSON.`, 'warn', 6000); }
    const r = await call('show', { action: 'load-show', show: json });
    if (!r.ok) return ctx.showBanner(`Could not load ${esc(file.name)}: ${esc((r.errors || [r.error]).slice(0, 3).join(' · '))}`, 'warn', 9000);
    selCue = -1;
    ctx.showBanner(`Loaded ${esc(file.name)} (${r.result.songs} songs).`, 'warn', 3000);
  };

  // ================================================================ per-frame playhead
  let lastSecond = -1;
  function tick() {
    requestAnimationFrame(tick);
    const p = state.player;
    const song = curSong();
    if (!p || !song) return;
    const t = position();
    $('#tl-playhead').style.left = `${(100 * t) / song.durationSec}%`;
    const sec = Math.floor(t);
    if (sec !== lastSecond) {
      lastSecond = sec;
      $('#song-pos').textContent = `${fmtTime(t)} / ${fmtTime(song.durationSec)}`;
      renderNext();
    }
  }
  requestAnimationFrame(tick);

  return {
    renderShow() { renderSetlist(); renderTimeline(); },
    renderPlayer() { renderSetlist(); renderTransport(); renderTimeline(); },
    deselectCue() { selCue = -1; tlKey = ''; renderTimeline(); },
    get selectedCue() { return selCue; },
  };
}
