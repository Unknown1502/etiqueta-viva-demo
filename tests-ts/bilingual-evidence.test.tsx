import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import indexFixture from '../tests/fixtures/index.bilingual.json';
import packageFixture from '../tests/fixtures/package.bilingual.synthetic.json';
import extractText from '../tests/fixtures/labels/061842-00055-20250729-main-p02-02.pdf?raw';
import { App } from '../src/App';
import { I8_NOTICE, message } from '../src/i18n';
import { bytesResponse, evidencePaths, fixtureBytes } from './evidence-fixtures';

// N2 closeout + N4. SYNTHETIC product whose container PDF also holds a bilingual supplement with Spanish awaiting human review.
// Worker view: the English crop only; no bilingual full page; the offline document is a derived page-range extract of the main
// pages (its own hash), never the container file; no pending Spanish as guidance.
function response(body: string, type: string): Response {
  const bytes = new TextEncoder().encode(body);
  return new Response(bytes, { status: 200, headers: { 'content-type': type, 'content-length': String(bytes.byteLength) } });
}

const range = (text: string): string => text.replace('{range}', '2–2');

describe('worker view of a product with a pending bilingual supplement', () => {
  it('shows only the English crop and offers the derived extract, never the bilingual pages or the container file', async () => {
    localStorage.setItem('ev-limitations-accepted-v1', 'yes');
    const label = packageFixture.label;
    const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/data/index.json')) return response(JSON.stringify(indexFixture), 'application/json');
      if (url.includes('/data/packages/')) return response(JSON.stringify(packageFixture), 'application/json');
      if (url.endsWith(`/data/${label.documentPath}`)) return response(extractText, 'application/pdf');
      if (url.includes('/data/evidence/')) return bytesResponse(fixtureBytes(url.slice(url.indexOf('/data/') + 6)), 'image/png');
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const open = vi.fn(); vi.stubGlobal('open', open);
    Object.defineProperty(window, 'open', { configurable: true, value: open });
    let blobs = 0;
    const created: Blob[] = [];
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn((blob: Blob) => { created.push(blob); return `blob:evidence-${(blobs += 1)}`; }) });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    render(<App />);
    const searchButton = await screen.findByRole('button', { name: 'Buscar' });
    await waitFor(() => expect(searchButton.hasAttribute('disabled')).toBe(false));
    fireEvent.input(screen.getByRole('searchbox'), { target: { value: '61842-55' } });
    fireEvent.click(searchButton);
    const product = await screen.findByRole('link', { name: 'SYNTHETIC PRODUCT' });
    window.location.hash = product.getAttribute('href') ?? '#/';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(await screen.findByRole('heading', { name: 'Confirme que es su producto' })).toBeTruthy();

    // Confirmation page: no link to the container (nor its URL); the main document names its derived extract and why the full
    // source PDF is withheld; the supplement is reviewer-only.
    expect(document.querySelectorAll('a[data-source-link]')).toHaveLength(0);
    expect([...document.querySelectorAll('a')].some((a) => (a.getAttribute('href') ?? '').includes('example.invalid'))).toBe(false);
    expect(document.querySelector('[data-source-restricted$="synthetic-supplement"]')?.textContent).toBe(message('es', 'source.reviewerOnly'));
    expect(document.querySelector('[data-derived-extract$="synthetic-supplement"]')).toBeNull();
    const derived = document.querySelector('[data-derived-extract$="synthetic-main"]');
    expect(derived?.textContent).toContain(range(message('es', 'source.derived')));
    expect(derived?.textContent).toContain(label.documentSha256);
    expect(document.querySelector('[data-source-restricted$="synthetic-main"]')?.textContent).toBe(message('es', 'source.compositeWithheld'));

    const boxes = screen.getAllByRole('checkbox');
    fireEvent.click(boxes[0]!); fireEvent.click(boxes[1]!);
    fireEvent.click(screen.getByRole('button', { name: 'Sí, es mi producto' }));
    expect(await screen.findByText(/DATOS DE DEMOSTRACIÓN/u)).toBeTruthy();

    // Reader: the derived extract is the only document action, with its disclosure, own hash and parent container hash.
    expect(document.querySelector('[data-source-restricted="label-file"]')).toBeNull();
    const disclosure = document.querySelector('[data-derived-extract="label-file"]');
    expect(disclosure?.textContent).toContain(range(message('es', 'source.derived')));
    expect(disclosure?.textContent).toContain(`SHA-256 ${label.documentSha256}`);
    expect(disclosure?.textContent).toContain(`SHA-256 ${label.documentParentSha256}`);
    expect(screen.queryByRole('button', { name: message('es', 'reader.original') })).toBeNull();
    const openExtract = screen.getByRole('button', { name: range(message('es', 'reader.derived')) });
    expect(openExtract.getAttribute('data-action')).toBe('open-original');
    fireEvent.click(openExtract);
    expect(open).toHaveBeenCalledTimes(1);
    expect(created.at(-1)?.size).toBe(new TextEncoder().encode(extractText).byteLength);

    // "See it on the label": the English crop only, with the reviewer-only notice for the full page.
    fireEvent.click(document.querySelector<HTMLElement>('button.evidence-open[data-statement="L:p1:s1"]')!);
    expect(await screen.findByRole('img', { name: message('es', 'evidence.crop') })).toBeTruthy();
    expect(screen.queryByRole('img', { name: message('es', 'evidence.page') })).toBeNull();
    expect(screen.queryByRole('img', { name: message('es', 'evidence.fullOnly') })).toBeNull();
    expect(document.querySelector('.evidence .page-overlay')).toBeNull();
    expect(document.querySelector('[data-page-image="REVIEWER_ONLY"]')?.textContent).toBe(message('es', 'evidence.pageReviewerOnly'));

    // Pending statement: English, the exact notice and the review chip; never Spanish, never an approved status.
    const pending = document.querySelector('[data-status="PENDING_REVIEW"]');
    expect(pending?.querySelector('.none')?.textContent).toBe(I8_NOTICE);
    expect(pending?.querySelector('.es')).toBeNull();
    expect(pending?.querySelector('.chip')?.getAttribute('data-reason')).toBe('PENDING_HUMAN_REVIEW');
    expect(screen.queryByText('SYNTHETIC CANDIDATE')).toBeNull();

    // Network: only English crops were downloaded as evidence; the only PDF requested was the derived extract (never the container).
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    const evidenceUrls = urls.filter((url) => url.includes('/data/evidence/'));
    expect(evidenceUrls).toHaveLength(evidencePaths(packageFixture).length);
    expect(evidenceUrls.every((url) => url.includes('/crops/en/'))).toBe(true);
    expect(urls.filter((url) => url.endsWith('.pdf'))).toEqual([expect.stringMatching(/-main-p02-02\.pdf$/u)]);
  });
});
