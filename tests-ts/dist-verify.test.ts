import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_LINE, MAX_RULES, distProblems, parseHeaders } from '../scripts/verify-dist.mjs';

// D-06 (Cloudflare Pages) and D-19 (legacy worker stays out of the build). The shipped files are read from public/ and index.html; the
// build output itself is checked by `node scripts/verify-dist.mjs`, which `npm run build` runs. Vitest runs from app/.
const headers = readFileSync(join(process.cwd(), 'public', '_headers'), 'utf8');
const sourceHtml = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
// The built page loads a hashed bundle instead of the source entry; everything else (the <meta> CSP included) is the shipped markup.
const html = sourceHtml.replace(/(<script[^>]*\ssrc=")[^"]*(")/u, '$1./assets/index-abc.js$2');
const GOOD_FILES = ['_headers', 'index.html', 'manifest.webmanifest', 'service-worker.js', 'service-worker.js.map', 'assets/index-abc.js', 'assets/index-abc.css',
  'assets/manifest-abc.webmanifest', 'assets/icon-abc.svg', 'icons/icon.svg', 'data/index.json', 'data/packages/p/h.json'];
const check = (overrides: Partial<Parameters<typeof distProblems>[0]> = {}): string[] =>
  distProblems({ files: GOOD_FILES, headersText: headers, indexHtml: html, publicHeadersText: headers, ...overrides });
const withoutFrame = (csp: string): string => csp.split(';').map((p) => p.trim()).filter((p) => p !== '' && !p.startsWith('frame-ancestors')).join('; ');

describe('Cloudflare Pages header file (D-06)', () => {
  it('the shipped _headers file passes: one /* rule, CSP with frame-ancestors none, nosniff, no-referrer, within the documented limits', () => {
    expect(check()).toEqual([]);
    const { rules, problems } = parseHeaders(headers);
    expect(problems).toEqual([]);
    expect(rules.map((rule) => rule.pattern)).toEqual(['/*']);
    expect(rules.length).toBeLessThanOrEqual(MAX_RULES);
    expect(Math.max(...headers.split(/\r?\n/u).map((line) => line.length))).toBeLessThan(MAX_LINE);
    expect(rules[0]!.headers.map((header) => header.name.toLowerCase()).sort()).toEqual(['content-security-policy', 'referrer-policy', 'x-content-type-options']);
  });

  it('frame-ancestors is in the header and absent from the <meta> CSP (browsers ignore it in a <meta> tag)', () => {
    expect(headers).toContain("frame-ancestors 'none'");
    expect(/http-equiv="Content-Security-Policy" content="([^"]+)"/u.exec(html)?.[1]).not.toContain('frame-ancestors');
    expect(check({ indexHtml: html.replace("object-src 'none'", "object-src 'none'; frame-ancestors 'none'") }).join('|')).toContain('the <meta> CSP carries frame-ancestors');
  });

  it.each([
    ['no header file at all', { headersText: null }, 'dist/_headers is missing'],
    ['a stale copy that differs from public/_headers', { headersText: `${headers}\n# changed` }, 'differs from public/_headers'],
    ['no /* rule', { headersText: '/data/*\n  X-Content-Type-Options: nosniff\n', publicHeadersText: null }, 'no /* rule'],
    ['a missing nosniff', { headersText: headers.replace('X-Content-Type-Options: nosniff', 'X-Other: 1'), publicHeadersText: null }, 'nosniff is missing'],
    ['a missing no-referrer', { headersText: headers.replace('no-referrer', 'origin'), publicHeadersText: null }, 'no-referrer is missing'],
    ['a CSP without frame-ancestors', { headersText: headers.replace("; frame-ancestors 'none'", ''), publicHeadersText: null }, "lacks frame-ancestors 'none'"],
    ['a header CSP that drifted from the meta CSP', { headersText: headers.replace("connect-src 'self'", "connect-src 'self' https://x.example"), publicHeadersText: null }, 'differ beyond frame-ancestors'],
    ['a header set twice (Cloudflare would join the values with a comma)', { headersText: `${headers}  Referrer-Policy: no-referrer\n`, publicHeadersText: null }, 'set twice'],
    ['two /* rules', { headersText: `${headers}\n/*\n  X-Extra: 1\n`, publicHeadersText: null }, 'more than one /* rule'],
    ['a header line over 2,000 characters', { headersText: `${headers}\n/x\n  X-Long: ${'a'.repeat(2001)}\n`, publicHeadersText: null }, 'the limit is 2000'],
    ['more than 100 rules', { headersText: `${headers}\n${Array.from({ length: 100 }, (_, i) => `/p${i}\n  X-A: 1\n`).join('\n')}`, publicHeadersText: null }, 'the limit is 100'],
  ])('refuses %s', (_name, overrides, expected) => {
    expect(check(overrides as Partial<Parameters<typeof distProblems>[0]>).join('|')).toContain(expected);
  });

  it('parses the documented syntax: comments, splats, indented headers (tabs or spaces) and detach', () => {
    const parsed = parseHeaders('# c\n/a/*\n\tX-A: 1\n  ! X-B\n\nhttps://x.pages.dev/*\n  X-C: a:b\n');
    expect(parsed.problems).toEqual([]);
    expect(parsed.rules).toEqual([
      { pattern: '/a/*', headers: [{ name: 'X-A', value: '1' }, { name: 'X-B', value: null }] },
      { pattern: 'https://x.pages.dev/*', headers: [{ name: 'X-C', value: 'a:b' }] }]);
    expect(parseHeaders('  X-A: 1\n').problems.join()).toContain('before any URL pattern');
    expect(parseHeaders('/a\n  not a header\n').problems.join()).toContain('is not "Name: value"');
    expect(parseHeaders('/a/*/b/*\n  X: 1\n').problems.join()).toContain('more than one splat');
  });

  it('keeps the CSP the same shape the header test expects (sanity for the helper used above)', () => {
    expect(withoutFrame("a 'self'; frame-ancestors 'none'")).toBe("a 'self'");
  });
});

describe('the legacy worker is not part of the production build (D-19)', () => {
  it.each(['sw.js', 'src/main.js', 'src/i18n/es.js', 'src/reader.js', 'main.js', 'tests/sync.test.mjs', 'i18n/es.js'])('flags %s', (file) => {
    expect(check({ files: [...GOOD_FILES, file] }).join('|')).toMatch(/legacy worker file in dist|not part of the supported build/u);
  });

  it.each(['assets/sw.js', 'assets/i18n/es.js', 'icons/main.js', 'assets/src/reader.js', 'assets/x.mjs'])('flags the nested legacy file %s even inside an allowed folder', (file) => {
    expect(check({ files: [...GOOD_FILES, file] }).join('|')).toContain(`legacy worker file in dist: ${file}`);
  });

  it('flags an unknown top-level entry and a legacy script tag in index.html', () => {
    expect(check({ files: [...GOOD_FILES, 'extra/file.txt'] }).join('|')).toContain('dist/extra is not part of the supported build');
    expect(check({ indexHtml: html.replace('</body>', '<script src="./src/main.js"></script></body>') }).join('|')).toContain('loads a legacy script');
  });

  it('accepts the supported build layout, including hashed assets and the data folder', () => {
    expect(check()).toEqual([]);
  });
});
