// Post-deploy check (D-06): the host must send the security headers itself. A <meta> CSP cannot enforce frame-ancestors, and a
// static host without a header file sends none of these.
//
//   node scripts/verify-headers.mjs https://example.org/etiqueta-viva/     # checks `/` and `data/index.json` of that deployment
//
// Exit code 1 lists every missing or wrong header. GitHub Pages cannot set headers, so this check fails there by design.
import { pathToFileURL } from 'node:url';

const REQUIRED_CSP_PARTS = ["default-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"];

/** Problems with one response's headers; `get` reads a header by name (case-insensitive) and returns null when absent. */
export function headerProblems(get) {
  const problems = [];
  const csp = get('content-security-policy');
  if (csp === null) problems.push('Content-Security-Policy header is missing');
  else for (const part of REQUIRED_CSP_PARTS) if (!csp.includes(part)) problems.push(`Content-Security-Policy lacks ${part}`);
  if (get('x-content-type-options')?.toLowerCase() !== 'nosniff') problems.push('X-Content-Type-Options: nosniff is missing');
  if (get('referrer-policy')?.toLowerCase() !== 'no-referrer') problems.push('Referrer-Policy: no-referrer is missing');
  return problems;
}

async function main() {
  const base = process.argv[2];
  if (base === undefined) { process.stderr.write('usage: node scripts/verify-headers.mjs <deployed base URL>\n'); process.exitCode = 2; return; }
  const root = base.endsWith('/') ? base : `${base}/`;
  const report = {};
  for (const path of ['', 'data/index.json']) {
    const url = new URL(path, root).toString();
    const response = await fetch(url, { cache: 'no-store' });
    report[url] = { status: response.status, problems: response.ok ? headerProblems((name) => response.headers.get(name)) : [`HTTP ${response.status}`] };
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (Object.values(report).some((entry) => entry.problems.length > 0)) process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
