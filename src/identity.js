// Product identity confirmation (SAFE-004). A small state machine whose only path to CONFIRMED is an explicit human confirmation.
// Search, deep links (QR), and OCR/camera suggestions can all PROPOSE a product (state PROPOSED); none can confirm one.

export const STATES = ['IDLE', 'PROPOSED', 'CONFIRMED'];
export const SOURCES = ['SEARCH', 'REGNO', 'QR', 'OCR', 'SAVED_LIST'];

export function createSession() {
  return { state: 'IDLE', proposal: null, confirmation: null };
}

/** Propose a product. The session moves to PROPOSED whatever the source; a previous confirmation is cleared. */
export function propose(session, product, source) {
  if (!SOURCES.includes(source)) throw new Error('unknown source ' + source);
  if (!product || !product.productId) throw new Error('no product');
  session.state = 'PROPOSED';
  session.proposal = { productId: product.productId, name: product.name, source, labels: product.labels || [] };
  session.confirmation = null;
  return session;
}

/**
 * The only function that produces CONFIRMED. `choice` must come from a person's action on the confirmation screen:
 * { userConfirmed: true, labelFileId, checks: { sameName: true, sameRegNo: true } }.
 */
export function confirm(session, choice, now = new Date().toISOString()) {
  if (session.state !== 'PROPOSED' || !session.proposal) return { ok: false, reason: 'NOTHING_PROPOSED' };
  if (!choice || choice.userConfirmed !== true) return { ok: false, reason: 'NOT_CONFIRMED_BY_USER' };
  if (!choice.checks || choice.checks.sameName !== true || choice.checks.sameRegNo !== true) return { ok: false, reason: 'CHECKS_INCOMPLETE' };
  const label = session.proposal.labels.find((l) => l.labelFileId === choice.labelFileId);
  if (!label) return { ok: false, reason: 'LABEL_NOT_LISTED' };
  session.state = 'CONFIRMED';
  session.confirmation = { productId: session.proposal.productId, labelFileId: label.labelFileId, via: session.proposal.source, confirmedAt: now };
  return { ok: true, confirmation: session.confirmation };
}

export function isConfirmedFor(session, labelFileId) {
  return session.state === 'CONFIRMED' && !!session.confirmation && session.confirmation.labelFileId === labelFileId;
}

export function reset(session) {
  session.state = 'IDLE';
  session.proposal = null;
  session.confirmation = null;
}

/** Default version offered on the confirmation screen: the newest, but never pre-confirmed. */
export function defaultVersion(labels) {
  return [...labels].sort((a, b) => String(b.acceptedDate || '').localeCompare(String(a.acceptedDate || '')) || b.labelFileId.localeCompare(a.labelFileId))[0] || null;
}
