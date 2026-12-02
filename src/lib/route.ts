export type Route =
  | { readonly name: 'home' }
  | { readonly name: 'product'; readonly productId: string; readonly source: 'SEARCH' | 'QR'; readonly via: string | null }
  | { readonly name: 'reader'; readonly productId: string; readonly labelFileId: string };

function decode(value: string | undefined): string {
  if (value === undefined) return '';
  try { return decodeURIComponent(value); } catch { return value; }
}

export function parseRoute(hash: string): Route {
  const [path = '', query = ''] = hash.replace(/^#\/?/u, '').split('?');
  const [name, a, b] = path.split('/');
  if (name === 'p' && a !== undefined) {
    const params = new URLSearchParams(query);
    const via = params.get('via');  // the registration number the user searched, when it is not the product's own number
    return { name: 'product', productId: decode(a), source: params.get('qr') === '1' ? 'QR' : 'SEARCH',
      via: via !== null && /^\d{1,6}-\d{1,5}(-\d{1,6})?$/u.test(via) ? via : null };
  }
  if (name === 'r' && a !== undefined && b !== undefined) return { name: 'reader', productId: decode(a), labelFileId: decode(b) };
  return { name: 'home' };
}

export const productUrl = (productId: string, via?: string): string =>
  `#/p/${encodeURIComponent(productId)}${via !== undefined && via !== productId ? `?via=${encodeURIComponent(via)}` : ''}`;
export const readerUrl = (productId: string, labelFileId: string): string => `#/r/${encodeURIComponent(productId)}/${encodeURIComponent(labelFileId)}`;
