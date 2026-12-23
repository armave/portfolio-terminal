import { describe, expect, it, vi } from 'vitest';
import { createCloudStateSyncRuntime } from './cloudStateSyncRuntime';
import { getCloudSyncDiagnostics } from './cloudSyncDiagnostics';

describe('cloud state compact serialization', () => {
  it('preserves the immutable source sale-event link when compacting closed trades', async () => {
    let encryptedPlaintext = '';
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async (plaintext) => {
        encryptedPlaintext = plaintext;
        return 'aesgcm:v2:test-ciphertext:test-nonce';
      },
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: () => 2,
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: (operation) => operation(1)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async () => new Response(
        JSON.stringify({ success: true, revision: 2 }),
        { status: 200, headers: { ETag: '"2"' } }
      )
    });

    const result = await runtime.pushCloudState({
      gatewaySecret: 'must-not-sync',
      apiKeys: {
        finnhub: 'finnhub-secret',
        twelveData: 'twelve-data-secret',
        alphaVantage: 'alpha-vantage-secret',
        rapidApiYahoo: 'rapidapi-secret',
        gemini: 'gemini-secret',
        gistToken: 'github-pat-secret',
        gistId: 'private-gist-id'
      },
      brokerExecutedTrades: [{ id: 'history-trade-1', raw: { providerPayload: 'history-only' } }],
      cashflows: [{ id: 'history-cashflow-1', amount: 50 }],
      closedHistory: [{ id: 'duplicate-history-row' }],
      closedTrades: [{
        id: 'closed-1',
        transactionEventId: 'sale-event-42',
        ticker: 'AAPL',
        shares: 2,
        avgBuyPrice: 100,
        sellPrice: 120,
        grossProfit: 40,
        commissions: 1.2,
        netProfit: 38.8,
        raw: { providerPayload: 'must-not-sync' }
      }]
    }, { secret: 'test-secret' });

    expect(result).toBe(true);
    const serialized = JSON.parse(encryptedPlaintext);
    expect(serialized.closedTrades).toHaveLength(1);
    expect(serialized.closedTrades[0]).toMatchObject({
      id: 'closed-1',
      transactionEventId: 'sale-event-42',
      ticker: 'AAPL',
      shares: 2,
      avgBuyPrice: 100,
      sellPrice: 120,
      commissions: 1.2,
      grossProfit: 40,
      netProfit: 38.8
    });
    expect(serialized).not.toHaveProperty('gatewaySecret');
    expect(serialized).not.toHaveProperty('apiKeys');
    expect(serialized).not.toHaveProperty('brokerExecutedTrades');
    expect(serialized).not.toHaveProperty('cashflows');
    expect(serialized).not.toHaveProperty('closedHistory');
    expect(serialized.closedTrades[0]).not.toHaveProperty('raw');
  });

  it('allows a compacted snapshot larger than the former 3.5 MB client limit', async () => {
    let encryptedPlaintext = '';
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async (plaintext) => {
        encryptedPlaintext = plaintext;
        return 'aesgcm:v2:test-ciphertext:test-nonce';
      },
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: () => 2,
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: (operation) => operation(1)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async () => new Response(
        JSON.stringify({ success: true, revision: 2 }),
        { status: 200, headers: { ETag: '\"2\"' } }
      )
    });

    const largeLegacyField = 'x'.repeat(3_600 * 1024);
    const result = await runtime.pushCloudState({
      activeView: 'GOOGL',
      largeLegacyField
    }, { secret: 'test-secret' });

    expect(result).toBe(true);
    expect(encryptedPlaintext).toContain(largeLegacyField);
  });
});


describe('cloud state sync options', () => {
  it('prefers an explicit state and falls back to the latest state getter', async () => {
    const encryptedStates: string[] = [];
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'active-secret',
      encryptCloudPayload: async (plaintext) => {
        encryptedStates.push(plaintext);
        return 'aesgcm:v2:test-ciphertext:test-nonce';
      },
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: () => 2,
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: (operation) => operation(1)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async () => new Response(
        JSON.stringify({ success: true, revision: 2 }),
        { status: 200, headers: { ETag: '"2"' } }
      )
    });

    let getterCalls = 0;
    const explicitState = { activeView: 'AAPL', balance: 100 };
    const explicitResult = await runtime.syncCloudState('push', {
      state: explicitState,
      getState: () => {
        getterCalls += 1;
        return { activeView: 'SHOULD_NOT_BE_USED', balance: 999 };
      },
      secret: 'explicit-state-secret'
    });

    expect(explicitResult).toBe(true);
    expect(getterCalls).toBe(0);
    expect(JSON.parse(encryptedStates[0])).toMatchObject(explicitState);

    const getterState = { activeView: 'MSFT', balance: -200 };
    const getterResult = await runtime.syncCloudState('push', {
      getState: () => {
        getterCalls += 1;
        return getterState;
      },
      secret: 'getter-state-secret'
    });

    expect(getterResult).toBe(true);
    expect(getterCalls).toBe(1);
    expect(JSON.parse(encryptedStates[1])).toMatchObject(getterState);
  });
});


describe('bounded cloud startup requests', () => {
  it('applies the authenticated startup snapshot through normal decrypt, validation and revision commit without another state request', async () => {
    const savedStates: Array<Record<string, unknown>> = [];
    const acceptedRevisions: number[] = [];
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const prepareCloudDecryptionKey = vi.fn(async () => undefined);
    const onSnapshotApplied = vi.fn();
    const expectedState = {
      balance: 900,
      activeView: 'AAPL',
      positions: { AAPL: { shares: 2 } }
    };
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'aesgcm:v2:test-ciphertext:nonce',
      decryptCloudPayload: vi.fn(async () => ({
        plaintext: JSON.stringify(expectedState),
        legacy: false
      })),
      prepareCloudDecryptionKey,
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        const revision = etag ? Number(etag.replaceAll('"', '')) : NaN;
        return Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
      },
      revisionCoordinator: {
        recordPulledRevision: (revision) => acceptedRevisions.push(revision),
        setRevision: () => {},
        enqueueWrite: (operation) => operation(0)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: (state) => { savedStates.push(state); return true; },
      normalizeFreedomTrades: () => [],
      fetchImpl
    });

    await expect(runtime.pullCloudState({
      secret: 'test-secret',
      state: { balance: 100 },
      startupSnapshot: {
        state: { encryptedPayload: 'aesgcm:v2:encrypted-startup-state' },
        stateRevision: 8
      },
      cloudAuthoritative: true,
      allowCloudWrites: false,
      onSnapshotApplied,
      showToast: () => {},
      logAppMessage: () => {}
    })).resolves.toMatchObject(expectedState);

    expect(prepareCloudDecryptionKey).toHaveBeenCalledWith('test-secret');
    expect(savedStates).toHaveLength(1);
    expect(savedStates[0]).toMatchObject(expectedState);
    expect(acceptedRevisions).toEqual([8]);
    expect(onSnapshotApplied).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('falls back to the supplied local workspace when a cloud pull never returns headers', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        })
      ) as unknown as typeof fetch;
      const runtime = createCloudStateSyncRuntime({
        workerProxyUrl: 'https://portfolio.example.test',
        getActiveGatewaySecret: () => 'test-secret',
        encryptCloudPayload: async () => 'aesgcm:v2:test-ciphertext:nonce',
        decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
        readCloudRevision: () => null,
        revisionCoordinator: {
          recordPulledRevision: () => {},
          setRevision: () => {},
          enqueueWrite: (operation) => operation(0)
        },
        processRollovers: () => false,
        loadSavedState: (fallback) => fallback,
        loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
        saveState: () => true,
        normalizeFreedomTrades: () => [],
        fetchImpl,
        requestTimeoutMs: 25
      });
      const statuses: string[] = [];
      const localState = { balance: 321, activeView: 'BALANCE' };
      const pull = runtime.pullCloudState({
        secret: 'test-secret',
        state: localState,
        showToast: () => {},
        logAppMessage: () => {},
        onStatusChange: (status) => statuses.push(status)
      });
      const result = expect(pull).resolves.toMatchObject(localState);

      await vi.advanceTimersByTimeAsync(25);
      await result;

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1].signal.aborted).toBe(true);
      expect(statuses).toEqual(['error']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bypasses browser HTTP caches for state and closed-history reads', async () => {
    const requests: Array<{ path: string; cache: RequestCache | undefined }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      requests.push({ path: new URL(url).pathname, cache: init?.cache });
      return new Response(JSON.stringify({ error: 'Not found.' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ETag: '"0"' }
      });
    }) as unknown as typeof fetch;
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'aesgcm:v2:test-ciphertext:nonce',
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: (operation) => operation(0)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl
    });

    await runtime.pullCloudState({
      secret: 'test-secret',
      state: {},
      showToast: () => {},
      logAppMessage: () => {}
    });
    await runtime.pullCloudHistory('test-secret');

    expect(requests).toEqual([
      { path: '/api/state', cache: 'no-store' },
      { path: '/api/history', cache: 'no-store' }
    ]);
  });

  it('accepts an empty cloud record as a confirmed baseline for first-time sync', async () => {
    const statuses: string[] = [];
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'aesgcm:v2:test-ciphertext:nonce',
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: (operation) => operation(0)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async () => new Response(JSON.stringify({ error: 'Not found.' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ETag: '"0"' }
      })
    });

    await expect(runtime.syncCloudState('pull', {
      secret: 'test-secret',
      state: { balance: 400 },
      showToast: () => {},
      logAppMessage: () => {},
      onStatusChange: (status) => statuses.push(status)
    })).resolves.toBe(true);
    expect(statuses).toEqual(['synced']);
  });

  it('applies the same deadline to response-body consumption', async () => {
    vi.useFakeTimers();
    try {
      const response = {
        ok: true,
        status: 200,
        headers: new Headers({ ETag: '"1"' }),
        json: () => new Promise<unknown>(() => {})
      } as Response;
      const fetchImpl = vi.fn().mockResolvedValue(response) as unknown as typeof fetch;
      const runtime = createCloudStateSyncRuntime({
        workerProxyUrl: 'https://portfolio.example.test',
        getActiveGatewaySecret: () => 'test-secret',
        encryptCloudPayload: async () => 'aesgcm:v2:test-ciphertext:nonce',
        decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
        readCloudRevision: () => null,
        revisionCoordinator: {
          recordPulledRevision: () => {},
          setRevision: () => {},
          enqueueWrite: (operation) => operation(0)
        },
        processRollovers: () => false,
        loadSavedState: (fallback) => fallback,
        loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
        saveState: () => true,
        normalizeFreedomTrades: () => [],
        fetchImpl,
        requestTimeoutMs: 25
      });
      const localState = { balance: 654, activeView: 'AAPL' };
      const pull = runtime.pullCloudState({
        secret: 'test-secret',
        state: localState,
        showToast: () => {},
        logAppMessage: () => {}
      });
      const result = expect(pull).resolves.toMatchObject(localState);

      await vi.advanceTimersByTimeAsync(25);
      await result;
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cloud state request cache reset', () => {
  it('clears the latched conflict so a new authenticated session can push', async () => {
    let conflict = true;
    const methods: string[] = [];
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async plaintext => plaintext,
      decryptCloudPayload: async payload => ({ plaintext: payload, legacy: false }),
      readCloudRevision: headers => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: operation => operation(0)
      },
      processRollovers: () => false,
      loadSavedState: fallback => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async (_input, init) => {
        const method = String(init?.method || 'GET').toUpperCase();
        methods.push(method);
        if (method === 'POST' && conflict) {
          return new Response(JSON.stringify({ error: 'stale revision' }), {
            status: 409, headers: { ETag: '"1"' }
          });
        }
        return new Response(JSON.stringify({ success: true, revision: 2 }), {
          status: 200, headers: { 'Content-Type': 'application/json', ETag: '"2"' }
        });
      }
    });

    const options = {
      secret: 'test-secret',
      showToast: () => {},
      logAppMessage: () => {}
    };
    await expect(runtime.pushCloudState({ balance: 100 }, options)).resolves.toBe(false);
    expect(methods.filter(method => method === 'POST')).toHaveLength(1);

    runtime.clearRequestCache();
    conflict = false;
    await expect(runtime.pushCloudState({ balance: 100 }, options)).resolves.toBe(true);
    expect(methods.filter(method => method === 'POST')).toHaveLength(2);
  });
});

