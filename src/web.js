/**
 * HTTP + Server-Sent Events bridge between the conductor and the browser.
 *
 * Browsers cannot open raw TCP or UDP sockets, so the UI talks to the conductor
 * over HTTP:
 *   GET  /events      one long-lived HTTP response; the server pushes events (SSE)
 *   GET  /api/status  current metrics as JSON
 *   POST /api/...     operator commands (JSON body)
 *   GET  /, /src/*.js, /data/*.json   static files (shared modules run in the browser too)
 *
 * Only listens on 127.0.0.1. POSTs must be application/json, which a foreign web
 * page cannot send cross-origin without a CORS preflight (that we never approve).
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { directCueSheet, validateCueSheet, engineInfo } from './director.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHARED_MODULES = new Set(['protocol.js', 'patterns.js', 'stadium.js', 'safety.js', 'setlist.js']);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};
const MAX_BODY = 1024 * 1024;

function resolveStatic(urlPath) {
  if (urlPath === '/') return path.join(ROOT, 'public', 'index.html');
  const m = /^\/src\/([a-z]+\.js)$/.exec(urlPath);
  if (m) return SHARED_MODULES.has(m[1]) ? path.join(ROOT, 'src', m[1]) : null;
  const d = /^\/data\/([a-z0-9-]+\.json)$/.exec(urlPath);
  if (d) return path.join(ROOT, 'data', d[1]);
  const publicDir = path.join(ROOT, 'public');
  const file = path.resolve(publicDir, '.' + decodeURIComponent(urlPath));
  return file.startsWith(publicDir + path.sep) ? file : null; // blocks ../ path traversal
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * @param {import('./conductor.js').Conductor} conductor
 * @param {object} o
 * @param {Record<string, Function>} [o.routes] extra POST handlers: name -> (body) => result
 */
