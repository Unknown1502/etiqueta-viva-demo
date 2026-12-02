import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import indexFixture from '../tests/fixtures/index.json';
import packageFixture from '../tests/fixtures/package.synthetic.json';
import documentText from '../tests/fixtures/labels/061842-00055-20250729.pdf?raw';
import { App } from '../src/App';
import { I8_NOTICE, message } from '../src/i18n';
import { bytesResponse, fixtureBytes } from './evidence-fixtures';

function response(body: string, type: string): Response {
  const bytes = new TextEncoder().encode(body);
  return new Response(bytes, { status: 200, headers: { 'content-type': type, 'content-length': String(bytes.byteLength) } });
}

describe('worker journey', () => {
  it('shows limitations before any product content', () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(JSON.stringify(indexFixture), 'application/json')));
    render(<App />);
    expect(screen.getByRole('heading', { name: 'Antes de empezar' })).toBeTruthy();
    expect(screen.queryByText('SYNTHETIC PRODUCT')).toBeNull();
  });

  it('searches, explicitly confirms, downloads, verifies and reads English with only eligible Spanish', async () => {
    localStorage.setItem('ev-limitations-accepted-v1', 'yes');
    const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/data/index.json')) return response(JSON.stringify(indexFixture), 'application/json');
      if (url.includes('/data/packages/')) return response(JSON.stringify(packageFixture), 'application/json');
      if (url.endsWith('/data/labels/061842-00055-20250729.pdf')) return response(documentText, 'application/pdf');
      if (url.includes('/data/evidence/')) return bytesResponse(fixtureBytes(url.slice(url.indexOf('/data/') + 6)), 'image/png');
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    let blobs = 0;
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => `blob:evidence-${(blobs += 1)}`) });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    render(<App />);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/data/index.json'))).toBe(true));
    const search = await screen.findByRole('searchbox');
    const searchButton = screen.getByRole('button', { name: 'Buscar' });
    await waitFor(() => expect(searchButton.hasAttribute('disabled')).toBe(false));
    fireEvent.input(search, { target: { value: '352-384' } });
    fireEvent.click(searchButton);
    const product = await screen.findByRole('link', { name: 'SYNTHETIC PRODUCT' });
    window.location.hash = product.getAttribute('href') ?? '#/';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(await screen.findByRole('heading', { name: 'Confirme que es su producto' })).toBeTruthy();
    // A main label in its own container (no bilingual supplement) keeps its source link.
    expect([...document.querySelectorAll('a[data-source-link]')].map((a) => a.getAttribute('data-source-link'))).toEqual(['061842-00055-20250729-synthetic-main']);
    // Explicit download only: nothing product-specific is fetched before the user confirms.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/data/packages/') || String(url).endsWith('.pdf'))).toBe(false);
    // N3: 352-384 reached the product through a recorded transfer: explicit banner, and an extra acknowledgement is required.
    const banner = document.querySelector('.relationship[data-relation="TRANSFER"]');
    expect(banner?.querySelector('strong')?.textContent).toBe('352-384 → 61842-55');
    expect(banner?.querySelector('[data-transfer-date="SOURCE_PROVIDED"]')?.textContent).toContain('2023-01-12');
    // N4: the source-provided date is also shown in words for the UI language (platform date formatting, not authored text).
    const inWords = new Intl.DateTimeFormat('es', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date('2023-01-12T00:00:00Z'));
    expect(banner?.querySelector('[data-transfer-date="SOURCE_PROVIDED"]')?.textContent).toContain(inWords);
    expect(banner?.textContent).toContain('SYNTHETIC PREVIOUS CO');
    expect(product.getAttribute('href')).toBe('#/p/61842-55?via=352-384');
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(3);
    fireEvent.click(boxes[0]!); fireEvent.click(boxes[1]!);
    fireEvent.click(screen.getByRole('button', { name: 'Sí, es mi producto' }));
    expect(await screen.findByText(message('es', 'identity.warn'), { selector: '.err' })).toBeTruthy();  // not selected without it
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/data/packages/'))).toBe(false);
    fireEvent.click(boxes[2]!);
    fireEvent.click(screen.getByRole('button', { name: 'Sí, es mi producto' }));
    expect(await screen.findByText(/DATOS DE DEMOSTRACIÓN/u)).toBeTruthy();
    expect(screen.getAllByText(/Etiqueta \(inglés\):/u).length).toBeGreaterThan(0);
    expect(document.querySelector('[data-action="open-original"]')).not.toBeNull();  // separate main label: the original file opens
    expect(screen.getAllByText('Sin traducción oficial disponible en esta guía.').length).toBeGreaterThan(0);
    expect(screen.queryByText('SYNTHETIC CANDIDATE')).toBeNull();
    // I8: the exact notice in its own Spanish node; the reason is a separate chip (DEC-024).
    const notices = screen.getAllByText(I8_NOTICE);
    expect(notices.every((node) => node.textContent === I8_NOTICE && node.getAttribute('lang') === 'es')).toBe(true);
    const chips = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.chip[data-reason]')];
    expect(chips().map((chip) => chip.dataset.reason)).toEqual(['PENDING_HUMAN_REVIEW']);
    // Canonical statuses are preserved; generic UNAVAILABLE gets no reason chip (no confirmed source absence).
    expect(document.querySelector('[data-status="PENDING_REVIEW"] .chip[data-reason="PENDING_HUMAN_REVIEW"]')).not.toBeNull();
    expect(document.querySelector('[data-status="UNAVAILABLE"]')).not.toBeNull();
    expect(document.querySelector('[data-status="UNAVAILABLE"] .chip')).toBeNull();
    expect(chips().find((chip) => chip.dataset.reason === 'PENDING_HUMAN_REVIEW')?.textContent).toBe(message('es', 'reason.PENDING_HUMAN_REVIEW'));
    expect(chips().every((chip) => !(chip.textContent ?? '').includes(I8_NOTICE))).toBe(true);
    // D-12: package status names are internal; the worker sees localised labels, never the enum token (the data-status attribute keeps it).
    const visibleText = (): string => { const copy = document.body.cloneNode(true) as HTMLElement; copy.querySelectorAll('pre').forEach((node) => node.remove()); return copy.textContent ?? ''; };
    expect(visibleText()).not.toMatch(/(?:PENDING_REVIEW|UNAVAILABLE|AMBIGUOUS|REJECTED|STALE_VERSION|HUMAN_REVIEWED|VERIFIED_[A-Z_]+)/u);
    expect(document.querySelector('[data-status="PENDING_REVIEW"] details .muted')?.textContent).toContain(message('es', 'reason.PENDING_HUMAN_REVIEW'));
    fireEvent.click(screen.getByRole('button', { name: 'English' }));
    expect(await screen.findByText(message('en', 'reason.PENDING_HUMAN_REVIEW'))).toBeTruthy();
    expect(screen.getAllByText(I8_NOTICE)).toHaveLength(notices.length);  // unchanged, not translated, in English mode

    // N2 "See it on the label": the statement-level crop and the full page with that statement's region marked.
    const evidenceButton = (id: string): HTMLElement => document.querySelector<HTMLElement>(`button.evidence-open[data-statement="${id}"]`)!;
    fireEvent.click(evidenceButton('L:p1:s1'));
    const crop = await screen.findByRole('img', { name: message('en', 'evidence.crop') });
    expect(crop.getAttribute('src')).toMatch(/^blob:evidence-/u);
    const page = screen.getByRole('img', { name: message('en', 'evidence.page') });
    expect(page.getAttribute('src')).toMatch(/^blob:evidence-/u);
    const rect = document.querySelector('.evidence .page-overlay rect.highlight');
    expect(rect?.getAttribute('data-bbox')).toBe('72,80,400,92');
    expect([rect?.getAttribute('x'), rect?.getAttribute('y'), rect?.getAttribute('width'), rect?.getAttribute('height')]).toEqual(['72', '80', '328', '12']);
    expect(document.querySelector('.evidence .page-overlay')?.getAttribute('viewBox')).toBe('0 0 612 792');
    // A statement whose box could not be established: no crop, no highlight, an explicit unavailability notice.
    fireEvent.click(evidenceButton('L:p1:s4'));
    expect(await screen.findByText(message('en', 'evidence.unavailable'))).toBeTruthy();
    expect(document.querySelector('.evidence[data-evidence-status="UNAVAILABLE"]')).not.toBeNull();
    expect(screen.queryByRole('img', { name: message('en', 'evidence.crop') })).toBeNull();
    expect(document.querySelector('.evidence .page-overlay')).toBeNull();
    expect(await screen.findByRole('img', { name: message('en', 'evidence.fullOnly') })).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/data/evidence/'))).toHaveLength(2);  // fetched once, at download
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/data/packages/'))).toBe(true));
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('.pdf'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('epa.gov'))).toBe(false);
  });
});
