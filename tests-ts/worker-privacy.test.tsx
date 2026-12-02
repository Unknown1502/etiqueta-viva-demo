import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexFixture from '../tests/fixtures/index.json';
import packageFixture from '../tests/fixtures/package.synthetic.json';
import documentText from '../tests/fixtures/labels/061842-00055-20250729.pdf?raw';
import { App, SourceDetails } from '../src/App';
import { validateCatalog } from '../src/lib/catalog-schema';
import { documentHash } from '../src/lib/canonical';
import { PackageStore, packageKey } from '../src/lib/package-store';
import { PROHIBITED_KEYS, WORKER_SOURCE_KEYS, WORKER_SOURCE_REQUIRED, WORKER_STATEMENT_KEYS, validatePackage } from '../src/lib/package';
import { downloadProduct } from '../src/lib/sync';
import type { CatalogLabel, CatalogProduct, PackageSource, SavedDocument, SavedPackage } from '../src/types';
import { bytesResponse, evidenceAssets, fixtureBytes } from './evidence-fixtures';

// DEC-036 / N11 (TypeScript side): the worker accepts, stores, reads offline and renders ONLY the worker-safe projection. SYNTHETIC data; the sentinels
// stand for internal review data that must never reach a worker. The Python side is pinned by pipeline/tests/test_worker_privacy.py.
const SENTINELS = ['PRIVATE_REVIEWER_NAME_SENTINEL', 'PRIVATE_AUTHOR_NAME_SENTINEL', 'PRIVATE_NOTE_SENTINEL', 'PRIVATE_QUALIFICATION_SENTINEL', 'REJECTED_ALTERNATIVE_SENTINEL',
  'INTERNAL_ADJUDICATION_SENTINEL', 'OFFICIAL_CONFIRMEDBY_SENTINEL'];
const BASE = 'https://example.test/data/';
const opened: PackageStore[] = [];
afterEach(async () => { vi.unstubAllGlobals(); await Promise.all(opened.map((store) => store.close())); opened.length = 0; });

type Rec = Record<string, unknown>;
const clone = (): Rec => structuredClone(packageFixture) as unknown as Rec;
const statementOf = (root: Rec, status: string): Rec => (root.statements as Rec[]).find((item) => item.status === status)!;
async function rehash(root: Rec): Promise<void> { root.contentHash = await documentHash(root, 'contentHash'); }
const problemsOf = async (root: Rec): Promise<string[]> => { await rehash(root); const result = await validatePackage(root); return result.ok ? [] : [...result.problems]; };
const leaked = (text: string): string[] => SENTINELS.filter((sentinel) => text.includes(sentinel));

