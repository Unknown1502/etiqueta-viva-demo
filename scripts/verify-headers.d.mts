/** Type declarations for verify-headers.mjs (tests import it; the post-deploy check runs it). */
export function headerProblems(get: (name: string) => string | null): string[];
