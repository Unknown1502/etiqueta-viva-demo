import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, get, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { precacheProblems, precacheUrls } from '../scripts/verify-precache.mjs';

// F-17 (2026-12-02): the manifest that index.html links is emitted as assets/manifest-<hash>.webmanifest, one directory below the site root.
// Its relative start_url ("./index.html") and scope ("./") therefore resolved to /assets/index.html and /assets/ (F-07 fixed only the icons), and
// the hash in its file name was computed from the SOURCE manifest, so it did not change when the emitted contents did. This test builds the app
// into a scratch directory and serves the SAME build at two base paths: the site root and a sub-path. The app is built with `base: './'` and
// registers its service worker with the relative scope './', so it is deployable at either; both are tested because both are supported.
// It proves the BUILD OUTPUT, the URLs a browser would resolve, and the cache identity of the manifest file; it is not an installability test
// (no browser install flow, no device).
const APP = process.cwd();
const SOURCE_MANIFEST_SHA256 = '7b2947c00ba788ec17003bb2f204714ada642e03831bdeafd3e2da8200a35de7';   // app/manifest.webmanifest and its public/ copy, unchanged by F-17
const SUBPATH = '/etiqueta-viva/';
const MIME: Record<string, string> = { '.svg': 'image/svg+xml', '.png': 'image/png', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.map': 'application/json', '.pdf': 'application/pdf' };

let out = '';
let server: Server;
let origin = '';

/** Content identity of an emitted asset: the first 8 base64url characters of its SHA-256 (the same shape as the other hashed assets). */
const identity = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('base64url').slice(0, 8);
const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? walk(path) : [path]; });
}
function request(url: string): Promise<{ status: number; type: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    get(url, (res) => { const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks) })); }).on('error', reject);
  });
}
const manifestFiles = (): string[] => readdirSync(join(out, 'assets')).filter((name) => name.endsWith('.webmanifest'));

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), 'ev-manifest-scope-'));
  const vite = join(APP, 'node_modules', 'vite', 'bin', 'vite.js');
  const run = spawnSync(process.execPath, [vite, 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'warn'], { cwd: APP, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`vite build failed (${run.status}): ${run.stdout}${run.stderr}`);
  server = createServer((req, res) => {
    let path = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    if (path.startsWith(SUBPATH)) path = `/${path.slice(SUBPATH.length)}`;            // the same build, served under a sub-path
    const file = join(out, path);
    const inside = file.startsWith(out + sep) && existsSync(file) && statSync(file).isFile();
    const served = inside ? file : join(out, 'index.html');                          // SPA fallback with status 200, as the preview server and Pages do
    res.writeHead(200, { 'content-type': MIME[extname(served)] ?? 'application/octet-stream' });
    res.end(readFileSync(served));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`;
}, 180_000);

afterAll(async () => {
  await new Promise<void>((resolve) => { if (server) server.close(() => resolve()); else resolve(); });
  if (out !== '') rmSync(out, { recursive: true, force: true });
});

describe.each([['the site root', '/'], ['a sub-path', SUBPATH]] as const)('manifest start_url and scope, deployed at %s', (_label, base) => {
  it('start_url is the application entry point and scope is the application directory, neither inside /assets/', async () => {
    const page = new URL(base, origin);
    const html = (await request(page.href)).body.toString('utf8');
    const href = /<link rel="manifest" href="([^"]+)"/u.exec(html)?.[1];
    expect(href).toBeDefined();
    const manifestUrl = new URL(href!, page);
    const manifest = JSON.parse((await request(manifestUrl.href)).body.toString('utf8')) as { start_url: string; scope: string };
    const start = new URL(manifest.start_url, manifestUrl);
    const scope = new URL(manifest.scope, manifestUrl);
    expect(start.pathname).toBe(`${base}index.html`);
    expect(scope.pathname).toBe(base);
    expect(start.pathname).not.toContain('/assets/');
    expect(scope.pathname).not.toContain('/assets/');
    expect(start.pathname.startsWith(scope.pathname)).toBe(true);                     // a manifest whose start_url is outside its scope is not installable
    const entry = await request(start.href);
    expect(entry.status).toBe(200);
    expect(entry.type).toMatch(/^text\/html/u);
    expect(entry.body.toString('utf8')).toContain('<link rel="manifest"');            // it is the real shell, not an arbitrary fallback
  });

  it('the manifest scope equals the service-worker scope and is not wider than the application', () => {
    const page = new URL(base, origin);
    const workerScope = new URL('./', new URL('./service-worker.js', page));          // main.tsx: register('./service-worker.js', { scope: './' })
    expect(workerScope.pathname).toBe(base);
    const bundle = readFileSync(join(out, 'assets', readdirSync(join(out, 'assets')).find((name) => /^index-.*\.js$/u.test(name))!), 'utf8');
    expect(bundle).toMatch(/register\(\s*["']\.\/service-worker\.js["']\s*,\s*\{\s*scope:\s*["']\.\/["']\s*\}\s*\)/u);   // relative scope, never "/"
  });

  it('every icon still resolves to an image', async () => {
    const page = new URL(base, origin);
    const html = (await request(page.href)).body.toString('utf8');
    const manifestUrl = new URL(/<link rel="manifest" href="([^"]+)"/u.exec(html)![1]!, page);
    const manifest = JSON.parse((await request(manifestUrl.href)).body.toString('utf8')) as { icons: { src: string }[] };
    for (const icon of manifest.icons) {
      const response = await request(new URL(icon.src, manifestUrl).href);
      expect(response.status).toBe(200);
      expect(response.type).toMatch(/^image\//u);
      expect(response.body.subarray(0, 64).toString('latin1').toLowerCase()).not.toContain('<!doctype html');
    }
  });
});

describe('manifest cache identity (the hashed file name describes the emitted contents)', () => {
  it('there is exactly one emitted manifest asset and its name carries the identity of its final contents', () => {
    const names = manifestFiles();
    expect(names).toHaveLength(1);
    const name = names[0]!;
    const hash = /^manifest-([A-Za-z0-9_-]{8})\.webmanifest$/u.exec(name)?.[1];
    expect(hash).toBeDefined();
    expect(hash).toBe(identity(readFileSync(join(out, 'assets', name))));
  });

  it('index.html links that exact file, and no other manifest asset is left behind', () => {
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    const href = /<link rel="manifest" href="([^"]+)"/u.exec(html)?.[1];
    expect(href).toBe(`./assets/${manifestFiles()[0]}`);
    expect(walk(out).filter((file) => file.endsWith('.webmanifest')).map((file) => file.slice(out.length + 1).split(sep).join('/')).sort())
      .toEqual([`assets/${manifestFiles()[0]}`, 'manifest.webmanifest'].sort());
  });

  it('the precache lists the final manifest file name and is still the same seven shell-only entries', () => {
    const urls = precacheUrls(readFileSync(join(out, 'service-worker.js'), 'utf8'));
    expect(urls).toContain(`assets/${manifestFiles()[0]}`);
    expect(precacheProblems(urls)).toEqual([]);
    expect(urls).toHaveLength(7);
    expect(urls.map((url) => url.replace(/-[A-Za-z0-9_-]{8}\./u, '-<hash>.')).sort())
      .toEqual(['assets/icon-<hash>.svg', 'assets/index-<hash>.css', 'assets/index-<hash>.js', 'assets/manifest-<hash>.webmanifest', 'icons/icon.svg', 'index.html', 'manifest.webmanifest']);
  });
});

describe('the shared source manifests are not touched', () => {
  it('app/manifest.webmanifest and app/public/manifest.webmanifest are the pinned bytes, and the built root copy equals them', () => {
    expect(sha256(join(APP, 'manifest.webmanifest'))).toBe(SOURCE_MANIFEST_SHA256);
    expect(sha256(join(APP, 'public', 'manifest.webmanifest'))).toBe(SOURCE_MANIFEST_SHA256);
    expect(sha256(join(out, 'manifest.webmanifest'))).toBe(SOURCE_MANIFEST_SHA256);
  });
});
