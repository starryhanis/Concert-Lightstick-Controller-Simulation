/**
 * Lightstick Show Protocol (LSP) v1, shared by conductor, gateways and browser.
 *
 * Two channels, two encodings:
 *   UDP  cue frames -> fixed 28-byte binary packet, big-endian ("network byte order").
 *                      Small, fixed size, no parsing ambiguity, cheap to send 60x per beat.
 *   TCP  control    -> newline-delimited JSON ("JSON lines"). TCP is a byte STREAM:
 *                      it has no message boundaries, so we add our own ('\n').
 *
 * No Node-only imports: DataView and TextDecoder exist in Node 18+ and in browsers.
 */
import { patternId, patternName } from './patterns.js';

export const MAGIC = 0x4c53; // ASCII "LS"
export const VERSION = 1;
export const PACKET_SIZE = 28;
export const NO_SONG = 255;

export const FLAG = Object.freeze({
  PULSE: 0x01,    // flash on arrival, then decay to the resting glow; otherwise a hold/fade
  BLACKOUT: 0x02, // everything off (fades out over fadeMs)
  REDUCED: 0x04,  // conductor is in "Reduce flashing" mode
  MANUAL: 0x08,   // fired from a live pad, not from the song timeline
});

/** Byte layout of a v1 cue packet. Also used for the README table and the UI packet log. */
export const PACKET_LAYOUT = Object.freeze([
  { offset: 0, size: 2, name: 'magic', type: 'uint16', desc: '0x4C53 = ASCII "LS". Anything else is dropped.' },
  { offset: 2, size: 1, name: 'version', type: 'uint8', desc: 'Protocol version, currently 1.' },
  { offset: 3, size: 1, name: 'flags', type: 'uint8', desc: 'bit0 PULSE, bit1 BLACKOUT, bit2 REDUCED, bit3 MANUAL.' },
  { offset: 4, size: 4, name: 'seq', type: 'uint32', desc: 'Cue sequence number, +1 per cue. A jump means lost packets.' },
  { offset: 8, size: 8, name: 'sentAt', type: 'float64', desc: 'Conductor send time, ms since Unix epoch (sub-ms precision).' },
  { offset: 16, size: 3, name: 'color', type: 'rgb8', desc: 'Red, green, blue, 0-255 each.' },
  { offset: 19, size: 1, name: 'pattern', type: 'uint8', desc: 'Pattern id: 0 ALL ... 8 HEARTBEAT.' },
  { offset: 20, size: 2, name: 'param', type: 'uint16', desc: 'Pattern parameter, e.g. sweep time in ms. 0 = default.' },
  { offset: 22, size: 1, name: 'intensity', type: 'uint8', desc: 'Brightness 0-255.' },
  { offset: 23, size: 1, name: 'song', type: 'uint8', desc: 'Setlist index, 255 = none.' },
  { offset: 24, size: 2, name: 'fadeMs', type: 'uint16', desc: 'Fade or decay time in ms.' },
  { offset: 26, size: 2, name: 'beat', type: 'uint16', desc: 'Beat counter (wraps at 65536). Drives alternating patterns.' },
]);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** High-resolution wall-clock time in ms. All processes run on one machine, so they share this clock. */
export function nowMs() {
  return performance.timeOrigin + performance.now();
}

const clampInt = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v) || 0)));

export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) throw new RangeError(`bad colour ${JSON.stringify(hex)}, expected #rrggbb`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map((v) => clampInt(v, 0, 255).toString(16).padStart(2, '0')).join('');
}

/** "4c 53 01 01 ..." for the packet log. */
export function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
}

/**
 * Put a cue into canonical form: the exact values a receiver will see after a
 * round trip through the binary packet. Both the UDP and TCP paths use this, so
 * a cue means the same thing whichever transport carried it.
 */
export function normalizeCue(c) {
  return {
    seq: Number(c.seq) >>> 0,
    sentAt: Number(c.sentAt) || 0,
    flags: clampInt(c.flags, 0, 255),
    color: rgbToHex(...hexToRgb(c.color)),
    pattern: patternName(patternId(c.pattern ?? 0)),
    param: clampInt(c.param, 0, 65535),
    intensity: clampInt((c.intensity ?? 1) * 255, 0, 255) / 255,
    song: c.song == null ? NO_SONG : clampInt(c.song, 0, 255),
    fadeMs: clampInt(c.fadeMs, 0, 65535),
    beat: (Number(c.beat) || 0) & 0xffff,
  };
}

// ---------------------------------------------------------------------------
// UDP: binary cue packet
// ---------------------------------------------------------------------------

/**
 * Encode a cue into a 28-byte packet. DataView writes big-endian by default,
 * which is the standard "network byte order".
 * @param {object} cue  { seq, sentAt, flags, color '#rrggbb', pattern, param, intensity 0..1, song, fadeMs, beat }
 * @param {Uint8Array} [out] optional 28-byte buffer to reuse (a Node Buffer works too)
 */
