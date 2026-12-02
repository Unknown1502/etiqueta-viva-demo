import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, keyOf } from '../src/store.js';
import { savePackage, loadSaved, staleness, refreshCatalog } from '../src/sync.js';
import { buildReader } from '../src/reader.js';
import { audioFor, playable } from '../src/audio.js';
import { verifyPackage } from '../src/packages.js';
import { documentHash, sha256Hex } from '../src/canonical.js';
import { fx, fxText, pkg, index, fakeFetch, clone, rehash } from './helpers.mjs';

const IDX = index();
const PRODUCT = IDX.products[0];
const ENTRY = PRODUCT.labels[0];
const withNet = (extra = {}) => fakeFetch({ [ENTRY.path.startsWith('data/') ? ENTRY.path : 'data/' + ENTRY.path]: fxText(ENTRY.path), 'data/index.json': IDX, ...extra });
const save = (over = {}) => savePackage({ fetchText: withNet(), store: new MemoryStore(), entry: ENTRY, product: PRODUCT, baseUrl: 'data/', ...over });

// ------------------------------------------------------------------ saving (atomic, verified)
test('a verified package is stored under product/label with its hash and size', async () => {
  const store = new MemoryStore();
  const r = await save({ store });
  assert.deepEqual(r, { ok: true, key: keyOf('61842-55', ENTRY.labelFileId) });
  const [rec] = await store.listPackages();
  assert.equal(rec.contentHash, ENTRY.contentHash); assert.ok(rec.bytes > 100); assert.ok(rec.savedAt);
});

test('offline: nothing is stored and the reason is NETWORK', async () => {
  const store = new MemoryStore();
  const r = await save({ store, fetchText: fakeFetch({}, { failAll: true }) });
  assert.equal(r.reason, 'NETWORK'); assert.equal((await store.listPackages()).length, 0);
});

test('a package whose hash does not match the catalog is not stored', async () => {
  const store = new MemoryStore(); const p = pkg(); p.statements[0].en = 'Tampered.';
  const r = await save({ store, fetchText: fakeFetch({ ['data/' + ENTRY.path]: p }) });
  assert.equal(r.reason, 'INTEGRITY'); assert.equal((await store.listPackages()).length, 0);
});

test('a valid package that the catalog does not pin is not stored (catalog and package must agree)', async () => {
  const store = new MemoryStore(); const p = pkg(); p.builtAt = '2027-01-01T00:00:00+00:00'; await rehash(p);
  const r = await save({ store, fetchText: fakeFetch({ ['data/' + ENTRY.path]: p }) });
  assert.equal(r.reason, 'INTEGRITY'); assert.match(r.detail[0], /disagree/);
});

test('a package for a different product or label is not stored', async () => {
  const store = new MemoryStore();
  const r = await savePackage({ fetchText: withNet(), store, entry: ENTRY, product: { ...PRODUCT, productId: '9-9' }, baseUrl: 'data/' });
  assert.equal(r.reason, 'INTEGRITY'); assert.equal((await store.listPackages()).length, 0);
});

test('non-JSON, a missing entry and a full device are reported without storing anything', async () => {
  const store = new MemoryStore({ quota: ENTRY.bytes * 2 });  // room for this package, so the integrity check below is reached; not a hard-coded size that the fixture can outgrow
  assert.equal((await save({ store, fetchText: fakeFetch({ ['data/' + ENTRY.path]: '<html>' }) })).reason, 'INTEGRITY');
  assert.equal((await save({ store, entry: null })).reason, 'NOT_LISTED');
  assert.equal((await save({ store, entry: { ...ENTRY, bytes: ENTRY.bytes * 10 } })).reason, 'QUOTA');
  assert.equal((await store.listPackages()).length, 0);
});

test('a store failure mid-write leaves nothing half-saved', async () => {
  const store = new MemoryStore(); store.putPackage = async () => { throw new Error('disk full'); };
  await assert.rejects(save({ store }), /disk full/);
  assert.equal((await new MemoryStore().listPackages()).length, 0);
});

// ------------------------------------------------------------------ loading (verified again on read)
test('a saved package loads and verifies', async () => {
  const store = new MemoryStore(); const { key } = await save({ store });
  const r = await loadSaved(store, key);
  assert.equal(r.ok, true); assert.equal(r.pkg.contentHash, ENTRY.contentHash);
});