export async function startWebServer(conductor, { port = 3000, host = '127.0.0.1', routes = {}, hello = () => ({}), player = null, demo = null } = {}) {
  const clients = new Set();

  // ---- SSE plumbing --------------------------------------------------------------
  const sendEvent = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const broadcast = (event, data) => { for (const res of clients) sendEvent(res, event, data); };

  // Batch the high-rate events so the browser gets a few messages per frame, not thousands.
  let flashBatch = [];
  let packetBatch = [];
  conductor.on('flash', (f) => {
    if (clients.size) flashBatch.push([f.sectionId, f.seq, f.lateMs, f.via === 'tcp' ? 1 : 0, f.outcome === 'onTime' ? 0 : 1, f.limited ? 1 : 0]);
  });
  conductor.on('packet', (p) => { if (clients.size && packetBatch.length < 60) packetBatch.push(p); });
  conductor.on('cue', ({ cue, transport, gateways, hex }) => { if (clients.size) broadcast('cue', { ...cue, transport, gateways, hex }); });
  conductor.on('gateway', (g) => broadcast('gateway', g));
  conductor.on('state', (s) => broadcast('state', s));
  if (player) {
    player.on('show', (s) => broadcast('show', s));
    player.on('player', (p) => broadcast('player', p));
  }
  if (demo) demo.on('demo', (d) => broadcast('demo', d));
  const timers = [
    setInterval(() => { if (flashBatch.length) { broadcast('flash', flashBatch); flashBatch = []; } }, 25),
    setInterval(() => { if (packetBatch.length) { broadcast('packets', packetBatch); packetBatch = []; } }, 200),
    setInterval(() => { if (clients.size) broadcast('metrics', conductor.metrics.snapshot()); }, 500),
    setInterval(() => { for (const res of clients) res.write(': keep-alive\n\n'); }, 15000),
  ];

  // ---- commands ------------------------------------------------------------------
  const commands = {
    net: (b) => {
      if (b.transport) conductor.setTransport(b.transport);
      conductor.setNet({ lossPct: b.lossPct, latencyMs: b.latencyMs, jitterMs: b.jitterMs });
      return conductor.state();
    },
    // one-off cue (e.g. a manual flash), does not change the current look
    cue: (b) => conductor.fire({ ...conductor.look, ...b }, { pulse: !!b.pulse, manual: true, blackout: !!b.blackout }),
    // change the current look (colour, pattern, blackout ...)
    look: (b) => { conductor.setLook(b.look || {}, { fire: b.fire !== false }); return conductor.state(); },
    metronome: (b) => {
      const bpm = Number(b.bpm);
      if (bpm >= 30 && bpm <= 300) conductor.startMetronome(bpm, b.look); else conductor.stopMetronome();
      return conductor.state();
    },
    config: (b) => { conductor.setConfig(b); return conductor.state(); },
    kick: (b) => ({ kicked: conductor.kick(Number(b.sectionId)) }),
    watch: (b) => {
      const id = Number(b.sectionId);
      if (!Number.isInteger(id) || !conductor.stadium.sections[id]) throw new RangeError(`no section ${b.sectionId}`);
      conductor.watchSection = id;
      return conductor.state();
    },
    'metrics/reset': () => { conductor.metrics.reset(); return { ok: true }; },
    // AI Show Director: propose a cue sheet (nothing changes), or apply one after re-checking it
    director: async (b) => {
      if (!player) throw new Error('no show loaded');
      const index = Number(b.index);
      const song = player.show.songs[index];
      if (!song) throw new RangeError(`no song ${b.index}`);
      if (b.action === 'apply') {
        const v = validateCueSheet(song, b.sheet, player.palette);
        if (!v.ok) throw Object.assign(new Error('the cue sheet did not pass the safety and timing checks'), { errors: v.problems.map((p) => p.msg) });
        player.setTimeline(index, b.sheet, `director:${b.engine || 'unknown'}`);
        return { applied: b.sheet.cues.length };
      }
      return directCueSheet(song, player.palette);
    },
    demo: (b) => {
      if (!demo) throw new Error('demo not available');
      return b.action === 'stop' ? demo.stop() : demo.start();
    },
    // everything about the setlist: transport, live pads, edits ({ action, ... }, see ShowPlayer.command)
    show: (b) => {
      if (!player) throw new Error('no show loaded');
      return player.command(b.action, b) ?? player.playerState();
    },
    ...routes,
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      // DNS-rebinding guard: only answer requests addressed to this machine.
      const hostHeader = (req.headers.host || '').replace(/:\d+$/, '');
      if (!['localhost', '127.0.0.1', '[::1]'].includes(hostHeader)) return sendJson(res, 403, { error: 'forbidden host' });

      if (req.method === 'GET' && url.pathname === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write('retry: 1500\n\n'); // browser auto-reconnects after 1.5 s if the conductor goes away
        clients.add(res);
        sendEvent(res, 'hello', {
          show: player ? { ...player.show, version: player.version } : null,
          library: player ? player.library : null,
          player: player ? player.playerState() : null,
          demo: demo ? demo.state() : null,
          director: engineInfo(),
          state: conductor.state(), stadium: conductor.stadium.opts, addresses: conductor.addresses(), ...hello(),
        });
        sendEvent(res, 'metrics', conductor.metrics.snapshot());
        req.on('close', () => clients.delete(res));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/show') {
        if (!player) return sendJson(res, 404, { error: 'no show loaded' });
        const { version, ...show } = { ...player.show, version: player.version };
        const body = JSON.stringify(show, null, 2);
        res.writeHead(200, { 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="lightstick-show.json"' });
        return res.end(body);
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        return sendJson(res, 200, { state: conductor.state(), metrics: conductor.metrics.snapshot(), addresses: conductor.addresses() });
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
        if (!String(req.headers['content-type'] || '').startsWith('application/json')) return sendJson(res, 415, { error: 'send application/json' });
        const name = url.pathname.slice(5);
        const handler = commands[name];
        if (!handler) return sendJson(res, 404, { error: `unknown command ${name}` });
        let body;
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { return sendJson(res, e.status || 400, { error: e.message }); }
        try { return sendJson(res, 200, { ok: true, result: (await handler(body)) ?? null }); } catch (e) { return sendJson(res, 400, { error: e.message, errors: e.errors }); }
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const file = resolveStatic(url.pathname);
        if (!file) return sendJson(res, 404, { error: 'not found' });
        let data;
        try { data = await readFile(file); } catch { return sendJson(res, 404, { error: 'not found' }); }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
        return res.end(req.method === 'HEAD' ? undefined : data);
      }
      sendJson(res, 405, { error: 'method not allowed' });
    } catch (e) {
      if (!res.headersSent) sendJson(res, 500, { error: e.message });
      else res.end();
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host }, resolve);
  });

  return {
    server,
    port: server.address().port,
    broadcast,
    clients,
    close: () => new Promise((r) => {
      timers.forEach(clearInterval);
      for (const res of clients) res.end();
      server.close(() => r());
    }),
  };
}
