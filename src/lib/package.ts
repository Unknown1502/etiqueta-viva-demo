import type {
  CapabilityGate, CatalogLabel, Coverage, CoverageCell, DerivedExtract, PackageLabel, PackageProduct, PackageSource, PackageStatement,
  PageContentDigest, ProductPackage, RegistrationRelationship, SourceDocument, StatementEvidence, TranslationStatus,
} from '../types';
import { documentHash, sha256Hex } from './canonical';
import { relationship } from './relationship';
import { isStatus, SOURCE_KIND, spanishAllowed } from './status';

const FORBIDDEN_KEYS = new Set(['candidate', 'internalNotes', 'problems', 'reviewerNotes', 'es_text', 'en_text']);
/**
 * DEC-036: the worker data boundary, mirrored from `ev_pipeline/translate/worker_projection.py` (the two lists must stay identical; both
 * languages are pinned by tests). Allowed source keys per kind, the keys a source must have, the keys of a worker statement, and the keys that
 * must never appear anywhere inside a statement.
 */
export const WORKER_SOURCE_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  OFFICIAL_LABEL: new Set(['kind', 'productId', 'labelFileId', 'documentId', 'documentVersionDate', 'documentSha256', 'documentBytes', 'sourceUrl', 'labelSha256',
    'extractionState', 'extractionMethod', 'enPage', 'enBbox', 'esPage', 'esBbox', 'statementIds', 'esStatementIds', 'alignment', 'esSha256']),
  HUMAN: new Set(['kind', 'esSha256']),
  GUIDE_EXACT: new Set(['kind', 'guide', 'entryRefs', 'guards', 'esSha256', 'statementIds']),
  GUIDE_TEMPLATE: new Set(['kind', 'guide', 'entryRefs', 'guards', 'esSha256', 'statementIds']),
};
export const WORKER_SOURCE_REQUIRED: Readonly<Record<string, readonly string[]>> = {
  OFFICIAL_LABEL: ['kind', 'productId', 'labelFileId', 'documentId', 'documentVersionDate', 'documentSha256', 'documentBytes', 'sourceUrl', 'labelSha256',
    'extractionState', 'extractionMethod', 'enPage', 'enBbox', 'esPage', 'esBbox'],
  HUMAN: ['kind'], GUIDE_EXACT: ['kind', 'entryRefs'], GUIDE_TEMPLATE: ['kind'],
};
export const WORKER_STATEMENT_KEYS: ReadonlySet<string> = new Set(['id', 'section', 'route', 'en', 'status', 'es', 'enSha256', 'esSha256', 'page', 'bbox', 'synthetic', 'source', 'evidence']);
export const PROHIBITED_KEYS: ReadonlySet<string> = new Set([
  'author', 'reviewer', 'assignedReviewer', 'approvers', 'actor', 'confirmedBy', 'confirmedAt', 'approvedAt', 'associatedBy', 'verifiedBy',
  'note', 'notes', 'acknowledged', 'review', 'adjudication', 'approvals', 'rejection', 'reviewerText', 'reviewerEsSha256', 'reviewerNotes',
  'translatorQualification', 'reviewerQualification', 'qualification', 'qualificationId', 'credentialReference',
  'requestId', 'submissionId', 'userId', 'user_id', 'accountId', 'username', 'internalNotes', 'candidate', 'problems', 'es_text', 'en_text']);

function prohibitedPaths(value: unknown, path: string, out: string[]): void {
  if (Array.isArray(value)) value.forEach((item, index) => prohibitedPaths(item, `${path}[${index}]`, out));
  else if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (PROHIBITED_KEYS.has(key)) out.push(`${path}.${key}`);
      prohibitedPaths(child, `${path}.${key}`, out);
    }
  }
}

const GUIDE_STATUSES: ReadonlySet<TranslationStatus> = new Set(['VERIFIED_GUIDE_EXACT', 'VERIFIED_GUIDE_TEMPLATE']);

