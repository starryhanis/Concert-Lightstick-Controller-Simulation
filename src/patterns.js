/**
 * Light patterns, computed from seat geometry.
 *
 * Shared by the section gateways (Node) and the stadium view (browser), so both
 * sides agree exactly on which seat lights when. No Node-only imports here.
 *
 * A pattern answers one question per seat: "how many milliseconds after the cue
 * arrives does this seat react, or is it masked off for this beat?"
 *   seatOnset(...) >= 0  -> seat lights after that delay (ms)
 *   seatOnset(...) === -1 -> seat is masked: it takes the new colour at its resting
 *                            glow but does not pulse on this beat.
 */

export const PATTERNS = Object.freeze([
  'ALL',
  'WAVE',
  'RIPPLE',
  'TIER_CHASE',
  'CORNER_CHASE',
  'SPLIT',
  'CHECKER',
  'SECTION_BLOCKS',
  'HEARTBEAT',
]);

export const PATTERN_INFO = Object.freeze({
  ALL: { label: 'All', desc: 'Every lightstick together.', param: null, defaultParam: 0 },
  WAVE: { label: 'Wave', desc: 'Sweeps clockwise around the bowl by seat angle.', param: 'sweep time (ms)', defaultParam: 1400 },
  RIPPLE: { label: 'Ripple', desc: 'Expands outward from the centre stage.', param: 'travel time (ms)', defaultParam: 1200 },
  TIER_CHASE: { label: 'Tier chase', desc: 'Floor, then lower, middle and upper tier.', param: 'step per tier (ms)', defaultParam: 180 },
  CORNER_CHASE: { label: 'Corner chase', desc: 'Runs out along the four catwalks into the corner stands.', param: 'travel time (ms)', defaultParam: 900 },
  SPLIT: { label: 'Split', desc: 'Two halves take turns, swapping each beat.', param: 'axis: 0 = east/west, 1 = north/south', defaultParam: 0 },
  CHECKER: { label: 'Checker', desc: 'Checkerboard of seat blocks that swaps each beat.', param: null, defaultParam: 0 },
  SECTION_BLOCKS: { label: 'Section blocks', desc: 'Every Nth section lights, rotating each beat.', param: 'group size N (2-8)', defaultParam: 3 },
  HEARTBEAT: { label: 'Heartbeat', desc: 'Double pulse (lub-dub). The second pulse is dropped if it would break the 3 flashes/s limit.', param: 'gap to second pulse (ms)', defaultParam: 360 },
});

const NAME_TO_ID = new Map(PATTERNS.map((name, id) => [name, id]));

/** Accepts 'WAVE', 'wave' or 1 and returns the numeric id. Throws on unknown patterns. */
export function patternId(p) {
  if (typeof p === 'number' && Number.isInteger(p) && p >= 0 && p < PATTERNS.length) return p;
  if (typeof p === 'string') {
    const id = NAME_TO_ID.get(p.trim().toUpperCase().replace(/[\s-]+/g, '_'));
    if (id !== undefined) return id;
  }
  throw new RangeError(`unknown pattern: ${JSON.stringify(p)}`);
}

export function patternName(id) {
  const name = PATTERNS[id];
  if (!name) throw new RangeError(`unknown pattern id: ${id}`);
  return name;
}

export function isPattern(p) {
  try { patternId(p); return true; } catch { return false; }
}

/**
 * Onset delay of seat i for a cue, in ms, or -1 if masked on this beat.
 * @param {number} pid   pattern id
 * @param {number} param pattern parameter from the cue (0 = use default)
 * @param {number} beat  beat counter from the cue (drives alternating patterns)
 * @param {object} S     stadium.seats (typed arrays, see stadium.js)
 * @param {number} i     seat index
 */
export function seatOnset(pid, param, beat, S, i) {
  switch (pid) {
    case 0: // ALL
    case 8: // HEARTBEAT (double pulse is in the envelope, not the onset)
      return 0;
    case 1: // WAVE: clockwise from north, by seat angle
      return S.angleN[i] * (param || 1400);
    case 2: // RIPPLE: outward from the centre stage
      return S.distN[i] * (param || 1200);
    case 3: // TIER_CHASE: floor (0) -> lower (1) -> middle (2) -> upper (3)
      return S.tier[i] * (param || 180);
    case 4: // CORNER_CHASE: only the four catwalk lanes, travelling outward
      return S.corner[i] ? S.distN[i] * (param || 900) : -1;
    case 5: { // SPLIT: one half per beat
      const side = (param & 1) ? (S.y[i] < 0 ? 0 : 1) : (S.x[i] < 0 ? 0 : 1);
      return side === (beat & 1) ? 0 : -1;
    }
    case 6: // CHECKER: precomputed block parity, swapping each beat
      return (S.checker[i] ^ (beat & 1)) ? -1 : 0;
    case 7: { // SECTION_BLOCKS: every Nth section around the bowl
      const n = Math.min(8, Math.max(2, param || 3));
      return (S.blockIndex[i] + beat) % n === 0 ? 0 : -1;
    }
    default:
      return 0;
  }
}

// ---------------------------------------------------------------------------
// Brightness envelopes (0..1). Smooth, never a hard on/off edge.
// ---------------------------------------------------------------------------

/** Resting glow between beats, as a fraction of the cue intensity. */
export const BASE_LEVEL = 0.32;
/** Rise time of a pulse. Short, but not an instant edge. */
export const ATTACK_MS = 60;
/**
 * Pulse depth used by "Reduce flashing": a 12% dip. A WCAG 2.3.1 "general flash"
 * needs a change of at least 10% of maximum relative luminance with the darker
 * state below 0.80, so a 12% dip of anything stays under that threshold.
 */
export const REDUCED_DEPTH = 0.12;

export function smoothstep(x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return x * x * (3 - 2 * x);
}

/** Resting level for a cue intensity. depth = 1 normal, REDUCED_DEPTH when reducing flashing. */
export function restLevel(intensity, depth = 1) {
  return intensity * (1 - depth * (1 - BASE_LEVEL));
}

/**
 * Brightness of a pulsed seat tau ms after its onset.
 * Rises over ATTACK_MS to `intensity`, then decays toward the resting glow.
 */
export function pulseLevel(tau, intensity, fadeMs, depth = 1) {
  const base = restLevel(intensity, depth);
  if (tau < 0) return base;
  if (tau < ATTACK_MS) return base + (intensity - base) * smoothstep(tau / ATTACK_MS);
  const k = Math.max(fadeMs || 0, 150) / 3; // ~95% decayed after fadeMs
  return base + (intensity - base) * Math.exp(-(tau - ATTACK_MS) / k);
}

/**
 * Heartbeat: a full pulse at 0 and a 70% pulse at `gapMs`.
 * The second pulse is only drawn if allowSecond is true (the flash limiter decides).
 */
export function heartbeatLevel(tau, intensity, fadeMs, gapMs, allowSecond, depth = 1) {
  const first = pulseLevel(tau, intensity, Math.min(fadeMs || 300, gapMs * 0.9), depth);
  if (!allowSecond || tau < gapMs) return first;
  const base = restLevel(intensity, depth);
  const second = pulseLevel(tau - gapMs, base + (intensity - base) * 0.7, fadeMs, depth);
  return Math.max(first, second);
}

/** Cross-fade helper for holds and colour changes. */
export function fadeMix(from, to, tau, fadeMs) {
  if (!fadeMs || fadeMs <= 0) return tau >= 0 ? to : from;
  return from + (to - from) * smoothstep(tau / fadeMs);
}
