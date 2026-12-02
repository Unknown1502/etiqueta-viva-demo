import type { RegistrationRelationship, RelationshipProvenance } from '../types';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const REG_NO = /^\d{1,6}-\d{1,5}(-\d{1,6})?$/u;

function provenance(value: unknown): RelationshipProvenance | null {
  if (!record(value) || typeof value.source !== 'string' || typeof value.recordPath !== 'string' || typeof value.field !== 'string'
      || typeof value.recordSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(value.recordSha256)) return null;
  return { source: value.source, recordPath: value.recordPath, recordSha256: value.recordSha256, field: value.field };
}

/** One typed relationship of `productId`, or null (the whole product is then rejected: fail closed). */
export function relationship(value: unknown, productId: string): RegistrationRelationship | null {
  if (!record(value)) return null;
  const prov = provenance(value.provenance);
  if (prov === null) return null;
  if (value.type === 'TRANSFER') {
    const dated = value.transferDateStatus === 'SOURCE_PROVIDED' && typeof value.transferDate === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value.transferDate);
    const undated = value.transferDateStatus === 'UNAVAILABLE' && value.transferDate === null;
    if (typeof value.fromRegNo !== 'string' || !REG_NO.test(value.fromRegNo) || value.toRegNo !== productId || value.fromRegNo === productId || !(dated || undated)
        || !(value.previousCompany === null || typeof value.previousCompany === 'string')) return null;
    return { type: 'TRANSFER', fromRegNo: value.fromRegNo, toRegNo: productId, transferDate: dated ? String(value.transferDate) : null,
      transferDateStatus: dated ? 'SOURCE_PROVIDED' : 'UNAVAILABLE', previousCompany: typeof value.previousCompany === 'string' ? value.previousCompany : null, provenance: prov };
  }
  if (value.type === 'OLD_REGISTRATION') {
    if (typeof value.regNo !== 'string' || !REG_NO.test(value.regNo) || value.regNo === productId || value.ofRegNo !== productId) return null;
    return { type: 'OLD_REGISTRATION', regNo: value.regNo, ofRegNo: productId, provenance: prov };
  }
  if (value.type === 'ALTERNATE_BRAND') {
    if (typeof value.name !== 'string' || !value.name.trim() || value.regNo !== productId || (value.brandStatus !== 'ACTIVE' && value.brandStatus !== 'INACTIVE')) return null;
    return { type: 'ALTERNATE_BRAND', name: value.name, regNo: productId, brandStatus: value.brandStatus, provenance: prov };
  }
  return null;
}
