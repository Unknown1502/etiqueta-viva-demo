/** Type declarations for verify-dist.mjs (tests import it; the build runs it). */
export const MAX_RULES: number;
export const MAX_LINE: number;
export function parseHeaders(text: string): { rules: { pattern: string; headers: { name: string; value: string | null }[] }[]; problems: string[] };
export function distProblems(input: { files: string[]; headersText: string | null; indexHtml: string | null; publicHeadersText: string | null }): string[];
