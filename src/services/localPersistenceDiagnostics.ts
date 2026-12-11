import {
  STORAGE_KEY_STATE,
  STORAGE_KEY_STATE_RECOVERY,
  STORAGE_KEY_CLOSED_HISTORY,
  STORAGE_KEY_CLOSED_HISTORY_RECOVERY,
  STORAGE_KEY_LEGACY_STATE,
  HISTORY_OBJECT_STORE,
  HISTORY_RECORD_KEY,
  HISTORY_RECORD_RECOVERY_KEY,
  PORTFOLIO_STATE_RECORD_KEY,
  PORTFOLIO_STATE_RECOVERY_RECORD_KEY,
  buildScopedStorageKey,
  buildScopedHistoryDatabaseName
} from './portfolioStorageNamespace';
import { decodePortfolioStateSnapshotJson } from './portfolioStateStorageCodec.js';

export type LocalPersistenceRecordStatus = 'present' | 'missing' | 'unreadable' | 'unavailable';
export type LocalPersistenceIndexedDbStatus = 'available' | 'not_initialized' | 'unsupported' | 'error';

export interface LocalPersistenceDiagnostics {
  /** Presence/readability only; no portfolio values or record contents are returned. */
  portfolioSnapshot: LocalPersistenceRecordStatus;
  portfolioRecovery: LocalPersistenceRecordStatus;
  closedHistory: LocalPersistenceRecordStatus;
  closedHistoryRecovery: LocalPersistenceRecordStatus;
  indexedDbStatus: LocalPersistenceIndexedDbStatus;
  checkedAt: number;
}

interface IndexedDbPersistencePresence {
  portfolioSnapshot: boolean;
  portfolioRecovery: boolean;
  closedHistory: boolean;
  closedHistoryRecovery: boolean;
}

interface IndexedDbPersistenceInspection extends IndexedDbPersistencePresence {
  status: 'available' | 'not_initialized';
}

const INDEXED_DB_DIAGNOSTICS_TIMEOUT_MS = 2_000;

function diagnosticsTimeout(message: string): Error {
  const error = new Error(message);
  error.name = 'TimeoutError';
  return error;
}

function getBrowserStorage(): Storage | null {
  return typeof localStorage !== 'undefined' && localStorage ? localStorage : null;
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function normalizeHistorySnapshot(value: unknown): { brokerExecutedTrades: unknown[]; cashflows: unknown[] } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (!Array.isArray(candidate.brokerExecutedTrades) && !Array.isArray(candidate.cashflows)) return null;
  return {
    brokerExecutedTrades: Array.isArray(candidate.brokerExecutedTrades) ? candidate.brokerExecutedTrades : [],
    cashflows: Array.isArray(candidate.cashflows) ? candidate.cashflows : []
  };
}

function readPortfolioSnapshotSilently(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(decodePortfolioStateSnapshotJson(raw));
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function readHistorySnapshotSilently(raw: string | null): { brokerExecutedTrades: unknown[]; cashflows: unknown[] } | null {
  if (raw === null) return null;
  try {
    return normalizeHistorySnapshot(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Inspect only the existence of this workspace's IndexedDB records.
 * If the database has not been created, abort the version-change transaction
 * rather than creating an empty database just because diagnostics were opened.
 */
async function openExistingHistoryDatabaseForDiagnostics(scope: string): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return null;

  const factory = indexedDB;
  const databaseName = buildScopedHistoryDatabaseName(scope);

  return await new Promise<IDBDatabase | null>((resolve, reject) => {
    // Omitting the version opens an existing database at its current version.
    // A first-time open fires onupgradeneeded, where the transaction is aborted.
    const request = factory.open(databaseName);
    let settled = false;
    let createdForInspection = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(diagnosticsTimeout('Inspecting local persistence timed out.'));
    }, INDEXED_DB_DIAGNOSTICS_TIMEOUT_MS);

    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };

    request.onupgradeneeded = () => {
      createdForInspection = true;
      try {
        request.transaction?.abort();
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error('Could not inspect local persistence.')));
      }
    };
    request.onsuccess = () => {
      // The open request may complete after the diagnostic deadline. Close a
      // late connection instead of retaining a database handle after timeout.
      if (settled) {
        request.result.close();
        return;
      }
      if (createdForInspection) {
        request.result.close();
        finish(() => resolve(null));
        return;
      }
      request.result.onversionchange = () => request.result.close();
      finish(() => resolve(request.result));
    };
    request.onerror = () => {
      if (createdForInspection && request.error?.name === 'AbortError') {
        finish(() => resolve(null));
        return;
      }
      finish(() => reject(request.error || new Error('Could not open local persistence for inspection.')));
    };
    request.onblocked = () => finish(() => reject(new Error('Local persistence inspection was blocked by another tab.')));
  });
}

