/**
 * Demo mode: a scripted ~90 second scenario that shows the whole point of the
 * project, with captions, and measures each phase:
 *   1. MIC Drop, cues over UDP, 0% loss   -> everyone pulses together
 *   2. UDP, 30% loss (simulated)          -> dark patches, but the rest stay in rhythm
 *   3. TCP, 30% loss (simulated)          -> nothing lost, but sections drift out of rhythm
 *   then a summary card with the measured numbers.
 * Each phase cycles green -> red -> golden yellow (MIC Drop's colours).
 */
import { EventEmitter } from 'node:events';
import { songTimeline } from './setlist.js';
import { nowMs } from './protocol.js';

const SONG_ID = 'mic-drop-remix';
const INTRO_S = 6;
const PHASE_S = 24;
const COLOR_STEP_S = 8;
const COLORS = [['green', 'Green'], ['red', 'Red'], ['golden', 'Golden yellow']];

export const DEMO_PHASES = Object.freeze([
  {
    id: 'udp0', transport: 'udp', lossPct: 0, title: 'UDP, 0% loss',
    caption: 'Each beat is one 28-byte UDP datagram to each of the {n} gateways. Every section pulses together.',
  },
  {
    id: 'udp30', transport: 'udp', lossPct: 30, title: 'UDP, 30% loss (simulated)',
    caption: 'Lost datagrams are never resent, so those sections skip a beat and stay dim. Every pulse that does arrive is on time: the crowd stays in rhythm.',
  },
  {
    id: 'tcp30', transport: 'tcp', lossPct: 30, title: 'TCP, 30% loss (simulated)',
    caption: 'Nothing is lost, but each lost segment waits for a retransmission (200 ms, 400 ms …) and later cues queue behind it. Watch sections pulse late, out of rhythm.',
  },
]);
export const DEMO_LENGTH_S = INTRO_S + DEMO_PHASES.length * PHASE_S;

export class DemoRunner extends EventEmitter {
  /** @param {object} [o] { timeScale } 1 = real time; tests use e.g. 0.01 to run the script 100x faster */
  constructor(conductor, player, { timeScale = 1 } = {}) {
    super();
    this.c = conductor;
    this.p = player;
    this.timeScale = timeScale;
    this.timers = [];
    this.running = false;
    this.last = { status: 'idle' };
  }

  state() { return this.last; }

  emitState(extra) {
    // computed fields last, so a copied older state can never overwrite them (bug found in M6: stale "elapsed")
    this.last = { ...extra, status: this.running ? 'running' : 'idle', length: DEMO_LENGTH_S, elapsed: this.running ? (Date.now() - this.t0) / 1000 / this.timeScale : 0 };
    this.emit('demo', this.last);
  }

  /** Run fn at `sec` seconds after the demo STARTED (absolute), wherever at() is called from. */
  at(sec, fn) {
    // Bug found in M6: this used to be "sec from now", so a step scheduled from inside a phase
    // callback ran twice as late (phase 2's loss was switched on in the middle of phase 3).
    const delay = Math.max(0, this.t0 + sec * 1000 * this.timeScale - Date.now());
    this.timers.push(setTimeout(() => { if (this.running) fn(); }, delay));
  }

  start() {
    if (this.running) return this.last;
    const index = this.p.show.songs.findIndex((s) => s.id === SONG_ID);
    const song = this.p.show.songs[index];
    if (!song) throw new Error('The demo needs "MIC Drop (Steve Aoki remix)" in the setlist.');
    if (!song.bpm) throw new Error('The demo needs a BPM for MIC Drop (about 170). Set it in Edit song.');
    // a pulsing part of the song to start from (first cue that pulses on the beat)
    const pulseCue = songTimeline(song).cues.find((q) => q.pulse) || songTimeline(song).cues[0];

    this.saved = { transport: this.c.transport, net: this.c.net.get() };
    this.results = [];
    this.running = true;
    this.t0 = Date.now();

    this.c.setTransport('udp');
    this.c.setNet({ lossPct: 0, latencyMs: 0, jitterMs: 0 });
    this.p.flash(false);
    this.p.load(index, { play: false });
    this.p.seek(pulseCue.at);
    this.p.setOverride({ color: 'green', pattern: 'ALL', pulse: true, blackout: false });
    this.p.play();
    this.emitState({
      step: 'intro', phase: -1, title: 'Demo: MIC Drop at about 170 BPM',
      caption: `${this.c.stadium.totals.seats.toLocaleString('en')} lightsticks, ${this.c.stadium.sections.length} gateways. Pulses run at half-time (85 per minute) for flash safety. The conductor sends one cue per beat; each gateway reports back over TCP.`,
    });

    DEMO_PHASES.forEach((ph, i) => {
      const start = INTRO_S + i * PHASE_S;
      this.at(start, () => {
        if (i > 0) this.capture(i - 1);
        // Switch transport with NO loss first and send one resync cue: every gateway sees an
        // up-to-date sequence number, so a UDP loss left over from the previous phase is not
        // reported as a "gap" in this one (same trick as test.js's warm-up cue).
        this.c.setTransport(ph.transport);
        this.c.setNet({ lossPct: 0, latencyMs: 0, jitterMs: 0 });
        this.p.setOverride({ color: COLORS[0][0], pattern: 'ALL', pulse: true });
        this.at(start + 0.25, () => {
          this.c.metrics.reset();
          this.c.setNet({ lossPct: ph.lossPct });
        });
        this.emitState({ step: ph.id, phase: i, title: `${i + 1}/${DEMO_PHASES.length} · ${ph.title}`, caption: ph.caption.replace('{n}', this.c.stadium.sections.length), color: COLORS[0][1] });
      });
      COLORS.slice(1).forEach(([key, name], k) => {
        this.at(start + (k + 1) * COLOR_STEP_S, () => {
          this.p.setOverride({ color: key });
          this.emitState({ ...this.last, color: name });
        });
      });
    });
    this.at(DEMO_LENGTH_S, () => {
      this.capture(DEMO_PHASES.length - 1);
      this.finish('done');
    });
    return this.last;
  }

  /** Measure the phase that is ending. */
  capture(i) {
    const ph = DEMO_PHASES[i];
    const m = this.c.metrics;
    const t = m.totals;
    const late = m.lateStats();
    const s = m.settledStats(nowMs(), 400);
    this.results[i] = {
      id: ph.id, title: ph.title, transport: ph.transport, lossPct: ph.lossPct, cues: s.cues, deliveries: s.deliveries,
      onTimePct: s.onTimePct, latePct: s.latePct, missedPct: s.missedPct, waitingPct: s.waitingPct,
      p95: late.p95, maxLate: late.max, gaps: t.gaps, retransmits: t.retransmits,
      bytesPerCue: ph.transport === 'udp' ? 28 : (t.tcpCueMsgs ? Math.round(t.tcpCueBytes / t.tcpCueMsgs) : 0),
    };
  }

  finish(status) {
    this.timers.forEach(clearTimeout);
    this.timers = [];
    const wasRunning = this.running;
    this.running = false;
    if (wasRunning) {
      this.p.clearOverride();
      this.p.stop(); // back to the red house look
      this.c.setTransport(this.saved.transport);
      this.c.setNet(this.saved.net);
    }
    this.emitState({ step: status, phase: -1, results: status === 'done' ? this.results : null });
  }

  stop() {
    if (!this.running) return this.last;
    this.finish('stopped');
    return this.last;
  }
}
