/**
 * Conductor: the show controller.
 *
 * Sockets it owns:
 *   TCP server  :7700  one connection per section gateway (control, reliable, in order)
 *   UDP socket  :7701  sends 28-byte cue frames to each gateway's UDP port (fast, may be lost)
 *   HTTP server :3000  browser UI (see web.js); browsers cannot open raw TCP/UDP sockets
 *
 * Cue transport can be switched between UDP and TCP to compare them. Packet
 * loss and latency are SIMULATED (see netsim.js), because localhost never loses
 * packets.
 */
import net from 'node:net';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { buildStadium } from './stadium.js';
import {
  encodeCue, cueToMessage, encodeLine, LineFramer, MSG, FLAG, PACKET_SIZE, nowMs, normalizeCue, toHex, NO_SONG,
} from './protocol.js';
import { NetSim, inOrderDeliveryTime } from './netsim.js';
import { Metrics, CAUSE, ON_TIME_MS } from './metrics.js';
import { FlashLimiter, beatDivision, MIN_FLASH_GAP_MS, REDUCED_MIN_GAP_MS } from './safety.js';
import { parseArgs, isMain } from './cli.js';

export const DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  tcpPort: 7700,       // not 7000: macOS AirPlay Receiver already listens on *:7000
  udpPort: 7701,       // the conductor's own UDP source port (easy Wireshark filter)
  udpBasePort: 41000,  // gateway for section N listens on udpBasePort + N
  sections: 60,
  floor: 6,
  transport: 'udp',
  lossPct: 0,
  latencyMs: 0,
  jitterMs: 0,
  seed: undefined,
  heartbeatMs: 1000,
  heartbeatTimeoutMs: 3500,
  joinTimeoutMs: 3000,
  idleRefreshMs: 0,    // >0: re-send the current look when nothing was sent for this long (soft state)
});

export class Conductor extends EventEmitter {
  constructor(options = {}) {
    super();
    this.setMaxListeners(50);
    this.opts = { ...DEFAULTS, ...options };
    this.stadium = buildStadium(this.opts.classic
      ? { layout: 'classic', sticks: this.opts.sticks }
      : { sections: this.opts.sections, floorSections: this.opts.floor });
    this.metrics = new Metrics(this.stadium.sections);
    this.net = new NetSim({ lossPct: this.opts.lossPct, latencyMs: this.opts.latencyMs, jitterMs: this.opts.jitterMs, seed: this.opts.seed });
    this.transport = this.opts.transport === 'tcp' ? 'tcp' : 'udp';
    this.gateways = new Map(); // sectionId -> connection
    this.conns = new Set();
    this.seq = 0;
    this.beat = 0;
    this.limiter = new FlashLimiter();
    this.config = { reduceFlashing: false };
    this.watchSection = 0; // the packet log follows this one section, to keep the log readable
    this.udpSendErrors = 0;
    this.lastCue = null;
    this.lastFireAt = 0;
    // The look the crowd should show right now. Starts with the red pre-show state.
    this.look = { color: '#e53935', pattern: 'ALL', param: 0, intensity: 0.55, fadeMs: 1500, blackout: false };
  }

