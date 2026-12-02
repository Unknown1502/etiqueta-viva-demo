import { describe, expect, it } from 'vitest';
import packageFixture from '../tests/fixtures/package.synthetic.json';
import { documentHash, sha256Hex } from '../src/lib/canonical';
import { renderGuard, validatePackage, workerMayOpenContainer } from '../src/lib/package';
import bilingualFixture from '../tests/fixtures/package.bilingual.synthetic.json';
import { spanishAllowed } from '../src/lib/status';

const clone = (): unknown => structuredClone(packageFixture);
async function rehash(record: Record<string, unknown>): Promise<void> { record.contentHash = await documentHash(record, 'contentHash'); }
function isRecordValue(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function asRecord(value: unknown): Record<string, unknown> { if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not record'); return value as Record<string, unknown>; }

describe('worker package validation and RenderGuard', () => {
  it('accepts the package emitted and hashed by Python', async () => {
    const result = await validatePackage(clone());
    expect(result.ok ? result.package.contentHash : result.problems).toEqual(packageFixture.contentHash);
  });

  it('allows only the four source-specific approved statuses', () => {
    expect(['VERIFIED_OFFICIAL_LABEL', 'VERIFIED_GUIDE_EXACT', 'VERIFIED_GUIDE_TEMPLATE', 'HUMAN_REVIEWED'].every(spanishAllowed)).toBe(true);
    expect(['PENDING_REVIEW', 'AMBIGUOUS', 'UNAVAILABLE', 'REJECTED', 'STALE_VERSION', 'APPROVED'].some(spanishAllowed)).toBe(false);
  });

  it('rejects Spanish inserted under every non-eligible status even after re-hashing', async () => {
    for (const status of ['PENDING_REVIEW', 'AMBIGUOUS', 'UNAVAILABLE', 'REJECTED', 'STALE_VERSION']) {
      const root = asRecord(clone()); const statements = root.statements as Record<string, unknown>[];
      const statement = statements.find((item) => item.status === 'UNAVAILABLE');
      expect(statement).toBeDefined();
      statement!.status = status; statement!.es = 'SYNTHETIC LEAK'; statement!.esSha256 = await sha256Hex('SYNTHETIC LEAK');
      await rehash(root);
      const result = await validatePackage(root);
      expect((result.ok ? [] : result.problems).some((problem) => problem.includes('Spanish present'))).toBe(true);
    }
  });

  it('blocks Guide content when the package gate is incomplete', async () => {
    const root = asRecord(clone());
    const gates = asRecord(root.capabilityGates); const guide = asRecord(gates.guideMatching); guide.decision = 'INCOMPLETE'; await rehash(root);
    const result = await validatePackage(root);
    expect((result.ok ? [] : result.problems).some((problem) => problem.includes('Guide source blocked'))).toBe(true);
  });

  it('rejects stale official-document identity, and any human-approval record placed in a worker source (DEC-036)', async () => {
    const root = asRecord(clone()); const statements = root.statements as Record<string, unknown>[];
    const official = statements.find((item) => item.status === 'VERIFIED_OFFICIAL_LABEL');
    expect(official).toBeDefined(); asRecord(official!.source).documentSha256 = '0'.repeat(64); await rehash(root);
    let result = await validatePackage(root); expect((result.ok ? [] : result.problems).some((problem) => problem.includes('official source identity'))).toBe(true);
    const root2 = asRecord(clone()); const human = (root2.statements as Record<string, unknown>[]).find((item) => item.status === 'HUMAN_REVIEWED');
    expect(human).toBeDefined(); const source = asRecord(human!.source); source.approvers = ['someone']; source.author = 'someone-else'; await rehash(root2);
    result = await validatePackage(root2);  // approval evidence is proven on the internal record; a worker package may not carry it
    const problems = result.ok ? [] : result.problems;
    expect(problems.some((problem) => problem.includes('approvers: not an allowed worker source field'))).toBe(true);
    expect(problems.some((problem) => problem.includes('approvers: prohibited key in a worker source'))).toBe(true);
  });

  it('RenderGuard fails closed if status, source, gate or Spanish hash is wrong', async () => {
    const valid = await validatePackage(clone());
    if (!valid.ok) throw new Error(valid.problems.join(';'));
    const guide = valid.package.statements.find((statement) => statement.status === 'VERIFIED_GUIDE_EXACT');
    expect(guide).toBeDefined();
    expect((await renderGuard(guide!, valid.package.capabilityGates.guideMatching)).es).not.toBeNull();
    expect((await renderGuard(guide!, { ...valid.package.capabilityGates.guideMatching, decision: 'INCOMPLETE' })).es).toBeNull();
    const changed = { ...guide!, es: `${guide!.es ?? ''} changed` };
    expect((await renderGuard(changed, valid.package.capabilityGates.guideMatching)).es).toBeNull();
  });

  it('keeps the canonical name of every non-eligible status and never shows its Spanish', async () => {
    const valid = await validatePackage(clone());
    if (!valid.ok) throw new Error(valid.problems.join(';'));
    const gate = valid.package.capabilityGates.guideMatching;
    const base = valid.package.statements.find((statement) => statement.status === 'UNAVAILABLE');
    expect(base).toBeDefined();
    const leak = await sha256Hex('SYNTHETIC LEAK');
    for (const status of ['PENDING_REVIEW', 'AMBIGUOUS', 'UNAVAILABLE', 'REJECTED', 'STALE_VERSION'] as const) {
      const rendered = await renderGuard({ ...base!, status, es: 'SYNTHETIC LEAK', esSha256: leak }, gate);
      expect(rendered).toMatchObject({ status, es: null, source: null, noTranslation: true });
    }
    const guide = valid.package.statements.find((statement) => statement.status === 'VERIFIED_GUIDE_EXACT');
    expect(guide).toBeDefined();
    // An eligible status that fails a guard is demoted, never shown as verified without its Spanish.
    expect(await renderGuard(guide!, { ...gate, decision: 'INCOMPLETE' })).toMatchObject({ status: 'UNAVAILABLE', es: null, source: null, noTranslation: true });
  });

  it('accepts English statement evidence and rejects full-page, Spanish, mis-bound or fallback evidence', async () => {
    const mutate = async (change: (evidence: Record<string, unknown>) => void): Promise<readonly string[]> => {
      const root = asRecord(clone());
      const statement = (root.statements as Record<string, unknown>[]).find((item) => isRecordValue(item.evidence) && item.evidence.bboxStatus === 'OK');
      expect(statement).toBeDefined();
      change(asRecord(statement!.evidence)); await rehash(root);
      const result = await validatePackage(root);
      return result.ok ? [] : result.problems;
    };
    expect(await mutate(() => undefined)).toEqual([]);
    expect(await mutate((ev) => { ev.bbox = [0, 0, 612, 792]; })).toEqual([expect.stringContaining('FULL_PAGE')]);
    expect(await mutate((ev) => { ev.bbox = [500, 80, 700, 92]; })).toEqual([expect.stringContaining('OUTSIDE_MEDIA_BOX')]);
    expect(await mutate((ev) => { ev.lang = 'es'; })).toEqual([expect.stringContaining('English source only')]);
    expect(await mutate((ev) => { ev.documentId = 'OTHER'; })).toEqual([expect.stringContaining("product's source documents")]);
    expect(await mutate((ev) => { ev.bboxStatus = 'UNAVAILABLE'; ev.reason = 'X'; })).toEqual([expect.stringContaining('no full-page substitute')]);
    expect(await mutate((ev) => { ev.cropPath = '../escape.png'; })).toEqual([expect.stringContaining('crop path/hash')]);
    expect(await mutate((ev) => { ev.cropPath = 'evidence/x/crops/es/L-p1-s1.png'; })).toEqual([expect.stringContaining('English source only')]);
  });

  it('rejects Spanish crops and bilingual full-page images in a worker package, and blocks opening a container with pending Spanish', async () => {
    const valid = await validatePackage(structuredClone(bilingualFixture));
    expect(valid.ok ? [] : valid.problems).toEqual([]);
    if (!valid.ok) return;
    expect(valid.package.statements.every((statement) => statement.evidence === undefined || statement.evidence.pageImagePath === null)).toBe(true);
    // N4: the offline document is the derived extract (own hash), which may be opened; the container itself may not.
    expect(valid.package.label.documentKind).toBe('DERIVED_PAGE_EXTRACT');
    expect(valid.package.label.documentSha256).not.toBe(valid.package.label.sha256);
    expect(workerMayOpenContainer(valid.package.label.documentSha256, valid.package.product.sourceDocuments)).toBe(true);
    expect(workerMayOpenContainer(valid.package.label.sha256, valid.package.product.sourceDocuments)).toBe(false);
    const main = await validatePackage(clone());
    expect(main.ok && workerMayOpenContainer(main.package.label.documentSha256, main.package.product.sourceDocuments)).toBe(true);
    // A bilingual page image added back, even with a valid path and hash, is rejected.
    const root = asRecord(structuredClone(bilingualFixture));
    const statement = (root.statements as Record<string, unknown>[]).find((item) => isRecordValue(item.evidence) && item.evidence.bboxStatus === 'OK')!;
    Object.assign(asRecord(statement.evidence), { pageImagePath: 'evidence/x/pages/page-01.png', pageImageSha256: 'c'.repeat(64) });
    await rehash(root);
    const result = await validatePackage(root);
    expect(result.ok ? [] : result.problems).toEqual([expect.stringContaining('bilingual/reviewer-only document must not reach workers')]);
  });

  it('rejects a package whose offline document is the container PDF holding a reviewer-only document (N4, same rule as Python)', async () => {
    const problemsOf = async (change: (root: Record<string, unknown>) => void): Promise<readonly string[]> => {
      const root = asRecord(structuredClone(bilingualFixture));
      change(root); await rehash(root);
      const result = await validatePackage(root);
      return result.ok ? [] : result.problems;
    };
    expect(await problemsOf(() => undefined)).toEqual([]);
    // The composite container offered as the offline document.
    expect(await problemsOf((root) => {
      const label = asRecord(root.label);
      for (const key of ['documentKind', 'documentParentSha256', 'documentPageRange', 'documentDisclosure']) delete label[key];
      label.documentSha256 = label.sha256;
    })).toEqual([expect.stringContaining('COMPOSITE_DOCUMENT')]);
    // A derived extract that reuses the container hash, lacks its disclosure, or names another parent.
    expect(await problemsOf((root) => { asRecord(root.label).documentSha256 = asRecord(root.label).sha256; }))
      .toEqual(expect.arrayContaining([expect.stringContaining('derived extract needs')]));
    expect(await problemsOf((root) => { delete asRecord(root.label).documentDisclosure; })).toEqual([expect.stringContaining('derived extract needs')]);
    expect(await problemsOf((root) => { asRecord(root.label).documentParentSha256 = 'd'.repeat(64); })).toEqual([expect.stringContaining('derived extract needs')]);
    // A source document with an unnamed `sha256` (ambiguous: container, original or extract) or without workerAccess.
    expect(await problemsOf((root) => {
      const doc = asRecord((asRecord(root.product).sourceDocuments as unknown[])[1]);
      doc.sha256 = doc.containerSha256; delete doc.containerSha256;
    })).toEqual(expect.arrayContaining(['product.sourceDocuments: invalid']));
    expect(await problemsOf((root) => { delete asRecord((asRecord(root.product).sourceDocuments as unknown[])[1]).workerAccess; }))
      .toEqual(expect.arrayContaining(['product.sourceDocuments: invalid']));
  });

  it('never throws on hostile top-level inputs', async () => {
    for (const value of [null, undefined, 4, 'x', [], {}, { schemaVersion: '1.0.0' }]) {
      const result = await validatePackage(value);
      expect(result.ok).toBe(false);
    }
  });
});