describe('startup cloud snapshot revision cache', () => {
  const remoteState = { balance: 400, activeView: 'AAPL' };

  function createCacheStorage() {
    const values = new Map<string, string>();
    return {
      storage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value); }
      },
      values
    };
  }

  async function waitForAcceptedSnapshotCache(
    cache: ReturnType<typeof createCacheStorage>,
    scope: string
  ): Promise<void> {
    const key = `portfolio_cloud_snapshot_cache_v1::${scope}`;
    for (let attempt = 0; attempt < 20 && !cache.values.has(key); attempt += 1) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    expect(cache.values.has(key)).toBe(true);
  }

  async function waitForAcceptedSnapshotRevision(
    cache: ReturnType<typeof createCacheStorage>,
    scope: string,
    revision: number
  ): Promise<void> {
    const key = `portfolio_cloud_snapshot_cache_v1::${scope}`;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const raw = cache.values.get(key);
      if (raw && JSON.parse(raw).revision === revision) return;
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    const raw = cache.values.get(key);
    expect(raw ? JSON.parse(raw).revision : null).toBe(revision);
  }

  function createRuntime(
    fetchImpl: typeof fetch,
    storage: Pick<Storage, 'getItem' | 'setItem'>,
    getScope: () => string
  ) {
    return createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async plaintext => plaintext,
      decryptCloudPayload: async payload => ({ plaintext: payload, legacy: false }),
      readCloudRevision: headers => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: (() => {
        let revision = 0;
        return {
          getRevision: () => revision,
          recordPulledRevision: (next: number) => { revision = next; },
          setRevision: (next: number) => { revision = next; },
          enqueueWrite: <T>(operation: (expectedRevision: number) => Promise<T>) => operation(revision)
        };
      })(),
      processRollovers: () => false,
      loadSavedState: fallback => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl,
      storage,
      getSnapshotCacheScope: getScope,
      digestCloudSnapshot: async canonicalSnapshot => {
        let hash = 0x811c9dc5;
        for (let index = 0; index < canonicalSnapshot.length; index += 1) {
          hash = Math.imul(hash ^ canonicalSnapshot.charCodeAt(index), 0x01000193);
        }
        return (hash >>> 0).toString(16).padStart(8, '0').repeat(8);
      }
    });
  }

  it('reuses only a locally matching snapshot when the authenticated cloud ETag is unchanged', async () => {
    const cache = createCacheStorage();
    const firstRequests: string[] = [];
    const firstFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      firstRequests.push(String(init?.method || 'GET').toUpperCase());
      return new Response(JSON.stringify({ encryptedPayload: JSON.stringify(remoteState) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"12"' }
      });
    }) as unknown as typeof fetch;
    const firstRuntime = createRuntime(firstFetch, cache.storage, () => 'owner');

    await firstRuntime.pullCloudState({
      secret: 'test-secret',
      state: remoteState,
      showToast: () => {},
      logAppMessage: () => {}
    });
    expect(firstRequests).toEqual(['GET']);
    await waitForAcceptedSnapshotCache(cache, 'owner');

    const startupRequests: string[] = [];
    const startupFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      startupRequests.push(method);
      return new Response(null, { status: 200, headers: { ETag: '"12"' } });
    }) as unknown as typeof fetch;
    const startupRuntime = createRuntime(startupFetch, cache.storage, () => 'owner');
    const applied = vi.fn();
    const statuses: string[] = [];
    let pullSucceeded = false;

    await startupRuntime.pullCloudState({
      secret: 'test-secret',
      state: remoteState,
      getState: () => remoteState,
      cloudAuthoritative: true,
      skipUnchangedSnapshotOnStartup: true,
      onSnapshotApplied: applied,
      onStatusChange: status => statuses.push(status),
      showToast: () => {},
      logAppMessage: () => {}
    }, success => { pullSucceeded = success; });

    expect(startupRequests).toEqual(['HEAD']);
    expect(pullSucceeded).toBe(true);
    expect(statuses).toEqual(['synced']);
    expect(applied).toHaveBeenCalledTimes(1);
  });

  it('skips the startup payload only after the bundled revision and local snapshot fingerprint match', async () => {
    const cache = createCacheStorage();
    const initialFetch = vi.fn(async () => new Response(
      JSON.stringify({ encryptedPayload: JSON.stringify(remoteState) }),
      { status: 200, headers: { ETag: '"12"' } }
    )) as unknown as typeof fetch;
    await createRuntime(initialFetch, cache.storage, () => 'owner').pullCloudState({
      secret: 'test-secret',
      state: remoteState,
      showToast: () => {},
      logAppMessage: () => {}
    });
    await waitForAcceptedSnapshotCache(cache, 'owner');

    const skippedFetch = vi.fn() as unknown as typeof fetch;
    const applied = vi.fn();
    const statuses: string[] = [];
    await createRuntime(skippedFetch, cache.storage, () => 'owner').pullCloudState({
      secret: 'test-secret',
      state: remoteState,
      getState: () => remoteState,
      cloudAuthoritative: true,
      skipUnchangedSnapshotOnStartup: true,
      startupSnapshot: {
        state: null,
        stateRevision: 12,
        stateUnchanged: true,
        statePresent: true
      },
      onSnapshotApplied: applied,
      onStatusChange: status => statuses.push(status),
      showToast: () => {},
      logAppMessage: () => {}
    });

    expect(skippedFetch).not.toHaveBeenCalled();
    expect(applied).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(['synced']);
  });

  it('downloads and applies the full encrypted state when a bundled revision hint has no matching local fingerprint', async () => {
    const cache = createCacheStorage();
    const initialFetch = vi.fn(async () => new Response(
      JSON.stringify({ encryptedPayload: JSON.stringify(remoteState) }),
      { status: 200, headers: { ETag: '"12"' } }
    )) as unknown as typeof fetch;
    await createRuntime(initialFetch, cache.storage, () => 'owner').pullCloudState({
      secret: 'test-secret',
      state: remoteState,
      showToast: () => {},
      logAppMessage: () => {}
    });
    await waitForAcceptedSnapshotCache(cache, 'owner');

    const latestState = { ...remoteState, balance: Number(remoteState.balance ?? 0) + 100 };
    const requests: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(String(init?.method || 'GET').toUpperCase());
      return new Response(JSON.stringify({ encryptedPayload: JSON.stringify(latestState) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"13"' }
      });
    }) as unknown as typeof fetch;
    const saved: Array<Record<string, unknown>> = [];
    await createRuntime(fetchImpl, cache.storage, () => 'owner').pullCloudState({
      secret: 'test-secret',
      state: { ...remoteState, balance: -1 },
      getState: () => ({ ...remoteState, balance: -1 }),
      cloudAuthoritative: true,
      skipUnchangedSnapshotOnStartup: true,
      startupSnapshot: {
        state: null,
        stateRevision: 12,
        stateUnchanged: true,
        statePresent: true
      },
      pullCloudAndRewriteLocal: state => { saved.push(state); },
      showToast: () => {},
      logAppMessage: () => {}
    });

    expect(requests).toEqual(['GET']);
    expect(saved[0]).toMatchObject(latestState);
  });

  it('refreshes the startup marker after a successful revisioned portfolio write', async () => {
    const cache = createCacheStorage();
    const initialState = { balance: 400, activeView: 'AAPL' };
    const updatedState = { balance: 425, activeView: 'AAPL' };
    const requests: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      requests.push(method);
      if (method === 'GET') {
        return new Response(JSON.stringify({ encryptedPayload: JSON.stringify(initialState) }), {
          status: 200, headers: { 'Content-Type': 'application/json', ETag: '"12"' }
        });
      }
      if (method === 'POST') {
        expect(new Headers(init?.headers).get('If-Match')).toBe('"12"');
        return new Response(JSON.stringify({ success: true }), { status: 200, headers: { ETag: '"13"' } });
      }
      throw new Error('Unexpected request method: ' + method);
    }) as unknown as typeof fetch;
    const runtime = createRuntime(fetchImpl, cache.storage, () => 'owner');

    await runtime.pullCloudState({
      secret: 'test-secret', state: initialState, showToast: () => {}, logAppMessage: () => {}
    });
    await waitForAcceptedSnapshotRevision(cache, 'owner', 12);
    await expect(runtime.pushCloudState(updatedState, {
      secret: 'test-secret', showToast: () => {}, logAppMessage: () => {}
    })).resolves.toBe(true);
    await waitForAcceptedSnapshotRevision(cache, 'owner', 13);

    const startupRequests: string[] = [];
    const startupFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      startupRequests.push(String(init?.method || 'GET').toUpperCase());
      return new Response(null, { status: 200, headers: { ETag: '"13"' } });
    }) as unknown as typeof fetch;
    await createRuntime(startupFetch, cache.storage, () => 'owner').pullCloudState({
      secret: 'test-secret', state: updatedState, getState: () => updatedState,
      cloudAuthoritative: true, skipUnchangedSnapshotOnStartup: true,
      showToast: () => {}, logAppMessage: () => {}
    });

    expect(requests).toEqual(['GET', 'POST']);
    expect(startupRequests).toEqual(['HEAD']);
  });

  it('does not advance the startup marker when a successful write has no response revision', async () => {
    const cache = createCacheStorage();
    const initialState = { balance: 400, activeView: 'AAPL' };
    const updatedState = { balance: 425, activeView: 'AAPL' };
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (String(init?.method || 'GET').toUpperCase() === 'GET') {
        return new Response(JSON.stringify({ encryptedPayload: JSON.stringify(initialState) }), {
          status: 200, headers: { 'Content-Type': 'application/json', ETag: '"12"' }
        });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const runtime = createRuntime(fetchImpl, cache.storage, () => 'owner');
    await runtime.pullCloudState({
      secret: 'test-secret', state: initialState, showToast: () => {}, logAppMessage: () => {}
    });
    await waitForAcceptedSnapshotRevision(cache, 'owner', 12);
    await expect(runtime.pushCloudState(updatedState, {
      secret: 'test-secret', showToast: () => {}, logAppMessage: () => {}
    })).resolves.toBe(true);
    const key = 'portfolio_cloud_snapshot_cache_v1::owner';
    expect(JSON.parse(cache.values.get(key) as string).revision).toBe(12);
  });

  it('does not refresh the startup marker for writes that require separate verification', async () => {
    const cache = createCacheStorage();
    const initialState = { balance: 400, activeView: 'AAPL' };
    const updatedState = { balance: 425, activeView: 'AAPL' };
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (String(init?.method || 'GET').toUpperCase() === 'GET') {
        return new Response(JSON.stringify({ encryptedPayload: JSON.stringify(initialState) }), {
          status: 200, headers: { 'Content-Type': 'application/json', ETag: '"12"' }
        });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { ETag: '"13"' } });
    }) as unknown as typeof fetch;
    const runtime = createRuntime(fetchImpl, cache.storage, () => 'owner');
    await runtime.pullCloudState({
      secret: 'test-secret', state: initialState, showToast: () => {}, logAppMessage: () => {}
    });
    await waitForAcceptedSnapshotRevision(cache, 'owner', 12);
    await expect(runtime.pushCloudState(updatedState, {
      secret: 'test-secret', persistAcceptedSnapshotCache: false,
      showToast: () => {}, logAppMessage: () => {}
    })).resolves.toBe(true);
    const key = 'portfolio_cloud_snapshot_cache_v1::owner';
    expect(JSON.parse(cache.values.get(key) as string).revision).toBe(12);
  });

  it('falls back to a full GET when the server revision changes or the active account scope differs', async () => {
    const cache = createCacheStorage();
    const initialFetch = vi.fn(async () => new Response(JSON.stringify({
      encryptedPayload: JSON.stringify(remoteState)
    }), { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"12"' } })) as unknown as typeof fetch;
    await createRuntime(initialFetch, cache.storage, () => 'owner').pullCloudState({
      secret: 'test-secret', state: remoteState, showToast: () => {}, logAppMessage: () => {}
    });
    await waitForAcceptedSnapshotCache(cache, 'owner');

    const changedRevisionRequests: string[] = [];
    const changedRevisionFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      changedRevisionRequests.push(method);
      if (method === 'HEAD') return new Response(null, { status: 200, headers: { ETag: '"13"' } });
      return new Response(JSON.stringify({ encryptedPayload: JSON.stringify({ balance: 450 }) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"13"' }
      });
    }) as unknown as typeof fetch;
    await createRuntime(changedRevisionFetch, cache.storage, () => 'owner').pullCloudState({
      secret: 'test-secret', state: remoteState, cloudAuthoritative: true,
      skipUnchangedSnapshotOnStartup: true, showToast: () => {}, logAppMessage: () => {}
    });
    expect(changedRevisionRequests).toEqual(['HEAD', 'GET']);

    const differentCredentialRequests: string[] = [];
    const differentCredentialFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      differentCredentialRequests.push(String(init?.method || 'GET').toUpperCase());
      return new Response(JSON.stringify({ encryptedPayload: JSON.stringify(remoteState) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"12"' }
      });
    }) as unknown as typeof fetch;
    await createRuntime(differentCredentialFetch, cache.storage, () => 'owner').pullCloudState({
      secret: 'different-secret',
      state: remoteState,
      cloudAuthoritative: true,
      skipUnchangedSnapshotOnStartup: true,
      showToast: () => {},
      logAppMessage: () => {}
    });
    expect(differentCredentialRequests).toEqual(['GET']);

    const otherScopeRequests: string[] = [];
    const otherScopeFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      otherScopeRequests.push(String(init?.method || 'GET').toUpperCase());
      return new Response(JSON.stringify({ encryptedPayload: JSON.stringify(remoteState) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"12"' }
      });
    }) as unknown as typeof fetch;
    await createRuntime(otherScopeFetch, cache.storage, () => 'guest:another-account').pullCloudState({
      secret: 'test-secret', state: remoteState, cloudAuthoritative: true,
      skipUnchangedSnapshotOnStartup: true, showToast: () => {}, logAppMessage: () => {}
    });
    expect(otherScopeRequests).toEqual(['GET']);

    const missingRecordCache = createCacheStorage();
    await createRuntime(initialFetch, missingRecordCache.storage, () => 'owner').pullCloudState({
      secret: 'test-secret', state: remoteState, showToast: () => {}, logAppMessage: () => {}
    });
    await waitForAcceptedSnapshotCache(missingRecordCache, 'owner');
    const missingRecordRequests: string[] = [];
    const missingRecordFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      missingRecordRequests.push(method);
      if (method === 'HEAD') return new Response(null, { status: 404, headers: { ETag: '"0"' } });
      return new Response(JSON.stringify({ error: 'Not found.' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ETag: '"0"' }
      });
    }) as unknown as typeof fetch;
    const missingStatuses: string[] = [];
    let missingPullSucceeded = true;
    await createRuntime(missingRecordFetch, missingRecordCache.storage, () => 'owner').pullCloudState({
      secret: 'test-secret', state: remoteState, cloudAuthoritative: true,
      skipUnchangedSnapshotOnStartup: true,
      onStatusChange: status => missingStatuses.push(status),
      showToast: () => {}, logAppMessage: () => {}
    }, success => { missingPullSucceeded = success; });
    expect(missingRecordRequests).toEqual(['HEAD', 'GET']);
    expect(missingStatuses).toEqual(['conflict']);
    expect(missingPullSucceeded).toBe(false);
  });
});


