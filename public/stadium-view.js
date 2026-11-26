/**
 * Stadium view: ~87,000 lightsticks as glowing dots on a 2D canvas.
 *
 * What it draws is what the GATEWAYS reported, not what the conductor intended:
 * a section only changes when its gateway says "I applied cue N" (FLASH report),
 * so a lost UDP datagram really leaves that section dim for that beat, and a late
 * TCP cue really pulses out of rhythm.
 *
 * Performance plan (60 fps target):
 *  - Seat -> pixel positions are computed only when the view changes (zoom/pan/resize).
 *  - Every frame writes each visible seat into one ImageData buffer (no per-dot draw calls).
 *    The same pixels are overwritten every frame, so the buffer never needs clearing.
 *  - Sections whose cue is the same for every seat (pattern ALL) are computed once per section.
 *  - Glow ("bloom"): the dot image is halved three times and drawn back on top, scaled up,
 *    with additive blending. Works in every browser (no canvas blur filter needed).
 */
import { buildStadium } from '/src/stadium.js';
import { seatOnset, patternId, pulseLevel, restLevel, smoothstep, REDUCED_DEPTH, ATTACK_MS } from '/src/patterns.js';
import { FLAG, hexToRgb } from '/src/protocol.js';
import { FlashLimiter, MIN_FLASH_GAP_MS, REDUCED_MIN_GAP_MS } from '/src/safety.js';

// Cues remembered per section. A WAVE takes up to ~1.4 s to sweep round, and at 170 BPM a cue
// lands every 353 ms, so a seat late in the sweep may still be waiting for a cue 4-5 cues back.
// (4 was too few: those seats fell back to the idle colour. Found by inspecting real pixels, see AI_LOG M3.)
const RING = 8;
const IDLE_RGB = [70, 82, 120];    // before any cue: a dim, neutral crowd
const IDLE_LEVEL = 0.14;
const COLOR_FADE_PULSE_MS = 140;   // colour change rides on the pulse attack, never a hard cut
const MIN_ZOOM = 0.6;
const MAX_ZOOM = 14;
const ALL_ID = patternId('ALL');
const HEARTBEAT_ID = patternId('HEARTBEAT');

/** Brightness of one cue for one seat, tau ms after that seat's onset. */
function levelOf(e, lit, tau, depth) {
  if (e.blackout) return 0;
  if (e.pulse && lit) {
    let L = pulseLevel(tau, e.I, e.fade, depth);
    if (e.second && tau >= e.gap) {
      const base = restLevel(e.I, depth);
      const L2 = pulseLevel(tau - e.gap, base + (e.I - base) * 0.7, e.fade, depth);
      if (L2 > L) L = L2;
    }
    return L;
  }
  return lit ? e.I : restLevel(e.I, depth);
}

export class StadiumView {
  constructor(canvas, { onHover = () => {}, onSelect = () => {}, onStats = () => {} } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.dots = document.createElement('canvas');
    this.dctx = this.dots.getContext('2d');
    this.blur = [0, 1, 2].map(() => {
      const c = document.createElement('canvas');
      return { c, ctx: c.getContext('2d') };
    });
    this.staticLayer = document.createElement('canvas');
    this.sctx = this.staticLayer.getContext('2d');
    this.onHover = onHover;
    this.onSelect = onSelect;
    this.onStats = onStats;
    this.view = { cx: 0, cy: 0, zoom: 1 };
    this.depth = 1;
    this.reduce = false;
    this.hover = -1;
    this.selected = -1;
    this.mouse = null;
    this.pointers = new Map();
    this.dirty = true;
    this.stats = { frames: 0, workMs: 0, lastReport: performance.now(), fps: 0, ms: 0 };
    this.labelsOn = true;
    this.bindInput();
    this.resizeObserver = new ResizeObserver(() => { this.dirty = true; });
    this.resizeObserver.observe(canvas.parentElement);
    // moving the window to a screen with a different pixel density
    window.addEventListener('resize', () => { this.dirty = true; });
    this.frame = this.frame.bind(this);
    requestAnimationFrame(this.frame);
  }

