import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { render } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { EnglishStatement } from '../src/App';
import { VERIFIED_BULLET_GLYPH, displayText, unverifiedGlyphs } from '../src/lib/display';
import { message } from '../src/i18n';
import { validateCatalog } from '../src/lib/catalog-schema';
import { renderGuard, validatePackage } from '../src/lib/package';
import type { PackageStatement } from '../src/types';

// D-01 (owner-approved, narrow): the ONE PDF glyph `(cid:120)` is shown as the bullet "•" in the worker's reading view, and nothing else.
// Evidence for the mapping: the label PDF embeds a SymbolMT subset (Identity-H, no ToUnicode); glyph 120 is a single closed contour with
// aspect ratio 1.000 filling 1.003 of its bounding ellipse, and it is the only glyph the document uses from that font (994 of 994
// uses); the rendered page shows a bullet at the start of each list line. See docs/20 DEC-028. The stored text, its hash and the package
// are never changed. SYNTHETIC strings below, except the real published Paraquat package read by the last test (read only).
const RAW = '(cid:120) Call a poison control center or doctor IMMEDIATELY for treatment advice.';

describe('displayText: exactly one verified glyph', () => {
  it('maps (cid:120) to a bullet at the start, in the middle and repeated', () => {
    expect(VERIFIED_BULLET_GLYPH).toBe('(cid:120)');
    expect(displayText(RAW)).toBe('• Call a poison control center or doctor IMMEDIATELY for treatment advice.');
    expect(displayText('Wear gloves (cid:120) and goggles (cid:120)')).toBe('Wear gloves • and goggles •');
    expect(displayText('(cid:120)(cid:120)')).toBe('••');
  });

  it('does NOT implement a global (cid:N) rule: any other id is left exactly as extracted', () => {
    for (const other of ['(cid:999)', '(cid:121)', '(cid:12)', '(cid:1200)', '(cid:1)', '(cid:0120)', '(CID:120)', '(cid: 120)', '(cid:120', 'cid:120)', '(cid:120 )']) {
      expect(displayText(`Wear ${other} gloves`)).toBe(`Wear ${other} gloves`);
    }
    expect(displayText('(cid:999) (cid:120)')).toBe('(cid:999) •');
  });

  it('is a pure display function: it changes nothing but the one token, and does not touch plain text', () => {
    const plain = 'Do not enter the treated area for 12 hours. Keep (cid)text as is.';
    expect(displayText(plain)).toBe(plain);
    expect(displayText('')).toBe('');
    expect(displayText(displayText(RAW))).toBe(displayText(RAW));
  });

  it('reports every other glyph id as unverified, so it stays flagged', () => {
    expect(unverifiedGlyphs(RAW)).toEqual([]);
    expect(unverifiedGlyphs('(cid:120) a (cid:999) b (cid:121) c (cid:999)')).toEqual(['(cid:999)', '(cid:121)']);
    expect(unverifiedGlyphs('plain text')).toEqual([]);
  });
});

describe('EnglishStatement: display, flag and raw source', () => {
  it('shows the bullet, hides the raw token from the reading line, and keeps the raw text in the source panel', () => {
    const { container } = render(<EnglishStatement language="en" text={RAW} />);
    const line = container.querySelector('p.en') as HTMLElement;
    expect(line.textContent).toContain('• Call a poison control center');
    expect(line.textContent).not.toContain('(cid:120)');
    expect(line.getAttribute('lang')).toBe('en');
    const raw = container.querySelector('[data-raw-text]') as HTMLElement;
    expect(raw.textContent).toBe(RAW);  // byte-for-byte what was extracted, never the display string
    expect(container.querySelector('[data-unmapped-glyph]')).toBeNull();  // (cid:120) is verified, so there is nothing to flag
  });

  it('flags an unverified glyph, keeps it visible in the English line, and does not replace it', () => {
    const text = '(cid:999) Wear gloves.';
    const { container } = render(<EnglishStatement language="en" text={text} />);
    expect(container.querySelector('p.en')?.textContent).toContain('(cid:999) Wear gloves.');
    const flag = container.querySelector('[data-unmapped-glyph]') as HTMLElement;
    expect(flag.getAttribute('data-unmapped-glyph')).toBe('(cid:999)');
    expect(flag.textContent).toBe(message('en', 'reader.glyphUnknown'));
    expect(container.querySelector('[data-raw-text]')?.textContent).toBe(text);
  });

  it('flags only the unverified glyph when both appear, and the flag text is localised', () => {
    const text = '(cid:120) first (cid:999) second';
    const { container } = render(<EnglishStatement language="es" text={text} />);
    expect(container.querySelector('p.en')?.textContent).toContain('• first (cid:999) second');
    expect(container.querySelector('[data-unmapped-glyph]')?.textContent).toBe(message('es', 'reader.glyphUnknown'));
    expect(container.querySelector('details > summary')?.textContent).toBe(message('es', 'reader.rawText'));
  });

  it('plain English text has no raw-text panel and no flag', () => {
    const { container } = render(<EnglishStatement language="en" text="Keep out of reach of children." />);
    expect(container.querySelector('[data-raw-text]')).toBeNull();
    expect(container.querySelector('[data-unmapped-glyph]')).toBeNull();
    expect(container.querySelector('p.en')?.textContent).toContain('Keep out of reach of children.');
  });
});

describe('the real published Paraquat package is untouched by the display mapping (read only)', () => {
  const DATA = join(process.cwd(), 'public', 'data');
  const readJson = (path: string): unknown => JSON.parse(readFileSync(join(DATA, path), 'utf-8'));

  it('keeps en and enSha256 byte-identical through parsing and rendering, and the package bytes match their published hash', async () => {
    const catalog = await validateCatalog(readJson('index.json'));
    if (!catalog.ok) throw new Error(catalog.problems.join('; '));
    const label = catalog.index.products.find((product) => product.productId === '87290-35')!.labels[0]!;
    const bytes = readFileSync(join(DATA, label.path));
    const rawPackage = JSON.parse(bytes.toString('utf-8')) as { readonly statements: readonly PackageStatement[]; readonly contentHash: string };
    const parsed = await validatePackage(rawPackage, label);
    if (!parsed.ok) throw new Error(parsed.problems.join('; '));
    const withGlyph = rawPackage.statements.filter((statement) => statement.en.includes('(cid:120)'));
    expect(withGlyph.length).toBeGreaterThan(0);
    const gate = parsed.package.capabilityGates.guideMatching;
    for (const statement of withGlyph) {
      expect(createHash('sha256').update(statement.en, 'utf8').digest('hex')).toBe(statement.enSha256);  // the stored hash still matches the stored text
      const parsedStatement = parsed.package.statements.find((candidate) => candidate.id === statement.id)!;
      expect(parsedStatement.en).toBe(statement.en);
      expect(parsedStatement.enSha256).toBe(statement.enSha256);
      const rendered = await renderGuard(parsedStatement, gate);
      expect(rendered.en).toBe(statement.en);  // the row keeps the raw text; only the view maps the glyph
      expect(displayText(rendered.en)).not.toContain('(cid:120)');
    }
    expect(label.path).toContain(rawPackage.contentHash);  // the package is published under its own content hash, and that did not change
  });
});
