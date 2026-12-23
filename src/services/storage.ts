import { logSafeDiagnostic } from './safeDiagnostics';
import {
  applyPortfolioDerivedCache,
  extractPortfolioDerivedCache,
  parsePortfolioDerivedCache,
  stripPortfolioDerivedCacheFields,
  type PortfolioDerivedCacheSnapshot
} from '../domain/portfolioDerivedCache';
import { STORAGE_KEY_STATE,STORAGE_KEY_STATE_RECOVERY,STORAGE_KEY_DERIVED_CACHE,STORAGE_KEY_LEGACY_STATE,STORAGE_KEY_RULES,STORAGE_KEY_RULES_RECOVERY,activePortfolioStorageScope,getBrowserStorage,scopedStorageKey,isExplicitPortfolioReset,parseJsonRecord,parsePortfolioStateSnapshot,selectNewestPortfolioStateSnapshots,portfolioStateSnapshotCacheByScope,portfolioStateComparableCacheByScope } from './portfolioStorageContext';
import type { ClosedHistorySnapshot } from './portfolioStorageContext';
import type { BrokerAssumptions, PortfolioState } from '../types/portfolio';
import { encodePortfolioStateSnapshotJson } from './portfolioStateStorageCodec.ts';
import { clearPortfolioStateRecoveryPersistence,flushPortfolioStateRecoveryScope,queuePortfolioStateRecoveryWrite,readPortfolioStateRecoveryRecordsFromIndexedDB,writePortfolioStateRecoveryRecordsToIndexedDB } from './portfolioRecoveryStorage';
import { initializeSavedHistoryStorage,persistSavedHistorySnapshot,loadSavedHistory,shouldPersistSavedHistorySnapshot } from './savedHistoryStorage';
export interface PortfolioSnapshotOptions { deviceActiveView?:string;brokerRules?:BrokerAssumptions; }
export type { ClosedHistorySnapshot } from './portfolioStorageContext';
export { getActivePortfolioStorageScope } from './portfolioStorageContext';
export { initializePortfolioStateRecoveryStorage,flushPortfolioStateRecoveryPersistence,clearPortfolioStateRecoveryPersistence,activatePortfolioStorageScope } from './portfolioRecoveryStorage';
export { initializeSavedHistoryStorage,saveSavedHistory,loadSavedHistory,flushSavedHistoryPersistence,clearSavedHistoryPersistence,hasFreedomTradeHistoryBaseline,markFreedomTradeHistoryBaseline,hasFreedomCashflowHistoryBaseline,markFreedomCashflowHistoryBaseline,getFreedomCashflowTradeCheckpoint,markFreedomCashflowTradeCheckpoint } from './savedHistoryStorage';
export { loadBrokerRules,saveBrokerRules,clearBrokerRules,getQuoteRefreshInterval,saveQuoteRefreshInterval,getWorkspaceDisclosurePreferences,getWorkspaceDisclosurePreference,saveWorkspaceDisclosurePreference,saveWorkspaceDisclosurePreferences,getPortfolioPerformancePeriodPreference,savePortfolioPerformancePeriodPreference,type PortfolioPerformancePeriod,type PortfolioPerformancePeriodPreference,type QuoteRefreshIntervalScope,type WorkspaceDisclosurePreferences } from './workspacePreferencesStorage';
export { obfuscateSecret,deobfuscateSecret,getGatewaySecret,setGatewaySecret,areHeaderCredentialsConfigured,saveGatewaySecret,persistGatewaySecret,restoreGatewaySecret,loadGatewaySecret,saveApiKeys } from './credentialStorage';
/**
 * Remove one root JSON object field without parsing and reserializing the
 * entire snapshot. This preserves the original property order and JSON-normalized
 * values while allowing comparable state to ignore lastUpdated.
 */
