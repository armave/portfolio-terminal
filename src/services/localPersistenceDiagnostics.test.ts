import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLocalPersistenceDiagnostics } from './localPersistenceDiagnostics';
import { buildScopedStorageKey } from './portfolioStorageNamespace';

afterEach(() => {
  vi.unstubAllGlobals();
});

function createStorage(values: Map<string, string>) {
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => values.set(key, String(value))),
    removeItem: vi.fn((key: string) => { values.delete(key); })
  } as unknown as Storage;
}

function createUninitializedIndexedDb() {
  const abort = vi.fn();
  const open = vi.fn(() => {
    const request = {
      result: undefined,
      error: null as DOMException | null,
      transaction: { abort },
      onupgradeneeded: null as ((event: Event) => void) | null,
      onsuccess: null as ((event: Event) => void) | null,
      onerror: null as ((event: Event) => void) | null,
      onblocked: null as ((event: Event) => void) | null
    };
    queueMicrotask(() => {
      request.onupgradeneeded?.call(request, new Event('upgradeneeded'));
      request.error = new DOMException('Creation aborted for read-only inspection.', 'AbortError');
      request.onerror?.call(request, new Event('error'));
    });
    return request as unknown as IDBOpenDBRequest;
  });
  return { factory: { open } as unknown as IDBFactory, open, abort };
}

function createExistingIndexedDb(keys: string[]) {
  const presentKeys = new Set(keys);
  let keyReads = 0;
  const transaction = {
    abort: vi.fn(),
    oncomplete: null as ((event: Event) => void) | null,
    onerror: null as ((event: Event) => void) | null,
    onabort: null as ((event: Event) => void) | null,
    objectStore: () => store
  };
  const store = {
    get: vi.fn(() => { throw new Error('Diagnostics must not read IndexedDB values.'); }),
    getKey: vi.fn((key: string) => {
      const request = {
        result: undefined as IDBValidKey | undefined,
        error: null,
        onsuccess: null as ((event: Event) => void) | null,
        onerror: null as ((event: Event) => void) | null
      };
      keyReads += 1;
      queueMicrotask(() => {
        request.result = presentKeys.has(key) ? key : undefined;
        request.onsuccess?.call(request, new Event('success'));
      });
      if (keyReads === 4) {
        queueMicrotask(() => transaction.oncomplete?.call(transaction, new Event('complete')));
      }
      return request as unknown as IDBRequest<IDBValidKey | undefined>;
    })
  };
  const database = {
    transaction: vi.fn(() => transaction),
    close: vi.fn(),
    onversionchange: null
  } as unknown as IDBDatabase;
  const open = vi.fn(() => {
    const request = {
      result: database,
      error: null,
      onupgradeneeded: null as ((event: Event) => void) | null,
      onsuccess: null as ((event: Event) => void) | null,
      onerror: null as ((event: Event) => void) | null,
      onblocked: null as ((event: Event) => void) | null
    };
    queueMicrotask(() => request.onsuccess?.call(request, new Event('success')));
    return request as unknown as IDBOpenDBRequest;
  });
  return { factory: { open } as unknown as IDBFactory, open, database, store, transaction };
}

