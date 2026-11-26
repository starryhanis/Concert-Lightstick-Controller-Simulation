/**
 * Section gateway: stands in for the transmitter that drives one stadium section.
 *
 * Each gateway owns exactly two sockets:
 *   TCP  (client) -> conductor :7700   reliable control: JOIN, READY, heartbeats, reports
 *   UDP  (server) <- conductor         fast cue frames on port 41000 + sectionId
 * When a cue arrives it is "fanned out" locally to every seat in the section
 * (the per-seat pattern timing is computed here, not sent over the network).
 *
 * Run many gateways in one process:   node src/gateway.js --sections 60
 * Or only some of them:               node src/gateway.js --sections 60 --only 0-29
 */
import net from 'node:net';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { buildStadium, normalizeOptions } from './stadium.js';
import { decodeCue, encodeLine, LineFramer, MSG, nowMs, FLAG, normalizeCue } from './protocol.js';
import { seatOnset, patternId } from './patterns.js';
import { FlashLimiter, MIN_FLASH_GAP_MS, REDUCED_MIN_GAP_MS } from './safety.js';
import { parseArgs, parseRange, isMain } from './cli.js';

const WATCHDOG_MS = 3500;       // no word from the conductor for this long = connection is dead
const RECONNECT_MIN_MS = 250;
const RECONNECT_MAX_MS = 4000;
const STATS_EVERY_MS = 2000;

const stadiumCache = new Map();
/** Build the stadium once per process and share it between gateways. */
export function sharedStadium(opts = {}) {
  const key = JSON.stringify(normalizeOptions(opts));
  if (!stadiumCache.has(key)) stadiumCache.set(key, buildStadium(opts));
  return stadiumCache.get(key);
}

export class Gateway extends EventEmitter {
  constructor({ sectionId, stadium, host = '127.0.0.1', tcpPort = 7700 }) {
    super();
    this.stadium = stadium;
    this.section = stadium.sections[sectionId];
    if (!this.section) throw new RangeError(`no section ${sectionId} in this stadium model`);
    this.sectionId = sectionId;
    this.host = host;
    this.tcpPort = tcpPort;
    this.state = 'idle';
    this.stopped = true;
    this.reconnectDelay = RECONNECT_MIN_MS;
    this.onsets = new Float32Array(this.section.seats); // per-seat onset delay for the current cue
    this.lastSeq = null;
    this.current = null;
    this.config = { reduceFlashing: false };
    this.limiter = new FlashLimiter();
    this.stats = { udpPackets: 0, udpBytes: 0, tcpCues: 0, invalid: 0, gaps: 0, stale: 0, applied: 0, limited: 0, reconnects: 0 };
  }

  start() {
    this.stopped = false;
    this.connect();
    this.statsTimer = setInterval(() => {
      if (this.state === 'ready') this.send({ t: MSG.STATS, sectionId: this.sectionId, ...this.stats });
    }, STATS_EVERY_MS);
    this.statsTimer.unref();
    return this;
  }

  stop() {
    this.stopped = true;
    clearInterval(this.statsTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.watchdog);
    if (this.sock) this.sock.destroy();
    if (this.udp) { try { this.udp.close(); } catch { /* already closed */ } this.udp = null; }
    this.state = 'stopped';
  }

  // ---------------------------------------------------------------- TCP
  connect() {
    this.state = 'connecting';
    // Like Python's socket.socket() + s.connect((host, port)): the 3-way handshake starts here.
    const sock = net.createConnection({ host: this.host, port: this.tcpPort });
    this.sock = sock;
    this.framer = new LineFramer();
    sock.setNoDelay(true); // send small messages immediately (turn off Nagle's algorithm)

    sock.on('connect', () => {
      this.reconnectDelay = RECONNECT_MIN_MS;
      this.state = 'joining';
      this.send({
        t: MSG.JOIN, v: 1, sectionId: this.sectionId, code: this.section.code,
        tier: this.section.tierName, seats: this.section.seats, name: this.section.name,
      });
      this.kickWatchdog();
    });

    sock.on('data', (chunk) => {
      this.kickWatchdog();
      let msgs;
      try { msgs = this.framer.push(chunk); } catch (e) { sock.destroy(e); return; }
      for (const m of msgs) this.onMessage(m);
    });

    sock.on('error', (e) => { this.lastError = e.code || e.message; });

    sock.on('close', () => {
      clearTimeout(this.watchdog);
      if (this.sock !== sock) return;
      const wasReady = this.state === 'ready';
      this.state = 'offline';
      this.emit('offline', this.lastError);
      if (this.stopped || this.fatal) return;
      if (wasReady) this.stats.reconnects++;
      // Exponential backoff with a little randomness, so 60 gateways do not all reconnect in the same millisecond.
      const wait = this.reconnectDelay * (0.75 + Math.random() * 0.5);
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
      this.reconnectTimer = setTimeout(() => this.connect(), wait);
    });
  }

