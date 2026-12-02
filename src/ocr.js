// Camera / OCR boundary (SAFE-004). Recognition text can only produce SUGGESTIONS. It never selects a product, and a single exact
// suggestion still goes through the identity confirmation screen. No OCR engine is bundled in this build (ENGINE = null).
import { normalizeRegNo, search } from './catalog.js';

export const ENGINE = null;
const REGNO_IN_TEXT = /(?<![\d-])\d{1,6}\s*[-\u2010-\u2015\u2212]\s*\d{1,5}(?:\s*[-\u2010-\u2015\u2212]\s*\d{1,6})?(?![\d-])/g;

/** Candidate registration numbers found in free text (typed, pasted, or recognised). */
export function regNumbersIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(REGNO_IN_TEXT)) {
    const n = normalizeRegNo(m[0]);
    if (n.status === 'OK' && !out.includes(n.value)) out.push(n.value);
  }
  return out;
}

/**
 * Suggestions for a human to review. The result never contains a chosen product: `selected` is always null and
 * `needsConfirmation` is always true, by construction.
 */
export function suggestFromText(idx, text) {
  const seen = new Map();
  for (const n of regNumbersIn(text)) {
    for (const r of search(idx, n).results) if (!seen.has(r.product.productId)) seen.set(r.product.productId, { product: r.product, matchedOn: n, via: 'REGNO' });
  }
  return { suggestions: [...seen.values()], selected: null, needsConfirmation: true, engine: ENGINE };
}
