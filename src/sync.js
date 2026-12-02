// Saving, loading and staleness. The device never contacts EPA: it reads only files published by the project.
import { keyOf } from './store.js';
import { verifyIndex, verifyPackage } from './packages.js';

export const REASONS = ['OK', 'NETWORK', 'QUOTA', 'INTEGRITY', 'NOT_LISTED', 'CORRUPT', 'NOT_SAVED'];

/** Fetch, verify and atomically store one package. Nothing is stored unless every check passes. */
export async function savePackage({ fetchText, store, entry, product, baseUrl = '', now = () => new Date().toISOString() }) {
  if (!entry || !entry.path || !entry.contentHash) return { ok: false, reason: 'NOT_LISTED' };
  const { quota, usage } = await store.estimate();
  const need = entry.bytes || 0;
  if (quota && need && usage + need > quota) return { ok: false, reason: 'QUOTA' };
  let text;
  try { text = await fetchText(baseUrl + entry.path); } catch { return { ok: false, reason: 'NETWORK' }; }
  let pkg;
  try { pkg = JSON.parse(text); } catch { return { ok: false, reason: 'INTEGRITY', detail: 'not JSON' }; }
  const problems = await verifyPackage(pkg);
  if (problems.length) return { ok: false, reason: 'INTEGRITY', detail: problems.slice(0, 5) };
  if (pkg.contentHash !== entry.contentHash) return { ok: false, reason: 'INTEGRITY', detail: ['the catalog and the package disagree about which version this is'] };
  if (pkg.label.labelFileId !== entry.labelFileId || pkg.product.productId !== product.productId) return { ok: false, reason: 'INTEGRITY', detail: ['package is for a different product or label'] };
  await store.putPackage({ key: keyOf(product.productId, entry.labelFileId), productId: product.productId, labelFileId: entry.labelFileId, name: product.name,
    contentHash: pkg.contentHash, savedAt: now(), bytes: text.length, body: pkg });
  return { ok: true, key: keyOf(product.productId, entry.labelFileId) };
}

/** Load a saved package and verify it again: storage can be corrupted after it was saved. */
export async function loadSaved(store, key) {
  const rec = await store.getPackage(key);
  if (!rec) return { ok: false, reason: 'NOT_SAVED' };
  const problems = await verifyPackage(rec.body);
  if (problems.length) return { ok: false, reason: 'CORRUPT', detail: problems.slice(0, 5), record: rec };
  return { ok: true, record: rec, pkg: rec.body };
}

/**
 * Compare a saved label with the catalog. CURRENT only when the catalog still lists this exact label file with the same hash and no
 * newer label exists. Anything else is stated, never guessed: STALE (newer label or changed package), UNKNOWN (catalog unavailable).
 */
export function staleness(saved, catalog) {
  if (!catalog) return { state: 'UNKNOWN', why: 'catalog not available' };
  const p = catalog.products.find((x) => x.productId === saved.productId);
  if (!p) return { state: 'UNKNOWN', why: 'product is not in the current catalog' };
  const newest = [...p.labels].sort((a, b) => String(b.acceptedDate || '').localeCompare(String(a.acceptedDate || '')) || b.labelFileId.localeCompare(a.labelFileId))[0];
  const same = p.labels.find((l) => l.labelFileId === saved.labelFileId);
  if (!same) return { state: 'STALE', why: 'this label file is no longer listed', newest };
  if (same.contentHash !== saved.contentHash) return { state: 'STALE', why: 'the published package for this label changed', newest };
  if (newest && newest.labelFileId !== saved.labelFileId && String(newest.acceptedDate || '') > String(same.acceptedDate || '')) return { state: 'STALE', why: 'a newer label exists', newest };
  return { state: 'CURRENT', why: '' };
}

/** Refresh the catalog when online. Offline or invalid: keep the last good copy and say so. */
export async function refreshCatalog({ fetchText, store, baseUrl = '', now = () => new Date().toISOString() }) {
  let idx;
  try { idx = JSON.parse(await fetchText(baseUrl + 'index.json')); } catch { return { ok: false, reason: 'NETWORK', catalog: await store.getMeta('catalog') }; }
  const problems = await verifyIndex(idx);
  if (problems.length) return { ok: false, reason: 'INTEGRITY', detail: problems, catalog: await store.getMeta('catalog') };
  await store.putMeta('catalog', { index: idx, fetchedAt: now() });
  return { ok: true, catalog: { index: idx, fetchedAt: now() } };
}
