import { readFileSync } from 'node:fs';
import { join, normalize, sep } from 'node:path';
import packageFixture from '../tests/fixtures/package.synthetic.json';
import { evidenceKey } from '../src/lib/package-store';
import type { SavedEvidenceAsset } from '../src/types';

// SYNTHETIC evidence images written by scripts/make_app_fixtures.py (a frame and a bar; nothing from a real label).
// Vitest runs from app/ (vite.config.ts); under jsdom import.meta.url is not a file: URL, so resolve from the working directory.
const FIXTURES = join(process.cwd(), 'tests', 'fixtures');

export function fixtureBytes(path: string): Uint8Array {
  const file = normalize(join(FIXTURES, path));
  if (!file.startsWith(FIXTURES + sep)) throw new Error(`fixture path escapes the fixtures folder: ${path}`);
  return new Uint8Array(readFileSync(file));
}

export function bytesResponse(bytes: Uint8Array, type: string): Response {
  const copy = new Uint8Array(bytes.byteLength); copy.set(bytes);
  return new Response(copy.buffer, { status: 200, headers: { 'content-type': type, 'content-length': String(bytes.byteLength) } });
}

interface FixtureEvidence { pageImagePath: string | null; pageImageSha256: string | null; cropPath: string | null; cropSha256: string | null }

export function evidencePaths(fixture: unknown = packageFixture): readonly { readonly path: string; readonly sha256: string }[] {
  const out = new Map<string, string>();
  for (const statement of (fixture as { statements: { evidence?: FixtureEvidence }[] }).statements) {
    const ev = statement.evidence;
    if (ev === undefined) continue;
    if (ev.pageImagePath !== null && ev.pageImageSha256 !== null) out.set(ev.pageImagePath, ev.pageImageSha256);
    if (ev.cropPath !== null && ev.cropSha256 !== null) out.set(ev.cropPath, ev.cropSha256);
  }
  return [...out].map(([path, sha256]) => ({ path, sha256 }));
}

export function evidenceAssets(packageKey: string): SavedEvidenceAsset[] {
  return evidencePaths().map(({ path, sha256 }) => {
    const bytes = fixtureBytes(path); const copy = new Uint8Array(bytes.byteLength); copy.set(bytes);
    return { key: evidenceKey(packageKey, path), packageKey, path, sha256, bytes: bytes.byteLength, blob: new Blob([copy.buffer], { type: 'image/png' }) };
  });
}
