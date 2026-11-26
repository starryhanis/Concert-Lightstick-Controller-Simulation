#!/usr/bin/env node
/**
 * Dev tool: take the README screenshots, reproducibly.
 *
 *   node tools/screenshots.js            (needs Node 22+ for the built-in WebSocket, and Google Chrome)
 *
 * Starts the app on spare ports, opens headless Chrome, drives it through the
 * Chrome DevTools Protocol (a JSON protocol over a WebSocket), and saves PNGs to
 * docs/screenshots/. Not part of the app; nothing here is needed to run the show.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'screenshots');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const HTTP = 3400;
const W = 1440;
const H = 900;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (typeof WebSocket === 'undefined') { console.error('Needs Node 22+ (built-in WebSocket).'); process.exit(1); }
if (!existsSync(CHROME)) { console.error(`Chrome not found at ${CHROME}. Set CHROME=/path/to/chrome.`); process.exit(1); }
mkdirSync(OUT, { recursive: true });

// 1. the app, on spare ports so it does not clash with a running `npm start`
const app = spawn(process.execPath, [path.join(ROOT, 'src/conductor.js'), '--http', String(HTTP), '--tcp-port', '7750', '--udp-port', '7751'], { cwd: ROOT, stdio: 'ignore' });
const gws = spawn(process.execPath, [path.join(ROOT, 'src/gateway.js'), '--port', '7750', '--quiet'], { cwd: ROOT, stdio: 'ignore' });
const base = `http://localhost:${HTTP}`;
const api = (p, body) => fetch(`${base}/api/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// 2. headless Chrome with its own throw-away profile
const profile = mkdtempSync(path.join(os.tmpdir(), 'lightstick-shots-'));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
  '--no-default-browser-check', '--hide-scrollbars', `--window-size=${W},${H}`, 'about:blank'], { stdio: 'ignore' });
const cleanup = () => { chrome.kill(); app.kill(); gws.kill(); setTimeout(() => rmSync(profile, { recursive: true, force: true }), 500); };
process.on('SIGINT', () => { cleanup(); process.exit(130); });

try {
  let port;
  for (let i = 0; i < 50 && !port; i++) {
    try { port = readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { await sleep(100); }
  }
  for (let i = 0; i < 60; i++) {
    try { const s = await (await fetch(`${base}/api/status`)).json(); if (s.metrics.gateways.ready === 60) break; } catch { /* starting */ }
    await sleep(250);
  }
  const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let nextId = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const js = async (expression) => (await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value;
  const shot = async (name, clipSelector) => {
    const params = { format: 'png' };
    if (clipSelector) {
      const r = await js(`(() => { const b = document.querySelector(${JSON.stringify(clipSelector)}).getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; })()`);
      params.clip = { ...r, scale: 1 };
    }
    const { data } = await cdp('Page.captureScreenshot', params);
    writeFileSync(path.join(OUT, name), Buffer.from(data, 'base64'));
    console.log(`  saved docs/screenshots/${name}`);
  };

  await cdp('Page.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: base });
  await sleep(1500);
  // a returning operator: warning acknowledged, tour seen
  await js(`localStorage.setItem('ls.safetyAck', 'ok'); localStorage.setItem('ls.toured', '1'); localStorage.setItem('ls.mode', 'show'); true`);
  await cdp('Page.reload');
  await sleep(2000);

  // Show mode: MIC Drop playing, first green chorus
  await api('show', { action: 'load', index: 11, play: true });
  await api('show', { action: 'seek', t: 66.6 });
  await sleep(4000);
  await shot('show-mode.png');

  // Network Lab: UDP with 30% loss, then TCP with 30% loss
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true })); true`);
  await api('net', { transport: 'udp', lossPct: 30 });
  await api('metrics/reset', {});
  await js(`document.querySelector('#health-overlay').click(); true`);
  await sleep(8000);
  await shot('lab-udp-30.png');
  await js(`document.querySelector('#anatomy').scrollIntoView({ block: 'center' }); true`);
  await sleep(600);
  await shot('packet-anatomy.png', '#anatomy');
  await api('net', { transport: 'tcp', lossPct: 30 });
  await api('metrics/reset', {});
  await js(`document.querySelector('.side').scrollTop = 0; true`);
  await sleep(9000);
  await shot('lab-tcp-30.png');

  // Demo: a caption mid-way, then the summary card
  await js(`document.querySelector('#health-overlay').click(); true`);
  await api('net', { transport: 'udp', lossPct: 0 });
  await api('demo', { action: 'start' });
  await sleep(40000);
  await shot('demo-caption.png');
  await sleep(40000);
  await shot('demo-summary.png');
  ws.close();
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  cleanup();
}
