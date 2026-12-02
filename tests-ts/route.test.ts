import { describe, expect, it } from 'vitest';
import { parseRoute } from '../src/lib/route';

describe('hash routes', () => {
  it('keeps QR parameters out of the product identity', () => expect(parseRoute('#/p/61842-55?qr=1')).toEqual({ name: 'product', productId: '61842-55', source: 'QR', via: null }));
  it('carries a searched related registration separately and ignores malformed ones', () => {
    expect(parseRoute('#/p/61842-55?via=352-384')).toEqual({ name: 'product', productId: '61842-55', source: 'SEARCH', via: '352-384' });
    expect(parseRoute('#/p/61842-55?via=not-a-number')).toEqual({ name: 'product', productId: '61842-55', source: 'SEARCH', via: null });
  });
  it('parses a reader route with explicit product and label identities', () => expect(parseRoute('#/r/61842-55/061842-00055-20250729')).toEqual({ name: 'reader', productId: '61842-55', labelFileId: '061842-00055-20250729' }));
  it('falls back to home on an unknown route', () => expect(parseRoute('#/anything')).toEqual({ name: 'home' }));
});
