import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { headerProblems } from '../scripts/verify-headers.mjs';

// D-06: the security headers ship as a host header file; frame-ancestors is ignored in a <meta> CSP, so it lives only in the header.
// Vitest runs from app/ (vite.config.ts); under jsdom import.meta.url is not a file: URL, so resolve from the working directory.
const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
const headersFile = readFileSync(join(process.cwd(), 'public', '_headers'), 'utf8');
const metaCsp = /http-equiv="Content-Security-Policy" content="([^"]+)"/u.exec(html)?.[1] ?? '';
const headerCsp = /^\s*Content-Security-Policy:\s*(.+)$/mu.exec(headersFile)?.[1]?.trim() ?? '';
const directives = (csp: string): string[] => csp.split(';').map((part) => part.trim()).filter(Boolean);

function getter(values: Record<string, string>): (name: string) => string | null {
  return (name) => values[name.toLowerCase()] ?? null;
}

describe('security headers (D-06)', () => {
  it('the meta CSP does not carry frame-ancestors, which browsers ignore there and report in the console', () => {
    expect(metaCsp).not.toBe('');
    expect(metaCsp).not.toContain('frame-ancestors');
  });

  it('the header file sends the CSP, nosniff and no-referrer on every path', () => {
    expect(headersFile).toMatch(/^\/\*\s*$/mu);
    expect(headersFile).toMatch(/^\s*X-Content-Type-Options:\s*nosniff\s*$/mu);
    expect(headersFile).toMatch(/^\s*Referrer-Policy:\s*no-referrer\s*$/mu);
    expect(headerCsp).toContain("frame-ancestors 'none'");
  });

  it('the header CSP is the meta CSP plus frame-ancestors, so the two cannot drift apart', () => {
    expect(directives(headerCsp).filter((part) => !part.startsWith('frame-ancestors'))).toEqual(directives(metaCsp));
  });

  it('the post-deploy checker accepts the shipped headers and names what is missing otherwise', () => {
    const shipped = getter({ 'content-security-policy': headerCsp, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
    expect(headerProblems(shipped)).toEqual([]);
    expect(headerProblems(getter({}))).toEqual([
      'Content-Security-Policy header is missing', 'X-Content-Type-Options: nosniff is missing', 'Referrer-Policy: no-referrer is missing']);
    expect(headerProblems(getter({ ...{ 'content-security-policy': metaCsp }, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' })))
      .toEqual(["Content-Security-Policy lacks frame-ancestors 'none'"]);
  });
});
