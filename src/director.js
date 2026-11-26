/**
 * AI Show Director (optional): designs a cue sheet for a song, checks it, and revises it.
 *
 * Engines - and the UI always says which one ran:
 *   "claude"      only if ANTHROPIC_API_KEY is set in the conductor's environment. Calls the
 *                 Claude Messages API over HTTPS with Node's built-in fetch (the project has
 *                 zero npm dependencies, so no SDK package), asks for JSON in a fixed schema,
 *                 and sends any validation problems back for up to 2 revisions.
 *   "rule-based"  the fallback, always available: a deterministic designer written in code.
 *
 * Whatever an engine proposes goes through the same validator: valid patterns and colours,
 * the song's colours in their listed order, sensible timing, no hard colour cuts, no pulses
 * without a tempo, and never more than 3 flashes in any second (WCAG 2.3.1). Anything still
 * wrong after the revisions is fixed by a deterministic repair step, and that is reported too.
 * Nothing is applied to the show until the operator presses "Apply".
 */
import { songTimeline, colorForSection, resolveColor } from './setlist.js';
import { PATTERNS, PATTERN_INFO } from './patterns.js';
import { beatDivision, checkFlashTimes, MIN_FLASH_GAP_MS } from './safety.js';
import { songEvents } from './show.js';

export const DIRECTOR_MODEL = 'claude-opus-5-5';
const API_URL = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2026-10-21';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01'; // server-side refusal fallback, opted in by default
const MAX_REVISIONS = 2;
const MIN_CUE_GAP_S = 1;      // no two looks closer than 1 s: avoids flicker between colours
const MIN_COLOR_FADE_MS = 150; // a colour change is a fade, never a hard cut
const MAX_CUES = 60;
const ALTERNATING = new Set(['SPLIT', 'CHECKER', 'SECTION_BLOCKS']); // need beats to alternate
const PARAM_RANGE = {
  WAVE: [300, 4000], RIPPLE: [300, 4000], CORNER_CHASE: [300, 4000], TIER_CHASE: [50, 1000],
  SPLIT: [0, 1], SECTION_BLOCKS: [2, 8],
};
const round1 = (v) => Math.round(v * 10) / 10;

/** Which engine will run, and why. Only an explicit environment variable enables Claude. */
export function engineInfo(env = process.env) {
  return env.ANTHROPIC_API_KEY
    ? { engine: 'claude', model: DIRECTOR_MODEL, reason: 'ANTHROPIC_API_KEY is set' }
    : { engine: 'rule-based', model: null, reason: 'no ANTHROPIC_API_KEY in the environment, so the rule-based fallback runs' };
}

const sectionAt = (sections, t) => {
  let s = sections[0];
  for (const x of sections) if (x.start <= t) s = x;
  return s;
};

