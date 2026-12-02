import type { EligibleStatus, TranslationStatus } from '../types';

export const ALL_STATUSES: readonly TranslationStatus[] = [
  'VERIFIED_OFFICIAL_LABEL', 'VERIFIED_GUIDE_EXACT', 'VERIFIED_GUIDE_TEMPLATE', 'HUMAN_REVIEWED',
  'PENDING_REVIEW', 'AMBIGUOUS', 'UNAVAILABLE', 'REJECTED', 'STALE_VERSION',
];

export const ELIGIBLE_STATUSES: ReadonlySet<TranslationStatus> = new Set<TranslationStatus>([
  'VERIFIED_OFFICIAL_LABEL', 'VERIFIED_GUIDE_EXACT', 'VERIFIED_GUIDE_TEMPLATE', 'HUMAN_REVIEWED',
]);

export const SOURCE_KIND: Readonly<Record<EligibleStatus, string>> = {
  VERIFIED_OFFICIAL_LABEL: 'OFFICIAL_LABEL',
  VERIFIED_GUIDE_EXACT: 'GUIDE_EXACT',
  VERIFIED_GUIDE_TEMPLATE: 'GUIDE_TEMPLATE',
  HUMAN_REVIEWED: 'HUMAN',
};

export function isStatus(value: unknown): value is TranslationStatus {
  return typeof value === 'string' && (ALL_STATUSES as readonly string[]).includes(value);
}

export function spanishAllowed(value: unknown): value is EligibleStatus {
  return isStatus(value) && ELIGIBLE_STATUSES.has(value);
}