async function inspectIndexedDbPersistence(scope: string): Promise<IndexedDbPersistenceInspection> {
  const database = await openExistingHistoryDatabaseForDiagnostics(scope);
  if (!database) {
    return {
      status: 'not_initialized',
      portfolioSnapshot: false,
      portfolioRecovery: false,
      closedHistory: false,
      closedHistoryRecovery: false
    };
  }

  try {
    const presence = await new Promise<IndexedDbPersistencePresence>((resolve, reject) => {
      const transaction = database.transaction(HISTORY_OBJECT_STORE, 'readonly');
      const store = transaction.objectStore(HISTORY_OBJECT_STORE);
      const result: IndexedDbPersistencePresence = {
        portfolioSnapshot: false,
        portfolioRecovery: false,
        closedHistory: false,
        closedHistoryRecovery: false
      };
      let failure: Error | null = null;
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        try { transaction.abort(); } catch { /* The transaction may already be inactive. */ }
        finish(diagnosticsTimeout('Reading local persistence status timed out.'));
      }, INDEXED_DB_DIAGNOSTICS_TIMEOUT_MS);
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve(result);
      };

      const records: Array<[keyof IndexedDbPersistencePresence, string]> = [
        ['portfolioSnapshot', PORTFOLIO_STATE_RECORD_KEY],
        ['portfolioRecovery', PORTFOLIO_STATE_RECOVERY_RECORD_KEY],
        ['closedHistory', HISTORY_RECORD_KEY],
        ['closedHistoryRecovery', HISTORY_RECORD_RECOVERY_KEY]
      ];
      for (const [field, key] of records) {
        const request = store.getKey(key);
        request.onsuccess = () => { result[field] = request.result !== undefined; };
        request.onerror = () => {
          failure = request.error || new Error('Could not inspect a local persistence record.');
        };
      }

      transaction.oncomplete = () => finish(failure || undefined);
      transaction.onerror = () => {
        failure = transaction.error || failure || new Error('Local persistence inspection failed.');
      };
      transaction.onabort = () => finish(failure || transaction.error || new Error('Local persistence inspection was aborted.'));
    });

    return { status: 'available', ...presence };
  } finally {
    database.close();
  }
}

/**
 * Reports record presence in an explicit account-scoped browser workspace.
 * It does not repair, delete, rewrite, or return stored financial data.
 */
