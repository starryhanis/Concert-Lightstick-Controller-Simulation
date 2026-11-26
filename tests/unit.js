// Unit tests. Zero dependencies: node:assert plus a tiny runner.
// Run with: npm test   (or: node tests/unit.js)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  encodeCue, decodeCue, PACKET_SIZE, PACKET_LAYOUT, MAGIC, FLAG, LineFramer, encodeLine,
  cueToMessage, normalizeCue, toHex, nowMs,
} from '../src/protocol.js';
import { buildStadium, DEFAULTS } from '../src/stadium.js';
import { PATTERNS, seatOnset, patternId, pulseLevel, heartbeatLevel, restLevel, REDUCED_DEPTH } from '../src/patterns.js';
import { FlashLimiter, beatDivision, pulseRate, checkFlashTimes, MIN_FLASH_GAP_MS } from '../src/safety.js';
import { validateShow, validateLibrary, defaultTimeline, songTimeline, resolveColor, cueIndexAt } from '../src/setlist.js';
import { NetSim, inOrderDeliveryTime, RTO_INITIAL_MS } from '../src/netsim.js';
import { Metrics, CAUSE } from '../src/metrics.js';
import { parseArgs, parseRange } from '../src/cli.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const readJson = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));

// ---------------------------------------------------------------- protocol
const sampleCue = {
  seq: 4_000_000_001, sentAt: nowMs(), flags: FLAG.PULSE | FLAG.MANUAL, color: '#43A047',
  pattern: 'WAVE', param: 1400, intensity: 0.8, song: 11, fadeMs: 450, beat: 70001,
};

test('cue packet is exactly 28 bytes and starts with "LS" v1', () => {
  const p = encodeCue(sampleCue);
  assert.equal(p.byteLength, PACKET_SIZE);
  assert.equal(String.fromCharCode(p[0], p[1]), 'LS');
  assert.equal(p[2], 1);
});

test('encode -> decode round trip keeps every field', () => {
  const r = decodeCue(encodeCue(sampleCue));
  assert.equal(r.ok, true);
  assert.deepEqual(r.cue, normalizeCue(sampleCue));
  assert.equal(r.cue.sentAt, sampleCue.sentAt, 'float64 keeps sub-ms time exactly');
  assert.equal(r.cue.beat, 70001 & 0xffff, 'beat wraps at 16 bits');
  assert.equal(r.cue.color, '#43a047');
});

test('packet layout table covers all 28 bytes with no overlap', () => {
  let next = 0;
  for (const f of PACKET_LAYOUT) { assert.equal(f.offset, next, `field ${f.name}`); next += f.size; }
  assert.equal(next, PACKET_SIZE);
});

test('big-endian: seq 1 is 00 00 00 01 on the wire', () => {
  const p = encodeCue({ ...sampleCue, seq: 1 });
  assert.deepEqual([...p.subarray(4, 8)], [0, 0, 0, 1]);
  assert.equal(toHex(p.subarray(0, 2)), '4c 53');
});

test('decoder rejects wrong length, magic, version and pattern without throwing', () => {
  assert.equal(decodeCue(new Uint8Array(10)).ok, false);
  const p = encodeCue(sampleCue);
  const badMagic = p.slice(); badMagic[0] = 0;
  assert.match(decodeCue(badMagic).error, /magic/);
  const badVer = p.slice(); badVer[2] = 9;
  assert.match(decodeCue(badVer).error, /version/);
  const badPat = p.slice(); badPat[19] = 200;
  assert.match(decodeCue(badPat).error, /pattern/);
  assert.equal(MAGIC, 0x4c53);
});

test('works with a Node Buffer (what dgram gives us)', () => {
  const buf = Buffer.alloc(64);
  const view = buf.subarray(7, 7 + PACKET_SIZE); // unaligned offset on purpose
  encodeCue(sampleCue, view);
  assert.equal(decodeCue(view).ok, true);
});

test('UDP and TCP paths carry the same cue values', () => {
  const viaUdp = decodeCue(encodeCue(sampleCue)).cue;
  const { t, ...viaTcp } = JSON.parse(encodeLine(cueToMessage(sampleCue)));
  assert.equal(t, 'CUE');
  assert.deepEqual(viaTcp, viaUdp);
});

test('LineFramer: split messages, glued messages, CRLF, split UTF-8, junk', () => {
  const f = new LineFramer();
  const bytes = new TextEncoder().encode('{"t":"JOIN","name":"Sección 1"}\r\n{"t":"PING","id":1}\n{"t":"PO');
  // cut in the middle of the 2-byte "ó" to prove streaming UTF-8 decoding works
  const cut = bytes.indexOf(0xc3) + 1;
  assert.deepEqual(f.push(bytes.subarray(0, cut)), []);
  const out = f.push(bytes.subarray(cut));
  assert.deepEqual(out, [{ t: 'JOIN', name: 'Sección 1' }, { t: 'PING', id: 1 }]);
  const rest = f.push('NG","id":1}\nnot json\n\n');
  assert.deepEqual(rest[0], { t: 'PONG', id: 1 });
  assert.equal(rest[1].t, '__INVALID__');
  assert.equal(rest[1].raw, 'not json');
  assert.equal(rest.length, 2, 'empty lines are skipped');
  assert.throws(() => new LineFramer({ maxLineBytes: 10 }).push('x'.repeat(20)), /longer than/);
});

