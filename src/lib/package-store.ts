import { type DBSchema, type IDBPDatabase, openDB } from 'idb';
import type { CatalogIndex, QueueItem, SavedDocument, SavedEvidenceAsset, SavedPackage } from '../types';
import { sha256Hex } from './canonical';
import { validatePackage } from './package';

interface MetaRecord {
  readonly key: string;
  readonly value: unknown;
}

interface WorkerDb extends DBSchema {
  packages: { key: string; value: SavedPackage };
  documents: { key: string; value: SavedDocument };
  catalog: { key: string; value: { readonly key: string; readonly index: CatalogIndex; readonly fetchedAt: string } };
  queue: { key: string; value: QueueItem };
  meta: { key: string; value: MetaRecord };
  evidence: { key: string; value: SavedEvidenceAsset; indexes: { byPackage: string } };
}

export const evidenceKey = (packageKeyValue: string, path: string): string => `${packageKeyValue}#${path}`;

export type StoredRead =
  | { readonly ok: true; readonly saved: SavedPackage; readonly document: SavedDocument }
  | { readonly ok: false; readonly reason: 'NOT_SAVED' | 'PACKAGE_INTEGRITY' | 'DOCUMENT_INTEGRITY'; readonly problems: readonly string[] };

export const packageKey = (productId: string, labelFileId: string): string => `${productId}/${labelFileId}`;

export class PackageStore {
  readonly #db: IDBPDatabase<WorkerDb>;

  private constructor(database: IDBPDatabase<WorkerDb>) {
    this.#db = database;
  }