function omitTopLevelJsonProperty(serialized: string, propertyName: string): string {
  if (!serialized.startsWith('{') || !serialized.endsWith('}')) {
    throw new Error('Portfolio snapshot must serialize to a JSON object.');
  }

  let cursor = 1;
  let previousComma = -1;
  while (cursor < serialized.length - 1) {
    while (/\s/.test(serialized[cursor] ?? '')) cursor += 1;
    if (serialized[cursor] === ',') {
      previousComma = cursor;
      cursor += 1;
      while (/\s/.test(serialized[cursor] ?? '')) cursor += 1;
    }
    if (serialized[cursor] === '}') break;
    if (serialized[cursor] !== '"') throw new Error('Portfolio snapshot contains an invalid JSON key.');

    const keyStart = cursor;
    cursor += 1;
    while (cursor < serialized.length) {
      if (serialized[cursor] === '\\') {
        cursor += 2;
      } else if (serialized[cursor] === '"') {
        cursor += 1;
        break;
      } else {
        cursor += 1;
      }
    }
    const key = JSON.parse(serialized.slice(keyStart, cursor)) as string;
    while (/\s/.test(serialized[cursor] ?? '')) cursor += 1;
    if (serialized[cursor] !== ':') throw new Error('Portfolio snapshot contains an invalid JSON property.');
    cursor += 1;
    while (/\s/.test(serialized[cursor] ?? '')) cursor += 1;

    let depth = 0;
    let quote = false;
    while (cursor < serialized.length) {
      const character = serialized[cursor];
      if (quote) {
        if (character === '\\') cursor += 2;
        else {
          if (character === '"') quote = false;
          cursor += 1;
        }
        continue;
      }
      if (character === '"') {
        quote = true;
        cursor += 1;
        continue;
      }
      if (character === '{' || character === '[') {
        depth += 1;
        cursor += 1;
        continue;
      }
      if (character === '}' || character === ']') {
        if (depth === 0) break;
        depth -= 1;
        cursor += 1;
        if (depth === 0) break;
        continue;
      }
      if (character === ',' && depth === 0) break;
      cursor += 1;
    }
    const valueEnd = cursor;

    if (key === propertyName) {
      if (previousComma >= 0) {
        return serialized.slice(0, previousComma) + serialized.slice(valueEnd);
      }
      if (serialized[valueEnd] === ',') {
        return serialized.slice(0, keyStart) + serialized.slice(valueEnd + 1);
      }
      return '{}';
    }

    if (serialized[cursor] === ',') {
      previousComma = cursor;
      cursor += 1;
    } else {
      break;
    }
  }

  return serialized;
}

const portfolioDerivedCacheMemoryByScope = new Map<string, PortfolioDerivedCacheSnapshot>();

function readPortfolioDerivedCache(
  storage: Pick<Storage, 'getItem'> | null,
  scope: string
): PortfolioDerivedCacheSnapshot | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(scopedStorageKey(STORAGE_KEY_DERIVED_CACHE, scope));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    const cache = parsePortfolioDerivedCache(parsed);
    if (!cache) {
      logSafeDiagnostic('warn', 'browser-storage', new Error('Stored portfolio derived cache is invalid.'));
      return null;
    }
    portfolioDerivedCacheMemoryByScope.set(scope, cache);
    return cache;
  } catch (error) {
    logSafeDiagnostic('warn', 'browser-storage', error);
    return portfolioDerivedCacheMemoryByScope.get(scope) ?? null;
  }
}

/**
 * Persist cache-only market/performance observations without serializing the
 * authoritative workspace or enqueuing cloud synchronization.
 */
export function savePortfolioDerivedCache(
  state: Partial<PortfolioState>,
  updatedAt = Date.now(),
  scope = activePortfolioStorageScope
): boolean {
  const storage = getBrowserStorage();
  try {
    const cache = extractPortfolioDerivedCache(state, updatedAt);
    if (!storage) return false;
    const serialized = JSON.stringify(cache);
    const key = scopedStorageKey(STORAGE_KEY_DERIVED_CACHE, scope);
    if (storage.getItem(key) !== serialized) storage.setItem(key, serialized);
    portfolioDerivedCacheMemoryByScope.set(scope, cache);
    return true;
  } catch (error) {
    logSafeDiagnostic('warn', 'browser-storage', error);
    return false;
  }
}