// ---------------------------------------------------------------- stadium
const S = buildStadium();

test('stadium: about 87,400 places in 60 sections, every seat in one section', () => {
  assert.equal(S.sections.length, DEFAULTS.sections);
  assert.ok(Math.abs(S.totals.seats - DEFAULTS.totalSeats) / DEFAULTS.totalSeats < 0.02, `total ${S.totals.seats}`);
  let covered = 0;
  for (const sec of S.sections) {
    assert.ok(sec.seats > 300, `${sec.code} has only ${sec.seats} seats`);
    for (let i = sec.start; i < sec.end; i++) assert.equal(S.seats.section[i], sec.id);
    covered += sec.seats;
  }
  assert.equal(covered, S.seats.count);
});

test('stadium: three tiers + floor, and tiers are concentric (lower < middle < upper)', () => {
  const avg = (t) => { let s = 0, n = 0; for (let i = 0; i < S.seats.count; i++) if (S.seats.tier[i] === t) { s += S.seats.dist[i]; n++; } return s / n; };
  assert.deepEqual(S.tiers.map((t) => t.name), ['floor', 'lower', 'middle', 'upper']);
  assert.ok(avg(0) < avg(1) && avg(1) < avg(2) && avg(2) < avg(3));
  assert.ok(Math.abs(S.totals.floor - DEFAULTS.floorSeats) / DEFAULTS.floorSeats < 0.05, `floor ${S.totals.floor}`);
});

test('stadium: nobody stands on the stage or a catwalk', () => {
  for (let i = 0; i < S.seats.count; i++) {
    const x = S.seats.x[i], y = S.seats.y[i];
    assert.ok(Math.hypot(x, y) > 9, 'seat on the centre stage');
    for (const c of S.geometry.catwalks) {
      const along = x * c.dir[0] + y * c.dir[1];
      const perp = Math.abs(x * c.dir[1] - y * c.dir[0]);
      assert.ok(!(along > 0 && along < c.length && perp < c.width / 2), `seat on catwalk ${c.name}`);
    }
  }
});

test('stadium: deterministic and configurable (40 and 90 sections, no floor)', () => {
  const again = buildStadium();
  assert.equal(again.seats.count, S.seats.count);
  assert.equal(again.seats.x[12345], S.seats.x[12345]);
  assert.equal(buildStadium({ sections: 40 }).sections.length, 40);
  assert.equal(buildStadium({ sections: 90 }).sections.length, 90);
  assert.equal(buildStadium({ sections: 999 }).sections.length, 90, 'clamped to 90');
  const noFloor = buildStadium({ floorSections: 0 });
  assert.equal(noFloor.totals.floor, 0);
  assert.equal(noFloor.sections.length, 60);
});

test('stadium: every section has an outline polygon that contains its centre', () => {
  // ray-casting point-in-polygon
  const inside = ([px, py], poly) => {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i]; const [xj, yj] = poly[j];
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  for (const sec of S.sections) {
    assert.ok(sec.outline.length >= 3, `${sec.code} outline`);
    // a seat in the middle of the section's index range is inside its outline
    const mid = sec.start + (sec.seats >> 1);
    assert.ok(inside([S.seats.x[mid], S.seats.y[mid]], sec.outline), `${sec.code}: seat not inside outline`);
  }
});

test('classic mode: 200 lightsticks, each its own section (one gateway per stick)', () => {
  const C = buildStadium({ layout: 'classic' });
  assert.equal(C.sections.length, 200);
  assert.equal(C.seats.count, 200);
  assert.ok(C.sections.every((s, i) => s.seats === 1 && s.start === i && C.seats.section[i] === i));
  for (const name of PATTERNS) {
    const pid = patternId(name);
    for (let i = 0; i < C.seats.count; i++) {
      const d = seatOnset(pid, 0, 0, C.seats, i);
      assert.ok(d === -1 || (d >= 0 && d <= 3000), `${name} stick ${i}`);
    }
  }
  assert.equal(buildStadium({ layout: 'classic', sticks: 9999 }).sections.length, 400, 'clamped');
  assert.equal(buildStadium().opts.layout, 'stadium');
});

// ---------------------------------------------------------------- patterns
test('patterns: every pattern gives a valid onset for every seat', () => {
  for (const name of PATTERNS) {
    const pid = patternId(name);
    let lit = 0;
    for (let beat = 0; beat < 2; beat++) {
      for (let i = 0; i < S.seats.count; i += 7) {
        const d = seatOnset(pid, 0, beat, S.seats, i);
        assert.ok(d === -1 || (d >= 0 && d <= 3000), `${name} seat ${i}: ${d}`);
        if (d >= 0) lit++;
      }
    }
    assert.ok(lit > 0, `${name} lights nobody`);
  }
});