  static async open(name = 'etiqueta-viva'): Promise<PackageStore> {
    const database = await openDB<WorkerDb>(name, 2, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          db.createObjectStore('packages', { keyPath: 'key' });
          db.createObjectStore('documents', { keyPath: 'key' });
          db.createObjectStore('catalog', { keyPath: 'key' });
          db.createObjectStore('queue', { keyPath: 'key' });
          db.createObjectStore('meta', { keyPath: 'key' });
        }
        if (oldVersion < 2) db.createObjectStore('evidence', { keyPath: 'key' }).createIndex('byPackage', 'packageKey');
      },
    });
    return new PackageStore(database);
  }

  async saveVerified(saved: SavedPackage, document: SavedDocument, evidence: readonly SavedEvidenceAsset[] = []): Promise<void> {
    if (saved.key !== document.key || saved.labelFileId !== document.labelFileId || saved.documentBytes !== document.bytes) {
      throw new Error('package/document identity mismatch');
    }
    const expected = new Map<string, string>();
    for (const statement of saved.body.statements) {
      const ev = statement.evidence;
      if (ev === undefined) continue;
      if (ev.pageImagePath !== null && ev.pageImageSha256 !== null) expected.set(ev.pageImagePath, ev.pageImageSha256);
      if (ev.cropPath !== null && ev.cropSha256 !== null) expected.set(ev.cropPath, ev.cropSha256);
    }
    if (evidence.length !== expected.size) throw new Error('evidence asset set does not match the package');
    for (const asset of evidence) {
      if (asset.packageKey !== saved.key || asset.key !== evidenceKey(saved.key, asset.path) || expected.get(asset.path) !== asset.sha256
          || await sha256Hex(await asset.blob.arrayBuffer()) !== asset.sha256) throw new Error(`evidence integrity mismatch: ${asset.path}`);
    }
    const parsed = await validatePackage(saved.body);
    if (!parsed.ok) throw new Error(`package integrity: ${parsed.problems.join('; ')}`);
    if (parsed.package.contentHash !== saved.contentHash) throw new Error('saved content hash mismatch');
    if (await sha256Hex(await document.blob.arrayBuffer()) !== document.sha256) throw new Error('document integrity mismatch');
    if (parsed.package.label.documentSha256 !== undefined && parsed.package.label.documentSha256 !== document.sha256) {
      throw new Error('package refers to a different source document');
    }
    const transaction = this.#db.transaction(['packages', 'documents', 'queue', 'evidence'], 'readwrite');
    const evidenceStore = transaction.objectStore('evidence');
    const stale = await evidenceStore.index('byPackage').getAllKeys(saved.key);
    await Promise.all([
      transaction.objectStore('packages').put(saved),
      transaction.objectStore('documents').put(document),
      transaction.objectStore('queue').delete(saved.key),
      ...stale.map((key) => evidenceStore.delete(key)),
      ...evidence.map((asset) => evidenceStore.put(asset)),
      transaction.done,
    ]);
  }

  /** One evidence image, re-verified against the SHA-256 recorded in the package. Null when missing or altered. */
  async readEvidence(packageKeyValue: string, path: string, sha256: string): Promise<Blob | null> {
    const asset = await this.#db.get('evidence', evidenceKey(packageKeyValue, path));
    if (asset === undefined || asset.sha256 !== sha256) return null;
    return await sha256Hex(await asset.blob.arrayBuffer()) === sha256 ? asset.blob : null;
  }

  async readVerified(key: string): Promise<StoredRead> {
    const transaction = this.#db.transaction(['packages', 'documents'], 'readonly');
    const [saved, document] = await Promise.all([
      transaction.objectStore('packages').get(key),
      transaction.objectStore('documents').get(key),
      transaction.done,
    ]);
    if (saved === undefined || document === undefined) return { ok: false, reason: 'NOT_SAVED', problems: [] };
    const parsed = await validatePackage(saved.body);
    if (!parsed.ok || parsed.package.contentHash !== saved.contentHash) {
      return { ok: false, reason: 'PACKAGE_INTEGRITY', problems: parsed.ok ? ['saved content hash mismatch'] : parsed.problems };
    }
    const actual = await sha256Hex(await document.blob.arrayBuffer());
    if (actual !== document.sha256 || (parsed.package.label.documentSha256 !== undefined && actual !== parsed.package.label.documentSha256)) {
      return { ok: false, reason: 'DOCUMENT_INTEGRITY', problems: ['source document hash mismatch'] };
    }
    return { ok: true, saved: { ...saved, body: parsed.package }, document };
  }

  async list(): Promise<readonly SavedPackage[]> {
    return this.#db.getAll('packages');
  }

  async remove(key: string): Promise<void> {
    const transaction = this.#db.transaction(['packages', 'documents', 'queue', 'evidence'], 'readwrite');
    const evidenceStore = transaction.objectStore('evidence');
    const assets = await evidenceStore.index('byPackage').getAllKeys(key);
    await Promise.all([
      transaction.objectStore('packages').delete(key),
      transaction.objectStore('documents').delete(key),
      transaction.objectStore('queue').delete(key),
      ...assets.map((assetKey) => evidenceStore.delete(assetKey)),
      transaction.done,
    ]);
  }

  async setCatalog(index: CatalogIndex, fetchedAt: string): Promise<void> {
    await this.#db.put('catalog', { key: 'current', index, fetchedAt });
  }

  async getCatalog(): Promise<{ readonly index: CatalogIndex; readonly fetchedAt: string } | null> {
    const value = await this.#db.get('catalog', 'current');
    return value === undefined ? null : { index: value.index, fetchedAt: value.fetchedAt };
  }

  async enqueue(item: QueueItem): Promise<void> {
    await this.#db.put('queue', item);
  }

  async queued(): Promise<readonly QueueItem[]> {
    return this.#db.getAll('queue');
  }

  /** Cancel one pending download. Nothing else (saved packages, evidence) is touched. */
  async dequeue(key: string): Promise<void> {
    await this.#db.delete('queue', key);
  }

  async putMeta(key: string, value: unknown): Promise<void> {
    await this.#db.put('meta', { key, value });
  }

  async getMeta(key: string): Promise<unknown> {
    return (await this.#db.get('meta', key))?.value;
  }

  async close(): Promise<void> {
    this.#db.close();
  }
}
