const MAX_SAFE = Number.MAX_SAFE_INTEGER;

export function portableCanonical(value: unknown): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite number in a hashed document');
    if (Number.isInteger(value) && Math.abs(value) > MAX_SAFE) throw new Error('integer beyond the safe range');
    if (Math.abs(value) >= 1e15 || (value !== 0 && Math.abs(value) < 1e-4 && !Number.isInteger(value))) {
      throw new Error('number outside the portable range');
    }
    return String(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(portableCanonical).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Readonly<Record<string, unknown>>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${portableCanonical(record[key])}`).join(',')}}`;
  }
  throw new Error(`not a JSON type: ${typeof value}`);
}

export async function sha256Hex(value: string | BufferSource): Promise<string> {
  const data = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function documentHash(document: Readonly<Record<string, unknown>>, hashField: string): Promise<string> {
  const body: Record<string, unknown> = {};
  for (const key of Object.keys(document)) if (key !== hashField) body[key] = document[key];
  return sha256Hex(portableCanonical(body));
}