// ---------------------------------------------------------------------------- rule-based designer
/** A deterministic cue sheet: the song's colours spread in order, a look per section type, chorus accents. */
export function ruleBasedCueSheet(song) {
  const sections = songTimeline(song).sections.map((s) => ({ ...s }));
  const hasBeat = !!song.bpm;
  const beatMs = hasBeat ? 60000 / song.bpm : 0;
  const div = beatDivision(song.bpm, { halfTime: song.halfTime });
  const seen = {};
  const cues = [];
  sections.forEach((s, k) => {
    const n = (seen[s.type] = (seen[s.type] || 0) + 1);
    const color = colorForSection(k, sections.length, song.colors);
    const base = { at: s.start, color, intensity: 1, fadeMs: 450, param: 0, pulse: hasBeat };
    let look;
    switch (s.type) {
      case 'intro': look = { pattern: 'ALL', pulse: false, intensity: 0.55, fadeMs: 1500, reason: 'Intro: a calm hold so the crowd settles into the first colour.' }; break;
      case 'verse': look = n % 2
        ? { pattern: 'WAVE', param: 1400, reason: 'Verse: a slow wave around the bowl.' }
        : { pattern: 'RIPPLE', param: 1200, reason: 'Second verse: ripple out from the stage for variety.' }; break;
      case 'pre-chorus': look = n % 2
        ? { pattern: 'TIER_CHASE', param: 180, intensity: 0.85, fadeMs: 500, reason: 'Pre-chorus: tiers light one after another to build up.' }
        : { pattern: 'CORNER_CHASE', param: 900, intensity: 0.85, fadeMs: 500, reason: 'Pre-chorus: runs out along the catwalks to build up.' }; break;
      case 'chorus': look = { pattern: 'ALL', reason: 'Chorus: the whole stadium pulses together on the beat.' }; break;
      case 'bridge': {
        // a heartbeat only if both pulses of a beat fit the 3-flashes-per-second limit
        const heartbeatOk = hasBeat && beatMs * div >= 2 * MIN_FLASH_GAP_MS + 50;
        look = heartbeatOk
          ? { pattern: 'HEARTBEAT', param: Math.max(MIN_FLASH_GAP_MS + 10, Math.round(beatMs * div * 0.5)), intensity: 0.8, fadeMs: 400, reason: 'Bridge: a double heartbeat pulse, spaced to stay under 3 flashes per second.' }
          : { pattern: 'RIPPLE', param: 1600, pulse: false, intensity: 0.7, fadeMs: 1200, reason: 'Bridge: a slow ripple hold for a quieter moment.' };
        break;
      }
      case 'outro': look = { pattern: 'ALL', pulse: false, intensity: 0.5, fadeMs: 3000, reason: 'Outro: a long fade to close the song.' }; break;
      default: look = { pattern: 'ALL', reason: 'Default look.' };
    }
    cues.push({ ...base, ...look });
    // chorus accent: second half switches to an alternating pattern (needs beats to alternate)
    if (s.type === 'chorus' && hasBeat && s.dur >= 16) {
      const accent = ['SPLIT', 'CHECKER', 'SECTION_BLOCKS'][(n - 1) % 3];
      cues.push({
        at: round1(s.start + s.dur / 2), color, pattern: accent, param: PATTERN_INFO[accent].defaultParam || 0,
        pulse: true, intensity: 1, fadeMs: 450, reason: `Chorus accent: ${PATTERN_INFO[accent].label.toLowerCase()} swaps halves on every pulse.`,
      });
    }
  });
  return { sections, cues, notes: `Rule-based design: ${song.colors.length} colour(s) spread over ${sections.length} sections in the listed order${hasBeat ? `, pulses ${div === 1 ? 'on every beat' : `every ${div} beats`}` : ', no BPM so holds and fades only'}.` };
}

