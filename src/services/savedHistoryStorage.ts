import { logSafeDiagnostic } from './safeDiagnostics';
import { STORAGE_KEY_STATE,STORAGE_KEY_LEGACY_STATE,STORAGE_KEY_CLOSED_HISTORY,STORAGE_KEY_CLOSED_HISTORY_RECOVERY,HISTORY_OBJECT_STORE,HISTORY_RECORD_KEY,HISTORY_RECORD_RECOVERY_KEY } from './portfolioStorageNamespace';
import { ClosedHistorySnapshot,activePortfolioStorageScope,getBrowserStorage,scopedStorageKey,historyStorageTimeout,normalizeHistorySnapshot,parsePortfolioStateSnapshot,openPortfolioStorageDatabase,INDEXED_DB_OPERATION_TIMEOUT_MS } from './portfolioStorageContext';
export type { ClosedHistorySnapshot } from './portfolioStorageContext';
const MAX_LOCAL_HISTORY_FALLBACK_CHARS=512*1024;
export const INDEXED_DB_HISTORY_WRITE_TIMEOUT_MS=20_000;
const STORAGE_KEY_TRADE_HISTORY_BASELINE='portfolio_tradenet_trade_history_baseline_v1',STORAGE_KEY_CASHFLOW_HISTORY_BASELINE='portfolio_tradenet_cashflow_history_baseline_v1',STORAGE_KEY_CASHFLOW_TRADE_CHECKPOINT='portfolio_tradenet_cashflow_trade_checkpoint_v1';
let lastPersistedHistory:ClosedHistorySnapshot|null=null,cachedHistory:ClosedHistorySnapshot|null=null,queuedHistorySnapshot:ClosedHistorySnapshot|null=null;
let historyWriteQueue:Promise<boolean>=Promise.resolve(true),historyStorageInitialized=false,historyStorageInitialization:Promise<void>|null=null;
const historyWriteQueuesByScope=new Map<string,Promise<boolean>>();
historyWriteQueuesByScope.set(activePortfolioStorageScope,historyWriteQueue);
export function resetSavedHistoryStorageCache():void {
 lastPersistedHistory=null;cachedHistory=null;queuedHistorySnapshot=null;historyWriteQueue=historyWriteQueuesByScope.get(activePortfolioStorageScope)??Promise.resolve(true);historyStorageInitialized=false;historyStorageInitialization=null;
}
export async function flushSavedHistoryPersistenceForScope(scope:string):Promise<boolean> {
 if(scope===activePortfolioStorageScope&&historyStorageInitialization)await historyStorageInitialization;
 return await(historyWriteQueuesByScope.get(scope)??Promise.resolve(true));
}
export function readLegacySavedHistorySnapshot(
  scope = activePortfolioStorageScope
): ClosedHistorySnapshot | null {
  const storage = getBrowserStorage();
  if (!storage) return null;
  const sidecarKey = scopedStorageKey(STORAGE_KEY_CLOSED_HISTORY, scope);
  const recoveryKey = scopedStorageKey(STORAGE_KEY_CLOSED_HISTORY_RECOVERY, scope);
  for (const key of [sidecarKey, recoveryKey]) {
    let raw: string | null = null;
    try {
      raw = storage.getItem(key);
    } catch (error) {
      logSafeDiagnostic('warn', 'closed-history', error);
      continue;
    }
    if (!raw) continue;
    try {
      const history = normalizeHistorySnapshot(JSON.parse(raw));
      if (!history) throw new Error('Saved closed history must contain history arrays.');
      return history;
    } catch (error) {
      logSafeDiagnostic('warn', 'closed-history', error);
    }
  }

  for (const key of [
    scopedStorageKey(STORAGE_KEY_STATE, scope),
    scopedStorageKey(STORAGE_KEY_LEGACY_STATE, scope)
  ]) {
    try {
      const legacyRaw = storage.getItem(key);
      if (!legacyRaw) continue;
      const history = normalizeHistorySnapshot(parsePortfolioStateSnapshot(legacyRaw));
      if (history) return history;
    } catch {
      // Continue to the next legacy snapshot if one is malformed.
    }
  }
  return null;
}
export async function readHistoryRecordFromIndexedDB(scope = activePortfolioStorageScope): Promise<ClosedHistorySnapshot | null> {
  const db = await openPortfolioStorageDatabase(scope);
  let snapshot: ClosedHistorySnapshot | null = null;
  let recoveryNeeded = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(HISTORY_OBJECT_STORE, 'readonly');
      const store = transaction.objectStore(HISTORY_OBJECT_STORE);
      let currentValue: unknown;
      let recoveryValue: unknown;
      let currentRead = false;
      let recoveryRead = false;
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Reading closed-history storage timed out.'));
        try {
          transaction.abort();
        } catch {
          // The transaction may already be inactive.
        }
      }, INDEXED_DB_OPERATION_TIMEOUT_MS);
      const resolveTransaction = () => {
        if (settled) return;
        if (!currentRead || !recoveryRead) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error('Closed-history read completed without all requested records.'));
          return;
        }
        settled = true;
        clearTimeout(timeout);
        const current = normalizeHistorySnapshot(currentValue);
        const recovery = normalizeHistorySnapshot(recoveryValue);
        if (current) {
          snapshot = current;
          recoveryNeeded = !recovery;
        } else if (recovery) {
          snapshot = recovery;
          recoveryNeeded = true;
        }
        resolve();
      };
      const rejectTransaction = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };

      const currentRequest = store.get(HISTORY_RECORD_KEY);
      const recoveryRequest = store.get(HISTORY_RECORD_RECOVERY_KEY);
      currentRequest.onsuccess = () => {
        currentValue = currentRequest.result;
        currentRead = true;
      };
      recoveryRequest.onsuccess = () => {
        recoveryValue = recoveryRequest.result;
        recoveryRead = true;
      };
      currentRequest.onerror = () => rejectTransaction(
        currentRequest.error || new Error('Could not read closed-history storage')
      );
      recoveryRequest.onerror = () => rejectTransaction(
        recoveryRequest.error || new Error('Could not read closed-history recovery storage')
      );
      transaction.oncomplete = resolveTransaction;
      transaction.onerror = () => rejectTransaction(transaction.error || new Error('Closed-history read transaction failed'));
      transaction.onabort = () => rejectTransaction(transaction.error || new Error('Closed-history read transaction was aborted'));
    });
  } finally {
    db.close();
  }

  // Restore a missing/corrupt active row or seed the recovery row on first
  // initialization. Keep the in-memory recovered rows even if repair cannot save.
  if (snapshot && recoveryNeeded) {
    try {
      await writeHistoryRecordToIndexedDB(snapshot, scope, true);
    } catch (error) {
      logSafeDiagnostic('warn', 'closed-history', error);
    }
  }
  if (snapshot) writeLocalHistoryRecoverySnapshot(snapshot, scope);
  return snapshot;
}

