import { describe, expect, it } from 'vitest';
import { buildCatalogIndex, relationshipVia, searchCatalog } from '../src/lib/catalog';
import { relationship } from '../src/lib/catalog-schema';
import { confirmIdentity, idleSession, propose } from '../src/lib/identity';
import type { CatalogIndex, CatalogProduct, RegistrationRelationship } from '../src/types';

// N3 typed registration relationships. SYNTHETIC products only.
const PROV = { source: 'SYNTHETIC', recordPath: 'synthetic/ppls.json', recordSha256: 'e'.repeat(64), field: 'transfer_history' };
const transfer = (from: string, to: string, date: string | null = '2023-01-12'): RegistrationRelationship => ({
  type: 'TRANSFER', fromRegNo: from, toRegNo: to, transferDate: date, transferDateStatus: date === null ? 'UNAVAILABLE' : 'SOURCE_PROVIDED',
  previousCompany: 'SYNTHETIC PREVIOUS CO', provenance: PROV });

function product(id: string, name: string, extra: Partial<CatalogProduct> = {}): CatalogProduct {
  return { productId: id, name, registrant: 'SYNTHETIC CO', aliases: [id], labels: [{ labelFileId: `L-${id}`, acceptedDate: '2025-01-01', contentHash: 'h',
    path: 'p', synthetic: true, complete: true, coverage: {} as CatalogProduct['labels'][number]['coverage'], publishedAt: 't' }], ...extra };
}

function catalog(products: CatalogProduct[]): CatalogIndex {
  return { schemaVersion: '1.0.0', generatedAt: 't', synthetic: true, indexHash: 'x', products } as CatalogIndex;
}

const lannate = product('61842-55', 'SYNTHETIC LANNATE LV INSECTICIDE', {
  aliases: ['61842-55', '352-384'],
  relationships: [transfer('352-384', '61842-55'),
    { type: 'OLD_REGISTRATION', regNo: '352-1', ofRegNo: '61842-55', provenance: { ...PROV, field: 'pdffiles[].epa_reg_num' } },
    { type: 'ALTERNATE_BRAND', name: 'SYNTHETIC LANNATE LV', regNo: '61842-55', brandStatus: 'ACTIVE', provenance: { ...PROV, field: 'altbrandnames' } }],
});
const lookalike = product('1111-1', 'SYNTHETIC LANNATE SP INSECTICIDE');  // similar name, no relationship

