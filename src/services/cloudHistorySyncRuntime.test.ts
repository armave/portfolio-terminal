import { describe, expect, it, vi } from 'vitest';
import { createCloudHistorySyncRuntime } from './cloudHistorySyncRuntime';
import { createMarketHistoryArchiveEntry } from './marketHistoryArchive';

function createHistoryRuntime(
  fetchImpl: typeof fetch,
  decryptCloudPayload: (payload: string) => Promise<{ plaintext: string; legacy: boolean }>,
  encryptCloudPayload: (plaintext: string) => Promise<string> = async plaintext => plaintext
) {
  const markMigrationComplete = vi.fn();
  const writeCalls: Array<{ input: RequestInfo | URL; init: RequestInit; current: () => boolean }> = [];
  const pushCloudWrite = async (
    input: RequestInfo | URL,
    init: RequestInit,
    isCurrentSession: () => boolean
  ): Promise<Response> => {
    writeCalls.push({ input, init, current: isCurrentSession });
    return fetchImpl(input, init);
  };
  const runtime = createCloudHistorySyncRuntime({
    apiUrl: path => new URL(path, 'https://portfolio.example.test').toString(),
    authHeaders: (secret, ifMatch) => ({
      'Content-Type': 'application/json',
      'X-App-Auth': secret,
      Authorization: 'Bearer ' + secret,
      ...(ifMatch ? { 'If-Match': ifMatch } : {})
    }),
    getActiveGatewaySecret: () => 'test-secret',
    encryptCloudPayload,
    decryptCloudPayload,
    readCloudRevision: headers => {
      const etag = headers?.get('ETag');
      return etag ? Number(etag.replaceAll('"', '')) : null;
    },
    fetchWithTimeout: fetchImpl,
    pushCloudWrite,
    markClosedHistoryMigrationComplete: markMigrationComplete
  });
  return { runtime, markMigrationComplete, writeCalls };
}

function response(status: number, payload: unknown, revision?: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(revision === undefined ? {} : { ETag: '"' + revision + '"' })
    }
  });
}

describe('cloud history runtime', () => {
  it('reuses the same-session decrypted snapshot when the metadata revision is unchanged', async () => {
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      methods.push(method);
      if (method === 'HEAD') return new Response(null, { status: 200, headers: { ETag: '"7"' } });
      if (method === 'GET') {
        return response(200, { encryptedPayload: 'encrypted-7' }, 7);
      }
      throw new Error('Unexpected request method: ' + method);
    }) as unknown as typeof fetch;
    const decrypt = vi.fn(async (payload: string) => ({
      plaintext: JSON.stringify({ brokerExecutedTrades: [{ id: payload }], cashflows: [] }),
      legacy: false
    }));
    const { runtime } = createHistoryRuntime(fetchImpl, decrypt);

    const first = await runtime.pullCloudHistory('test-secret');
    const second = await runtime.pullCloudHistory('test-secret');

    expect(second).toEqual(first);
    expect(methods).toEqual(['GET', 'HEAD']);
    expect(decrypt).toHaveBeenCalledTimes(1);
  });

  it('downloads only a changed revision and writes against that accepted revision', async () => {
    let revision = 7;
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      methods.push(method);
      if (method === 'HEAD') return new Response(null, { status: 200, headers: { ETag: '"' + revision + '"' } });
      if (method === 'GET') return response(200, { encryptedPayload: 'encrypted-' + revision }, revision);
      if (method === 'POST') {
        revision += 1;
        return response(200, { success: true, revision }, revision);
      }
      throw new Error('Unexpected request method: ' + method);
    }) as unknown as typeof fetch;
    const { runtime, writeCalls } = createHistoryRuntime(fetchImpl, async payload => ({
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

    expect(methods).toEqual(['GET', 'HEAD', 'GET', 'POST']);
    expect(new Headers(writeCalls[0].init.headers).get('If-Match')).toBe('"8"');
    expect(writeCalls[0].current()).toBe(true);
  });

  it('serializes incoming history once and reuses its accepted plaintext for no-op comparison', async () => {
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      methods.push(String(init?.method || 'GET').toUpperCase());
      return response(200, { success: true, revision: 4 }, 4);
    }) as unknown as typeof fetch;
    const trade = { toJSON: vi.fn(() => ({ id: 'execution-1' })) };
    const history = { brokerExecutedTrades: [trade], cashflows: [] };
    const { runtime } = createHistoryRuntime(fetchImpl, async payload => ({
      plaintext: payload,
      legacy: false
    }));

    await expect(runtime.pushCloudHistory(history, 'test-secret', 3)).resolves.toBe(true);
    expect(trade.toJSON).toHaveBeenCalledTimes(1);
    trade.toJSON.mockClear();

    await expect(runtime.pushCloudHistory(history, 'test-secret')).resolves.toBe(false);
    expect(trade.toJSON).toHaveBeenCalledTimes(1);
    expect(methods).toEqual(['POST']);
  });

  it('verifies a legacy encryption replacement by reading back the same serialized plaintext', async () => {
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
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      methods.push(method);
      if (method === 'GET') {
        getCount += 1;
        return response(200, {
          encryptedPayload: getCount === 1 ? 'legacy-ciphertext' : 'modern-ciphertext'
        }, getCount === 1 ? 7 : 8);
      }
      if (method === 'POST') return response(200, { success: true, revision: 8 }, 8);
      throw new Error('Unexpected request method: ' + method);
    }) as unknown as typeof fetch;
    const { runtime, markMigrationComplete } = createHistoryRuntime(
      fetchImpl,
      async payload => ({
        plaintext: payload === 'legacy-ciphertext' ? legacyPlaintext : savedPlaintext,
        legacy: payload === 'legacy-ciphertext'
      }),
      async plaintext => {
        savedPlaintext = plaintext;
        return 'modern-ciphertext';
      }
    );

    await expect(runtime.pullCloudHistory('test-secret')).resolves.toEqual(canonicalHistory);
    expect(savedPlaintext).toBe(JSON.stringify(canonicalHistory));
    expect(methods).toEqual(['GET', 'POST', 'GET']);
    await expect(runtime.pushCloudHistory(canonicalHistory, 'test-secret')).resolves.toBe(false);
    expect(methods).toEqual(['GET', 'POST', 'GET']);
    expect(markMigrationComplete).toHaveBeenCalledTimes(1);
  });

  it('does not serialize or write history after the session becomes stale', async () => {
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      methods.push(String(init?.method || 'GET').toUpperCase());
      return response(200, { success: true, revision: 4 }, 4);
    }) as unknown as typeof fetch;
    const { runtime } = createHistoryRuntime(fetchImpl, async payload => ({
      plaintext: payload,
      legacy: false
    }));
    const staleRow = { toJSON: vi.fn(() => ({ id: 'stale-execution' })) };

    await expect(runtime.pushCloudHistory({
      brokerExecutedTrades: [staleRow],
      cashflows: []
    }, 'test-secret', undefined, { isCurrentSession: () => false })).resolves.toBe(false);

    expect(staleRow.toJSON).not.toHaveBeenCalled();
    expect(methods).toEqual([]);
  });

  it('clears accepted history and in-flight request caches on runtime reset', async () => {
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      methods.push(String(init?.method || 'GET').toUpperCase());
      return response(200, { encryptedPayload: 'encrypted-history' }, 3);
    }) as unknown as typeof fetch;
    const { runtime } = createHistoryRuntime(fetchImpl, async payload => ({
      plaintext: JSON.stringify({ brokerExecutedTrades: [{ id: payload }], cashflows: [] }),
      legacy: false
    }));

    await runtime.pullCloudHistory('test-secret');
    runtime.clearRequestCache();
    await runtime.pullCloudHistory('test-secret');

    expect(methods).toEqual(['GET', 'GET']);
  });
});