export type PackageValidation =
  | { readonly ok: true; readonly package: ProductPackage }
  | { readonly ok: false; readonly problems: readonly string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(record: Record<string, unknown>, key: string): string | null {
  return typeof record[key] === 'string' ? record[key] : null;
}

function nullableString(record: Record<string, unknown>, key: string): string | null | undefined {
  return record[key] === null ? null : typeof record[key] === 'string' ? record[key] : undefined;
}

function finiteNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringArray(value: unknown): readonly string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null;
}

function numberArray(value: unknown): readonly number[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'number' && Number.isFinite(item)) ? value : null;
}

function walkForbidden(value: unknown, path: string, problems: string[]): void {
  if (Array.isArray(value)) value.forEach((item, index) => walkForbidden(item, `${path}[${index}]`, problems));
  else if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) problems.push(`${path}.${key}: reviewer-only key in worker package`);
      walkForbidden(child, `${path}.${key}`, problems);
    }
  }
}

function parseCoverageCell(value: unknown, path: string, problems: string[]): CoverageCell | null {
  if (!isRecord(value) || !Number.isInteger(value.count) || (value.percentOfStatements !== null && typeof value.percentOfStatements !== 'number')) {
    problems.push(`${path}: invalid coverage cell`);
    return null;
  }
  return { count: value.count as number, percentOfStatements: value.percentOfStatements as number | null };
}

function parseCoverage(value: unknown, problems: string[]): Coverage | null {
  if (!isRecord(value) || !Number.isInteger(value.statements) || typeof value.note !== 'string') {
    problems.push('coverage: invalid');
    return null;
  }
  const keys = ['guideExact', 'template', 'officialLabelTranslation', 'humanReviewed', 'awaitingReview', 'ambiguous', 'untranslated', 'rejected', 'staleVersion'] as const;
  const cells: Partial<Record<(typeof keys)[number], CoverageCell>> = {};
  for (const key of keys) {
    const cell = parseCoverageCell(value[key], `coverage.${key}`, problems);
    if (cell !== null) cells[key] = cell;
  }
  if (keys.some((key) => cells[key] === undefined)) return null;
  if (['overall', 'combined', 'totalPercent'].some((key) => key in value)) problems.push('coverage: combined figure is forbidden');
  return {
    statements: value.statements as number, note: value.note,
    guideExact: cells.guideExact!, template: cells.template!, officialLabelTranslation: cells.officialLabelTranslation!,
    humanReviewed: cells.humanReviewed!, awaitingReview: cells.awaitingReview!, ambiguous: cells.ambiguous!,
    untranslated: cells.untranslated!, rejected: cells.rejected!, staleVersion: cells.staleVersion!,
  };
}

function parseGate(value: unknown, problems: string[]): CapabilityGate | null {
  if (!isRecord(value) || !['PASS', 'INCOMPLETE', 'NO_GO'].includes(String(value.decision)) || !(value.resultSha256 === null || typeof value.resultSha256 === 'string')) {
    problems.push('capabilityGates.guideMatching: invalid');
    return null;
  }
  const decision = value.decision;
  if (decision !== 'PASS' && decision !== 'INCOMPLETE' && decision !== 'NO_GO') return null;
  const resultSha256 = value.resultSha256;
  if (resultSha256 !== null && typeof resultSha256 !== 'string') return null;
  const runId = value.runId === null || typeof value.runId === 'string' ? value.runId : undefined;
  const corpusManifestSha256 = value.corpusManifestSha256 === null || typeof value.corpusManifestSha256 === 'string' ? value.corpusManifestSha256 : undefined;
  return {
    decision, resultSha256,
    ...(runId !== undefined ? { runId } : {}),
    ...(corpusManifestSha256 !== undefined ? { corpusManifestSha256 } : {}),
  };
}

function pageRange(value: unknown): readonly [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [start, end] = value as unknown[];
  return Number.isInteger(start) && Number.isInteger(end) && (start as number) >= 1 && (start as number) <= (end as number)
    ? [start as number, end as number] : null;
}

