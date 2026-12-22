import { logSafeDiagnostic } from './safeDiagnostics';
import { STORAGE_KEY_STATE,STORAGE_KEY_STATE_RECOVERY,STORAGE_KEY_LEGACY_STATE,PORTFOLIO_STATE_RECORD_KEY,PORTFOLIO_STATE_RECOVERY_RECORD_KEY,LEGACY_PORTFOLIO_STORAGE_SCOPE,STORAGE_KEY_RULES,STORAGE_KEY_RULES_RECOVERY,PORTFOLIO_STORAGE_SCOPE_MARKER,HISTORY_OBJECT_STORE,activePortfolioStorageScope,setActivePortfolioStorageScope,getBrowserStorage,scopedStorageKey,historyStorageTimeout,isExplicitPortfolioReset,parseJsonRecord,parsePortfolioStateSnapshot,selectNewestPortfolioStateSnapshots,portfolioStateSnapshotCacheByScope,portfolioStateComparableCacheByScope,openPortfolioStorageDatabase,INDEXED_DB_OPERATION_TIMEOUT_MS } from './portfolioStorageContext';
import { readLegacySavedHistorySnapshot,readHistoryRecordFromIndexedDB,writeHistoryRecordToIndexedDB,writeLegacyHistoryFallback,initializeSavedHistoryStorage,flushSavedHistoryPersistenceForScope,resetSavedHistoryStorageCache,INDEXED_DB_HISTORY_WRITE_TIMEOUT_MS } from './savedHistoryStorage';
import { encodePortfolioStateSnapshotJson } from './portfolioStateStorageCodec.ts';
interface PendingPortfolioStateRecoveryWrite {
  current: Record<string, unknown>;
  recovery: Record<string, unknown> | null;
  resetRecovery: boolean;
}
const portfolioStateRecoveryWriteQueuesByScope = new Map<string, Promise<boolean>>();
const portfolioStateRecoveryPendingWritesByScope = new Map<string, PendingPortfolioStateRecoveryWrite>();
const portfolioStateRecoveryScheduledWritesByScope = new Map<string, Promise<boolean>>();
const portfolioStateRecoveryInitializationsByScope = new Map<string, Promise<void>>();
export async function readPortfolioStateRecoveryRecordsFromIndexedDB(
  scope = activePortfolioStorageScope
): Promise<{ current: Record<string, unknown> | null; recovery: Record<string, unknown> | null }> {
  const db = await openPortfolioStorageDatabase(scope);
  try {
    return await new Promise<{ current: Record<string, unknown> | null; recovery: Record<string, unknown> | null }>((resolve, reject) => {
      const transaction = db.transaction(HISTORY_OBJECT_STORE, 'readonly');
      const store = transaction.objectStore(HISTORY_OBJECT_STORE);
      const currentRequest = store.get(PORTFOLIO_STATE_RECORD_KEY);
      const recoveryRequest = store.get(PORTFOLIO_STATE_RECOVERY_RECORD_KEY);
      let current: Record<string, unknown> | null = null;
      let recovery: Record<string, unknown> | null = null;
      let failure: Error | null = null;
      const timeout = setTimeout(() => {
        try { transaction.abort(); } catch { /* Transaction may already be inactive. */ }
        reject(historyStorageTimeout('Reading portfolio snapshot recovery from IndexedDB timed out.'));
      }, INDEXED_DB_OPERATION_TIMEOUT_MS);
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve({ current, recovery });
      };
      currentRequest.onsuccess = () => {
        const value = currentRequest.result;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          current = value as Record<string, unknown>;
        }
      };
      recoveryRequest.onsuccess = () => {
        const value = recoveryRequest.result;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          recovery = value as Record<string, unknown>;
        }
      };
      currentRequest.onerror = () => {
        failure = currentRequest.error || new Error('Could not read the IndexedDB portfolio snapshot.');
      };
      recoveryRequest.onerror = () => {
        failure = recoveryRequest.error || new Error('Could not read the IndexedDB portfolio recovery snapshot.');
      };
      transaction.oncomplete = () => finish(failure || undefined);
      transaction.onerror = () => {
        failure = transaction.error || failure || new Error('Portfolio snapshot read transaction failed.');
      };
      transaction.onabort = () => finish(failure || transaction.error || new Error('Portfolio snapshot read transaction was aborted.'));
    });
  } finally {
    db.close();
  }
}