test('patterns: alternating patterns light each seat on exactly one of two beats', () => {
  for (const name of ['SPLIT', 'CHECKER']) {
    const pid = patternId(name);
    for (let i = 0; i < S.seats.count; i += 11) {
      const a = seatOnset(pid, 0, 0, S.seats, i) >= 0;
      const b = seatOnset(pid, 0, 1, S.seats, i) >= 0;
      assert.notEqual(a, b, `${name} seat ${i}`);
    }
  }
});

test('patterns: WAVE goes clockwise, RIPPLE goes outward', () => {
  const sec = S.sections;
  const l01 = sec.find((s) => s.code === 'L01'), l10 = sec.find((s) => s.code === 'L10');
  const wave = patternId('WAVE'), ripple = patternId('RIPPLE');
  assert.ok(seatOnset(wave, 0, 0, S.seats, l01.start) < seatOnset(wave, 0, 0, S.seats, l10.start));
  const floorSeat = sec[0].start, upperSeat = sec[sec.length - 1].start;
  assert.ok(seatOnset(ripple, 0, 0, S.seats, floorSeat) < seatOnset(ripple, 0, 0, S.seats, upperSeat));
});

test('envelopes: smooth rise (no hard edge), decay to resting glow', () => {
  assert.ok(pulseLevel(0, 1, 450) < 0.4, 'starts near resting level');
  assert.ok(pulseLevel(30, 1, 450) > 0.4 && pulseLevel(30, 1, 450) < 1, 'half-way up');
  assert.ok(Math.abs(pulseLevel(60, 1, 450) - 1) < 1e-9, 'peak at end of attack');
  assert.ok(pulseLevel(2000, 1, 450) - restLevel(1) < 0.01, 'back to rest');
  // reduced flashing: dip stays below the WCAG 10% luminance threshold... and above 0.8
  const lo = restLevel(1, REDUCED_DEPTH);
  assert.ok(1 - lo < 0.13 && lo > 0.8);
  assert.ok(heartbeatLevel(400, 1, 300, 360, true) > heartbeatLevel(400, 1, 300, 360, false));
});

// ---------------------------------------------------------------- safety
test('limiter: a burst of 10 cues in 50 ms gives at most 1 flash', () => {
  const lim = new FlashLimiter();
  let ok = 0;
  for (let t = 0; t < 50; t += 5) if (lim.allow(1000 + t)) ok++;
  assert.equal(ok, 1);
});

test('limiter: never more than 3 flashes in any 1 s window', () => {
  const lim = new FlashLimiter();
  const flashes = [];
  for (let t = 0; t < 10_000; t += 37) if (lim.allow(t)) flashes.push(t);
  const r = checkFlashTimes(flashes);
  assert.ok(r.ok, `worst window had ${r.worst}`);
  assert.equal(r.worst, 3);
});

test('beat division: MIC Drop ~170 BPM pulses at half-time (85), never over 3/s', () => {
  assert.equal(beatDivision(170), 2);
  assert.ok(pulseRate(170, beatDivision(170)) <= 3);
  assert.equal(beatDivision(100), 1);
  assert.equal(beatDivision(200), 2, 'FIRE double-time feel');
  // 190 BPM = 316 ms per beat, under the 334 ms minimum, so even half-time OFF must divide
  assert.equal(beatDivision(190, { halfTime: false }), 2);
});

test('beat division: hard limit beats the half-time toggle; unknown BPM = no pulses', () => {
  // 240 BPM = 250 ms per beat < 334 ms, so even with half-time OFF it must divide
  assert.ok(60000 / 240 * beatDivision(240, { halfTime: false }) >= MIN_FLASH_GAP_MS);
  assert.ok(pulseRate(240, beatDivision(240, { halfTime: false })) <= 3);
  assert.equal(beatDivision(null), 0);
  assert.ok(pulseRate(170, beatDivision(170, { reduceFlashing: true })) <= 1);
});

// ---------------------------------------------------------------- setlist
const show = readJson('../data/setlist.json');
const library = readJson('../data/library.json');

test('setlist: valid, 23 songs, 3 acts in order BTS / KOREA / ARIRANG', () => {
  const v = validateShow(show);
  assert.deepEqual(v.errors, []);
  assert.equal(show.songs.length, 23);
  assert.deepEqual(show.acts.map((a) => a.name), ['BTS', 'KOREA', 'ARIRANG']);
  assert.deepEqual(show.songs.map((s) => s.act), [1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3]);
});

test('setlist: unknown tempos stay empty (no invented BPM)', () => {
  const withBpm = show.songs.filter((s) => s.bpm != null).map((s) => `${s.title}=${s.bpm}`);
  assert.deepEqual(withBpm, ['MIC Drop (Steve Aoki remix)=170', 'FIRE (FYA mash-up)=100']);
});

test('setlist: pre-show is red and Hooligan opens red', () => {
  assert.equal(resolveColor(show.palette, show.show.preShow.color).hex, '#e53935');
  assert.equal(songTimeline(show.songs[0]).cues[0].color, 'red');
});

