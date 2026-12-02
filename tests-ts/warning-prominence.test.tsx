import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import indexFixture from '../tests/fixtures/index.json';
import { ProductConfirmation } from '../src/App';
import type { UiLanguage } from '../src/i18n';
import { message } from '../src/i18n';
import { validateCatalog } from '../src/lib/catalog-schema';
import { PackageStore } from '../src/lib/package-store';
import type { CatalogProduct } from '../src/types';

// F-03 (final audit 2026-12-02): restricted use and the signal word must read as warnings, and a bare check mark must never stand alone as the
// restricted-use indicator. The label data are rendered verbatim (the signal word is the catalog's own string). SYNTHETIC fixtures; jsdom
// does not load the stylesheet, so the styling is checked in the CSS source and the structure in the DOM. This is not a visual or device test.
const opened: PackageStore[] = [];
afterEach(async () => { vi.unstubAllGlobals(); await Promise.all(opened.map((store) => store.close())); opened.length = 0; });

async function product(overrides: Partial<CatalogProduct> = {}): Promise<CatalogProduct> {
  const validated = await validateCatalog(indexFixture);
  if (!validated.ok) throw new Error(validated.problems.join('; '));
  const { restrictedUse: _r, signalWord: _s, ...base } = validated.index.products[0]!;
  return { ...base, ...overrides };
}
async function show(p: CatalogProduct, language: UiLanguage = 'es'): Promise<void> {
  const store = await PackageStore.open(`ev-ui-${crypto.randomUUID()}`); opened.push(store);
  render(<ProductConfirmation language={language} product={p} source="SEARCH" via={null} store={store} onSaved={async () => undefined} setIdentity={() => undefined} />);
}
const css = readFileSync(join(process.cwd(), 'css', 'app.css'), 'utf8');
const rule = (selector: string): string => { const m = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\s*\\{([^}]*)\\}`, 'u').exec(css); return m === null ? '' : m[1]!; };
const before = (a: Node, b: Node): boolean => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe('restricted use and signal word are warnings (F-03)', () => {
  it('states the restriction in words inside the warning block', async () => {
    await show(await product({ restrictedUse: true, signalWord: 'DANGER' }));
    const block = document.querySelector('[data-product-warning]');
    expect(block).not.toBeNull();
    const restricted = block!.querySelector('[data-restricted-use]');
    expect(restricted?.textContent).toBe(message('es', 'product.restricted'));          // explicit text: "Plaguicida de uso restringido"
    expect(restricted?.querySelector('strong')?.textContent).toBe(message('es', 'product.restricted'));
  });

  it('never uses a bare check mark as the restricted-use indicator', async () => {
    await show(await product({ restrictedUse: true, signalWord: 'DANGER' }));
    const bare = [...document.querySelectorAll('*')].filter((node) => node.children.length === 0 && /^[\s✓✔☑]+$/u.test(node.textContent ?? '') && (node.textContent ?? '').trim() !== '');
    expect(bare).toEqual([]);
    expect(document.body.textContent).not.toMatch(/✓/u);
  });

  it('shows the signal word verbatim and emphasised, in the same warning block', async () => {
    await show(await product({ restrictedUse: true, signalWord: 'DANGER' }));
    const signal = document.querySelector('[data-product-warning] [data-signal-word]');
    expect(signal).not.toBeNull();
    expect(signal!.querySelector('strong')?.textContent).toBe('DANGER');                  // the catalog's own value, unchanged
    expect(signal!.textContent).toContain(message('es', 'product.signal'));              // labelled with the existing UI string
  });

  it('applies the warning treatment in the stylesheet: border, background, heavy weight, large type, wrapping on narrow screens', () => {
    const block = rule('.warning-facts');
    expect(block).toMatch(/border[^;]*#c62828/iu);
    expect(block).toMatch(/background:\s*#fde8e8/iu);
    expect(block).toMatch(/overflow-wrap:\s*anywhere/u);
    const signal = rule('.warning-facts .signal-word strong');
    expect(signal).toMatch(/font-size:\s*1\.[3-9]/u);
    expect(signal).toMatch(/font-weight:\s*(700|800|900)/u);
    expect(rule('.warning-facts .restricted-use strong')).toMatch(/font-weight:\s*(700|800|900)/u);
  });

  it('sits above the identity checks and the confirm button', async () => {
    await show(await product({ restrictedUse: true, signalWord: 'DANGER' }));
    const block = document.querySelector('[data-product-warning]')!;
    const confirm = screen.getByRole('button', { name: message('es', 'identity.confirm') });
    expect(before(block, screen.getAllByRole('checkbox')[0]!)).toBe(true);
    expect(before(block, confirm)).toBe(true);
  });

  it('is shown in English too, with the English UI strings', async () => {
    await show(await product({ restrictedUse: true, signalWord: 'DANGER' }), 'en');
    expect(document.querySelector('[data-restricted-use]')?.textContent).toBe(message('en', 'product.restricted'));
    expect(document.querySelector('[data-signal-word] strong')?.textContent).toBe('DANGER');
  });

  it('adds nothing when the catalog has neither fact, and does not claim restriction when the flag is false', async () => {
    await show(await product({}));
    expect(document.querySelector('[data-product-warning]')).toBeNull();
    document.body.textContent = '';
    await show(await product({ restrictedUse: false, signalWord: 'CAUTION' }));
    expect(document.querySelector('[data-restricted-use]')).toBeNull();
    expect(document.querySelector('[data-signal-word] strong')?.textContent).toBe('CAUTION');
  });

  it('keeps the other facts, the identity checks and the disclaimer behaviour unchanged', async () => {
    await show(await product({ restrictedUse: true, signalWord: 'DANGER', status: 'Active', decisionNumber: '578845' }));
    expect(screen.getByText(message('es', 'product.status'))).toBeTruthy();
    expect(screen.getByText('Active')).toBeTruthy();
    expect(screen.getByText(message('es', 'product.decision'))).toBeTruthy();
    expect(screen.getByText('578845')).toBeTruthy();
    expect(screen.getAllByRole('alert')[0]?.textContent).toBe(message('es', 'identity.warn'));
    fireEvent.click(screen.getByRole('button', { name: message('es', 'identity.confirm') }));     // no checks ticked: refused, as before
    expect(await screen.findAllByRole('alert')).toHaveLength(2);
    expect(window.location.hash).not.toContain('#/r/');
  });
});