describe('the worker allowlist is the same one the Python projection enforces', () => {
  const python = readFileSync(join(process.cwd(), '..', 'pipeline', 'ev_pipeline', 'translate', 'worker_projection.py'), 'utf8');
  const block = (start: string, end: string): string => python.slice(python.indexOf(start), python.indexOf(end, python.indexOf(start)));
  const words = (text: string): string[] => [...text.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"/gu)].map((m) => m[1]!);

  it('pins the source keys, required keys, statement keys and prohibited keys across both languages', () => {
    const sourceKeys = block('WORKER_SOURCE_KEYS', 'WORKER_SOURCE_REQUIRED');
    for (const [kind, keys] of Object.entries(WORKER_SOURCE_KEYS)) {
      const line = sourceKeys.split('\n').slice(0).join('\n');
      const part = line.slice(line.indexOf(`"${kind}"`)); const body = part.slice(part.indexOf('{', part.indexOf('frozenset')) + 1, part.indexOf('}'));
      expect(new Set(words(body))).toEqual(keys);
    }
    const requiredBlock = block('WORKER_SOURCE_REQUIRED', 'WORKER_STATEMENT_KEYS');
    for (const [kind, keys] of Object.entries(WORKER_SOURCE_REQUIRED)) {
      const part = requiredBlock.slice(requiredBlock.indexOf(`"${kind}"`)); const body = part.slice(part.indexOf('{', part.indexOf('frozenset')) + 1, part.indexOf('}'));
      expect(new Set(words(body))).toEqual(new Set(keys));
    }
    expect(new Set(words(block('WORKER_STATEMENT_KEYS =', 'PROHIBITED_KEYS')))).toEqual(WORKER_STATEMENT_KEYS);
    expect(new Set(words(block('PROHIBITED_KEYS =', 'class ProjectionError')))).toEqual(PROHIBITED_KEYS);
  });
});

describe('the validator rejects internal review data in a worker package, even after re-hashing', () => {
  const internalKeys = [...PROHIBITED_KEYS, 'futureInternalField'];

  it.each(['HUMAN_REVIEWED', 'VERIFIED_OFFICIAL_LABEL', 'VERIFIED_GUIDE_EXACT'])('refuses any prohibited or unknown key in a %s source', async (status) => {
    for (const key of internalKeys) {
      const root = clone();
      (statementOf(root, status).source as Rec)[key] = 'PRIVATE_NOTE_SENTINEL';
      const problems = await problemsOf(root);
      expect(problems.some((p) => p.includes(`source.${key}: not an allowed worker source field`)), `${status}.${key}`).toBe(true);
    }
  });

  it('refuses a prohibited key nested inside an allowed value, and a key outside the statement allowlist', async () => {
    const root = clone();
    (statementOf(root, 'VERIFIED_GUIDE_EXACT').source as Rec).guards = { deep: [{ note: 'PRIVATE_NOTE_SENTINEL' }] };
    expect((await problemsOf(root)).some((p) => p.includes('prohibited key in a worker source'))).toBe(true);
    const second = clone();
    statementOf(second, 'HUMAN_REVIEWED').review = { actor: 'PRIVATE_REVIEWER_NAME_SENTINEL' };
    const problems = await problemsOf(second);
    expect(problems.some((p) => p.includes('review: not an allowed worker statement field'))).toBe(true);
    expect(problems.some((p) => p.includes('prohibited key in a worker statement'))).toBe(true);
  });

  it('refuses a source with a missing required field, an unknown kind, or any source on a non-eligible status', async () => {
    const root = clone();
    delete (statementOf(root, 'VERIFIED_OFFICIAL_LABEL').source as Rec).esPage;
    expect((await problemsOf(root)).some((p) => p.includes('esPage: required worker source field missing'))).toBe(true);
    const unknown = clone();
    (statementOf(unknown, 'HUMAN_REVIEWED').source as Rec).kind = 'SOMETHING_NEW';
    expect((await problemsOf(unknown)).some((p) => p.includes('source: invalid'))).toBe(true);
    for (const status of ['PENDING_REVIEW', 'UNAVAILABLE']) {
      const bad = clone();
      statementOf(bad, status).source = { kind: 'HUMAN' };
      expect((await problemsOf(bad)).some((p) => p.includes('Spanish present on non-eligible status'))).toBe(true);
    }
  });

  it('accepts the worker-safe package, and the parsed source is a new object holding only allowed keys', async () => {
    const result = await validatePackage(clone());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    for (const statement of result.package.statements) {
      if (statement.source === undefined) continue;
      expect(Object.keys(statement.source).every((key) => WORKER_SOURCE_KEYS[statement.source!.kind]!.has(key))).toBe(true);
    }
    const text = JSON.stringify(result.package);
    expect(leaked(text)).toEqual([]);
    expect([...PROHIBITED_KEYS].filter((key) => key !== 'note' && new RegExp(String.raw`"${key}"\s*:`, 'u').test(text))).toEqual([]);  // `note` is the package coverage note, not a statement field
  });
});

describe('download, IndexedDB and offline reading keep only worker-safe packages', () => {
  async function catalogEntry(): Promise<{ readonly product: CatalogProduct; readonly label: CatalogLabel; readonly store: PackageStore }> {
    const validated = await validateCatalog(indexFixture);
    if (!validated.ok) throw new Error(validated.problems.join('; '));
    const product = validated.index.products[0]!;
    const store = await PackageStore.open(`ev-privacy-${crypto.randomUUID()}`); opened.push(store);
    return { product, label: product.labels[0]!, store };
  }
  function serve(packageBody: string): void {
    const json = (body: string, type: string): Response => { const bytes = new TextEncoder().encode(body); return new Response(bytes, { status: 200, headers: { 'content-type': type, 'content-length': String(bytes.byteLength) } }); };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.includes('/data/packages/')) return json(packageBody, 'application/json');
      if (url.endsWith('.pdf')) return json(documentText, 'application/pdf');
      if (url.startsWith(`${BASE}evidence/`)) return bytesResponse(fixtureBytes(url.slice(BASE.length)), 'image/png');
      return new Response('not found', { status: 404 });
    }));
  }

  it('refuses a package that carries reviewer data, even with a valid content hash, and stores nothing', async () => {
    const { product, label, store } = await catalogEntry();
    const root = clone();
    const official = statementOf(root, 'VERIFIED_OFFICIAL_LABEL').source as Rec;
    official.confirmedBy = 'OFFICIAL_CONFIRMEDBY_SENTINEL'; official.note = 'PRIVATE_NOTE_SENTINEL';
    Object.assign(statementOf(root, 'HUMAN_REVIEWED').source as Rec, { author: 'PRIVATE_AUTHOR_NAME_SENTINEL', reviewer: 'PRIVATE_REVIEWER_NAME_SENTINEL', review: { reviewerText: 'REJECTED_ALTERNATIVE_SENTINEL' } });
    await rehash(root);
    const body = JSON.stringify(root);
    serve(body);
    const result = await downloadProduct(store, product, { ...label, contentHash: String(root.contentHash), bytes: new TextEncoder().encode(body).byteLength }, BASE);
    expect(result.ok).toBe(false);
    expect(await store.list()).toEqual([]);  // no partially accepted package
    expect((await store.readVerified(packageKey(product.productId, label.labelFileId))).ok).toBe(false);
  });

  it('stores the worker-safe package, and an offline reload reads back the identical projection with no sentinel', async () => {
    const { product, label, store } = await catalogEntry();
    serve(JSON.stringify(packageFixture));
    expect((await downloadProduct(store, product, label, BASE)).ok).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    const key = packageKey(product.productId, label.labelFileId);
    const first = await store.readVerified(key);
    expect(first.ok).toBe(true);
    const again = first.ok ? JSON.stringify(first.saved.body) : '';
    expect(leaked(again)).toEqual([]);
    const expected = await validatePackage(clone());
    expect(expected.ok && JSON.parse(again)).toEqual(expected.ok ? JSON.parse(JSON.stringify(expected.package)) : null);  // the stored projection is the validated one
    // A package edited inside IndexedDB (a stored record that no longer validates) is refused on read, not shown.
    const poisoned: SavedPackage = { ...(first as { saved: SavedPackage }).saved, body: structuredClone((first as { saved: SavedPackage }).saved.body) };
    (statementOf(poisoned.body as unknown as Rec, 'HUMAN_REVIEWED').source as Rec).author = 'PRIVATE_AUTHOR_NAME_SENTINEL';
    const blob = new Blob([documentText], { type: 'application/pdf' });
    const document: SavedDocument = { key, labelFileId: label.labelFileId, sha256: label.documentSha256!, bytes: blob.size, blob };
    await expect(store.saveVerified(poisoned, document, evidenceAssets(key))).rejects.toThrow();
  });
});