function mergeSavedPortfolioState<T extends object>(
  fallback: T,
  persistedState: Record<string, unknown>,
  storage: Pick<Storage, 'getItem'> | null,
  scope: string
): T {
  const merged = { ...fallback, ...persistedState };
  const cache = readPortfolioDerivedCache(storage, scope);
  if (!cache) return merged;
  return applyPortfolioDerivedCache(merged, cache, persistedState as Partial<PortfolioState>);
}

interface PortfolioSnapshotPersistResult {
  success: boolean;
  stateChanged: boolean;
  savedAt: number | null;
}

/**
 * Persists the compact portfolio snapshot and small device preferences.
 * Large closed-history collections are stored independently in IndexedDB.
 * Large portfolio JSON is synchronously compressed only when it reduces
 * localStorage usage; readers remain compatible with existing plain JSON.
 * If a later localStorage key fails, earlier compact writes are rolled back.
 */
function persistPortfolioSnapshot(
  state: Record<string, unknown>,
  options: PortfolioSnapshotOptions = {},
  scope = activePortfolioStorageScope
): PortfolioSnapshotPersistResult {
  const storage = getBrowserStorage();
  if (!storage) return { success: false, stateChanged: false, savedAt: null };

  const savedAt = Date.now();
  let persistedState: Record<string, unknown>;
  let nextStateSnapshot: Record<string, unknown>;
  let serializedState: string;
  let persistedStateJson: string;
  let brokerRulesJson: string | null = null;
  let nextComparable: string;
  const stateKey = scopedStorageKey(STORAGE_KEY_STATE, scope);
  const brokerRulesKey = scopedStorageKey(STORAGE_KEY_RULES, scope);
  try {
    const sidecarSaved = savePortfolioDerivedCache(
      state as Partial<PortfolioState>,
      savedAt,
      scope
    );
    const persistenceSource = sidecarSaved
      ? stripPortfolioDerivedCacheFields(state)
      : state;
    persistedState = { ...persistenceSource, lastUpdated: savedAt };
    delete persistedState.gatewaySecret;
    delete persistedState.brokerExecutedTrades;
    delete persistedState.cashflows;
    // One JSON pass supplies both the persisted representation and the
    // comparable representation, without changing root property ordering.
    serializedState = JSON.stringify(persistedState);
    persistedStateJson = encodePortfolioStateSnapshotJson(serializedState);
    nextComparable = omitTopLevelJsonProperty(serializedState, 'lastUpdated');
    if (options.brokerRules) brokerRulesJson = JSON.stringify(options.brokerRules);
  } catch (err) {
    logSafeDiagnostic('error', 'browser-storage', err);
    return { success: false, stateChanged: false, savedAt: null };
  }

  const resetRecovery = isExplicitPortfolioReset(state);
  const writes: Array<{ key: string; value: string }> = [
    { key: stateKey, value: persistedStateJson }
  ];
  if (typeof options.deviceActiveView === 'string') {
    writes.push({ key: 'portfolio_active_view', value: options.deviceActiveView });
  }
  if (brokerRulesJson !== null) {
    let previousRules: string | null;
    try {
      previousRules = storage.getItem(brokerRulesKey);
    } catch (err) {
      logSafeDiagnostic('error', 'browser-storage', err);
      return { success: false, stateChanged: false, savedAt: null };
    }
    if (previousRules && previousRules !== brokerRulesJson && parseJsonRecord(previousRules)) {
      writes.push({
        key: scopedStorageKey(STORAGE_KEY_RULES_RECOVERY, scope),
        value: previousRules
      });
    }
    writes.push({ key: brokerRulesKey, value: brokerRulesJson });
  }

  const previousValues = new Map<string, string | null>();
  try {
    for (const { key } of writes) {
      if (!previousValues.has(key)) previousValues.set(key, storage.getItem(key));
    }
  } catch (err) {
    logSafeDiagnostic('error', 'browser-storage', err);
    return { success: false, stateChanged: false, savedAt: null };
  }

  const previousRaw = previousValues.get(stateKey);
  let previousComparable = '';
  let previousStateSnapshot: Record<string, unknown> | null = null;
  const comparableCache = portfolioStateComparableCacheByScope.get(scope);
  if (previousRaw && comparableCache?.encodedValue === previousRaw) {
    previousComparable = comparableCache.comparable;
    previousStateSnapshot = comparableCache.snapshot;
  } else if (previousRaw) {
    // Decode/parse the on-disk value once only when it is not the exact snapshot
    // last successfully written by this runtime and storage scope.
    previousStateSnapshot = parsePortfolioStateSnapshot(previousRaw);
    if (previousStateSnapshot) {
      const comparableState = { ...previousStateSnapshot };
      delete comparableState.lastUpdated;
      delete comparableState.gatewaySecret;
      try {
        previousComparable = JSON.stringify(comparableState);
      } catch (err) {
        logSafeDiagnostic('error', 'browser-storage', err);
        return { success: false, stateChanged: false, savedAt: null };
      }
    }
  }

  const stateChanged = previousComparable !== nextComparable;
  previousStateSnapshot ??= portfolioStateSnapshotCacheByScope.get(scope) ?? null;

  if (!stateChanged && !resetRecovery && previousStateSnapshot) {
    // The cached graph is already detached from caller-owned state. Refresh only
    // its root timestamp while retaining the existing nested snapshot values.
    nextStateSnapshot = { ...previousStateSnapshot, lastUpdated: savedAt };
  } else {
    try {
      // Recovery snapshots must match the persisted JSON representation exactly:
      // JSON.stringify normalizes dates/non-finite values and omits undefined fields.
      nextStateSnapshot = JSON.parse(serializedState) as Record<string, unknown>;
    } catch (err) {
      logSafeDiagnostic('error', 'browser-storage', err);
      return { success: false, stateChanged: false, savedAt: null };
    }
  }
  // Both paths keep a detached root snapshot for the active storage scope.

  const attemptedKeys: string[] = [];
  try {
    for (const { key, value } of writes) {
      attemptedKeys.push(key);
      storage.setItem(key, value);
    }
  } catch (err) {
    for (const key of attemptedKeys.reverse()) {
      try {
        const previous = previousValues.get(key) ?? null;
        if (previous === null) storage.removeItem(key);
        else storage.setItem(key, previous);
      } catch (rollbackError) {
        logSafeDiagnostic('error', 'browser-storage', rollbackError);
      }
    }
    logSafeDiagnostic('error', 'browser-storage', err);
    return { success: false, stateChanged: false, savedAt: null };
  }

  state.lastUpdated = savedAt;
  portfolioStateSnapshotCacheByScope.set(scope, nextStateSnapshot);
  portfolioStateComparableCacheByScope.set(scope, {
    encodedValue: persistedStateJson,
    comparable: nextComparable,
    snapshot: nextStateSnapshot
  });
  if (stateChanged || resetRecovery) {
    queuePortfolioStateRecoveryWrite(
      nextStateSnapshot,
      resetRecovery ? nextStateSnapshot : previousStateSnapshot,
      scope,
      resetRecovery
    );
  }
  return { success: true, stateChanged, savedAt };
}
export async function savePortfolioSnapshot<TState extends object>(
  state: TState,
  history: ClosedHistorySnapshot,
  options: PortfolioSnapshotOptions = {}
): Promise<boolean> {
  if (!state || typeof state !== 'object' || Array.isArray(state) ||
      !history || !Array.isArray(history.brokerExecutedTrades) ||
      !Array.isArray(history.cashflows)) {
    return false;
  }
  const scope = activePortfolioStorageScope;
  const resetRecovery = isExplicitPortfolioReset(state as Record<string, unknown>);
  await initializeSavedHistoryStorage(scope);
  const previousHistory = loadSavedHistory();
  if (!(await persistSavedHistorySnapshot(history, scope, { resetRecovery }))) return false;

  const result = persistPortfolioSnapshot(state as unknown as Record<string, unknown>, options, scope);
  if (!result.success) {
    const restored = await persistSavedHistorySnapshot(previousHistory, scope, { resetRecovery });
    if (!restored) console.error('Failed to restore closed history after the portfolio snapshot could not be saved.');
    return false;
  }
  return true;
}

