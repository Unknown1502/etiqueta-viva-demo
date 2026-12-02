import test from 'node:test';
import assert from 'node:assert/strict';
import { portableCanonical, sha256Hex } from '../src/canonical.js';
import { verifyPackage, verifyIndex, spanishAllowed, STATUSES, ELIGIBLE } from '../src/packages.js';
import { fx, pkg, index, rehash, setEs, clone } from './helpers.mjs';

// ------------------------------------------------------------------ cross-language hashing (vectors produced by Python)
test('JavaScript canonical JSON and SHA-256 equal the Python values for every shared vector', async () => {
  for (const v of fx('canonical-vectors.json')) {
    assert.equal(portableCanonical(v.doc), v.canonical);
    assert.equal(await sha256Hex(v.canonical), v.sha256);
  }
});

test('non-finite and out-of-range numbers are refused, negative zero is normalised', () => {
  for (const bad of [NaN, Infinity, -Infinity, 1e15, 1e-5, Number.MAX_SAFE_INTEGER + 2]) assert.throws(() => portableCanonical({ x: bad }), Error, String(bad));
  assert.equal(portableCanonical({ x: -0 }), '{"x":0}');
  assert.throws(() => portableCanonical({ x: undefined }));
  assert.throws(() => portableCanonical({ x: () => 1 }));
});

test('key order never changes the canonical form', () => {
  assert.equal(portableCanonical({ b: 1, a: { d: 1, c: 2 } }), portableCanonical({ a: { c: 2, d: 1 }, b: 1 }));
});

// ------------------------------------------------------------------ the package Python built verifies in the browser
test('a package built and hashed by the Python pipeline verifies, including its hash', async () => {
  assert.deepEqual(await verifyPackage(pkg()), []);
});

test('the index built by Python verifies and a tampered index does not', async () => {
  assert.deepEqual(await verifyIndex(index()), []);
  const bad = index(); bad.products[0].labels[0].contentHash = 'f'.repeat(64);
  assert.deepEqual(await verifyIndex(bad), ['index hash mismatch']);
  assert.deepEqual(await verifyIndex({}), ['malformed index']);
});

// ------------------------------------------------------------------ the gate, enforced again on the device
test('only the four governed statuses allow Spanish', () => {
  assert.deepEqual([...ELIGIBLE].sort(), ['HUMAN_REVIEWED', 'VERIFIED_OFFICIAL_LABEL', 'VERIFIED_GUIDE_EXACT', 'VERIFIED_GUIDE_TEMPLATE'].sort());  // the same four statuses, compared sorted on both sides
  for (const s of STATUSES) assert.equal(spanishAllowed(s), ELIGIBLE.has(s));
  for (const s of ['', 'APPROVED', 'verified_exact', null, undefined]) assert.equal(spanishAllowed(s), false);
});

async function problems(mut) { const p = pkg(); await mut(p); await rehash(p); return verifyPackage(p); }
const has = (list, text) => list.some((x) => x.includes(text));
const byStatus = (p, st) => p.statements.find((s) => s.status === st);

test('Guide-derived Spanish is blocked unless the package carries a PASS gate; independent sources remain valid', async () => {
  const p = pkg(); p.capabilityGates.guideMatching.decision = 'INCOMPLETE'; await rehash(p);
  assert.ok(has(await verifyPackage(p), 'Guide Spanish blocked'));
  p.statements = p.statements.filter((s) => !['VERIFIED_GUIDE_EXACT', 'VERIFIED_GUIDE_TEMPLATE'].includes(s.status)); await rehash(p);
  assert.ok(!has(await verifyPackage(p), 'Guide Spanish blocked'));
});

test('missing or invented capability gate values are refused', async () => {
  assert.ok(has(await problems(async (p) => { delete p.capabilityGates; }), 'missing capabilityGates'));
  assert.ok(has(await problems(async (p) => { p.capabilityGates.guideMatching.decision = 'APP_TESTS_PASS'; }), 'invalid Guide capability gate'));
});

test('tampering without re-hashing is caught by the content hash', async () => {
  const p = pkg(); p.statements[0].en = 'Changed.';
  assert.ok(has(await verifyPackage(p), 'content hash mismatch'));
});

test('Spanish text on a statement that is not eligible is rejected', async () => {
  for (const st of ['UNAVAILABLE', 'PENDING_REVIEW']) {
    const out = await problems(async (p) => { await setEs(byStatus(p, st), 'SYNTHETIC SNEAK'); });
    assert.ok(has(out, 'Spanish present on ineligible status'), st);
  }
});

