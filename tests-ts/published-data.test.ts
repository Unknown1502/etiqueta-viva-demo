import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateCatalog } from '../src/lib/catalog-schema';
import { validatePackage } from '../src/lib/package';

// N4 regression. The published real-source catalog (app/public/data) must validate in the worker exactly as built by Python, and
// every package must survive PackageStore's re-validation of the parsed package (a parser that drops a field breaks the content
// hash on save). Read only; nothing here is generated or edited. Vitest runs from app/.
const DATA = join(process.cwd(), 'public', 'data');
const read = (path: string): unknown => JSON.parse(readFileSync(join(DATA, path), 'utf-8'));

describe('the published real-source catalog', () => {
  it('validates, and every package re-validates unchanged after parsing', async () => {
    const catalog = await validateCatalog(read('index.json'));
    expect(catalog.ok ? [] : catalog.problems).toEqual([]);
    if (!catalog.ok) return;
    expect(catalog.index.products.map((product) => product.productId).sort()).toEqual(['61842-55', '87290-35']);
    for (const product of catalog.index.products) {
      for (const label of product.labels) {
        const raw = read(label.path) as { readonly product: { readonly relationships?: unknown } };
        const parsed = await validatePackage(raw, label);
        expect(parsed.ok ? [] : parsed.problems).toEqual([]);
        if (!parsed.ok) continue;
        const again = await validatePackage(structuredClone(parsed.package), label);  // what saveVerified/readVerified check
        expect(again.ok ? [] : again.problems).toEqual([]);
        expect(parsed.package.product.relationships).toEqual(raw.product.relationships);
      }
    }
  });

  it('offers workers the derived pages 1-40 extract, never the composite container', async () => {
    const catalog = await validateCatalog(read('index.json'));
    if (!catalog.ok) throw new Error(catalog.problems.join('; '));
    const paraquat = catalog.index.products.find((product) => product.productId === '87290-35')!;
    const label = paraquat.labels[0]!;
    const parsed = await validatePackage(read(label.path), label);
    if (!parsed.ok) throw new Error(parsed.problems.join('; '));
    const pkgLabel = parsed.package.label;
    expect(pkgLabel.documentKind).toBe('DERIVED_PAGE_EXTRACT');
    expect(pkgLabel.documentPageRange).toEqual([1, 40]);
    expect(pkgLabel.documentParentSha256).toBe(pkgLabel.sha256);
    expect(pkgLabel.documentSha256).not.toBe(pkgLabel.sha256);
    expect(label.documentSha256).toBe(pkgLabel.documentSha256);
    expect(parsed.package.statements.every((statement) => statement.evidence?.cropPath?.includes('/crops/en/') && statement.evidence.pageImagePath === null)).toBe(true);
  });
});
