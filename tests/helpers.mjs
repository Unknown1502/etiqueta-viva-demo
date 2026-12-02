import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { documentHash, sha256Hex } from '../src/canonical.js';

const here = dirname(fileURLToPath(import.meta.url));
// The legacy validator (src/packages.js, kept for the employer-site builder, DEC-031) still expects the pre-DEC-036 package shape, so its tests read a
// frozen copy of the old fixtures. The supported TypeScript app uses tests/fixtures, regenerated in the worker-safe shape.
export const fx = (name) => JSON.parse(readFileSync(join(here, 'fixtures-legacy', name), 'utf8'));
export const fxText = (name) => readFileSync(join(here, 'fixtures-legacy', name), 'utf8');
export const clone = (o) => structuredClone(o);
export const pkg = () => clone(fx('package.synthetic.json'));
export const index = () => clone(fx('index.json'));

/** Recompute the package hash after a mutation so a test exercises the specific check, not just the hash check. */
export async function rehash(p) { p.contentHash = await documentHash(p, 'contentHash'); return p; }
export async function setEs(s, text) { s.es = text; s.esSha256 = await sha256Hex(text); }

/** Fake network over the fixtures directory. */
export function fakeFetch(map, { failAll = false } = {}) {
  const calls = [];
  const f = async (url) => { calls.push(url); if (failAll) throw new Error('offline'); if (!(url in map)) throw new Error('404 ' + url); return typeof map[url] === 'string' ? map[url] : JSON.stringify(map[url]); };
  f.calls = calls;
  return f;
}