export async function writeHistoryRecordToIndexedDB(
  history: ClosedHistorySnapshot,
  scope = activePortfolioStorageScope,
  resetRecovery = false,
  timeoutMs = INDEXED_DB_OPERATION_TIMEOUT_MS
): Promise<void> {
  const db = await openPortfolioStorageDatabase(scope, timeoutMs);
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(HISTORY_OBJECT_STORE, 'readwrite');
      const store = transaction.objectStore(HISTORY_OBJECT_STORE);
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(historyStorageTimeout('Writing closed-history storage timed out.'));
        try {
          transaction.abort();
        } catch {
          // The transaction may already be inactive.
        }
      }, timeoutMs);
      const resolveTransaction = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve();
      };
      const rejectTransaction = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };

      // Read the current row inside the same transaction. The previous valid
      // history is retained as a recovery row before the replacement commits.
      const currentRequest = store.get(HISTORY_RECORD_KEY);
      currentRequest.onsuccess = () => {
        if (resetRecovery) {
          // An explicit user reset is a new known-good state, not a recoverable
          // corruption candidate. Keep both rows blank so old history cannot return.
          store.put(history, HISTORY_RECORD_RECOVERY_KEY);
          store.put(history, HISTORY_RECORD_KEY);
          return;
        }
        const current = normalizeHistorySnapshot(currentRequest.result);
        if (current) {
          store.put(current, HISTORY_RECORD_RECOVERY_KEY);
          store.put(history, HISTORY_RECORD_KEY);
          return;
        }

        // Do not overwrite an existing recovery row when the active row is
        // missing/corrupt. Seed it only when no valid recovery copy exists.
        const recoveryRequest = store.get(HISTORY_RECORD_RECOVERY_KEY);
        recoveryRequest.onsuccess = () => {
          if (!normalizeHistorySnapshot(recoveryRequest.result)) {
            store.put(history, HISTORY_RECORD_RECOVERY_KEY);
          }
          store.put(history, HISTORY_RECORD_KEY);
        };
      };
      currentRequest.onerror = () => rejectTransaction(
        currentRequest.error || new Error('Could not inspect existing closed-history storage')
      );

      transaction.oncomplete = resolveTransaction;
      transaction.onerror = () => rejectTransaction(transaction.error || new Error('Closed-history write transaction failed'));
      transaction.onabort = () => rejectTransaction(transaction.error || new Error('Closed-history write transaction was aborted'));
    });
  } finally {
    db.close();
  }
}