describe('startup cloud pull local-edit protection', () => {
  const response = (status: number, payload: unknown, revision: number) => new Response(
    JSON.stringify(payload),
    {
      status,
      headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
    }
  );

  function createRuntime(remote: Record<string, unknown>) {
    const base = {
      positions: { AAPL: { ticker: 'AAPL', shares: 10 } },
      balance: 500,
      activeView: 'AAPL',
      selectedTicker: 'AAPL',
      lastRolloverTimestamp: 100,
      lastUpdated: 100
    };
    let resolveFetch!: (value: Response) => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
    const fetchResponse = new Promise<Response>((resolve) => { resolveFetch = resolve; });
    const saved: Record<string, unknown>[] = [];
    const applied: Record<string, unknown>[] = [];
    const statuses: string[] = [];
    let preservedLocalChanges = 0;
    let revision = 0;
    let latestLocal: Record<string, unknown> = base;
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async (plaintext) => `aesgcm:v2:${encodeURIComponent(plaintext)}:nonce`,
      decryptCloudPayload: async (payload) => ({
        plaintext: decodeURIComponent(payload.slice('aesgcm:v2:'.length, -':nonce'.length)),
        legacy: false
      }),
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        recordPulledRevision: (next) => { revision = next; },
        setRevision: (next) => { revision = next; },
        enqueueWrite: (operation) => operation(revision)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: (value) => { saved.push(structuredClone(value)); return true; },
      normalizeFreedomTrades: () => [],
      fetchImpl: async () => {
        markFetchStarted();
        return await fetchResponse;
      }
    });
    const options = {
      secret: 'test-secret',
      state: base,
      getState: () => latestLocal,
      protectLocalEditsDuringPull: true,
      pullCloudAndRewriteLocal: (value: Record<string, unknown>) => {
        saved.push(structuredClone(value));
        applied.push(value);
      },
      onLocalChangesPreserved: () => { preservedLocalChanges += 1; },
      onStatusChange: (status: 'synced' | 'error' | 'conflict') => statuses.push(status),
      showToast: () => {},
      logAppMessage: () => {}
    };
    return {
      runtime, base, options, saved, applied, statuses, fetchStarted,
      resolveFetch, setLocal: (value: Record<string, unknown>) => { latestLocal = value; },
      getPreservedLocalChanges: () => preservedLocalChanges,
      getRevision: () => revision,
      remote
    };
  }

  it('ignores a completed administrator response after its session becomes obsolete', async () => {
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      activeView: 'MSFT',
      selectedTicker: 'MSFT',
      lastRolloverTimestamp: 100,
      lastUpdated: 200
    };
    const fixture = createRuntime(remote);
    let currentSession = true;
    const snapshotApplied = vi.fn();
    let reportedSuccess: boolean | undefined;
    const pull = fixture.runtime.pullCloudState({
      ...fixture.options,
      cloudAuthoritative: true,
      isCurrentSession: () => currentSession,
      onSnapshotApplied: snapshotApplied
    }, (success) => { reportedSuccess = success; });

    await fixture.fetchStarted;
    currentSession = false;
    fixture.resolveFetch(response(200, {
      encryptedPayload: `aesgcm:v2:${encodeURIComponent(JSON.stringify(remote))}:nonce`
    }, 2));

    const result = await pull;
    expect(result).toMatchObject(fixture.base);
    expect(fixture.saved).toHaveLength(0);
    expect(fixture.applied).toHaveLength(0);
    expect(fixture.getRevision()).toBe(0);
    expect(fixture.statuses).toEqual([]);
    expect(snapshotApplied).not.toHaveBeenCalled();
    expect(reportedSuccess).toBe(false);
  });

  it('waits for an asynchronous authoritative local commit before accepting the cloud revision', async () => {
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      activeView: 'MSFT',
      selectedTicker: 'MSFT',
      lastRolloverTimestamp: 100,
      lastUpdated: 200
    };
    const fixture = createRuntime(remote);
    let releaseCommit!: () => void;
    let markCommitStarted!: () => void;
    const commitStarted = new Promise<void>((resolve) => { markCommitStarted = resolve; });
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    let snapshotReady = false;
    let revisionAtSnapshotReady = 0;
    const options = {
      ...fixture.options,
      cloudAuthoritative: true,
      onSnapshotApplied: () => {
        snapshotReady = true;
        revisionAtSnapshotReady = fixture.getRevision();
      },
      pullCloudAndRewriteLocal: async (value: Record<string, unknown>) => {
        markCommitStarted();
        await commitGate;
        fixture.applied.push(value);
      }
    };

    const pull = fixture.runtime.pullCloudState(options);
    await fixture.fetchStarted;
    fixture.resolveFetch(response(200, {
      encryptedPayload: `aesgcm:v2:${encodeURIComponent(JSON.stringify(remote))}:nonce`
    }, 2));

    await commitStarted;
    expect(fixture.getRevision()).toBe(0);
    expect(fixture.statuses).toEqual([]);
    expect(fixture.applied).toHaveLength(0);
    expect(snapshotReady).toBe(false);

    releaseCommit();
    await pull;

    expect(fixture.getRevision()).toBe(2);
    expect(snapshotReady).toBe(true);
    expect(revisionAtSnapshotReady).toBe(2);
    expect(fixture.applied).toHaveLength(1);
    expect(fixture.applied[0]).toMatchObject({
      positions: { AAPL: { shares: 8 } },
      balance: 600
    });
    expect(fixture.statuses).toEqual(['synced']);
  });

  it('preserves financial edits made locally while the initial cloud pull is pending', async () => {
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 10 } },
      balance: 500,
      activeView: 'MSFT',
      selectedTicker: 'MSFT',
      lastRolloverTimestamp: 100,
      lastUpdated: 200
    };
    const fixture = createRuntime(remote);
    const pull = fixture.runtime.pullCloudState(fixture.options);
    await fixture.fetchStarted;

    fixture.setLocal({
      ...fixture.base,
      positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
      balance: 300,
      lastUpdated: 250
    });
    fixture.resolveFetch(response(200, {
      encryptedPayload: `aesgcm:v2:${encodeURIComponent(JSON.stringify(remote))}:nonce`
    }, 2));

    const result = await pull;

    expect(result).toMatchObject({
      positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
      balance: 300,
      activeView: 'MSFT',
      selectedTicker: 'MSFT'
    });
    expect(fixture.saved[0]).toMatchObject({
      positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
      balance: 300
    });
    expect(fixture.applied[0]).toMatchObject({
      positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
      balance: 300,
      activeView: 'MSFT'
    });
    expect(fixture.getPreservedLocalChanges()).toBe(1);
    expect(fixture.statuses).toEqual(['synced']);
    expect(fixture.getRevision()).toBe(2);
  });

  it('keeps the local portfolio and raises a conflict for overlapping local and remote financial edits', async () => {
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      activeView: 'MSFT',
      selectedTicker: 'MSFT',
      lastUpdated: 200
    };
    const fixture = createRuntime(remote);
    const pull = fixture.runtime.pullCloudState(fixture.options);
    await fixture.fetchStarted;

    fixture.setLocal({
      ...fixture.base,
      positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
      balance: 300,
      lastUpdated: 250
    });
    fixture.resolveFetch(response(200, {
      encryptedPayload: `aesgcm:v2:${encodeURIComponent(JSON.stringify(remote))}:nonce`
    }, 2));

    const result = await pull;

    expect(result).toMatchObject(fixture.base);
    expect(fixture.saved).toHaveLength(0);
    expect(fixture.applied).toHaveLength(0);
    expect(fixture.getPreservedLocalChanges()).toBe(0);
    expect(fixture.statuses).toEqual(['conflict']);
    expect(fixture.getRevision()).toBe(0);
  });

  it('adopts the validated cloud snapshot over local financial edits during authoritative startup', async () => {
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      activeView: 'MSFT',
      selectedTicker: 'MSFT',
      lastRolloverTimestamp: 100,
      lastUpdated: 200
    };
    const fixture = createRuntime(remote);
    const pull = fixture.runtime.pullCloudState({
      ...fixture.options,
      cloudAuthoritative: true
    });
    await fixture.fetchStarted;

    fixture.setLocal({
      ...fixture.base,
      positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
      balance: 300,
      lastUpdated: 250
    });
    fixture.resolveFetch(response(200, {
      encryptedPayload: `aesgcm:v2:${encodeURIComponent(JSON.stringify(remote))}:nonce`
    }, 2));

    const result = await pull;
    expect(result).toMatchObject({
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      activeView: 'MSFT',
      selectedTicker: 'MSFT'
    });
    expect(fixture.saved[0]).toMatchObject({
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600
    });
    expect(fixture.applied[0]).toMatchObject({
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600
    });
    expect(fixture.getPreservedLocalChanges()).toBe(0);
    expect(fixture.statuses).toEqual(['synced']);
    expect(fixture.getRevision()).toBe(2);
  });
});