  // ---------------------------------------------------------------- lifecycle
  async start() {
    const { host, tcpPort, udpPort } = this.opts;

    // TCP: like Python's s.bind((host, port)) + s.listen(); each 'connection' event is one accept().
    this.server = net.createServer((sock) => this.onConnection(sock));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen({ port: tcpPort, host, backlog: 511 }, resolve);
    });

    // UDP: one socket sends every cue datagram (like Python's socket(AF_INET, SOCK_DGRAM) + sendto()).
    this.udp = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => {
      const onErr = (err) => {
        if (err.code === 'EADDRINUSE' && this.udpBoundPort !== 0) {
          this.udpBoundPort = 0;
          this.udp.bind({ port: 0, address: host }, done);
        } else reject(err);
      };
      const done = () => { this.udp.off('error', onErr); resolve(); };
      this.udp.on('error', onErr);
      this.udpBoundPort = udpPort;
      this.udp.bind({ port: udpPort, address: host }, done);
    });
    this.udp.on('error', (e) => { this.udpSendErrors++; this.emit('warn', `UDP socket error: ${e.code || e.message}`); });

    this.heartbeatTimer = setInterval(() => this.heartbeat(), this.opts.heartbeatMs);
    this.sweepTimer = setInterval(() => this.metrics.sweep(nowMs()), 250);
    if (this.opts.idleRefreshMs > 0) {
      // Soft state: UDP cues can be lost, so when nothing else is being sent we repeat the
      // current look. A section that missed a colour change (or just reconnected) catches up.
      this.refreshTimer = setInterval(() => {
        if (!this.metronome && this.gateways.size && Date.now() - this.lastFireAt >= this.opts.idleRefreshMs) {
          this.fire(this.look, { blackout: this.look.blackout, refresh: true });
        }
      }, 250);
    }
    return this;
  }

  async stop() {
    clearInterval(this.heartbeatTimer);
    clearInterval(this.sweepTimer);
    clearInterval(this.refreshTimer);
    this.stopMetronome();
    for (const c of this.conns) c.sock.destroy();
    await new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
    if (this.udp) await new Promise((r) => this.udp.close(() => r()));
  }

  addresses() {
    return {
      tcp: `${this.opts.host}:${this.server.address().port}`,
      udp: `${this.opts.host}:${this.udp.address().port}`,
      udpGatewayPorts: `${this.opts.udpBasePort}-${this.opts.udpBasePort + this.stadium.sections.length - 1}`,
    };
  }

  // ---------------------------------------------------------------- TCP control
  onConnection(sock) {
    sock.setNoDelay(true);
    const conn = {
      sock, framer: new LineFramer(), sectionId: null, state: 'joining', udpPort: null,
      remote: `${sock.remoteAddress}:${sock.remotePort}`, lastHeard: Date.now(), rttMs: null,
      tcp: { lastDeliverAt: 0 }, tcpQueue: [], tcpTimer: null, stats: null, pingId: 0,
    };
    this.conns.add(conn);
    conn.joinTimer = setTimeout(() => {
      if (conn.sectionId === null) { this.sendCtrl(conn, { t: MSG.ERROR, reason: 'no JOIN received', fatal: false }); sock.destroy(); }
    }, this.opts.joinTimeoutMs);

    // Like recv(): one 'data' event is just "some bytes". The framer turns them into whole messages.
    sock.on('data', (chunk) => {
      conn.lastHeard = Date.now();
      let msgs;
      try { msgs = conn.framer.push(chunk); } catch (e) { sock.destroy(e); return; }
      for (const m of msgs) this.onGatewayMessage(conn, m);
    });
    sock.on('error', (e) => { conn.lastError = e.code || e.message; });
    sock.on('close', () => this.dropConnection(conn, conn.lastError || 'connection closed'));
  }

  onGatewayMessage(conn, m) {
    const id = conn.sectionId;
    if (id !== null && id === this.watchSection) {
      // packet log, gateway -> conductor direction (re-serialised: the same JSON line the gateway sent)
      const line = JSON.stringify(m);
      const kind = m.t === MSG.PONG ? 'heartbeat' : m.t === MSG.FLASH || m.t === MSG.STATS ? 'report' : 'ctrl';
      this.logPacket({ proto: 'tcp', dir: 'in', sectionId: id, bytes: Buffer.byteLength(line) + 1, line, kind });
    }
    switch (m.t) {
      case MSG.JOIN: return this.onJoin(conn, m);
      case MSG.READY:
        if (id === null) return;
        conn.udpPort = m.udpPort;
        conn.state = 'ready';
        conn.tcp.lastDeliverAt = 0;
        this.metrics.setStatus(id, 'ready', { cause: null });
        this.emit('gateway', { sectionId: id, state: 'ready', udpPort: m.udpPort, remote: conn.remote });
        if (this.song) this.sendCtrl(conn, { t: MSG.SONG, ...this.song });
        return;
      case MSG.PONG:
        if (id === null) return;
        conn.rttMs = Math.round((nowMs() - m.ts) * 100) / 100;
        this.metrics.setStatus(id, conn.state, { rttMs: conn.rttMs });
        return;
      case MSG.FLASH: {
        if (id === null) return;
        if (m.stale) {
          this.metrics.noteCause(m.seq, id, CAUSE.REORDER);
          this.metrics.staleDropped(id);
          return;
        }
        const r = this.metrics.delivered(id, m.seq, m.lateMs, { gap: m.gap, lit: m.lit, limited: m.limited });
        this.emit('flash', { sectionId: id, seq: m.seq, lateMs: m.lateMs, via: m.via, gap: m.gap, limited: m.limited, outcome: r?.outcome ?? 'late', cause: r?.cause ?? null });
        return;
      }
      case MSG.STATS:
        conn.stats = m;
        return;
      case MSG.BIND_FAIL:
        this.emit('warn', `section ${id}: gateway could not bind UDP port ${m.udpPort} (${m.error})`);
        return;
      default:
        this.emit('warn', `unexpected message from ${conn.remote}: ${JSON.stringify(m).slice(0, 120)}`);
    }
  }

  onJoin(conn, m) {
    const sec = this.stadium.sections[m.sectionId];
    const refuse = (reason) => {
      this.sendCtrl(conn, { t: MSG.ERROR, reason, fatal: true });
      conn.sock.end();
    };
    if (!Number.isInteger(m.sectionId) || !sec) return refuse(`unknown section ${m.sectionId}: this show has sections 0-${this.stadium.sections.length - 1}`);
    // Both sides build the same deterministic stadium, so the seat count doubles as a config check.
    if (m.seats !== sec.seats) return refuse(`seat count mismatch for ${sec.code}: conductor has ${sec.seats}, gateway has ${m.seats}. Start both with the same --sections/--floor.`);
    clearTimeout(conn.joinTimer);
    const old = this.gateways.get(sec.id);
    if (old && old !== conn) { old.replaced = true; old.sock.destroy(); } // a reconnect replaces the stale connection
    conn.sectionId = sec.id;
    conn.state = 'joined';
    this.gateways.set(sec.id, conn);
    this.metrics.setStatus(sec.id, 'joined', { cause: null });
    this.sendCtrl(conn, {
      t: MSG.WELCOME, sectionId: sec.id, code: sec.code, udpPort: this.opts.udpBasePort + sec.id,
      heartbeatMs: this.opts.heartbeatMs, config: this.config, transport: this.transport,
    });
  }

  dropConnection(conn, reason) {
    clearTimeout(conn.joinTimer);
    clearTimeout(conn.tcpTimer);
    conn.tcpQueue.length = 0;
    this.conns.delete(conn);
    const id = conn.sectionId;
    if (id === null || this.gateways.get(id) !== conn) return;
    this.gateways.delete(id);
    conn.state = 'offline';
    this.metrics.setStatus(id, 'offline', { cause: CAUSE.OFFLINE, reason });
    this.emit('gateway', { sectionId: id, state: 'offline', reason });
  }

  heartbeat() {
    const now = Date.now();
    for (const conn of this.conns) {
      if (now - conn.lastHeard > this.opts.heartbeatTimeoutMs) {
        conn.lastError = 'heartbeat timeout';
        conn.sock.destroy();
        continue;
      }
      if (conn.sectionId !== null) this.sendCtrl(conn, { t: MSG.PING, id: ++conn.pingId, ts: nowMs() });
    }
  }

  /**
   * Control messages (WELCOME, PING, CONFIG, SONG...) are written immediately.
   * Simplification: simulated loss only applies to cue messages, so in TCP mode a
   * PING can overtake cues waiting in the simulated retransmission queue. Real TCP
   * would hold it back too. Documented in the README limitations.
   */
  sendCtrl(conn, msg) {
    if (!conn.sock.writable) return false;
    const line = encodeLine(msg);
    conn.sock.write(line); // like sendall(): Node queues whatever the kernel cannot take yet
    const bytes = Buffer.byteLength(line);
    this.metrics.countTcp(nowMs(), { bytes });
    if (conn.sectionId === this.watchSection) this.logPacket({ proto: 'tcp', dir: 'out', sectionId: conn.sectionId, bytes, line: line.trim(), kind: msg.t === MSG.PING ? 'heartbeat' : 'ctrl' });
    return true;
  }

  broadcastCtrl(msg) {
    for (const conn of this.gateways.values()) this.sendCtrl(conn, msg);
  }

  // ---------------------------------------------------------------- settings
  setTransport(t) {
    if (t !== 'udp' && t !== 'tcp') throw new RangeError('transport must be udp or tcp');
    this.transport = t;
    this.emit('state', this.state());
  }

  setNet(cfg) {
    this.net.set(cfg);
    this.emit('state', this.state());
  }

  setConfig(cfg) {
    if ('reduceFlashing' in cfg) {
      this.config.reduceFlashing = !!cfg.reduceFlashing;
      this.limiter.minGapMs = this.config.reduceFlashing ? REDUCED_MIN_GAP_MS : MIN_FLASH_GAP_MS;
      this.limiter.maxPerWindow = this.config.reduceFlashing ? 1 : 3;
    }
    this.broadcastCtrl({ t: MSG.CONFIG, config: this.config });
    this.emit('state', this.state());
  }

  setSong(song) {
    this.song = song; // { index, title, colors }
    this.broadcastCtrl({ t: MSG.SONG, ...song });
  }

  /** Disconnect one gateway on purpose (demo: watch it reconnect). */
  kick(sectionId) {
    const conn = this.gateways.get(sectionId);
    if (!conn) return false;
    conn.lastError = 'kicked by operator';
    conn.sock.destroy();
    return true;
  }

  state() {
    return {
      transport: this.transport, ...this.net.get(), config: this.config, watchSection: this.watchSection,
      seq: this.seq, onTimeMs: ON_TIME_MS, metronome: this.metronome ? { bpm: this.metronome.bpm, div: this.metronome.div } : null,
      look: this.look,
    };
  }

  // ---------------------------------------------------------------- cues
  /**
   * Send one cue to every ready gateway.
   * @param {object} look  { color, pattern, param, intensity, fadeMs, song }
   * @param {object} o     { pulse, manual, blackout }
   */
  fire(look, { pulse = false, manual = false, blackout = false, refresh = false } = {}) {
    const now = nowMs();
    this.lastFireAt = Date.now();
    if (blackout) pulse = false;
    let flags = 0;
    if (pulse) flags |= FLAG.PULSE;
    if (manual) flags |= FLAG.MANUAL;
    if (blackout) flags |= FLAG.BLACKOUT;
    if (this.config.reduceFlashing) flags |= FLAG.REDUCED;
    if ((flags & FLAG.PULSE) && !this.limiter.allow(now)) {
      flags &= ~FLAG.PULSE; // safety first: keep the colour, drop the flash
      this.metrics.totals.limitedAtConductor++;
    }
    this.seq = (this.seq + 1) >>> 0;
    const cue = normalizeCue({
      seq: this.seq, sentAt: now, flags, beat: this.beat,
      color: look.color ?? '#ffffff', pattern: look.pattern ?? 'ALL', param: look.param ?? 0,
      intensity: look.intensity ?? 1, fadeMs: look.fadeMs ?? 300, song: look.song ?? NO_SONG,
    });
    const ready = [...this.gateways.values()].filter((c) => c.state === 'ready');
    this.metrics.cueSent(cue, this.transport, ready.map((c) => c.sectionId));
    let hex = null;
    if (this.transport === 'udp') {
      const pkt = encodeCue(cue, Buffer.alloc(PACKET_SIZE)); // one buffer, sent to every gateway
      hex = toHex(pkt);
      for (const c of ready) this.sendUdpCue(c, cue, pkt);
    } else {
      const line = encodeLine(cueToMessage(cue));
      for (const c of ready) this.sendTcpCue(c, cue, line);
    }
    this.lastCue = cue;
    this.emit('cue', { cue, transport: this.transport, gateways: ready.length, hex, refresh });
    return cue;
  }

  sendUdpCue(conn, cue, pkt) {
    const id = conn.sectionId;
    if (this.net.udpLost()) {
      // Simulated loss: the datagram is never sent. Nobody retransmits it; the gateway sees a seq gap.
      this.metrics.countUdp(nowMs(), { sent: false });
      this.metrics.noteCause(cue.seq, id, CAUSE.UDP_DROP);
      if (id === this.watchSection) this.logPacket({ proto: 'udp', dir: 'out', sectionId: id, bytes: pkt.length, seq: cue.seq, dropped: true, hex: toHex(pkt), kind: 'cue' });
      return;
    }
    const delay = this.net.delay();
    if (delay > ON_TIME_MS) this.metrics.noteCause(cue.seq, id, CAUSE.LATENCY);
    const go = () => {
      if (conn.state !== 'ready') return;
      // Like Python's s.sendto(data, (host, port)): fire and forget, no connection, no ACK.
      this.udp.send(pkt, conn.udpPort, this.opts.host, (err) => { if (err) this.udpSendErrors++; });
      this.metrics.countUdp(nowMs(), { sent: true, bytes: pkt.length });
      if (id === this.watchSection) this.logPacket({ proto: 'udp', dir: 'out', sectionId: id, bytes: pkt.length, seq: cue.seq, hex: toHex(pkt), kind: 'cue' });
    };
    if (delay > 0.5) setTimeout(go, delay); else go();
  }

  sendTcpCue(conn, cue, line) {
    const id = conn.sectionId;
    const now = nowMs();
    const { retries, retransmitDelayMs } = this.net.tcpRetransmit();
    const arrival = now + this.net.delay() + retransmitDelayMs;
    const deliverAt = inOrderDeliveryTime(conn.tcp, arrival); // in-order: wait for the cue in front
    const holWait = deliverAt - arrival;
    if (retries) this.metrics.noteCause(cue.seq, id, CAUSE.TCP_RETRANSMIT);
    else if (holWait > 1) this.metrics.noteCause(cue.seq, id, CAUSE.TCP_HOL);
    else if (deliverAt - now > ON_TIME_MS) this.metrics.noteCause(cue.seq, id, CAUSE.LATENCY);
    // One FIFO queue per connection. Separate timers per cue are NOT safe: Node rounds timer
    // expiry to whole ms, so two cues due within the same ms could be written out of order,
    // which real TCP never does (found by the gateways' stale/gap counters, see AI_LOG M2).
    conn.tcpQueue.push({ deliverAt, line, bytes: Buffer.byteLength(line), retries, seq: cue.seq, holWait });
    this.pumpTcp(conn);
  }

  /** Write every queued cue whose (simulated) delivery time has come, strictly in order. */
  pumpTcp(conn) {
    clearTimeout(conn.tcpTimer);
    conn.tcpTimer = null;
    const q = conn.tcpQueue;
    const now = nowMs();
    while (q.length && q[0].deliverAt <= now + 0.5) {
      const item = q.shift();
      if (!conn.sock.writable) { q.length = 0; return; }
      conn.sock.write(item.line);
      this.metrics.countTcp(nowMs(), { bytes: item.bytes, cue: true, retries: item.retries });
      if (conn.sectionId === this.watchSection) {
        this.logPacket({ proto: 'tcp', dir: 'out', sectionId: conn.sectionId, bytes: item.bytes, seq: item.seq, line: item.line.trim(), retries: item.retries, holWaitMs: Math.round(item.holWait), kind: 'cue' });
      }
    }
    if (q.length) conn.tcpTimer = setTimeout(() => this.pumpTcp(conn), q[0].deliverAt - now);
  }

  logPacket(p) {
    this.emit('packet', { at: nowMs(), ...p });
  }

  // ---------------------------------------------------------------- simple beat clock
  /**
   * Fire a cue on every beat; pulse only on safe beats (half-time above 140 BPM,
   * never more than 3 flashes/s). The full song player arrives in a later milestone.
   */
  startMetronome(bpm, look) {
    this.stopMetronome();
    if (look) this.setLook(look, { fire: false });
    const div = beatDivision(bpm, { reduceFlashing: this.config.reduceFlashing });
    const interval = 60000 / bpm;
    const t0 = performance.now() + 20;
    let k = 0;
    const tick = () => {
      this.beat = (this.beat + 1) & 0xffff;
      this.fire(this.look, { pulse: div > 0 && k % div === 0, blackout: this.look.blackout });
      k++;
      // schedule against the absolute beat grid so timer errors do not add up
      this.metronome.timer = setTimeout(tick, Math.max(0, t0 + k * interval - performance.now()));
    };
    this.metronome = { bpm, div, timer: setTimeout(tick, 20) };
    this.emit('state', this.state());
  }

  stopMetronome() {
    const was = !!this.metronome;
    if (this.metronome) clearTimeout(this.metronome.timer);
    this.metronome = null;
    if (was) this.emit('state', this.state());
  }

  /**
   * Change the current look (colour, pattern, ...). With the beat clock running the next
   * beat picks it up; otherwise it is sent right away as a hold (fade, no flash).
   */
  setLook(look, { fire = true } = {}) {
    const next = { ...this.look, ...look };
    normalizeCue({ ...next, seq: 0, sentAt: 0 }); // throws on a bad colour or pattern
    this.look = next;
    if (fire && !this.metronome) this.fire(this.look, { blackout: this.look.blackout });
    this.emit('state', this.state());
    return this.look;
  }
}

