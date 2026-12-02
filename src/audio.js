// Audio eligibility (SAFE-017). Audio exists ONLY for Spanish text that is itself eligible, and only for an asset a person approved
// for exactly that text. No audio files are bundled today (no TTS engine, DEC-003 open), so every lookup returns null.
import { spanishAllowed } from './packages.js';

/**
 * pkg.audio (optional): [{ assetId, esSha256, url, sha256, approved, approvedBy, approvedAt }]
 * Returns the asset for a statement, or null. All conditions must hold; a missing one means "no audio", never "play something else".
 */
export function audioFor(pkg, statement) {
  const list = Array.isArray(pkg.audio) ? pkg.audio : [];
  if (!spanishAllowed(statement.status) || !statement.es || !statement.esSha256) return null;
  const a = list.find((x) => x.esSha256 === statement.esSha256);
  if (!a) return null;
  if (a.approved !== true || !a.approvedBy || !a.approvedAt) return null;
  if (a.assetId !== statement.esSha256.slice(0, 16)) return null; // binding: the asset id is derived from the Spanish text it speaks
  if (!a.url || !a.sha256) return null;
  return a;
}

/** Playback is offered only when the file is actually present on the device. `has(url)` checks the cache. */
export async function playable(pkg, statement, has) {
  const a = audioFor(pkg, statement);
  return a && (await has(a.url)) ? a : null;
}