function parseDigest(value: unknown): PageContentDigest | null {
  if (!isRecord(value) || typeof value.algorithm !== 'string' || typeof value.version !== 'number' || typeof value.role !== 'string'
      || value.isOriginalFileHash !== false || typeof value.sha256 !== 'string' || !SHA256.test(value.sha256)) return null;
  const pages = pageRange(value.pages);
  return pages === null ? null : { algorithm: value.algorithm, version: value.version, role: value.role, isOriginalFileHash: false, pages, sha256: value.sha256 };
}

function parseDerivedExtract(value: unknown, containerSha256: string): DerivedExtract | null {
  if (!isRecord(value) || value.kind !== 'DERIVED_PAGE_EXTRACT' || !safeRelativePath(value.documentPath) || typeof value.sha256 !== 'string'
      || !SHA256.test(value.sha256) || value.sha256 === containerSha256 || value.parentContainerSha256 !== containerSha256
      || !Number.isInteger(value.bytes) || (value.bytes as number) <= 0 || typeof value.disclosure !== 'string' || !value.disclosure) return null;
  const range = pageRange(value.pageRange);
  return range === null ? null : { kind: 'DERIVED_PAGE_EXTRACT', documentPath: value.documentPath, sha256: value.sha256, bytes: value.bytes as number,
    pageRange: range, parentContainerSha256: containerSha256, disclosure: value.disclosure };
}

/**
 * One source document, or null (fail closed). The container hash must be named `containerSha256`: a bare `sha256` is ambiguous
 * (container, original file or derived extract) and is rejected, as are a missing `workerAccess` and malformed optional parts.
 */
export function parseSourceDocument(value: unknown): SourceDocument | null {
  if (!isRecord(value) || 'sha256' in value || 'bytes' in value || typeof value.schemaVersion !== 'string' || typeof value.documentId !== 'string'
      || typeof value.kind !== 'string' || typeof value.labelFileId !== 'string' || typeof value.productId !== 'string' || typeof value.documentDate !== 'string'
      || typeof value.sourceUrl !== 'string' || typeof value.containerSha256 !== 'string' || !SHA256.test(value.containerSha256)
      || !Number.isInteger(value.containerBytes) || (value.containerBytes as number) <= 0 || typeof value.provenanceNote !== 'string'
      || (value.workerAccess !== 'ALLOWED' && value.workerAccess !== 'REVIEWER_ONLY')) return null;
  const range = pageRange(value.pageRange);
  const digest = value.pageContentDigest === undefined ? undefined : parseDigest(value.pageContentDigest);
  const derived = value.derivedExtract === undefined ? undefined : parseDerivedExtract(value.derivedExtract, value.containerSha256);
  if (range === null || digest === null || derived === null) return null;
  const workerAccess: 'ALLOWED' | 'REVIEWER_ONLY' = value.workerAccess;
  return { schemaVersion: value.schemaVersion, documentId: value.documentId, kind: value.kind, labelFileId: value.labelFileId, productId: value.productId,
    documentDate: value.documentDate, pageRange: range, sourceUrl: value.sourceUrl, containerSha256: value.containerSha256,
    containerBytes: value.containerBytes as number, provenanceNote: value.provenanceNote, workerAccess,
    ...(typeof value.approvalNotationDate === 'string' ? { approvalNotationDate: value.approvalNotationDate } : {}),
    ...(typeof value.containedInDocumentId === 'string' ? { containedInDocumentId: value.containedInDocumentId } : {}),
    ...(typeof value.extractionState === 'string' ? { extractionState: value.extractionState } : {}),
    ...(digest !== undefined ? { pageContentDigest: digest } : {}),
    ...(derived !== undefined ? { derivedExtract: derived } : {}) };
}

/** Bilingual source documents hold Spanish awaiting human review: reviewer-only in the worker view (same rule as Python). */
export function reviewerOnlyDocument(document: Pick<SourceDocument, 'kind' | 'workerAccess'>): boolean {
  return document.workerAccess === 'REVIEWER_ONLY' || document.kind.includes('BILINGUAL');
}

