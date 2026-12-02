// Build-output check (D-06 / D-19): run after `vite build`. Fails the build when the Cloudflare Pages header file is missing or invalid, when the
// CSP in the header and in the <meta> tag disagree, or when anything from the legacy worker (app/src/*.js, app/sw.js, i18n/es.js) is in dist.
//
//   node scripts/verify-dist.mjs            (checks ./dist)
//
// The header-file rules are Cloudflare Pages' documented ones (developers.cloudflare.com/pages/configuration/headers): the first line of a block
// is the URL pattern, headers are an indented `Name: value` list, at most 100 rules and 2,000 characters per line, a header named twice for one
// request is joined with a comma, and redirects win over headers. The file is read only by Cloudflare Pages and Netlify; this check validates
// its content, not the host.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_RULES = 100;
export const MAX_LINE = 2000;
const REQUIRED_CSP = ["default-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"];
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
// What a production build may contain at its top level. Anything else (for example the legacy `sw.js`) is a mistake.
const TOP_LEVEL_ALLOWED = new Set(['_headers', 'index.html', 'manifest.webmanifest', 'service-worker.js', 'service-worker.js.map', 'assets', 'icons', 'data']);
const LEGACY_FILES = [/(^|\/)sw\.js$/u, /(^|\/)i18n\/es\.js$/u, /(^|\/)src\//u, /\.mjs$/u, /(^|\/)(main|reader|sync|packages|store|identity|catalog|canonical|audio|ocr|route|dom)\.js$/u];

/** Parse a Cloudflare-style header file into rules. Returns { rules, problems }. */
export function parseHeaders(text) {
  const rules = []; const problems = []; let current = null;
  text.split(/\r?\n/u).forEach((line, index) => {
    const where = `_headers line ${index + 1}`;
    if (line.length > MAX_LINE) problems.push(`${where} is ${line.length} characters; the limit is ${MAX_LINE}`);
    if (line.trim() === '' || line.trim().startsWith('#')) return;
    if (!/^\s/u.test(line)) { current = { pattern: line.trim(), headers: [] }; rules.push(current); return; }
    if (current === null) { problems.push(`${where}: a header appears before any URL pattern`); return; }
    const detach = /^\s+!\s+(\S+)\s*$/u.exec(line);
    if (detach !== null) { current.headers.push({ name: detach[1], value: null }); return; }
    const colon = line.indexOf(':');
    const name = colon > 0 ? line.slice(0, colon).trim() : '';
    if (!TOKEN.test(name)) { problems.push(`${where}: "${line.trim().slice(0, 40)}" is not "Name: value"`); return; }
    current.headers.push({ name, value: line.slice(colon + 1).trim() });
  });
  if (rules.length > MAX_RULES) problems.push(`${rules.length} header rules; the limit is ${MAX_RULES}`);
  for (const rule of rules) if ((rule.pattern.match(/\*/gu) ?? []).length > 1) problems.push(`pattern ${rule.pattern} has more than one splat`);
  return { rules, problems };
}

const directives = (csp) => csp.split(';').map((part) => part.trim()).filter(Boolean);

/** Everything wrong with a build. `files` are dist-relative POSIX paths; `read(path)` returns a text file's content or null. */
export function distProblems({ files, headersText, indexHtml, publicHeadersText }) {
  const problems = [];
  const top = new Set(files.map((file) => file.split('/')[0]));
  for (const entry of top) if (!TOP_LEVEL_ALLOWED.has(entry)) problems.push(`dist/${entry} is not part of the supported build`);
  for (const file of files) if (LEGACY_FILES.some((pattern) => pattern.test(file))) problems.push(`legacy worker file in dist: ${file}`);

  if (headersText === null) { problems.push('dist/_headers is missing: Cloudflare Pages would send no security headers'); return problems; }
  if (publicHeadersText !== null && publicHeadersText !== headersText) problems.push('dist/_headers differs from public/_headers');
  const parsed = parseHeaders(headersText);
  problems.push(...parsed.problems);
  const all = parsed.rules.find((rule) => rule.pattern === '/*');
  if (all === undefined) { problems.push('no /* rule: the headers would not reach every path'); return problems; }
  if (parsed.rules.filter((rule) => rule.pattern === '/*').length > 1) problems.push('more than one /* rule: Cloudflare joins repeated headers with a comma');
  const names = all.headers.map((header) => header.name.toLowerCase());
  for (const name of new Set(names)) if (names.filter((other) => other === name).length > 1) problems.push(`${name} is set twice for /*; the values would be joined with a comma`);
  const value = (name) => all.headers.find((header) => header.name.toLowerCase() === name)?.value ?? null;
  const csp = value('content-security-policy');
  if (csp === null) problems.push('Content-Security-Policy is missing from /*');
  else {
    for (const part of REQUIRED_CSP) if (!csp.includes(part)) problems.push(`Content-Security-Policy lacks ${part}`);
    const meta = /http-equiv="Content-Security-Policy" content="([^"]+)"/u.exec(indexHtml ?? '')?.[1] ?? null;
    if (meta === null) problems.push('dist/index.html has no <meta> Content-Security-Policy');
    else {
      if (meta.includes('frame-ancestors')) problems.push('the <meta> CSP carries frame-ancestors, which browsers ignore there: it must be in the header only');
      const headerRest = directives(csp).filter((part) => !part.startsWith('frame-ancestors'));
      if (JSON.stringify(headerRest) !== JSON.stringify(directives(meta))) problems.push('the header CSP and the <meta> CSP differ beyond frame-ancestors');
    }
  }
  if (value('x-content-type-options')?.toLowerCase() !== 'nosniff') problems.push('X-Content-Type-Options: nosniff is missing from /*');
  if (value('referrer-policy')?.toLowerCase() !== 'no-referrer') problems.push('Referrer-Policy: no-referrer is missing from /*');
  if (/<script[^>]+src="[^"]*(?:src\/|main\.js)/u.test(indexHtml ?? '')) problems.push('dist/index.html loads a legacy script');
  return problems;
}

function walk(dir, base = dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full, base) : [relative(base, full).split(sep).join('/')];
  });
}

function main() {
  const dist = join(process.cwd(), 'dist');
  if (!existsSync(join(dist, 'index.html'))) { process.stderr.write('dist/index.html is missing; run vite build first\n'); process.exitCode = 2; return; }
  const text = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  const problems = distProblems({ files: walk(dist), headersText: text(join(dist, '_headers')), indexHtml: text(join(dist, 'index.html')),
    publicHeadersText: text(join(process.cwd(), 'public', '_headers')) });
  process.stdout.write(`${JSON.stringify({ checked: 'dist', problems }, null, 2)}\n`);
  if (problems.length > 0) process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
