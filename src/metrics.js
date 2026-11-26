/**
 * Delivery metrics, kept by the conductor.
 *
 * For every cue and every gateway that should get it, the outcome is one of:
 *   on time  - applied at most ON_TIME_MS after the conductor fired it
 *   late     - applied, but later than that (out of rhythm)
 *   missed   - never applied within MISS_DEADLINE_MS (a lost UDP datagram, or
 *              a gateway that was offline)
 * Gateways report each cue they apply over TCP (FLASH messages). Lateness is
 * measured by the gateway as (receive time - sentAt in the packet). That only
 * works because every process here shares one machine's clock.
 */

export const ON_TIME_MS = 80;
export const MISS_DEADLINE_MS = 4000;
const HISTORY = 20;          // recent outcomes kept per section (for health colour)
const RECENT_CUES = 160;     // per-cue summaries kept for charts
const MAX_SAMPLES = 200_000; // lateness samples kept for percentiles
const KEEP_ENTRY_MS = 120_000; // forget a cue's bookkeeping after 2 minutes at the latest

export const CAUSE = Object.freeze({
  UDP_DROP: 'udp-drop',             // simulated: datagram not sent
  TCP_RETRANSMIT: 'tcp-retransmit', // simulated: this cue's segment was lost and resent
  TCP_HOL: 'tcp-hol',               // waited behind an earlier retransmitted cue
  LATENCY: 'latency',               // simulated latency / jitter
  OFFLINE: 'offline',               // gateway not connected (heartbeat timeout / closed)
  REORDER: 'reorder',               // UDP datagram arrived after a newer one (dropped as stale)
  UNEXPLAINED: 'unexplained',       // sent, gateway online, never arrived: a REAL loss (e.g. buffer overflow)
});

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/** Counters in 100 ms buckets so we can report "per second" rates. */
class RateMeter {
  constructor(fields) {
    this.fields = fields;
    this.buckets = Array.from({ length: 10 }, () => ({ slot: -1 }));
  }

  bump(now, field, n = 1) {
    const slot = Math.floor(now / 100);
    const b = this.buckets[slot % 10];
    if (b.slot !== slot) {
      b.slot = slot;
      for (const f of this.fields) b[f] = 0;
    }
    b[field] += n;
  }

  perSecond(now) {
    const slot = Math.floor(now / 100);
    const out = Object.fromEntries(this.fields.map((f) => [f, 0]));
    for (const b of this.buckets) if (b.slot > slot - 10 && b.slot <= slot) for (const f of this.fields) out[f] += b[f];
    return out;
  }
}

export class Metrics {
  constructor(sections, { onTimeMs = ON_TIME_MS, deadlineMs = MISS_DEADLINE_MS } = {}) {
    this.sections = sections.map((s) => ({ id: s.id, code: s.code, name: s.name, tier: s.tier, seats: s.seats }));
    this.onTimeMs = onTimeMs;
    this.deadlineMs = deadlineMs;
    this.rates = new RateMeter(['udpPackets', 'udpBytes', 'udpDropped', 'tcpCueBytes', 'tcpCtrlBytes', 'tcpCueMsgs', 'retransmits', 'reports']);
    this.status = this.sections.map(() => ({ state: 'offline', cause: CAUSE.OFFLINE, rttMs: null, since: Date.now() }));
    this.reset();
  }

  /** Clear counters (keeps gateway connection status). */
  reset() {
    const n = this.sections.length;
    this.cues = new Map();
    this.recent = [];
    this.lateSamples = [];
    this.recentLate = []; // last ~1000 lateness values, for live percentiles
    this.sec = {
      onTime: new Uint32Array(n), late: new Uint32Array(n), missed: new Uint32Array(n),
      gaps: new Uint32Array(n), stale: new Uint32Array(n), limited: new Uint32Array(n),
      lateSum: new Float64Array(n), lastLate: new Float64Array(n), lastSeq: new Float64Array(n).fill(-1),
      history: Array.from({ length: n }, () => []), cause: Array(n).fill(null), lit: new Uint32Array(n),
    };
    this.totals = {
      cues: 0, expected: 0, onTime: 0, late: 0, missed: 0,
      udpPackets: 0, udpBytes: 0, udpDropped: 0, tcpCueBytes: 0, tcpCtrlBytes: 0, tcpCueMsgs: 0, retransmits: 0,
      gaps: 0, stale: 0, limitedAtConductor: 0, limitedAtGateways: 0,
    };
    this.startedAt = Date.now();
  }