export async function getLocalPersistenceDiagnostics(
  scope: string,
  getCurrentScope: () => string
): Promise<LocalPersistenceDiagnostics> {
  let localStorageReadable = false;
  let localPortfolioSnapshot: LocalPersistenceRecordStatus = 'unavailable';
  let localPortfolioRecovery: LocalPersistenceRecordStatus = 'unavailable';
  let localClosedHistory: LocalPersistenceRecordStatus = 'unavailable';
  let localClosedHistoryRecovery: LocalPersistenceRecordStatus = 'unavailable';

  try {
    const storage = getBrowserStorage();
    if (storage) {
      localStorageReadable = true;
      const currentRaw = storage.getItem(buildScopedStorageKey(STORAGE_KEY_STATE, scope));
      const legacyRaw = storage.getItem(buildScopedStorageKey(STORAGE_KEY_LEGACY_STATE, scope));
      const currentSnapshot = readPortfolioSnapshotSilently(currentRaw);
      const legacySnapshot = parseJsonRecord(legacyRaw);

      if (currentSnapshot || legacySnapshot) {
        localPortfolioSnapshot = 'present';
      } else if (currentRaw !== null || legacyRaw !== null) {
        localPortfolioSnapshot = 'unreadable';
      } else {
        localPortfolioSnapshot = 'missing';
      }

      const recoveryRaw = storage.getItem(buildScopedStorageKey(STORAGE_KEY_STATE_RECOVERY, scope));
      if (readPortfolioSnapshotSilently(recoveryRaw)) {
        localPortfolioRecovery = 'present';
      } else if (recoveryRaw !== null) {
        localPortfolioRecovery = 'unreadable';
      } else {
        localPortfolioRecovery = 'missing';
      }

      const historyRaw = storage.getItem(buildScopedStorageKey(STORAGE_KEY_CLOSED_HISTORY, scope));
      if (readHistorySnapshotSilently(historyRaw)) {
        localClosedHistory = 'present';
      } else if (historyRaw !== null) {
        localClosedHistory = 'unreadable';
      } else if ([currentSnapshot, legacySnapshot]
        .some((snapshot) => normalizeHistorySnapshot(snapshot) !== null)) {
        localClosedHistory = 'present';
      } else {
        localClosedHistory = 'missing';
      }

      const historyRecoveryRaw = storage.getItem(buildScopedStorageKey(STORAGE_KEY_CLOSED_HISTORY_RECOVERY, scope));
      localClosedHistoryRecovery = readHistorySnapshotSilently(historyRecoveryRaw)
        ? 'present'
        : historyRecoveryRaw !== null ? 'unreadable' : 'missing';
    }
  } catch {
    localStorageReadable = false;
    localPortfolioSnapshot = 'unavailable';
    localPortfolioRecovery = 'unavailable';
    localClosedHistory = 'unavailable';
    localClosedHistoryRecovery = 'unavailable';
  }

  let indexedDbStatus: LocalPersistenceIndexedDbStatus;
  let indexedDb: IndexedDbPersistenceInspection | null = null;
  if (typeof indexedDB === 'undefined') {
    indexedDbStatus = 'unsupported';
  } else {
    try {
      indexedDb = await inspectIndexedDbPersistence(scope);
      indexedDbStatus = indexedDb.status;
    } catch {
      indexedDbStatus = 'error';
    }
  }

  const indexedDbInspectable = indexedDbStatus === 'available' ||
    indexedDbStatus === 'not_initialized';
  const portfolioSnapshot: LocalPersistenceRecordStatus =
    localPortfolioSnapshot === 'present' || indexedDb?.portfolioSnapshot
      ? 'present'
      : localPortfolioSnapshot === 'unreadable'
        ? 'unreadable'
        : localStorageReadable && indexedDbInspectable
          ? 'missing'
          : 'unavailable';
  const portfolioRecovery: LocalPersistenceRecordStatus =
    localPortfolioRecovery === 'present' || indexedDb?.portfolioRecovery
      ? 'present'
      : localPortfolioRecovery === 'unreadable'
        ? 'unreadable'
        : localStorageReadable && indexedDbInspectable
          ? 'missing'
          : 'unavailable';
  const closedHistory: LocalPersistenceRecordStatus =
    localClosedHistory === 'present' || indexedDb?.closedHistory
      ? 'present'
      : localClosedHistory === 'unreadable'
        ? 'unreadable'
        : localStorageReadable && indexedDbInspectable
          ? 'missing'
          : 'unavailable';
  const closedHistoryRecovery: LocalPersistenceRecordStatus =
    localClosedHistoryRecovery === 'present' || indexedDb?.closedHistoryRecovery
      ? 'present'
      : localClosedHistoryRecovery === 'unreadable'
        ? 'unreadable'
        : localStorageReadable && indexedDbInspectable
          ? 'missing'
          : 'unavailable';

  // A workspace switch may occur while IndexedDB inspection is pending.
  // Never publish even status-only observations from the previous account.
  if (getCurrentScope() !== scope) {
    return {
      portfolioSnapshot: 'unavailable',
      portfolioRecovery: 'unavailable',
      closedHistory: 'unavailable',
      closedHistoryRecovery: 'unavailable',
      indexedDbStatus: 'error',
      checkedAt: Date.now()
    };
  }

  return {
    portfolioSnapshot,
    portfolioRecovery,
    closedHistory,
    closedHistoryRecovery,
    indexedDbStatus,
    checkedAt: Date.now()
  };
}