describe('background cloud conflict reconciliation', () => {
  const response = (status: number, payload: unknown, revision?: number) => new Response(
    JSON.stringify(payload),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        ...(revision === undefined ? {} : { ETag: `"${revision}"` })
      }
    }
  );

  function createRuntime(remoteAfterConflict: Record<string, unknown>, remoteStatus = 200) {
    let revision = 0;
    let postCount = 0;
    let getCount = 0;
    const posted: Record<string, unknown>[] = [];
    const base = {
      positions: { AAPL: { ticker: 'AAPL', shares: 10 } },
      balance: 500,
      activeView: 'AAPL',
      selectedTicker: 'AAPL',
      lastRolloverTimestamp: 100,
      lastUpdated: 100
    };
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async (plaintext) => `aesgcm:v2:${encodeURIComponent(plaintext)}:nonce`,
      decryptCloudPayload: async (payload) => ({
        plaintext: payload.startsWith('aesgcm:v2:')
          ? decodeURIComponent(payload.slice('aesgcm:v2:'.length, -':nonce'.length))
          : payload,
        legacy: false
      }),
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        recordPulledRevision: (next) => { revision = next; },
        setRevision: (next) => { revision = next; },
        enqueueWrite: (operation) => operation(revision)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async (_input, init) => {
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'GET') {
          getCount += 1;
          if (getCount === 1) {
            return response(200, { encryptedPayload: `aesgcm:v2:${encodeURIComponent(JSON.stringify(base))}:nonce` }, 1);
          }
          if (remoteStatus === 404) return response(404, { error: 'Workspace was reset.' }, 2);
          if (remoteStatus !== 200) return response(remoteStatus, { error: 'Temporary cloud service failure.' });
          return response(200, {
            encryptedPayload: `aesgcm:v2:${encodeURIComponent(JSON.stringify(remoteAfterConflict))}:nonce`
          }, 2);
        }
        postCount += 1;
        const body = JSON.parse(String(init?.body || '{}'));
        const encrypted = String(body.encryptedPayload || '');
        const encoded = encrypted.slice('aesgcm:v2:'.length, -':nonce'.length);
        posted.push(JSON.parse(decodeURIComponent(encoded)));
        return postCount === 1
          ? response(409, { error: 'Stale revision.' }, 1)
          : response(200, { success: true }, 3);
      }
    });
    return {
      runtime,
      base,
      posted,
      counts: () => ({ getCount, postCount, revision })
    };
  }

  it('auto-reconciles local financial edits with remote navigation changes in the background', async () => {
    let applied: Record<string, unknown> | undefined;
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 10 } },
      balance: 500,
      activeView: 'MSFT',
      selectedTicker: 'MSFT',
      lastRolloverTimestamp: 100,
      lastUpdated: 200
    };
    const { runtime, base, posted, counts } = createRuntime(remote);
    const statuses: string[] = [];
    const options = {
      secret: 'test-secret',
      getState: () => ({
        ...base,
        positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
        balance: 300,
        lastUpdated: 250
      }) as unknown as NonNullable<Parameters<typeof runtime.pushCloudState>[0]>,
      applyAutoReconciledState: (state: Record<string, unknown>) => {
        applied = state;
        return true;
      },
      showToast: () => {},
      logAppMessage: () => {},
      onStatusChange: (status: 'synced' | 'error' | 'conflict') => statuses.push(status)
    };

    await runtime.pullCloudState(options);
    statuses.length = 0;
    const result = await runtime.pushCloudState(options.getState(), options);

    expect(result).toBe(true);
    expect(statuses).toEqual(['synced']);
    expect(applied).toMatchObject({
      positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
      balance: 300,
      activeView: 'MSFT',
      selectedTicker: 'MSFT',
      lastUpdated: 250
    });
    expect(posted).toHaveLength(2);
    expect(posted[1]).toMatchObject({
      positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
      balance: 300,
      activeView: 'MSFT',
      selectedTicker: 'MSFT'
    });
    expect(counts()).toEqual({ getCount: 2, postCount: 2, revision: 3 });
    expect(getCloudSyncDiagnostics()[0]).toMatchObject({
      operation: 'reconcile', outcome: 'success', reason: 'auto-reconciled',
      expectedRevision: 1, observedRevision: 2
    });
  });

  it('accepts a newer remote-only financial snapshot without posting it again', async () => {
    let applied: Record<string, unknown> | undefined;
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      activeView: 'AAPL',
      selectedTicker: 'AAPL',
      lastRolloverTimestamp: 100,
      lastUpdated: 200
    };
    const { runtime, base, posted, counts } = createRuntime(remote);
    const options = {
      secret: 'test-secret',
      getState: () => base as unknown as NonNullable<Parameters<typeof runtime.pushCloudState>[0]>,
      applyAutoReconciledState: (state: Record<string, unknown>) => {
        applied = state;
        return true;
      },
      showToast: () => {},
      logAppMessage: () => {}
    };

    await runtime.pullCloudState(options);
    expect(await runtime.pushCloudState(options.getState(), options)).toBe(true);
    expect(applied).toMatchObject({ positions: { AAPL: { ticker: 'AAPL', shares: 8 } }, balance: 600 });
    expect(posted).toHaveLength(1);
    expect(counts()).toMatchObject({ getCount: 2, postCount: 1, revision: 2 });
    expect(getCloudSyncDiagnostics()[0]).toMatchObject({
      operation: 'reconcile', outcome: 'success', reason: 'auto-reconciled',
      expectedRevision: 1, observedRevision: 2
    });
  });

  it('reports HTTP server failures even when the error response has no revision header', async () => {
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 10 } },
      balance: 500,
      activeView: 'MSFT',
      selectedTicker: 'MSFT',
      lastRolloverTimestamp: 100,
      lastUpdated: 200
    };
    const { runtime, base } = createRuntime(remote, 503);
    const options = {
      secret: 'test-secret',
      getState: () => ({
        ...base,
        positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
        balance: 300,
        lastUpdated: 250
      }) as unknown as NonNullable<Parameters<typeof runtime.pushCloudState>[0]>,
      applyAutoReconciledState: () => true,
      showToast: () => {},
      logAppMessage: () => {}
    };

    await runtime.pullCloudState(options);
    expect(await runtime.pushCloudState(options.getState(), options)).toBe(false);
    expect(getCloudSyncDiagnostics()).toContainEqual(expect.objectContaining({
      operation: 'reconcile', outcome: 'conflict', reason: 'http-server-error', httpStatus: 503,
      expectedRevision: 1
    }));
  });

  it('keeps a conflict blocked when both devices changed protected financial state differently', async () => {
    let applied = false;
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 10 } },
      balance: 450,
      activeView: 'MSFT',
      selectedTicker: 'AAPL',
      lastRolloverTimestamp: 100,
      lastUpdated: 200
    };
    const { runtime, base, posted, counts } = createRuntime(remote);
    const statuses: string[] = [];
    const options = {
      secret: 'test-secret',
      getState: () => ({
        ...base,
        positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
        balance: 300,
        lastUpdated: 250
      }) as unknown as NonNullable<Parameters<typeof runtime.pushCloudState>[0]>,
      applyAutoReconciledState: () => { applied = true; return true; },
      showToast: () => {},
      logAppMessage: () => {},
      onStatusChange: (status: 'synced' | 'error' | 'conflict') => statuses.push(status)
    };

    await runtime.pullCloudState(options);
    statuses.length = 0;
    expect(await runtime.pushCloudState(options.getState(), options)).toBe(false);
    expect(statuses).toEqual(['conflict']);
    expect(applied).toBe(false);
    expect(posted).toHaveLength(1);
    expect(counts()).toMatchObject({ getCount: 2, postCount: 1 });
    expect(await runtime.pushCloudState(options.getState(), options)).toBe(false);
    expect(posted).toHaveLength(1);
    expect(getCloudSyncDiagnostics()).toContainEqual(expect.objectContaining({
      operation: 'reconcile', outcome: 'conflict', reason: 'overlapping-edits',
      httpStatus: 200, expectedRevision: 1, observedRevision: 2
    }));
  });

  it('adopts the newest cloud snapshot after a 409 without merging local financial edits back', async () => {
    let applied: Record<string, unknown> | undefined;
    let appliedAsAuthoritative = false;
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      activeView: 'MSFT',
      selectedTicker: 'MSFT',
      lastRolloverTimestamp: 100,
      lastUpdated: 300
    };
    const { runtime, base, posted, counts } = createRuntime(remote);
    const statuses: string[] = [];
    const options = {
      secret: 'test-secret',
      cloudAuthoritative: true,
      getState: () => ({
        ...base,
        positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
        balance: 300,
        lastUpdated: 250
      }) as unknown as NonNullable<Parameters<typeof runtime.pushCloudState>[0]>,
      applyAutoReconciledState: (state: Record<string, unknown>, cloudAuthoritative?: boolean) => {
        applied = state;
        appliedAsAuthoritative = cloudAuthoritative === true;
        return true;
      },
      showToast: () => {},
      logAppMessage: () => {},
      onStatusChange: (status: 'synced' | 'error' | 'conflict') => statuses.push(status)
    };

    await runtime.pullCloudState(options);
    statuses.length = 0;
    expect(await runtime.pushCloudState(options.getState(), options)).toBe(true);
    expect(appliedAsAuthoritative).toBe(true);
    expect(applied).toMatchObject({
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      activeView: 'MSFT',
      selectedTicker: 'MSFT'
    });
    expect(statuses).toEqual(['synced']);
    expect(posted).toHaveLength(1);
    expect(counts()).toMatchObject({ getCount: 2, postCount: 1, revision: 2 });
    expect(getCloudSyncDiagnostics()[0]).toMatchObject({
      operation: 'reconcile', outcome: 'success', reason: 'auto-reconciled',
      expectedRevision: 1, observedRevision: 2
    });
  });

  it('does not advance the accepted revision when authoritative cloud application fails', async () => {
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      activeView: 'MSFT',
      selectedTicker: 'MSFT',
      lastRolloverTimestamp: 100,
      lastUpdated: 300
    };
    const { runtime, base, posted, counts } = createRuntime(remote);
    const statuses: string[] = [];
    const options = {
      secret: 'test-secret',
      cloudAuthoritative: true,
      getState: () => ({
        ...base,
        positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
        balance: 300,
        lastUpdated: 250
      }) as unknown as NonNullable<Parameters<typeof runtime.pushCloudState>[0]>,
      applyAutoReconciledState: () => false,
      showToast: () => {},
      logAppMessage: () => {},
      onStatusChange: (status: 'synced' | 'error' | 'conflict') => statuses.push(status)
    };

    await runtime.pullCloudState(options);
    statuses.length = 0;
    expect(counts().revision).toBe(1);
    expect(await runtime.pushCloudState(options.getState(), options)).toBe(false);
    expect(counts()).toMatchObject({ getCount: 2, postCount: 1, revision: 1 });
    expect(posted).toHaveLength(1);
    expect(statuses).toEqual(['conflict']);
    expect(getCloudSyncDiagnostics()[0]).toMatchObject({
      operation: 'reconcile', outcome: 'conflict', reason: 'local-apply-rejected',
      expectedRevision: 1, observedRevision: 2
    });
  });

  it('leaves legacy embedded history to the normal migration flow', async () => {
    let applied = false;
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      activeView: 'AAPL',
      selectedTicker: 'AAPL',
      brokerExecutedTrades: [{ id: 'legacy-trade-1', ticker: 'AAPL' }],
      lastRolloverTimestamp: 100,
      lastUpdated: 200
    };
    const { runtime, base, posted, counts } = createRuntime(remote);
    const options = {
      secret: 'test-secret',
      getState: () => base as unknown as NonNullable<Parameters<typeof runtime.pushCloudState>[0]>,
      applyAutoReconciledState: () => { applied = true; return true; },
      showToast: () => {},
      logAppMessage: () => {}
    };

    await runtime.pullCloudState(options);
    expect(await runtime.pushCloudState(options.getState(), options)).toBe(false);
    expect(applied).toBe(false);
    expect(posted).toHaveLength(1);
    expect(counts()).toMatchObject({ getCount: 2, postCount: 1 });
    expect(getCloudSyncDiagnostics()[0]).toMatchObject({
      operation: 'reconcile', outcome: 'conflict', reason: 'legacy-history-requires-migration'
    });
  });

  it('does not auto-adopt a missing cloud record over a previously populated base', async () => {
    let applied = false;
    const { runtime, base, posted, counts } = createRuntime({}, 404);
    const options = {
      secret: 'test-secret',
      getState: () => base as unknown as NonNullable<Parameters<typeof runtime.pushCloudState>[0]>,
      applyAutoReconciledState: () => { applied = true; return true; },
      showToast: () => {},
      logAppMessage: () => {}
    };

    await runtime.pullCloudState(options);
    expect(await runtime.pushCloudState(options.getState(), options)).toBe(false);
    expect(applied).toBe(false);
    expect(posted).toHaveLength(1);
    expect(counts()).toMatchObject({ getCount: 2, postCount: 1 });
    expect(getCloudSyncDiagnostics()[0]).toMatchObject({
      operation: 'reconcile', outcome: 'conflict', reason: 'remote-record-missing', httpStatus: 404
    });
  });

  it('does not attempt background reconciliation without an accepted base snapshot', async () => {
    let requests = 0;
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'encrypted:local',
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: () => 1,
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: (operation) => operation(0)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async () => {
        requests += 1;
        return response(409, { error: 'Stale revision.' }, 1);
      }
    });

    expect(await runtime.pushCloudState({ activeView: 'AAPL' }, {
      secret: 'test-secret',
      applyAutoReconciledState: () => true,
      showToast: () => {},
      logAppMessage: () => {}
    })).toBe(false);
    expect(requests).toBe(1);
    expect(getCloudSyncDiagnostics()[0]).toMatchObject({
      operation: 'reconcile', outcome: 'conflict', reason: 'no-accepted-baseline'
    });
  });
});