export function encodeCue(cue, out = new Uint8Array(PACKET_SIZE)) {
  if (out.byteLength < PACKET_SIZE) throw new RangeError('output buffer too small');
  const c = normalizeCue(cue);
  const dv = new DataView(out.buffer, out.byteOffset, PACKET_SIZE);
  const [r, g, b] = hexToRgb(c.color);
  dv.setUint16(0, MAGIC);
  dv.setUint8(2, VERSION);
  dv.setUint8(3, c.flags);
  dv.setUint32(4, c.seq);
  dv.setFloat64(8, c.sentAt);
  dv.setUint8(16, r);
  dv.setUint8(17, g);
  dv.setUint8(18, b);
  dv.setUint8(19, patternId(c.pattern));
  dv.setUint16(20, c.param);
  dv.setUint8(22, Math.round(c.intensity * 255));
  dv.setUint8(23, c.song);
  dv.setUint16(24, c.fadeMs);
  dv.setUint16(26, c.beat);
  return out;
}

/**
 * Decode a packet. Never throws: a UDP port can receive anything, so bad input
 * is reported, not trusted.
 * @returns {{ok: true, cue: object} | {ok: false, error: string}}
 */
export function decodeCue(bytes) {
  if (!bytes || bytes.byteLength !== PACKET_SIZE) {
    return { ok: false, error: `bad length ${bytes ? bytes.byteLength : 0}, expected ${PACKET_SIZE}` };
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, PACKET_SIZE);
  const magic = dv.getUint16(0);
  if (magic !== MAGIC) return { ok: false, error: `bad magic 0x${magic.toString(16)}` };
  const version = dv.getUint8(2);
  if (version !== VERSION) return { ok: false, error: `unsupported version ${version}` };
  const pid = dv.getUint8(19);
  let pattern;
  try { pattern = patternName(pid); } catch { return { ok: false, error: `unknown pattern id ${pid}` }; }
  return {
    ok: true,
    cue: {
      seq: dv.getUint32(4),
      sentAt: dv.getFloat64(8),
      flags: dv.getUint8(3),
      color: rgbToHex(dv.getUint8(16), dv.getUint8(17), dv.getUint8(18)),
      pattern,
      param: dv.getUint16(20),
      intensity: dv.getUint8(22) / 255,
      song: dv.getUint8(23),
      fadeMs: dv.getUint16(24),
      beat: dv.getUint16(26),
    },
  };
}

// ---------------------------------------------------------------------------
// TCP: JSON lines
// ---------------------------------------------------------------------------

/** Control message types. G = gateway, C = conductor. */
export const MSG = Object.freeze({
  JOIN: 'JOIN',           // G->C  { sectionId, tier, seats, name }
  WELCOME: 'WELCOME',     // C->G  { sectionId, udpPort, config }
  READY: 'READY',         // G->C  { sectionId, udpPort }   UDP socket is bound and listening
  BIND_FAIL: 'BIND_FAIL', // G->C  { sectionId, udpPort, error }
  PING: 'PING',           // C->G  { id, ts }   heartbeat
  PONG: 'PONG',           // G->C  { id, ts }
  CUE: 'CUE',             // C->G  cue fields (only when cue transport = TCP)
  SONG: 'SONG',           // C->G  { index, title, colors }
  CONFIG: 'CONFIG',       // C->G  { reduceFlashing, ... }
  FLASH: 'FLASH',         // G->C  { seq, via, lateMs, lit, gap }  report of a cue the gateway applied
  STATS: 'STATS',         // G->C  periodic counters
  ERROR: 'ERROR',
  BYE: 'BYE',
});

export function encodeLine(msg) {
  return JSON.stringify(msg) + '\n';
}

/** A cue as a TCP JSON-lines message (only used when cue transport = TCP). */
export function cueToMessage(cue) {
  return { t: MSG.CUE, ...normalizeCue(cue) };
}

/**
 * Splits a TCP byte stream into JSON messages.
 * TCP may deliver half a message, or three messages glued together, in one
 * 'data' event. We buffer until we see '\n'. TextDecoder in stream mode also
 * handles a multi-byte UTF-8 character that is split across two chunks.
 */
export class LineFramer {
  constructor({ maxLineBytes = 64 * 1024 } = {}) {
    this.buf = '';
    this.decoder = new TextDecoder('utf-8');
    this.maxLineBytes = maxLineBytes;
  }

  /** @returns {Array<object>} complete messages; malformed lines come back as { t: '__INVALID__', error } */
  push(chunk) {
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    const parts = this.buf.split('\n');
    this.buf = parts.pop(); // last piece is incomplete (or '')
    if (this.buf.length > this.maxLineBytes) {
      this.buf = '';
      throw new RangeError(`line longer than ${this.maxLineBytes} bytes without a newline`);
    }
    const out = [];
    for (const raw of parts) {
      const line = raw.trim(); // also strips '\r' from "\r\n"
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        out.push(msg && typeof msg === 'object' ? msg : { t: '__INVALID__', error: 'not an object' });
      } catch (e) {
        out.push({ t: '__INVALID__', error: e.message, raw: line.slice(0, 120) });
      }
    }
    return out;
  }
}
