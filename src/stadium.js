/**
 * Procedural stadium model.
 *
 * An APPROXIMATE, original layout of a large oval national stadium with about
 * 87,400 places: three tiers around a pitch, a 360-degree centre stage and four
 * catwalks running toward the corners. It is not an official seat map.
 *
 * Shared by gateways (Node) and the stadium view (browser). Deterministic: the
 * same options always give the same seats.
 *
 * Units are metres. Origin is the centre of the pitch. x points east (right),
 * y points SOUTH (down), so the numbers can be drawn straight onto a canvas.
 * Angles are measured clockwise from north as a fraction of a turn (0..1).
 */

export const TIER_NAMES = Object.freeze(['floor', 'lower', 'middle', 'upper']);

export const DEFAULTS = Object.freeze({
  sections: 60,       // total section gateways, floor included (40-90)
  floorSections: 6,   // 0 (no floor crowd), 4, 6 or 8
  totalSeats: 87400,  // floor + bowl
  floorSeats: 12000,  // standing places on the pitch
  seed: 2026,
});

export const LIMITS = Object.freeze({ minSections: 40, maxSections: 90, floorSectionChoices: [0, 4, 6, 8] });

const SUPER_N = 2.4;            // 2 = ellipse; a bit more gives a squarer, bowl-like oval
const INNER = { a: 72, b: 54 }; // front row of the lower tier, metres from centre
const BANDS = [                 // depth behind the front row, in metres
  { tier: 1, from: 0, to: 22, share: 0.38 },
  { tier: 2, from: 25, to: 41, share: 0.27 },
  { tier: 3, from: 44, to: 66, share: 0.35 },
];
const ROW_STEP = 0.85; // metres between rows
const AISLE_M = 1.2;   // aisle width between sections
const FLOOR = { a: 58, b: 39, n: 4 }; // standing area on the pitch (rounded rectangle)

export const STAGE = Object.freeze({
  r: 9,                 // centre stage radius
  barrier: 1.5,         // gap between stage and crowd
  catwalkWidth: 3,
  catwalkLength: 50,    // centre to the platform at the end of each catwalk
  platformR: 4,
  corners: Object.freeze([[46, -30], [46, 30], [-46, 30], [-46, -30]]), // NE, SE, SW, NW
});

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fraction of a turn, clockwise from north (y is down, so atan2 already turns clockwise). */
export function turnOf(x, y) {
  let u = (Math.atan2(y, x) + Math.PI / 2) / (2 * Math.PI);
  u -= Math.floor(u);
  return u >= 1 ? 0 : u;
}

/** Point on a superellipse |x/a|^n + |y/b|^n = 1 at parameter t (t = -pi/2 is north). */
function sePoint(a, b, n, t) {
  const c = Math.cos(t);
  const s = Math.sin(t);
  return [a * Math.sign(c) * Math.abs(c) ** (2 / n), b * Math.sign(s) * Math.abs(s) ** (2 / n)];
}

/** Distance from centre to a superellipse along polar direction phi (closed form). */
export function seRadius(a, b, n, phi) {
  const c = Math.abs(Math.cos(phi)) / a;
  const s = Math.abs(Math.sin(phi)) / b;
  return 1 / (c ** n + s ** n) ** (1 / n);
}

/** Arc-length table for a closed superellipse, starting at north and going clockwise. */
function makeCurve(a, b, n, samples = 1440) {
  const pts = new Float64Array(samples * 2);
  const cum = new Float64Array(samples + 1);
  for (let k = 0; k < samples; k++) {
    const [x, y] = sePoint(a, b, n, -Math.PI / 2 + (2 * Math.PI * k) / samples);
    pts[2 * k] = x;
    pts[2 * k + 1] = y;
  }
  for (let k = 1; k <= samples; k++) {
    const j = k % samples;
    cum[k] = cum[k - 1] + Math.hypot(pts[2 * j] - pts[2 * k - 2], pts[2 * j + 1] - pts[2 * k - 1]);
  }
  return { pts, cum, samples, length: cum[samples] };
}