describe('cloud sync error redaction', () => {
  const sensitiveServerMessage = 'Authorization: Bearer cloud-secret https://worker.example/api/state?token=private';

  function createFailureRuntime(fetchImpl: typeof fetch) {
    return createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'aesgcm:v2:test-ciphertext:test-nonce',
      decryptCloudPayload: async payload => ({ plaintext: payload, legacy: false }),
      readCloudRevision: () => 0,
      revisionCoordinator: {
        getRevision: () => 0,
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: operation => operation(0)
      },
      processRollovers: () => false,
      loadSavedState: fallback => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl
    });
  }

  it('keeps server error bodies out of cloud pull, push and conflict notifications', async () => {
    const shown: string[] = [];
    const logged: string[] = [];
    const state = { positions: { AAPL: { ticker: 'AAPL', shares: 10 } }, balance: 500 };
    const options = {
      secret: 'test-secret',
      state,
      showToast: (message: string) => shown.push(message),
      logAppMessage: (message: string) => logged.push(message)
    };
    const failureResponse: typeof fetch = async () => new Response(
      JSON.stringify({ error: sensitiveServerMessage }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
    const runtime = createFailureRuntime(failureResponse);

    await runtime.pullCloudState(options);
    await expect(runtime.pushCloudState(state, options)).resolves.toBe(false);

    const conflictRuntime = createFailureRuntime(async () => new Response(
      JSON.stringify({ error: sensitiveServerMessage }),
      { status: 409, headers: { 'Content-Type': 'application/json' } }
    ));
    await expect(conflictRuntime.pushCloudState(state, options)).resolves.toBe(false);

    expect(shown.filter(message => message === 'Cloud sync failed')).toHaveLength(2);
    expect(shown).toContain(
      'Cloud data changed on another device. Export this device’s backup, pull the latest shared state, reconcile your changes, then sync again.'
    );
    expect(logged).toContain('[KV Cloud Error]: Pull failed; local workspace was preserved.');
    expect(logged).toContain('[Cloud Conflict]: Shared cloud state changed; local edits were preserved pending reconciliation.');
    expect(JSON.stringify({ shown, logged })).not.toContain(sensitiveServerMessage);
  });

  it('redacts HTTP 412 precondition failures without changing the established 409 conflict contract', async () => {
    const shown: string[] = [];
    const logged: string[] = [];
    const statuses: string[] = [];
    const state = { positions: { AAPL: { ticker: 'AAPL', shares: 10 } }, balance: 500 };
    const runtime = createFailureRuntime(async () => new Response(
      JSON.stringify({ error: sensitiveServerMessage }),
      { status: 412, headers: { 'Content-Type': 'application/json', ETag: '"1"' } }
    ));

    await expect(runtime.pushCloudState(state, {
      secret: 'test-secret',
      state,
      showToast: (message: string) => shown.push(message),
      logAppMessage: (message: string) => logged.push(message),
      onStatusChange: status => statuses.push(status)
    })).resolves.toBe(false);

    expect(shown).toContain('Cloud sync failed');
    expect(shown).not.toContain(
      'Cloud data changed on another device. Export this device’s backup, pull the latest shared state, reconcile your changes, then sync again.'
    );
    expect(statuses.at(-1)).toBe('error');
    expect(getCloudSyncDiagnostics()).toContainEqual(expect.objectContaining({
      operation: 'push',
      outcome: 'error',
      reason: 'http-error',
      httpStatus: 412
    }));
    expect(JSON.stringify({ shown, logged })).not.toContain(sensitiveServerMessage);
  });
});