test('setlist: default timeline spreads colours evenly, in order', () => {
  const mic = show.songs.find((s) => s.id === 'mic-drop-remix');
  const tl = defaultTimeline(mic);
  const order = tl.cues.map((q) => q.color);
  assert.deepEqual([...new Set(order)], ['green', 'red', 'golden'], 'colours appear in listed order');
  const counts = order.reduce((m, c) => ((m[c] = (m[c] || 0) + 1), m), {});
  assert.ok(Math.max(...Object.values(counts)) - Math.min(...Object.values(counts)) <= 1, JSON.stringify(counts));
  const end = tl.sections.at(-1);
  assert.ok(Math.abs(end.start + end.dur - mic.durationSec) < 0.11, 'timeline ends at song end');
  assert.equal(cueIndexAt(tl, 0), 0);
  assert.equal(cueIndexAt(tl, mic.durationSec), tl.cues.length - 1);
});

test('setlist: validator catches bad data (and lyrics)', () => {
  const bad = structuredClone(show);
  bad.songs[0].bpm = 999;
  bad.songs[1].colors = ['not-a-colour'];
  bad.songs[2].colorSource = 'a friend said so';
  bad.songs[3].lyrics = 'no';
  bad.songs[4].id = bad.songs[5].id;
  const v = validateShow(bad);
  assert.equal(v.ok, false);
  for (const re of [/bpm/, /unknown colour/, /colorSource/, /lyrics/, /duplicate id/]) {
    assert.ok(v.errors.some((e) => re.test(e)), `expected an error matching ${re}`);
  }
});

test('library: valid, Dope has ~154 BPM, others empty, all unverified', () => {
  const v = validateLibrary(library, show.palette);
  assert.deepEqual(v.errors, []);
  assert.deepEqual(library.songs.map((s) => s.bpm), [154, null, null, null, null]);
  assert.ok(library.songs.every((s) => s.colorSource === 'unverified'));
});

// ---------------------------------------------------------------- network simulation
test('netsim: UDP loss rate matches the slider (seeded, reproducible)', () => {
  const sim = new NetSim({ lossPct: 30, seed: 1 });
  let lost = 0;
  for (let i = 0; i < 20000; i++) if (sim.udpLost()) lost++;
  assert.ok(Math.abs(lost / 20000 - 0.3) < 0.015, `lost ${lost}`);
  const a = new NetSim({ lossPct: 30, seed: 9 }), b = new NetSim({ lossPct: 30, seed: 9 });
  for (let i = 0; i < 100; i++) assert.equal(a.udpLost(), b.udpLost());
  assert.equal(new NetSim({ lossPct: 99 }).lossPct, 50, 'clamped to 50%');
});

test('netsim: TCP retransmission waits 200, 400, 800 ms ... (exponential backoff)', () => {
  assert.deepEqual(new NetSim({ lossPct: 0 }).tcpRetransmit(), { retries: 0, retransmitDelayMs: 0 });
  // expected wait after n losses: 200 + 400 + 800 + ... with each RTO capped at 6400 ms
  const expectedWait = (n) => Array.from({ length: n }, (_, i) => Math.min(RTO_INITIAL_MS * 2 ** i, 6400)).reduce((a, b) => a + b, 0);
  assert.equal(expectedWait(2), 600);
  assert.equal(expectedWait(7), 19000);
  const sim = new NetSim({ lossPct: 50, seed: 3 });
  const seen = new Set();
  for (let i = 0; i < 5000; i++) {
    const { retries, retransmitDelayMs } = sim.tcpRetransmit();
    assert.equal(retransmitDelayMs, expectedWait(retries), `${retries} retries`);
    seen.add(retries);
  }
  assert.ok(seen.has(0) && seen.has(1) && seen.has(3) && seen.has(7), [...seen].join(','));
});

test('netsim: in-order delivery = head-of-line blocking', () => {
  const st = {};
  assert.equal(inOrderDeliveryTime(st, 1000), 1000);
  assert.equal(inOrderDeliveryTime(st, 1600), 1600); // cue 2 was retransmitted (+600 ms)
  assert.equal(inOrderDeliveryTime(st, 1100), 1600); // cue 3 arrived fine but must wait behind cue 2
  assert.equal(inOrderDeliveryTime(st, 1700), 1700);
});

// ---------------------------------------------------------------- metrics
test('metrics: on time / late / missed, and a very late TCP cue is re-counted as late', () => {
  const m = new Metrics([{ id: 0, code: 'A' }, { id: 1, code: 'B' }, { id: 2, code: 'C' }], { onTimeMs: 80, deadlineMs: 4000 });
  m.cueSent({ seq: 1, sentAt: 0, color: '#ffffff' }, 'udp', [0, 1, 2]);
  m.noteCause(1, 2, CAUSE.UDP_DROP);
  assert.equal(m.delivered(0, 1, 5).outcome, 'onTime');
  assert.equal(m.delivered(1, 1, 300).outcome, 'late');
  assert.equal(m.delivered(1, 1, 300), null, 'duplicate report ignored');
  assert.equal(m.pending(), 1);
  m.sweep(4001);
  assert.deepEqual([m.totals.onTime, m.totals.late, m.totals.missed], [1, 1, 1]);
  assert.equal(m.snapshot().sections[2].cause, CAUSE.OFFLINE, 'never marked ready -> shown as offline');
  m.sweep(30000); // entry must survive: section 2 has not answered yet
  assert.equal(m.delivered(2, 1, 19001).outcome, 'late', 'arrived after the deadline');
  assert.deepEqual([m.totals.onTime, m.totals.late, m.totals.missed], [1, 2, 0]);
});

