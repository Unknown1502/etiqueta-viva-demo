import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import identityVectors from '../tests/fixtures/identity-vectors.json';
import indexFixture from '../tests/fixtures/index.json';
import { buildCatalogIndex, fold, normalizeRegNo, searchCatalog } from '../src/lib/catalog';
import { confirmIdentity, idleSession, newestLabel, propose } from '../src/lib/identity';
import type { CatalogIndex, CatalogProduct } from '../src/types';

const index = indexFixture as unknown as CatalogIndex;  // JSON infers pageRange as number[], not the [number, number] tuple
const product = index.products[0] as CatalogProduct;
const firstLabelId = product.labels[0]!.labelFileId;

describe('registration and catalog identity', () => {
  it('normalizes identically to Python for shared vectors', () => {
    for (const vector of identityVectors) expect(normalizeRegNo(vector.input)).toEqual({ status: vector.status, value: vector.value });
  });

  it('finds a transferred registration as a TRANSFER (not an alias) but never selects it', () => {
    const result = searchCatalog(buildCatalogIndex(index), '352-384');
    expect(result.kind).toBe('REGNO');
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.product.productId).toBe('61842-55');
    expect(result.results[0]?.match).toBe('TRANSFER');
  });

  it('reports alias collisions as ambiguous with no chosen result', () => {
    const second: CatalogProduct = { ...product, productId: '9-9', name: 'OTHER' };
    const result = searchCatalog(buildCatalogIndex({ ...index, products: [product, second] }), '352-384');
    expect(result.kind).toBe('AMBIGUOUS');
    expect(result.results.map((hit) => hit.product.productId).sort()).toEqual(['61842-55', '9-9']);
  });

  it('folds accents for name search', () => expect(fold('Café-Ñandú')).toBe('cafe nandu'));
});

describe('explicit confirmation state machine', () => {
  it('does not confirm any proposal without both checked comparisons and explicit action', () => {
    const session = propose(idleSession(), product, 'OCR');
    expect(confirmIdentity(session, { labelFileId: firstLabelId }, 't')).toEqual({ ok: false, reason: 'EXPLICIT_CONFIRMATION_REQUIRED' });
    expect(confirmIdentity(session, { userConfirmed: true, labelFileId: firstLabelId, sameName: true }, 't')).toEqual({ ok: false, reason: 'CHECKS_INCOMPLETE' });
  });

  it('confirms only a listed exact label version', () => {
    const session = propose(idleSession(), product, 'QR');
    expect(confirmIdentity(session, { userConfirmed: true, labelFileId: 'wrong', sameName: true, sameRegNo: true }, 't')).toEqual({ ok: false, reason: 'LABEL_NOT_LISTED' });
    const label = newestLabel(product.labels);
    expect(label).not.toBeNull();
    const result = confirmIdentity(session, { userConfirmed: true, labelFileId: label!.labelFileId, sameName: true, sameRegNo: true }, '2026-01-01');
    expect(result.ok).toBe(true);
  });

  it('PBT-IDENTITY-01: arbitrary incomplete choices never confirm', () => {
    fc.assert(fc.property(fc.boolean(), fc.boolean(), fc.boolean(), (explicit, sameName, sameRegNo) => {
      fc.pre(!(explicit && sameName && sameRegNo));
      const session = propose(idleSession(), product, 'SEARCH');
      const result = confirmIdentity(session, {
        ...(explicit ? { userConfirmed: true as const } : {}), labelFileId: firstLabelId,
        ...(sameName ? { sameName: true as const } : {}), ...(sameRegNo ? { sameRegNo: true as const } : {}),
      }, 't');
      expect(result.ok).toBe(false);
    }));
  });
});