describe('local persistence diagnostics', () => {
  it('reports active-scope local records without reading or rewriting financial data', async () => {
    const scope = 'guest:diagnostics-local';
    const values = new Map<string, string>([
      [buildScopedStorageKey('margin_portfolio_state_dynamic_v2', scope), JSON.stringify({ activeView: 'COMBINED' })],
      [buildScopedStorageKey('margin_portfolio_state_dynamic_v2_recovery_v1', scope), JSON.stringify({ activeView: 'BALANCE' })],
      [buildScopedStorageKey('portfolio_closed_history_v1', scope), JSON.stringify({ brokerExecutedTrades: [], cashflows: [] })],
      [buildScopedStorageKey('portfolio_closed_history_v1_recovery_v1', scope), JSON.stringify({ brokerExecutedTrades: [], cashflows: [] })]
    ]);
    const storage = createStorage(values);
    const idb = createUninitializedIndexedDb();
    const initial = Array.from(values.entries()).sort(([left], [right]) => left.localeCompare(right));
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('indexedDB', idb.factory);

    const diagnostics = await getLocalPersistenceDiagnostics(scope, () => scope);

    expect(diagnostics).toMatchObject({
      portfolioSnapshot: 'present',
      portfolioRecovery: 'present',
      closedHistory: 'present',
      closedHistoryRecovery: 'present',
      indexedDbStatus: 'not_initialized'
    });
    expect(values.size).toBe(initial.length);
    expect(Array.from(values.entries()).sort(([left], [right]) => left.localeCompare(right))).toEqual(initial);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(idb.open).toHaveBeenCalledWith('portfolio-terminal-history-cache::guest%3Adiagnostics-local');
    expect(idb.abort).toHaveBeenCalledTimes(1);
  });

  it('distinguishes malformed snapshot data from a missing recovery copy and does not repair it', async () => {
    const scope = 'guest:diagnostics-malformed';
    const values = new Map<string, string>([
      [buildScopedStorageKey('margin_portfolio_state_dynamic_v2', scope), '{malformed-snapshot']
    ]);
    const storage = createStorage(values);
    const idb = createUninitializedIndexedDb();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('indexedDB', idb.factory);
    const before = Array.from(values.entries());

    const diagnostics = await getLocalPersistenceDiagnostics(scope, () => scope);

    expect(diagnostics.portfolioSnapshot).toBe('unreadable');
    expect(diagnostics.portfolioRecovery).toBe('missing');
    expect(diagnostics.closedHistoryRecovery).toBe('missing');
    expect(Array.from(values.entries())).toEqual(before);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
  });

  it('reports empty stored values as unreadable rather than missing', async () => {
    const scope = 'guest:diagnostics-empty-records';
    const values = new Map<string, string>([
      [buildScopedStorageKey('margin_portfolio_state_dynamic_v2', scope), ''],
      [buildScopedStorageKey('margin_portfolio_state_dynamic_v2_recovery_v1', scope), ''],
      [buildScopedStorageKey('portfolio_closed_history_v1', scope), ''],
      [buildScopedStorageKey('portfolio_closed_history_v1_recovery_v1', scope), '']
    ]);
    vi.stubGlobal('localStorage', createStorage(values));
    vi.stubGlobal('indexedDB', createUninitializedIndexedDb().factory);

    const diagnostics = await getLocalPersistenceDiagnostics(scope, () => scope);

    expect(diagnostics).toMatchObject({
      portfolioSnapshot: 'unreadable',
      portfolioRecovery: 'unreadable',
      closedHistory: 'unreadable',
      closedHistoryRecovery: 'unreadable',
      indexedDbStatus: 'not_initialized'
    });
  });

  it('uses key-only IndexedDB reads and exposes no record values', async () => {
    const scope = 'owner';
    const storage = createStorage(new Map());
    const idb = createExistingIndexedDb(['portfolio-state-v1', 'portfolio-state-v1:last-known-good']);
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('indexedDB', idb.factory);

    const diagnostics = await getLocalPersistenceDiagnostics(scope, () => scope);

    expect(diagnostics).toMatchObject({
      portfolioSnapshot: 'present',
      portfolioRecovery: 'present',
      closedHistory: 'missing',
      closedHistoryRecovery: 'missing',
      indexedDbStatus: 'available'
    });
    expect(idb.store.getKey).toHaveBeenCalledTimes(4);
    expect(idb.store.get).not.toHaveBeenCalled();
    expect(idb.database.close).toHaveBeenCalledTimes(1);
  });

  it('discards status observations when the active workspace changes during IndexedDB inspection', async () => {
    const scope = 'guest:previous';
    let currentScope = scope;
    const storage = createStorage(new Map());
    const idb = createExistingIndexedDb([]);
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('indexedDB', idb.factory);

    const pending = getLocalPersistenceDiagnostics(scope, () => currentScope);
    currentScope = 'guest:next';
    const diagnostics = await pending;

    expect(diagnostics).toMatchObject({
      portfolioSnapshot: 'unavailable',
      portfolioRecovery: 'unavailable',
      closedHistory: 'unavailable',
      closedHistoryRecovery: 'unavailable',
      indexedDbStatus: 'error'
    });
  });

  it('reports unavailable recovery surfaces instead of claiming they are missing when IndexedDB is unsupported', async () => {
    const scope = 'guest:unsupported';
    const storage = createStorage(new Map([
      [buildScopedStorageKey('margin_portfolio_state_dynamic_v2', scope), JSON.stringify({ activeView: 'COMBINED' })]
    ]));
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('indexedDB', undefined);

    const diagnostics = await getLocalPersistenceDiagnostics(scope, () => scope);

    expect(diagnostics.portfolioSnapshot).toBe('present');
    expect(diagnostics.portfolioRecovery).toBe('unavailable');
    expect(diagnostics.closedHistory).toBe('unavailable');
    expect(diagnostics.closedHistoryRecovery).toBe('unavailable');
    expect(diagnostics.indexedDbStatus).toBe('unsupported');
  });
});
