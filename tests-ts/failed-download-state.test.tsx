import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexFixture from '../tests/fixtures/index.json';
import packageFixture from '../tests/fixtures/package.synthetic.json';
import documentText from '../tests/fixtures/labels/061842-00055-20250729.pdf?raw';
import { App } from '../src/App';
import { message } from '../src/i18n';
import { PackageStore } from '../src/lib/package-store';
import { bytesResponse, fixtureBytes } from './evidence-fixtures';

// F-01 (final audit 2026-12-02): after a failed download the pending-download card must appear on the home screen WITHOUT a reload, and the
// stale "Descargando ..." progress line must not stay next to the failure message. The failure comes from the real downloadProduct (a rejected
// fetch of the first evidence image), so the real queue entry is written. SYNTHETIC fixtures; jsdom, not a device. This file runs alone because
// it uses the app's default IndexedDB.
const KEY = '61842-55/061842-00055-20250729';
const PROGRESS = message('es', 'saved.progress');
const net = { failEvidence: true };

function body(text: string, type: string): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(bytes, { status: 200, headers: { 'content-type': type, 'content-length': String(bytes.byteLength) } });
}
function serve() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/data/index.json')) return body(JSON.stringify(indexFixture), 'application/json');
    if (url.includes('/data/packages/')) return body(JSON.stringify(packageFixture), 'application/json');
    if (url.endsWith('.pdf')) return body(documentText, 'application/pdf');
    if (url.includes('/data/evidence/')) {
      if (net.failEvidence) throw new TypeError('network down');
      return bytesResponse(fixtureBytes(url.slice(url.indexOf('/data/') + 6)), 'image/png');
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
function goto(hash: string): void {
  act(() => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
}
async function confirmProduct(): Promise<void> {
  await screen.findByRole('heading', { name: message('es', 'identity.title') });
  for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
  fireEvent.click(screen.getByRole('button', { name: message('es', 'identity.confirm') }));
}
const pendingRow = (): Element | null => document.querySelector(`[data-pending="${KEY}"]`);
async function start() {
  localStorage.setItem('ev-limitations-accepted-v1', 'yes');
  net.failEvidence = true;
  const fetchMock = serve();
  render(<App />);
  await screen.findByRole('searchbox');
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/data/index.json'))).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  goto('#/p/61842-55');
  return fetchMock;
}
afterEach(async () => {
  vi.unstubAllGlobals();
  const store = await PackageStore.open();
  for (const item of await store.queued()) await store.dequeue(item.key);
  for (const item of await store.list()) await store.remove(item.key);
  await store.close();
});

describe('F-01 failed download state', () => {
  it('clears the stale progress line and shows the failure message', async () => {
    await start();
    await confirmProduct();
    expect(await screen.findByText(message('es', 'save.failed'))).toBeTruthy();
    expect(screen.queryByText(new RegExp(PROGRESS, 'u'))).toBeNull();   // no "Descargando · ..." left beside the error
    expect(screen.getByRole('button', { name: message('es', 'identity.confirm') }).hasAttribute('disabled')).toBe(false);   // the user may try again
  });

  it('shows the pending-download card on the home screen without remounting or reloading the app', async () => {
    await start();
    await confirmProduct();
    await screen.findByText(message('es', 'save.failed'));
    const store = await PackageStore.open();
    expect((await store.queued()).map((item) => item.key)).toEqual([KEY]);   // the retryable item is preserved in the queue
    expect(await store.list()).toEqual([]);                                  // and nothing half-stored
    await store.close();
    goto('#/');                                                              // same mounted App: no render() call, no reload
    await waitFor(() => { if (pendingRow() === null) throw new Error('pending card not shown'); });
    expect(screen.getByRole('heading', { name: message('es', 'pending.title') })).toBeTruthy();
    expect(screen.getByRole('button', { name: message('es', 'pending.retry') })).toBeTruthy();
    expect(screen.getByRole('button', { name: message('es', 'pending.cancel') })).toBeTruthy();
  });

  it('does not retry by itself, and Retry then completes the download and clears the queue', async () => {
    const fetchMock = await start();
    await confirmProduct();
    await screen.findByText(message('es', 'save.failed'));
    goto('#/');
    await waitFor(() => { if (pendingRow() === null) throw new Error('pending card not shown'); });
    const before = fetchMock.mock.calls.length;
    act(() => { window.dispatchEvent(new Event('online')); });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fetchMock.mock.calls.length).toBe(before);                        // no automatic retry
    net.failEvidence = false;
    const retry = await screen.findByRole('button', { name: message('es', 'pending.retry') });
    await waitFor(() => expect(retry.hasAttribute('disabled')).toBe(false));
    fireEvent.click(retry);
    await waitFor(() => expect(pendingRow()).toBeNull());
    const store = await PackageStore.open();
    expect((await store.list()).map((item) => item.key)).toEqual([KEY]);
    expect(await store.queued()).toEqual([]);
    await store.close();
  });

  it('Cancel on the card removes the queue entry and stores nothing', async () => {
    await start();
    await confirmProduct();
    await screen.findByText(message('es', 'save.failed'));
    goto('#/');
    await waitFor(() => { if (pendingRow() === null) throw new Error('pending card not shown'); });
    fireEvent.click(screen.getByRole('button', { name: message('es', 'pending.cancel') }));
    await waitFor(() => expect(pendingRow()).toBeNull());
    const store = await PackageStore.open();
    expect(await store.queued()).toEqual([]);
    expect(await store.list()).toEqual([]);
    await store.close();
  });

  it('a successful download is unchanged: it opens the reader, queues nothing and shows no pending card or progress text', async () => {
    net.failEvidence = false;
    localStorage.setItem('ev-limitations-accepted-v1', 'yes');
    serve();
    render(<App />);
    await screen.findByRole('searchbox');
    await new Promise((resolve) => setTimeout(resolve, 50));
    goto('#/p/61842-55');
    await confirmProduct();
    await waitFor(() => expect(window.location.hash).toContain('#/r/61842-55/061842-00055-20250729'), { timeout: 5000 });
    const store = await PackageStore.open();
    expect((await store.list()).map((item) => item.key)).toEqual([KEY]);
    expect(await store.queued()).toEqual([]);
    await store.close();
    goto('#/');
    await screen.findByRole('searchbox');
    expect(pendingRow()).toBeNull();
    expect(screen.queryByText(new RegExp(PROGRESS, 'u'))).toBeNull();
  });
});