// ---------------------------------------------------------------------------- validator
/** @returns {{ok: boolean, problems: Array<{code: string, cue?: number, msg: string}>}} */
export function validateCueSheet(song, sheet, palette) {
  const problems = [];
  const add = (code, msg, cue) => problems.push(cue === undefined ? { code, msg } : { code, cue, msg });
  const cues = Array.isArray(sheet?.cues) ? sheet.cues : [];
  const sections = sheet?.sections?.length ? sheet.sections : songTimeline(song).sections;
  if (!cues.length) { add('empty', 'The cue sheet has no cues.'); return { ok: false, problems }; }
  if (cues.length > MAX_CUES) add('too-many', `${cues.length} cues; keep it to ${MAX_CUES} or fewer.`);
  const songKeys = song.colors.map((c) => resolveColor(palette, c)?.hex);
  const hasBeat = !!song.bpm;
  const beatMs = hasBeat ? 60000 / song.bpm : 0;
  const div = beatDivision(song.bpm, { halfTime: song.halfTime });
  if (cues[0].at !== 0) add('start', 'The first cue must be at 0 s so the song starts with a defined look.', 0);

  let prev = null;
  cues.forEach((q, i) => {
    if (typeof q.at !== 'number' || q.at < 0 || q.at > song.durationSec) add('time', `Cue ${i + 1} at ${q.at} s is outside the song (0-${song.durationSec} s).`, i);
    if (prev && q.at < prev.at) add('order', `Cue ${i + 1} (${q.at} s) comes before cue ${i} (${prev.at} s): cues must be sorted by time.`, i);
    if (prev && q.at - prev.at < MIN_CUE_GAP_S) add('spacing', `Cue ${i + 1} is only ${round1(q.at - prev.at)} s after cue ${i}; keep looks at least ${MIN_CUE_GAP_S} s apart to avoid flicker.`, i);
    const c = resolveColor(palette, q.color);
    if (!c) add('color', `Cue ${i + 1}: unknown colour "${q.color}".`, i);
    else if (!songKeys.includes(c.hex)) add('color-not-in-song', `Cue ${i + 1}: ${c.name} is not one of this song's colours (${song.colors.join(', ')}).`, i);
    if (!PATTERNS.includes(q.pattern)) add('pattern', `Cue ${i + 1}: unknown pattern "${q.pattern}".`, i);
    else {
      const r = PARAM_RANGE[q.pattern];
      if (r && q.param && (q.param < r[0] || q.param > r[1])) add('param', `Cue ${i + 1}: ${q.pattern} parameter ${q.param} is outside ${r[0]}-${r[1]}.`, i);
      if (!hasBeat && ALTERNATING.has(q.pattern)) add('alternating-no-beat', `Cue ${i + 1}: ${q.pattern} alternates on beats, but this song has no BPM.`, i);
      if (q.pattern === 'HEARTBEAT' && hasBeat && (q.param || 360) < MIN_FLASH_GAP_MS) add('heartbeat-gap', `Cue ${i + 1}: heartbeat gap ${q.param} ms is shorter than ${MIN_FLASH_GAP_MS} ms (3 flashes/s).`, i);
    }
    if (!(q.intensity >= 0.1 && q.intensity <= 1)) add('intensity', `Cue ${i + 1}: intensity ${q.intensity} must be 0.1-1.`, i);
    if (!(q.fadeMs >= 0 && q.fadeMs <= 10000)) add('fade', `Cue ${i + 1}: fade ${q.fadeMs} ms must be 0-10000.`, i);
    if (prev && c && resolveColor(palette, prev.color)?.hex !== c.hex && q.fadeMs < MIN_COLOR_FADE_MS) {
      add('hard-cut', `Cue ${i + 1} changes colour with a ${q.fadeMs} ms fade; use at least ${MIN_COLOR_FADE_MS} ms (no hard cuts).`, i);
    }
    if (q.pulse && !hasBeat) add('pulse-no-beat', `Cue ${i + 1} pulses on the beat, but this song has no BPM.`, i);
    prev = q;
  });

  // colour order: the first appearance of each colour must follow the song's listed order
  const order = [];
  for (const q of cues) {
    const hex = resolveColor(palette, q.color)?.hex;
    if (hex && songKeys.includes(hex) && !order.includes(hex)) order.push(hex);
  }
  const expected = songKeys.filter((h, i) => songKeys.indexOf(h) === i);
  if (order.join() !== expected.slice(0, order.length).join()) add('color-order', `Colours appear in the wrong order; the song lists ${song.colors.join(' → ')}.`);
  else if (order.length < expected.length) add('color-missing', `Not every song colour is used (${song.colors.join(', ')}).`);

  // flash safety: simulate every pulse (and heartbeat second pulse) the sheet would produce
  if (hasBeat) {
    const sim = { ...song, timeline: { sections, cues: [...cues].sort((a, b) => a.at - b.at) } };
    const flashes = [];
    for (const e of songEvents(sim, 0, song.durationSec)) {
      if (e.type !== 'beat' || !e.pulse) continue;
      const q = sim.timeline.cues.filter((x) => x.at <= e.t).pop();
      if (!q || !q.pulse) continue;
      flashes.push(e.t * 1000);
      if (q.pattern === 'HEARTBEAT') flashes.push(e.t * 1000 + (q.param || 360));
    }
    const r = checkFlashTimes(flashes);
    if (!r.ok) add('flash-rate', `Up to ${r.worst} flashes in one second; the limit is 3 (WCAG 2.3.1).`);
    if (div > 1 && sim.timeline.cues.some((q) => q.pattern === 'HEARTBEAT' && (q.param || 360) >= beatMs * div)) {
      add('heartbeat-gap', 'A heartbeat gap is longer than the time between pulses.');
    }
  }
  return { ok: problems.length === 0, problems };
}