export async function writePortfolioStateRecoveryRecordsToIndexedDB(
  current: Record<string, unknown>,
  recovery: Record<string, unknown> | null,
  scope = activePortfolioStorageScope,
  resetRecovery = false
): Promise<void> {
  const db = await openPortfolioStorageDatabase(scope, INDEXED_DB_HISTORY_WRITE_TIMEOUT_MS);
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(HISTORY_OBJECT_STORE, 'readwrite');
      const store = transaction.objectStore(HISTORY_OBJECT_STORE);
      const currentRequest = store.get(PORTFOLIO_STATE_RECORD_KEY);
      let failure: Error | null = null;
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(historyStorageTimeout('Writing portfolio snapshot recovery to IndexedDB timed out.'));
        try { transaction.abort(); } catch { /* Transaction may already be inactive. */ }
      }, INDEXED_DB_HISTORY_WRITE_TIMEOUT_MS);
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };

      currentRequest.onsuccess = () => {
        const value = currentRequest.result;
        const existingCurrent = value && typeof value === 'object' && !Array.isArray(value)
          ? value as Record<string, unknown>
          : null;
        // Reset is a deliberate financial boundary: the new reset generation
        // becomes both current and recovery so old positions cannot reappear.
        const nextRecovery = resetRecovery ? current : recovery ?? existingCurrent ?? current;
        store.put(current, PORTFOLIO_STATE_RECORD_KEY);
        store.put(nextRecovery, PORTFOLIO_STATE_RECOVERY_RECORD_KEY);
      };
      currentRequest.onerror = () => {
        failure = currentRequest.error || new Error('Could not inspect the current IndexedDB portfolio snapshot.');
        try { transaction.abort(); } catch { finish(failure); }
      };
      transaction.oncomplete = () => finish(failure || undefined);
      transaction.onerror = () => finish(transaction.error || failure || new Error('Portfolio snapshot recovery write failed.'));
      transaction.onabort = () => finish(failure || transaction.error || new Error('Portfolio snapshot recovery write was aborted.'));
    });
  } finally {
    db.close();
  }
}

function schedulePortfolioStateRecoveryWrite(scope: string): void {
  if (portfolioStateRecoveryScheduledWritesByScope.has(scope)) return;

  const scheduled = Promise.resolve().then(async () => {
    portfolioStateRecoveryScheduledWritesByScope.delete(scope);
    const pending = portfolioStateRecoveryPendingWritesByScope.get(scope);
    if (!pending) return true;
    portfolioStateRecoveryPendingWritesByScope.delete(scope);

    const previousQueue = portfolioStateRecoveryWriteQueuesByScope.get(scope) ?? Promise.resolve(true);
    const nextWrite = previousQueue.catch(() => false).then(async () => {
      try {
        await writePortfolioStateRecoveryRecordsToIndexedDB(
          pending.current,
          pending.recovery,
          scope,
          pending.resetRecovery
        );
        try {
          getBrowserStorage()?.removeItem(scopedStorageKey(STORAGE_KEY_STATE_RECOVERY, scope));
        } catch (error) {
          logSafeDiagnostic('warn', 'browser-storage', error);
        }
        return true;
      } catch (error) {
        // Keep a local fallback only when the IndexedDB mirror cannot commit.
        // It is best-effort and never blocks the active local snapshot write.
        try {
          if (pending.recovery) {
            getBrowserStorage()?.setItem(
              scopedStorageKey(STORAGE_KEY_STATE_RECOVERY, scope),
              encodePortfolioStateSnapshotJson(JSON.stringify(pending.recovery))
            );
          }
        } catch {
          // The previous IndexedDB recovery record remains available when the
          // failure was a transient quota/open issue.
        }
        logSafeDiagnostic('warn', 'browser-storage', error);
        return false;
      }
    });
    portfolioStateRecoveryWriteQueuesByScope.set(scope, nextWrite);
    const succeeded = await nextWrite;
    if (portfolioStateRecoveryWriteQueuesByScope.get(scope) === nextWrite) {
      portfolioStateRecoveryWriteQueuesByScope.delete(scope);
    }
    return succeeded;
  });

  portfolioStateRecoveryScheduledWritesByScope.set(scope, scheduled);
}