  // ------------------------------------------------------------------ model
  setStadium(opts) {
    const key = JSON.stringify(opts);
    if (this.st && this.stKey === key) return;
    this.stKey = key;
    this.st = buildStadium(opts);
    const { seats, sections } = this.st;
    this.pix = new Int32Array(seats.count).fill(-1);
    this.rings = sections.map((sec) => ({
      entries: Array.from({ length: RING }, () => ({ onsets: new Float32Array(sec.seats), active: false })),
      count: 0,
      lastSeq: -1,
      limiter: new FlashLimiter(),
    }));
    this.buildGrid();
    this.resetView();
  }

  setReduceFlashing(on) {
    this.reduce = !!on;
    this.depth = on ? REDUCED_DEPTH : 1;
    for (const rs of this.rings || []) {
      rs.limiter.minGapMs = on ? REDUCED_MIN_GAP_MS : MIN_FLASH_GAP_MS;
      rs.limiter.maxPerWindow = on ? 1 : 3;
    }
  }

  /** A gateway reported that it applied `cue`. appliedAt is in the same clock as nowMs(). */
  applyCue(sectionId, cue, appliedAt, limitedAtGateway = false) {
    const rs = this.rings?.[sectionId];
    const sec = this.st?.sections[sectionId];
    if (!rs || !sec || cue.seq <= rs.lastSeq) return;
    rs.lastSeq = cue.seq;
    const prev = rs.count ? rs.entries[0] : null;
    if (prev && appliedAt < prev.appliedAt) appliedAt = prev.appliedAt;
    const e = rs.entries.pop(); // reuse the oldest buffer, no garbage per cue
    const pid = patternId(cue.pattern);
    const [r, g, b] = hexToRgb(cue.color);
    e.active = true;
    e.seq = cue.seq;
    e.appliedAt = appliedAt;
    e.r = r; e.g = g; e.b = b;
    e.hex = cue.color;
    e.pattern = cue.pattern;
    e.I = cue.intensity;
    e.fade = cue.fadeMs;
    e.blackout = !!(cue.flags & FLAG.BLACKOUT);
    e.pulse = !!(cue.flags & FLAG.PULSE) && !limitedAtGateway && !e.blackout;
    e.limited = limitedAtGateway;
    e.second = false;
    // Third safety layer: the renderer's own limiter per section.
    if (e.pulse && !rs.limiter.allow(appliedAt)) { e.pulse = false; e.limited = true; }
    if (e.pulse && pid === HEARTBEAT_ID) {
      e.gap = cue.param || 360;
      e.second = e.gap >= MIN_FLASH_GAP_MS && rs.limiter.allow(appliedAt + e.gap);
    }
    // Fan-out: the same maths the gateway runs for its seats.
    e.uniform = pid === ALL_ID || pid === HEARTBEAT_ID || e.blackout;
    if (!e.uniform) {
      const S = this.st.seats;
      for (let i = sec.start, j = 0; i < sec.end; i++, j++) e.onsets[j] = seatOnset(pid, cue.param, cue.beat, S, i);
    }
    rs.entries.unshift(e);
    rs.count = Math.min(rs.count + 1, RING);
  }

  /** Network Lab: outline sections that are late, missing cues or offline. null = off. */
  setHealthOverlay(map) {
    this.health = map;
  }

  /** What a section shows now (for tooltips). */
  sectionLook(id) {
    const rs = this.rings?.[id];
    if (!rs || !rs.count) return null;
    const e = rs.entries[0];
    return { seq: e.seq, color: e.hex, pattern: e.pattern, blackout: e.blackout, limited: e.limited };
  }

  // ------------------------------------------------------------------ view
  get worldW() { return this.st.bounds.maxX - this.st.bounds.minX; }
  get worldH() { return this.st.bounds.maxY - this.st.bounds.minY; }