const sharedArchiveEntry = createMarketHistoryArchiveEntry({
  points: [{ timestamp: 1_800_000_000_000, price: 100, open: 99, high: 102, low: 98 }],
  observedAt: 1_800_000_000_000,
  freshness: 'unknown',
  session: 'UNKNOWN',
  delayClass: 'unknown',
  quality: 'complete',
  issues: [],
  instrument: {
    id: 'EQUITY:US:AAPL', symbol: 'AAPL', exchange: 'US', assetType: 'EQUITY',
    quoteCurrency: 'USD', aliases: [], providerSymbols: {}
  },
  provider: 'FINNHUB',
  receivedAt: 1_800_000_100_000,
  interval: '1D'
}, {
  startAt: 1_799_000_000_000,
  endAt: 1_800_000_000_000
});

describe('encrypted market-history archive sharing', () => {
  it('keeps an archive-only record distinct from completed broker-history migration', async () => {
    let revision = 0;
    let storedPlaintext: string | null = null;
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      methods.push(method);
      if (method === 'GET') {
        return storedPlaintext === null
          ? response(404, {}, 0)
          : response(200, { encryptedPayload: storedPlaintext }, revision);
      }
      if (method === 'POST') {
        const envelope = JSON.parse(String(init?.body || '{}')) as { encryptedPayload?: string };
        storedPlaintext = envelope.encryptedPayload || '';
        revision += 1;
        return response(200, { success: true, revision }, revision);
      }
      throw new Error('Unexpected request method: ' + method);
    }) as unknown as typeof fetch;
    const { runtime, writeCalls, markMigrationComplete } = createHistoryRuntime(fetchImpl, async payload => ({
      plaintext: payload,
      legacy: false
    }));

    await expect(runtime.pushMarketHistoryArchive([sharedArchiveEntry], 'test-secret')).resolves.toBe(true);
    expect(markMigrationComplete).not.toHaveBeenCalled();
    expect(writeCalls).toHaveLength(1);
    const archiveOnlyEnvelope = JSON.parse(String(writeCalls[0].init.body || '{}')) as { encryptedPayload: string };
    expect(JSON.parse(archiveOnlyEnvelope.encryptedPayload)).toEqual({
      brokerExecutedTrades: [],
      cashflows: [],
      marketHistory: [sharedArchiveEntry],
      marketHistoryOnly: true
    });

    runtime.clearRequestCache();
    await expect(runtime.pullCloudHistory('test-secret')).resolves.toMatchObject({
      brokerExecutedTrades: [],
      cashflows: [],
      marketHistory: [sharedArchiveEntry],
      marketHistoryOnly: true
    });
    expect(markMigrationComplete).not.toHaveBeenCalled();

    await expect(runtime.pushCloudHistory({
      brokerExecutedTrades: [{ id: 'broker-trade-1' }],
      cashflows: []
    }, 'test-secret')).resolves.toBe(true);
    expect(markMigrationComplete).toHaveBeenCalledTimes(1);
    const brokerEnvelope = JSON.parse(String(writeCalls[1].init.body || '{}')) as { encryptedPayload: string };
    expect(JSON.parse(brokerEnvelope.encryptedPayload)).toEqual({
      brokerExecutedTrades: [{ id: 'broker-trade-1' }],
      cashflows: [],
      marketHistory: [sharedArchiveEntry]
    });
    expect(methods).toEqual(['GET', 'POST', 'GET', 'POST']);
  });

  it('preserves archived market candles when Closed History broker reports are explicitly cleared', async () => {
    const original = {
      brokerExecutedTrades: [{ id: 'broker-trade-to-clear' }],
      cashflows: [{ id: 'cashflow-to-clear' }],
      marketHistory: [sharedArchiveEntry]
    };
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      methods.push(method);
      if (method === 'GET') return response(200, { encryptedPayload: JSON.stringify(original) }, 7);
      if (method === 'HEAD') return new Response(null, { status: 200, headers: { ETag: '"7"' } });
      if (method === 'POST') return response(200, { success: true, revision: 8 }, 8);
      throw new Error('Unexpected request method: ' + method);
    }) as unknown as typeof fetch;
    const { runtime, writeCalls } = createHistoryRuntime(fetchImpl, async payload => ({
      plaintext: payload,
      legacy: false
    }));

    await expect(runtime.pullCloudHistory('test-secret')).resolves.toEqual(original);
    await expect(runtime.clearCloudHistory('test-secret')).resolves.toBe(true);

    const write = JSON.parse(String(writeCalls[0].init.body || '{}')) as { encryptedPayload: string };
    expect(JSON.parse(write.encryptedPayload)).toEqual({
      brokerExecutedTrades: [],
      cashflows: [],
      marketHistory: [sharedArchiveEntry]
    });
    expect(methods).toEqual(['GET', 'HEAD', 'POST']);
  });

  it('preserves broker execution/cashflow reports when archiving and later updating daily candles', async () => {
    let revision = 7;
    let storedPlaintext = JSON.stringify({
      brokerExecutedTrades: [{ id: 'broker-trade-1' }],
      cashflows: [{ id: 'broker-cashflow-1' }]
    });
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase();
      methods.push(method);
      if (method === 'HEAD') return new Response(null, {
        status: 200,
        headers: { ETag: '"' + revision + '"' }
      });
      if (method === 'GET') return response(200, { encryptedPayload: storedPlaintext }, revision);
      if (method === 'POST') {
        const envelope = JSON.parse(String(init?.body || '{}')) as { encryptedPayload?: string };
        storedPlaintext = envelope.encryptedPayload || '';
        revision += 1;
        return response(200, { success: true, revision }, revision);
      }
      throw new Error('Unexpected request method: ' + method);
    }) as unknown as typeof fetch;
    const { runtime, writeCalls } = createHistoryRuntime(fetchImpl, async payload => ({
      plaintext: payload,
      legacy: false
    }));

    await expect(runtime.pushMarketHistoryArchive([sharedArchiveEntry], 'test-secret')).resolves.toBe(true);
    await expect(runtime.pullMarketHistoryArchive('test-secret')).resolves.toEqual([sharedArchiveEntry]);
    await expect(runtime.pushCloudHistory({
      brokerExecutedTrades: [{ id: 'broker-trade-1' }, { id: 'broker-trade-2' }],
      cashflows: [{ id: 'broker-cashflow-1' }]
    }, 'test-secret')).resolves.toBe(true);

    const firstWrite = JSON.parse(String(writeCalls[0].init.body || '{}')) as { encryptedPayload: string };
    const secondWrite = JSON.parse(String(writeCalls[1].init.body || '{}')) as { encryptedPayload: string };
    const firstPayload = JSON.parse(firstWrite.encryptedPayload);
    const secondPayload = JSON.parse(secondWrite.encryptedPayload);

    expect(firstPayload).toEqual({
      brokerExecutedTrades: [{ id: 'broker-trade-1' }],
      cashflows: [{ id: 'broker-cashflow-1' }],
      marketHistory: [sharedArchiveEntry]
    });
    expect(secondPayload).toEqual({
      brokerExecutedTrades: [{ id: 'broker-trade-1' }, { id: 'broker-trade-2' }],
      cashflows: [{ id: 'broker-cashflow-1' }],
      marketHistory: [sharedArchiveEntry]
    });
    expect(methods).toEqual(['GET', 'POST', 'HEAD', 'POST']);
  });
});