  setStatus(id, state, extra = {}) {
    const s = this.status[id];
    if (!s) return;
    if (s.state !== state) s.since = Date.now();
    s.state = state;
    Object.assign(s, extra);
  }

  // ---- traffic counters --------------------------------------------------------
  countUdp(now, { sent, bytes = 0 }) {
    if (sent) {
      this.totals.udpPackets++; this.totals.udpBytes += bytes;
      this.rates.bump(now, 'udpPackets'); this.rates.bump(now, 'udpBytes', bytes);
    } else {
      this.totals.udpDropped++; this.rates.bump(now, 'udpDropped');
    }
  }

  countTcp(now, { bytes, cue = false, retries = 0 }) {
    if (cue) {
      this.totals.tcpCueBytes += bytes; this.totals.tcpCueMsgs++;
      this.rates.bump(now, 'tcpCueBytes', bytes); this.rates.bump(now, 'tcpCueMsgs');
    } else {
      this.totals.tcpCtrlBytes += bytes; this.rates.bump(now, 'tcpCtrlBytes', bytes);
    }
    if (retries) { this.totals.retransmits += retries; this.rates.bump(now, 'retransmits', retries); }
  }

  // ---- per cue ---------------------------------------------------------------
  cueSent(cue, transport, expectedIds) {
    const entry = {
      seq: cue.seq, sentAt: cue.sentAt, transport, expected: new Set(expectedIds),
      got: new Map(), causes: new Map(), missed: new Set(), finalized: false,
      summary: { seq: cue.seq, t: cue.sentAt, transport, color: cue.color, n: expectedIds.length, onTime: 0, late: 0, missed: 0 },
    };
    this.cues.set(cue.seq, entry);
    this.recent.push(entry.summary);
    if (this.recent.length > RECENT_CUES) this.recent.shift();
    this.totals.cues++;
    this.totals.expected += expectedIds.length;
    return entry;
  }

  /** The conductor knows why a delivery will be missing or late (it simulated it). */
  noteCause(seq, id, cause) {
    const e = this.cues.get(seq);
    if (e) e.causes.set(id, cause);
  }

  /** A gateway reported that it applied cue `seq`. */
  delivered(id, seq, lateMs, { gap = 0, lit = 0, limited = false } = {}) {
    if (!this.sections[id]) return null;
    const S = this.sec;
    this.rates.bump(Date.now(), 'reports');
    if (gap > 0) { S.gaps[id] += gap; this.totals.gaps += gap; }
    if (limited) { S.limited[id]++; this.totals.limitedAtGateways++; }
    S.lit[id] = lit;
    S.lastSeq[id] = seq;
    const e = this.cues.get(seq);
    if (!e || !e.expected.has(id) || e.got.has(id)) return null; // unknown, unexpected or duplicate
    e.got.set(id, lateMs);
    let outcome;
    if (e.missed.has(id)) {
      // It was already counted as missed at the deadline, and has now arrived very late (TCP).
      e.missed.delete(id);
      S.missed[id]--; this.totals.missed--; e.summary.missed--;
      outcome = 'late';
    } else {
      outcome = lateMs <= this.onTimeMs ? 'onTime' : 'late';
    }
    if (outcome === 'onTime') { S.onTime[id]++; this.totals.onTime++; e.summary.onTime++; } else {
      S.late[id]++; this.totals.late++; e.summary.late++;
      S.cause[id] = e.causes.get(id) || CAUSE.LATENCY;
    }
    S.lateSum[id] += lateMs;
    S.lastLate[id] = lateMs;
    this.pushHistory(id, outcome === 'onTime' ? 0 : 1);
    if (this.lateSamples.length < MAX_SAMPLES) this.lateSamples.push(lateMs);
    this.recentLate.push(lateMs);
    if (this.recentLate.length > 1000) this.recentLate.shift();
    return { outcome, cause: outcome === 'late' ? S.cause[id] : null };
  }

  staleDropped(id) {
    if (this.sec.stale[id] === undefined) return;
    this.sec.stale[id]++;
    this.totals.stale++;
  }

  pushHistory(id, code) {
    const h = this.sec.history[id];
    h.push(code);
    if (h.length > HISTORY) h.shift();
  }