/**
 * Drain all recovery work already queued for a storage scope. A loop is needed
 * because a new save can arrive while an earlier IndexedDB transaction is
 * committing.
 */
export async function flushPortfolioStateRecoveryScope(scope: string): Promise<boolean> {
  let succeeded = true;
  while (true) {
    const scheduled = portfolioStateRecoveryScheduledWritesByScope.get(scope);
    if (scheduled) {
      succeeded = (await scheduled) && succeeded;
      continue;
    }

    const inFlight = portfolioStateRecoveryWriteQueuesByScope.get(scope);
    if (inFlight) {
      succeeded = (await inFlight) && succeeded;
      if (portfolioStateRecoveryWriteQueuesByScope.get(scope) === inFlight) {
        portfolioStateRecoveryWriteQueuesByScope.delete(scope);
      }
      continue;
    }

    if (portfolioStateRecoveryPendingWritesByScope.has(scope)) {
      schedulePortfolioStateRecoveryWrite(scope);
      continue;
    }
    return succeeded;
  }
}

export function queuePortfolioStateRecoveryWrite(
  current: Record<string, unknown>,
  previous: Record<string, unknown> | null,
  scope: string,
  resetRecovery = false
): void {
  const pending = portfolioStateRecoveryPendingWritesByScope.get(scope);
  if (pending) {
    // Same-turn saves are coalesced to the latest active snapshot while keeping
    // the last snapshot that was durable before this batch began. A reset
    // replaces that baseline; a mutation after a queued reset retains it.
    portfolioStateRecoveryPendingWritesByScope.set(scope, {
      current,
      recovery: resetRecovery ? current : pending.recovery ?? previous,
      resetRecovery
    });
  } else {
    portfolioStateRecoveryPendingWritesByScope.set(scope, {
      current,
      recovery: resetRecovery ? current : previous,
      resetRecovery
    });
  }
  schedulePortfolioStateRecoveryWrite(scope);
}

/**
 * Migrate the full last-known-good portfolio JSON out of localStorage only
 * after the account-scoped IndexedDB transaction has committed both records.
 */
