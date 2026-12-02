import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexFixture from '../tests/fixtures/index.json';
import { App } from '../src/App';
import { message } from '../src/i18n';
import { PackageStore } from '../src/lib/package-store';
import { refreshCatalog } from '../src/lib/sync';

// DEC-026: the service worker no longer caches the catalog index. The app persists the verified catalog in IndexedDB.
// These run in jsdom with fake-indexeddb: a simulated browser environment. They are not a real-browser run and not a device test.
const CATALOG_URL = 'https://example.test/data/index.json';
const opened: PackageStore[] = [];
afterEach(async () => { vi.unstubAllGlobals(); await Promise.all(opened.map((store) => store.close())); opened.length = 0; });

function response(body: string): Response {
  const bytes = new TextEncoder().encode(body);
  return new Response(bytes, { status: 200, headers: { 'content-type': 'application/json', 'content-length': String(bytes.byteLength) } });
}
const online = () => vi.fn(async (): Promise<Response> => response(JSON.stringify(indexFixture)));
const offline = () => vi.fn(async (): Promise<Response> => { throw new TypeError('network down'); });

async function store(name: string): Promise<PackageStore> {
  const s = await PackageStore.open(name); opened.push(s); return s;
}

describe('catalog persistence in IndexedDB (refreshCatalog)', () => {
  it('persists a verified online catalog and serves it on a later offline refresh', async () => {
    const s = await store(`ev-catalog-${crypto.randomUUID()}`);
    vi.stubGlobal('fetch', online());
    const first = await refreshCatalog(s, CATALOG_URL, '2026-11-27T00:00:00Z');
    expect(first.ok).toBe(true);
    expect((await s.getCatalog())?.index.indexHash).toBe(indexFixture.indexHash);
    vi.stubGlobal('fetch', offline());
    const later = await refreshCatalog(s, CATALOG_URL);
    expect(later).toMatchObject({ ok: false, reason: 'NETWORK' });
    expect(later.ok ? null : later.cached?.indexHash).toBe(indexFixture.indexHash);
  });

  it('returns no catalog and stores nothing on a first-ever offline refresh', async () => {
    const s = await store(`ev-catalog-${crypto.randomUUID()}`);
    vi.stubGlobal('fetch', offline());
    const result = await refreshCatalog(s, CATALOG_URL);
    expect(result).toMatchObject({ ok: false, reason: 'NETWORK', cached: null });
    expect(await s.getCatalog()).toBeNull();
  });

  it('does not persist a catalog that fails its hash check', async () => {
    const s = await store(`ev-catalog-${crypto.randomUUID()}`);
    vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => response(JSON.stringify({ ...indexFixture, indexHash: '0'.repeat(64) }))));
    expect(await refreshCatalog(s, CATALOG_URL)).toMatchObject({ ok: false, reason: 'INTEGRITY', cached: null });
    expect(await s.getCatalog()).toBeNull();
  });
});

describe('app launches: first-ever offline, online, then offline (one device profile)', () => {
  it('never claims a catalog it does not have, and reuses the persisted catalog offline', async () => {
    localStorage.setItem('ev-limitations-accepted-v1', 'yes');
    const unavailable = message('es', 'catalog.unavailable');
    const searchButton = (): HTMLElement => screen.getByRole('button', { name: message('es', 'search.button') });

    // 1. First-ever launch without a network and without a stored catalog.
    vi.stubGlobal('fetch', offline());
    render(<App />);
    expect(await screen.findByText(unavailable)).toBeTruthy();
    expect(searchButton().hasAttribute('disabled')).toBe(true);
    window.location.hash = '#/p/61842-55';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(await screen.findByText(unavailable)).toBeTruthy();
    expect(screen.queryByText(message('es', 'search.none'))).toBeNull();  // no "not in the available catalog" claim
    cleanup();
    window.location.hash = '#/';

    // 2. Online launch: the verified catalog is loaded and written to IndexedDB.
    vi.stubGlobal('fetch', online());
    render(<App />);
    await waitFor(() => expect(searchButton().hasAttribute('disabled')).toBe(false));
    expect(screen.queryByText(unavailable)).toBeNull();
    const check = await store('etiqueta-viva');
    expect((await check.getCatalog())?.index.indexHash).toBe(indexFixture.indexHash);
    cleanup();

    // 3. Later launch without a network: the persisted catalog is used; no unavailability notice.
    const offlineFetch = offline();
    vi.stubGlobal('fetch', offlineFetch);
    render(<App />);
    await waitFor(() => expect(offlineFetch).toHaveBeenCalled());
    await waitFor(() => expect(searchButton().hasAttribute('disabled')).toBe(false));
    fireEvent.input(screen.getByRole('searchbox'), { target: { value: '61842-55' } });
    fireEvent.click(searchButton());
    expect(await screen.findByRole('link', { name: 'SYNTHETIC PRODUCT' })).toBeTruthy();
    expect(screen.queryByText(unavailable)).toBeNull();
  });
});
