import type { CatalogIndex, CatalogProduct, RegistrationRelationship } from '../types';

export type NormalizedRegNo =
  | { readonly status: 'OK'; readonly value: string }
  | { readonly status: 'INVALID' | 'SLN_UNSUPPORTED'; readonly value: null };

/** How a registration number or brand name reaches a product. Only CURRENT is the product's own registration. */
export type RegistrationMatch = 'CURRENT' | 'TRANSFER' | 'OLD_REGISTRATION' | 'UNVERIFIED_ALIAS';

interface RegistrationKey {
  readonly productId: string;
  readonly match: RegistrationMatch;
  readonly relationship?: RegistrationRelationship;
}

export interface CatalogSearchIndex {
  readonly products: ReadonlyMap<string, CatalogProduct>;
  readonly registrations: ReadonlyMap<string, readonly RegistrationKey[]>;
  readonly brands: readonly { readonly productId: string; readonly folded: string; readonly tokens: readonly string[]; readonly relationship: RegistrationRelationship }[];
  readonly names: readonly { readonly productId: string; readonly folded: string; readonly tokens: readonly string[] }[];
}

export interface SearchHit {
  readonly product: CatalogProduct;
  readonly match: RegistrationMatch | 'BRAND' | 'NAME';
  readonly matchedOn?: string;
  readonly relationship?: RegistrationRelationship;
  readonly score?: number;
}

export interface SearchResult {
  readonly kind: 'EMPTY' | 'INVALID' | 'SLN_UNSUPPORTED' | 'NOT_FOUND' | 'REGNO' | 'AMBIGUOUS' | 'NAME';
  readonly results: readonly SearchHit[];
}

const SEPARATOR = /[\s\-\u2010-\u2015\u2212._/]+/u;

export function fold(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/gu, '').toLowerCase().replace(/[^a-z0-9]+/gu, ' ').trim();
}

export function normalizeRegNo(raw: string): NormalizedRegNo {
  const value = raw.trim().replace(/\u00a0/gu, ' ');
  if (/^[A-Za-z]{2}[-\s]?\d{4,}$/u.test(value)) return { status: 'SLN_UNSUPPORTED', value: null };
  const parts = value.split(SEPARATOR).filter(Boolean);
  if (![2, 3].includes(parts.length) || !parts.every((part) => /^[0-9]+$/u.test(part))) return { status: 'INVALID', value: null };
  const normalized = parts.map((part) => String(Number.parseInt(part, 10))).join('-');
  return /^\d{1,6}-\d{1,5}(-\d{1,6})?$/u.test(normalized) ? { status: 'OK', value: normalized } : { status: 'INVALID', value: null };
}

/**
 * Registration keys come only from a product's own number, its typed relationships (TRANSFER, OLD_REGISTRATION) and any listed
 * alias that no relationship explains (kept searchable but marked UNVERIFIED_ALIAS, never shown as the same registration).
 * Brand names come only from ALTERNATE_BRAND relationships. Nothing is inferred from similar names.
 */
export function buildCatalogIndex(catalog: CatalogIndex): CatalogSearchIndex {
  const registrations = new Map<string, RegistrationKey[]>();
  const add = (key: string, entry: RegistrationKey): void => {
    const list = registrations.get(key) ?? [];
    if (!list.some((item) => item.productId === entry.productId)) registrations.set(key, [...list, entry]);
  };
  const products = new Map(catalog.products.map((product) => [product.productId, product]));
  const brands: { productId: string; folded: string; tokens: string[]; relationship: RegistrationRelationship }[] = [];
  for (const product of catalog.products) {
    add(product.productId, { productId: product.productId, match: 'CURRENT' });
    for (const relation of product.relationships ?? []) {
      if (relation.type === 'TRANSFER') add(relation.fromRegNo, { productId: product.productId, match: 'TRANSFER', relationship: relation });
      else if (relation.type === 'OLD_REGISTRATION') add(relation.regNo, { productId: product.productId, match: 'OLD_REGISTRATION', relationship: relation });
      else brands.push({ productId: product.productId, folded: fold(relation.name), tokens: fold(relation.name).split(' ').filter(Boolean), relationship: relation });
    }
    for (const alias of product.aliases) add(alias, { productId: product.productId, match: 'UNVERIFIED_ALIAS' });
  }
  const names = catalog.products.map((product) => ({ productId: product.productId, folded: fold(product.name), tokens: fold(product.name).split(' ').filter(Boolean) }));
  return { products, registrations, brands, names };
}