/** Point at arc length s along a curve from makeCurve. */
function pointAt(curve, s) {
  const { pts, cum, samples, length } = curve;
  s = ((s % length) + length) % length;
  let lo = 0;
  let hi = samples;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= s) lo = mid; else hi = mid;
  }
  const f = (s - cum[lo]) / (cum[lo + 1] - cum[lo] || 1);
  const j = (lo + 1) % samples;
  return [pts[2 * lo] + (pts[2 * j] - pts[2 * lo]) * f, pts[2 * lo + 1] + (pts[2 * j + 1] - pts[2 * lo + 1]) * f];
}

function outlinePoints(a, b, n, count = 240) {
  const out = [];
  for (let k = 0; k < count; k++) out.push(sePoint(a, b, n, -Math.PI / 2 + (2 * Math.PI * k) / count));
  return out;
}

const catwalkDirs = STAGE.corners.map(([x, y]) => {
  const len = Math.hypot(x, y);
  return [x / len, y / len];
});
const catwalkTurns = catwalkDirs.map(([dx, dy]) => turnOf(dx, dy)); // NE, SE, SW, NW

function turnDistance(u, v) {
  const d = Math.abs(u - v) % 1;
  return Math.min(d, 1 - d);
}

/** True if a floor position is free of stage, catwalks and platforms, and inside the floor. */
function floorAllowed(x, y) {
  if (Math.abs(x / FLOOR.a) ** FLOOR.n + Math.abs(y / FLOOR.b) ** FLOOR.n > 1) return false;
  const keepOut = 1.2;
  if (Math.hypot(x, y) < STAGE.r + STAGE.barrier) return false;
  for (const [dx, dy] of catwalkDirs) {
    const along = x * dx + y * dy;
    const perp = Math.abs(x * dy - y * dx);
    if (along > 0 && along < STAGE.catwalkLength && perp < STAGE.catwalkWidth / 2 + keepOut) return false;
    if (Math.hypot(x - dx * STAGE.catwalkLength, y - dy * STAGE.catwalkLength) < STAGE.platformR + keepOut) return false;
  }
  return true;
}