// ---------------------------------------------------------------------------- deterministic repair
/** Fix what is still wrong, without inventing new artistic choices. */
export function repairCueSheet(song, sheet, palette) {
  const fixes = [];
  const hasBeat = !!song.bpm;
  const sections = sheet?.sections?.length ? sheet.sections : songTimeline(song).sections;
  let cues = (Array.isArray(sheet?.cues) ? sheet.cues : []).map((q) => ({ ...q }));
  cues.forEach((q) => { q.at = round1(Math.min(song.durationSec, Math.max(0, Number(q.at) || 0))); });
  cues.sort((a, b) => a.at - b.at);
  if (!cues.length || cues[0].at !== 0) {
    cues.unshift({ at: 0, color: song.colors[0], pattern: 'ALL', param: 0, pulse: false, intensity: 0.55, fadeMs: 1500, reason: 'Added by repair: the song needs a look at 0 s.' });
    fixes.push('added a starting cue at 0 s');
  }
  const kept = [];
  for (const q of cues) {
    if (kept.length && q.at - kept[kept.length - 1].at < MIN_CUE_GAP_S) { fixes.push(`dropped a cue at ${q.at} s (too close to the previous one)`); continue; }
    kept.push(q);
  }
  cues = kept.slice(0, MAX_CUES);
  cues.forEach((q, i) => {
    if (!PATTERNS.includes(q.pattern)) { q.pattern = 'ALL'; fixes.push(`cue ${i + 1}: unknown pattern → ALL`); }
    const r = PARAM_RANGE[q.pattern];
    if (r && q.param && (q.param < r[0] || q.param > r[1])) { q.param = PATTERN_INFO[q.pattern].defaultParam || 0; fixes.push(`cue ${i + 1}: parameter reset to the default`); }
    if (!hasBeat && (q.pulse || ALTERNATING.has(q.pattern) || q.pattern === 'HEARTBEAT')) {
      q.pulse = false;
      if (q.pattern !== 'ALL' && (ALTERNATING.has(q.pattern) || q.pattern === 'HEARTBEAT')) q.pattern = 'ALL';
      fixes.push(`cue ${i + 1}: no BPM, so no pulse`);
    }
    if (q.pattern === 'HEARTBEAT' && (q.param || 0) < MIN_FLASH_GAP_MS + 10) { q.param = MIN_FLASH_GAP_MS + 10; fixes.push(`cue ${i + 1}: heartbeat gap raised to ${q.param} ms`); }
    q.intensity = Math.min(1, Math.max(0.1, Number(q.intensity) || 1));
    q.fadeMs = Math.min(10000, Math.max(0, Math.round(Number(q.fadeMs) || 0)));
    if (i > 0 && q.fadeMs < MIN_COLOR_FADE_MS) { q.fadeMs = MIN_COLOR_FADE_MS; fixes.push(`cue ${i + 1}: fade raised to ${MIN_COLOR_FADE_MS} ms`); }
    q.pulse = !!q.pulse;
    q.param = Math.round(Number(q.param) || 0);
  });
  // colours: if any colour is foreign, or the order/coverage is wrong, re-spread the song's colours
  const v = validateCueSheet(song, { sections, cues }, palette);
  if (v.problems.some((p) => ['color', 'color-not-in-song', 'color-order', 'color-missing'].includes(p.code))) {
    cues.forEach((q) => {
      const k = sections.indexOf(sectionAt(sections, q.at));
      q.color = colorForSection(Math.max(0, k), sections.length, song.colors);
    });
    fixes.push('colours re-spread over the sections in the listed order');
    // a section without any cue would leave its colour out: give it one at its start
    let added = 0;
    sections.forEach((sec, k) => {
      if (cues.some((q) => q.at >= sec.start && q.at < sec.start + sec.dur)) return;
      const before = cues.filter((q) => q.at < sec.start).pop();
      const at = round1(Math.max(sec.start, before ? before.at + MIN_CUE_GAP_S : 0));
      if (at >= sec.start + sec.dur) return;
      cues.push({ at, color: colorForSection(k, sections.length, song.colors), pattern: 'ALL', param: 0, pulse: hasBeat, intensity: 1, fadeMs: 450, reason: 'Added by repair: this section had no cue, so its colour was missing.' });
      cues.sort((a, b) => a.at - b.at);
      added++;
    });
    if (added) fixes.push(`added a cue to ${added} section(s) that had none, so every colour appears in order`);
  }
  // flash rate: as a last resort, drop the pulse from heartbeat/pulsing cues until it passes
  for (let guard = 0; guard < cues.length && !validateCueSheet(song, { sections, cues }, palette).ok; guard++) {
    const bad = validateCueSheet(song, { sections, cues }, palette).problems;
    if (!bad.some((p) => p.code === 'flash-rate' || p.code === 'heartbeat-gap')) break;
    const q = cues.find((x) => x.pattern === 'HEARTBEAT') || cues.find((x) => x.pulse);
    if (!q) break;
    if (q.pattern === 'HEARTBEAT') q.pattern = 'ALL'; else q.pulse = false;
    fixes.push(`flash limit: removed a pulse at ${q.at} s`);
  }
  return { sheet: { sections, cues, notes: sheet?.notes || '' }, fixes };
}

