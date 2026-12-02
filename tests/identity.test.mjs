import test from 'node:test';
import assert from 'node:assert/strict';
import { createSession, propose, confirm, isConfirmedFor, defaultVersion, reset, SOURCES } from '../src/identity.js';
import { buildIndex, search, normalizeRegNo, fold } from '../src/catalog.js';
import { regNumbersIn, suggestFromText, ENGINE } from '../src/ocr.js';
import { parseHash } from '../src/route.js';
import { fx, index, clone } from './helpers.mjs';

const prod = (id = '61842-55') => ({ productId: id, name: 'SYNTHETIC PRODUCT', labels: [{ labelFileId: 'L1', acceptedDate: '2024-01-01' }, { labelFileId: 'L2', acceptedDate: '2025-07-29' }] });
const ok = { userConfirmed: true, labelFileId: 'L2', checks: { sameName: true, sameRegNo: true } };

// ------------------------------------------------------------------ identity state machine (SAFE-004)
test('every source can only PROPOSE a product', () => {
  for (const src of SOURCES) { const s = createSession(); propose(s, prod(), src); assert.equal(s.state, 'PROPOSED'); assert.equal(s.confirmation, null); }
});

test('an unknown source is refused', () => { assert.throws(() => propose(createSession(), prod(), 'MAGIC')); });

test('confirming needs an explicit user action, strictly boolean true', () => {
  for (const userConfirmed of [false, undefined, null, 'true', 1, 'yes', {}]) {
    const s = createSession(); propose(s, prod(), 'QR');
    assert.deepEqual(confirm(s, { ...ok, userConfirmed }), { ok: false, reason: 'NOT_CONFIRMED_BY_USER' });
    assert.equal(s.state, 'PROPOSED');
  }
});

test('both identity checks must be ticked', () => {
  for (const checks of [{}, { sameName: true }, { sameRegNo: true }, { sameName: true, sameRegNo: 'true' }, undefined]) {
    const s = createSession(); propose(s, prod(), 'SEARCH');
    assert.equal(confirm(s, { ...ok, checks }).reason, 'CHECKS_INCOMPLETE');
  }
});

test('a label version that the product does not list cannot be confirmed', () => {
  const s = createSession(); propose(s, prod(), 'SEARCH');
  assert.equal(confirm(s, { ...ok, labelFileId: 'OTHER' }).reason, 'LABEL_NOT_LISTED');
});

test('nothing proposed means nothing to confirm', () => { assert.equal(confirm(createSession(), ok).reason, 'NOTHING_PROPOSED'); });

test('a person confirming records how the product was found and which version', () => {
  const s = createSession(); propose(s, prod(), 'OCR');
  const r = confirm(s, ok, '2026-01-01T00:00:00Z');
  assert.equal(r.ok, true);
  assert.deepEqual(s.confirmation, { productId: '61842-55', labelFileId: 'L2', via: 'OCR', confirmedAt: '2026-01-01T00:00:00Z' });
  assert.ok(isConfirmedFor(s, 'L2')); assert.ok(!isConfirmedFor(s, 'L1'));
});

test('proposing a different product clears the earlier confirmation', () => {
  const s = createSession(); propose(s, prod('1-1'), 'SEARCH'); confirm(s, ok);
  propose(s, prod('2-2'), 'SEARCH');
  assert.equal(s.state, 'PROPOSED'); assert.ok(!isConfirmedFor(s, 'L2'));
  reset(s); assert.equal(s.state, 'IDLE');
});

test('property: no sequence of proposals and unconfirmed attempts ever reaches CONFIRMED', () => {
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let run = 0; run < 300; run++) {
    const s = createSession();
    for (let i = 0; i < 12; i++) {
      if (rnd() < 0.5) propose(s, prod(rnd() < 0.5 ? '1-1' : '2-2'), SOURCES[Math.floor(rnd() * SOURCES.length)]);
      else confirm(s, { userConfirmed: [false, undefined, 'true', 1][Math.floor(rnd() * 4)], labelFileId: 'L2', checks: { sameName: rnd() < 0.5, sameRegNo: rnd() < 0.5 } });
      assert.notEqual(s.state, 'CONFIRMED');
    }
  }
});

test('the newest version is offered by default but nothing is pre-confirmed', () => {
  assert.equal(defaultVersion(prod().labels).labelFileId, 'L2');
  assert.equal(defaultVersion([]), null);
  const s = createSession(); propose(s, prod(), 'SEARCH'); assert.equal(s.state, 'PROPOSED');
});

