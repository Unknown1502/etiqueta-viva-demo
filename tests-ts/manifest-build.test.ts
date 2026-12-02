import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, get, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, posix, relative, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { precacheProblems, precacheUrls } from '../scripts/verify-precache.mjs';

// F-07 (final audit 2026-12-02): in the production build Vite moves the linked manifest to assets/manifest-<hash>.webmanifest, so a manifest icon
// path that is relative to the SOURCE location resolved to /assets/icons/icon.svg, which does not exist (a static host answers with the HTML shell).
// This test builds the app into a clean scratch directory, serves it like a single-page-app host (unknown paths fall back to index.html, which is
// exactly what hid the defect), and resolves every manifest icon the way a browser does. It also pins the shell-only precache (DEC-026).
// It proves the BUILD OUTPUT and HTTP content types only; it is not a PWA-install test on any browser or device.
const APP = process.cwd();
const MIME: Record<string, string> = { '.svg': 'image/svg+xml', '.png': 'image/png', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.map': 'application/json', '.pdf': 'application/pdf' };

let out = '';
let server: Server;
let base = '';
const buildLog: string[] = [];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? walk(path) : [path]; });
}
function request(url: string): Promise<{ status: number; type: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    get(url, (res) => { const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks) })); }).on('error', reject);
  });
}

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), 'ev-manifest-build-'));
  const vite = join(APP, 'node_modules', 'vite', 'bin', 'vite.js');
  const run = spawnSync(process.execPath, [vite, 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'warn'], { cwd: APP, encoding: 'utf8' });
  buildLog.push(run.stdout, run.stderr);
  if (run.status !== 0) throw new Error(`vite build failed (${run.status}): ${run.stdout}${run.stderr}`);
  server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    const file = join(out, path);
    const inside = file.startsWith(out + sep) && existsSync(file) && statSync(file).isFile();
    const served = inside ? file : join(out, 'index.html');      // SPA fallback: an unknown path returns the HTML shell with status 200
    res.writeHead(200, { 'content-type': MIME[extname(served)] ?? 'application/octet-stream' });
    res.end(readFileSync(served));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}/`;
}, 180_000);

afterAll(async () => {
  await new Promise<void>((resolve) => { if (server) server.close(() => resolve()); else resolve(); });
  if (out !== '') rmSync(out, { recursive: true, force: true });
});

describe('production manifest icons (F-07)', () => {
  it('index.html links a manifest that exists in the build output', () => {
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    const href = /<link rel="manifest" href="([^"]+)"/u.exec(html)?.[1];
    expect(href).toBeDefined();
    expect(existsSync(join(out, ...posix.normalize(href!).split('/')))).toBe(true);
  });

  it('every icon of every built manifest resolves to a real file inside dist', () => {
    const manifests = walk(out).filter((file) => file.endsWith('.webmanifest'));
    expect(manifests.length).toBeGreaterThanOrEqual(1);
    for (const manifest of manifests) {
      const where = relative(out, manifest).split(sep).join('/');
      const icons = (JSON.parse(readFileSync(manifest, 'utf8')) as { icons?: { src: string }[] }).icons ?? [];
      expect(icons.length, where).toBeGreaterThan(0);
      for (const icon of icons) {
        const resolved = new URL(icon.src, `http://x/${where}`).pathname.slice(1);
        expect(existsSync(join(out, ...resolved.split('/'))), `${where}: ${icon.src} -> /${resolved}`).toBe(true);
      }
    }
  });

  it('every icon is served as an image (not the HTML fallback)', async () => {
    const manifests = walk(out).filter((file) => file.endsWith('.webmanifest'));
    for (const manifest of manifests) {
      const where = relative(out, manifest).split(sep).join('/');
      const icons = (JSON.parse(readFileSync(manifest, 'utf8')) as { icons: { src: string; type?: string }[] }).icons;
      for (const icon of icons) {
        const url = new URL(icon.src, new URL(where, base)).href;
        const response = await request(url);
        expect(response.status, url).toBe(200);
        expect(response.type, url).toMatch(/^image\//u);
        const head = response.body.subarray(0, 64).toString('latin1');
        expect(/^\s*(<\?xml|<svg)/u.test(head) || response.body.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', url).toBe(true);
        expect(head.toLowerCase()).not.toContain('<!doctype html');
        if (icon.type !== undefined) expect(response.type.startsWith(icon.type), `${url}: declared ${icon.type}`).toBe(true);
      }
    }
  });

  it('the service-worker precache is still the shell only, with the same seven entries', () => {
    const urls = precacheUrls(readFileSync(join(out, 'service-worker.js'), 'utf8'));
    expect(precacheProblems(urls)).toEqual([]);
    expect(urls).toHaveLength(7);
    const generic = urls.map((url) => url.replace(/-[A-Za-z0-9_]{8}\./u, '-<hash>.')).sort();
    expect(generic).toEqual(['assets/icon-<hash>.svg', 'assets/index-<hash>.css', 'assets/index-<hash>.js', 'assets/manifest-<hash>.webmanifest', 'icons/icon.svg', 'index.html', 'manifest.webmanifest']);
    expect(urls.filter((url) => url.startsWith('data/') || url.endsWith('.pdf') || url.endsWith('.png'))).toEqual([]);
  });
});