// ---------------------------------------------------------------- CLI
if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2), {
    sections: DEFAULTS.sections, floor: DEFAULTS.floor, transport: 'udp', loss: 0, latency: 0, jitter: 0,
    tcpPort: DEFAULTS.tcpPort, udpPort: DEFAULTS.udpPort, http: 3000, metronome: 0, web: true, refresh: 2000,
    classic: false, sticks: 200, udpBase: DEFAULTS.udpBasePort,
  });
  const conductor = new Conductor({
    sections: args.sections, floor: args.floor, transport: args.transport, lossPct: args.loss,
    latencyMs: args.latency, jitterMs: args.jitter, tcpPort: args.tcpPort, udpPort: args.udpPort,
    idleRefreshMs: args.refresh, classic: !!args.classic, sticks: args.sticks, udpBasePort: args.udpBase,
  });
  conductor.on('warn', (w) => console.warn(`[conductor] ${w}`));
  conductor.on('gateway', (g) => { if (g.state === 'offline') console.log(`[conductor] section ${g.sectionId} offline (${g.reason})`); });
  // A port that is already taken almost always means the app is already running somewhere.
  const portHelp = (e, what) => {
    if (e.code !== 'EADDRINUSE') throw e;
    console.error(`\n[conductor] ${what} port ${e.port} is already in use.`);
    console.error('  Is the lightstick app already running in another terminal? Stop it there with Ctrl+C.');
    console.error('  Or run a second copy on other ports:  node start.js --http 3001 --tcp-port 7710 --udp-port 7711 --udp-base 42000\n');
    process.exit(1);
  };
  await conductor.start().catch((e) => portHelp(e, e.syscall === 'bind' ? 'UDP' : 'TCP control'));
  const a = conductor.addresses();
  const st = conductor.stadium;
  console.log('[conductor] ready');
  console.log(`  TCP control   ${a.tcp}   (JSON lines)`);
  console.log(`  UDP cues      from ${a.udp} to ports ${a.udpGatewayPorts}   (28-byte binary)`);
  console.log(st.opts.layout === 'classic'
    ? `  classic mode  ${st.sections.length} lightsticks, one gateway (1 TCP + 1 UDP socket) each`
    : `  stadium       ${st.sections.length} sections, ${st.totals.seats.toLocaleString('en')} places (approximate model)`);
  console.log(`  cue transport ${conductor.transport.toUpperCase()}, simulated loss ${conductor.net.lossPct}%, latency ${conductor.net.latencyMs} ms, jitter ${conductor.net.jitterMs} ms`);
  // The show: setlist + song library, played by the ShowPlayer (the master clock).
  const { readFile } = await import('node:fs/promises');
  const { ShowPlayer } = await import('./show.js');
  const { validateLibrary } = await import('./setlist.js');
  const dataDir = new URL('../data/', import.meta.url);
  let player = null;
  try {
    const show = JSON.parse(await readFile(new URL(args.show || 'setlist.json', dataDir), 'utf8'));
    const library = JSON.parse(await readFile(new URL('library.json', dataDir), 'utf8'));
    const lv = validateLibrary(library, show.palette);
    if (!lv.ok) console.warn(`[conductor] library.json has problems: ${lv.errors.slice(0, 3).join('; ')}`);
    player = new ShowPlayer(conductor, show, library);
    console.log(`  show          ${show.songs.length} songs in ${show.acts.length} acts (pre-show look: ${player.houseLook().colorName})`);
  } catch (e) {
    console.error(`[conductor] could not load the show: ${e.message}`);
    for (const err of (e.errors || []).slice(0, 10)) console.error(`    - ${err}`);
    process.exit(1);
  }
  if (args.web) {
    const { startWebServer } = await import('./web.js');
    const { DemoRunner } = await import('./demo.js');
    const demo = new DemoRunner(conductor, player);
    const web = await startWebServer(conductor, { port: args.http, player, demo }).catch((e) => portHelp(e, 'Web (HTTP)'));
    console.log(`  HTTP + SSE    http://localhost:${web.port}`);
  }
  if (args.metronome > 0) {
    conductor.startMetronome(args.metronome, { color: '#43a047', pattern: 'ALL', intensity: 1, fadeMs: 450 });
    console.log(`  metronome     ${args.metronome} BPM (pulse every ${conductor.metronome.div} beat(s))`);
  }
  let lastLine = '';
  setInterval(() => {
    const s = conductor.metrics.snapshot();
    const t = s.totals;
    const pct = (v) => (v == null ? '  -  ' : `${v.toFixed(1)}%`);
    const line = `[conductor] gateways ${s.gateways.ready}/${s.gateways.total} | cues ${t.cues} | on time ${pct(t.onTimePct)} late ${pct(t.latePct)} missed ${pct(t.missedPct)} | ${s.rates.udpPackets} udp pkt/s, ${s.rates.udpBytes + s.rates.tcpCueBytes} cue B/s`;
    if (line !== lastLine) console.log(line);
    lastLine = line;
  }, 5000).unref();
  const shutdown = async () => { await conductor.stop(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
