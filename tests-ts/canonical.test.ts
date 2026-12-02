import { describe, expect, it } from 'vitest';
import vectors from '../tests/fixtures/canonical-vectors.json';
import { portableCanonical, sha256Hex } from '../src/lib/canonical';

describe('portable canonical JSON', () => {
  it('matches every vector produced by the Python implementation', async () => {
    for (const vector of vectors) {
      expect(portableCanonical(vector.doc)).toBe(vector.canonical);
      expect(await sha256Hex(vector.canonical)).toBe(vector.sha256);
    }
  });

  it('sorts keys and rejects values that do not hash identically across runtimes', () => {
    expect(portableCanonical({ b: 1, a: { d: 1, c: 2 } })).toBe(portableCanonical({ a: { c: 2, d: 1 }, b: 1 }));
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, 1e15, 1e-5, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => portableCanonical({ value })).toThrow();
    }
    expect(() => portableCanonical({ value: undefined })).toThrow();
  });
});