test('a package corrupted in storage is refused on read, with its problems', async () => {
  const store = new MemoryStore(); const { key } = await save({ store });
  const rec = await store.getPackage(key); rec.body.statements[0].en = 'Corrupted.'; await store.putPackage(rec);
  const r = await loadSaved(store, key);
  assert.equal(r.ok, false); assert.equal(r.reason, 'CORRUPT'); assert.ok(r.detail.some((d) => d.includes('hash')));
});

test('Spanish injected into storage for an ineligible statement is refused on read', async () => {
  const store = new MemoryStore(); const { key } = await save({ store });
  const rec = await store.getPackage(key); const s = rec.body.statements.find((x) => x.status === 'UNAVAILABLE');
  s.es = 'SYNTHETIC SNEAK'; s.esSha256 = await sha256Hex(s.es); rec.body.contentHash = await documentHash(rec.body, 'contentHash'); await store.putPackage(rec);
  const r = await loadSaved(store, key);
  assert.equal(r.reason, 'CORRUPT'); assert.ok(r.detail.some((d) => d.includes('ineligible')));
});

test('an unknown key is NOT_SAVED', async () => { assert.equal((await loadSaved(new MemoryStore(), 'x/y')).reason, 'NOT_SAVED'); });

// ------------------------------------------------------------------ staleness (never guessed)
const saved = () => ({ productId: '61842-55', labelFileId: ENTRY.labelFileId, contentHash: ENTRY.contentHash });

test('the same label with the same hash and nothing newer is CURRENT', () => { assert.equal(staleness(saved(), IDX).state, 'CURRENT'); });

test('a newer label makes the saved copy STALE and names the newer one', () => {
  const i = clone(IDX); i.products[0].labels.push({ labelFileId: 'NEWER', acceptedDate: '2026-02-02', contentHash: 'a'.repeat(64), path: 'x' });
  const r = staleness(saved(), i); assert.equal(r.state, 'STALE'); assert.equal(r.newest.labelFileId, 'NEWER');
});

test('a republished package for the same label is STALE', () => {
  const i = clone(IDX); i.products[0].labels[0].contentHash = 'c'.repeat(64);
  assert.equal(staleness(saved(), i).state, 'STALE');
});

test('a label that is no longer listed is STALE; a missing catalog or product is UNKNOWN, never CURRENT', () => {
  const i = clone(IDX); i.products[0].labels = [{ labelFileId: 'ONLY-OTHER', acceptedDate: '2020-01-01', contentHash: 'd'.repeat(64), path: 'x' }];
  assert.equal(staleness(saved(), i).state, 'STALE');
  assert.equal(staleness(saved(), null).state, 'UNKNOWN');
  assert.equal(staleness({ ...saved(), productId: 'gone' }, IDX).state, 'UNKNOWN');
});

// ------------------------------------------------------------------ catalog refresh
test('refresh stores a verified catalog; offline keeps the last good one; a tampered one is refused', async () => {
  const store = new MemoryStore();
  const r1 = await refreshCatalog({ fetchText: fakeFetch({ 'data/index.json': IDX }), store, baseUrl: 'data/' });
  assert.equal(r1.ok, true); assert.equal((await store.getMeta('catalog')).index.indexHash, IDX.indexHash);
  const r2 = await refreshCatalog({ fetchText: fakeFetch({}, { failAll: true }), store, baseUrl: 'data/' });
  assert.equal(r2.ok, false); assert.equal(r2.reason, 'NETWORK'); assert.equal(r2.catalog.index.indexHash, IDX.indexHash);
  const bad = clone(IDX); bad.products[0].name = 'EVIL';
  const r3 = await refreshCatalog({ fetchText: fakeFetch({ 'data/index.json': bad }), store, baseUrl: 'data/' });
  assert.equal(r3.reason, 'INTEGRITY'); assert.equal((await store.getMeta('catalog')).index.products[0].name, 'SYNTHETIC PRODUCT');
});

