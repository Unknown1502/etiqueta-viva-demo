import type { CatalogLabel, CatalogProduct } from '../types';
import type { RegistrationMatch } from './catalog';

export type ProposalSource = 'SEARCH' | 'REGNO' | 'QR' | 'OCR' | 'SAVED_LIST';
export type IdentitySession =
  | { readonly state: 'IDLE' }
  | { readonly state: 'PROPOSED'; readonly product: CatalogProduct; readonly source: ProposalSource; readonly via: RelatedRegistration | null }
  | { readonly state: 'CONFIRMED'; readonly product: CatalogProduct; readonly label: CatalogLabel; readonly source: ProposalSource; readonly confirmedAt: string;
      readonly via: RelatedRegistration | null };

/** The searched registration number when it is not the product's own (a transfer, a historical number or an unverified alias). */
export interface RelatedRegistration {
  readonly regNo: string;
  readonly match: Exclude<RegistrationMatch, 'CURRENT'>;
}

export interface ConfirmationChoice {
  readonly userConfirmed: boolean;
  readonly labelFileId: string;
  readonly sameName: boolean;
  readonly sameRegNo: boolean;
  /** Required whenever the product was reached through a related registration number. */
  readonly relationshipAcknowledged: boolean;
}

export type ConfirmationResult =
  | { readonly ok: true; readonly session: Extract<IdentitySession, { state: 'CONFIRMED' }> }
  | { readonly ok: false; readonly reason: 'NOTHING_PROPOSED' | 'EXPLICIT_CONFIRMATION_REQUIRED' | 'CHECKS_INCOMPLETE' | 'RELATIONSHIP_UNCONFIRMED' | 'LABEL_NOT_LISTED' };

export const idleSession = (): IdentitySession => ({ state: 'IDLE' });

/** Proposes a product; never confirms it. A related registration is carried so confirmation can require its acknowledgement. */
export function propose(_current: IdentitySession, product: CatalogProduct, source: ProposalSource, via: RelatedRegistration | null = null): IdentitySession {
  return { state: 'PROPOSED', product, source, via };
}

export function confirmIdentity(session: IdentitySession, choice: Partial<ConfirmationChoice>, now: string): ConfirmationResult {
  if (session.state !== 'PROPOSED') return { ok: false, reason: 'NOTHING_PROPOSED' };
  if (choice.userConfirmed !== true) return { ok: false, reason: 'EXPLICIT_CONFIRMATION_REQUIRED' };
  if (choice.sameName !== true || choice.sameRegNo !== true) return { ok: false, reason: 'CHECKS_INCOMPLETE' };
  if (session.via !== null && choice.relationshipAcknowledged !== true) return { ok: false, reason: 'RELATIONSHIP_UNCONFIRMED' };
  const label = session.product.labels.find((item) => item.labelFileId === choice.labelFileId);
  if (label === undefined) return { ok: false, reason: 'LABEL_NOT_LISTED' };
  return { ok: true, session: { state: 'CONFIRMED', product: session.product, label, source: session.source, confirmedAt: now, via: session.via } };
}

export function newestLabel(labels: readonly CatalogLabel[]): CatalogLabel | null {
  return [...labels].sort((a, b) => (b.acceptedDate ?? '').localeCompare(a.acceptedDate ?? '') || b.labelFileId.localeCompare(a.labelFileId))[0] ?? null;
}
