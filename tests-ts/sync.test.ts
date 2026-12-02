import { afterEach, describe, expect, it, vi } from 'vitest';
import indexFixture from '../tests/fixtures/index.json';
import packageFixture from '../tests/fixtures/package.synthetic.json';
import documentText from '../tests/fixtures/labels/061842-00055-20250729.pdf?raw';
import { validateCatalog } from '../src/lib/catalog-schema';
import { PackageStore } from '../src/lib/package-store';
import { downloadProduct, retryQueued, type DownloadProgress } from '../src/lib/sync';
import type { CatalogLabel, CatalogProduct } from '../src/types';
import { bytesResponse, evidencePaths, fixtureBytes } from './evidence-fixtures';

// Packages and source PDFs enter IndexedDB only through an explicit download that verifies the package content hash and the
// document SHA-256 (DEC-026). SYNTHETIC fixtures only.
const BASE = 'https://example.test/data/';
const opened: PackageStore[] = [];
afterEach(async () => { vi.unstubAllGlobals(); await Promise.all(opened.map((store) => store.close())); opened.length = 0; });

function response(body: string, type: string): Response {
  const bytes = new TextEncoder().encode(body);
  return new Response(bytes, { status: 200, headers: { 'content-type': type, 'content-length': String(bytes.byteLength) } });
}

async function setup(): Promise<{ readonly product: CatalogProduct; readonly label: CatalogLabel; readonly store: PackageStore }> {
  const validated = await validateCatalog(indexFixture);
  if (!validated.ok) throw new Error(validated.problems.join('; '));
  const product = validated.index.products[0]!;
  const label = product.labels[0]!;
  const store = await PackageStore.open(`ev-sync-${crypto.randomUUID()}`); opened.push(store);
  return { product, label, store };
}