/**
 * Persists only the compact portfolio snapshot, leaving the separately cached
 * closed-history sidecar untouched. Use this when the complete history is
 * being durably checkpointed to its independent encrypted cloud-history store;
 * routine broker sync must not rewrite megabytes of local cache on every pass.
 */
export function savePortfolioStateSnapshot<TState extends object>(
  state: TState,
  options: PortfolioSnapshotOptions = {}
): boolean {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  const scope = activePortfolioStorageScope;
  return persistPortfolioSnapshot(state as unknown as Record<string, unknown>, options, scope).success;
}

/**
 * Persists the compact portfolio snapshot synchronously to localStorage. Changed
 * history is queued separately in IndexedDB, so a large history write cannot
 * exhaust localStorage or roll back a valid portfolio-state commit.
 */
export function saveState<TState extends object>(
  state?: TState | null,
  onPushToGist?: (forcePrompt?: boolean) => void,
  options: PortfolioSnapshotOptions = {}
): boolean {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  const mutableState = state as TState & Record<string, unknown>;
  const scope = activePortfolioStorageScope;

  const brokerExecutedTrades = Array.isArray(mutableState.brokerExecutedTrades) ? mutableState.brokerExecutedTrades : [];
  const cashflows = Array.isArray(mutableState.cashflows) ? mutableState.cashflows : [];
  const resetRecovery = isExplicitPortfolioReset(mutableState);
  const historyChanged = shouldPersistSavedHistorySnapshot({ brokerExecutedTrades, cashflows }, resetRecovery);

  const result = persistPortfolioSnapshot(mutableState, options, scope);
  if (!result.success) return false;

  if (historyChanged) {
    void persistSavedHistorySnapshot({ brokerExecutedTrades, cashflows }, scope, { resetRecovery }).then((saved) => {
      if (!saved) console.warn('Portfolio state was saved, but its local closed-history cache could not be updated. Cloud history remains separate.');
    }).catch((error) => {
      logSafeDiagnostic('warn', 'closed-history', error);
    });
  }

  if (result.stateChanged && typeof onPushToGist === 'function') {
    try {
      onPushToGist(false);
    } catch (err) {
      logSafeDiagnostic('error', 'cloud-sync', err);
    }
  }
  return true;
}