export async function writeLegacyHistoryFallback(
  history: ClosedHistorySnapshot,
  scope = activePortfolioStorageScope,
  resetRecovery = false
): Promise<boolean> {
  const storage = getBrowserStorage();
  if (!storage) return false;
  try {
    const serialized = JSON.stringify(history);
    if (serialized.length > MAX_LOCAL_HISTORY_FALLBACK_CHARS) {
      throw new Error('Closed history is too large for the legacy localStorage fallback; IndexedDB is required.');
    }
    const sidecarKey = scopedStorageKey(STORAGE_KEY_CLOSED_HISTORY, scope);
    const recoveryKey = scopedStorageKey(STORAGE_KEY_CLOSED_HISTORY_RECOVERY, scope);
    try {
      if (resetRecovery) {
        storage.setItem(recoveryKey, serialized);
      } else {
        const previous = storage.getItem(sidecarKey);
        if (previous && normalizeHistorySnapshot(JSON.parse(previous))) {
          storage.setItem(recoveryKey, previous);
        }
      }
    } catch {
      // A recovery copy is best-effort; never block the current history write.
    }
    storage.setItem(sidecarKey, serialized);
    return true;
  } catch (error) {
    logSafeDiagnostic('warn', 'closed-history', error);
    return false;
  }
}

function writeLocalHistoryRecoverySnapshot(
  history: ClosedHistorySnapshot,
  scope = activePortfolioStorageScope
): boolean {
  const storage = getBrowserStorage();
  if (!storage) return false;
  try {
    const serialized = JSON.stringify(history);
    if (serialized.length > MAX_LOCAL_HISTORY_FALLBACK_CHARS) return false;
    const recoveryKey = scopedStorageKey(STORAGE_KEY_CLOSED_HISTORY_RECOVERY, scope);
    if (storage.getItem(recoveryKey) === serialized) return true;
    storage.setItem(recoveryKey, serialized);
    return true;
  } catch (error) {
    logSafeDiagnostic('warn', 'closed-history', error);
    return false;
  }
}

function removeLegacyHistorySidecar(scope = activePortfolioStorageScope): void {
  try {
    getBrowserStorage()?.removeItem(scopedStorageKey(STORAGE_KEY_CLOSED_HISTORY, scope));
  } catch (error) {
    logSafeDiagnostic('warn', 'closed-history', error);
  }
}

/**
 * Hydrate the synchronous history cache before mounting history consumers.
 * Existing localStorage history is migrated to IndexedDB and removed only
 * after the IndexedDB transaction has completed successfully.
 */