export function searchCatalog(index: CatalogSearchIndex, query: string): SearchResult {
  const trimmed = query.trim();
  if (!trimmed) return { kind: 'EMPTY', results: [] };
  const registration = normalizeRegNo(trimmed);
  if (registration.status === 'SLN_UNSUPPORTED') return { kind: 'SLN_UNSUPPORTED', results: [] };
  if (registration.status === 'OK') {
    const hits = (index.registrations.get(registration.value) ?? []).flatMap((key): SearchHit[] => {
      const product = index.products.get(key.productId);
      return product === undefined ? [] : [{ product, match: key.match, matchedOn: registration.value, ...(key.relationship !== undefined ? { relationship: key.relationship } : {}) }];
    });
    return { kind: hits.length === 0 ? 'NOT_FOUND' : hits.length > 1 ? 'AMBIGUOUS' : 'REGNO', results: hits };
  }
  if (/^[\d\s.\-\u2010-\u2015\u2212_/]+$/u.test(trimmed)) return { kind: 'INVALID', results: [] };
  const folded = fold(trimmed);
  const tokens = folded.split(' ').filter(Boolean);
  if (tokens.length === 0) return { kind: 'EMPTY', results: [] };
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (const brand of index.brands) {  // an exact verified brand name: shown as "brand name of", never as the product's own name
    const product = index.products.get(brand.productId);
    if (product !== undefined && brand.folded === folded && !seen.has(product.productId)) {
      seen.add(product.productId);
      hits.push({ product, match: 'BRAND', matchedOn: brand.relationship.type === 'ALTERNATE_BRAND' ? brand.relationship.name : trimmed, relationship: brand.relationship, score: -1 });
    }
  }
  for (const name of index.names) {
    if (seen.has(name.productId) || !tokens.every((token) => name.tokens.some((candidate) => candidate.startsWith(token)))) continue;
    const product = index.products.get(name.productId);
    if (product !== undefined) { seen.add(name.productId); hits.push({ product, match: 'NAME', score: name.folded === folded ? 0 : name.folded.startsWith(folded) ? 1 : 2 }); }
  }
  // A partial brand name ("FBN" for "FBN Paraquat 3 SL") finds the product the same way a partial product name does: by token prefix.
  // Still a candidate for explicit confirmation, shown as "brand name of", never preselected; products already found by name are not repeated.
  for (const brand of index.brands) {
    const product = index.products.get(brand.productId);
    if (product === undefined || seen.has(product.productId) || !tokens.every((token) => brand.tokens.some((candidate) => candidate.startsWith(token)))) continue;
    seen.add(product.productId);
    hits.push({ product, match: 'BRAND', matchedOn: brand.relationship.type === 'ALTERNATE_BRAND' ? brand.relationship.name : trimmed, relationship: brand.relationship,
      score: brand.folded.startsWith(folded) ? 1.5 : 2.5 });
  }
  hits.sort((a, b) => (a.score ?? 3) - (b.score ?? 3) || a.product.name.localeCompare(b.product.name));
  return { kind: hits.length === 0 ? 'NOT_FOUND' : 'NAME', results: hits.slice(0, 20) };
}

/** The relationship (if any) through which a registration key reached `product`, for the confirmation screen. */
export function relationshipVia(product: CatalogProduct, via: string | null): { readonly match: Exclude<RegistrationMatch, 'CURRENT'>; readonly relationship?: RegistrationRelationship } | null {
  if (via === null || via === product.productId) return null;
  const transfer = product.relationships?.find((r) => r.type === 'TRANSFER' && r.fromRegNo === via);
  if (transfer !== undefined) return { match: 'TRANSFER', relationship: transfer };
  const old = product.relationships?.find((r) => r.type === 'OLD_REGISTRATION' && r.regNo === via);
  if (old !== undefined) return { match: 'OLD_REGISTRATION', relationship: old };
  return product.aliases.includes(via) ? { match: 'UNVERIFIED_ALIAS' } : null;
}