// ---------------------------------------------------------------------------- Claude engine
function cueSheetSchema(song, palette) {
  const colorKeys = [...new Set(song.colors.map((c) => resolveColor(palette, c)?.key ?? c))];
  return {
    type: 'object',
    additionalProperties: false,
    required: ['notes', 'cues'],
    properties: {
      notes: { type: 'string', description: 'Two or three sentences on the overall design.' },
      cues: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['at', 'color', 'pattern', 'param', 'pulse', 'intensity', 'fadeMs', 'reason'],
          properties: {
            at: { type: 'number', description: 'Seconds from the start of the song.' },
            color: { type: 'string', enum: colorKeys },
            pattern: { type: 'string', enum: [...PATTERNS] },
            param: { type: 'integer', description: 'Pattern parameter; 0 = default.' },
            pulse: { type: 'boolean', description: 'Flash on the beat (only if the song has a BPM).' },
            intensity: { type: 'number', description: 'Brightness 0.1-1.' },
            fadeMs: { type: 'integer', description: 'Fade time in ms, at least 150 for a colour change.' },
            reason: { type: 'string', description: 'One short sentence: why this look here.' },
          },
        },
      },
    },
  };
}

function briefFor(song, palette) {
  const tl = songTimeline(song);
  const div = beatDivision(song.bpm, { halfTime: song.halfTime });
  const colors = song.colors.map((c) => { const r = resolveColor(palette, c); return `${r?.key ?? c} (${r?.name ?? c}, ${r?.hex ?? '?'})`; });
  const patterns = PATTERNS.map((p) => `- ${p}: ${PATTERN_INFO[p].desc}${PATTERN_INFO[p].param ? ` Parameter: ${PATTERN_INFO[p].param}${PARAM_RANGE[p] ? ` (${PARAM_RANGE[p][0]}-${PARAM_RANGE[p][1]})` : ''}.` : ''}`).join('\n');
  return `You are the lighting designer for a fan-made stadium lightstick simulation (87,000 lightsticks). Design the lightstick cue sheet for one song.

Song: ${song.title}
Length: ${song.durationSec} s
Tempo: ${song.bpm ? `${song.bpm} BPM; the show pulses ${div === 1 ? 'on every beat' : `on every ${div}th beat`} for flash safety` : 'unknown (no BPM): there are no beats, so use holds and fades only; pulse must be false and SPLIT/CHECKER/SECTION_BLOCKS must not be used'}
Colours, in the order they must first appear: ${colors.join(' → ')}
Song structure (keep these sections; place cues at or inside them):
${tl.sections.map((s) => `- ${s.type} from ${s.start} s for ${s.dur} s`).join('\n')}

Patterns:
${patterns}

Rules (a validator checks every one of them):
- The first cue is at 0 s. Cues are sorted by time and at least ${MIN_CUE_GAP_S} s apart. At most ${MAX_CUES} cues.
- Use only the song's colours, and their first appearances must follow the listed order. Use every colour.
- A colour change needs fadeMs of at least ${MIN_COLOR_FADE_MS}. Intensity 0.1-1.
- Never more than 3 flashes in any second (WCAG 2.3.1). HEARTBEAT adds a second pulse per beat; only use it if two pulses fit.
- Build energy towards choruses, give the bridge a contrast, and end calmly. Give each cue a short reason.`;
}