export function initializeSavedHistoryStorage(
  scope = activePortfolioStorageScope
): Promise<void> {
  if (scope !== activePortfolioStorageScope) {
    return Promise.reject(new Error('Cannot initialize history for an inactive portfolio storage scope.'));
  }
  if (historyStorageInitialized) return Promise.resolve();
  if (historyStorageInitialization) return historyStorageInitialization;

  historyStorageInitialization = (async () => {
    await (historyWriteQueuesByScope.get(scope) ?? Promise.resolve(true)).catch(() => false);

    let indexedHistory: ClosedHistorySnapshot | null = null;
    try {
      indexedHistory = await readHistoryRecordFromIndexedDB(scope);
    } catch (error) {
      // IndexedDB can be unavailable or temporarily blocked. Read the scoped
      // local fallback without copying it back over itself: recovery reads must
      // never require another localStorage write to make the workspace usable.
      cachedHistory = readLegacySavedHistorySnapshot(scope) ??
        { brokerExecutedTrades: [], cashflows: [] };
      lastPersistedHistory = null;
      logSafeDiagnostic('warn', 'closed-history', error);
      historyStorageInitialized = true;
      return;
    }

    const legacyHistory = indexedHistory ? null : readLegacySavedHistorySnapshot(scope);
    const history = indexedHistory ?? legacyHistory ?? { brokerExecutedTrades: [], cashflows: [] };
    try {
      if (!indexedHistory) await writeHistoryRecordToIndexedDB(history, scope);
      // IndexedDB now contains the accepted snapshot. The bounded recovery copy
      // remains available independently; the obsolete active sidecar can go.
      removeLegacyHistorySidecar(scope);
      cachedHistory = history;
      lastPersistedHistory = history;
    } catch (error) {
      // Keep the local fallback available when its IndexedDB migration fails.
      cachedHistory = history;
      lastPersistedHistory = indexedHistory;
      logSafeDiagnostic('warn', 'closed-history', error);
    }
    historyStorageInitialized = true;
  })().finally(() => {
    historyStorageInitialization = null;
  });

  return historyStorageInitialization;
}
export async function persistSavedHistorySnapshot(
  history: ClosedHistorySnapshot,
  scope = activePortfolioStorageScope,
  options: { resetRecovery?: boolean } = {}
): Promise<boolean> {
  const snapshot: ClosedHistorySnapshot = {
    brokerExecutedTrades: Array.isArray(history.brokerExecutedTrades) ? history.brokerExecutedTrades : [],
    cashflows: Array.isArray(history.cashflows) ? history.cashflows : []
  };

  const isActiveScope = scope === activePortfolioStorageScope;
  if (isActiveScope) {
    if (!options.resetRecovery && lastPersistedHistory &&
      lastPersistedHistory.brokerExecutedTrades === snapshot.brokerExecutedTrades &&
      lastPersistedHistory.cashflows === snapshot.cashflows
    ) {
      cachedHistory = lastPersistedHistory;
      return true;
    }
    if (!options.resetRecovery && queuedHistorySnapshot &&
      queuedHistorySnapshot.brokerExecutedTrades === snapshot.brokerExecutedTrades &&
      queuedHistorySnapshot.cashflows === snapshot.cashflows
    ) return await historyWriteQueue;
    queuedHistorySnapshot = snapshot;
  }

  const previousQueue = historyWriteQueuesByScope.get(scope) ?? Promise.resolve(true);
  const nextWrite = previousQueue.catch(() => false).then(async () => {
    try {
      await writeHistoryRecordToIndexedDB(
        snapshot,
        scope,
        options.resetRecovery === true,
        INDEXED_DB_HISTORY_WRITE_TIMEOUT_MS
      );
      writeLocalHistoryRecoverySnapshot(snapshot, scope);
      removeLegacyHistorySidecar(scope);
      return true;
    } catch (indexedDbError) {
      logSafeDiagnostic('warn', 'closed-history', indexedDbError);
      return await writeLegacyHistoryFallback(snapshot, scope, options.resetRecovery === true);
    }
  });

  historyWriteQueuesByScope.set(scope, nextWrite);
  if (isActiveScope) historyWriteQueue = nextWrite;

  const saved = await nextWrite;
  if (saved && scope === activePortfolioStorageScope) {
    // Keep the synchronous cache aligned with durable history. In particular,
    // a failed IndexedDB write and failed localStorage fallback must not expose
    // an uncommitted snapshot as though it were saved.
    cachedHistory = snapshot;
    lastPersistedHistory = snapshot;
  }
  if (scope === activePortfolioStorageScope && queuedHistorySnapshot === snapshot) queuedHistorySnapshot = null;
  return saved;
}
export function shouldPersistSavedHistorySnapshot(history:ClosedHistorySnapshot,resetRecovery=false):boolean {
 if(resetRecovery)return true;const hasHistory=history.brokerExecutedTrades.length>0||history.cashflows.length>0;
 return hasHistory&&(!lastPersistedHistory||lastPersistedHistory.brokerExecutedTrades!==history.brokerExecutedTrades||lastPersistedHistory.cashflows!==history.cashflows)&&!(queuedHistorySnapshot&&queuedHistorySnapshot.brokerExecutedTrades===history.brokerExecutedTrades&&queuedHistorySnapshot.cashflows===history.cashflows);
}
function historyBaselineKey(key: string, accountId: string): string {
  return key + ':' + encodeURIComponent(String(accountId || ''));
}

export function hasFreedomTradeHistoryBaseline(accountId: string): boolean {
  if (!accountId) return false;
  try {
    return getBrowserStorage()?.getItem(historyBaselineKey(STORAGE_KEY_TRADE_HISTORY_BASELINE, accountId)) === '1';
  } catch {
    return false;
  }
}

export function markFreedomTradeHistoryBaseline(accountId: string): boolean {
  if (!accountId) return false;
  try {
    const storage = getBrowserStorage();
    if (!storage) return false;
    storage.setItem(historyBaselineKey(STORAGE_KEY_TRADE_HISTORY_BASELINE, accountId), '1');
    return true;
  } catch {
    return false;
  }
}

