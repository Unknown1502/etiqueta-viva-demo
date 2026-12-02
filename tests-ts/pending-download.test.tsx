import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexFixture from '../tests/fixtures/index.json';
import packageFixture from '../tests/fixtures/package.synthetic.json';
import documentText from '../tests/fixtures/labels/061842-00055-20250729.pdf?raw';
import { App } from '../src/App';
import { message } from '../src/i18n';
import { PackageStore } from '../src/lib/package-store';
import { bytesResponse, fixtureBytes } from './evidence-fixtures';

// D-09: a failed download waits for the user. Coming back online must not spend mobile data in the background. This file runs alone
// because it uses the app's default IndexedDB. SYNTHETIC fixtures; jsdom, not a device.
const KEY = '61842-55/061842-00055-20250729';
const ITEM = { key: KEY, productId: '61842-55', labelFileId: '061842-00055-20250729', packageUrl: 'unused', documentUrl: 'unused', attempts: 0, queuedAt: '2026-12-01T00:00:00Z', lastError: 'network down' };

function json(body: string, type: string): Response {
  const bytes = new TextEncoder().encode(body);
  return new Response(bytes, { status: 200, headers: { 'content-type': type, 'content-length': String(bytes.byteLength) } });
}
function serve() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/data/index.json')) return json(JSON.stringify(indexFixture), 'application/json');
    if (url.includes('/data/packages/')) return json(JSON.stringify(packageFixture), 'application/json');
    if (url.endsWith('.pdf')) return json(documentText, 'application/pdf');
    if (url.includes('/data/evidence/')) return bytesResponse(fixtureBytes(url.slice(url.indexOf('/data/') + 6)), 'image/png');
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
const productFetches = (mock: ReturnType<typeof serve>): number => mock.mock.calls.filter(([url]) => /\/data\/(packages|evidence|labels)\//u.test(String(url)) || String(url).endsWith('.pdf')).length;
async function queue(): Promise<void> {
  const store = await PackageStore.open(); await store.enqueue(ITEM); await store.close();
}
afterEach(() => { vi.unstubAllGlobals(); });

describe('pending download (D-09)', () => {
  it('shows a pending row, does nothing when the network returns, and downloads only after Retry', async () => {
    localStorage.setItem('ev-limitations-accepted-v1', 'yes');
    await queue();
    const fetchMock = serve();
    render(<App />);
    const row = await waitFor(() => { const found = document.querySelector(`[data-pending="${KEY}"]`); if (found === null) throw new Error('no pending row yet'); return found; });
    expect(screen.getByRole('heading', { name: message('es', 'pending.title') })).toBeTruthy();
    expect(row.textContent).toContain(message('es', 'pending.body'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/data/index.json'))).toBe(true));

    // The connection returns (and returns again): no product file is requested and nothing is saved.
    act(() => { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('online')); });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(productFetches(fetchMock)).toBe(0);
    expect(document.querySelector(`[data-pending="${KEY}"]`)).not.toBeNull();
    const store = await PackageStore.open();
    expect(await store.list()).toEqual([]);
    await store.close();

    const retry = await screen.findByRole('button', { name: message('es', 'pending.retry') });
    await waitFor(() => expect(retry.hasAttribute('disabled')).toBe(false));
    fireEvent.click(retry);
    await waitFor(() => expect(document.querySelector(`[data-pending="${KEY}"]`)).toBeNull());
    expect(productFetches(fetchMock)).toBeGreaterThan(0);
    const after = await PackageStore.open();
    expect((await after.list()).map((item) => item.key)).toEqual([KEY]);
    expect(await after.queued()).toEqual([]);
    await after.close();
  });

  it('Cancel removes the pending row and its queue entry without fetching anything', async () => {
    localStorage.setItem('ev-limitations-accepted-v1', 'yes');
    await queue();
    const fetchMock = serve();
    render(<App />);
    const cancel = await screen.findByRole('button', { name: message('es', 'pending.cancel') });
    fireEvent.click(cancel);
    await waitFor(() => expect(document.querySelector(`[data-pending="${KEY}"]`)).toBeNull());
    expect(productFetches(fetchMock)).toBe(0);
    const store = await PackageStore.open();
    expect(await store.queued()).toEqual([]);
    await store.close();
  });

  it('a failed retry keeps the row and says why, and does not retry by itself', async () => {
    localStorage.setItem('ev-limitations-accepted-v1', 'yes');
    await queue();
    const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      if (String(input).endsWith('/data/index.json')) return json(JSON.stringify(indexFixture), 'application/json');
      return new Response('unavailable', { status: 503 });
    });
    vi.stubGlobal('fetch', fetchMock);
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    render(<App />);
    const retry = await screen.findByRole('button', { name: message('es', 'pending.retry') });
    await waitFor(() => expect(retry.hasAttribute('disabled')).toBe(false));
    fireEvent.click(retry);
    expect(await screen.findByText(message('es', 'save.failed'))).toBeTruthy();
    expect(document.querySelector(`[data-pending="${KEY}"]`)).not.toBeNull();
    const calls = fetchMock.mock.calls.length;
    act(() => { window.dispatchEvent(new Event('online')); });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(fetchMock.mock.calls.length).toBe(calls);
    const store = await PackageStore.open();
    await store.dequeue(KEY); await store.close();
  });
});