describe('cloud revision conflict recovery', () => {
  const response = (status: number, payload: unknown, revision?: number) => new Response(
    JSON.stringify(payload),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        ...(revision === undefined ? {} : { ETag: `"${revision}"` })
      }
    }
  );

  it('blocks stale retries until a successful cloud pull is accepted locally', async () => {
    let postCount = 0;
    let getCount = 0;
    const statuses: string[] = [];
    const response = (status: number, payload: unknown, revision?: number) => new Response(
      JSON.stringify(payload),
      {
        status,
        headers: {
          'Content-Type': 'application/json',
          ...(revision === undefined ? {} : { ETag: `"${revision}"` })
        }
      }
    );
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'aesgcm:v2:test-ciphertext:test-nonce',
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: (operation) => operation(0)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async (_input, init) => {
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'GET') {
          getCount += 1;
          return getCount === 1
            ? response(503, { error: 'Temporary pull failure.' })
            : response(404, { error: 'No cloud workspace has been saved yet.' }, 0);
        }
        postCount += 1;
        return postCount === 1
          ? response(409, { error: 'Cloud portfolio changed since this device last synced.' }, 1)
          : response(200, { success: true, revision: 2 }, 2);
      }
    });
    const snapshotApplied = vi.fn();
    const options = {
      secret: 'test-secret',
      onSnapshotApplied: snapshotApplied,
      showToast: () => {},
      logAppMessage: () => {},
      onStatusChange: (status: 'synced' | 'error' | 'conflict') => statuses.push(status)
    };

    expect(await runtime.pushCloudState({ activeView: 'AAPL' }, options)).toBe(false);
    expect(statuses.at(-1)).toBe('conflict');
    expect(postCount).toBe(1);

    expect(await runtime.pushCloudState({ activeView: 'MSFT' }, options)).toBe(false);
    expect(postCount).toBe(1);
    expect(statuses.at(-1)).toBe('conflict');

    await runtime.pullCloudState(options);
    expect(snapshotApplied).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toBe('conflict');
    expect(await runtime.pushCloudState({ activeView: 'NVDA' }, options)).toBe(false);
    expect(postCount).toBe(1);

    // An authorized empty-cloud response is also a confirmed base revision.
    await runtime.pullCloudState(options);
    expect(snapshotApplied).toHaveBeenCalledTimes(1);
    expect(statuses.at(-1)).toBe('synced');
    expect(getCount).toBe(2);
    expect(await runtime.pushCloudState({ activeView: 'NVDA' }, options)).toBe(true);
    expect(postCount).toBe(2);
    expect(statuses.at(-1)).toBe('synced');
  });

  it('keeps the conflict latched when the local store rejects a pulled snapshot', async () => {
    let revision = 0;
    let postCount = 0;
    let getCount = 0;
    let saveCount = 0;
    const statuses: string[] = [];
    const localState = { positions: { AAPL: { ticker: 'AAPL', shares: 10 } }, balance: 500 };
    const remoteState = { positions: { AAPL: { ticker: 'AAPL', shares: 8 } }, balance: 600 };
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'encrypted-local',
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        getRevision: () => revision,
        recordPulledRevision: (next) => { revision = next; },
        setRevision: (next) => { revision = next; },
        enqueueWrite: (operation) => operation(revision)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => { saveCount += 1; return true; },
      normalizeFreedomTrades: () => [],
      fetchImpl: async (_input, init) => {
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'GET') {
          getCount += 1;
          return response(200, { encryptedPayload: JSON.stringify(remoteState) }, 2);
        }
        postCount += 1;
        return response(409, { error: 'Stale revision.' }, 1);
      }
    });
    const options = {
      secret: 'test-secret',
      state: localState,
      getState: () => localState,
      pullCloudAndRewriteLocal: () => { throw new Error('The transaction journal conflicts with this device.'); },
      showToast: () => {},
      logAppMessage: () => {},
      onStatusChange: (status: 'synced' | 'error' | 'conflict') => statuses.push(status)
    };

    expect(await runtime.pushCloudState(localState, options)).toBe(false);
    expect(statuses.at(-1)).toBe('conflict');
    expect(postCount).toBe(1);

    await runtime.pullCloudState(options);
    expect(statuses.at(-1)).toBe('conflict');
    expect(saveCount).toBe(0);
    expect(revision).toBe(0);

    expect(await runtime.pushCloudState({ ...localState, activeView: 'NVDA' }, options)).toBe(false);
    expect(postCount).toBe(1);
  });

  it('keeps a populated cloud baseline blocked when a later pull returns 404', async () => {
    let revision = 0;
    let getCount = 0;
    let postCount = 0;
    let saveCount = 0;
    const statuses: string[] = [];
    const cloudState = { positions: { AAPL: { ticker: 'AAPL', shares: 10 } }, balance: 500 };
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'encrypted-local',
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        getRevision: () => revision,
        recordPulledRevision: (next) => { revision = next; },
        setRevision: (next) => { revision = next; },
        enqueueWrite: (operation) => operation(revision)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => { saveCount += 1; return true; },
      normalizeFreedomTrades: () => [],
      fetchImpl: async (_input, init) => {
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'GET') {
          getCount += 1;
          return getCount === 1
            ? response(200, { encryptedPayload: JSON.stringify(cloudState) }, 1)
            : response(404, { error: 'Cloud state was removed.' }, 2);
        }
        postCount += 1;
        return response(200, { success: true }, 3);
      }
    });
    const options = {
      secret: 'test-secret',
      state: cloudState,
      showToast: () => {},
      logAppMessage: () => {},
      onStatusChange: (status: 'synced' | 'error' | 'conflict') => statuses.push(status)
    };

    await runtime.pullCloudState(options);
    expect(statuses.at(-1)).toBe('synced');
    expect(revision).toBe(1);
    expect(saveCount).toBe(1);

    await runtime.pullCloudState(options);
    expect(statuses.at(-1)).toBe('conflict');
    expect(revision).toBe(1);
    expect(saveCount).toBe(1);
    expect(await runtime.pushCloudState(cloudState, options)).toBe(false);
    expect(postCount).toBe(0);
  });

  it('forwards confirmed replacement intent to the local commit callback', async () => {
    let revision = 0;
    let saveCount = 0;
    let replacementRequested: boolean | undefined;
    const cloudState = { positions: {}, balance: 250 };
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'encrypted-local',
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        getRevision: () => revision,
        recordPulledRevision: (next) => { revision = next; },
        setRevision: (next) => { revision = next; },
        enqueueWrite: (operation) => operation(revision)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => { saveCount += 1; return true; },
      normalizeFreedomTrades: () => [],
      fetchImpl: async () => response(200, { encryptedPayload: JSON.stringify(cloudState) }, 7)
    });

    await runtime.pullCloudState({
      secret: 'test-secret',
      replaceLocalState: true,
      pullCloudAndRewriteLocal: (_state, replace) => { replacementRequested = replace; },
      showToast: () => {},
      logAppMessage: () => {}
    });

    expect(replacementRequested).toBe(true);
    expect(saveCount).toBe(0);
    expect(revision).toBe(7);
  });
});