test('metrics: an undelivered TCP cue is "waiting", not missed, until its gateway disconnects', () => {
  const m = new Metrics([{ id: 0, code: 'A' }, { id: 1, code: 'B' }], { onTimeMs: 80, deadlineMs: 4000 });
  m.setStatus(0, 'ready');
  m.setStatus(1, 'ready');
  m.cueSent({ seq: 7, sentAt: 0, color: '#ffffff' }, 'tcp', [0, 1]);
  m.sweep(10_000); // 10 s later, nothing arrived yet
  assert.equal(m.totals.missed, 0, 'TCP still delivering: not missed');
  assert.equal(m.pending(), 2);
  m.delivered(0, 7, 9800);
  assert.equal(m.totals.late, 1);
  m.setStatus(1, 'offline'); // connection lost: now it really will not arrive
  m.sweep(11_000);
  assert.equal(m.totals.missed, 1);
  assert.equal(m.snapshot().sections[1].cause, CAUSE.OFFLINE);
});

test('metrics: settled stats leave out the newest cues and split UDP missed from TCP waiting', () => {
  const m = new Metrics([{ id: 0, code: 'A' }, { id: 1, code: 'B' }], { onTimeMs: 80, deadlineMs: 4000 });
  m.setStatus(0, 'ready'); m.setStatus(1, 'ready');
  m.cueSent({ seq: 1, sentAt: 0, color: '#ffffff' }, 'udp', [0, 1]);
  m.delivered(0, 1, 3);                       // seq 1: one on time, one never arrives (UDP)
  m.cueSent({ seq: 2, sentAt: 100, color: '#ffffff' }, 'tcp', [0, 1]);
  m.delivered(0, 2, 500);                     // seq 2: one late, one still waiting (TCP)
  m.cueSent({ seq: 3, sentAt: 1900, color: '#ffffff' }, 'udp', [0, 1]);
  m.delivered(0, 3, 2);                       // seq 3: too recent at t=2000, left out
  const s = m.settledStats(2000, 400);
  assert.deepEqual([s.cues, s.onTime, s.late, s.missed, s.waiting], [2, 1, 1, 1, 1]);
  assert.equal(s.deliveries, 4);
  assert.equal(s.onTimePct + s.latePct + s.missedPct + s.waitingPct, 100, 'percentages add up');
});

test('cli: argument and range parsing', () => {
  assert.deepEqual(parseArgs(['--sections', '40', '--transport=tcp', '--no-open'], { sections: 60, open: true }), { sections: 40, transport: 'tcp', open: false });
  assert.deepEqual(parseRange('0-2,5,99', 10), [0, 1, 2, 5]);
  assert.equal(parseRange(undefined, 60).length, 60);
});

// ---------------------------------------------------------------- show player
const { ShowPlayer, songEvents, lookFromCue } = await import('../src/show.js');
function fakeConductor() {
  return {
    config: { reduceFlashing: false }, metronome: null, look: {}, beat: 0, fired: [], songs: [],
    setLook(look, { fire = true } = {}) { this.look = { ...this.look, ...look }; if (fire) this.fire(this.look, { blackout: look.blackout }); },
    fire(look, o = {}) { this.fired.push({ color: look.color, pattern: look.pattern, beat: this.beat, ...o, t: performance.now() }); },
    stopMetronome() {}, setSong(s) { this.songs.push(s); },
  };
}

test('songEvents: MIC Drop beats every 353 ms, pulse on every 2nd (half-time), cue first at t=0', () => {
  const mic = show.songs.find((s) => s.id === 'mic-drop-remix');
  const ev = songEvents(mic, 0, 3);
  assert.equal(ev[0].type, 'cue', 'cue before the beat at the same instant');
  const beats = ev.filter((e) => e.type === 'beat');
  assert.equal(beats.length, 9); // 0, 0.353 ... 2.82
  assert.ok(Math.abs(beats[1].t - 60 / 170) < 1e-9);
  assert.deepEqual(beats.slice(0, 4).map((b) => b.pulse), [true, false, true, false]);
  const pulseTimes = beats.filter((b) => b.pulse).map((b) => b.t * 1000);
  assert.ok(checkFlashTimes(pulseTimes).ok);
  assert.equal(songEvents(show.songs[0], 0, 30).filter((e) => e.type === 'beat').length, 0, 'no BPM, no beats');
});