/**
 * A file may be offered to workers only when it is not a container PDF that holds a reviewer-only document. Pass the hash of the
 * file that would be opened: for a derived extract that is the extract's own hash, which differs from the container's.
 */
export function workerMayOpenContainer(fileSha256: string | undefined, documents: readonly SourceDocument[] | undefined): boolean {
  if (fileSha256 === undefined) return false;
  return !(documents ?? []).some((document) => document.containerSha256 === fileSha256 && reviewerOnlyDocument(document));
}

function parseProduct(value: unknown, problems: string[]): PackageProduct | null {
  if (!isRecord(value)) { problems.push('product: invalid'); return null; }
  const productId = stringValue(value, 'productId');
  const name = stringValue(value, 'name');
  if (!productId || !name) { problems.push('product: identity missing'); return null; }
  const registrant = typeof value.registrant === 'string' ? value.registrant : undefined;
  const aliases = value.aliases === undefined ? undefined : stringArray(value.aliases);
  if (value.aliases !== undefined && aliases === null) problems.push('product.aliases: invalid');
  const docs = value.sourceDocuments === undefined ? undefined : Array.isArray(value.sourceDocuments) ? value.sourceDocuments.map(parseSourceDocument) : null;
  if (docs === null || docs?.some((item) => item === null)) problems.push('product.sourceDocuments: invalid');
  // Each relationship is validated (fail closed) and then kept verbatim: PackageStore re-validates the parsed package against its
  // contentHash, so a normalised copy that dropped provenance fields (e.g. supportingLabelFiles) would no longer verify.
  const rels = value.relationships;
  const relationships = rels === undefined ? undefined
    : Array.isArray(rels) && rels.every((item) => relationship(item, productId) !== null) ? rels as readonly RegistrationRelationship[] : null;
  if (relationships === null) problems.push('product.relationships: invalid');
  return { productId, name, ...(registrant !== undefined ? { registrant } : {}), ...(aliases !== undefined && aliases !== null ? { aliases } : {}),
    ...(typeof value.status === 'string' ? { status: value.status } : {}), ...(typeof value.restrictedUse === 'boolean' ? { restrictedUse: value.restrictedUse } : {}),
    ...(typeof value.signalWord === 'string' ? { signalWord: value.signalWord } : {}), ...(typeof value.decisionNumber === 'string' ? { decisionNumber: value.decisionNumber } : {}),
    ...(value.dataMode === 'PREBUILT_STATIC' || value.dataMode === 'LIVE_REFRESH' ? { dataMode: value.dataMode } : {}),
    ...(typeof value.lastRefreshedAt === 'string' ? { lastRefreshedAt: value.lastRefreshedAt } : {}),
    ...(typeof value.extractionStatus === 'string' ? { extractionStatus: value.extractionStatus } : {}),
    ...(docs !== undefined && docs !== null ? { sourceDocuments: docs.filter((item): item is SourceDocument => item !== null) } : {}),
    ...(relationships !== undefined && relationships !== null ? { relationships } : {}) };
}

