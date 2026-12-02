import { describe, expect, it } from 'vitest';
import en from '../src/i18n/en.json';
import es from '../src/i18n/es.json';
import { I8_NOTICE, hasMessageKey } from '../src/i18n';
import { MISSING_REASONS, missingReason } from '../src/lib/reason';
import { ALL_STATUSES, isStatus, spanishAllowed } from '../src/lib/status';

// The exact I8 notice (SAFE-003, steering I8). Compared byte for byte; never paraphrased.
const EXACT_NOTICE = 'Sin traducción oficial disponible en esta guía.';

describe('I8 notice and reason chips (DEC-024)', () => {
  it('uses the exact notice in every UI language', () => {
    expect(I8_NOTICE).toBe(EXACT_NOTICE);
    expect(es['reader.none']).toBe(EXACT_NOTICE);
    expect(en['reader.none']).toBe(EXACT_NOTICE);
  });

  it('maps PENDING_REVIEW and unreadable pages to their reason codes', () => {
    expect(missingReason('PENDING_REVIEW', 42, [])).toBe('PENDING_HUMAN_REVIEW');
    expect(missingReason('UNAVAILABLE', 5, [3, 4, 5])).toBe('OCR_REQUIRED');
    expect(missingReason('PENDING_REVIEW', 5, [5])).toBe('OCR_REQUIRED');
  });

  it('claims no reason for generic UNAVAILABLE or any other status', () => {
    for (const status of ['UNAVAILABLE', 'AMBIGUOUS', 'REJECTED', 'STALE_VERSION', 'VERIFIED_GUIDE_EXACT', 'VERIFIED_GUIDE_TEMPLATE', 'VERIFIED_OFFICIAL_LABEL', 'HUMAN_REVIEWED'] as const) {
      expect(missingReason(status, 1, [])).toBeNull();
    }
  });

  it('never derives NOT_IN_SOURCE from a status (no package field records confirmed source absence)', () => {
    for (const status of ALL_STATUSES) expect(missingReason(status, 1, [])).not.toBe('NOT_IN_SOURCE');
  });

  it('keeps reason codes separate from ADR-002 statuses, whose names are unchanged', () => {
    expect([...ALL_STATUSES].sort()).toEqual(['AMBIGUOUS', 'HUMAN_REVIEWED', 'PENDING_REVIEW', 'REJECTED', 'STALE_VERSION', 'UNAVAILABLE',
      'VERIFIED_GUIDE_EXACT', 'VERIFIED_GUIDE_TEMPLATE', 'VERIFIED_OFFICIAL_LABEL']);
    expect(isStatus('HUMAN_VERIFIED_LABEL_ASSOCIATION')).toBe(false);
    for (const reason of MISSING_REASONS) {
      expect(isStatus(reason)).toBe(false);
      expect(spanishAllowed(reason)).toBe(false);
    }
  });

  it('has chip text in both dictionaries that never contains or replaces the notice', () => {
    for (const reason of MISSING_REASONS) {
      const key = `reason.${reason}`;
      expect(hasMessageKey(key)).toBe(true);
      for (const dictionary of [es, en] as const) {
        const text = (dictionary as Record<string, string>)[key] ?? '';
        expect(text.trim().length).toBeGreaterThan(0);
        expect(text.includes(EXACT_NOTICE)).toBe(false);
      }
    }
  });
});
