import { createHash } from 'node:crypto';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import preact from '@preact/preset-vite';
import { VitePWA } from 'vite-plugin-pwa';

/**
 * F-07 and F-17: Vite moves the manifest linked from index.html to assets/manifest-<hash>.webmanifest, one directory below the site root.
 * Every URL inside it that is RELATIVE (the icon paths, start_url, scope) is resolved against that file's location, so before this plugin
 * "icons/icon.svg" pointed to /assets/icons/icon.svg and start_url "./index.html" / scope "./" pointed into /assets/. The emitted copy gets those
 * relative URLs moved up one level ("../icons/icon.svg", "../index.html", "../"), which is correct at the site root and at any sub-path because the
 * application is built with `base: './'` and registers its service worker with the relative scope './'. Absolute paths and URLs are left alone.
 *
 * Cache identity: Vite names the asset from the SOURCE bytes, but the file is rewritten here, so its name would no longer describe its contents
 * (an immutable URL that keeps serving stale contents). The file is therefore renamed to manifest-<identity>.webmanifest, where identity is the
 * first 8 base64url characters of the SHA-256 of the FINAL contents, and the reference in the emitted index.html is updated. The workbox precache
 * is generated after this step from the files on disk, so it lists the final name.
 *
 * The shared source manifest (app/manifest.webmanifest), its public/ copy and the employer-site copy are not modified.
 */
function manifestPaths(): Plugin {
  const up = (value: string): string => (/^([a-z][a-z0-9+.-]*:|\/)/iu.test(value) ? value : `../${value.replace(/^\.\//u, '')}`);
  return {
    name: 'ev-manifest-paths',
    apply: 'build',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const html = bundle['index.html'];
        for (const [fileName, item] of Object.entries(bundle)) {
          if (item.type !== 'asset' || !fileName.startsWith('assets/') || !fileName.endsWith('.webmanifest')) continue;
          const manifest = JSON.parse(String(item.source)) as { icons?: { src: string }[]; start_url?: string; scope?: string };
          if (Array.isArray(manifest.icons)) manifest.icons = manifest.icons.map((icon) => ({ ...icon, src: up(icon.src) }));
          if (typeof manifest.start_url === 'string') manifest.start_url = up(manifest.start_url);
          if (typeof manifest.scope === 'string') manifest.scope = up(manifest.scope);
          const source = `${JSON.stringify(manifest, null, 2)}
`;
          const identity = createHash('sha256').update(source).digest('base64url').slice(0, 8);
          const finalName = fileName.replace(/-[A-Za-z0-9_-]{8}(\.webmanifest)$/u, `-${identity}$1`);
          delete bundle[fileName];
          this.emitFile({ type: 'asset', fileName: finalName, source });
          if (html !== undefined && html.type === 'asset') html.source = String(html.source).split(fileName).join(finalName);
        }
      },
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [
    preact(),
    manifestPaths(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'service-worker.ts',
      injectRegister: false,
      manifest: false,
      // Application shell only (DEC-026). Nothing under data/** (catalog index, product packages, label PDFs, crops) is precached;
      // scripts/verify-precache.mjs fails the build if the injected manifest contains anything outside the shell allow-list.
      injectManifest: { globPatterns: ['**/*.{html,js,css,svg,webmanifest}'], globIgnores: ['**/node_modules/**/*', 'data/**'] },
    }),
  ],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: true, target: 'es2022' },
  test: {
    environment: 'jsdom',
    include: ['tests-ts/**/*.test.ts', 'tests-ts/**/*.test.tsx'],
    setupFiles: ['tests-ts/setup.ts'],
    restoreMocks: true,
  },
});