test('show player: starts red (pre-show), plays beats on a real clock, override and release', async () => {
  const c = fakeConductor();
  const p = new ShowPlayer(c, show, library);
  assert.equal(c.look.color, '#e53935', 'pre-show red');
  const micIndex = show.songs.findIndex((s) => s.id === 'mic-drop-remix');
  p.load(micIndex);
  p.play();
  // the intro is a hold (no pulses); jump to the first section that pulses on the beat
  const firstPulse = songTimeline(show.songs[micIndex]).cues.find((q) => q.pulse);
  p.seek(firstPulse.at);
  c.fired.length = 0;
  await new Promise((r) => setTimeout(r, 1100));
  const beats = c.fired.filter((f) => f.pulse !== undefined && f.manual === undefined);
  assert.ok(beats.length >= 3 && beats.length <= 5, `beats fired: ${beats.length}`);
  assert.ok(beats.some((b) => b.pulse) && beats.some((b) => !b.pulse), 'half-time: some beats pulse, some do not');
  assert.equal(beats[0].color, '#43a047', 'MIC Drop verse is green');
  p.setOverride({ color: 'blue' });
  assert.equal(c.fired.at(-1).color, '#1e66ff', 'live pad fires at once');
  assert.equal(p.playerState().look.colorName, 'Blue');
  p.clearOverride();
  assert.equal(c.fired.at(-1).color, '#43a047', 'back to song colours');
  p.toggleBlackout();
  assert.equal(c.fired.at(-1).blackout, true);
  p.stop();
  assert.equal(p.playerState().status, 'stopped');
  p.dispose();
});

test('show player: edits are validated, sorted, and bad edits change nothing', () => {
  const p = new ShowPlayer(fakeConductor(), show, library);
  const before = JSON.stringify(p.show);
  assert.throws(() => p.updateSong(0, { colors: ['nope'] }), /unknown colour/);
  assert.throws(() => p.updateSong(0, { bpm: 999 }), /bpm/);
  assert.throws(() => p.updateSong(0, { lyrics: 'x' }), /cannot edit/);
  assert.equal(JSON.stringify(p.show), before, 'show unchanged after rejected edits');
  const { cue } = p.addCue(0, { at: 5, color: 'pink', pattern: 'RIPPLE' });
  assert.equal(p.show.songs[0].timeline.cues[cue].color, 'pink');
  assert.equal(p.show.songs[0].timeline.generated, false, 'default timeline was copied into the song');
  const moved = p.updateCue(0, cue, { at: 150 });
  const cues = p.show.songs[0].timeline.cues;
  assert.equal(cues[moved.cue].at, 150);
  assert.ok(cues.every((q, i) => i === 0 || cues[i - 1].at <= q.at), 'still sorted');
  p.deleteCue(0, moved.cue);
  assert.ok(!p.show.songs[0].timeline.cues.some((q) => q.color === 'pink'));
  p.updateSong(0, { bpm: '' });
  assert.equal(p.show.songs[0].bpm, null, 'empty BPM stays empty, never invented');
  p.dispose();
});

test('show player: library only into surprise slots; tap tempo sets BPM and phase', () => {
  const p = new ShowPlayer(fakeConductor(), show, library);
  const slot = p.show.songs.findIndex((s) => s.surprise);
  assert.throws(() => p.fromLibrary(0, 'lib-dope'), /surprise/);
  p.fromLibrary(slot, 'lib-dope');
  assert.equal(p.show.songs[slot].title, 'Dope');
  assert.equal(p.show.songs[slot].colorSource, 'unverified');
  p.tap(128, 0);
  assert.equal(p.show.songs[0].bpm, 128);
  assert.equal(p.show.songs[0].bpmSource, 'tap');
  assert.throws(() => p.tap(500), /40-260/);
  assert.throws(() => p.command('load-show', { show: { format: 'nope' } }), /invalid show/);
  assert.equal(lookFromCue({ color: 'golden', pattern: 'wave' }, show.palette).colorName, 'Golden yellow');
  p.dispose();
});

// ---------------------------------------------------------------- demo script timing
test('demo: each phase gets its own transport and loss, inside its own time window (100x speed)', async () => {
  const { DemoRunner, DEMO_LENGTH_S } = await import('../src/demo.js');
  const t0 = performance.now();
  const netLog = [];
  const c = {
    transport: 'udp', stadium: buildStadium(), look: {},
    net: { cfg: { lossPct: 0, latencyMs: 0, jitterMs: 0 }, get() { return { ...this.cfg }; } },
    setTransport(t) { this.transport = t; },
    setNet(cfg) { for (const k in cfg) if (cfg[k] !== undefined) this.net.cfg[k] = cfg[k]; netLog.push({ ms: performance.now() - t0, transport: this.transport, ...this.net.cfg }); },
    metrics: new Metrics([{ id: 0, code: 'A' }]),
  };
  const p = {
    show, flash() {}, load() {}, seek() {}, setOverride() {}, play() {}, clearOverride() {}, stop() {},
  };
  const scale = 0.01; // 78 s script -> 0.78 s
  const demo = new DemoRunner(c, p, { timeScale: scale });
  const done = new Promise((r) => demo.on('demo', (d) => { if (d.step === 'done') r(d); }));
  demo.start();
  const end = await done;
  assert.equal(end.results.length, 3);
  // the moment the real loss is switched on for each phase must fall inside that phase
  const phaseStart = (i) => (6 + i * 24) * 1000 * scale;
  const lossOn = netLog.filter((n) => n.lossPct === 30);
  const udp30 = lossOn.find((n) => n.transport === 'udp');
  const tcp30 = lossOn.find((n) => n.transport === 'tcp');
  assert.ok(udp30 && udp30.ms >= phaseStart(1) && udp30.ms < phaseStart(2), `UDP 30% switched on at ${udp30?.ms.toFixed(0)} ms`);
  assert.ok(tcp30 && tcp30.ms >= phaseStart(2) && tcp30.ms < DEMO_LENGTH_S * 1000 * scale, `TCP 30% switched on at ${tcp30?.ms.toFixed(0)} ms`);
  assert.equal(c.transport, 'udp', 'network restored after the demo');
  assert.equal(c.net.cfg.lossPct, 0);
});