describe('cloud push activity signaling', () => {
  it('starts cloud activity only for a changed snapshot that needs a write', async () => {
    let revision = 0;
    let postCount = 0;
    const onPushStart = vi.fn();
    const snapshot = {
      positions: { AAPL: { ticker: 'AAPL', shares: 10 } },
      balance: 500
    };
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'aesgcm:v2:test-ciphertext:test-nonce',
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        getRevision: () => revision,
        recordPulledRevision: (next) => { revision = next; },
        setRevision: (next) => { revision = next; },
        enqueueWrite: (operation) => operation(revision)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async (_input, init) => {
        expect(String(init?.method || 'GET').toUpperCase()).toBe('POST');
        postCount += 1;
        return new Response(
          JSON.stringify({ success: true, revision: postCount }),
          { status: 200, headers: { ETag: `"${postCount}"` } }
        );
      }
    });
    const options = {
      secret: 'test-secret',
      onPushStart,
      showToast: () => {},
      logAppMessage: () => {}
    };

    expect(await runtime.pushCloudState(snapshot, options)).toBe(true);
    expect(onPushStart).toHaveBeenCalledTimes(1);
    expect(postCount).toBe(1);

    // A later scheduled checkpoint with the same payload is a confirmed no-op.
    expect(await runtime.pushCloudState({ ...snapshot }, options)).toBe(true);
    expect(onPushStart).toHaveBeenCalledTimes(1);
    expect(postCount).toBe(1);
  });

  it('does not start cloud activity for retries blocked by a latched revision conflict', async () => {
    let postCount = 0;
    const onPushStart = vi.fn();
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async () => 'aesgcm:v2:test-ciphertext:test-nonce',
      decryptCloudPayload: async (payload) => ({ plaintext: payload, legacy: false }),
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: (operation) => operation(0)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async () => {
        postCount += 1;
        return new Response(
          JSON.stringify({ error: 'Stale revision.' }),
          { status: 409, headers: { ETag: '"1"' } }
        );
      }
    });
    const options = {
      secret: 'test-secret',
      onPushStart,
      showToast: () => {},
      logAppMessage: () => {}
    };
    const snapshot = { positions: { AAPL: { ticker: 'AAPL', shares: 10 } }, balance: 500 };

    expect(await runtime.pushCloudState(snapshot, options)).toBe(false);
    expect(onPushStart).toHaveBeenCalledTimes(1);
    expect(postCount).toBe(1);

    // The conflict latch rejects this scheduled retry before a write begins.
    expect(await runtime.pushCloudState(snapshot, options)).toBe(false);
    expect(onPushStart).toHaveBeenCalledTimes(1);
    expect(postCount).toBe(1);
  });
});


describe('snapshot readiness and encryption migration ordering', () => {
  it('upgrades encryption using the latest canonical state after snapshot readiness', async () => {
    const remote = {
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      activeView: 'AAPL',
      selectedTicker: 'AAPL',
      lastRolloverTimestamp: 100,
      lastUpdated: 200
    };
    let currentLocal: Record<string, unknown> = { ...remote };
    let pushedState: Record<string, unknown> | undefined;
    let revision = 0;
    let getCount = 0;
    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload: async (plaintext) => {
        pushedState = JSON.parse(plaintext);
        return 'aesgcm:v2:modern-ciphertext:nonce';
      },
      decryptCloudPayload: async (payload) => ({
        plaintext: JSON.stringify(remote),
        legacy: payload === 'legacy-ciphertext'
      }),
      readCloudRevision: (headers) => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        getRevision: () => revision,
        recordPulledRevision: (next) => { revision = next; },
        setRevision: (next) => { revision = next; },
        enqueueWrite: (operation) => operation(revision)
      },
      processRollovers: () => false,
      loadSavedState: (fallback) => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl: async (_input, init) => {
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'POST') {
          return new Response(JSON.stringify({ success: true, revision: 2 }), {
            status: 200, headers: { ETag: '"2"' }
          });
        }
        getCount += 1;
        return new Response(JSON.stringify({
          encryptedPayload: getCount === 1 ? 'legacy-ciphertext' : 'aesgcm:v2:modern-ciphertext:nonce'
        }), {
          status: 200, headers: { ETag: getCount === 1 ? '"1"' : '"2"' }
        });
      }
    });

    await runtime.pullCloudState({
      secret: 'test-secret',
      state: remote,
      getState: () => currentLocal,
      cloudAuthoritative: true,
      pullCloudAndRewriteLocal: (snapshot) => { currentLocal = { ...snapshot }; },
      onSnapshotApplied: () => { currentLocal = { ...currentLocal, quoteRefreshMarker: 'latest-after-snapshot' }; },
      showToast: () => {},
      logAppMessage: () => {}
    });

    expect(revision).toBe(2);
    expect(getCount).toBe(2);
    expect(pushedState).toMatchObject({
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600,
      quoteRefreshMarker: 'latest-after-snapshot'
    });
  });
});


describe('cloud history revision cache', () => {
  function createHistoryRuntime(
    fetchImpl: typeof fetch,
    decryptCloudPayload: (payload: string) => Promise<{ plaintext: string; legacy: boolean }>,
    encryptCloudPayload: (plaintext: string) => Promise<string> = async plaintext => plaintext
  ) {
    return createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      encryptCloudPayload,
      decryptCloudPayload,
      readCloudRevision: headers => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        recordPulledRevision: () => {},
        setRevision: () => {},
        enqueueWrite: operation => operation(0)
      },
      processRollovers: () => false,
      loadSavedState: fallback => fallback,
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      saveState: () => true,
      normalizeFreedomTrades: () => [],
      fetchImpl
    });
  }

  it('reuses a same-session decrypted history snapshot when the metadata revision is unchanged', async () => {
    const requests: Array<{ method: string; cache: RequestCache | undefined; authorization: string | null }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
      requests.push({ method, cache: init?.cache, authorization: new Headers(init?.headers).get('Authorization') });
      if (method === 'HEAD') return new Response(null, { status: 200, headers: { ETag: '"7"' } });
      if (method === 'GET') return new Response(JSON.stringify({ encryptedPayload: 'encrypted-7' }), {
        status: 200, headers: { 'Content-Type': 'application/json', ETag: '"7"' }
      });
      throw new Error('Unexpected method ' + method);
    }) as unknown as typeof fetch;
    const decrypt = vi.fn(async (payload: string) => ({
      plaintext: JSON.stringify({ brokerExecutedTrades: [{ id: payload }], cashflows: [] }),
      legacy: false
    }));
    const runtime = createHistoryRuntime(fetchImpl, decrypt);

    const first = await runtime.pullCloudHistory('test-secret');
    const second = await runtime.pullCloudHistory('test-secret');

    expect(second).toEqual(first);
    expect(requests.map(request => request.method)).toEqual(['GET', 'HEAD']);
    expect(requests[1]).toMatchObject({ cache: 'no-store', authorization: 'Bearer test-secret' });
    expect(decrypt).toHaveBeenCalledTimes(1);
  });

  it('downloads only on a changed revision and reuses the accepted revision for a changed write', async () => {
    const requests: Array<{ method: string; ifMatch: string | null }> = [];
    let revision = 7;
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      requests.push({ method, ifMatch: new Headers(init?.headers).get('If-Match') });
      if (method === 'HEAD') return new Response(null, { status: 200, headers: { ETag: '"' + revision + '"' } });
      if (method === 'GET') return new Response(JSON.stringify({ encryptedPayload: 'encrypted-' + revision }), {
        status: 200, headers: { 'Content-Type': 'application/json', ETag: '"' + revision + '"' }
      });
      if (method === 'POST') {
        revision += 1;
        return new Response(JSON.stringify({ success: true, revision }), {
          status: 200, headers: { 'Content-Type': 'application/json', ETag: '"' + revision + '"' }
        });
      }
      throw new Error('Unexpected method ' + method);
    }) as unknown as typeof fetch;
    const runtime = createHistoryRuntime(fetchImpl, async payload => ({
      plaintext: JSON.stringify({ brokerExecutedTrades: [{ id: payload }], cashflows: [] }),
      legacy: false
    }));

    await runtime.pullCloudHistory('test-secret');
    revision = 8;
    const latest = await runtime.pullCloudHistory('test-secret');
    expect(latest?.brokerExecutedTrades).toEqual([{ id: 'encrypted-8' }]);

    await expect(runtime.pushCloudHistory(latest!, 'test-secret')).resolves.toBe(false);
    await expect(runtime.pushCloudHistory({
      brokerExecutedTrades: [...(latest?.brokerExecutedTrades || []), { id: 'new-fill' }],
      cashflows: []
    }, 'test-secret')).resolves.toBe(true);

    expect(requests.map(request => request.method)).toEqual(['GET', 'HEAD', 'GET', 'POST']);
    expect(requests[3].ifMatch).toBe('"8"');
  });

  it('does not report a cached history no-op as successful for a stale session', async () => {
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      methods.push(method);
      return new Response(JSON.stringify({ encryptedPayload: 'encrypted-history' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"3"' }
      });
    }) as unknown as typeof fetch;
    const runtime = createHistoryRuntime(fetchImpl, async payload => ({
      plaintext: JSON.stringify({ brokerExecutedTrades: [{ id: payload }], cashflows: [] }),
      legacy: false
    }));
    const accepted = await runtime.pullCloudHistory('test-secret');
    const staleRow = { toJSON: vi.fn(() => ({ id: 'stale-execution' })) };
    await expect(runtime.pushCloudHistory({
      brokerExecutedTrades: [staleRow],
      cashflows: []
    }, 'test-secret', undefined, {
      isCurrentSession: () => false
    })).resolves.toBe(false);
    expect(staleRow.toJSON).not.toHaveBeenCalled();
    expect(accepted).toEqual({ brokerExecutedTrades: [{ id: 'encrypted-history' }], cashflows: [] });
    expect(methods).toEqual(['GET']);
  });

  it('reuses the cached serialized history without serializing cached rows again', async () => {
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      methods.push(String(init?.method || 'GET').toUpperCase());
      return new Response(JSON.stringify({ success: true, revision: 4 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"4"' }
      });
    }) as unknown as typeof fetch;
    const trade = { toJSON: vi.fn(() => ({ id: 'execution-1' })) };
    const history = { brokerExecutedTrades: [trade], cashflows: [] };
    const runtime = createHistoryRuntime(fetchImpl, async payload => ({
      plaintext: payload,
      legacy: false
    }));

    await expect(runtime.pushCloudHistory(history, 'test-secret', 3)).resolves.toBe(true);
    expect(trade.toJSON).toHaveBeenCalledTimes(1);

    trade.toJSON.mockClear();
    await expect(runtime.pushCloudHistory(history, 'test-secret')).resolves.toBe(false);

    // The incoming snapshot is serialized once and compared to the cached string.
    // Serializing both cached and incoming arrays would invoke toJSON twice.
    expect(trade.toJSON).toHaveBeenCalledTimes(1);
    expect(methods).toEqual(['POST']);
  });

  it('reuses the encryption plaintext for legacy history read-after-write verification', async () => {
    const methods: string[] = [];
    const canonicalHistory = {
      brokerExecutedTrades: [{ id: 'legacy-trade' }],
      cashflows: [{ id: 'legacy-cashflow' }]
    };
    const legacyPlaintext = JSON.stringify({
      cashflows: canonicalHistory.cashflows,
      brokerExecutedTrades: canonicalHistory.brokerExecutedTrades
    });
    let savedPlaintext = '';
    let getCount = 0;
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      methods.push(method);
      if (method === 'GET') {
        getCount += 1;
        const encryptedPayload = getCount === 1 ? 'legacy-history' : 'modern-history';
        const revision = getCount === 1 ? 7 : 8;
        return new Response(JSON.stringify({ encryptedPayload }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"' + revision + '"' }
        });
      }
      if (method === 'POST') {
        return new Response(JSON.stringify({ success: true, revision: 8 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"8"' }
        });
      }
      throw new Error('Unexpected method ' + method);
    }) as unknown as typeof fetch;
    const runtime = createHistoryRuntime(
      fetchImpl,
      async payload => ({
        plaintext: payload === 'legacy-history' ? legacyPlaintext : savedPlaintext,
        legacy: payload === 'legacy-history'
      }),
      async plaintext => {
        savedPlaintext = plaintext;
        return 'modern-history';
      }
    );

    await expect(runtime.pullCloudHistory('test-secret')).resolves.toEqual(canonicalHistory);
    expect(savedPlaintext).toBe(JSON.stringify(canonicalHistory));
    expect(methods).toEqual(['GET', 'POST', 'GET']);

    await expect(runtime.pushCloudHistory(canonicalHistory, 'test-secret')).resolves.toBe(false);
    expect(methods).toEqual(['GET', 'POST', 'GET']);
  });

  it('uses a separate cloud-write timeout and reuses its idempotency key on retry', async () => {
    vi.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      const idempotencyKeys: Array<string | null> = [];
      const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          if (init?.signal) {
            signals.push(init.signal);
            idempotencyKeys.push(new Headers(init.headers).get('Idempotency-Key'));
            init.signal.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          }
        })
      ) as unknown as typeof fetch;
      const runtime = createCloudStateSyncRuntime({
        workerProxyUrl: 'https://portfolio.example.test',
        getActiveGatewaySecret: () => 'test-secret',
        encryptCloudPayload: async plaintext => plaintext,
        decryptCloudPayload: async payload => ({ plaintext: payload, legacy: false }),
        readCloudRevision: () => 0,
        revisionCoordinator: {
          recordPulledRevision: () => {},
          setRevision: () => {},
          enqueueWrite: operation => operation(0)
        },
        processRollovers: () => false,
        loadSavedState: fallback => fallback,
        loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
        saveState: () => true,
        normalizeFreedomTrades: () => [],
        fetchImpl,
        requestTimeoutMs: 10,
        cloudWriteTimeoutMs: 25
      });

      const write = runtime.pushCloudHistory(
        { brokerExecutedTrades: [{ id: 'execution-1' }], cashflows: [] },
        'test-secret',
        0
      );
      const rejected = expect(write).rejects.toThrow('Request timed out after 0.025 seconds.');
      await vi.advanceTimersByTimeAsync(51);
      await rejected;
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(signals.every(signal => signal.aborted)).toBe(true);
      expect(idempotencyKeys[0]).toBeTruthy();
      expect(idempotencyKeys[1]).toBe(idempotencyKeys[0]);
    } finally {
      vi.useRealTimers();
    }
  });
});


