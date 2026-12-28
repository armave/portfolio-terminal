import { logSafeDiagnostic } from './safeDiagnostics';
import { getActivePortfolioStorageScope } from './portfolioStorageContext';
import { decryptDeviceLocalPayload, encryptDeviceLocalPayload } from './credentialStorage';
import {
  isMarketHistoryArchiveEntryList,
  type MarketHistoryArchiveEntry
} from './marketHistoryArchive';

const DATABASE_NAME = 'portfolio-terminal-market-history';
const DATABASE_VERSION = 1;
const OBJECT_STORE = 'series';
const RECORD_KEY = 'daily-series-v1';
const OPERATION_TIMEOUT_MS = 20_000;

function encryptionContext(scope: string): string {
  return 'market-history-archive-v1:' + scope;
}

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
  let encrypted: unknown;
  try {
    encrypted = await new Promise<unknown>((resolve, reject) => {
      const transaction = db.transaction(OBJECT_STORE, 'readonly');
      const request = transaction.objectStore(OBJECT_STORE).get(RECORD_KEY);
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Reading market history archive timed out.'));
        try { transaction.abort(); } catch { /* The transaction may already be inactive. */ }
      }, OPERATION_TIMEOUT_MS);
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve(request.result);
      };
      request.onsuccess = () => finish();
      request.onerror = () => finish(request.error || new Error('Could not read market history archive.'));
      transaction.onerror = () => finish(transaction.error || new Error('Market history archive read failed.'));
      transaction.onabort = () => finish(transaction.error || new Error('Market history archive read was aborted.'));
    });
  } finally {
    db.close();
  }
  if (encrypted === undefined) return [];
  if (typeof encrypted !== 'string') {
    throw new Error('The saved market history archive is not an encrypted device payload.');
  }
  const plaintext = await decryptDeviceLocalPayload(encrypted, encryptionContext(scope));
  let value: unknown;
  try {
    value = JSON.parse(plaintext);
  } catch {
    throw new Error('The decrypted market history archive is malformed.');
  }
  if (!isMarketHistoryArchiveEntryList(value)) {
    throw new Error('The saved market history archive is malformed.');
  }
  return value;
}

export async function saveMarketHistoryArchive(
  entries: readonly MarketHistoryArchiveEntry[],
  scope = getActivePortfolioStorageScope()
): Promise<boolean> {
  if (!isMarketHistoryArchiveEntryList(entries)) {
    throw new TypeError('Refusing to persist an invalid market history archive.');
  }
  // Authenticate the currently saved row before replacing it. A missing or
  // damaged device key must not turn an unreadable last-known-good archive into
  // an empty/new-key save that silently destroys the only local recovery copy.
  await loadMarketHistoryArchive(scope);
  const encrypted = await encryptDeviceLocalPayload(JSON.stringify(entries), encryptionContext(scope));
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
      store.put(encrypted, RECORD_KEY);
    });
    return true;
  } catch (error) {
    logSafeDiagnostic('warn', 'market-history-archive', error);
    throw error;
  } finally {
    db.close();
  }
}
