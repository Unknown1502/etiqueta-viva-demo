// Fails the build when the service-worker precache manifest holds anything outside the application shell (DEC-026).
//
//   node scripts/verify-precache.mjs            # checks dist/service-worker.js, prints the manifest URLs as JSON
//
// Product data (data/**: catalog index, packages, label PDFs, statement crops) and any PDF must never be precached; those files
// enter IndexedDB only through an explicit, SHA-256-verified user download.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SHELL_RULES = [
  /^index\.html$/u,
  /^manifest\.webmanifest$/u,
  /^assets\/[A-Za-z0-9._-]+\.(?:js|css|svg|webmanifest)$/u,
  /^icons\/[A-Za-z0-9._-]+\.(?:svg|png)$/u,
];

const ENTRY = /\{\s*"?(revision|url)"?\s*:\s*("[^"]*"|null)\s*,\s*"?(revision|url)"?\s*:\s*("[^"]*"|null)\s*\}/gu;

/** URLs of the precache manifest injected by Workbox (entries are `{revision, url}` objects in either key order). */
export function precacheUrls(swSource) {
  const urls = [];
  for (const match of swSource.matchAll(ENTRY)) {
    const value = match[1] === 'url' ? match[2] : match[3] === 'url' ? match[4] : null;
    if (value !== null && value !== 'null' && match[1] !== match[3]) urls.push(value.slice(1, -1));
  }
  return urls;
}

/** Problems with a precache URL list; an empty array means the manifest is shell-only. */
export function precacheProblems(urls) {
  const problems = [];
  if (urls.length === 0) problems.push('no precache entries found (manifest not injected or its format changed)');
  const paths = urls.map((url) => url.replace(/^\.?\//u, ''));
  for (const [index, path] of paths.entries()) {
    if (path.startsWith('data/')) problems.push(`product data in precache: ${urls[index]}`);
    else if (/\.pdf(?:$|\?)/iu.test(path)) problems.push(`PDF in precache: ${urls[index]}`);
    else if (!SHELL_RULES.some((rule) => rule.test(path))) problems.push(`not an application-shell file: ${urls[index]}`);
  }
  if (urls.length > 0 && !paths.includes('index.html')) problems.push('index.html is missing from the precache');
  return problems;
}

const LEGACY_WORKER_REFERENCE = /["'/]sw\.js["']/u;

/**
 * Problems if the legacy plain-JS worker (app/sw.js) could ship in the build: the file itself, or any HTML/JS that references it.
 * `files` are build-relative paths with their text (source maps excluded by the caller).
 */
export function legacyWorkerProblems(files) {
  const problems = [];
  for (const { path, text } of files) {
    if (path === 'sw.js' || path.endsWith('/sw.js')) problems.push(`legacy service worker file in build: ${path}`);
    else if (LEGACY_WORKER_REFERENCE.test(text)) problems.push(`reference to the legacy service worker in ${path}`);
  }
  return problems;
}

function buildFiles(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const path = relative(base, full).split(sep).join('/');
    if (entry.isDirectory()) { if (path !== 'data') out.push(...buildFiles(full, base)); continue; }
    if (/\.(?:html|js|mjs)$/u.test(entry.name) || entry.name === 'sw.js') out.push({ path, text: readFileSync(full, 'utf8') });
  }
  return out;
}

function main() {
  const file = fileURLToPath(new URL('../dist/service-worker.js', import.meta.url));
  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  const urls = precacheUrls(readFileSync(file, 'utf8'));
  const problems = [...precacheProblems(urls), ...legacyWorkerProblems(buildFiles(dist))];
  process.stdout.write(`${JSON.stringify({ file, entries: urls.length, urls, problems }, null, 2)}\n`);
  if (problems.length > 0) {
    process.stderr.write('service-worker precache is not shell-only\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