describe('cold administrator cloud startup performance', () => {
  it('overlaps key preparation, skips an unnecessary history body read, and preserves embedded rows until history is verified', async () => {
    const requests: string[] = [];
    const encryptedPlaintexts: string[] = [];
    const storageValues = new Map<string, string>();
    let releaseKeyPreparation!: () => void;
    let keyPrepared = false;
    const keyPreparationGate = new Promise<void>(resolve => { releaseKeyPreparation = resolve; });
    let stateRevision = 4;
    const remoteState = {
      activeView: 'BALANCE',
      balance: 700,
      positions: { AAPL: { ticker: 'AAPL', shares: 10 } },
      brokerExecutedTrades: [{ id: 'legacy-trade-1', ticker: 'AAPL', shares: 10, price: 50 }],
      cashflows: [{ id: 'legacy-cashflow-1', amount: 5, currency: 'USD' }]
    };
    const modernHistory = {
      brokerExecutedTrades: [{ id: 'dedicated-trade-1', ticker: 'MSFT', shares: 2, price: 100 }],
      cashflows: [{ id: 'dedicated-cashflow-1', amount: 8, currency: 'USD' }]
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
      requests.push(method + ' ' + url.pathname);

      if (url.pathname === '/api/state' && method === 'GET') {
        return new Response(JSON.stringify({ encryptedPayload: 'state-ciphertext' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"4"' }
        });
      }
      if (url.pathname === '/api/history' && method === 'HEAD') {
        return new Response(null, { status: 200, headers: { ETag: '"9"' } });
      }
      if (url.pathname === '/api/history' && method === 'GET') {
        return new Response(JSON.stringify({ encryptedPayload: 'history-ciphertext' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"9"' }
        });
      }
      if (url.pathname === '/api/state' && method === 'POST') {
        stateRevision += 1;
        return new Response(JSON.stringify({ success: true, revision: stateRevision }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"' + stateRevision + '"' }
        });
      }
      throw new Error('Unexpected request: ' + method + ' ' + url.pathname);
    }) as unknown as typeof fetch;

    const runtime = createCloudStateSyncRuntime({
      workerProxyUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'test-secret',
      prepareCloudDecryptionKey: async () => {
        requests.push('PREPARE CLOUD KEY');
        await keyPreparationGate;
        keyPrepared = true;
      },
      encryptCloudPayload: async plaintext => {
        encryptedPlaintexts.push(plaintext);
        return 'state-ciphertext-' + encryptedPlaintexts.length;
      },
      decryptCloudPayload: async payload => ({
        plaintext: JSON.stringify(payload === 'state-ciphertext' ? remoteState : modernHistory),
        legacy: false
      }),
      readCloudRevision: headers => {
        const etag = headers?.get('ETag');
        return etag ? Number(etag.replaceAll('"', '')) : null;
      },
      revisionCoordinator: {
        getRevision: () => stateRevision,
        recordPulledRevision: revision => { stateRevision = revision; },
        setRevision: revision => { stateRevision = revision; },
        enqueueWrite: operation => operation(stateRevision)
      },
      processRollovers: () => false,
      loadSavedState: fallback => fallback,
      loadSavedHistory: () => ({
        brokerExecutedTrades: [{ id: 'local-only-trade', ticker: 'TSLA', shares: 1, price: 200 }],
        cashflows: [{ id: 'local-only-cashflow', amount: 3, currency: 'USD' }]
      }),
      saveState: () => true,
      normalizeFreedomTrades: trades => Array.isArray(trades) ? trades as never[] : [],
      getSnapshotCacheScope: () => 'owner',
      storage: {
        getItem: key => storageValues.get(key) ?? null,
        setItem: (key, value) => { storageValues.set(key, value); }
      },
      fetchImpl
    });

    const applied = vi.fn();
    const startupPull = runtime.pullCloudState({
      secret: 'test-secret',
      state: { balance: 400 },
      getState: () => ({ balance: 400 }),
      cloudAuthoritative: true,
      skipUnchangedSnapshotOnStartup: true,
      pullCloudAndRewriteLocal: applied,
      showToast: () => {},
      logAppMessage: () => {}
    });
    await vi.waitFor(() => expect(requests).toContain('GET /api/state'));
    expect(keyPrepared).toBe(false);
    releaseKeyPreparation();
    await startupPull;
    expect(keyPrepared).toBe(true);

    expect(requests.slice(0, 3)).toEqual([
      'PREPARE CLOUD KEY',
      'GET /api/state',
      'HEAD /api/history'
    ]);
    expect(requests).not.toContain('GET /api/history');
    expect(applied).toHaveBeenCalledTimes(1);
    expect(storageValues.get('closed_history_cloud_migrated_v1')).toBeUndefined();
    expect([...storageValues.keys()].some(key => key.startsWith('portfolio_cloud_snapshot_cache_v1::'))).toBe(false);

    await expect(runtime.pushCloudState({ balance: 701 }, { secret: 'test-secret' })).resolves.toBe(true);
    const firstPortfolioWrite = JSON.parse(encryptedPlaintexts[0]);
    expect(firstPortfolioWrite.brokerExecutedTrades).toEqual(remoteState.brokerExecutedTrades);
    expect(firstPortfolioWrite.cashflows).toEqual(remoteState.cashflows);
    expect(firstPortfolioWrite.brokerExecutedTrades).not.toContainEqual(
      expect.objectContaining({ id: 'local-only-trade' })
    );
    expect(firstPortfolioWrite.cashflows).not.toContainEqual(
      expect.objectContaining({ id: 'local-only-cashflow' })
    );

    await expect(runtime.pullCloudHistory('test-secret')).resolves.toEqual(modernHistory);
    expect(requests).toContain('GET /api/history');
    expect(storageValues.get('closed_history_cloud_migrated_v1')).toBe('1');

    await expect(runtime.pushCloudState({ balance: 702 }, { secret: 'test-secret' })).resolves.toBe(true);
    const secondPortfolioWrite = JSON.parse(encryptedPlaintexts[1]);
    expect(secondPortfolioWrite).not.toHaveProperty('brokerExecutedTrades');
    expect(secondPortfolioWrite).not.toHaveProperty('cashflows');
  });
});