// ------------------------------------------------------------------ catalog search
const idx = () => buildIndex(index());

test('registration numbers normalise exactly as the Python pipeline does (shared vectors)', () => {
  for (const v of fx('identity-vectors.json')) {
    const n = normalizeRegNo(v.input);
    assert.equal(n.status, v.status, JSON.stringify(v.input));
    assert.equal(n.value, v.value, JSON.stringify(v.input));
  }
});

test('an old registration number finds the current product as an alias and is never silently preferred', () => {
  const r = search(idx(), '352-384');
  assert.equal(r.kind, 'REGNO'); assert.equal(r.results.length, 1);
  assert.equal(r.results[0].product.productId, '61842-55'); assert.equal(r.results[0].match, 'ALIAS');
});

test('padded and spaced forms find the same product; a near miss finds nothing', () => {
  for (const q of ['000352-00384', ' 352 – 384 ', '061842-00055']) assert.equal(search(idx(), q).results[0].product.productId, '61842-55', q);
  assert.equal(search(idx(), '61842-56').kind, 'NOT_FOUND');
  assert.equal(search(idx(), '352384').kind, 'NOT_FOUND'); // a missing separator is never guessed: it is treated as a name and finds nothing
});

test('two products sharing an alias are reported as ambiguous with both listed', () => {
  const i = index(); const second = clone(i.products[0]); second.productId = '9-9'; second.name = 'OTHER'; i.products.push(second);
  const r = search(buildIndex(i), '352-384');
  assert.equal(r.kind, 'AMBIGUOUS'); assert.deepEqual(r.results.map((x) => x.product.productId).sort(), ['61842-55', '9-9']);
});

test('name search is accent- and case-insensitive prefix matching and ranks exact names first', () => {
  const i = index(); i.products.push({ ...clone(i.products[0]), productId: '7-7', name: 'Synthetic Product Plus', aliases: ['7-7'] });
  const r = search(buildIndex(i), 'synthétic prod');
  assert.deepEqual(r.results.map((x) => x.product.productId), ['61842-55', '7-7']);
  assert.equal(search(buildIndex(i), 'synthetic product').results[0].product.productId, '61842-55');
  assert.equal(fold('Café-Ñandú'), 'cafe nandu');
});

test('state SLN numbers and empty input are reported, not guessed', () => {
  assert.equal(search(idx(), 'CA-190001').kind, 'SLN_UNSUPPORTED');
  assert.equal(search(idx(), '   ').kind, 'EMPTY');
});

// ------------------------------------------------------------------ OCR / camera boundary
test('recognised text yields suggestions only: nothing is ever selected', () => {
  const r = suggestFromText(idx(), 'EPA Reg. No. 352-384  Lot 77');
  assert.equal(r.selected, null); assert.equal(r.needsConfirmation, true); assert.equal(ENGINE, null);
  assert.equal(r.suggestions.length, 1); assert.equal(r.suggestions[0].product.productId, '61842-55');
});

test('a single exact suggestion still has no selection and the same text twice gives one suggestion', () => {
  const r = suggestFromText(idx(), '61842-55 and again 061842-00055');
  assert.equal(r.suggestions.length, 1); assert.equal(r.selected, null);
});

test('text with no usable number gives no suggestion; invalid forms are ignored', () => {
  for (const t of ['', 'no numbers here', '352384', '12-', 'CA-190001', '1234567-1']) assert.deepEqual(suggestFromText(idx(), t).suggestions, [], t);
  assert.deepEqual(regNumbersIn('Reg 352-384 / 100-1295-AA / 352 – 384'), ['352-384']);
});

test('an OCR suggestion cannot confirm a product', () => {
  const s = createSession(); const sug = suggestFromText(idx(), '352-384').suggestions[0];
  propose(s, sug.product, 'OCR');
  assert.equal(s.state, 'PROPOSED'); assert.equal(confirm(s, { ...ok, userConfirmed: undefined }).ok, false);
});

// ------------------------------------------------------------------ router
test('a QR deep link keeps its query out of the product id', () => {
  const r = parseHash('#/p/61842-55?qr=1');
  assert.deepEqual([r.route, r.a, r.b, r.query.get('qr')], ['p', '61842-55', undefined, '1']);
  const rd = parseHash('#/r/61842-55/061842-00055-20250729');
  assert.deepEqual([rd.route, rd.a, rd.b], ['r', '61842-55', '061842-00055-20250729']);
  assert.equal(parseHash('').route, ''); assert.equal(parseHash('#/p/%E0%A4%A').a, '%E0%A4%A');
});