  kickWatchdog() {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.lastError = 'heartbeat timeout';
      if (this.sock) this.sock.destroy();
    }, WATCHDOG_MS);
  }

  send(msg) {
    if (this.sock && this.sock.writable) this.sock.write(encodeLine(msg));
  }

  onMessage(m) {
    switch (m.t) {
      case MSG.WELCOME:
        this.lastSeq = null; // fresh session: do not count the jump in seq as a gap
        if (m.config) this.applyConfig(m.config);
        this.bindUdp(m.udpPort).then(
          (port) => {
            this.state = 'ready';
            this.send({ t: MSG.READY, sectionId: this.sectionId, udpPort: port });
            this.emit('ready', port);
          },
          (err) => this.send({ t: MSG.BIND_FAIL, sectionId: this.sectionId, udpPort: m.udpPort, error: err.code || err.message }),
        );
        break;
      case MSG.PING:
        this.send({ t: MSG.PONG, id: m.id, ts: m.ts });
        break;
      case MSG.CUE: {
        this.stats.tcpCues++;
        let cue;
        try { cue = normalizeCue(m); } catch { this.stats.invalid++; break; }
        this.applyCue(cue, 'tcp');
        break;
      }
      case MSG.CONFIG:
        this.applyConfig(m.config || {});
        break;
      case MSG.SONG:
        this.song = m;
        break;
      case MSG.ERROR:
        this.lastError = m.reason;
        this.emit('error-msg', m);
        if (m.fatal) { this.fatal = true; this.sock.end(); }
        break;
      default:
        break;
    }
  }

  applyConfig(cfg) {
    Object.assign(this.config, cfg);
    this.limiter.minGapMs = this.config.reduceFlashing ? REDUCED_MIN_GAP_MS : MIN_FLASH_GAP_MS;
    this.limiter.maxPerWindow = this.config.reduceFlashing ? 1 : 3;
  }

  // ---------------------------------------------------------------- UDP
  /** Bind the UDP socket to the port the conductor offered (or any free port if it is taken). */
  bindUdp(port) {
    if (this.udp && this.udpPort === port) return Promise.resolve(port);
    if (this.udp) { try { this.udp.close(); } catch { /* ignore */ } }
    return new Promise((resolve, reject) => {
      // Like Python's socket.socket(AF_INET, SOCK_DGRAM) + s.bind((host, port)).
      const udp = dgram.createSocket('udp4');
      const tryBind = (p) => {
        const onErr = (err) => {
          if (err.code === 'EADDRINUSE' && p !== 0) tryBind(0); // let the OS pick a free port
          else reject(err);
        };
        udp.once('error', onErr);
        udp.bind({ port: p, address: this.host }, () => {
          udp.off('error', onErr);
          udp.on('error', (e) => { this.lastError = e.code || e.message; });
          this.udp = udp;
          this.udpPort = udp.address().port;
          resolve(this.udpPort);
        });
      };
      // Like recvfrom(): one 'message' event = exactly one datagram (UDP keeps message boundaries).
      udp.on('message', (buf) => this.onDatagram(buf));
      tryBind(port);
    });
  }

  onDatagram(buf) {
    this.stats.udpPackets++;
    this.stats.udpBytes += buf.length;
    const r = decodeCue(buf);
    if (!r.ok) { this.stats.invalid++; return; }
    this.applyCue(r.cue, 'udp');
  }

  // ---------------------------------------------------------------- cues
  applyCue(cue, via) {
    const now = nowMs();
    const lateMs = now - cue.sentAt;
    let gap = 0;
    if (this.lastSeq !== null) {
      if (cue.seq <= this.lastSeq) {
        // Older than what we already show (UDP can reorder). Never go back in time: drop it.
        this.stats.stale++;
        this.send({ t: MSG.FLASH, sectionId: this.sectionId, seq: cue.seq, via, stale: true });
        return;
      }
      gap = cue.seq - this.lastSeq - 1; // sequence numbers we never saw = lost cues
      this.stats.gaps += gap;
    }
    this.lastSeq = cue.seq;

    let limited = false;
    if ((cue.flags & FLAG.PULSE) && !this.limiter.allow(now)) {
      cue = { ...cue, flags: cue.flags & ~FLAG.PULSE }; // keep the colour, drop the flash
      limited = true;
      this.stats.limited++;
    }
    const lit = this.fanOut(cue);
    this.current = { cue, via, appliedAt: now };
    this.stats.applied++;
    this.send({
      t: MSG.FLASH, sectionId: this.sectionId, seq: cue.seq, via,
      lateMs: Math.round(lateMs * 10) / 10, lit, gap, limited,
    });
    this.emit('cue', cue, via, lateMs);
  }

  /** Work out when each seat in this section reacts. Returns how many seats light up. */
  fanOut(cue) {
    if (cue.flags & FLAG.BLACKOUT) { this.onsets.fill(-1); return 0; }
    const S = this.stadium.seats;
    const pid = patternId(cue.pattern);
    const { start, end } = this.section;
    let lit = 0;
    for (let i = start, j = 0; i < end; i++, j++) {
      const d = seatOnset(pid, cue.param, cue.beat, S, i);
      this.onsets[j] = d;
      if (d >= 0) lit++;
    }
    return lit;
  }
}

