/**
 * Setlist helpers: colour lookup, default song timelines, validation.
 * Shared by the conductor (Node) and the show console (browser).
 *
 * A song timeline has two lists:
 *   sections - the song structure (intro, verse, ...), only labels and times
 *   cues     - the looks the operator programs: colour, pattern, pulse-on-beat
 * If a song has no timeline yet, defaultTimeline() spreads its colours evenly,
 * in the listed order, over a standard 10-part structure.
 */
import { isPattern, PATTERN_INFO, patternName, patternId } from './patterns.js';

export const COLOR_SOURCES = Object.freeze(['fan-wiki', 'review', 'unverified']);
export const SECTION_TYPES = Object.freeze(['intro', 'verse', 'pre-chorus', 'chorus', 'bridge', 'outro']);

/** Default song structure as [type, fraction of the song]. Fractions add up to 1. */
export const DEFAULT_STRUCTURE = Object.freeze([
  ['intro', 0.07], ['verse', 0.13], ['pre-chorus', 0.08], ['chorus', 0.12], ['verse', 0.11],
  ['pre-chorus', 0.07], ['chorus', 0.12], ['bridge', 0.10], ['chorus', 0.12], ['outro', 0.08],
]);

/** Default look per section type. pulse = flash on the beat (needs a known BPM). */
export const SECTION_LOOK = Object.freeze({
  intro: { pattern: 'ALL', pulse: false, intensity: 0.55, fadeMs: 1500 },
  verse: { pattern: 'WAVE', pulse: true, intensity: 0.8, fadeMs: 600 },
  'pre-chorus': { pattern: 'TIER_CHASE', pulse: true, intensity: 0.85, fadeMs: 500 },
  chorus: { pattern: 'ALL', pulse: true, intensity: 1, fadeMs: 450 },
  bridge: { pattern: 'RIPPLE', pulse: false, intensity: 0.7, fadeMs: 1200 },
  outro: { pattern: 'ALL', pulse: false, intensity: 0.5, fadeMs: 3000 },
});

const HEX = /^#[0-9a-f]{6}$/i;
const round1 = (v) => Math.round(v * 10) / 10;

/**
 * Resolve a palette key ('red') or hex ('#e53935') to { key, name, hex }.
 * Names are always available so the UI never uses colour as the only signal.
 */
export function resolveColor(palette, c) {
  if (typeof c !== 'string') return null;
  if (palette && palette[c]) return { key: c, name: palette[c].name, hex: palette[c].hex.toLowerCase() };
  if (HEX.test(c)) {
    const hex = c.toLowerCase();
    const hit = palette && Object.entries(palette).find(([, p]) => p.hex.toLowerCase() === hex);
    return hit ? { key: hit[0], name: hit[1].name, hex } : { key: hex, name: `Custom ${hex}`, hex };
  }
  return null;
}

/** Colour for structure section i of n: the listed colours, in order, spread evenly. */
export function colorForSection(i, n, colors) {
  if (!colors.length) return 'white';
  return colors[Math.min(colors.length - 1, Math.floor((i * colors.length) / n))];
}

export function defaultTimeline(song) {
  const dur = song.durationSec;
  let t = 0;
  const sections = DEFAULT_STRUCTURE.map(([type, frac]) => {
    const s = { type, start: round1(t), dur: round1(frac * dur) };
    t += frac * dur;
    return s;
  });
  const last = sections[sections.length - 1];
  last.dur = round1(dur - last.start); // absorb rounding so the song ends exactly at durationSec
  const cues = sections.map((s, i) => ({
    at: s.start,
    color: colorForSection(i, sections.length, song.colors),
    ...SECTION_LOOK[s.type],
  }));
  return { sections, cues, generated: true };
}

/** The timeline to play: the edited one if present, otherwise the generated default. */
export function songTimeline(song) {
  return song.timeline && Array.isArray(song.timeline.cues) && song.timeline.cues.length
    ? song.timeline
    : defaultTimeline(song);
}

/** Index of the cue that is active at time t (seconds), or -1 before the first cue. */
export function cueIndexAt(timeline, t) {
  let idx = -1;
  for (let i = 0; i < timeline.cues.length; i++) {
    if (timeline.cues[i].at <= t) idx = i; else break;
  }
  return idx;
}

export function sectionIndexAt(timeline, t) {
  let idx = -1;
  for (let i = 0; i < timeline.sections.length; i++) {
    if (timeline.sections[i].start <= t) idx = i; else break;
  }
  return idx;
}