test('show player: the music clock re-anchors the show (sync), small drift is ignored', async () => {
  const p = new ShowPlayer(fakeConductor(), show, library);
  p.load(show.songs.findIndex((x) => x.id === 'mic-drop-remix'));
  assert.deepEqual(p.sync(10), { drift: 0 }, 'not playing: sync does nothing');
  p.play();
  await new Promise((r) => setTimeout(r, 200));
  const before = p.position();
  assert.ok(Math.abs(p.sync(before + 0.01).drift) <= 30);
  assert.ok(Math.abs(p.position() - before) < 0.05, 'tiny drift: show clock untouched');
  const r = p.sync(before + 2);
  assert.ok(r.drift > 1900 && r.drift < 2100, `drift ${r.drift}`);
  assert.ok(Math.abs(p.position() - (before + 2)) < 0.05, 'show clock now follows the music');
  p.dispose();
});

test('tap tempo near a known BPM keeps the BPM and only lines the beats up', () => {
  const p = new ShowPlayer(fakeConductor(), show, library);
  const mic = show.songs.findIndex((x) => x.id === 'mic-drop-remix');
  p.load(mic);
  const r = p.tap(168, 0); // a human tap: 1.2% off
  assert.deepEqual([r.bpm, r.kept], [170, true]);
  assert.equal(p.show.songs[mic].bpm, 170);
  assert.equal(typeof p.show.songs[mic].beatOffset, 'number');
  const far = p.tap(120, 0); // clearly a different tempo: take it
  assert.deepEqual([far.bpm, far.kept], [120, false]);
  p.dispose();
});

// ---------------------------------------------------------------- AI Show Director
const director = await import('../src/director.js');
const micSong = show.songs.find((x) => x.id === 'mic-drop-remix');
const fireSong = show.songs.find((x) => x.id === 'fire-fya-mashup');
const hooligan = show.songs[0];

test('director: engine is rule-based unless ANTHROPIC_API_KEY is set', () => {
  assert.equal(director.engineInfo({}).engine, 'rule-based');
  assert.equal(director.engineInfo({ ANTHROPIC_API_KEY: 'x' }).engine, 'claude');
  assert.equal(director.engineInfo({ ANTHROPIC_API_KEY: 'x' }).model, 'claude-opus-5-5');
});

test('director: rule-based designs pass the validator for every song (no repair needed)', () => {
  for (const song of [...show.songs, ...library.songs]) {
    const sheet = director.ruleBasedCueSheet(song);
    const v = director.validateCueSheet(song, sheet, show.palette);
    assert.deepEqual(v.problems, [], song.title);
  }
});

test('director: the validator catches bad sheets (order, foreign colour, cuts, spacing, no-BPM pulses)', () => {
  const bad = { cues: [
    { at: 5, color: 'red', pattern: 'ALL', param: 0, pulse: true, intensity: 1, fadeMs: 400 },      // not at 0; red before green
    { at: 5.4, color: 'pink', pattern: 'WAVE', param: 99999, pulse: true, intensity: 1, fadeMs: 0 }, // too close, foreign, bad param, hard cut
    { at: 30, color: 'green', pattern: 'NOPE', param: 0, pulse: true, intensity: 2, fadeMs: 300 },
  ] };
  const codes = new Set(director.validateCueSheet(micSong, bad, show.palette).problems.map((p) => p.code));
  for (const c of ['start', 'spacing', 'color-not-in-song', 'param', 'hard-cut', 'pattern', 'intensity', 'color-order']) assert.ok(codes.has(c), `expected ${c}`);
  const noBeat = { cues: [{ at: 0, color: 'red', pattern: 'SPLIT', param: 0, pulse: true, intensity: 1, fadeMs: 400 }] };
  const nb = new Set(director.validateCueSheet(hooligan, noBeat, show.palette).problems.map((p) => p.code));
  assert.ok(nb.has('pulse-no-beat') && nb.has('alternating-no-beat') && nb.has('color-missing'));
});

