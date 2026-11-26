#!/usr/bin/env node
/**
 * npm start: launch the conductor and the section gateways as separate
 * processes, then open the browser.
 *
 *   node start.js [--sections 60] [--floor 6] [--gateway-procs 1] [--http 3000] [--no-open]
 *
 * Run the pieces yourself instead (e.g. in two terminals):
 *   node src/conductor.js --sections 60
 *   node src/gateway.js   --sections 60
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, sleep } from './src/cli.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2), { sections: 60, floor: 6, gatewayProcs: 1, http: 3000, open: true, transport: 'udp', classic: false, sticks: 200 });
const children = [];
let shuttingDown = false;

function run(name, script, argv) {
  const child = spawn(process.execPath, [path.join(ROOT, script), ...argv], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = (stream, out) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) out.write(l.startsWith('[') ? `${l}\n` : `[${name}] ${l}\n`);
    });
  };
  prefix(child.stdout, process.stdout);
  prefix(child.stderr, process.stderr);
  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      console.error(`[start] ${name} exited (${signal || code}). Stopping everything.`);
      shutdown(1);
    }
  });
  children.push(child);
  return child;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const c of children) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 300);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

// classic mode: one gateway per lightstick (default 200), to compare with section gateways
const common = args.classic
  ? ['--classic', '--sticks', String(args.sticks)]
  : ['--sections', String(args.sections), '--floor', String(args.floor)];
const gatewayCount = args.classic ? args.sticks : args.sections;
run('conductor', 'src/conductor.js', [...common, '--http', String(args.http), '--transport', args.transport]);

// Split the sections over N gateway processes (default 1 process with all gateways).
const procs = Math.max(1, Math.min(8, Number(args.gatewayProcs) || 1));
const per = Math.ceil(gatewayCount / procs);
for (let p = 0; p < procs; p++) {
  const from = p * per;
  const to = Math.min(gatewayCount, from + per) - 1;
  if (from > to) break;
  run(procs > 1 ? `gateways-${p + 1}` : 'gateways', 'src/gateway.js', [...common, '--only', `${from}-${to}`]);
}

// Wait until the web server answers, then open the browser.
const url = `http://localhost:${args.http}`;
for (let i = 0; i < 50; i++) {
  try {
    const r = await fetch(`${url}/api/status`);
    if (r.ok) break;
  } catch { /* not up yet */ }
  await sleep(200);
}
console.log(`[start] open ${url}   (Ctrl+C stops everything)`);
if (args.open) {
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const openArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  spawn(opener, openArgs, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}
