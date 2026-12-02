import type { TranslationStatus } from '../types';

/**
 * Display-only reason codes for a statement shown without Spanish (DEC-024).
 *
 * They are not translation statuses: the ADR-002 status names are unchanged, a reason never makes Spanish displayable, and the
 * canonical status stays visible in the statement's source details. The reader shows the exact I8 notice unchanged and the
 * reason next to it as a separate chip.
 */
export type MissingReason = 'PENDING_HUMAN_REVIEW' | 'OCR_REQUIRED' | 'NOT_IN_SOURCE';

export const MISSING_REASONS: readonly MissingReason[] = ['PENDING_HUMAN_REVIEW', 'OCR_REQUIRED', 'NOT_IN_SOURCE'];

/**
 * The reason a statement has no Spanish, or null when no reason is established.
 *
 * - `OCR_REQUIRED`: the statement's page is listed in the label's `unreadablePages` (explicit package evidence).
 * - `PENDING_HUMAN_REVIEW`: the canonical status is `PENDING_REVIEW`.
 * - `NOT_IN_SOURCE`: never derived from a status. `UNAVAILABLE` is produced for unparsed statements, Guide no-match,
 *   unaligned Spanish that IS printed on the label, and the merge safety net, and published statements carry no reason field.
 *   Confirmed source absence would need an explicit package field, which the package contract does not have yet.
 * - `UNAVAILABLE`, `AMBIGUOUS`, `REJECTED`, `STALE_VERSION` and eligible statuses: null (the notice alone is shown).
 */
export function missingReason(status: TranslationStatus, page: number, unreadablePages: readonly number[]): MissingReason | null {
  if (unreadablePages.includes(page)) return 'OCR_REQUIRED';
  if (status === 'PENDING_REVIEW') return 'PENDING_HUMAN_REVIEW';
  return null;
}