// ---------------------------------------------------------------- CLI
export function startGateways({ sections = 60, floor = 6, only, host = '127.0.0.1', port = 7700, classic = false, sticks = 200 } = {}) {
  const stadium = sharedStadium(classic ? { layout: 'classic', sticks } : { sections, floorSections: floor });
  const ids = parseRange(only, stadium.sections.length);
  const gateways = ids.map((id) => new Gateway({ sectionId: id, stadium, host, tcpPort: port }).start());
  return { stadium, gateways, stop: () => gateways.forEach((g) => g.stop()) };
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2), { sections: 60, floor: 6, only: undefined, host: '127.0.0.1', port: 7700, quiet: false, classic: false, sticks: 200 });
  const { stadium, gateways, stop } = startGateways(args);
  const first = gateways[0]?.sectionId;
  const last = gateways[gateways.length - 1]?.sectionId;
  const what = stadium.opts.layout === 'classic' ? 'lightstick gateways (classic mode)' : 'section gateways';
  console.log(`[gateways] starting ${gateways.length} ${what} (${first}-${last} of ${stadium.sections.length}) -> conductor ${args.host}:${args.port}`);
  let fatalShown = false;
  for (const g of gateways) {
    g.on('error-msg', (m) => {
      if (!fatalShown) console.error(`[gateways] conductor refused section ${g.sectionId}: ${m.reason}`);
      fatalShown = true;
    });
  }
  if (!args.quiet) {
    let lastReady = -1;
    setInterval(() => {
      const ready = gateways.filter((g) => g.state === 'ready').length;
      const sum = (k) => gateways.reduce((a, g) => a + g.stats[k], 0);
      if (ready !== lastReady || sum('udpPackets') + sum('tcpCues') > 0) {
        console.log(`[gateways] ready ${ready}/${gateways.length} | udp rx ${sum('udpPackets')} pkts | tcp cues ${sum('tcpCues')} | gaps ${sum('gaps')} | stale ${sum('stale')} | flash-limited ${sum('limited')}`);
      }
      lastReady = ready;
    }, 5000).unref();
  }
  const shutdown = () => { stop(); setTimeout(() => process.exit(0), 50); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