describe('typed registration relationships', () => {
  it('resolves 352-384 as a TRANSFER to 61842-55, never as the current registration', () => {
    const result = searchCatalog(buildCatalogIndex(catalog([lannate, lookalike])), '352-384');
    expect(result.kind).toBe('REGNO');
    expect(result.results.map((hit) => [hit.product.productId, hit.match, hit.relationship?.type])).toEqual([['61842-55', 'TRANSFER', 'TRANSFER']]);
    expect(searchCatalog(buildCatalogIndex(catalog([lannate])), '61842-55').results[0]?.match).toBe('CURRENT');
  });

  it('keeps the transfer date only when the source provides it', () => {
    expect(relationship({ ...transfer('352-384', '61842-55') }, '61842-55')).toMatchObject({ transferDate: '2023-01-12', transferDateStatus: 'SOURCE_PROVIDED' });
    expect(relationship({ ...transfer('352-384', '61842-55', null) }, '61842-55')).toMatchObject({ transferDate: null, transferDateStatus: 'UNAVAILABLE' });
    expect(relationship({ ...transfer('352-384', '61842-55'), transferDateStatus: 'UNAVAILABLE' }, '61842-55')).toBeNull();  // a date without support
    expect(relationship({ ...transfer('352-384', '61842-55', null), transferDateStatus: 'SOURCE_PROVIDED' }, '61842-55')).toBeNull();
    expect(relationship({ ...transfer('352-384', '9-9') }, '61842-55')).toBeNull();  // a transfer must point to this product
    expect(relationship({ ...transfer('352-384', '61842-55'), provenance: undefined }, '61842-55')).toBeNull();  // provenance required
  });

  it('finds a verified alternate brand as "brand name of", separately from similar product names', () => {
    const index = buildCatalogIndex(catalog([lannate, lookalike]));
    const brand = searchCatalog(index, 'Synthetic Lannate LV');
    expect(brand.results[0]).toMatchObject({ match: 'BRAND', matchedOn: 'SYNTHETIC LANNATE LV', product: { productId: '61842-55' } });
    const similar = searchCatalog(index, 'synthetic lannate');
    expect(similar.results.every((hit) => hit.match === 'NAME')).toBe(true);  // a partial name never becomes a relationship
    expect(similar.results.map((hit) => hit.product.productId).sort()).toEqual(['1111-1', '61842-55']);
  });

  it('finds a product by a partial brand name as a BRAND hit, never as its own name (D-11)', () => {
    const willow = product('8888-8', 'SYNTHETIC WILLOW CONCENTRATE', {
      relationships: [{ type: 'ALTERNATE_BRAND', name: 'SYNTHETIC FBN PARAQUAT 3 SL', regNo: '8888-8', brandStatus: 'ACTIVE', provenance: { ...PROV, field: 'altbrandnames' } }],
    });
    const index = buildCatalogIndex(catalog([willow, lookalike]));
    for (const query of ['fbn', 'FBN', 'fbn paraq', 'paraquat 3', 'Synthetic FBN Paraquat 3 SL']) {
      const result = searchCatalog(index, query);
      expect(result.results.map((hit) => [hit.product.productId, hit.match]), query).toEqual([['8888-8', 'BRAND']]);
      expect(result.results[0]?.matchedOn).toBe('SYNTHETIC FBN PARAQUAT 3 SL');
    }
    expect(searchCatalog(index, 'fbn zzz').kind).toBe('NOT_FOUND');  // every token must match; nothing is guessed
    expect(searchCatalog(index, 'zzz').results).toEqual([]);
  });

  it('does not repeat a product already found by its own name when a brand also matches', () => {
    const index = buildCatalogIndex(catalog([lannate]));
    const hits = searchCatalog(index, 'synthetic lannate').results;
    expect(hits.map((hit) => [hit.product.productId, hit.match])).toEqual([['61842-55', 'NAME']]);
  });

  it('labels historical registration numbers and unexplained aliases distinctly', () => {
    const index = buildCatalogIndex(catalog([lannate, product('2222-2', 'SYNTHETIC OTHER', { aliases: ['2222-2', '77-7'] })]));
    expect(searchCatalog(index, '352-1').results[0]).toMatchObject({ match: 'OLD_REGISTRATION', product: { productId: '61842-55' } });
    expect(searchCatalog(index, '77-7').results[0]).toMatchObject({ match: 'UNVERIFIED_ALIAS', product: { productId: '2222-2' } });
    expect(relationshipVia(lannate, '352-1')?.match).toBe('OLD_REGISTRATION');
    expect(relationshipVia(lannate, '61842-55')).toBeNull();
  });

  it('reports a registration claimed by two products as ambiguous, with nothing chosen', () => {
    const other = product('3333-3', 'SYNTHETIC SPLIT PRODUCT', { relationships: [transfer('352-384', '3333-3')] });
    const result = searchCatalog(buildCatalogIndex(catalog([lannate, other])), '352-384');
    expect(result.kind).toBe('AMBIGUOUS');
    expect(result.results.map((hit) => hit.product.productId).sort()).toEqual(['3333-3', '61842-55']);
  });

  it('requires explicit confirmation, and an acknowledgement for a related registration, before selecting the successor', () => {
    const label = lannate.labels[0]!.labelFileId;
    const via = { regNo: '352-384', match: 'TRANSFER' as const };
    const proposed = propose(idleSession(), lannate, 'SEARCH', via);
    expect(proposed.state).toBe('PROPOSED');  // proposing never selects
    expect(confirmIdentity(proposed, { labelFileId: label, sameName: true, sameRegNo: true, relationshipAcknowledged: true }, 't')).toMatchObject({ ok: false, reason: 'EXPLICIT_CONFIRMATION_REQUIRED' });
    expect(confirmIdentity(proposed, { userConfirmed: true, labelFileId: label, sameName: true, sameRegNo: true }, 't')).toMatchObject({ ok: false, reason: 'RELATIONSHIP_UNCONFIRMED' });
    const confirmed = confirmIdentity(proposed, { userConfirmed: true, labelFileId: label, sameName: true, sameRegNo: true, relationshipAcknowledged: true }, 't');
    expect(confirmed.ok && confirmed.session.via).toEqual(via);
    const direct = propose(idleSession(), lannate, 'SEARCH');
    expect(confirmIdentity(direct, { userConfirmed: true, labelFileId: label, sameName: true, sameRegNo: true }, 't').ok).toBe(true);
  });
});
