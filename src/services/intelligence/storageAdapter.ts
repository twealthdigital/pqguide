import type { AcademicDocFormat, StorageObjectRef } from '../../core/types';

export interface DocumentBinaryPayload {
  key: string;
  dataUrl?: string;
  bytes?: Uint8Array;
  mimeType: string;
  sizeBytes: number;
  storedAt: string;
}

export interface DocumentStorageAdapter {
  readonly kind: 'indexeddb' | 'memory';
  /**
   * Stores a file. With `requireDurable`, the write must reach persistent
   * storage; if it cannot, this throws instead of quietly keeping a copy that
   * would disappear when the page is closed.
   */
  putBinary(payload: {
    folder: 'originals' | 'optimized' | 'diagrams';
    docId: string;
    fileName: string;
    mimeType: string;
    bytes?: Uint8Array;
    dataUrl?: string;
    requireDurable?: boolean;
  }): Promise<StorageObjectRef>;
  /** `bypassCache` reads from persistent storage only, for integrity checks. */
  getBinary(key: string, options?: { bypassCache?: boolean }): Promise<DocumentBinaryPayload | null>;
  deleteBinary(key: string): Promise<void>;
}

const DB_NAME = 'pqguide_doc_binaries_v1';
const STORE_NAME = 'blobs';
const memoryMap = new Map<string, DocumentBinaryPayload>();

function canUseIndexedDb(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.indexedDB !== 'undefined' &&
    typeof window.indexedDB.open === 'function'
  );
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'));
  });
}

class HybridDocumentStorageAdapter implements DocumentStorageAdapter {
  get kind(): 'indexeddb' | 'memory' {
    return canUseIndexedDb() ? 'indexeddb' : 'memory';
  }

  async putBinary(payload: {
    folder: 'originals' | 'optimized' | 'diagrams';
    docId: string;
    fileName: string;
    mimeType: string;
    bytes?: Uint8Array;
    dataUrl?: string;
    requireDurable?: boolean;
  }): Promise<StorageObjectRef> {
    const safeName = payload.fileName.replace(/[^\w.\-]+/g, '_').slice(0, 80) || 'file';
    const key = `${payload.folder}/${payload.docId}/${Date.now()}_${safeName}`;
    const sizeBytes =
      payload.bytes?.byteLength ??
      (payload.dataUrl ? Math.ceil((payload.dataUrl.length * 3) / 4) : 0);
    const storedAt = new Date().toISOString();

    const record: DocumentBinaryPayload = {
      key,
      dataUrl: payload.dataUrl,
      // Own copy, so nothing the caller does with its buffer later can change the stored file.
      bytes: payload.bytes ? payload.bytes.slice() : undefined,
      mimeType: payload.mimeType,
      sizeBytes,
      storedAt,
    };

    memoryMap.set(key, record);

    if (canUseIndexedDb()) {
      try {
        const db = await openDb();
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).put(record);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('Failed writing blob'));
        });
        db.close();
        return {
          adapter: 'indexeddb',
          key,
          sizeBytes,
          mimeType: payload.mimeType,
          storedAt,
        };
      } catch {
        if (payload.requireDurable) {
          memoryMap.delete(key);
          throw new Error(
            'The original file could not be saved on this device. Free some space or try another browser, then upload again.'
          );
        }
        // Without requireDurable the copy stays in memory for this session only.
      }
    } else if (payload.requireDurable) {
      memoryMap.delete(key);
      throw new Error(
        'This browser cannot keep files between visits, so the original could not be saved. Use a different browser.'
      );
    }

    return {
      adapter: 'memory',
      key,
      sizeBytes,
      mimeType: payload.mimeType,
      storedAt,
    };
  }

  async getBinary(
    key: string,
    options?: { bypassCache?: boolean }
  ): Promise<DocumentBinaryPayload | null> {
    const cached = options?.bypassCache ? undefined : memoryMap.get(key);
    if (cached) return cached;

    if (canUseIndexedDb()) {
      try {
        const db = await openDb();
        const found = await new Promise<DocumentBinaryPayload | null>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const req = tx.objectStore(STORE_NAME).get(key);
          req.onsuccess = () => resolve((req.result as DocumentBinaryPayload | undefined) ?? null);
          req.onerror = () => reject(req.error ?? new Error('Failed reading blob'));
        });
        db.close();
        if (found) {
          if (!options?.bypassCache) memoryMap.set(key, found);
          return found;
        }
      } catch {
        return null;
      }
    }

    return null;
  }

  async deleteBinary(key: string): Promise<void> {
    memoryMap.delete(key);
    if (canUseIndexedDb()) {
      try {
        const db = await openDb();
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).delete(key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('Failed deleting blob'));
        });
        db.close();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

export const documentStorageAdapter: DocumentStorageAdapter =
  new HybridDocumentStorageAdapter();

/**
 * In-memory per-session cache keyed by SHA-256 to avoid redundant OCR/extraction
 * when the same document is re-inspected or retried.
 */
export interface CachedExtractionEntry {
  sha256: string;
  detectedFormat: AcademicDocFormat;
  pageCount: number;
  extractedText: string;
  cachedAt: string;
}

const extractionCache = new Map<string, CachedExtractionEntry>();

export function getCachedExtractionByHash(sha256: string): CachedExtractionEntry | null {
  return extractionCache.get(sha256) ?? null;
}

export function setCachedExtractionByHash(entry: CachedExtractionEntry): void {
  if (extractionCache.size > 40) {
    const oldestKey = extractionCache.keys().next().value;
    if (oldestKey) extractionCache.delete(oldestKey);
  }
  extractionCache.set(entry.sha256, entry);
}

/**
 * Triggers a browser download of the retained original uploaded file (or preview fallback)
 * so School Admins and Super Admins can always inspect or compare against the original upload.
 */
export async function downloadOriginalDocumentFile(params: {
  originalFileRefKey?: string;
  originalFileName: string;
  mimeType?: string;
  fallbackPreviewUrl?: string;
}): Promise<boolean> {
  if (typeof document === 'undefined') return false;
  try {
    const stored = params.originalFileRefKey
      ? await documentStorageAdapter.getBinary(params.originalFileRefKey)
      : null;

    let downloadHref: string | undefined;
    let shouldRevoke = false;

    if (stored?.bytes && stored.bytes.byteLength > 0) {
      const copy = new Uint8Array(stored.bytes.byteLength);
      copy.set(stored.bytes);
      const blob = new Blob([copy.buffer], {
        type: stored.mimeType || params.mimeType || 'application/octet-stream',
      });
      downloadHref = URL.createObjectURL(blob);
      shouldRevoke = true;
    } else if (stored?.dataUrl) {
      downloadHref = stored.dataUrl;
    } else if (params.fallbackPreviewUrl) {
      downloadHref = params.fallbackPreviewUrl;
    }

    if (!downloadHref) return false;
    const anchor = document.createElement('a');
    anchor.href = downloadHref;
    anchor.download = params.originalFileName || 'document';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    if (shouldRevoke) {
      window.setTimeout(() => URL.revokeObjectURL(downloadHref!), 2000);
    }
    return true;
  } catch {
    return false;
  }
}