async function callClaude(messages, schema, { apiKey, fetchImpl }) {
  const res = await fetchImpl(API_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': API_VERSION,
      'anthropic-beta': FALLBACK_BETA,
    },
    body: JSON.stringify({
      model: DIRECTOR_MODEL,
      max_tokens: 16000,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
      fallbacks: 'default', // if a safety classifier declines, the API retries on a fallback model in the same call
      messages,
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const kind = res.status === 401 ? 'authentication failed (check ANTHROPIC_API_KEY)'
      : res.status === 429 ? 'rate limited' : res.status >= 500 ? 'server error' : 'request rejected';
    throw Object.assign(new Error(`Claude API ${res.status}: ${kind}${body?.error?.message ? ` - ${body.error.message}` : ''}`), { status: res.status });
  }
  if (body.stop_reason === 'refusal') throw new Error('Claude declined the request (stop_reason: refusal)');
  if (body.stop_reason === 'max_tokens') throw new Error('Claude ran out of output tokens (stop_reason: max_tokens)');
  const text = (body.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  let sheet;
  try { sheet = JSON.parse(text); } catch { throw new Error('Claude returned text that is not valid JSON'); }
  return { sheet, content: body.content, model: body.model, usage: body.usage };
}

/**
 * Design, validate and revise a cue sheet for one song.
 * @returns {Promise<{engine, model, requestedEngine, fellBack, rounds, sheet, notes, fixes, valid}>}
 */
export async function directCueSheet(song, palette, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const info = engineInfo(env);
  const sections = songTimeline(song).sections.map((s) => ({ ...s }));
  const rounds = [];
  let sheet = null;
  let engine = info.engine;
  let fellBack = null;
  let model = null;
  let usage = null;

  if (info.engine === 'claude') {
    try {
      const schema = cueSheetSchema(song, palette);
      const messages = [{ role: 'user', content: briefFor(song, palette) }];
      for (let round = 0; round <= MAX_REVISIONS; round++) {
        const r = await callClaude(messages, schema, { apiKey: env.ANTHROPIC_API_KEY, fetchImpl });
        model = r.model || DIRECTOR_MODEL;
        usage = r.usage;
        sheet = { sections, cues: r.sheet.cues, notes: r.sheet.notes };
        const v = validateCueSheet(song, sheet, palette);
        rounds.push({ by: 'claude', model, problems: v.problems });
        if (v.ok || round === MAX_REVISIONS) break;
        // send the full assistant turn back unchanged, then the validator's findings
        messages.push({ role: 'assistant', content: r.content });
        messages.push({ role: 'user', content: `The validator found these problems:\n${v.problems.map((p) => `- ${p.msg}`).join('\n')}\nReturn the complete corrected cue sheet.` });
      }
    } catch (e) {
      engine = 'rule-based';
      fellBack = e.message;
      sheet = null;
    }
  }
  if (!sheet) {
    const r = ruleBasedCueSheet(song);
    sheet = { sections, cues: r.cues, notes: r.notes };
    rounds.push({ by: 'rule-based', model: null, problems: validateCueSheet(song, sheet, palette).problems });
  }
  let fixes = [];
  if (rounds[rounds.length - 1].problems.length) {
    const r = repairCueSheet(song, sheet, palette);
    sheet = r.sheet;
    fixes = r.fixes;
    rounds.push({ by: 'repair', model: null, problems: validateCueSheet(song, sheet, palette).problems });
  }
  const valid = rounds[rounds.length - 1].problems.length === 0;
  return {
    requestedEngine: info.engine, engine, model, fellBack, reason: info.reason, rounds, fixes, valid, usage,
    sheet: { sections, cues: sheet.cues.map(({ at, color, pattern, param, pulse, intensity, fadeMs, reason }) => ({ at, color, pattern, param, pulse, intensity, fadeMs, reason })) },
    notes: sheet.notes || '',
  };
}

/** Section type at a time, for display. */
export function sectionTypeAt(song, t) {
  return sectionAt(songTimeline(song).sections, t)?.type ?? '';
}