  /** Mark deliveries that never arrived as missed (UDP after 4 s; TCP only if the gateway disconnected). Call regularly. */
  sweep(now) {
    for (const [seq, e] of this.cues) {
      const age = now - e.sentAt;
      if (!e.finalized && age > this.deadlineMs) {
        // TCP delivers everything while the connection is up: an undelivered TCP cue to a
        // connected gateway is still on its way (stuck behind retransmissions), not missed.
        if (e.transport === 'tcp' && age < KEEP_ENTRY_MS && [...e.expected].some((id) => !e.got.has(id) && this.status[id]?.state === 'ready')) continue;
        for (const id of e.expected) {
          if (e.got.has(id)) continue;
          e.missed.add(id);
          this.sec.missed[id]++; this.totals.missed++; e.summary.missed++;
          this.sec.cause[id] = e.causes.get(id) || (this.status[id]?.state === 'ready' ? CAUSE.UNEXPLAINED : CAUSE.OFFLINE);
          this.pushHistory(id, 2);
        }
        e.finalized = true;
      }
      // Keep the entry until every gateway has answered: a TCP cue stuck behind several
      // retransmissions (200+400+...+6400 ms) can arrive 20+ s late and must still count as late.
      if (e.finalized && (e.got.size === e.expected.size || age > KEEP_ENTRY_MS)) this.cues.delete(seq);
    }
  }

  /**
   * Outcome counts "as of now", for a phase that just ended (demo summary):
   *  - cues sent in the last settleMs are left out (they belong to the boundary),
   *  - an older UDP delivery that has not arrived is missed (UDP never retries),
   *  - an older TCP delivery that has not arrived is still waiting (TCP keeps retrying).
   */
  settledStats(now, settleMs = 400) {
    let { cues, onTime, late, missed } = this.totals;
    let waiting = 0;
    for (const e of this.cues.values()) {
      const age = now - e.sentAt;
      if (age < settleMs) {
        cues--;
        for (const id of e.got.keys()) { if (e.got.get(id) <= this.onTimeMs) onTime--; else late--; }
        continue;
      }
      if (e.finalized) continue;
      const missing = e.expected.size - e.got.size;
      if (e.transport === 'udp') missed += missing; else waiting += missing;
    }
    const all = onTime + late + missed + waiting;
    const p = (v) => (all ? (100 * v) / all : 0);
    return { cues, deliveries: all, onTime, late, missed, waiting, onTimePct: p(onTime), latePct: p(late), missedPct: p(missed), waitingPct: p(waiting) };
  }

  /** Deliveries still in flight (neither reported nor past the deadline). */
  pending() {
    let p = 0;
    for (const e of this.cues.values()) if (!e.finalized) p += e.expected.size - e.got.size;
    return p;
  }

  lateStats() {
    const s = Float64Array.from(this.lateSamples).sort();
    const avg = s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0;
    return { n: s.length, avg, p50: percentile(s, 50), p95: percentile(s, 95), p99: percentile(s, 99), max: s.length ? s[s.length - 1] : 0, min: s.length ? s[0] : 0 };
  }

  /** Compact view for the browser and logs. */
  snapshot(now = Date.now()) {
    const S = this.sec;
    const sections = this.sections.map((sec, id) => {
      const h = S.history[id];
      const bad = h.filter((c) => c !== 0).length;
      const st = this.status[id];
      const delivered = S.onTime[id] + S.late[id];
      return {
        id, code: sec.code, state: st.state, rttMs: st.rttMs,
        onTime: S.onTime[id], late: S.late[id], missed: S.missed[id], gaps: S.gaps[id], stale: S.stale[id],
        limited: S.limited[id], lit: S.lit[id],
        avgLateMs: delivered ? +(S.lateSum[id] / delivered).toFixed(1) : null,
        lastLateMs: delivered ? +S.lastLate[id].toFixed(1) : null,
        health: st.state !== 'ready' ? 0 : h.length ? 1 - bad / h.length : 1,
        recent: h.join(''),
        cause: st.state !== 'ready' ? CAUSE.OFFLINE : S.cause[id],
      };
    });
    const t = this.totals;
    const done = t.onTime + t.late + t.missed;
    const rl = Float64Array.from(this.recentLate).sort();
    return {
      at: now,
      onTimeMs: this.onTimeMs,
      recentLate: { n: rl.length, p50: percentile(rl, 50), p95: percentile(rl, 95), max: rl.length ? rl[rl.length - 1] : 0 },
      totals: { ...t, pending: this.pending(), done,
        onTimePct: done ? (100 * t.onTime) / done : null,
        latePct: done ? (100 * t.late) / done : null,
        missedPct: done ? (100 * t.missed) / done : null },
      rates: this.rates.perSecond(now),
      gateways: {
        ready: this.status.filter((s) => s.state === 'ready').length,
        total: this.sections.length,
      },
      sections,
      recentCues: this.recent.slice(-60),
    };
  }
}