export const isUnverified = (song) => song.colorSource === 'unverified';

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validateSong(song, palette, where, errors, warnings, { needsAct, actIds }) {
  const err = (m) => errors.push(`${where}: ${m}`);
  const warn = (m) => warnings.push(`${where}: ${m}`);
  if (!song || typeof song !== 'object') return err('not an object');
  if ('lyrics' in song) err('lyrics are not allowed in show files');
  if (typeof song.id !== 'string' || !song.id) err('missing id');
  if (typeof song.title !== 'string' || !song.title.trim()) err('missing title');
  if (needsAct && !actIds.has(song.act)) err(`unknown act ${JSON.stringify(song.act)}`);
  if (song.bpm !== null && song.bpm !== undefined) {
    if (typeof song.bpm !== 'number' || song.bpm < 40 || song.bpm > 260) err(`bpm must be null or 40-260, got ${song.bpm}`);
  } else {
    warn('no BPM: colour changes only, no beat pulses (use tap tempo to add one)');
  }
  if (song.halfTime !== undefined && typeof song.halfTime !== 'boolean') err('halfTime must be true or false');
  if (typeof song.durationSec !== 'number' || song.durationSec < 30 || song.durationSec > 1200) err('durationSec must be 30-1200');
  if (song.durationSource === 'placeholder') warn('duration is a placeholder');
  if (!Array.isArray(song.colors) || song.colors.length === 0) err('colors must be a non-empty list');
  else song.colors.forEach((c) => { if (!resolveColor(palette, c)) err(`unknown colour ${JSON.stringify(c)}`); });
  if (!COLOR_SOURCES.includes(song.colorSource)) err(`colorSource must be one of ${COLOR_SOURCES.join(', ')}`);
  if (song.colorSource === 'unverified') warn('colours unverified');
  for (const v of song.variants || []) {
    if (!Array.isArray(v.colors) || !v.colors.every((c) => resolveColor(palette, c))) err('variant has an unknown colour');
  }
  const tl = song.timeline;
  if (tl !== null && tl !== undefined) {
    if (!Array.isArray(tl.sections) || !Array.isArray(tl.cues)) return err('timeline needs sections[] and cues[]');
    tl.sections.forEach((s, i) => {
      if (!SECTION_TYPES.includes(s.type)) err(`timeline section ${i}: unknown type ${JSON.stringify(s.type)}`);
      if (!(s.start >= 0) || !(s.dur > 0)) err(`timeline section ${i}: bad start/dur`);
    });
    let prev = -Infinity;
    tl.cues.forEach((q, i) => {
      if (!(q.at >= 0 && q.at <= song.durationSec)) err(`cue ${i}: time ${q.at}s is outside the song`);
      if (q.at < prev) err(`cue ${i}: cues must be sorted by time`);
      prev = q.at;
      if (!resolveColor(palette, q.color)) err(`cue ${i}: unknown colour ${JSON.stringify(q.color)}`);
      if (!isPattern(q.pattern)) err(`cue ${i}: unknown pattern ${JSON.stringify(q.pattern)}`);
      if (q.intensity !== undefined && !(q.intensity >= 0 && q.intensity <= 1)) err(`cue ${i}: intensity must be 0-1`);
      if (q.fadeMs !== undefined && !(q.fadeMs >= 0 && q.fadeMs <= 60000)) err(`cue ${i}: fadeMs must be 0-60000`);
    });
  }
}

/** @returns {{ok: boolean, errors: string[], warnings: string[]}} */
export function validateShow(show) {
  const errors = [];
  const warnings = [];
  if (!show || show.format !== 'lightstick-show/1') errors.push('format must be "lightstick-show/1"');
  const palette = show?.palette || {};
  for (const [k, p] of Object.entries(palette)) {
    if (!p || !HEX.test(p.hex) || !p.name) errors.push(`palette.${k}: needs name and #rrggbb hex`);
  }
  const acts = Array.isArray(show?.acts) ? show.acts : [];
  const actIds = new Set(acts.map((a) => a.id));
  if (actIds.size !== acts.length) errors.push('act ids must be unique');
  const songs = Array.isArray(show?.songs) ? show.songs : [];
  if (!songs.length) errors.push('setlist has no songs');
  const ids = new Set();
  songs.forEach((s, i) => {
    validateSong(s, palette, `song ${i + 1} (${s?.title ?? '?'})`, errors, warnings, { needsAct: true, actIds });
    if (ids.has(s?.id)) errors.push(`song ${i + 1}: duplicate id ${s.id}`);
    ids.add(s?.id);
  });
  const pre = show?.show?.preShow;
  if (pre) {
    if (!resolveColor(palette, pre.color)) errors.push('preShow: unknown colour');
    if (!isPattern(pre.pattern)) errors.push('preShow: unknown pattern');
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function validateLibrary(lib, palette) {
  const errors = [];
  const warnings = [];
  if (!lib || lib.format !== 'lightstick-library/1') errors.push('format must be "lightstick-library/1"');
  (lib?.songs || []).forEach((s, i) =>
    validateSong(s, palette, `library ${i + 1} (${s?.title ?? '?'})`, errors, warnings, { needsAct: false }));
  return { ok: errors.length === 0, errors, warnings };
}

/** Human summary of a pattern for the UI. */
export function describePattern(p) {
  const name = patternName(patternId(p));
  return { name, ...PATTERN_INFO[name] };
}