function parseLabel(value: unknown, problems: string[]): PackageLabel | null {
  if (!isRecord(value)) { problems.push('label: invalid'); return null; }
  const labelFileId = stringValue(value, 'labelFileId');
  const sha256 = stringValue(value, 'sha256');
  const url = stringValue(value, 'url');
  const acceptedDate = nullableString(value, 'acceptedDate');
  const pages = finiteNumber(value, 'pages');
  const complete = typeof value.complete === 'boolean' ? value.complete : null;
  const unreadablePages = numberArray(value.unreadablePages);
  const versions = stringArray(value.versions);
  if (!labelFileId || !sha256 || !url || acceptedDate === undefined || pages === null || complete === null || unreadablePages === null || versions === null) {
    problems.push('label: identity/version/provenance invalid');
    return null;
  }
  const documentPath = typeof value.documentPath === 'string' ? value.documentPath : undefined;
  const documentSha256 = typeof value.documentSha256 === 'string' ? value.documentSha256 : undefined;
  const documentBytes = typeof value.documentBytes === 'number' ? value.documentBytes : undefined;
  // Same rule as Python validate_package: a derived extract has its own hash, names its parent container and its page range;
  // any other offline document must be the label file itself.
  const derivedKeys = ['documentParentSha256', 'documentPageRange', 'documentDisclosure'] as const;
  let derived: Pick<PackageLabel, 'documentKind' | 'documentParentSha256' | 'documentPageRange' | 'documentDisclosure'> = {};
  if (value.documentKind === 'DERIVED_PAGE_EXTRACT') {
    const range = pageRange(value.documentPageRange);
    if (value.documentParentSha256 !== sha256 || documentSha256 === undefined || documentSha256 === sha256 || !SHA256.test(documentSha256)
        || range === null || typeof value.documentDisclosure !== 'string' || !value.documentDisclosure) {
      problems.push('label: a derived extract needs its own hash, its parent container hash, its page range and its disclosure');
    } else {
      derived = { documentKind: 'DERIVED_PAGE_EXTRACT', documentParentSha256: sha256, documentPageRange: range, documentDisclosure: value.documentDisclosure };
    }
  } else if (value.documentKind !== undefined || derivedKeys.some((key) => key in value)) {
    problems.push('label: unknown offline document kind');
  } else if (documentSha256 !== undefined && documentSha256 !== sha256) {
    problems.push('label: offline source document hash does not match the package label');
  }
  return {
    labelFileId, sha256, url, acceptedDate, pages, complete, unreadablePages, versions,
    ...(documentPath !== undefined ? { documentPath } : {}),
    ...(documentSha256 !== undefined ? { documentSha256 } : {}),
    ...(documentBytes !== undefined ? { documentBytes } : {}),
    ...derived,
  };
}

/** The worker source, strictly (DEC-036): an allowlist per kind, required keys present, no prohibited key at any depth. Built as a NEW object from
 *  the allowed keys only, never a copy of the input. */
function parseSource(value: unknown, problems: string[], path: string): PackageSource | undefined {
  const allowed = isRecord(value) ? WORKER_SOURCE_KEYS[String(value.kind)] : undefined;
  if (!isRecord(value) || allowed === undefined) {
    problems.push(`${path}.source: invalid`);
    return undefined;
  }
  const kind = String(value.kind);
  for (const key of Object.keys(value)) if (!allowed.has(key)) problems.push(`${path}.source.${key}: not an allowed worker source field`);
  for (const key of WORKER_SOURCE_REQUIRED[kind] ?? []) if (value[key] === undefined) problems.push(`${path}.source.${key}: required worker source field missing`);
  const nested: string[] = []; prohibitedPaths(value, `${path}.source`, nested);
  for (const where of nested) problems.push(`${where}: prohibited key in a worker source`);
  const copy: Record<string, unknown> = {};
  for (const key of allowed) if (value[key] !== undefined) copy[key] = structuredClone(value[key]);
  return copy as unknown as PackageSource;
}

const SHA256 = /^[0-9a-f]{64}$/u;

function safeRelativePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('/') && !value.startsWith('\\') && !value.includes(':')
    && !value.replaceAll('\\', '/').split('/').includes('..');
}

/** Same rule as ev_pipeline.evidence.bbox.problem: inside the media box, not degenerate, not a full-page box. */
export function bboxProblem(box: readonly number[] | null, width: number, height: number): string | null {
  if (box === null || box.length !== 4 || !box.every(Number.isFinite)) return 'NO_BOX';
  const [x0, top, x1, bottom] = box as [number, number, number, number];
  if (x1 - x0 < 1 || bottom - top < 1) return 'EMPTY';
  if (x0 < -0.01 || top < -0.01 || x1 > width + 0.01 || bottom > height + 0.01) return 'OUTSIDE_MEDIA_BOX';
  if ((x1 - x0) * (bottom - top) >= 0.9 * width * height) return 'FULL_PAGE';
  return null;
}