/**
 * Durable fallback for an authenticated, schema-validated cloud snapshot when
 * the synchronous localStorage commit fails. The account-scoped IndexedDB
 * transaction promotes the cloud snapshot and preserves the newest available
 * local snapshot as last-known-good before this function reports success.
 *
 * localStorage remains a best-effort mirror. Startup already hydrates its
 * in-memory snapshot cache from these same IndexedDB rows, so a quota failure
 * while refreshing the mirror does not make the accepted cloud snapshot vanish
 * on reload. No record is removed until both IndexedDB rows have committed.
 */
export async function saveAuthoritativeCloudPortfolioSnapshot<TState extends object>(
  state: TState,
  previousState: object
): Promise<boolean> {
  if (!state || typeof state !== 'object' || Array.isArray(state) ||
      !previousState || typeof previousState !== 'object' || Array.isArray(previousState)) {
    return false;
  }

  const scope = activePortfolioStorageScope;
  const toStoredSnapshot = (value: object): Record<string, unknown> | null => {
    try {
      const cloned = typeof structuredClone === 'function'
        ? structuredClone(value)
        : JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
      if (cloned === null || typeof cloned !== 'object' || Array.isArray(cloned)) return null;
      const snapshot = cloned as Record<string, unknown>;
      delete snapshot.gatewaySecret;
      delete snapshot.brokerExecutedTrades;
      delete snapshot.cashflows;
      return snapshot;
    } catch (error) {
      logSafeDiagnostic('error', 'browser-storage', error);
      return null;
    }
  };

  try {
    // Drain an older queued mirror first, then inspect every existing source.
    // The store-provided snapshot is included even if localStorage reads fail.
    await flushPortfolioStateRecoveryScope(scope);

    const storage = getBrowserStorage();
    let localCurrent: Record<string, unknown> | null = null;
    let localRecovery: Record<string, unknown> | null = null;
    try {
      localCurrent = parsePortfolioStateSnapshot(storage?.getItem(scopedStorageKey(STORAGE_KEY_STATE, scope)) ?? null);
      localRecovery = parsePortfolioStateSnapshot(storage?.getItem(scopedStorageKey(STORAGE_KEY_STATE_RECOVERY, scope)) ?? null);
    } catch (error) {
      logSafeDiagnostic('warn', 'browser-storage', error);
    }

    const indexed = await readPortfolioStateRecoveryRecordsFromIndexedDB(scope);
    const previousCandidate = toStoredSnapshot(previousState);
    const previousSnapshot = selectNewestPortfolioStateSnapshots([
      previousCandidate,
      localCurrent,
      indexed.current,
      localRecovery,
      indexed.recovery,
      portfolioStateSnapshotCacheByScope.get(scope) ?? null
    ]).current;
    let nextSnapshot = toStoredSnapshot(state);
    if (!previousSnapshot || !nextSnapshot) return false;

    // A monotonically newer local checkpoint makes the IndexedDB row win the
    // normal startup snapshot selection even when the device clock moved back.
    const priorTimes = [previousSnapshot.lastUpdated, nextSnapshot.lastUpdated]
      .map(Number)
      .filter((value) => Number.isSafeInteger(value) && value > 0 && value < Number.MAX_SAFE_INTEGER);
    const savedAt = Math.max(Date.now(), ...priorTimes.map((value) => value + 1));
    if (!Number.isSafeInteger(savedAt)) return false;
    nextSnapshot.lastUpdated = savedAt;

    const resetRecovery = isExplicitPortfolioReset(nextSnapshot);
    // First commit the complete cache-bearing snapshot. This is the durable
    // fallback if sidecar persistence or the compact follow-up transaction fails.
    await writePortfolioStateRecoveryRecordsToIndexedDB(
      nextSnapshot,
      resetRecovery ? nextSnapshot : previousSnapshot,
      scope,
      resetRecovery
    );

    if (savePortfolioDerivedCache(state as Partial<PortfolioState>, savedAt, scope)) {
      const compactCurrent = stripPortfolioDerivedCacheFields(nextSnapshot);
      const compactRecovery = stripPortfolioDerivedCacheFields(previousSnapshot);
      try {
        // The cache sidecar now owns volatile observations. Replace the complete
        // IndexedDB records only after the sidecar is durable; the preceding
        // transaction remains a complete recovery point if this rewrite fails.
        await writePortfolioStateRecoveryRecordsToIndexedDB(
          compactCurrent,
          resetRecovery ? compactCurrent : compactRecovery,
          scope,
          resetRecovery
        );
        nextSnapshot = compactCurrent;
      } catch (error) {
        logSafeDiagnostic('warn', 'browser-storage', error);
      }
    }

    // The durable current and last-known-good records now exist together.
    // Update the runtime cache before best-effort localStorage mirroring.
    (state as unknown as Record<string, unknown>)['lastUpdated'] = savedAt;
    portfolioStateSnapshotCacheByScope.set(scope, nextSnapshot);

    if (storage) {
      try {
        // This duplicate is redundant only after the IndexedDB transaction above
        // committed both rows. Removing it can reclaim the quota that blocked
        // the original synchronous save.
        storage.removeItem(scopedStorageKey(STORAGE_KEY_STATE_RECOVERY, scope));
      } catch (error) {
        logSafeDiagnostic('warn', 'browser-storage', error);
      }
      try {
        storage.setItem(
          scopedStorageKey(STORAGE_KEY_STATE, scope),
          encodePortfolioStateSnapshotJson(JSON.stringify(nextSnapshot))
        );
      } catch (error) {
        // IndexedDB is already authoritative and startup can hydrate from it.
        logSafeDiagnostic('warn', 'browser-storage', error);
      }
    }
    return true;
  } catch (error) {
    logSafeDiagnostic('error', 'browser-storage', error);
    return false;
  }
}

