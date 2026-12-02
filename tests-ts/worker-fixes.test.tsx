import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexFixture from '../tests/fixtures/index.json';
import { App, ProductConfirmation, progressLine } from '../src/App';
import { message } from '../src/i18n';
import { validateCatalog } from '../src/lib/catalog-schema';
import { PackageStore } from '../src/lib/package-store';
import type { CatalogProduct } from '../src/types';

// QA register D-02, D-03, D-04, D-05, D-12, D-14, D-15, D-16, D-17. SYNTHETIC fixtures only; jsdom, not a browser or a device.
const LIMITATIONS = 'ev-limitations-accepted-v1';
const LANGUAGE = 'ev-ui-language-v1';
const opened: PackageStore[] = [];
afterEach(async () => { vi.unstubAllGlobals(); await Promise.all(opened.map((store) => store.close())); opened.length = 0; });

function indexResponse(): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(indexFixture));
  return new Response(bytes, { status: 200, headers: { 'content-type': 'application/json', 'content-length': String(bytes.byteLength) } });
}
function boot(): void {
  localStorage.setItem(LIMITATIONS, 'yes');
  document.documentElement.lang = 'es';
  vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => indexResponse()));
}
async function fixtureProduct(overrides: Partial<CatalogProduct> = {}, awaiting?: number): Promise<CatalogProduct> {
  const validated = await validateCatalog(indexFixture);
  if (!validated.ok) throw new Error(validated.problems.join('; '));
  const base = validated.index.products[0]!;
  const labels = awaiting === undefined ? base.labels : base.labels.map((label) => ({ ...label, coverage: { ...label.coverage, awaitingReview: { count: awaiting, percentOfStatements: null } } }));
  return { ...base, ...overrides, labels };
}
async function confirmation(product: CatalogProduct): Promise<PackageStore> {
  const store = await PackageStore.open(`ev-ui-${crypto.randomUUID()}`); opened.push(store);
  render(<ProductConfirmation language="es" product={product} source="SEARCH" via={null} store={store} onSaved={async () => undefined} setIdentity={() => undefined} />);
  return store;
}

describe('document language and remembered language (D-02, D-14)', () => {
  it('sets <html lang> to the UI language and back', async () => {
    boot();
    render(<App />);
    await screen.findByRole('searchbox');
    expect(document.documentElement.lang).toBe('es');
    fireEvent.click(screen.getByRole('button', { name: 'English' }));
    await waitFor(() => expect(document.documentElement.lang).toBe('en'));
    fireEvent.click(screen.getByRole('button', { name: 'Español' }));
    await waitFor(() => expect(document.documentElement.lang).toBe('es'));
  });

  it('remembers English after a reload', async () => {
    boot();
    const first = render(<App />);
    await screen.findByRole('searchbox');
    fireEvent.click(screen.getByRole('button', { name: 'English' }));
    await waitFor(() => expect(localStorage.getItem(LANGUAGE)).toBe('en'));
    first.unmount();
    document.documentElement.lang = 'es';  // a fresh page load starts from the static HTML
    render(<App />);
    await screen.findByRole('searchbox');
    expect(document.documentElement.lang).toBe('en');
    expect(screen.getByRole('button', { name: 'Español' })).toBeTruthy();
  });

  it('still works when browser storage for the language is blocked', async () => {
    boot();
    const realGet = Storage.prototype.getItem; const realSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) { if (key === LANGUAGE) throw new Error('blocked'); return realGet.call(this, key); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) { if (key === LANGUAGE) throw new Error('blocked'); realSet.call(this, key, value); });
    render(<App />);
    await screen.findByRole('searchbox');
    expect(document.documentElement.lang).toBe('es');
    fireEvent.click(screen.getByRole('button', { name: 'English' }));
    await waitFor(() => expect(document.documentElement.lang).toBe('en'));
  });
});

describe('one search field (D-03)', () => {
  it('has exactly one text input on the home screen, and submitting it returns results', async () => {
    boot();
    render(<App />);
    const search = await screen.findByRole('searchbox');
    expect(screen.getAllByRole('searchbox')).toHaveLength(1);
    expect(document.querySelector('#manual-reg')).toBeNull();
    expect([...document.querySelectorAll('input')].filter((input) => !['checkbox', 'radio', 'button', 'submit'].includes(input.type))).toHaveLength(1);
    const button = screen.getByRole('button', { name: 'Buscar' });
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
    fireEvent.input(search, { target: { value: '352-384' } });
    fireEvent.submit(search.closest('form')!);  // Enter in the field submits the form
    expect(await screen.findByRole('link', { name: 'SYNTHETIC PRODUCT' })).toBeTruthy();
  });
});