function parseEvidence(value: unknown, product: PackageProduct, label: PackageLabel, page: number, path: string, problems: string[]): StatementEvidence | undefined {
  const where = `${path}.evidence`;
  if (!isRecord(value)) { problems.push(`${where}: invalid`); return undefined; }
  if (value.lang !== 'en' || String(value.cropPath).includes('/crops/es/')) { problems.push(`${where}: worker evidence must be the English source only`); return undefined; }
  const status = value.bboxStatus;
  const size = numberArray(value.pageSize);
  const box = value.bbox === null ? null : numberArray(value.bbox);
  const boxInvalid = value.bbox !== null && box === null;
  const documentId = stringValue(value, 'documentId');
  const pageNumber = finiteNumber(value, 'pageNumber');
  const hasPageImage = value.pageImagePath !== null || value.pageImageSha256 !== null;
  const pageImageValid = !hasPageImage || (safeRelativePath(value.pageImagePath) && typeof value.pageImageSha256 === 'string' && SHA256.test(value.pageImageSha256));
  if ((status !== 'OK' && status !== 'UNAVAILABLE') || size?.length !== 2 || boxInvalid || documentId === null || pageNumber === null
      || typeof value.method !== 'string' || typeof value.containerSha256 !== 'string' || !pageImageValid) {
    problems.push(`${where}: required fields invalid`); return undefined;
  }
  const document = product.sourceDocuments?.find((item) => item.documentId === documentId);
  if (document === undefined) problems.push(`${where}: not one of the product's source documents`);
  else {
    if (pageNumber < document.pageRange[0] || pageNumber > document.pageRange[1]) problems.push(`${where}: page outside its source document`);
    if (value.containerSha256 !== document.containerSha256 || document.containerSha256 !== label.sha256) problems.push(`${where}: container hash mismatch`);
    if (hasPageImage && reviewerOnlyDocument(document)) problems.push(`${where}: a full-page image of a bilingual/reviewer-only document must not reach workers`);
  }
  if (pageNumber !== page || value.pdfPageIndex !== page - 1) problems.push(`${where}: page/index does not match the statement`);
  const [width, height] = size as [number, number];
  let cropPath: string | null = null; let cropSha256: string | null = null;
  if (status === 'OK') {
    const why = bboxProblem(box, width, height);
    if (why !== null) problems.push(`${where}: box rejected (${why})`);
    if (!safeRelativePath(value.cropPath) || typeof value.cropSha256 !== 'string' || !SHA256.test(value.cropSha256)) problems.push(`${where}: crop path/hash missing`);
    else { cropPath = value.cropPath; cropSha256 = value.cropSha256; }
  } else if (box !== null || value.cropPath !== null || value.cropSha256 !== null || typeof value.reason !== 'string' || !value.reason) {
    problems.push(`${where}: UNAVAILABLE evidence must have a reason and no box or crop (no full-page substitute)`);
  }
  const printedPage = value.printedPage === null ? null : finiteNumber(value, 'printedPage');
  const bboxStatus: 'OK' | 'UNAVAILABLE' = status === 'OK' ? 'OK' : 'UNAVAILABLE';
  return {
    lang: 'en', bboxStatus, method: String(value.method), reason: typeof value.reason === 'string' ? value.reason : null, documentId,
    containerSha256: String(value.containerSha256), pageNumber, pdfPageIndex: page - 1, printedPage, pageSize: [width, height],
    bbox: bboxStatus === 'OK' && box !== null ? [box[0]!, box[1]!, box[2]!, box[3]!] : null, cropPath, cropSha256,
    pageImagePath: hasPageImage ? String(value.pageImagePath) : null, pageImageSha256: hasPageImage ? String(value.pageImageSha256) : null,
  };
}