function serve(packageBody: string, documentBody: string, evidence: (path: string) => Uint8Array = fixtureBytes) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.includes('/data/packages/')) return response(packageBody, 'application/json');
    if (url.endsWith('.pdf')) return response(documentBody, 'application/pdf');
    if (url.startsWith(`${BASE}evidence/`)) return bytesResponse(evidence(url.slice(BASE.length)), 'image/png');
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('explicit download with SHA-256 verification', () => {
  it('stores nothing until the download is requested, then verifies and commits the package and PDF together', async () => {
    const { product, label, store } = await setup();
    const fetchMock = serve(JSON.stringify(packageFixture), documentText);
    expect(await store.list()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    const result = await downloadProduct(store, product, label, BASE);
    expect(result.ok).toBe(true);
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.slice(0, 2)).toEqual([`${BASE}${label.path}`, `${BASE}${label.documentPath ?? ''}`]);
    expect(urls.slice(2).sort()).toEqual(evidencePaths().map(({ path }) => `${BASE}${path}`).sort());  // crop + full page, once each
    expect(fetchMock.mock.calls.every(([, init]) => init?.cache === 'no-store')).toBe(true);
    const key = `${product.productId}/${label.labelFileId}`;
    const read = await store.readVerified(key);
    expect(read.ok && read.document.sha256 === label.documentSha256 && read.saved.contentHash === label.contentHash).toBe(true);
    for (const { path, sha256 } of evidencePaths()) expect(await store.readEvidence(key, path, sha256)).not.toBeNull();
  });

  it('rejects an evidence image whose SHA-256 does not match and stores nothing', async () => {
    const { product, label, store } = await setup();
    serve(JSON.stringify(packageFixture), documentText, (path) => (path.includes('/crops/') ? new Uint8Array([1, 2, 3]) : fixtureBytes(path)));
    const result = await downloadProduct(store, product, label, BASE);
    expect(result).toMatchObject({ ok: false, reason: 'INTEGRITY', queued: false });
    expect(result.ok ? [] : result.detail).toEqual([expect.stringContaining('evidence image hash mismatch')]);
    expect(await store.list()).toEqual([]);
  });

  it('rejects a PDF whose SHA-256 does not match and stores nothing', async () => {
    const { product, label, store } = await setup();
    serve(JSON.stringify(packageFixture), `${documentText}% tampered`);
    const result = await downloadProduct(store, product, label, BASE);
    expect(result).toMatchObject({ ok: false, reason: 'INTEGRITY', detail: ['source document hash/length mismatch'], queued: false });
    expect(await store.list()).toEqual([]);
    expect((await store.readVerified(`${product.productId}/${label.labelFileId}`)).ok).toBe(false);
  });

  it('rejects a package whose content hash does not verify and stores nothing', async () => {
    const { product, label, store } = await setup();
    const tampered = structuredClone(packageFixture) as { statements: { en: string }[] };
    tampered.statements[0]!.en = `${tampered.statements[0]!.en} CHANGED`;
    serve(JSON.stringify(tampered), documentText);
    const result = await downloadProduct(store, product, label, BASE);
    expect(result.ok === false && result.reason === 'INTEGRITY').toBe(true);
    expect(await store.list()).toEqual([]);
  });

  it('queues a retry on a network failure without storing any product data', async () => {
    const { product, label, store } = await setup();
    vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => { throw new TypeError('network down'); }));
    const result = await downloadProduct(store, product, label, BASE);
    expect(result).toMatchObject({ ok: false, reason: 'NETWORK', queued: true });
    expect(await store.list()).toEqual([]);
    expect(await store.queued()).toHaveLength(1);
  });

  it('reports which file of how many is being fetched, so progress is overall and not per file (D-12)', async () => {
    const { product, label, store } = await setup();
    serve(JSON.stringify(packageFixture), documentText);
    const seen: DownloadProgress[] = [];
    expect((await downloadProduct(store, product, label, BASE, (progress) => seen.push(progress))).ok).toBe(true);
    const images = evidencePaths().length;
    const phases = seen.map((progress) => progress.phase);
    expect(phases[0]).toBe('PACKAGE'); expect(phases).toContain('DOCUMENT'); expect(phases.filter((phase) => phase === 'EVIDENCE').length).toBeGreaterThan(0);
    // The count is unknown while the package itself is still downloading, then fixed: package + document + each distinct image.
    expect(seen.filter((progress) => progress.phase !== 'EVIDENCE').every((progress) => progress.fileCount === null)).toBe(true);
    const evidence = seen.filter((progress) => progress.phase === 'EVIDENCE');
    expect(evidence.every((progress) => progress.fileCount === 2 + images)).toBe(true);
    expect([...new Set(evidence.map((progress) => progress.fileNumber))]).toEqual(Array.from({ length: images }, (_, index) => 3 + index));
  });

  it('retries a queued download only when asked, and only the exact version that was queued (D-09)', async () => {
    const { product, label, store } = await setup();
    vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => { throw new TypeError('network down'); }));
    expect(await downloadProduct(store, product, label, BASE)).toMatchObject({ ok: false, reason: 'NETWORK', queued: true });
    const key = `${product.productId}/${label.labelFileId}`;
    const catalog = (await validateCatalog(indexFixture)) as { ok: true; index: Parameters<typeof retryQueued>[1] };
    const fetchMock = serve(JSON.stringify(packageFixture), documentText);
    expect(fetchMock).not.toHaveBeenCalled();  // coming back online starts nothing: there is no automatic retry
    expect(await retryQueued(store, catalog.index, BASE, 'no/such-key')).toMatchObject({ ok: false, reason: 'NOT_LISTED' });
    expect(fetchMock).not.toHaveBeenCalled();
    const withoutVersion = { ...catalog.index, products: catalog.index.products.map((item) => ({ ...item, labels: [] })) };
    expect(await retryQueued(store, withoutVersion, BASE, key)).toMatchObject({ ok: false, reason: 'NOT_LISTED', queued: true });
    expect(fetchMock).not.toHaveBeenCalled();  // the catalog no longer lists that version: no newer label is fetched instead
    expect((await retryQueued(store, catalog.index, BASE, key)).ok).toBe(true);
    expect(fetchMock).toHaveBeenCalled();
    expect(await store.queued()).toEqual([]);
  });

  it('cancelling a pending download removes only that queue entry', async () => {
    const { product, label, store } = await setup();
    vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => { throw new TypeError('network down'); }));
    await downloadProduct(store, product, label, BASE);
    expect(await store.queued()).toHaveLength(1);
    await store.dequeue(`${product.productId}/${label.labelFileId}`);
    expect(await store.queued()).toEqual([]);
  });
});
