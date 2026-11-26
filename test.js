#!/usr/bin/env node
/**
 * Comparison benchmark: UDP vs TCP cue delivery, with 0% and 30% simulated loss,
 * in stadium mode (60 section gateways in a separate process, real sockets on localhost).
 *
 *   node test.js                 MIC Drop beat rate: 170 BPM, one cue per beat (~75 s)
 *   node test.js --quick         10 cues/s, 40 cues per scenario (~25 s)
 *   node test.js --bpm 85 --cues 30 --loss 20 --seed 7
 *
 * Loss is SIMULATED at the conductor (localhost never drops packets):
 *   UDP: the datagram is not sent.  TCP: 200 ms RTO, doubling per retry, head-of-line blocking.
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Conductor } from './src/conductor.js';
import { ON_TIME_MS } from './src/metrics.js';
import { nowMs } from './src/protocol.js';
import { parseArgs, sleep } from './src/cli.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2), {
  bpm: 170, cues: 48, loss: 30, seed: 42, sections: 60, floor: 6, quick: false,
  tcpPort: 7400, udpPort: 7401, udpBase: 42000, classic: false, sticks: 200,
});
if (args.quick) { args.bpm = 600; args.cues = 40; }
const intervalMs = 60000 / args.bpm;
const PALETTE = ['#43a047', '#e53935', '#ffc107']; // MIC Drop: green, red, golden yellow

const conductor = new Conductor({
  sections: args.sections, floor: args.floor, tcpPort: args.tcpPort, udpPort: args.udpPort,
  udpBasePort: args.udpBase, seed: args.seed, classic: !!args.classic, sticks: args.sticks,
});
await conductor.start();

const layoutArgs = args.classic ? ['--classic', '--sticks', String(args.sticks)] : ['--sections', String(args.sections), '--floor', String(args.floor)];
const gw = spawn(process.execPath, [path.join(ROOT, 'src/gateway.js'), ...layoutArgs, '--port', String(args.tcpPort), '--quiet'],
  { stdio: ['ignore', 'inherit', 'inherit'] });
const cleanup = async () => { gw.kill('SIGTERM'); await conductor.stop(); };
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });

// wait for every gateway to finish JOIN -> WELCOME -> READY
const total = conductor.stadium.sections.length;
const t0 = Date.now();
while (conductor.metrics.snapshot().gateways.ready < total) {
  if (Date.now() - t0 > 15000) { console.error(`only ${conductor.metrics.snapshot().gateways.ready}/${total} gateways joined`); await cleanup(); process.exit(1); }
  await sleep(100);
}

const st = conductor.stadium;
if (args.classic) {
  console.log(`\nLightstick cue delivery benchmark (CLASSIC mode: one gateway per lightstick)`);
  console.log(`  ${total} gateways (${total} TCP + ${total} UDP sockets) in a separate process, 1 lightstick each`);
} else {
  console.log(`\nLightstick cue delivery benchmark (stadium mode)`);
  console.log(`  ${total} section gateways in a separate process, ${st.totals.seats.toLocaleString('en')} places (approximate model)`);
}
console.log(`  ${args.cues} cues per scenario at ${args.bpm} cues/min (one every ${intervalMs.toFixed(0)} ms), seed ${args.seed}`);
console.log(`  on time = applied <= ${ON_TIME_MS} ms after the conductor fired it. Loss is SIMULATED.`);
console.log(`  ${os.cpus()[0]?.model ?? os.arch()}, Node ${process.version}, ${os.platform()}\n`);

async function scenario(transport, lossPct) {
  conductor.setTransport(transport);
  // Warm-up cue with no loss, so every gateway's "last seq seen" is in sync and a gap
  // left over from the previous scenario is not counted in this one.
  conductor.setNet({ lossPct: 0, latencyMs: 0, jitterMs: 0 });
  conductor.fire({ color: '#ffffff', pattern: 'ALL', intensity: 0.3 });
  await sleep(300);
  conductor.setNet({ lossPct });
  conductor.metrics.reset();
  process.stdout.write(`  running ${transport.toUpperCase()} ${lossPct}% ... `);
  const start = performance.now() + 50;
  for (let k = 0; k < args.cues; k++) {
    await sleep(Math.max(0, start + k * intervalMs - performance.now()));
    conductor.beat = k & 0xffff;
    conductor.fire({ color: PALETTE[Math.floor(k / 16) % 3], pattern: 'ALL', intensity: 1, fadeMs: 300 }, { pulse: k % 2 === 0 });
  }
  // Drain: wait for queued (retransmitting) TCP cues and the gateways' reports.
  const lastFire = Date.now();
  while (Date.now() - lastFire < 60000) {
    const queued = [...conductor.gateways.values()].reduce((a, c) => a + c.tcpQueue.length, 0);
    if (queued === 0 && (conductor.metrics.pending() === 0 || Date.now() - lastFire > 1000)) break;
    await sleep(100);
  }
  await sleep(300);
  conductor.metrics.sweep(nowMs() + 1e9); // anything still missing now is missed
  const m = conductor.metrics;
  const t = m.totals;
  const done = t.onTime + t.late + t.missed;
  const late = m.lateStats();
  console.log('done');
  return {
    transport: transport.toUpperCase(), loss: `${lossPct}%`, expected: t.expected,
    onTime: (100 * t.onTime) / done, late: (100 * t.late) / done, missed: (100 * t.missed) / done, missedCount: t.missed,
    avg: late.avg, p95: late.p95, max: late.max, gaps: t.gaps, stale: t.stale, retrans: t.retransmits,
    sent: transport === 'udp' ? t.udpPackets : t.tcpCueMsgs, dropped: t.udpDropped,
    bytesPerCue: transport === 'udp' ? (t.udpPackets ? t.udpBytes / t.udpPackets : 0) : (t.tcpCueMsgs ? t.tcpCueBytes / t.tcpCueMsgs : 0),
    limited: t.limitedAtGateways,
  };
}

const rows = [];
for (const [tr, loss] of [['udp', 0], ['udp', args.loss], ['tcp', 0], ['tcp', args.loss]]) rows.push(await scenario(tr, loss));

const cols = [
  ['Cues via', (r) => r.transport, 8], ['Loss', (r) => r.loss, 5], ['Deliveries', (r) => r.expected, 10],
  ['On time', (r) => `${r.onTime.toFixed(1)}%`, 7], ['Late', (r) => `${r.late.toFixed(1)}%`, 6], ['Missed', (r) => `${r.missed.toFixed(1)}%`, 6],
  ['Avg late', (r) => `${r.avg.toFixed(1)} ms`, 9], ['p95 late', (r) => `${r.p95.toFixed(1)} ms`, 9], ['Max late', (r) => `${r.max.toFixed(0)} ms`, 8],
  ['Gaps seen', (r) => r.gaps, 9], ['Retransmits', (r) => r.retrans, 11], ['Sent', (r) => r.sent, 5], ['Not sent', (r) => r.dropped, 8],
  ['Bytes/cue', (r) => r.bytesPerCue.toFixed(0), 9], ['Flash-limited', (r) => r.limited, 13],
];
const line = (cells) => '| ' + cells.join(' | ') + ' |';
console.log('\n' + line(cols.map(([h, , w]) => h.padEnd(w))));
console.log(line(cols.map(([, , w]) => '-'.repeat(w))));
for (const r of rows) console.log(line(cols.map(([, f, w]) => String(f(r)).padStart(w))));

console.log(`
  Gaps seen     = cues a gateway detected as missing from jumps in the sequence number (UDP only).
  Retransmits   = simulated TCP retransmissions (each costs one RTO: 200, 400, 800 ms ...).
  Bytes/cue     = payload per cue per gateway: 28-byte binary datagram vs one JSON line on TCP.
  Flash-limited = pulses a gateway turned into plain colour because they came too close together.
`);

// Sanity checks so `node test.js` fails loudly if the protocol behaviour regresses.
const [u0, uL, c0, cL] = rows;
const checks = [
  ['UDP 0%: everything on time', u0.missed === 0 && u0.onTime > 99],
  [`UDP ${args.loss}%: about ${args.loss}% missed, almost nothing late`, Math.abs(uL.missed - args.loss) < 6 && uL.late < 2],
  ['UDP: gateways detected the gaps from sequence numbers', uL.gaps > 0],
  ['TCP 0%: everything on time', c0.missed === 0 && c0.onTime > 99],
  [`TCP ${args.loss}%: nothing missed (${cL.missedCount}), but many cues late`, cL.missedCount === 0 && cL.late > args.loss / 2],
  ['TCP: always in order (no stale cues, no seq gaps)', c0.stale + cL.stale === 0 && c0.gaps + cL.gaps === 0],
];
let failed = 0;
for (const [name, ok] of checks) { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed++; }
await cleanup();
process.exit(failed ? 1 : 0);
