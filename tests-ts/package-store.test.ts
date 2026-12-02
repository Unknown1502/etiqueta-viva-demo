import { afterEach, describe, expect, it } from 'vitest';
import packageFixture from '../tests/fixtures/package.synthetic.json';
import documentText from '../tests/fixtures/labels/061842-00055-20250729.pdf?raw';
import { PackageStore, packageKey } from '../src/lib/package-store';
import { validatePackage } from '../src/lib/package';
import type { SavedDocument, SavedEvidenceAsset, SavedPackage } from '../src/types';
import { evidenceAssets } from './evidence-fixtures';

const opened: PackageStore[] = [];
afterEach(async () => { await Promise.all(opened.map((store) => store.close())); opened.length = 0; });

async function records(name: string): Promise<{ store: PackageStore; saved: SavedPackage; document: SavedDocument; evidence: SavedEvidenceAsset[] }> {
  const parsed = await validatePackage(packageFixture);
  if (!parsed.ok) throw new Error(parsed.problems.join('; '));
  const store = await PackageStore.open(name); opened.push(store);
  const blob = new Blob([documentText], { type: 'application/pdf' });
  const key = packageKey(parsed.package.product.productId, parsed.package.label.labelFileId);
  return {
    store,
    saved: { key, productId: parsed.package.product.productId, labelFileId: parsed.package.label.labelFileId, productName: parsed.package.product.name,
      contentHash: parsed.package.contentHash, savedAt: '2026-01-01', packageBytes: JSON.stringify(packageFixture).length, documentBytes: blob.size, body: parsed.package },
    document: { key, labelFileId: parsed.package.label.labelFileId, sha256: parsed.package.label.documentSha256!, bytes: blob.size, blob },
    evidence: evidenceAssets(key),
  };
}

describe('PackageStore', () => {
  it('atomically saves and verifies the package, original source document and evidence images', async () => {
    const { store, saved, document, evidence } = await records(`ev-test-${crypto.randomUUID()}`);
    await store.saveVerified(saved, document, evidence);
    const read = await store.readVerified(saved.key);
    expect(read.ok).toBe(true);
    expect((await store.list()).map((item) => item.key)).toEqual([saved.key]);
    for (const asset of evidence) expect(await store.readEvidence(saved.key, asset.path, asset.sha256)).not.toBeNull();
    expect(await store.readEvidence(saved.key, evidence[0]!.path, '0'.repeat(64))).toBeNull();
  });

  it('refuses a document whose bytes do not match its source hash', async () => {
    const { store, saved, document, evidence } = await records(`ev-test-${crypto.randomUUID()}`);
    const changed = { ...document, blob: new Blob(['not the preserved document'], { type: 'application/pdf' }), bytes: 26 };
    await expect(store.saveVerified({ ...saved, documentBytes: 26 }, changed, evidence)).rejects.toThrow('document integrity');
    expect(await store.list()).toEqual([]);
  });

  it('refuses missing or altered evidence images', async () => {
    const { store, saved, document, evidence } = await records(`ev-test-${crypto.randomUUID()}`);
    await expect(store.saveVerified(saved, document, evidence.slice(1))).rejects.toThrow('evidence asset set');
    const altered = evidence.map((asset, index) => (index === 0 ? { ...asset, blob: new Blob(['altered'], { type: 'image/png' }) } : asset));
    await expect(store.saveVerified(saved, document, altered)).rejects.toThrow('evidence integrity');
    expect(await store.list()).toEqual([]);
  });

  it('remove deletes package, document and evidence together', async () => {
    const { store, saved, document, evidence } = await records(`ev-test-${crypto.randomUUID()}`);
    await store.saveVerified(saved, document, evidence); await store.remove(saved.key);
    expect((await store.readVerified(saved.key)).ok).toBe(false);
    expect(await store.readEvidence(saved.key, evidence[0]!.path, evidence[0]!.sha256)).toBeNull();
  });

  it('stores catalog and retry queue independently from package data', async () => {
    const { store, saved } = await records(`ev-test-${crypto.randomUUID()}`);
    await store.enqueue({ key: saved.key, productId: saved.productId, labelFileId: saved.labelFileId, packageUrl: 'p', documentUrl: 'd', attempts: 0, queuedAt: 't', lastError: 'offline' });
    expect(await store.queued()).toHaveLength(1);
  });
});