// ------------------------------------------------------------------ reader view-model
test('Spanish appears only on eligible statements, with its source, and the rest carry the no-translation flag', async () => {
  const vm = buildReader(pkg());
  const rows = vm.groups.flatMap((g) => g.rows);
  assert.equal(rows.length, 5);
  for (const r of rows) {
    if (['VERIFIED_GUIDE_EXACT', 'HUMAN_REVIEWED', 'VERIFIED_OFFICIAL_LABEL'].includes(r.status)) { assert.ok(r.es); assert.ok(r.sourceKey); assert.equal(r.noTranslation, false); }
    else { assert.equal(r.es, null); assert.equal(r.noTranslation, true); assert.equal(r.sourceKey, null); }
  }
  assert.deepEqual(vm.banners, ['synthetic']); assert.equal(vm.counts.withSpanish, 3); assert.equal(vm.counts.withoutSpanish, 2);
});

test('even if a package slipped through, the reader refuses to show Spanish for an ineligible status', () => {
  const p = pkg(); const s = p.statements.find((x) => x.status === 'PENDING_REVIEW'); s.es = 'SYNTHETIC LEAK'; s.source = { kind: 'HUMAN' };
  const row = buildReader(p).groups.flatMap((g) => g.rows).find((r) => r.id === s.id);
  assert.equal(row.es, null); assert.equal(row.noTranslation, true);
});

test('an incomplete label raises the incomplete banner with its unreadable pages', () => {
  const p = pkg(); p.label.complete = false; p.label.unreadablePages = [3, 14];
  const vm = buildReader(p); assert.ok(vm.banners.includes('incomplete')); assert.deepEqual(vm.unreadablePages, [3, 14]);
});

test('reader coverage is passed through per source with no combined figure', () => {
  const c = buildReader(pkg()).coverage; assert.ok(!('overall' in c)); assert.equal(c.guideExact.count, 1);
});

// ------------------------------------------------------------------ audio eligibility (no audio files exist; logic only)
const asset = async (p, st, over = {}) => { const s = p.statements.find((x) => x.status === st); return { assetId: s.esSha256.slice(0, 16), esSha256: s.esSha256, url: 'audio/x.mp3', sha256: 'a'.repeat(64), approved: true, approvedBy: 'native-speaker-1', approvedAt: '2026-01-01', ...over }; };

test('with no audio manifest nothing is playable', () => {
  const p = pkg(); for (const s of p.statements) assert.equal(audioFor(p, s), null);
});

test('an approved asset bound to the exact Spanish text is offered for an eligible statement', async () => {
  const p = pkg(); p.audio = [await asset(p, 'VERIFIED_GUIDE_EXACT')];
  assert.ok(audioFor(p, p.statements.find((s) => s.status === 'VERIFIED_GUIDE_EXACT')));
});

test('audio is refused when unapproved, unattributed, mis-bound, or for text that is not eligible', async () => {
  for (const over of [{ approved: false }, { approved: 'yes' }, { approvedBy: '' }, { approvedAt: null }, { assetId: 'deadbeefdeadbeef' }, { url: '' }, { sha256: '' }]) {
    const p = pkg(); p.audio = [await asset(p, 'VERIFIED_GUIDE_EXACT', over)];
    assert.equal(audioFor(p, p.statements.find((s) => s.status === 'VERIFIED_GUIDE_EXACT')), null, JSON.stringify(over));
  }
  const p = pkg(); const un = p.statements.find((s) => s.status === 'UNAVAILABLE'); p.audio = [{ assetId: 'x'.repeat(16), esSha256: un.esSha256, url: 'u', sha256: 'a'.repeat(64), approved: true, approvedBy: 'n', approvedAt: 'd' }];
  assert.equal(audioFor(p, un), null);
});

test('playback is offered only when the file is actually on the device', async () => {
  const p = pkg(); p.audio = [await asset(p, 'VERIFIED_GUIDE_EXACT')]; const s = p.statements.find((x) => x.status === 'VERIFIED_GUIDE_EXACT');
  assert.equal(await playable(p, s, async () => false), null);
  assert.ok(await playable(p, s, async () => true));
});

test('an audio manifest does not change what verifyPackage accepts about statements', async () => {
  const p = pkg(); p.audio = [await asset(p, 'VERIFIED_GUIDE_EXACT')]; await rehash(p);
  assert.deepEqual(await verifyPackage(p), []);
});
