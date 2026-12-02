// Hash router parsing. #/ (home), #/p/<productId>[?qr=1] (identity confirmation), #/r/<productId>/<labelFileId> (reader).
export function parseHash(hash) {
  const [path, query = ''] = String(hash || '').replace(/^#\/?/, '').split('?');
  const [route, a, b] = path.split('/').map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
  return { route, a, b, query: new URLSearchParams(query) };
}
