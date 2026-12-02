// On-device storage. Two backends with one interface: MemoryStore (tests, private-mode fallback) and IdbStore (IndexedDB).
// IdbStore needs a real browser; it is exercised by the headless-browser check and by the device matrix, not by node --test.

export const keyOf = (productId, labelFileId) => `${productId}/${labelFileId}`;

export class MemoryStore {
  constructor({ quota = 50 * 1024 * 1024 } = {}) { this.pk = new Map(); this.meta = new Map(); this.quota = quota; this.kind = 'memory'; }
  async putPackage(rec) { this.pk.set(rec.key, structuredClone(rec)); }
  async getPackage(key) { const r = this.pk.get(key); return r ? structuredClone(r) : null; }
  async listPackages() { return [...this.pk.values()].map((r) => ({ key: r.key, productId: r.productId, labelFileId: r.labelFileId, contentHash: r.contentHash, savedAt: r.savedAt, bytes: r.bytes, name: r.name })); }
  async deletePackage(key) { this.pk.delete(key); }
  async putMeta(k, v) { this.meta.set(k, structuredClone(v)); }
  async getMeta(k) { return this.meta.has(k) ? structuredClone(this.meta.get(k)) : null; }
  async estimate() { const usage = [...this.pk.values()].reduce((n, r) => n + (r.bytes || 0), 0); return { quota: this.quota, usage }; }
  async persist() { return false; }
}

const DB = 'ev', VERSION = 1;

function wrap(req) { return new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); }); }
function done(tx) { return new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('transaction aborted')); }); }

export class IdbStore {
  constructor(idb = globalThis.indexedDB) { this.idb = idb; this.kind = 'indexeddb'; this._db = null; }
  async db() {
    if (this._db) return this._db;
    this._db = await new Promise((res, rej) => {
      const r = this.idb.open(DB, VERSION);
      r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('packages', { keyPath: 'key' }); d.createObjectStore('meta'); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return this._db;
  }
  async putPackage(rec) { const d = await this.db(); const tx = d.transaction('packages', 'readwrite'); tx.objectStore('packages').put(rec); await done(tx); }
  async getPackage(key) { const d = await this.db(); return (await wrap(d.transaction('packages').objectStore('packages').get(key))) || null; }
  async listPackages() {
    const d = await this.db();
    const all = await wrap(d.transaction('packages').objectStore('packages').getAll());
    return all.map((r) => ({ key: r.key, productId: r.productId, labelFileId: r.labelFileId, contentHash: r.contentHash, savedAt: r.savedAt, bytes: r.bytes, name: r.name }));
  }
  async deletePackage(key) { const d = await this.db(); const tx = d.transaction('packages', 'readwrite'); tx.objectStore('packages').delete(key); await done(tx); }
  async putMeta(k, v) { const d = await this.db(); const tx = d.transaction('meta', 'readwrite'); tx.objectStore('meta').put(v, k); await done(tx); }
  async getMeta(k) { const d = await this.db(); return (await wrap(d.transaction('meta').objectStore('meta').get(k))) ?? null; }
  async estimate() { return (navigator.storage && navigator.storage.estimate) ? navigator.storage.estimate() : { quota: 0, usage: 0 }; }
  async persist() { return (navigator.storage && navigator.storage.persist) ? navigator.storage.persist() : false; }
}

/** IndexedDB when it works; otherwise memory, and the caller is told so the UI can say "no se guardará". */
export async function openStore() {
  try {
    if (!globalThis.indexedDB) throw new Error('no indexedDB');
    const s = new IdbStore();
    await s.db();
    return s;
  } catch {
    return new MemoryStore();
  }
}
