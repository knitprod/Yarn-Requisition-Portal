import type { StockCombination } from '../types';

const DB_NAME = 'yarn_portal_cache_v1';
const DB_VERSION = 1;
const STORE_NAME = 'kv';

export interface CachedStockMeta {
  activeStockDate: string | null;
  includeAllDates: boolean;
  updatedAt: string;
  mode?: 'full' | 'orders_index';
  orders?: string[];
  counts?: string[];
  spinners?: string[];
  combinations: StockCombination[];
}

function openCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB cache'));
  });
}

function cacheKey(includeAllDates: boolean): string {
  return includeAllDates ? 'stock_combos_all' : 'stock_combos_active';
}

export async function readStockCache(includeAllDates: boolean): Promise<CachedStockMeta | null> {
  try {
    const db = await openCacheDb();
    return await new Promise<CachedStockMeta | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(cacheKey(includeAllDates));
      req.onsuccess = () => {
        const result = req.result as CachedStockMeta | undefined;
        resolve(result ?? null);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function writeStockCache(meta: CachedStockMeta): Promise<void> {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(meta, cacheKey(meta.includeAllDates));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal: in-memory state still works even if IndexedDB is blocked
  }
}

export async function clearStockCache(): Promise<void> {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal
  }
}
