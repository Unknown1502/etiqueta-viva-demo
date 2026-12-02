import type { CatalogIndex, CatalogLabel, CatalogProduct, QueueItem, SavedDocument, SavedEvidenceAsset, SavedPackage } from '../types';
import { sha256Hex } from './canonical';
import { validateCatalog } from './catalog-schema';
import { PackageStore, evidenceKey, packageKey } from './package-store';
import { validatePackage } from './package';

export type DownloadState =
  | { readonly ok: true; readonly saved: SavedPackage }
  | { readonly ok: false; readonly reason: 'NETWORK' | 'QUOTA' | 'INTEGRITY' | 'NOT_LISTED'; readonly detail: readonly string[]; readonly queued: boolean };

export interface DownloadProgress {
  readonly phase: 'PACKAGE' | 'DOCUMENT' | 'EVIDENCE';
  readonly loaded: number;
  readonly total: number | null;
  /** 1-based number of the file being fetched, and the number of files in this download (null until the package says how many images follow). */
  readonly fileNumber: number;
  readonly fileCount: number | null;
}

/** What `fetchBytes` knows about the transfer in progress; the file counters are added around it. */
type ChunkProgress = Pick<DownloadProgress, 'phase' | 'loaded' | 'total'>;

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function fetchBytes(url: string, phase: DownloadProgress['phase'], onProgress: (progress: ChunkProgress) => void): Promise<Uint8Array> {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const totalHeader = response.headers.get('content-length');
  const total = totalHeader === null ? null : Number.parseInt(totalHeader, 10);
  if (response.body === null) {
    const data = new Uint8Array(await response.arrayBuffer());
    onProgress({ phase, loaded: data.byteLength, total: Number.isFinite(total) ? total : null });
    return data;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  while (true) {
    const result = await reader.read();
    if (result.done) break;
    chunks.push(result.value);
    loaded += result.value.byteLength;
    onProgress({ phase, loaded, total: Number.isFinite(total) ? total : null });
  }
  const output = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}

function resolveUrl(path: string, baseUrl: string): string {
  return new URL(path, baseUrl).toString();
}

function queueItem(product: CatalogProduct, label: CatalogLabel, baseUrl: string, now: string, error: string): QueueItem | null {
  if (label.documentPath === undefined) return null;
  return {
    key: packageKey(product.productId, label.labelFileId), productId: product.productId, labelFileId: label.labelFileId,
    packageUrl: resolveUrl(label.path, baseUrl), documentUrl: resolveUrl(label.documentPath, baseUrl), attempts: 0, queuedAt: now, lastError: error,
  };
}

export async function downloadProduct(
  store: PackageStore,
  product: CatalogProduct,
  label: CatalogLabel,
  baseUrl: string,
  onProgress: (progress: DownloadProgress) => void = () => undefined,
  now = new Date().toISOString(),
): Promise<DownloadState> {
  if (label.documentPath === undefined || label.documentSha256 === undefined || label.documentBytes === undefined) {
    return { ok: false, reason: 'NOT_LISTED', detail: ['source document is not available for offline storage'], queued: false };
  }
  const estimate = navigator.storage?.estimate === undefined ? {} : await navigator.storage.estimate();
  const required = (label.bytes ?? 0) + label.documentBytes;
  if (estimate.quota !== undefined && estimate.usage !== undefined && estimate.usage + required > estimate.quota) {
    return { ok: false, reason: 'QUOTA', detail: [`requires ${required} bytes`], queued: false };
  }
  let packageBytes: Uint8Array;
  let documentBytes: Uint8Array;
  let fileNumber = 1;
  let fileCount: number | null = null;  // known once the package is parsed: package + document + one per distinct evidence image
  const report = (chunk: ChunkProgress): void => onProgress({ ...chunk, fileNumber, fileCount });
  try {
    packageBytes = await fetchBytes(resolveUrl(label.path, baseUrl), 'PACKAGE', report);
    fileNumber = 2;
    documentBytes = await fetchBytes(resolveUrl(label.documentPath, baseUrl), 'DOCUMENT', report);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'network error';
    const queued = queueItem(product, label, baseUrl, now, detail);
    if (queued !== null) await store.enqueue(queued);
    return { ok: false, reason: 'NETWORK', detail: [detail], queued: queued !== null };
  }
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder().decode(packageBytes)); }
  catch { return { ok: false, reason: 'INTEGRITY', detail: ['package is not JSON'], queued: false }; }
  const parsed = await validatePackage(raw, label);
  if (!parsed.ok) return { ok: false, reason: 'INTEGRITY', detail: parsed.problems, queued: false };
  const documentBuffer = ownedBuffer(documentBytes);
  const documentHash = await sha256Hex(documentBuffer);
  if (documentHash !== label.documentSha256 || parsed.package.label.documentSha256 !== documentHash || parsed.package.label.documentBytes !== documentBytes.byteLength) {
    return { ok: false, reason: 'INTEGRITY', detail: ['source document hash/length mismatch'], queued: false };
  }
  const key = packageKey(product.productId, label.labelFileId);
  // Statement-level evidence (N2): each crop and full-page image referenced by the package, fetched only during this explicit
  // download and verified against the SHA-256 the package records before anything is stored.
  const wanted = new Map<string, string>();
  for (const statement of parsed.package.statements) {
    const ev = statement.evidence;
    if (ev === undefined) continue;
    if (ev.pageImagePath !== null && ev.pageImageSha256 !== null) wanted.set(ev.pageImagePath, ev.pageImageSha256);
    if (ev.cropPath !== null && ev.cropSha256 !== null) wanted.set(ev.cropPath, ev.cropSha256);
  }
  const evidence: SavedEvidenceAsset[] = [];
  fileCount = 2 + wanted.size;
  for (const [path, sha256] of [...wanted].sort(([a], [b]) => a.localeCompare(b))) {
    let bytes: Uint8Array;
    fileNumber += 1;
    try { bytes = await fetchBytes(resolveUrl(path, baseUrl), 'EVIDENCE', report); }
    catch (error: unknown) {
      const detail = error instanceof Error ? error.message : 'network error';
      const queued = queueItem(product, label, baseUrl, now, detail);
      if (queued !== null) await store.enqueue(queued);
      return { ok: false, reason: 'NETWORK', detail: [detail], queued: queued !== null };
    }
    const buffer = ownedBuffer(bytes);
    if (await sha256Hex(buffer) !== sha256) return { ok: false, reason: 'INTEGRITY', detail: [`evidence image hash mismatch: ${path}`], queued: false };
    evidence.push({ key: evidenceKey(key, path), packageKey: key, path, sha256, bytes: bytes.byteLength, blob: new Blob([buffer], { type: 'image/png' }) });
  }
  const saved: SavedPackage = {
    key, productId: product.productId, labelFileId: label.labelFileId, productName: product.name, contentHash: parsed.package.contentHash,
    savedAt: now, packageBytes: packageBytes.byteLength, documentBytes: documentBytes.byteLength, body: parsed.package,
  };
  const document: SavedDocument = { key, labelFileId: label.labelFileId, sha256: documentHash, bytes: documentBytes.byteLength,
    blob: new Blob([documentBuffer], { type: 'application/pdf' }) };
  await store.saveVerified(saved, document, evidence);
  if (navigator.storage?.persist !== undefined) await navigator.storage.persist();
  return { ok: true, saved };
}