test('a status flipped to an eligible one without a matching source is rejected', async () => {
  const out = await problems(async (p) => { const s = byStatus(p, 'UNAVAILABLE'); s.status = 'HUMAN_REVIEWED'; await setEs(s, 'SYNTHETIC X'); });
  assert.ok(has(out, 'source does not match') || has(out, 'missing provenance'));
});

test('altered Spanish text with a stale hash is rejected', async () => {
  const out = await problems(async (p) => { byStatus(p, 'VERIFIED_GUIDE_EXACT').es = 'ALTERED'; });
  assert.ok(has(out, 'Spanish hash mismatch'));
});

test('altered English text with a stale hash is rejected', async () => {
  const out = await problems(async (p) => { byStatus(p, 'UNAVAILABLE').en = 'ALTERED'; });
  assert.ok(has(out, 'English hash mismatch'));
});

test('forbidden reviewer-only keys anywhere in the package are rejected', async () => {
  for (const key of ['candidate', 'internalNotes', 'problems', 'reviewerNotes', 'es_text', 'en_text']) {
    const out = await problems(async (p) => { p.statements[0][key] = 'leak'; });
    assert.ok(has(out, 'forbidden key'), key);
  }
  const nested = await problems(async (p) => { p.label.deep = { arr: [{ candidate: 1 }] }; });
  assert.ok(has(nested, 'forbidden key'));
});

test('a human-reviewed statement must show a different approver than the author', async () => {
  const same = await problems(async (p) => { const s = byStatus(p, 'HUMAN_REVIEWED'); s.source.approvers = [s.source.author]; });
  assert.ok(has(same, 'separation of duties'));
  const none = await problems(async (p) => { byStatus(p, 'HUMAN_REVIEWED').source.approvers = []; });
  assert.ok(has(none, 'separation of duties'));
});

test('an official translation must be confirmed and bound to this label file', async () => {
  const unconfirmed = await problems(async (p) => { delete byStatus(p, 'VERIFIED_OFFICIAL_LABEL').source.confirmedBy; });
  assert.ok(has(unconfirmed, 'official pairing not confirmed'));
  const other = await problems(async (p) => { byStatus(p, 'VERIFIED_OFFICIAL_LABEL').source.labelSha256 = 'b'.repeat(64); });
  assert.ok(has(other, 'official pairing not confirmed'));
});

test('template output is refused while no template is verified', async () => {
  const out = await problems(async (p) => { const s = byStatus(p, 'VERIFIED_GUIDE_EXACT'); s.status = 'VERIFIED_GUIDE_TEMPLATE'; s.source.kind = 'GUIDE_TEMPLATE'; });
  assert.ok(has(out, 'template output is disabled'));
});

test('eligible content without page and bbox is rejected', async () => {
  const out = await problems(async (p) => { byStatus(p, 'VERIFIED_GUIDE_EXACT').bbox = null; });
  assert.ok(has(out, 'missing provenance'));
});

test('unknown status, duplicate ids, wrong schema and missing identity are rejected', async () => {
  assert.ok(has(await problems(async (p) => { p.statements[0].status = 'APPROVED'; }), 'unknown status'));
  assert.ok(has(await problems(async (p) => { p.statements[1].id = p.statements[0].id; }), 'duplicate id'));
  assert.ok(has(await problems(async (p) => { p.schemaVersion = '2.0.0'; }), 'unsupported schema'));
  assert.ok(has(await problems(async (p) => { p.product.productId = ''; }), 'product identity'));
  assert.ok(has(await problems(async (p) => { p.label.sha256 = ''; }), 'label.sha256'));
});

test('synthetic statements in a package not flagged synthetic are rejected', async () => {
  assert.ok(has(await problems(async (p) => { p.synthetic = false; }), 'unflagged'));
});

test('missing top-level fields and non-objects never throw', async () => {
  for (const bad of [null, undefined, 5, 'x', [], {}, { schemaVersion: '1.0.0' }]) assert.ok((await verifyPackage(bad)).length > 0);
});

test('malformed statements report problems and never throw', async () => {
  for (const weird of [null, 5, 'x', [], {}, { status: 'HUMAN_REVIEWED' }, { status: 'VERIFIED_OFFICIAL_LABEL', es: 'x', source: 'str' }, { status: 'VERIFIED_GUIDE_EXACT', es: 'x', source: null }]) {
    const p = pkg(); p.statements[0] = weird;
    try { assert.ok((await verifyPackage(p)).length > 0); } catch (e) { assert.fail('threw on ' + JSON.stringify(weird) + ': ' + e.message); }
  }
});

test('verification does not mutate its input', async () => {
  const p = pkg(); const before = JSON.stringify(p); await verifyPackage(p); assert.equal(JSON.stringify(p), before);
  assert.notEqual(clone(p), p);
});