test('director: the flash-rate check catches a heartbeat that would make 4 flashes per second', () => {
  // FIRE: 100 BPM, pulse every beat (600 ms) + a second pulse 340 ms later -> 0, 340, 600, 940 ms in one second
  const sheet = { cues: [{ at: 0, color: 'red', pattern: 'HEARTBEAT', param: 340, pulse: true, intensity: 1, fadeMs: 300 }] };
  const v = director.validateCueSheet(fireSong, sheet, show.palette);
  assert.ok(v.problems.some((p) => p.code === 'flash-rate'), JSON.stringify(v.problems));
  const fixed = director.repairCueSheet(fireSong, sheet, show.palette);
  assert.deepEqual(director.validateCueSheet(fireSong, fixed.sheet, show.palette).problems, []);
  assert.ok(fixed.fixes.some((f) => f.includes('flash limit')));
});

test('director: repair turns the bad sheet into a valid one', () => {
  const bad = { cues: [
    { at: 5, color: 'red', pattern: 'ALL', param: 0, pulse: true, intensity: 1, fadeMs: 400 },
    { at: 5.4, color: 'pink', pattern: 'WAVE', param: 99999, pulse: true, intensity: 1, fadeMs: 0 },
    { at: 30, color: 'green', pattern: 'NOPE', param: 0, pulse: true, intensity: 2, fadeMs: 300 },
  ] };
  const r = director.repairCueSheet(micSong, bad, show.palette);
  assert.deepEqual(director.validateCueSheet(micSong, r.sheet, show.palette).problems, []);
  assert.ok(r.fixes.length >= 3);
});

function fakeClaude(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return { ok: r.status === 200, status: r.status, json: async () => r.body };
  };
  return { calls, fetchImpl };
}
const claudeReply = (cues, notes = 'test design') => ({ status: 200, body: {
  model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
  content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text: JSON.stringify({ notes, cues }) }],
} });

test('director (mock API): request shape, then a revision round when the validator finds problems', async () => {
  const good = director.ruleBasedCueSheet(micSong).cues.map((q) => ({ ...q, reason: q.reason }));
  const withCut = good.map((q, i) => (i === 3 ? { ...q, fadeMs: 0, color: 'red' } : q));
  const { calls, fetchImpl } = fakeClaude([claudeReply(withCut), claudeReply(good)]);
  const r = await director.directCueSheet(micSong, show.palette, { env: { ANTHROPIC_API_KEY: 'test-key' }, fetchImpl });
  assert.equal(r.engine, 'claude');
  assert.equal(r.valid, true);
  assert.equal(r.rounds.length, 2);
  assert.ok(r.rounds[0].problems.length > 0 && r.rounds[1].problems.length === 0);
  const first = calls[0];
  assert.equal(first.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(first.headers['x-api-key'], 'test-key');
  assert.equal(first.headers['anthropic-version'], '2026-10-21');
  assert.equal(first.headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  assert.equal(first.body.model, 'claude-opus-5-5');
  assert.equal(first.body.fallbacks, 'default');
  assert.equal(first.body.output_config.effort, 'medium');
  assert.equal(first.body.output_config.format.type, 'json_schema');
  assert.deepEqual(first.body.output_config.format.schema.properties.cues.items.properties.color.enum, ['green', 'red', 'golden']);
  // round 2 resends the full assistant turn (thinking block included) plus the validator's findings
  const second = calls[1].body.messages;
  assert.equal(second.length, 3);
  assert.equal(second[1].role, 'assistant');
  assert.equal(second[1].content[0].type, 'thinking');
  assert.match(second[2].content, /validator found these problems/);
});

test('director (mock API): auth error or refusal falls back to rule-based, and says so', async () => {
  for (const reply of [{ status: 401, body: { error: { message: 'invalid x-api-key' } } }, { status: 200, body: { stop_reason: 'refusal', content: [] } }]) {
    const { fetchImpl } = fakeClaude([reply]);
    const r = await director.directCueSheet(micSong, show.palette, { env: { ANTHROPIC_API_KEY: 'bad' }, fetchImpl });
    assert.equal(r.requestedEngine, 'claude');
    assert.equal(r.engine, 'rule-based');
    assert.ok(r.fellBack && /401|refusal/.test(r.fellBack), r.fellBack);
    assert.equal(r.valid, true);
  }
  // without a key the API is never called, even if fetch is available
  const { calls, fetchImpl } = fakeClaude([claudeReply([])]);
  const r = await director.directCueSheet(micSong, show.palette, { env: {}, fetchImpl });
  assert.equal(calls.length, 0);
  assert.equal(r.engine, 'rule-based');
});

// ---------------------------------------------------------------- runner
let pass = 0;
let fail = 0;
for (const t of tests) {
  try {
    await t.fn();
    pass++;
    console.log(`  ok   ${t.name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL ${t.name}\n       ${e.message.split('\n').join('\n       ')}`);
  }
}
console.log(`\n${pass} passed, ${fail} failed`);

// Short stadium summary, useful for the README.
console.log('\nStadium model (approximate):');
for (const t of S.tiers) console.log(`  ${t.name.padEnd(7)} ${String(t.sections).padStart(3)} sections ${String(t.seats).padStart(7)} places`);
console.log(`  total   ${String(S.totals.sections).padStart(3)} sections ${String(S.totals.seats).padStart(7)} places`);
process.exit(fail ? 1 : 0);