export function initializePortfolioStateRecoveryStorage(
  scope = activePortfolioStorageScope,
  options: { migrateLegacy?: boolean } = {}
): Promise<void> {
  if (scope !== activePortfolioStorageScope) {
    return Promise.reject(new Error('Cannot initialize portfolio recovery for an inactive storage scope.'));
  }
  const existing = portfolioStateRecoveryInitializationsByScope.get(scope);
  if (existing) return existing;

  const initialization = (async () => {
    const storage = getBrowserStorage();
    const canonicalKey = scopedStorageKey(STORAGE_KEY_STATE, scope);
    const recoveryKey = scopedStorageKey(STORAGE_KEY_STATE_RECOVERY, scope);
    let localCurrent: Record<string, unknown> | null = null;
    let localRecovery: Record<string, unknown> | null = null;
    let legacyCurrent: Record<string, unknown> | null = null;
    let legacyRecovery: Record<string, unknown> | null = null;
    let legacyFallback: Record<string, unknown> | null = null;
    const migrateLegacy = options.migrateLegacy === true && scope === 'owner';
    if (storage) {
      try {
        localCurrent = parsePortfolioStateSnapshot(storage.getItem(canonicalKey));
        localRecovery = parsePortfolioStateSnapshot(storage.getItem(recoveryKey));
        if (migrateLegacy) {
          legacyCurrent = parsePortfolioStateSnapshot(storage.getItem(STORAGE_KEY_STATE));
          legacyRecovery = parsePortfolioStateSnapshot(storage.getItem(STORAGE_KEY_STATE_RECOVERY));
          legacyFallback = parseJsonRecord(storage.getItem(STORAGE_KEY_LEGACY_STATE));
        }
      } catch (error) {
        logSafeDiagnostic('warn', 'browser-storage', error);
      }
    }

    let indexed: { current: Record<string, unknown> | null; recovery: Record<string, unknown> | null };
    try {
      indexed = await readPortfolioStateRecoveryRecordsFromIndexedDB(scope);
    } catch (error) {
      // IndexedDB may be blocked or unavailable. Preserve the local recovery
      // copy and keep it readable; do not claim storage has been reclaimed.
      const fallback = selectNewestPortfolioStateSnapshots([
        localCurrent, localRecovery, legacyCurrent, legacyRecovery, legacyFallback
      ]).current;
      if (fallback) portfolioStateSnapshotCacheByScope.set(scope, fallback);
      // Keep all original local/legacy rows when IndexedDB is unavailable.
      // Do not create a second full-size localStorage copy in a quota-limited profile.
      logSafeDiagnostic('warn', 'browser-storage', error);
      return;
    }

    const selected = selectNewestPortfolioStateSnapshots([
      localCurrent,
      indexed.current,
      localRecovery,
      indexed.recovery,
      legacyCurrent,
      legacyRecovery,
      legacyFallback
    ]);
    const current = selected.current;
    if (!current) {
      portfolioStateSnapshotCacheByScope.delete(scope);
      return;
    }

    const resetRecovery = isExplicitPortfolioReset(current);
    const recovery = resetRecovery ? current : selected.recovery ?? current;
    try {
      const sameSnapshot = (left: Record<string, unknown> | null, right: Record<string, unknown>) => {
        if (!left) return false;
        try {
          return JSON.stringify(left) === JSON.stringify(right);
        } catch {
          return false;
        }
      };
      if (!sameSnapshot(indexed.current, current) || !sameSnapshot(indexed.recovery, recovery)) {
        await writePortfolioStateRecoveryRecordsToIndexedDB(current, recovery, scope, resetRecovery);
      }
    } catch (error) {
      // Keep every existing local and legacy source until both IndexedDB rows commit.
      portfolioStateSnapshotCacheByScope.set(scope, current);
      logSafeDiagnostic('warn', 'browser-storage', error);
      return;
    }

    portfolioStateSnapshotCacheByScope.set(scope, current);
    if (storage) {
      // IndexedDB now holds the selected current and last-known-good records.
      // Remove pre-scope duplicates before repairing the scoped active key to
      // reclaim quota without risking the last recoverable portfolio copy.
      try {
        storage.removeItem(recoveryKey);
        if (migrateLegacy) {
          storage.removeItem(STORAGE_KEY_STATE);
          storage.removeItem(STORAGE_KEY_STATE_RECOVERY);
          storage.removeItem(STORAGE_KEY_LEGACY_STATE);
        }
      } catch (error) {
        logSafeDiagnostic('warn', 'browser-storage', error);
      }
      try {
        const rawCurrent = parsePortfolioStateSnapshot(storage.getItem(canonicalKey));
        const newest = selectNewestPortfolioStateSnapshots([rawCurrent, current]).current;
        if (newest && newest !== rawCurrent) storage.setItem(canonicalKey, JSON.stringify(newest));
      } catch (error) {
        // The validated IndexedDB snapshot and in-memory cache remain available
        // if one active localStorage snapshot still cannot be written.
        logSafeDiagnostic('warn', 'browser-storage', error);
      }
    }
  })().finally(() => {
    portfolioStateRecoveryInitializationsByScope.delete(scope);
  });

  portfolioStateRecoveryInitializationsByScope.set(scope, initialization);
  return initialization;
}

/** Wait until queued state recovery mirrors have settled for the active scope. */
export async function flushPortfolioStateRecoveryPersistence(): Promise<boolean> {
  return await flushPortfolioStateRecoveryScope(activePortfolioStorageScope);
}