/**
 * Loads application state from localStorage, merging it with the supplied
 * fallback. This service is deliberately UI-agnostic: it never reads or mutates
 * DOM elements, so it can safely run before the application is mounted.
 */
export function loadSavedState<T extends object>(fallback: T): T {
  try {
    const storage = getBrowserStorage();
    if (!storage) {
      const cached = portfolioStateSnapshotCacheByScope.get(activePortfolioStorageScope);
      return cached
        ? mergeSavedPortfolioState(fallback, cached, null, activePortfolioStorageScope)
        : fallback;
    }

    const canonicalKey = scopedStorageKey(STORAGE_KEY_STATE);
    // Recovery stays within the active account namespace. Guest/offline scopes
    // can never inspect the owner's legacy or recovery records.
    const candidates = [
      canonicalKey,
      scopedStorageKey(STORAGE_KEY_STATE_RECOVERY)
    ];
    for (const key of candidates) {
      let raw: string | null;
      try {
        raw = storage.getItem(key);
      } catch (err) {
        logSafeDiagnostic('warn', 'browser-storage', err);
        const cached = portfolioStateSnapshotCacheByScope.get(activePortfolioStorageScope);
        return mergeSavedPortfolioState(
          fallback,
          cached ?? {},
          storage,
          activePortfolioStorageScope
        );
      }
      if (!raw || !raw.trim()) continue;

      const parsed = parsePortfolioStateSnapshot(raw);
      if (!parsed) {
        if (key === canonicalKey) {
          try {
            JSON.parse(raw);
          } catch (err) {
            logSafeDiagnostic('warn', 'browser-storage', err);
          }
        }
        continue;
      }

      const cached = portfolioStateSnapshotCacheByScope.get(activePortfolioStorageScope);
      const newest = selectNewestPortfolioStateSnapshots([parsed, cached ?? null]).current ?? parsed;
      if (key !== canonicalKey || newest !== parsed) {
        try {
          // Repair only after comparing the local candidate with the latest
          // same-scope snapshot cached from IndexedDB. A stale local recovery
          // row must never replace a newer account snapshot.
          storage.setItem(canonicalKey, encodePortfolioStateSnapshotJson(JSON.stringify(newest)));
          if (key !== canonicalKey) {
            console.warn('Recovered the local portfolio snapshot from the newest scoped recovery record.');
          }
        } catch (error) {
          logSafeDiagnostic('warn', 'browser-storage', error);
        }
      }
      const persistedState = { ...newest };
      // Credentials and independently persisted history are not part of the startup snapshot.
      delete persistedState.gatewaySecret;
      delete persistedState.brokerExecutedTrades;
      delete persistedState.cashflows;
      return mergeSavedPortfolioState(fallback, persistedState, storage, activePortfolioStorageScope);
    }

    const cached = portfolioStateSnapshotCacheByScope.get(activePortfolioStorageScope);
    if (cached) return mergeSavedPortfolioState(fallback, cached, storage, activePortfolioStorageScope);
    const legacy = parseJsonRecord(storage.getItem(scopedStorageKey(STORAGE_KEY_LEGACY_STATE)));
    if (legacy) return mergeSavedPortfolioState(fallback, legacy, storage, activePortfolioStorageScope);
    return fallback;
  } catch (err) {
    logSafeDiagnostic('warn', 'browser-storage', err);
    const cached = portfolioStateSnapshotCacheByScope.get(activePortfolioStorageScope);
    return mergeSavedPortfolioState(
      fallback,
      cached ?? {},
      null,
      activePortfolioStorageScope
    );
  }
}

export async function clearLocalData(): Promise<void> {
  const storage = getBrowserStorage();
  portfolioDerivedCacheMemoryByScope.delete(activePortfolioStorageScope);
  try {
    storage?.removeItem(scopedStorageKey(STORAGE_KEY_LEGACY_STATE));
    storage?.removeItem(scopedStorageKey(STORAGE_KEY_STATE));
    storage?.removeItem(scopedStorageKey(STORAGE_KEY_STATE_RECOVERY));
    storage?.removeItem(scopedStorageKey(STORAGE_KEY_DERIVED_CACHE));
    portfolioDerivedCacheMemoryByScope.delete(activePortfolioStorageScope);
  } catch (err) {
    logSafeDiagnostic('error', 'browser-storage', err);
  }
  await clearPortfolioStateRecoveryPersistence(activePortfolioStorageScope);
}

