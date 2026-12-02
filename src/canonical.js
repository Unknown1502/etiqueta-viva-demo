// Portable canonical JSON + SHA-256. Must produce byte-identical output to ev_pipeline.util.portable_canonical (shared vectors in tests).
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

export function portableCanonical(v) {
  if (v === null || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('non-finite number in a hashed document');
    if (Number.isInteger(v) && Math.abs(v) > MAX_SAFE) throw new Error('integer beyond the safe range');
    if (Math.abs(v) >= 1e15 || (v !== 0 && Math.abs(v) < 1e-4 && !Number.isInteger(v))) throw new Error('number outside the portable range');
    return String(v === 0 ? 0 : v); // -0 -> 0
  }
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(portableCanonical).join(',') + ']';
  if (typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + portableCanonical(v[k])).join(',') + '}';
  }
  throw new Error('not a JSON type: ' + typeof v);
}

export async function sha256Hex(input) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Hash of a package or index: everything except its own hash field. */
export async function documentHash(doc, hashField) {
  const rest = {};
  for (const k of Object.keys(doc)) if (k !== hashField) rest[k] = doc[k];
  return sha256Hex(portableCanonical(rest));
}
