/**
 * Photosensitive-seizure safety, shared by conductor, gateways and browser.
 *
 * WCAG 2.3.1 "Three Flashes or Below Threshold": nothing may flash more than
 * three times in any one-second period. We enforce it at THREE places, because
 * the network can bunch cues together (a TCP retransmission releases several
 * queued cues at once):
 *   1. conductor  - picks a safe beat division and limits what it sends
 *   2. gateway    - limits what it applies, per section
 *   3. renderer   - limits what it draws, per section
 * A pulse that is not allowed is turned into a plain colour hold (no flash).
 */

export const MAX_FLASHES_PER_SEC = 3;
export const WINDOW_MS = 1000;
/** Minimum spacing between two flashes. 1000/3 rounded up, so 3 in a window is the most possible. */
export const MIN_FLASH_GAP_MS = Math.ceil(WINDOW_MS / MAX_FLASHES_PER_SEC); // 334
/** Above this tempo the show defaults to half-time pulses (e.g. MIC Drop at ~170 BPM pulses at 85). */
export const HALF_TIME_ABOVE_BPM = 140;
/** In "Reduce flashing" mode, at most one (sub-threshold) pulse per second. */
export const REDUCED_MIN_GAP_MS = 1000;

export class FlashLimiter {
  constructor({ maxPerWindow = MAX_FLASHES_PER_SEC, windowMs = WINDOW_MS, minGapMs = MIN_FLASH_GAP_MS } = {}) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
    this.minGapMs = minGapMs;
    this.times = [];
    this.blocked = 0;
  }

  /** Ask before flashing at time `now` (ms). Records the flash if allowed. */
  allow(now) {
    while (this.times.length && now - this.times[0] >= this.windowMs) this.times.shift();
    const last = this.times[this.times.length - 1];
    if (this.times.length >= this.maxPerWindow || (last !== undefined && now - last < this.minGapMs)) {
      this.blocked++;
      return false;
    }
    this.times.push(now);
    return true;
  }

  reset() {
    this.times.length = 0;
  }
}

/**
 * How many beats per pulse, so the pulse rate stays safe.
 * @param {number|null} bpm   song tempo; null = unknown (no beat pulses at all)
 * @param {object} o
 * @param {boolean} [o.halfTime]        operator toggle; default: on above HALF_TIME_ABOVE_BPM
 * @param {boolean} [o.reduceFlashing]  at most one pulse per second
 * @returns {number} 1 = every beat, 2 = every other beat, ... ; 0 = no pulses (unknown tempo)
 */
export function beatDivision(bpm, { halfTime, reduceFlashing = false } = {}) {
  if (!bpm || !Number.isFinite(bpm) || bpm <= 0) return 0;
  const beatMs = 60000 / bpm;
  let div = (halfTime ?? bpm > HALF_TIME_ABOVE_BPM) ? 2 : 1;
  const minGap = reduceFlashing ? REDUCED_MIN_GAP_MS : MIN_FLASH_GAP_MS;
  while (beatMs * div < minGap) div *= 2; // hard limit, whatever the toggle says
  return div;
}

/** Pulses per second for a tempo and division (for display and tests). */
export function pulseRate(bpm, div) {
  return div > 0 ? bpm / 60 / div : 0;
}

/**
 * Check a list of flash times (ms) against the WCAG limit.
 * @returns {{ok: boolean, worst: number}} worst = most flashes found in any 1 s window
 */
export function checkFlashTimes(times) {
  const t = [...times].sort((a, b) => a - b);
  let worst = 0;
  let lo = 0;
  for (let hi = 0; hi < t.length; hi++) {
    while (t[hi] - t[lo] >= WINDOW_MS) lo++;
    worst = Math.max(worst, hi - lo + 1);
  }
  return { ok: worst <= MAX_FLASHES_PER_SEC, worst };
}
