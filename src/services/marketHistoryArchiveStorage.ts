import { logSafeDiagnostic } from './safeDiagnostics';
import { getActivePortfolioStorageScope } from './portfolioStorageContext';
import {
  isMarketHistoryArchiveEntryList,
  type MarketHistoryArchiveEntry
} from './marketHistoryArchive';

const DATABASE_NAME = 'portfolio-terminal-market-history';
const DATABASE_VERSION = 1;
const OBJECT_STORE = 'series';
const RECORD_KEY = 'daily-series-v1';
const OPERATION_TIMEOUT_MS = 20_000;

function scopedDatabaseName(scope: string): string {
  return scope === 'legacy' ? DATABASE_NAME : DATABASE_NAME + '::' + encodeURIComponent(scope);
}

function openDatabase(scope: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable.'));
      return;
    }
    const request = indexedDB.open(scopedDatabaseName(scope), DATABASE_VERSION);
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Opening the market history archive timed out.'));
    }, OPERATION_TIMEOUT_MS);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(OBJECT_STORE)) {
        request.result.createObjectStore(OBJECT_STORE);
      }
    };
    request.onsuccess = () => {
      if (settled) {
        request.result.close();
        return;
      }
      settled = true;
      clearTimeout(timeout);
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(request.error || new Error('Could not open market history archive storage.'));
    };
    request.onblocked = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(new Error('Market history archive storage is blocked by another tab.'));
    };
  });
}

export async function loadMarketHistoryArchive(
  scope = getActivePortfolioStorageScope()
): Promise<MarketHistoryArchiveEntry[]> {
  const db = await openDatabase(scope);
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(OBJECT_STORE, 'readonly');
      const request = transaction.objectStore(OBJECT_STORE).get(RECORD_KEY);
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Reading market history archive timed out.'));
      }, OPERATION_TIMEOUT_MS);
      request.onsuccess = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        const value: unknown = request.result;
        if (value === undefined) {
          resolve([]);
          return;
        }
        if (!isMarketHistoryArchiveEntryList(value)) {
          reject(new Error('The saved market history archive is malformed.'));
          return;
        }
        resolve(value);
      };
      request.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(request.error || new Error('Could not read market history archive.'));
      };
      transaction.onabort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(transaction.error || new Error('Market history archive read was aborted.'));
      };
    });
  } finally {
    db.close();
  }
}

export async function saveMarketHistoryArchive(
  entries: readonly MarketHistoryArchiveEntry[],
  scope = getActivePortfolioStorageScope()
): Promise<boolean> {
  if (!isMarketHistoryArchiveEntryList(entries)) {
    throw new TypeError('Refusing to persist an invalid market history archive.');
  }
  const db = await openDatabase(scope);
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(OBJECT_STORE, 'readwrite');
      const store = transaction.objectStore(OBJECT_STORE);
      const timeout = setTimeout(() => {
        try { transaction.abort(); } catch { /* The transaction may already be inactive. */ }
        reject(new Error('Writing market history archive timed out.'));
      }, OPERATION_TIMEOUT_MS);
      transaction.oncomplete = () => {
        clearTimeout(timeout);
        resolve();
      };
      transaction.onerror = () => {
        clearTimeout(timeout);
        reject(transaction.error || new Error('Market history archive write failed.'));
      };
      transaction.onabort = () => {
        clearTimeout(timeout);
        reject(transaction.error || new Error('Market history archive write was aborted.'));
      };
      store.put(entries, RECORD_KEY);
    });
    return true;
  } catch (error) {
    logSafeDiagnostic('warn', 'market-history-archive', error);
    throw error;
  } finally {
    db.close();
  }
}