describe('the worker DOM renders named source fields, never the source object', () => {
  it.each<PackageSource['kind']>(['OFFICIAL_LABEL', 'HUMAN', 'GUIDE_EXACT'])('SourceDetails for %s prints none of the internal sentinels even if handed a hostile object', (kind) => {
    const hostile = { kind, documentId: 'DOC-1', documentVersionDate: '2025-07-29', documentSha256: 'a'.repeat(64), esPage: 2, entryRefs: ['E1'],
      confirmedBy: 'OFFICIAL_CONFIRMEDBY_SENTINEL', note: 'PRIVATE_NOTE_SENTINEL', author: 'PRIVATE_AUTHOR_NAME_SENTINEL', reviewer: 'PRIVATE_REVIEWER_NAME_SENTINEL',
      reviewerQualification: 'PRIVATE_QUALIFICATION_SENTINEL', review: { reviewerText: 'REJECTED_ALTERNATIVE_SENTINEL' }, adjudication: { note: 'INTERNAL_ADJUDICATION_SENTINEL' } };
    const { container } = render(<SourceDetails language="en" source={hostile as unknown as PackageSource} />);
    expect(leaked(container.textContent ?? '')).toEqual([]);
    expect(container.querySelector('pre')).toBeNull();
    expect(container.querySelector(`[data-source-kind="${kind}"]`)).not.toBeNull();
    if (kind === 'OFFICIAL_LABEL') expect(container.textContent).toContain('DOC-1');
    if (kind === 'GUIDE_EXACT') expect(container.textContent).toContain('E1');
  });

  it('the reader shows each eligible statement\'s source as named fields and no raw JSON', async () => {
    localStorage.setItem('ev-limitations-accepted-v1', 'yes');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      const respond = (body: string, type: string): Response => { const bytes = new TextEncoder().encode(body); return new Response(bytes, { status: 200, headers: { 'content-type': type, 'content-length': String(bytes.byteLength) } }); };
      if (url.endsWith('/data/index.json')) return respond(JSON.stringify(indexFixture), 'application/json');
      if (url.includes('/data/packages/')) return respond(JSON.stringify(packageFixture), 'application/json');
      if (url.endsWith('/data/labels/061842-00055-20250729.pdf')) return respond(documentText, 'application/pdf');
      if (url.includes('/data/evidence/')) return bytesResponse(fixtureBytes(url.slice(url.indexOf('/data/') + 6)), 'image/png');
      return new Response('not found', { status: 404 });
    }));
    render(<App />);
    const search = await screen.findByRole('searchbox');
    const button = screen.getByRole('button', { name: 'Buscar' });
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
    fireEvent.input(search, { target: { value: '61842-55' } });
    fireEvent.click(button);
    const link = await screen.findByRole('link', { name: 'SYNTHETIC PRODUCT' });
    act(() => { window.location.hash = link.getAttribute('href') ?? '#/'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await screen.findByRole('heading', { name: 'Confirme que es su producto' });
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Sí, es mi producto' }));
    await screen.findByText(/DATOS DE DEMOSTRACIÓN/u);
    const facts = [...document.querySelectorAll<HTMLElement>('.source-facts')];
    expect(facts.map((node) => node.dataset.sourceKind).sort()).toEqual(['GUIDE_EXACT', 'HUMAN', 'OFFICIAL_LABEL']);
    expect(document.querySelector('pre.source-json:not([data-raw-text])')).toBeNull();  // the old raw-JSON panel is gone
    const text = document.body.textContent ?? '';
    expect(leaked(text)).toEqual([]);
    expect(/"(?:confirmedBy|author|reviewer|approvers|review|adjudication|translatorQualification|reviewerQualification)"/u.test(text)).toBe(false);
  });
});
