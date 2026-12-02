/** Type declarations for verify-precache.mjs (tests import it; the build runs it). */
export function precacheUrls(swSource: string): string[];
export function precacheProblems(urls: readonly string[]): string[];
export function legacyWorkerProblems(files: readonly { readonly path: string; readonly text: string }[]): string[];
