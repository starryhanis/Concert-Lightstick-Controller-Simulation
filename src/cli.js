// Tiny helpers for the command-line entry points (no dependencies).
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/**
 * "--sections 60 --transport=tcp --no-open" -> { sections: 60, transport: 'tcp', open: false }
 * Numbers are converted when the default is a number.
 */
export function parseArgs(argv, defaults = {}) {
  const out = { ...defaults };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    let [k, v] = a.slice(2).split(/=(.*)/s, 2);
    if (k.startsWith('no-') && v === undefined) { out[camel(k.slice(3))] = false; continue; }
    if (v === undefined) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { v = next; i++; } else v = true;
    }
    const key = camel(k);
    out[key] = typeof defaults[key] === 'number' ? Number(v) : v;
  }
  return out;
}

/** "0-29,40,45-47" -> [0..29, 40, 45, 46, 47] */
export function parseRange(spec, max) {
  if (spec === undefined || spec === true || spec === '') return Array.from({ length: max }, (_, i) => i);
  const ids = new Set();
  for (const part of String(spec).split(',')) {
    const [a, b] = part.split('-').map((x) => parseInt(x, 10));
    if (Number.isNaN(a)) continue;
    // "5" has no b: Number.isNaN(undefined) is false, so check for undefined explicitly
    const hi = b === undefined || Number.isNaN(b) ? a : b;
    for (let i = a; i <= hi; i++) if (i >= 0 && i < max) ids.add(i);
  }
  return [...ids].sort((x, y) => x - y);
}

/** True when this module is the script being run (node src/x.js), not an import. */
export function isMain(metaUrl) {
  if (!process.argv[1]) return false;
  try { return pathToFileURL(realpathSync(process.argv[1])).href === metaUrl; } catch { return false; }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
