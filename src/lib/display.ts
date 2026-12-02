/**
 * Display-only glyph mapping (D-01, owner-approved, deliberately narrow).
 *
 * A PDF text layer sometimes gives a symbol as a raw glyph id, `(cid:N)`. Exactly ONE id is mapped here, and only for the reading view:
 * `(cid:120)` is the bullet glyph of the embedded SymbolMT subset in the Paraquat label (glyph 120 is a single closed circular contour
 * and the only glyph the document uses from that font; see docs/20 DEC-028). There is no general `(cid:N)` rule and none may be added
 * here: an id nobody has verified against the PDF stays as extracted and is flagged.
 *
 * Nothing stored is changed. The package keeps the raw text, `enSha256` is the hash of that raw text, and the source panel shows it
 * unmodified. This module never produces Spanish.
 */

/** The one verified token. */
export const VERIFIED_BULLET_GLYPH = '(cid:120)';
const BULLET = '•';
const ANY_GLYPH_ID = /\(cid:\d+\)/g;

/** The English text as the reader sees it: the verified bullet token becomes "•"; every other character is untouched. */
export function displayText(raw: string): string {
  return raw.split(VERIFIED_BULLET_GLYPH).join(BULLET);
}

/** Glyph ids in the raw text that have NOT been verified (every `(cid:N)` except the one above), in order of first appearance. */
export function unverifiedGlyphs(raw: string): readonly string[] {
  return [...new Set((raw.match(ANY_GLYPH_ID) ?? []).filter((token) => token !== VERIFIED_BULLET_GLYPH))];
}