describe('pending-review banner comes from package data (D-05)', () => {
  it('shows for any product whose selected label has statements awaiting review, with the count from the data', async () => {
    await confirmation(await fixtureProduct({ productId: '9999-9', name: 'SYNTHETIC OTHER PRODUCT' }, 3));
    const banner = document.querySelector('[data-awaiting-review]');
    expect(banner?.getAttribute('data-awaiting-review')).toBe('3');
    expect(banner?.textContent).toBe(message('es', 'product.pending').replace('{count}', '3'));
  });

  it('still shows for the Paraquat product (35) and shows nothing when no statement is awaiting review, whatever the product number', async () => {
    await confirmation(await fixtureProduct({ productId: '87290-35', name: 'SYNTHETIC PARAQUAT-LIKE' }, 35));
    expect(document.querySelector('[data-awaiting-review="35"]')).not.toBeNull();
    document.body.textContent = '';
    await confirmation(await fixtureProduct({ productId: '87290-35', name: 'SYNTHETIC PARAQUAT-LIKE' }, 0));
    expect(document.querySelector('[data-awaiting-review]')).toBeNull();  // the product number alone no longer decides
    expect(screen.queryByText(/revisión humana independiente/u)).toBeNull();
  });
});

describe('confirmation page puts the decision first (D-04)', () => {
  it('shows identity facts, the checks and the confirm button before the collapsed source documents', async () => {
    await confirmation(await fixtureProduct({ restrictedUse: true, signalWord: 'SYNTHETIC DANGER' }));
    const confirm = screen.getByRole('button', { name: 'Sí, es mi producto' });
    const sources = document.querySelector('details[data-source-documents]')!;
    expect(sources).not.toBeNull();
    expect(sources.hasAttribute('open')).toBe(false);  // provenance stays available, one tap away
    expect(sources.querySelector('summary')?.textContent).toBe(message('es', 'product.sources'));
    expect(sources.querySelector('[data-source-document]')).not.toBeNull();
    const before = (a: Node, b: Node): boolean => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    for (const node of [screen.getByText('SYNTHETIC DANGER'), screen.getAllByRole('checkbox')[0]!, screen.getAllByRole('checkbox')[1]!]) expect(before(node, confirm)).toBe(true);
    expect(before(confirm, sources)).toBe(true);
    expect(screen.getByText(message('es', 'product.restricted'))).toBeTruthy();  // the restricted-use fact is above the button too
  });
});

describe('download failure messages (D-17)', () => {
  async function failWith(onLine: boolean, fetchMock: () => Promise<Response>): Promise<void> {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: onLine });
    vi.stubGlobal('fetch', vi.fn(fetchMock));
    await confirmation(await fixtureProduct());
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Sí, es mi producto' }));
  }
  afterEach(() => { Object.defineProperty(navigator, 'onLine', { configurable: true, value: true }); });

  it('says the download failed (not "no connection") for a server error while online', async () => {
    await failWith(true, async () => new Response('unavailable', { status: 503 }));
    expect(await screen.findByText(message('es', 'save.failed'))).toBeTruthy();
    expect(screen.queryByText(message('es', 'save.network'))).toBeNull();
  });

  it('says there is no connection when the device is offline', async () => {
    await failWith(false, async () => { throw new TypeError('network down'); });
    expect(await screen.findByText(message('es', 'save.network'))).toBeTruthy();
    expect(screen.queryByText(message('es', 'save.failed'))).toBeNull();
  });
});

describe('download progress is localised and overall (D-12)', () => {
  const ENUM_TOKEN = /\b(?:PACKAGE|DOCUMENT|EVIDENCE|PENDING_REVIEW)\b/u;
  it('names the phase in the UI language and counts files, with no internal enum name', () => {
    for (const language of ['es', 'en'] as const) {
      const lines = [
        progressLine(language, { phase: 'PACKAGE', loaded: 50, total: 100, fileNumber: 1, fileCount: null }),
        progressLine(language, { phase: 'DOCUMENT', loaded: 10, total: null, fileNumber: 2, fileCount: null }),
        progressLine(language, { phase: 'EVIDENCE', loaded: 100, total: 100, fileNumber: 12, fileCount: 37 }),
      ];
      for (const line of lines) expect(line).not.toMatch(ENUM_TOKEN);
      expect(lines[0]).toBe(`${message(language, 'saved.progress')} · ${message(language, 'saved.phase.PACKAGE')} 50%`);
      expect(lines[2]).toBe(`${message(language, 'saved.progress')} · ${message(language, 'saved.phase.EVIDENCE')} · ${message(language, 'saved.file').replace('{done}', '12').replace('{total}', '37')}`);
    }
    expect(progressLine('es', { phase: 'EVIDENCE', loaded: 1, total: 1, fileNumber: 12, fileCount: 37 })).toContain('Archivo 12 de 37');
  });

  it('does not restart the percentage for each of many images: the overall counter only grows', () => {
    const numbers = Array.from({ length: 35 }, (_, index) => progressLine('es', { phase: 'EVIDENCE', loaded: 100, total: 100, fileNumber: 3 + index, fileCount: 37 }));
    expect(new Set(numbers).size).toBe(35);
    expect(numbers.every((line) => !line.includes('%'))).toBe(true);
  });
});

describe('typography and touch targets (D-15, D-16)', () => {
  const css = readFileSync(join(process.cwd(), 'css', 'app.css'), 'utf8');
  it('keeps headings in the case the strings are written in', () => {
    expect(css).not.toMatch(/text-transform\s*:\s*capitalize/u);
  });
  it('gives the brand link, back links and language button a 44 px target', () => {
    expect(css).toMatch(/\.brand,\s*a\.back\s*\{[^}]*min-height:\s*44px/u);
    expect(css).toMatch(/button\.lang\s*\{[^}]*min-height:\s*44px/u);
  });
});