  layout() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.max(64, Math.round(rect.width * dpr));
    const H = Math.max(64, Math.round(rect.height * dpr));
    this.dpr = dpr;
    if (this.canvas.width !== W || this.canvas.height !== H) {
      for (const c of [this.canvas, this.dots, this.staticLayer]) { c.width = W; c.height = H; }
      this.blur.forEach((b, k) => { b.c.width = Math.ceil(W / 2 ** (k + 1)); b.c.height = Math.ceil(H / 2 ** (k + 1)); });
      this.img = this.dctx.createImageData(W, H);
      this.buf = new Uint32Array(this.img.data.buffer);
    }
    this.W = W;
    this.H = H;
    this.fitScale = Math.min(W / this.worldW, H / this.worldH) * 0.96;
    this.clampView();
    this.scale = this.fitScale * this.view.zoom;
  }

  clampView() {
    const v = this.view;
    v.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.zoom));
    const b = this.st.bounds;
    v.cx = Math.min(b.maxX, Math.max(b.minX, v.cx));
    v.cy = Math.min(b.maxY, Math.max(b.minY, v.cy));
  }

  toScreen(x, y) {
    return [(x - this.view.cx) * this.scale + this.W / 2, (y - this.view.cy) * this.scale + this.H / 2];
  }

  toWorld(sx, sy) {
    return [(sx - this.W / 2) / this.scale + this.view.cx, (sy - this.H / 2) / this.scale + this.view.cy];
  }

  /** Recompute seat pixel positions and the static background. Runs only when the view changes. */
  rebuild() {
    this.layout();
    const { W, H, scale } = this;
    const S = this.st.seats;
    // dot size grows with zoom; rounded dots once they are big enough
    const d = Math.max(2, Math.min(9, Math.round(scale * 0.42)));
    const offs = [];
    const c = (d - 1) / 2;
    for (let dy = 0; dy < d; dy++) {
      for (let dx = 0; dx < d; dx++) {
        if (d >= 4 && (dx - c) ** 2 + (dy - c) ** 2 > (d / 2) ** 2 + 0.25) continue;
        offs.push(dy * W + dx);
      }
    }
    this.offs = Int32Array.from(offs);
    this.dotSize = d;
    let visible = 0;
    for (let i = 0; i < S.count; i++) {
      const px = Math.round((S.x[i] - this.view.cx) * scale + W / 2 - d / 2);
      const py = Math.round((S.y[i] - this.view.cy) * scale + H / 2 - d / 2);
      if (px < 0 || py < 0 || px + d > W || py + d > H) { this.pix[i] = -1; continue; }
      this.pix[i] = py * W + px;
      visible++;
    }
    this.visible = visible;
    this.buf.fill(0);
    this.drawStatic();
    this.dirty = false;
  }

  path(ctx, pts, close = true) {
    ctx.beginPath();
    pts.forEach(([x, y], k) => {
      const [sx, sy] = this.toScreen(x, y);
      if (k === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
    });
    if (close) ctx.closePath();
  }

  drawStatic() {
    const ctx = this.sctx;
    const { W, H, dpr } = this;
    const geo = this.st.geometry;
    ctx.fillStyle = '#05060b';
    ctx.fillRect(0, 0, W, H);
    const [cx, cy] = this.toScreen(0, 0);
    const sky = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(W, H) * 0.7);
    sky.addColorStop(0, 'rgba(40, 46, 84, 0.35)');
    sky.addColorStop(1, 'rgba(5, 6, 11, 0)');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, H);

    // stands: one ring per tier
    for (const t of geo.tierOutlines) {
      ctx.beginPath();
      for (const ring of [t.outer, t.inner]) {
        ring.forEach(([x, y], k) => { const [sx, sy] = this.toScreen(x, y); if (k === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy); });
        ctx.closePath();
      }
      ctx.fillStyle = '#0c101c';
      ctx.fill('evenodd');
      ctx.strokeStyle = '#1d2436';
      ctx.lineWidth = 1 * dpr;
      ctx.stroke();
      ctx.strokeStyle = '#141a29';
      for (const [[x0, y0], [x1, y1]] of t.aisles) {
        const [a, b] = this.toScreen(x0, y0);
        const [e, f] = this.toScreen(x1, y1);
        ctx.beginPath(); ctx.moveTo(a, b); ctx.lineTo(e, f); ctx.stroke();
      }
    }
    // pitch and standing floor
    this.path(ctx, geo.pitchOutline);
    ctx.fillStyle = '#080d0e';
    ctx.fill();
    ctx.strokeStyle = '#18222a';
    ctx.lineWidth = 1 * dpr;
    ctx.stroke();
    this.path(ctx, geo.floorOutline);
    ctx.setLineDash([4 * dpr, 4 * dpr]);
    ctx.strokeStyle = '#1b2830';
    ctx.stroke();
    ctx.setLineDash([]);

    // catwalks and platforms
    const s = this.scale;
    for (const cw of geo.catwalks) {
      const [dx, dy] = cw.dir;
      const px = -dy * cw.width / 2;
      const py = dx * cw.width / 2;
      const r0 = geo.stage.r * 0.8;
      this.path(ctx, [
        [dx * r0 + px, dy * r0 + py], [cw.end[0] + px, cw.end[1] + py],
        [cw.end[0] - px, cw.end[1] - py], [dx * r0 - px, dy * r0 - py],
      ]);
      ctx.fillStyle = '#20253a';
      ctx.fill();
      ctx.strokeStyle = 'rgba(190, 200, 240, 0.55)';
      ctx.lineWidth = Math.max(1, 0.25 * s);
      ctx.stroke();
      const [ex, ey] = this.toScreen(cw.end[0], cw.end[1]);
      ctx.beginPath();
      ctx.arc(ex, ey, cw.platformR * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    // centre stage
    const r = geo.stage.r * s;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, '#454c78');
    g.addColorStop(1, '#1c2034');
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = g;
    ctx.fill();
    ctx.strokeStyle = 'rgba(220, 226, 255, 0.8)';
    ctx.lineWidth = Math.max(1.2 * dpr, 0.35 * s);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.62, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(220, 226, 255, 0.25)';
    ctx.lineWidth = 1 * dpr;
    ctx.stroke();
    if (r > 18 * dpr) {
      ctx.fillStyle = 'rgba(230, 234, 255, 0.85)';
      ctx.font = `600 ${Math.round(Math.min(r * 0.3, 14 * dpr))}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('STAGE', cx, cy);
    }
  }

  // ------------------------------------------------------------------ hit testing
  buildGrid() {
    const S = this.st.seats;
    const b = this.st.bounds;
    const cell = 4;
    const gw = Math.ceil((b.maxX - b.minX) / cell) + 1;
    const gh = Math.ceil((b.maxY - b.minY) / cell) + 1;
    const cellOf = (i) => Math.floor((S.y[i] - b.minY) / cell) * gw + Math.floor((S.x[i] - b.minX) / cell);
    const counts = new Int32Array(gw * gh + 1);
    for (let i = 0; i < S.count; i++) counts[cellOf(i) + 1]++;
    for (let k = 1; k < counts.length; k++) counts[k] += counts[k - 1];
    const items = new Int32Array(S.count);
    const fill = counts.slice();
    for (let i = 0; i < S.count; i++) items[fill[cellOf(i)]++] = i;
    this.grid = { cell, gw, gh, start: counts, items };
  }

  /** Section under a world position, or -1. */
  sectionAt(wx, wy) {
    const { cell, gw, gh, start, items } = this.grid;
    const b = this.st.bounds;
    const S = this.st.seats;
    const gx = Math.floor((wx - b.minX) / cell);
    const gy = Math.floor((wy - b.minY) / cell);
    let best = -1;
    let bestD = 3 * 3; // within 3 m of a seat
    for (let y = gy - 1; y <= gy + 1; y++) {
      if (y < 0 || y >= gh) continue;
      for (let x = gx - 1; x <= gx + 1; x++) {
        if (x < 0 || x >= gw) continue;
        const k = y * gw + x;
        for (let p = start[k]; p < start[k + 1]; p++) {
          const i = items[p];
          const d = (S.x[i] - wx) ** 2 + (S.y[i] - wy) ** 2;
          if (d < bestD) { bestD = d; best = S.section[i]; }
        }
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ input
  bindInput() {
    const cv = this.canvas;
    const css = (e) => {
      const r = cv.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    cv.addEventListener('pointerdown', (e) => {
      cv.setPointerCapture(e.pointerId);
      const [x, y] = css(e);
      this.pointers.set(e.pointerId, { x, y, x0: x, y0: y });
      this.dragged = false;
      if (this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), zoom: this.view.zoom };
      }
    });
    cv.addEventListener('pointermove', (e) => {
      const [x, y] = css(e);
      this.mouse = { x, y };
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      if (this.pointers.size === 2 && this.pinch) {
        p.x = x; p.y = y;
        const [a, b] = [...this.pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        this.zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, (this.pinch.zoom * d) / this.pinch.d / this.view.zoom);
        this.dragged = true;
        return;
      }
      const dx = x - p.x;
      const dy = y - p.y;
      if (!this.dragged && Math.hypot(x - p.x0, y - p.y0) < 4) return;
      this.dragged = true;
      p.x = x; p.y = y;
      this.view.cx -= (dx * this.dpr) / this.scale;
      this.view.cy -= (dy * this.dpr) / this.scale;
      this.dirty = true;
    });
    const end = (e) => {
      const had = this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = null;
      if (had && !this.dragged && e.type === 'pointerup') {
        const [x, y] = css(e);
        const id = this.sectionAt(...this.toWorld(x * this.dpr, y * this.dpr));
        this.select(id === this.selected ? -1 : id);
      }
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    cv.addEventListener('pointerleave', () => { this.mouse = null; });
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      const [x, y] = css(e);
      this.zoomAt(x, y, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
    }, { passive: false });
    cv.addEventListener('dblclick', () => this.resetView());
    cv.addEventListener('keydown', (e) => {
      const step = 60 / this.scale * this.dpr;
      const k = e.key;
      if (k === 'ArrowLeft') this.view.cx -= step;
      else if (k === 'ArrowRight') this.view.cx += step;
      else if (k === 'ArrowUp') this.view.cy -= step;
      else if (k === 'ArrowDown') this.view.cy += step;
      else if (k === '+' || k === '=') this.zoomBy(1.25);
      else if (k === '-' || k === '_') this.zoomBy(0.8);
      else if (k === '0') this.resetView();
      else if (k === 'Escape') this.select(-1);
      else return;
      e.preventDefault();
      e.stopPropagation();
      this.dirty = true;
    });
  }

  zoomAt(cssX, cssY, factor) {
    if (!this.st) return;
    const sx = cssX * this.dpr;
    const sy = cssY * this.dpr;
    const [wx, wy] = this.toWorld(sx, sy);
    this.view.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.view.zoom * factor));
    const s = this.fitScale * this.view.zoom;
    this.view.cx = wx - (sx - this.W / 2) / s;
    this.view.cy = wy - (sy - this.H / 2) / s;
    this.dirty = true;
  }

  zoomBy(f) {
    const r = this.canvas.getBoundingClientRect();
    this.zoomAt(r.width / 2, r.height / 2, f);
  }

  resetView() {
    const b = this.st ? this.st.bounds : { minX: 0, maxX: 0, minY: 0, maxY: 0 };
    this.view = { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, zoom: 1 }; // centre of the model
    this.dirty = true;
  }

  select(id) {
    this.selected = id;
    this.onSelect(id);
  }

  // ------------------------------------------------------------------ frame
  frame(ts) {
    requestAnimationFrame(this.frame);
    if (!this.st) return;
    const t0 = performance.now();
    if (this.dirty) this.rebuild(); // set by zoom/pan and by the ResizeObserver
    const now = performance.timeOrigin + performance.now();
    this.paintSeats(now);
    this.compose();
    this.drawOverlay();
    // hover is resolved once per frame, not on every mouse event
    if (this.mouse && !this.pointers.size) {
      const id = this.sectionAt(...this.toWorld(this.mouse.x * this.dpr, this.mouse.y * this.dpr));
      if (id !== this.hover) { this.hover = id; this.onHover(id, this.mouse.x, this.mouse.y); } else if (id >= 0) this.onHover(id, this.mouse.x, this.mouse.y, true);
    } else if (!this.mouse && this.hover !== -1) {
      this.hover = -1;
      this.onHover(-1);
    }
    const st = this.stats;
    st.frames++;
    st.workMs += performance.now() - t0;
    if (ts - st.lastReport >= 1000) {
      st.fps = (st.frames * 1000) / (ts - st.lastReport);
      st.ms = st.workMs / st.frames;
      st.frames = 0;
      st.workMs = 0;
      st.lastReport = ts;
      this.onStats({ fps: st.fps, ms: st.ms, seats: this.visible, dot: this.dotSize, width: this.W, height: this.H });
    }
  }

  paintSeats(now) {
    const buf = this.buf;
    const pix = this.pix;
    const offs = this.offs;
    const nOff = offs.length;
    const depth = this.depth;
    const sections = this.st.sections;
    for (let s = 0; s < sections.length; s++) {
      const sec = sections[s];
      const rs = this.rings[s];
      const E = rs.entries;
      const count = rs.count;
      // Fast path: every remembered cue is the same for all seats of this section.
      let uniform = true;
      for (let k = 0; k < count; k++) if (!E[k].uniform) { uniform = false; break; }
      if (uniform) {
        const v = this.shade(E, count, 0, now, depth, true);
        for (let i = sec.start; i < sec.end; i++) {
          const p = pix[i];
          if (p < 0) continue;
          for (let o = 0; o < nOff; o++) buf[p + offs[o]] = v;
        }
        continue;
      }
      for (let i = sec.start, j = 0; i < sec.end; i++, j++) {
        const p = pix[i];
        if (p < 0) continue;
        const v = this.shade(E, count, j, now, depth, false);
        for (let o = 0; o < nOff; o++) buf[p + offs[o]] = v;
      }
    }
  }

  /** Colour of seat j (0-based within its section) as a packed ABGR pixel. */
  shade(E, count, j, now, depth, uniform) {
    let cur = null;
    let prev = null;
    let onC = 0;
    let onP = 0;
    let litC = true;
    let litP = true;
    for (let k = 0; k < count; k++) {
      const e = E[k];
      const d = uniform || e.uniform ? 0 : e.onsets[j];
      const on = e.appliedAt + (d > 0 ? d : 0);
      if (now >= on) {
        cur = e; onC = on; litC = d >= 0;
        if (k + 1 < count) {
          prev = E[k + 1];
          const dp = uniform || prev.uniform ? 0 : prev.onsets[j];
          onP = prev.appliedAt + (dp > 0 ? dp : 0);
          litP = dp >= 0;
        }
        break;
      }
    }
    if (!cur && count) {
      // No remembered cue has reached this seat yet: show the oldest one, settled, rather than idle.
      cur = E[count - 1];
      onC = -1e9;
      litC = uniform || cur.uniform ? true : cur.onsets[j] >= 0;
    }
    let r; let g; let b; let L;
    if (!cur) {
      r = IDLE_RGB[0]; g = IDLE_RGB[1]; b = IDLE_RGB[2];
      L = IDLE_LEVEL;
    } else {
      const tau = now - onC;
      const Lc = levelOf(cur, litC, tau, depth);
      let Lp = IDLE_LEVEL;
      let pr = IDLE_RGB[0]; let pg = IDLE_RGB[1]; let pb = IDLE_RGB[2];
      if (prev) { Lp = levelOf(prev, litP, now - onP, depth); pr = prev.r; pg = prev.g; pb = prev.b; }
      const pulse = cur.pulse && litC;
      const kl = smoothstep(tau / (pulse ? ATTACK_MS : Math.max(cur.fade, 60)));
      const kc = pulse ? smoothstep(tau / COLOR_FADE_PULSE_MS) : kl;
      L = Lp + (Lc - Lp) * kl;
      r = pr + (cur.r - pr) * kc;
      g = pg + (cur.g - pg) * kc;
      b = pb + (cur.b - pb) * kc;
    }
    // LED look: colour times brightness, plus a little white in the hot core of a pulse
    let R = r * L; let G = g * L; let B = b * L;
    if (L > 0.82) {
      const w = (L - 0.82) * 1.6;
      R += (255 - R) * w * 0.25; G += (255 - G) * w * 0.25; B += (255 - B) * w * 0.25;
    }
    return (0xff000000 | (Math.min(255, B) << 16) | (Math.min(255, G) << 8) | Math.min(255, R)) >>> 0;
  }

  compose() {
    const { W, H } = this;
    this.dctx.putImageData(this.img, 0, 0);
    // bloom: halve three times (each halving averages 2x2 pixels, so no dot is skipped)
    let src = this.dots;
    for (const b of this.blur) {
      b.ctx.clearRect(0, 0, b.c.width, b.c.height);
      b.ctx.drawImage(src, 0, 0, b.c.width, b.c.height);
      src = b.c;
    }
    const ctx = this.ctx;
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.drawImage(this.staticLayer, 0, 0);
    ctx.globalCompositeOperation = 'lighter';
    ctx.imageSmoothingEnabled = true;
    // Glow strength: enough for a soft halo, not so much that additive blending pushes every
    // channel to 255 (at 0.9 + 0.9 + 0.7 a green pulse washed out to near-white; see AI_LOG M7).
    ctx.globalAlpha = 0.6;
    ctx.drawImage(this.blur[2].c, 0, 0, W, H);
    ctx.globalAlpha = 0.4;
    ctx.drawImage(this.blur[1].c, 0, 0, W, H);
    ctx.globalAlpha = 1;
    ctx.drawImage(this.dots, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
  }

  drawOverlay() {
    const ctx = this.ctx;
    const dpr = this.dpr;
    const secs = this.st.sections;
    if (this.labelsOn && this.view.zoom >= 1.7) {
      ctx.font = `600 ${Math.round(10 * dpr)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const s of secs) {
        const [x, y] = this.toScreen(s.cx, s.cy);
        if (x < 0 || y < 0 || x > this.W || y > this.H) continue;
        ctx.lineWidth = 3 * dpr;
        ctx.strokeStyle = 'rgba(5, 6, 11, 0.75)';
        ctx.strokeText(s.code, x, y);
        ctx.fillStyle = 'rgba(235, 238, 250, 0.9)';
        ctx.fillText(s.code, x, y);
      }
    }
    if (this.health) {
      // status colours + a symbol, so colour is never the only signal
      const STYLE = { late: ['#fab219', [6 * dpr, 4 * dpr], '◔'], miss: ['#d03b3b', [], '✕'], off: ['#8a91a6', [2 * dpr, 3 * dpr], '⊘'] };
      ctx.font = `700 ${Math.round(12 * dpr)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const s of secs) {
        const st = STYLE[this.health[s.id]];
        if (!st) continue;
        this.path(ctx, s.outline);
        if (this.health[s.id] === 'off') { ctx.fillStyle = 'rgba(5, 6, 11, 0.6)'; ctx.fill(); }
        ctx.setLineDash(st[1]);
        ctx.lineWidth = 2 * dpr;
        ctx.strokeStyle = st[0];
        ctx.stroke();
        ctx.setLineDash([]);
        const [x, y] = this.toScreen(s.cx, s.cy);
        ctx.lineWidth = 3 * dpr;
        ctx.strokeStyle = 'rgba(5, 6, 11, 0.85)';
        ctx.strokeText(st[2], x, y);
        ctx.fillStyle = st[0];
        ctx.fillText(st[2], x, y);
      }
    }
    for (const [id, dash, alpha] of [[this.selected, [], 0.95], [this.hover, [5 * dpr, 4 * dpr], 0.75]]) {
      if (id < 0 || !secs[id]) continue;
      this.path(ctx, secs[id].outline);
      ctx.setLineDash(dash);
      ctx.lineWidth = 2 * dpr;
      ctx.strokeStyle = `rgba(255, 255, 255, ${alpha})`;
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
}