/** Convex hull (monotone chain) of a section's seats, used to outline floor sections. */
function convexHull(seats, start, end) {
  const pts = [];
  for (let i = start; i < end; i++) pts.push([seats.x[i], seats.y[i]]);
  pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let k = pts.length - 1; k >= 0; k--) {
    const p = pts[k];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/** Polygon around a section (metres): a ring segment for bowl tiers, a hull for the floor. */
function sectionOutline(s, seats) {
  const r1 = (v) => Math.round(v * 10) / 10;
  if (s.tier === 0) return convexHull(seats, s.start, s.end).map(([x, y]) => [r1(x), r1(y)]);
  const band = BANDS[s.tier - 1];
  const steps = 10;
  const pts = [];
  const at = (u, d) => {
    const phi = u * 2 * Math.PI - Math.PI / 2;
    const r = seRadius(INNER.a + d, INNER.b + d, SUPER_N, phi);
    return [r1(r * Math.cos(phi)), r1(r * Math.sin(phi))];
  };
  for (let k = 0; k <= steps; k++) pts.push(at(s.uStart + ((s.uEnd - s.uStart) * k) / steps, band.from));
  for (let k = steps; k >= 0; k--) pts.push(at(s.uStart + ((s.uEnd - s.uStart) * k) / steps, band.to));
  return pts;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export function normalizeOptions(opts = {}) {
  if (opts.layout === 'classic') {
    // classic mode: one lightstick per gateway (one TCP + one UDP socket per stick)
    return { layout: 'classic', sticks: Math.round(Math.min(400, Math.max(20, Number(opts.sticks) || 200))) };
  }
  const o = { ...DEFAULTS, ...opts, layout: 'stadium' };
  o.sections = Math.round(Math.min(LIMITS.maxSections, Math.max(LIMITS.minSections, Number(o.sections) || DEFAULTS.sections)));
  // snap to the nearest supported floor split
  o.floorSections = LIMITS.floorSectionChoices.reduce((best, c) =>
    Math.abs(c - o.floorSections) < Math.abs(best - o.floorSections) ? c : best, 6);
  o.totalSeats = Math.round(Math.min(150000, Math.max(5000, Number(o.totalSeats) || DEFAULTS.totalSeats)));
  o.floorSeats = o.floorSections === 0 ? 0 : Math.round(Math.min(o.totalSeats * 0.4, Math.max(0, Number(o.floorSeats) || 0)));
  o.seed = (Number(o.seed) || DEFAULTS.seed) >>> 0;
  return o;
}

/** How many bowl sections each tier gets. */
function tierSectionCounts(bowlSections) {
  const base = Math.floor(bowlSections / 3);
  const rem = bowlSections - base * 3;
  return [base + (rem >= 1 ? 1 : 0), base, base + (rem >= 2 ? 1 : 0)]; // lower, middle, upper
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

/**
 * Build the seat model.
 * @returns {{opts, seats, sections, tiers, geometry, totals, bounds}}
 *   seats: typed arrays of length seats.count, grouped so each section is a
 *          contiguous index range [section.start, section.end).
 */
export function buildStadium(options = {}) {
  const opts = normalizeOptions(options);
  if (opts.layout === 'classic') return buildClassic(opts);
  const rand = mulberry32(opts.seed);
  const bowlSeats = opts.totalSeats - opts.floorSeats;
  const tierCounts = tierSectionCounts(opts.sections - opts.floorSections);

  // Temporary per-seat columns (plain arrays while we do not know the final count).
  const T = { x: [], y: [], tier: [], localSection: [], row: [], ring: [], blockIndex: [], checker: [], corner: [] };
  const push = (x, y, tier, localSection, row, ring, blockIndex, checker, corner) => {
    T.x.push(x); T.y.push(y); T.tier.push(tier); T.localSection.push(localSection); T.row.push(row);
    T.ring.push(ring); T.blockIndex.push(blockIndex); T.checker.push(checker); T.corner.push(corner);
  };

  // ---- bowl: three tiers of rows ---------------------------------------
  const tierSectionBounds = []; // per tier: array of S+1 turn values
  let ring = 1;
  BANDS.forEach((band, bi) => {
    const S = tierCounts[bi];
    const rows = Math.floor((band.to - band.from) / ROW_STEP);
    const curves = [];
    for (let r = 0; r < rows; r++) {
      const d = band.from + (r + 0.5) * ROW_STEP;
      curves.push(makeCurve(INNER.a + d, INNER.b + d, SUPER_N));
    }
    // Sections: equal arc length along the middle row, starting at north.
    const mid = curves[rows >> 1];
    const bounds = [0];
    for (let k = 1; k < S; k++) bounds.push(turnOf(...pointAt(mid, (k * mid.length) / S)));
    bounds.push(1);
    tierSectionBounds.push(bounds);

    const totalLen = curves.reduce((sum, c) => sum + c.length, 0);
    const target = bowlSeats * band.share;
    for (let r = 0; r < rows; r++) {
      const c = curves[r];
      const aisleFraction = Math.min(0.5, (S * AISLE_M) / c.length);
      const n = Math.round(((target * c.length) / totalLen) / (1 - aisleFraction));
      const step = c.length / n;
      for (let j = 0; j < n; j++) {
        const [x, y] = pointAt(c, (j + 0.5) * step);
        const u = turnOf(x, y);
        let k = 0;
        while (k < S - 1 && u >= bounds[k + 1]) k++;
        const dist = Math.hypot(x, y);
        const nearest = Math.min(turnDistance(u, bounds[k]), turnDistance(u, bounds[k + 1]));
        if (nearest * 2 * Math.PI * dist < AISLE_M / 2) continue; // seat falls in an aisle
        const cornerLane = catwalkTurns.some((cu) => turnDistance(u, cu) * 2 * Math.PI < 0.15) ? 1 : 0;
        push(x, y, band.tier, k, r, ring + r, k, (k + Math.floor(r / 4)) & 1, cornerLane);
      }
    }
    ring += rows;
  });

  // ---- floor: standing crowd on the pitch --------------------------------
  const F = opts.floorSections;
  const floorWedges = []; // clockwise from the NW catwalk: N, E, S, W
  if (F > 0 && opts.floorSeats > 0) {
    const [uNE, uSE, uSW, uNW] = catwalkTurns;
    floorWedges.push([uNW, uNE + 1], [uNE, uSE], [uSE, uSW], [uSW, uNW]); // N wraps past north
    // estimate usable area on a 0.5 m grid, then pick a spacing that gives floorSeats
    let free = 0;
    for (let x = -FLOOR.a; x <= FLOOR.a; x += 0.5) for (let y = -FLOOR.b; y <= FLOOR.b; y += 0.5) if (floorAllowed(x, y)) free++;
    const area = free * 0.25;
    const s = Math.sqrt(area / opts.floorSeats);
    let gy = 0;
    for (let y = -FLOOR.b + s / 2; y <= FLOOR.b; y += s, gy++) {
      for (let x = -FLOOR.a + s / 2; x <= FLOOR.a; x += s) {
        const px = x + (rand() - 0.5) * s * 0.6;
        const py = y + (rand() - 0.5) * s * 0.6;
        if (!floorAllowed(px, py)) continue;
        const u = turnOf(px, py);
        // which wedge (between two catwalks) is this position in?
        let w = 0;
        for (let i = 0; i < 4; i++) {
          const [a, b] = floorWedges[i];
          const uu = u < a ? u + 1 : u;
          if (uu >= a && uu < b) { w = i; break; }
        }
        let local;
        if (F === 4) local = w;
        else if (F === 8) local = w * 2 + (Math.hypot(px, py) > 27 ? 1 : 0);
        else {
          // F === 6: split the two wide wedges (N and S) in half
          const [a, b] = floorWedges[w];
          const uu = u < a ? u + 1 : u;
          const half = uu >= (a + b) / 2 ? 1 : 0;
          local = [0, 2, 3, 5][w] + (w === 0 || w === 2 ? half : 0);
        }
        let cornerLane = 0;
        for (const [dx, dy] of catwalkDirs) {
          const along = px * dx + py * dy;
          if (along > STAGE.r && Math.abs(px * dy - py * dx) < 4.5) cornerLane = 1;
        }
        const checker = (Math.floor((px + 400) / 8) + Math.floor((py + 400) / 8)) & 1;
        push(px, py, 0, local, gy, 0, local, checker, cornerLane);
      }
    }
  }

  // ---- section table --------------------------------------------------------
  const sections = [];
  const floorNames = {
    4: ['N', 'E', 'S', 'W'],
    6: ['NW', 'NE', 'E', 'SE', 'SW', 'W'],
    8: ['N front', 'N back', 'E front', 'E back', 'S front', 'S back', 'W front', 'W back'],
  }[F] || [];
  floorNames.forEach((label, i) => sections.push({ tier: 0, index: i, code: `F${i + 1}`, name: `Floor ${label}` }));
  const prefix = ['', 'L', 'M', 'U'];
  const tierLabel = ['', 'Lower', 'Middle', 'Upper'];
  for (let t = 1; t <= 3; t++) {
    for (let k = 0; k < tierCounts[t - 1]; k++) {
      const nn = String(k + 1).padStart(2, '0');
      sections.push({
        tier: t, index: k, code: `${prefix[t]}${nn}`, name: `${tierLabel[t]} ${nn}`,
        uStart: tierSectionBounds[t - 1][k], uEnd: tierSectionBounds[t - 1][k + 1],
      });
    }
  }
  const sectionOf = new Map(sections.map((s, id) => [`${s.tier}:${s.index}`, id]));
  sections.forEach((s, id) => { s.id = id; s.tierName = TIER_NAMES[s.tier]; });

  // ---- pack into typed arrays, grouped by section (counting sort) -----------
  const n = T.x.length;
  const secOfTemp = new Uint16Array(n);
  const counts = new Uint32Array(sections.length);
  for (let i = 0; i < n; i++) {
    const id = sectionOf.get(`${T.tier[i]}:${T.localSection[i]}`);
    secOfTemp[i] = id;
    counts[id]++;
  }
  const starts = new Uint32Array(sections.length);
  for (let id = 1; id < sections.length; id++) starts[id] = starts[id - 1] + counts[id - 1];
  const cursor = starts.slice();

  const seats = {
    count: n,
    x: new Float32Array(n),
    y: new Float32Array(n),
    angleN: new Float32Array(n),  // turn clockwise from north, 0..1
    dist: new Float32Array(n),    // metres from centre stage
    distN: new Float32Array(n),   // 0 at the stage, 1 at the back of the upper tier
    tier: new Uint8Array(n),      // 0 floor, 1 lower, 2 middle, 3 upper
    section: new Uint16Array(n),
    row: new Uint16Array(n),      // row within its tier (floor: grid row)
    ring: new Uint16Array(n),     // global row: 0 floor, 1.. bowl rows from the front
    blockIndex: new Uint16Array(n),
    checker: new Uint8Array(n),
    corner: new Uint8Array(n),    // 1 if on a catwalk lane (CORNER_CHASE)
  };
  let maxDist = 0;
  for (let i = 0; i < n; i++) maxDist = Math.max(maxDist, Math.hypot(T.x[i], T.y[i]));
  for (let i = 0; i < n; i++) {
    const j = cursor[secOfTemp[i]]++;
    const x = T.x[i];
    const y = T.y[i];
    const d = Math.hypot(x, y);
    seats.x[j] = x;
    seats.y[j] = y;
    seats.angleN[j] = turnOf(x, y);
    seats.dist[j] = d;
    seats.distN[j] = d / maxDist;
    seats.tier[j] = T.tier[i];
    seats.section[j] = secOfTemp[i];
    seats.row[j] = T.row[i];
    seats.ring[j] = T.ring[i];
    seats.blockIndex[j] = T.blockIndex[i];
    seats.checker[j] = T.checker[i];
    seats.corner[j] = T.corner[i];
  }

  // ---- per-section stats ------------------------------------------------------
  for (const s of sections) {
    s.start = starts[s.id];
    s.end = starts[s.id] + counts[s.id];
    s.seats = counts[s.id];
    let cx = 0, cy = 0, rMin = Infinity, rMax = 0;
    for (let i = s.start; i < s.end; i++) {
      cx += seats.x[i]; cy += seats.y[i];
      rMin = Math.min(rMin, seats.dist[i]); rMax = Math.max(rMax, seats.dist[i]);
    }
    s.cx = s.seats ? cx / s.seats : 0;
    s.cy = s.seats ? cy / s.seats : 0;
    s.rMin = s.seats ? rMin : 0;
    s.rMax = rMax;
    s.outline = sectionOutline(s, seats);
  }

  // ---- drawing geometry for the UI -------------------------------------------
  const tierOutlines = BANDS.map((band, bi) => ({
    tier: band.tier,
    inner: outlinePoints(INNER.a + band.from, INNER.b + band.from, SUPER_N),
    outer: outlinePoints(INNER.a + band.to, INNER.b + band.to, SUPER_N),
    // radial aisle lines between sections
    aisles: tierSectionBounds[bi].slice(0, -1).map((u) => {
      const phi = u * 2 * Math.PI - Math.PI / 2;
      const r0 = seRadius(INNER.a + band.from, INNER.b + band.from, SUPER_N, phi);
      const r1 = seRadius(INNER.a + band.to, INNER.b + band.to, SUPER_N, phi);
      return [[r0 * Math.cos(phi), r0 * Math.sin(phi)], [r1 * Math.cos(phi), r1 * Math.sin(phi)]];
    }),
  }));
  const outerA = INNER.a + BANDS[2].to;
  const outerB = INNER.b + BANDS[2].to;
  const geometry = {
    approximate: true,
    stage: { r: STAGE.r },
    catwalks: catwalkDirs.map(([dx, dy], i) => ({
      dir: [dx, dy], length: STAGE.catwalkLength, width: STAGE.catwalkWidth, platformR: STAGE.platformR,
      end: [dx * STAGE.catwalkLength, dy * STAGE.catwalkLength], name: ['NE', 'SE', 'SW', 'NW'][i],
    })),
    floorOutline: outlinePoints(FLOOR.a, FLOOR.b, FLOOR.n, 180),
    pitchOutline: outlinePoints(INNER.a - 4, INNER.b - 4, SUPER_N, 240),
    tierOutlines,
  };

  const tiers = TIER_NAMES.map((name, t) => {
    const secs = sections.filter((s) => s.tier === t);
    return { tier: t, name, sections: secs.length, seats: secs.reduce((a, s) => a + s.seats, 0) };
  });

  return {
    opts,
    seats,
    sections,
    tiers,
    geometry,
    totals: { seats: n, floor: tiers[0].seats, bowl: n - tiers[0].seats, sections: sections.length },
    bounds: { minX: -outerA, maxX: outerA, minY: -outerB, maxY: outerB },
  };
}

// ---------------------------------------------------------------------------
// Classic mode: a small hall where EVERY lightstick is its own "section" with its
// own gateway, i.e. one TCP + one UDP socket per stick. Fine for 200 sticks; for
// 87,000 it would need 174,000 sockets, which is why stadium mode uses gateways.
// ---------------------------------------------------------------------------
function buildClassic(opts) {
  const n = opts.sticks;
  const cols = Math.ceil(Math.sqrt(n * 2));
  const rows = Math.ceil(n / cols);
  const pitch = 1.6;
  const y0 = 7; // first row, metres in front of the stage (stage at the origin)
  const seats = {
    count: n, x: new Float32Array(n), y: new Float32Array(n), angleN: new Float32Array(n), dist: new Float32Array(n),
    distN: new Float32Array(n), tier: new Uint8Array(n), section: new Uint16Array(n), row: new Uint16Array(n),
    ring: new Uint16Array(n), blockIndex: new Uint16Array(n), checker: new Uint8Array(n), corner: new Uint8Array(n),
  };
  let maxDist = 0;
  for (let i = 0; i < n; i++) {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const x = (c - (cols - 1) / 2) * pitch;
    const y = y0 + r * pitch;
    seats.x[i] = x; seats.y[i] = y;
    seats.dist[i] = Math.hypot(x, y);
    maxDist = Math.max(maxDist, seats.dist[i]);
    seats.angleN[i] = c / Math.max(1, cols - 1); // WAVE sweeps left to right across the hall
    seats.tier[i] = 1 + Math.min(2, Math.floor((3 * r) / rows)); // front, middle, back thirds
    seats.section[i] = i;
    seats.row[i] = r;
    seats.ring[i] = r + 1;
    seats.blockIndex[i] = c;
    seats.checker[i] = (r + c) & 1;
    seats.corner[i] = Math.abs(Math.abs(x) - (y - y0) * 0.9) < pitch * 0.9 ? 1 : 0; // two diagonals from the stage
  }
  for (let i = 0; i < n; i++) seats.distN[i] = seats.dist[i] / maxDist;
  const sections = [];
  for (let i = 0; i < n; i++) {
    const x = seats.x[i]; const y = seats.y[i]; const h = pitch * 0.42;
    sections.push({
      id: i, tier: seats.tier[i], tierName: TIER_NAMES[seats.tier[i]], index: i, code: `S${String(i + 1).padStart(3, '0')}`,
      name: `Stick ${i + 1} (row ${seats.row[i] + 1})`, start: i, end: i + 1, seats: 1, cx: x, cy: y, rMin: seats.dist[i], rMax: seats.dist[i],
      outline: [[x - h, y - h], [x + h, y - h], [x + h, y + h], [x - h, y + h]],
    });
  }
  const halfW = ((cols - 1) / 2) * pitch + 3;
  const yMax = y0 + (rows - 1) * pitch + 3;
  const hall = [[-halfW, -5], [halfW, -5], [halfW, yMax], [-halfW, yMax]];
  const tiers = TIER_NAMES.map((name, t) => {
    const secs = sections.filter((s) => s.tier === t);
    return { tier: t, name, sections: secs.length, seats: secs.length };
  });
  return {
    opts, seats, sections, tiers,
    geometry: { approximate: false, classic: true, stage: { r: 3.5 }, catwalks: [], floorOutline: hall, pitchOutline: hall, tierOutlines: [] },
    totals: { seats: n, floor: 0, bowl: n, sections: n },
    bounds: { minX: -halfW - 2, maxX: halfW + 2, minY: -7, maxY: yMax + 2 },
  };
}