export async function refreshCatalog(store: PackageStore, catalogUrl: string, now = new Date().toISOString()): Promise<{ readonly ok: true; readonly index: CatalogIndex } | { readonly ok: false; readonly reason: 'NETWORK' | 'INTEGRITY'; readonly cached: CatalogIndex | null; readonly problems: readonly string[] }> {
  const cached = (await store.getCatalog())?.index ?? null;
  let response: Response;
  try { response = await fetch(catalogUrl, { cache: 'no-store' }); }
  catch { return { ok: false, reason: 'NETWORK', cached, problems: ['network unavailable'] }; }
  if (!response.ok) return { ok: false, reason: 'NETWORK', cached, problems: [`HTTP ${response.status}`] };
  let value: unknown;
  try { value = await response.json(); }
  catch { return { ok: false, reason: 'INTEGRITY', cached, problems: ['catalog is not JSON'] }; }
  const validation = await validateCatalog(value);
  if (!validation.ok) return { ok: false, reason: 'INTEGRITY', cached, problems: validation.problems };
  await store.setCatalog(validation.index, now);
  return { ok: true, index: validation.index };
}

/**
 * Retry one queued download. It runs only when the user asks (the "Download pending" row); nothing calls it on the `online` event
 * (D-09: a transfer the user did not start again must not spend mobile data in the background). The product and label version are the
 * ones that were queued: if the catalog no longer lists that exact version nothing is fetched (never a newer label than the user confirmed).
 */
export async function retryQueued(store: PackageStore, catalog: CatalogIndex, baseUrl: string, key: string,
  onProgress: (progress: DownloadProgress) => void = () => undefined): Promise<DownloadState> {
  const item = (await store.queued()).find((candidate) => candidate.key === key);
  if (item === undefined) return { ok: false, reason: 'NOT_LISTED', detail: ['no such pending download'], queued: false };
  const product = catalog.products.find((candidate) => candidate.productId === item.productId);
  const label = product?.labels.find((candidate) => candidate.labelFileId === item.labelFileId);
  if (product === undefined || label === undefined) return { ok: false, reason: 'NOT_LISTED', detail: ['queued product/version is no longer in the catalog'], queued: true };
  return downloadProduct(store, product, label, baseUrl, onProgress);
}

export function labelStaleness(saved: SavedPackage, catalog: CatalogIndex | null): { readonly state: 'CURRENT' | 'STALE' | 'UNKNOWN'; readonly reason: string; readonly newest?: CatalogLabel } {
  if (catalog === null) return { state: 'UNKNOWN', reason: 'catalog unavailable' };
  const product = catalog.products.find((candidate) => candidate.productId === saved.productId);
  if (product === undefined) return { state: 'UNKNOWN', reason: 'product not in current catalog' };
  const same = product.labels.find((candidate) => candidate.labelFileId === saved.labelFileId);
  const newest = [...product.labels].sort((a, b) => (b.acceptedDate ?? '').localeCompare(a.acceptedDate ?? '') || b.labelFileId.localeCompare(a.labelFileId))[0];
  if (same === undefined) return { state: 'STALE', reason: 'label version no longer listed', ...(newest !== undefined ? { newest } : {}) };
  if (same.contentHash !== saved.contentHash) return { state: 'STALE', reason: 'published package changed', ...(newest !== undefined ? { newest } : {}) };
  if (newest !== undefined && newest.labelFileId !== same.labelFileId && (newest.acceptedDate ?? '') > (same.acceptedDate ?? '')) return { state: 'STALE', reason: 'newer label available', newest };
  return { state: 'CURRENT', reason: '' };
}
