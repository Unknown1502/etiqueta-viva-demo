// Client-side package verification: defence in depth. The build pipeline already validated this package; the device re-checks it
// because storage can be corrupted and files can be replaced. A package that fails is never shown.
import { documentHash, sha256Hex } from './canonical.js';

export const SCHEMA_MAJOR = 1;
export const STATUSES = ['VERIFIED_GUIDE_EXACT', 'VERIFIED_GUIDE_TEMPLATE', 'VERIFIED_OFFICIAL_LABEL', 'HUMAN_REVIEWED', 'PENDING_REVIEW', 'AMBIGUOUS', 'UNAVAILABLE', 'REJECTED', 'STALE_VERSION'];
export const ELIGIBLE = new Set(['VERIFIED_GUIDE_EXACT', 'VERIFIED_GUIDE_TEMPLATE', 'VERIFIED_OFFICIAL_LABEL', 'HUMAN_REVIEWED']);
export const SOURCE_OF = { VERIFIED_GUIDE_EXACT: 'GUIDE_EXACT', VERIFIED_GUIDE_TEMPLATE: 'GUIDE_TEMPLATE', VERIFIED_OFFICIAL_LABEL: 'OFFICIAL_LABEL', HUMAN_REVIEWED: 'HUMAN' };
const FORBIDDEN = new Set(['candidate', 'internalNotes', 'problems', 'reviewerNotes', 'es_text', 'en_text']);

/** The single question every renderer asks. Unknown statuses are not eligible (fail closed). */
export const spanishAllowed = (status) => ELIGIBLE.has(status);

function walk(obj, path, out) {
  if (Array.isArray(obj)) obj.forEach((v, i) => walk(v, `${path}[${i}]`, out));
  else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (FORBIDDEN.has(k)) out.push(`${path}.${k}: forbidden key`);
      walk(v, `${path}.${k}`, out);
    }
  }
}

/** Returns a list of problems; an empty list means the package may be displayed. */
export async function verifyPackage(pkg) {
  const P = [];
  if (!pkg || typeof pkg !== 'object') return ['not an object'];
  for (const k of ['schemaVersion', 'synthetic', 'product', 'label', 'capabilityGates', 'statements', 'coverage', 'contentHash']) if (!(k in pkg)) P.push(`missing ${k}`);
  if (P.length) return P;
  if (!Array.isArray(pkg.statements) || pkg.statements.some((s) => !s || typeof s !== 'object' || Array.isArray(s))) return ['statements must be an array of objects'];
  if (String(pkg.schemaVersion).split('.')[0] !== String(SCHEMA_MAJOR)) P.push('unsupported schema version');
  try {
    if ((await documentHash(pkg, 'contentHash')) !== pkg.contentHash) P.push('content hash mismatch');
  } catch (e) { P.push('cannot hash: ' + e.message); }
  walk(pkg, '$', P);
  const l = pkg.label || {};
  const guideGate = pkg.capabilityGates && pkg.capabilityGates.guideMatching;
  if (!guideGate || !['PASS', 'INCOMPLETE', 'NO_GO'].includes(guideGate.decision)) P.push('missing or invalid Guide capability gate');
  for (const k of ['labelFileId', 'sha256']) if (!l[k]) P.push(`label.${k} missing`);
  if (!pkg.product || !pkg.product.productId) P.push('product identity missing');
  const seen = new Set();
  for (const [i, s] of pkg.statements.entries()) {
    const w = `statements[${i}]`;
    if (seen.has(s.id)) P.push(`${w}: duplicate id`);
    seen.add(s.id);
    if (!STATUSES.includes(s.status)) { P.push(`${w}: unknown status`); continue; }
    if (['VERIFIED_GUIDE_EXACT', 'VERIFIED_GUIDE_TEMPLATE'].includes(s.status) && (!guideGate || guideGate.decision !== 'PASS')) P.push(`${w}: Guide Spanish blocked by G1 capability gate`);
    if (!s.en || (await sha256Hex(s.en)) !== s.enSha256) P.push(`${w}: English hash mismatch`);
    if (!spanishAllowed(s.status)) {
      if (s.es != null || s.esSha256 != null || 'source' in s) P.push(`${w}: Spanish present on ineligible status ${s.status}`);
      continue;
    }
    if (!s.es || (await sha256Hex(s.es)) !== s.esSha256) P.push(`${w}: Spanish hash mismatch`);
    const src = s.source && typeof s.source === 'object' ? s.source : {}; // hostile input must produce problems, never an exception
    if (src.kind !== SOURCE_OF[s.status]) P.push(`${w}: source does not match ${s.status}`);
    if (!s.page || !s.bbox) P.push(`${w}: missing provenance`);
    if (s.status === 'HUMAN_REVIEWED') {
      const a = Array.isArray(src.approvers) ? src.approvers : [];
      if (!src.author || a.length < 1 || a.includes(src.author)) P.push(`${w}: separation of duties not shown`);
    }
    if (s.status === 'VERIFIED_OFFICIAL_LABEL' && (!src.confirmedBy || src.labelSha256 !== l.sha256)) P.push(`${w}: official pairing not confirmed for this label`);
    if (s.status === 'VERIFIED_GUIDE_TEMPLATE') P.push(`${w}: template output is disabled`);
  }
  if (pkg.statements.some((s) => s.synthetic) && !pkg.synthetic) P.push('synthetic content in an unflagged package');
  return P;
}

/** Verify an index file (catalog). */
export async function verifyIndex(idx) {
  if (!idx || !Array.isArray(idx.products) || !idx.indexHash) return ['malformed index'];
  const copy = { ...idx };
  delete copy.generatedAt;
  return (await documentHash(copy, 'indexHash')) === idx.indexHash ? [] : ['index hash mismatch'];
}