export function hasFreedomCashflowHistoryBaseline(accountId: string): boolean {
  if (!accountId) return false;
  try {
    return getBrowserStorage()?.getItem(historyBaselineKey(STORAGE_KEY_CASHFLOW_HISTORY_BASELINE, accountId)) === '1';
  } catch {
    return false;
  }
}

export function markFreedomCashflowHistoryBaseline(accountId: string): boolean {
  if (!accountId) return false;
  try {
    const storage = getBrowserStorage();
    if (!storage) return false;
    storage.setItem(historyBaselineKey(STORAGE_KEY_CASHFLOW_HISTORY_BASELINE, accountId), '1');
    return true;
  } catch {
    return false;
  }
}

/** Read the latest closed-trade fingerprint included in a successful cashflow request. */
export function getFreedomCashflowTradeCheckpoint(accountId: string): string | null {
  if (!accountId) return null;
  try {
    return getBrowserStorage()?.getItem(historyBaselineKey(STORAGE_KEY_CASHFLOW_TRADE_CHECKPOINT, accountId)) ?? null;
  } catch {
    return null;
  }
}

/** Persist the trade fingerprint only after cashflow rows and allocations are saved. */
export function markFreedomCashflowTradeCheckpoint(accountId: string, checkpoint: string): boolean {
  if (!accountId) return false;
  try {
    const storage = getBrowserStorage();
    if (!storage) return false;
    storage.setItem(historyBaselineKey(STORAGE_KEY_CASHFLOW_TRADE_CHECKPOINT, accountId), checkpoint);
    return true;
  } catch {
    return false;
  }
}
export async function saveSavedHistory(history: { brokerExecutedTrades?: unknown[]; cashflows?: unknown[] }): Promise<boolean> {
  const scope = activePortfolioStorageScope;
  return await persistSavedHistorySnapshot({
    brokerExecutedTrades: Array.isArray(history.brokerExecutedTrades) ? history.brokerExecutedTrades : [],
    cashflows: Array.isArray(history.cashflows) ? history.cashflows : []
  }, scope);
}

/** Synchronous cache accessor. The app hydrates this cache before mounting. */
export function loadSavedHistory(): ClosedHistorySnapshot {
  if (cachedHistory) return cachedHistory;
  const legacy = readLegacySavedHistorySnapshot(activePortfolioStorageScope);
  cachedHistory = legacy ?? { brokerExecutedTrades: [], cashflows: [] };
  lastPersistedHistory = legacy;
  return cachedHistory;
}

/** Wait until all queued local-history writes have settled. */
export async function flushSavedHistoryPersistence(): Promise<boolean> {
  const scope = activePortfolioStorageScope;
  if (historyStorageInitialization) await historyStorageInitialization;
  return await (historyWriteQueuesByScope.get(scope) ?? historyWriteQueue);
}

/** Clear the IndexedDB history record and all legacy copies. */
export async function clearSavedHistoryPersistence(): Promise<void> {
  const scope = activePortfolioStorageScope;
  await (historyWriteQueuesByScope.get(scope) ?? historyWriteQueue).catch(() => false);
  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await openPortfolioStorageDatabase(scope);
      try {
        await new Promise<void>((resolve, reject) => {
          const transaction = db.transaction(HISTORY_OBJECT_STORE, 'readwrite');
          const store = transaction.objectStore(HISTORY_OBJECT_STORE);
          store.delete(HISTORY_RECORD_KEY);
          store.delete(HISTORY_RECORD_RECOVERY_KEY);
          let settled = false;
          const timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('Clearing closed-history storage timed out.'));
            try {
              transaction.abort();
            } catch {
              // The transaction may already be inactive.
            }
          }, INDEXED_DB_OPERATION_TIMEOUT_MS);
          const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            if (error) reject(error);
            else resolve();
          };
          transaction.oncomplete = () => finish();
          transaction.onerror = () => finish(transaction.error || new Error('Could not clear closed history'));
          transaction.onabort = () => finish(transaction.error || new Error('Closed-history clear was aborted'));
        });
      } finally {
        db.close();
      }
    } catch (error) {
      logSafeDiagnostic('warn', 'closed-history', error);
    }
  }
  try {
    const storage = getBrowserStorage();
    storage?.removeItem(scopedStorageKey(STORAGE_KEY_CLOSED_HISTORY, scope));
    storage?.removeItem(scopedStorageKey(STORAGE_KEY_CLOSED_HISTORY_RECOVERY, scope));
  } catch (error) {
    logSafeDiagnostic('warn', 'closed-history', error);
  }
  if (scope === activePortfolioStorageScope) resetSavedHistoryStorageCache();
}
