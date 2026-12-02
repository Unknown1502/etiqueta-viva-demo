// Offline catalog search. Matching is deliberately conservative: a registration number must match an alias EXACTLY after
// normalization; name search returns a ranked list and never a single "best" product. Nothing here selects a product.

export const fold = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const SEP = /[\s\u2010-\u2015\u2212._/-]+/;

/** Same rules as ev_pipeline.ppls.identity.normalize_regno: never guesses a missing separator. */
export function normalizeRegNo(raw) {
  const s = String(raw || '').trim().replace(/\u00a0/g, ' ');
  if (/^[A-Za-z]{2}[-\s]?\d{4,}$/.test(s)) return { status: 'SLN_UNSUPPORTED', value: null };
  const parts = s.split(SEP).filter(Boolean);
  if (![2, 3].includes(parts.length) || !parts.every((p) => /^[0-9]+$/.test(p))) return { status: 'INVALID', value: null };
  const norm = parts.map((p) => String(parseInt(p, 10))).join('-');
  return /^\d{1,6}-\d{1,5}(-\d{1,6})?$/.test(norm) ? { status: 'OK', value: norm } : { status: 'INVALID', value: null };
}

export function buildIndex(index) {
  const byAlias = new Map();
  const names = [];
  for (const p of index.products) {
    for (const a of new Set([p.productId, ...(p.aliases || [])])) {
      if (!byAlias.has(a)) byAlias.set(a, []);
      byAlias.get(a).push(p.productId);
    }
    names.push({ productId: p.productId, folded: fold(p.name), tokens: fold(p.name).split(' ').filter(Boolean) });
  }
  return { products: new Map(index.products.map((p) => [p.productId, p])), byAlias, names };
}

/** Returns { kind, results[] }. results are always candidates for a human to confirm. */
export function search(idx, query) {
  const q = String(query || '').trim();
  if (!q) return { kind: 'EMPTY', results: [] };
  const n = normalizeRegNo(q);
  if (n.status === 'OK') {
    const ids = [...new Set(idx.byAlias.get(n.value) || [])];
    const exact = ids.map((id) => ({ product: idx.products.get(id), match: id === n.value ? 'CURRENT' : 'ALIAS', matchedOn: n.value }));
    return { kind: exact.length ? (exact.length > 1 ? 'AMBIGUOUS' : 'REGNO') : 'NOT_FOUND', results: exact };
  }
  if (n.status === 'SLN_UNSUPPORTED') return { kind: 'SLN_UNSUPPORTED', results: [] };
  const f = fold(q);
  const toks = f.split(' ').filter(Boolean);
  if (!toks.length) return { kind: 'EMPTY', results: [] };
  const hits = [];
  for (const nm of idx.names) {
    const allIn = toks.every((t) => nm.tokens.some((x) => x.startsWith(t)));
    if (!allIn) continue;
    const score = nm.folded === f ? 0 : nm.folded.startsWith(f) ? 1 : 2;
    hits.push({ product: idx.products.get(nm.productId), match: 'NAME', score });
  }
  hits.sort((a, b) => a.score - b.score || a.product.name.localeCompare(b.product.name));
  return { kind: hits.length ? 'NAME' : 'NOT_FOUND', results: hits.slice(0, 20) };
}
