/**
 * Simulated network conditions. Everything runs on localhost, and the loopback
 * interface never drops or delays packets, so loss and latency are SIMULATED
 * here, at the conductor, just before the real socket call:
 *
 *   UDP loss  -> the datagram is simply not sent (udp.send is skipped).
 *   TCP loss  -> the segment "needs a retransmission": we wait a retransmission
 *                timeout (RTO) of 200 ms, doubling on every retry, before the
 *                real socket.write. TCP delivers bytes IN ORDER, so every later
 *                cue to that gateway waits behind it (head-of-line blocking).
 *   latency   -> base one-way delay plus random jitter, for both transports.
 *
 * The real kernel TCP retransmits on its own; we model its timing at the
 * application level because a real loss never happens on loopback.
 */

export const MAX_LOSS_PCT = 50;
export const RTO_INITIAL_MS = 200;
export const RTO_MAX_MS = 6400;
export const MAX_RETRIES = 8;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class NetSim {
  /**
   * @param {object} o
   * @param {number} [o.lossPct]   0-50
   * @param {number} [o.latencyMs] base one-way delay
   * @param {number} [o.jitterMs]  extra random delay, uniform 0..jitterMs
   * @param {number} [o.seed]      fixed seed = reproducible runs (used by test.js)
   */
  constructor({ lossPct = 0, latencyMs = 0, jitterMs = 0, seed } = {}) {
    this.rand = mulberry32(seed ?? (Date.now() ^ (Math.random() * 2 ** 32)));
    this.set({ lossPct, latencyMs, jitterMs });
  }

  set({ lossPct, latencyMs, jitterMs } = {}) {
    if (lossPct !== undefined) this.lossPct = Math.min(MAX_LOSS_PCT, Math.max(0, Number(lossPct) || 0));
    if (latencyMs !== undefined) this.latencyMs = Math.min(2000, Math.max(0, Number(latencyMs) || 0));
    if (jitterMs !== undefined) this.jitterMs = Math.min(2000, Math.max(0, Number(jitterMs) || 0));
    return this.get();
  }

  get() {
    return { lossPct: this.lossPct, latencyMs: this.latencyMs, jitterMs: this.jitterMs };
  }

  /** One-way delay for one packet (ms). */
  delay() {
    return this.latencyMs + (this.jitterMs ? this.rand() * this.jitterMs : 0);
  }

  /** UDP: is this datagram lost? */
  udpLost() {
    return this.lossPct > 0 && this.rand() * 100 < this.lossPct;
  }

  /**
   * TCP: how long until this segment finally gets through?
   * Each attempt is lost with probability lossPct; each loss costs one RTO,
   * and the RTO doubles every retry (exponential backoff).
   * @returns {{retries: number, retransmitDelayMs: number}}
   */
  tcpRetransmit() {
    let retries = 0;
    let rto = RTO_INITIAL_MS;
    let wait = 0;
    while (retries < MAX_RETRIES && this.lossPct > 0 && this.rand() * 100 < this.lossPct) {
      wait += rto;
      rto = Math.min(rto * 2, RTO_MAX_MS);
      retries++;
    }
    return { retries, retransmitDelayMs: wait };
  }
}

/**
 * Per-gateway TCP delivery clock: a segment cannot be handed to the receiving
 * application before the one in front of it (in-order delivery).
 * @returns {number} the absolute time (ms) the bytes reach the gateway app
 */
export function inOrderDeliveryTime(state, arrivalAt) {
  const at = Math.max(arrivalAt, state.lastDeliverAt || 0);
  state.lastDeliverAt = at;
  return at;
}