async function parseStatement(value: unknown, product: PackageProduct, label: PackageLabel, gate: CapabilityGate, path: string, problems: string[]): Promise<PackageStatement | null> {
  if (!isRecord(value)) { problems.push(`${path}: invalid statement`); return null; }
  const id = stringValue(value, 'id');
  const section = stringValue(value, 'section');
  const route = nullableString(value, 'route');
  const en = stringValue(value, 'en');
  const es = nullableString(value, 'es');
  const enSha256 = stringValue(value, 'enSha256');
  const esSha256 = nullableString(value, 'esSha256');
  const page = finiteNumber(value, 'page');
  const bboxValues = numberArray(value.bbox);
  const synthetic = typeof value.synthetic === 'boolean' ? value.synthetic : null;
  if (!id || !section || route === undefined || !en || es === undefined || !enSha256 || esSha256 === undefined || page === null || bboxValues?.length !== 4 || synthetic === null || !isStatus(value.status)) {
    problems.push(`${path}: required fields invalid`);
    return null;
  }
  if (await sha256Hex(en) !== enSha256) problems.push(`${path}: English hash mismatch`);
  for (const key of Object.keys(value)) if (!WORKER_STATEMENT_KEYS.has(key)) problems.push(`${path}.${key}: not an allowed worker statement field`);
  const prohibited: string[] = []; prohibitedPaths(value, path, prohibited);
  for (const where of prohibited) problems.push(`${where}: prohibited key in a worker statement`);
  const status = value.status;
  let source: PackageSource | undefined;
  if (!spanishAllowed(status)) {
    if (es !== null || esSha256 !== null || value.source !== undefined) problems.push(`${path}: Spanish present on non-eligible status`);
  } else {
    if (es === null || esSha256 === null || await sha256Hex(es) !== esSha256) problems.push(`${path}: Spanish hash mismatch`);
    source = parseSource(value.source, problems, path);
    if (source !== undefined && source.kind !== SOURCE_KIND[status]) problems.push(`${path}: source kind does not match status`);
    if (GUIDE_STATUSES.has(status) && gate.decision !== 'PASS') problems.push(`${path}: Guide source blocked while G1 is ${gate.decision}`);
    if (status === 'VERIFIED_GUIDE_TEMPLATE') problems.push(`${path}: verified templates are disabled in this release`);
    // The approval evidence (who confirmed, separation of duties, qualifications, adjudication) is proven on the INTERNAL record when a package
    // is built (DEC-036) and never ships; a worker package carries only the source and version checked here.
    if (status === 'VERIFIED_OFFICIAL_LABEL' && source !== undefined && source.kind === 'OFFICIAL_LABEL') {
      if (source.labelFileId !== label.labelFileId || source.documentId !== label.labelFileId || source.labelSha256 !== label.sha256 || source.documentSha256 !== label.sha256) {
        problems.push(`${path}: official source identity/version mismatch`);
      }
      if (typeof source.sourceUrl !== 'string' || typeof source.esPage !== 'number' || !Array.isArray(source.esBbox)) problems.push(`${path}: official source provenance missing`);
    }
  }
  const bbox: [number, number, number, number] = [bboxValues[0]!, bboxValues[1]!, bboxValues[2]!, bboxValues[3]!];
  const evidence = value.evidence === undefined ? undefined : parseEvidence(value.evidence, product, label, page, path, problems);
  return {
    id, section, route, en, es, status, enSha256, esSha256, page, bbox, synthetic,
    ...(source !== undefined ? { source } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
  };
}

export async function validatePackage(value: unknown, expectedCatalogLabel?: CatalogLabel): Promise<PackageValidation> {
  const problems: string[] = [];
  if (!isRecord(value)) return { ok: false, problems: ['package is not an object'] };
  walkForbidden(value, '$', problems);
  if (value.schemaVersion !== '1.0.0') problems.push('schemaVersion: unsupported');
  if (typeof value.synthetic !== 'boolean' || typeof value.builtAt !== 'string' || typeof value.contentHash !== 'string') problems.push('package metadata invalid');
  const product = parseProduct(value.product, problems);
  const label = parseLabel(value.label, problems);
  const guide = isRecord(value.guide) ? value.guide : null;
  if (guide === null) problems.push('guide: invalid');
  const gates = isRecord(value.capabilityGates) ? value.capabilityGates : null;
  const gate = parseGate(gates?.guideMatching, problems);
  const coverage = parseCoverage(value.coverage, problems);
  if (!Array.isArray(value.statements)) problems.push('statements: invalid');
  try {
    if (await documentHash(value, 'contentHash') !== value.contentHash) problems.push('contentHash: mismatch');
  } catch (error: unknown) {
    problems.push(`contentHash: ${error instanceof Error ? error.message : 'cannot hash'}`);
  }
  if (product === null || label === null || guide === null || gate === null || coverage === null || !Array.isArray(value.statements) || typeof value.synthetic !== 'boolean' || typeof value.builtAt !== 'string' || typeof value.contentHash !== 'string') {
    return { ok: false, problems };
  }
  if (label.documentPath !== undefined && !workerMayOpenContainer(label.documentSha256 ?? label.sha256, product.sourceDocuments)) {
    problems.push('COMPOSITE_DOCUMENT: the offline document is a container PDF that holds a reviewer-only (bilingual) document');
  }
  const statements: PackageStatement[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < value.statements.length; index += 1) {
    const parsed = await parseStatement(value.statements[index], product, label, gate, `statements[${index}]`, problems);
    if (parsed !== null) {
      if (ids.has(parsed.id)) problems.push(`statements[${index}]: duplicate id`);
      ids.add(parsed.id);
      statements.push(parsed);
    }
  }
  if (coverage.statements !== statements.length) problems.push('coverage: statement count mismatch');
  if (statements.some((statement) => statement.synthetic) && value.synthetic !== true) problems.push('synthetic statement in unflagged package');
  if (expectedCatalogLabel !== undefined && (expectedCatalogLabel.labelFileId !== label.labelFileId || expectedCatalogLabel.contentHash !== value.contentHash)) {
    problems.push('catalog/package identity mismatch');
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    package: {
      schemaVersion: '1.0.0', synthetic: value.synthetic, product, label, guide,
      capabilityGates: { guideMatching: gate }, builtAt: value.builtAt, statements, coverage, contentHash: value.contentHash,
    },
  };
}

export interface RenderedStatement {
  readonly id: string;
  readonly section: string;
  readonly route: string | null;
  readonly en: string;
  readonly es: string | null;
  readonly status: TranslationStatus;
  readonly page: number;
  readonly bbox: readonly [number, number, number, number];
  readonly source: PackageSource | null;
  readonly noTranslation: boolean;
  /** English-only source location evidence; independent of whether Spanish may be shown. */
  readonly evidence: StatementEvidence | null;
}

export async function renderGuard(statement: PackageStatement, gate: CapabilityGate): Promise<RenderedStatement> {
  const statusEligible = spanishAllowed(statement.status);
  const guideAllowed = !GUIDE_STATUSES.has(statement.status) || gate.decision === 'PASS';
  const hashValid = statement.es !== null && statement.esSha256 !== null && await sha256Hex(statement.es) === statement.esSha256;
  const sourceValid = statement.source !== undefined && statusEligible && statement.source.kind === SOURCE_KIND[statement.status];
  const allowed = statusEligible && guideAllowed && hashValid && sourceValid;
  // Non-eligible statuses (PENDING_REVIEW, AMBIGUOUS, UNAVAILABLE, REJECTED, STALE_VERSION) keep their canonical name and carry no
  // Spanish. Only an eligible status that fails a guard is demoted to UNAVAILABLE, so the view never shows a verified status
  // without its verified Spanish.
  const status = allowed || !statusEligible ? statement.status : 'UNAVAILABLE';
  return {
    id: statement.id, section: statement.section, route: statement.route, en: statement.en,
    es: allowed ? statement.es : null, status, page: statement.page,
    bbox: statement.bbox, source: allowed ? statement.source ?? null : null, noTranslation: !allowed, evidence: statement.evidence ?? null,
  };
}
