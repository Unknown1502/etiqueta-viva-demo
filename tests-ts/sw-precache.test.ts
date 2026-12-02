import { describe, expect, it } from 'vitest';
import { legacyWorkerProblems, precacheProblems, precacheUrls } from '../scripts/verify-precache.mjs';

// DEC-026: the service-worker precache holds the application shell only.
const SHELL = ['manifest.webmanifest', 'index.html', 'icons/icon.svg', 'assets/manifest-8PI2zWMA.webmanifest', 'assets/index-CsGof7M2.css',
  'assets/index-BW15IKaI.js', 'assets/icon-DXPCgOBl.svg'];

// The manifest injected by the build before N1 (copied from dist/service-worker.js on 2026-11-27).
const PRE_N1_MANIFEST = '[{"revision":"85f7711ec25f9e89af3487eb317079ab","url":"manifest.webmanifest"},{"revision":"a817781b8aed51e8ae67c9d6143f1e0d","url":"index.html"},'
  + '{"revision":"579aff25496751e9bef3ccf36eab5615","url":"icons/icon.svg"},{"revision":"74c27c03114356ce65dfcc39b34b56e8","url":"data/index.json"},'
  + '{"revision":"5265c2eaec87063f935d63093e64e71c","url":"data/packages/087290-00035-20220824/1e6910dc40eb9c1732f7182ac535f35e60ccb12807846f8d06214cd95ade9c8c.json"},'
  + '{"revision":"a53b352f4c0e757faf707a0456dd4954","url":"data/packages/061842-00055-20250729/7c0dbe3ccb3d2eb874cd2a4572f2b18fae0492aa754111611e980816b7609d19.json"},'
  + '{"revision":null,"url":"assets/manifest-8PI2zWMA.webmanifest"},{"revision":null,"url":"assets/index-CsGof7M2.css"},'
  + '{"revision":null,"url":"assets/index-BW15IKaI.js"},{"revision":null,"url":"assets/icon-DXPCgOBl.svg"}]';

describe('service-worker precache policy (shell only)', () => {
  it('accepts a shell-only manifest', () => {
    expect(precacheProblems(SHELL)).toEqual([]);
  });

  it('rejects product packages, the catalog index, label PDFs and statement crops', () => {
    for (const entry of ['data/packages/087290-00035-20220824/abc.json', 'data/index.json', 'data/labels/087290-00035-20220824.pdf',
      './data/crops/p42-T1-R02.png', '/data/packages/x.json']) {
      expect(precacheProblems([...SHELL, entry])).toEqual([expect.stringContaining('product data in precache')]);
    }
  });

  it('rejects any PDF and any file outside the shell allow-list', () => {
    expect(precacheProblems([...SHELL, 'labels/061842-00055-20250729.pdf'])).toEqual([expect.stringContaining('PDF in precache')]);
    expect(precacheProblems([...SHELL, 'docs/LABEL.PDF'])).toEqual([expect.stringContaining('PDF in precache')]);
    expect(precacheProblems([...SHELL, 'packages/x.json'])).toEqual([expect.stringContaining('not an application-shell file')]);
  });

  it('rejects an empty manifest and a manifest without index.html', () => {
    expect(precacheProblems([])).toEqual([expect.stringContaining('no precache entries')]);
    expect(precacheProblems(SHELL.filter((url) => url !== 'index.html'))).toEqual([expect.stringContaining('index.html is missing')]);
  });

  it('parses injected entries in JSON and minified form, in either key order', () => {
    const source = 'a=[{"revision":"r1","url":"index.html"},{"revision":null,"url":"assets/a.js"}];b=[{url:"icons/icon.svg",revision:"r2"}];c={cacheKey:i.href,url:i.href}';
    expect(precacheUrls(source)).toEqual(['index.html', 'assets/a.js', 'icons/icon.svg']);
  });

  it('fails if the legacy app/sw.js, or a registration of it, reaches the build', () => {
    const shipped = [{ path: 'index.html', text: '<script type="module" src="./assets/index-x.js"></script>' },
      { path: 'assets/index-x.js', text: 'navigator.serviceWorker.register("./service-worker.js",{scope:"./"})' },
      { path: 'service-worker.js', text: 'precacheAndRoute([])' }];
    expect(legacyWorkerProblems(shipped)).toEqual([]);
    expect(legacyWorkerProblems([...shipped, { path: 'sw.js', text: '' }])).toEqual([expect.stringContaining('legacy service worker file')]);
    expect(legacyWorkerProblems([...shipped, { path: 'assets/old.js', text: "navigator.serviceWorker.register('sw.js')" }]))
      .toEqual([expect.stringContaining('reference to the legacy service worker')]);
  });

  it('flags the package and catalog entries that the pre-N1 build precached', () => {
    const urls = precacheUrls(PRE_N1_MANIFEST);
    expect(urls).toHaveLength(10);
    const problems = precacheProblems(urls);
    expect(problems).toHaveLength(3);
    expect(problems.filter((problem) => problem.includes('data/packages/'))).toHaveLength(2);
    expect(problems.some((problem) => problem.includes('data/index.json'))).toBe(true);
  });
});