/** Clear only the portfolio recovery rows; the separate closed-history rows remain intact. */
export async function clearPortfolioStateRecoveryPersistence(scope = activePortfolioStorageScope): Promise<void> {
  portfolioStateSnapshotCacheByScope.delete(scope);
  portfolioStateComparableCacheByScope.delete(scope);
  await flushPortfolioStateRecoveryScope(scope);
  try {
    const db = await openPortfolioStorageDatabase(scope);
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(HISTORY_OBJECT_STORE, 'readwrite');
        const store = transaction.objectStore(HISTORY_OBJECT_STORE);
        store.delete(PORTFOLIO_STATE_RECORD_KEY);
        store.delete(PORTFOLIO_STATE_RECOVERY_RECORD_KEY);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error || new Error('Could not clear portfolio snapshot recovery.'));
        transaction.onabort = () => reject(transaction.error || new Error('Portfolio snapshot recovery clear was aborted.'));
      });
    } finally {
      db.close();
    }
  } catch (error) {
    logSafeDiagnostic('warn', 'browser-storage', error);
  }
  portfolioStateSnapshotCacheByScope.delete(scope);
  portfolioStateComparableCacheByScope.delete(scope);
}

async function activatePortfolioStorageScopeNow(
  scope: string,
  options: { migrateLegacy?: boolean } = {}
): Promise<void> {
  const nextScope = typeof scope === 'string' ? scope.trim() : '';
  if (!nextScope || nextScope.length > 512 ||
      !/^(legacy|offline|owner|guest:.+)$/.test(nextScope)) {
    throw new Error('A supported portfolio storage scope is required.');
  }

  const previousScope = activePortfolioStorageScope;
  await flushSavedHistoryPersistenceForScope(previousScope);
  await flushSavedHistoryPersistenceForScope(nextScope);
  await flushPortfolioStateRecoveryScope(previousScope);
  await flushPortfolioStateRecoveryScope(nextScope);

  if (previousScope === nextScope) {
    await initializePortfolioStateRecoveryStorage(nextScope, options);
    await initializeSavedHistoryStorage(nextScope);
    return;
  }

  const storage = getBrowserStorage();
  if (nextScope === LEGACY_PORTFOLIO_STORAGE_SCOPE) {
    try {
      storage?.removeItem(PORTFOLIO_STORAGE_SCOPE_MARKER);
    } catch {
      // The in-memory legacy scope remains usable if browser storage is read-only.
    }
    try {
      if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(PORTFOLIO_STORAGE_SCOPE_MARKER);
    } catch {
      // The in-memory legacy scope remains usable if session storage is read-only.
    }
    setActivePortfolioStorageScope(nextScope);
    resetSavedHistoryStorageCache();
    await initializePortfolioStateRecoveryStorage(nextScope, options);
    await initializeSavedHistoryStorage(nextScope);
    return;
  }

  if (nextScope === 'offline') {
    try {
      storage?.setItem(PORTFOLIO_STORAGE_SCOPE_MARKER, '1');
    } catch {
      // The active in-memory scope still becomes offline if persistent storage is read-only.
    }
    try {
      if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(PORTFOLIO_STORAGE_SCOPE_MARKER, '1');
    } catch {
      // A same-tab reload marker is best-effort; the active in-memory scope remains isolated.
    }
    setActivePortfolioStorageScope(nextScope);
    resetSavedHistoryStorageCache();
    await initializePortfolioStateRecoveryStorage(nextScope, options);
    await initializeSavedHistoryStorage(nextScope);
    return;
  }

  if (!storage) throw new Error('Browser storage is unavailable; the account workspace was not switched.');

  if (options.migrateLegacy && nextScope === 'owner') {
    // Do not copy another multi-megabyte state into localStorage here. The
    // account-scoped recovery initializer imports legacy/current/recovery
    // candidates directly into IndexedDB after the active scope is switched.
    let indexedTargetState: { current: Record<string, unknown> | null; recovery: Record<string, unknown> | null } | null = null;
    let indexedTargetStateReadFailed = false;
    try {
      indexedTargetState = await readPortfolioStateRecoveryRecordsFromIndexedDB(nextScope);
    } catch {
      // A blocked/unavailable database must not turn a legacy validation check
      // into an account sign-in failure. The initializer below retains sources.
      indexedTargetStateReadFailed = true;
    }
    const targetStateIsValid = Boolean(
      parsePortfolioStateSnapshot(storage.getItem(scopedStorageKey(STORAGE_KEY_STATE, nextScope))) ||
      parsePortfolioStateSnapshot(storage.getItem(scopedStorageKey(STORAGE_KEY_STATE_RECOVERY, nextScope))) ||
      indexedTargetState?.current ||
      indexedTargetState?.recovery
    );
    const legacyCurrent = storage.getItem(STORAGE_KEY_STATE);
    const legacyRecovery = storage.getItem(STORAGE_KEY_STATE_RECOVERY);
    const legacyFallback = storage.getItem(STORAGE_KEY_LEGACY_STATE);
    const hasLegacyPayload = legacyCurrent !== null || legacyRecovery !== null || legacyFallback !== null;
    const hasValidLegacySnapshot = Boolean(
      parsePortfolioStateSnapshot(legacyCurrent) ||
      parsePortfolioStateSnapshot(legacyRecovery) ||
      parseJsonRecord(legacyFallback)
    );
    if (!targetStateIsValid && !indexedTargetStateReadFailed && hasLegacyPayload && !hasValidLegacySnapshot) {
      throw new Error('The legacy administrator snapshot is not a valid object; its source was left untouched.');
    }

    const targetRulesKey = scopedStorageKey(STORAGE_KEY_RULES, nextScope);
    const targetRecoveryRulesKey = scopedStorageKey(STORAGE_KEY_RULES_RECOVERY, nextScope);
    const targetRulesIsValid = Boolean(
      parseJsonRecord(storage.getItem(targetRulesKey)) ||
      parseJsonRecord(storage.getItem(targetRecoveryRulesKey))
    );
    const legacyRules = storage.getItem(STORAGE_KEY_RULES);
    if (!targetRulesIsValid && legacyRules !== null) {
      if (parseJsonRecord(legacyRules)) storage.setItem(targetRulesKey, legacyRules);
    }

    // The history sidecar may be using the bounded localStorage fallback
    // because IndexedDB is unavailable. Treat that scoped record as existing
    // owner data before consulting the retained legacy source; otherwise a
    // later login can overwrite newer owner history with the old migration copy.
    const indexedTargetHistory = await readHistoryRecordFromIndexedDB(nextScope).catch(() => null);
    const targetHistory = indexedTargetHistory ?? readLegacySavedHistorySnapshot(nextScope);
    if (!targetHistory) {
      const legacyIndexedHistory = await readHistoryRecordFromIndexedDB(LEGACY_PORTFOLIO_STORAGE_SCOPE)
        .catch(() => null);
      const legacyHistory = legacyIndexedHistory ??
        readLegacySavedHistorySnapshot(LEGACY_PORTFOLIO_STORAGE_SCOPE);
      if (legacyHistory) {
        try {
          await writeHistoryRecordToIndexedDB(legacyHistory, nextScope);
        } catch {
          const saved = await writeLegacyHistoryFallback(legacyHistory, nextScope);
          if (!saved) {
            throw new Error('Legacy administrator history could not be copied safely; the source history was preserved.');
          }
        }
      }
    }
  }

  // Write the marker last. If migration fails, the prior scope and legacy
  // source remain the active, recoverable workspace.
  try {
    storage.setItem(PORTFOLIO_STORAGE_SCOPE_MARKER, '1');
  } catch {
    throw new Error('The active account storage scope could not be recorded; the previous workspace remains active.');
  }

  setActivePortfolioStorageScope(nextScope);
  resetSavedHistoryStorageCache();
  await initializePortfolioStateRecoveryStorage(nextScope, options);
  await initializeSavedHistoryStorage(nextScope);
}

let portfolioStorageScopeTransitionQueue: Promise<void> = Promise.resolve();

/**
 * Serialize workspace transitions so overlapping authentication checks cannot
 * interleave migration, IndexedDB initialization, or active-scope replacement.
 */
export function activatePortfolioStorageScope(
  scope: string,
  options: { migrateLegacy?: boolean } = {}
): Promise<void> {
  const transition = portfolioStorageScopeTransitionQueue
    .catch(() => undefined)
    .then(() => activatePortfolioStorageScopeNow(scope, options));
  portfolioStorageScopeTransitionQueue = transition.then(
    () => undefined,
    () => undefined
  );
  return transition;
}
