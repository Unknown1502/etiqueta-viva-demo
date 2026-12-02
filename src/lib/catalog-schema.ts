import type { CatalogIndex, CatalogLabel, CatalogProduct, Coverage, RegistrationRelationship, SourceDocument } from '../types';
import { documentHash } from './canonical';
import { parseSourceDocument } from './package';
import { relationship } from './relationship';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): readonly string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null;
}

function coverageCell(value: unknown): { readonly count: number; readonly percentOfStatements: number | null } | null {
  if (!record(value) || typeof value.count !== 'number' || !(value.percentOfStatements === null || typeof value.percentOfStatements === 'number')) return null;
  return { count: value.count, percentOfStatements: value.percentOfStatements };
}

function coverage(value: unknown): Coverage | null {
  if (!record(value) || typeof value.statements !== 'number' || typeof value.note !== 'string') return null;
  const guideExact = coverageCell(value.guideExact); const template = coverageCell(value.template);
  const officialLabelTranslation = coverageCell(value.officialLabelTranslation); const humanReviewed = coverageCell(value.humanReviewed);
  const awaitingReview = coverageCell(value.awaitingReview); const ambiguous = coverageCell(value.ambiguous);
  const untranslated = coverageCell(value.untranslated); const rejected = coverageCell(value.rejected); const staleVersion = coverageCell(value.staleVersion);
  if ([guideExact, template, officialLabelTranslation, humanReviewed, awaitingReview, ambiguous, untranslated, rejected, staleVersion].some((cell) => cell === null)) return null;
  return { statements: value.statements, note: value.note, guideExact: guideExact!, template: template!, officialLabelTranslation: officialLabelTranslation!,
    humanReviewed: humanReviewed!, awaitingReview: awaitingReview!, ambiguous: ambiguous!, untranslated: untranslated!, rejected: rejected!, staleVersion: staleVersion! };
}

function label(value: unknown): CatalogLabel | null {
  if (!record(value)) return null;
  const parsedCoverage = coverage(value.coverage);
  if (
    typeof value.labelFileId !== 'string' || !(value.acceptedDate === null || typeof value.acceptedDate === 'string') ||
    typeof value.contentHash !== 'string' || typeof value.path !== 'string' || typeof value.synthetic !== 'boolean' ||
    typeof value.complete !== 'boolean' || typeof value.publishedAt !== 'string' || parsedCoverage === null
  ) return null;
  return {
    labelFileId: value.labelFileId, acceptedDate: value.acceptedDate, contentHash: value.contentHash, path: value.path,
    synthetic: value.synthetic, complete: value.complete, coverage: parsedCoverage, publishedAt: value.publishedAt,
    ...(typeof value.bytes === 'number' ? { bytes: value.bytes } : {}),
    ...(typeof value.documentPath === 'string' ? { documentPath: value.documentPath } : {}),
    ...(typeof value.documentSha256 === 'string' ? { documentSha256: value.documentSha256 } : {}),
    ...(typeof value.documentBytes === 'number' ? { documentBytes: value.documentBytes } : {}),
  };
}

/** Same parser as worker packages (fail closed on a bare `sha256`, a missing `workerAccess` or a malformed derived extract). */
const sourceDocument = parseSourceDocument;

export { relationship };

function product(value: unknown): CatalogProduct | null {
  if (!record(value) || typeof value.productId !== 'string' || typeof value.name !== 'string' || typeof value.registrant !== 'string') return null;
  const aliases = stringArray(value.aliases);
  if (aliases === null || !Array.isArray(value.labels)) return null;
  const productId = value.productId;
  const relationships = value.relationships === undefined ? undefined : Array.isArray(value.relationships) ? value.relationships.map((item) => relationship(item, productId)) : null;
  if (relationships === null || relationships?.some((item) => item === null)) return null;
  const labels = value.labels.map(label);
  if (labels.some((item) => item === null)) return null;
  const docs = value.sourceDocuments === undefined ? undefined : Array.isArray(value.sourceDocuments) ? value.sourceDocuments.map(sourceDocument) : null;
  if (docs === null || docs?.some((item) => item === null)) return null;
  return { productId: value.productId, name: value.name, registrant: value.registrant, aliases, labels: labels.filter((item): item is CatalogLabel => item !== null),
    ...(typeof value.status === 'string' ? { status: value.status } : {}), ...(typeof value.restrictedUse === 'boolean' ? { restrictedUse: value.restrictedUse } : {}),
    ...(typeof value.signalWord === 'string' ? { signalWord: value.signalWord } : {}), ...(typeof value.decisionNumber === 'string' ? { decisionNumber: value.decisionNumber } : {}),
    ...(value.dataMode === 'PREBUILT_STATIC' || value.dataMode === 'LIVE_REFRESH' ? { dataMode: value.dataMode } : {}),
    ...(typeof value.lastRefreshedAt === 'string' ? { lastRefreshedAt: value.lastRefreshedAt } : {}),
    ...(typeof value.extractionStatus === 'string' ? { extractionStatus: value.extractionStatus } : {}),
    ...(docs !== undefined ? { sourceDocuments: docs.filter((item): item is SourceDocument => item !== null) } : {}),
    ...(relationships !== undefined ? { relationships: relationships.filter((item): item is RegistrationRelationship => item !== null) } : {}) };
}

export async function validateCatalog(value: unknown): Promise<{ readonly ok: true; readonly index: CatalogIndex } | { readonly ok: false; readonly problems: readonly string[] }> {
  if (!record(value) || value.schemaVersion !== '1.0.0' || typeof value.generatedAt !== 'string' || typeof value.synthetic !== 'boolean' ||
      typeof value.indexHash !== 'string' || !Array.isArray(value.products)) return { ok: false, problems: ['catalog shape invalid'] };
  const products = value.products.map(product);
  if (products.some((item) => item === null)) return { ok: false, problems: ['catalog product/label invalid'] };
  const copy: Record<string, unknown> = { ...value };
  delete copy.indexHash;
  delete copy.generatedAt;
  if (await documentHash(copy, '__none__') !== value.indexHash) return { ok: false, problems: ['catalog hash mismatch'] };
  return {
    ok: true,
    index: { schemaVersion: '1.0.0', generatedAt: value.generatedAt, synthetic: value.synthetic,
      products: products.filter((item): item is CatalogProduct => item !== null), indexHash: value.indexHash,
      ...(value.catalogMode === 'PREBUILT_STATIC' ? { catalogMode: value.catalogMode } : {}),
      ...(typeof value.lastRefreshedAt === 'string' ? { lastRefreshedAt: value.lastRefreshedAt } : {}),
      ...(typeof value.livePplsStatus === 'string' ? { livePplsStatus: value.livePplsStatus } : {}) },
  };
}
