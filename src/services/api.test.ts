import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CryptoJS from 'crypto-js';
import {
  pullCloudState,
  pushCloudState,
  pushCloudHistory,
  clearCloudHistory,
  pullCloudHistory,
  loadSyncedMarginDigest,
  saveSyncedMarginDigest,
  syncCloudState,
  proxyFetch,
  getApiRequestSchedulerSnapshot,
  getCurrentUser,
  listUsers,
  createUser,
  getGuestPortfolioSnapshot,
  publishGuestPortfolioSnapshot,
  publishGuestPortfolioSnapshots,
  clearApiRequestCaches,
  cancelPendingApiReads,
  clearFreedomCashflowCache,
  fetchFreedomTradeNetQuoteStreamOnce,
  fetchFreedomCashflows,
  fetchFreedomTradeNetTrades,
  fetchFallbackQuote,
  validateGatewaySecret,
  prepareSessionStartupBundle,
  fetchYahooDeepStockData,
  fetchYahooQuoteData,
  createFreedomQuoteStreamTicket,
  buildFreedomQuoteStreamSocketUrl,
  createFreedomAccountStreamTicket,
  createFreedomMarketDepthStreamTicket,
  buildFreedomMarketDepthStreamSocketUrl,
  fetchFreedomMarketStatus,
  fetchMarketNews,
  fetchStocktwitsStream,
  rememberYahooDeepStockData,
  clearYahooDeepStockDataCache,
  fetchMarginDigestMigrationInventory,
  migrateMarginDigestBatch
} from './api';
import * as storage from './storage';
import { TRADE_NET_CLIENT_TIMEOUT_MS } from './tradeNetTimeouts.js';
import { setMarketRequestSessionForTests } from './marketRequestGate';
import { normalizeYahooDeepStockData } from './yahooDeepDataContracts';
import { createPortfolioTransactionEvent, verifyPortfolioTransactionParity } from '../domain/portfolioTransactionJournal';

// Most API tests exercise successful proxy requests; give them a deterministic
// credential. Tests for missing credentials explicitly override this value.
beforeEach(() => {
  clearApiRequestCaches();
  setMarketRequestSessionForTests('REGULAR');
  storage.setGatewaySecret('test-gateway-secret');
});
afterEach(() => {
  vi.useRealTimers();
  clearApiRequestCaches();
  setMarketRequestSessionForTests(null);
  storage.setGatewaySecret('');
});

async function encryptV2Fixture(value: unknown, secret: string): Promise<string> {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const key = await globalThis.crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 },
    key,
    new TextEncoder().encode(JSON.stringify(value))
  );
  const toBase64 = (bytes: Uint8Array) => {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  };
  return `aesgcm:v2:${toBase64(nonce)}:${toBase64(new Uint8Array(ciphertext))}`;
}



describe('one-shot Freedom quote cancellation on account transition', () => {
  it('aborts the active q transport when pending API reads are invalidated', async () => {
    const previousFetch = globalThis.fetch;
    let networkSignal: AbortSignal | null = null;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        networkSignal = init?.signal ?? null;
        networkSignal?.addEventListener('abort', () => reject(networkSignal?.reason), { once: true });
      })
    ) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    try {
      const pending = fetchFreedomTradeNetQuoteStreamOnce('AAPL');
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

      cancelPendingApiReads();

      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect((networkSignal as AbortSignal | null)?.aborted).toBe(true);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});

describe('proxy HTTP error metadata', () => {
  it('preserves status and Retry-After headers for bounded provider retries', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      error: 'provider temporarily rate limited'
    }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '9' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    const error = await proxyFetch('provider-quote', { symbol: 'AAPL', provider: 'finnhub' })
      .catch(value => value);
    expect(error).toMatchObject({ status: 429, headers: expect.any(Headers) });
    const errorHeaders = error instanceof Error && 'headers' in error && error.headers instanceof Headers
      ? error.headers
      : null;
    expect(errorHeaders).not.toBeNull();
    expect(errorHeaders?.get('Retry-After')).toBe('9');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('preserves only the sanitized Worker phase needed to classify an edge denial', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: false,
      error: 'TradeNet access is forbidden.',
      code: 'access_forbidden',
      diagnostics: {
        phase: 'login_edge_denied_cooldown',
        providerErrorMessage: 'must not be forwarded',
        cloudflareRay: 'sensitive-upstream-detail'
      }
    }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    const error = await proxyFetch('freedom-account-stream-ticket', {}, { cache: 'no-store' })
      .catch(value => value);

    expect(error).toMatchObject({
      status: 403,
      code: 'access_forbidden',
      diagnostics: { phase: 'login_edge_denied_cooldown' }
    });
    const safeDiagnostics = error instanceof Error && 'diagnostics' in error
      ? error.diagnostics
      : undefined;
    expect(safeDiagnostics).toEqual({ phase: 'login_edge_denied_cooldown' });
    expect(String(error)).not.toContain('must not be forwarded');
    expect(String(error)).not.toContain('sensitive-upstream-detail');
  });
});

describe('broker report error classification', () => {
  it('preserves the deterministic unavailable code from the Worker', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: 'TradeNet returned an incomplete or invalid historical report. No value was stored.',
      code: 'broker_net_assets_report_unavailable',
      diagnostics: { phase: 'broker_report_validation', reason: 'non_usd_currency' }
    }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' }
    })));

    const error = await proxyFetch('freedom-net-assets-report', { date: '2024-09-24' }, {
      cache: 'no-store'
    }).catch(value => value);

    expect(error).toMatchObject({
      status: 502,
      code: 'broker_net_assets_report_unavailable'
    });
    expect(String(error)).not.toContain('non_usd_currency');
  });
});

describe('authenticated read request deduplication', () => {
  it('reuses the user returned by initial session validation', async () => {
    const user = { id: 'admin-1', name: 'Admin', role: 'admin', createdAt: '2026-01-01T00:00:00.000Z' };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      user,
      cloudKey: 'shared-cloud-key',
      state: null,
      stateRevision: 0
    }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    storage.setGatewaySecret('validated-session-secret');
    await expect(validateGatewaySecret('validated-session-secret')).resolves.toBe(true);
    await expect(getCurrentUser()).resolves.toEqual({ ...user, language: 'en' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reuses the user directory briefly and invalidates it after a user mutation', async () => {
    let version = 1;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({
          user: { id: 'guest-2', name: 'Guest 2', role: 'guest', createdAt: '2026-01-02T00:00:00.000Z' }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        users: [{ id: 'guest-' + version, name: 'Guest ' + version, role: 'guest', createdAt: '2026-01-01T00:00:00.000Z' }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(listUsers()).resolves.toHaveLength(1);
    await expect(listUsers()).resolves.toEqual(await listUsers());
    expect(fetchMock.mock.calls.filter((call) => (call[1] as RequestInit)?.method !== 'POST')).toHaveLength(1);

    await createUser({ name: 'Guest 2', password: 'test-password', role: 'guest' });
    version = 2;
    await expect(listUsers()).resolves.toMatchObject([{ id: 'guest-2' }]);
    expect(fetchMock.mock.calls.filter((call) => (call[1] as RequestInit)?.method === 'POST')).toHaveLength(1);
    expect(fetchMock.mock.calls.filter((call) => (call[1] as RequestInit)?.method !== 'POST')).toHaveLength(2);
  });

  it('coalesces simultaneous guest projection reads without caching later reads', async () => {
    const resolvers: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolvers.push(resolve); }));
    vi.stubGlobal('fetch', fetchMock);

    const first = getGuestPortfolioSnapshot();
    const second = getGuestPortfolioSnapshot();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const response = () => new Response(JSON.stringify({ snapshot: { updatedAt: 10, tranches: [] } }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
    resolvers[0](response());
    await expect(Promise.all([first, second])).resolves.toEqual([
      { updatedAt: 10, tranches: [], ledger: [], ledgerUpdatedAt: 0 }, { updatedAt: 10, tranches: [], ledger: [], ledgerUpdatedAt: 0 }
    ]);

    const nextRead = getGuestPortfolioSnapshot();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolvers[1](response());
    await expect(nextRead).resolves.toEqual({ updatedAt: 10, tranches: [], ledger: [], ledgerUpdatedAt: 0 });
  });
});

describe('public Freedom US market status', () => {
  it('requests only the compact status endpoint without caching', async () => {
    const updatedAt = 1_800_000_000_000;
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      provider: 'Freedom TradeNet',
      marketStatus: {
        market: 'US equities', code: 'FIX', status: 'MARKET', source: 'FIX',
        name: null, providerStatus: null, openTime: null, closeTime: null,
        timezoneOffset: null, providerTime: null, exchanges: []
      },
      updatedAt
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchFreedomMarketStatus()).resolves.toEqual({
      ok: true,
      provider: 'Freedom TradeNet',
      marketStatus: {
        market: 'US equities', code: 'FIX', status: 'MARKET', source: 'FIX',
        name: null, providerStatus: null, openTime: null, closeTime: null,
        timezoneOffset: null, providerTime: null, exchanges: []
      },
      updatedAt
    });
    const [requestUrl, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(requestUrl).searchParams.get('action')).toBe('freedom-market-status');
    expect(requestInit.cache).toBe('no-store');
  });

  it('preserves provider opening, closing, timezone, observation-time, and mixed-exchange details', async () => {
    const payload = {
      ok: true, provider: 'Freedom TradeNet',
      marketStatus: {
        market: 'US equities', code: 'US', status: 'MIXED', source: 'US_EXCHANGES',
        name: 'NASDAQ / NYSE', providerStatus: 'MIXED',
        openTime: '09:30:00', closeTime: '16:00:00', timezoneOffset: '+03:00',
        providerTime: '2026-11-03 09:00:00',
        exchanges: [
          { name: 'NASDAQ', code: 'NASDAQ', providerStatus: 'OPEN', openTime: '09:30:00', closeTime: '16:00:00', timezoneOffset: '+03:00' },
          { name: 'NYSE', code: 'NYSE', providerStatus: 'CLOSE', openTime: '09:30:00', closeTime: '16:00:00', timezoneOffset: '+03:00' }
        ]
      },
      updatedAt: 1_800_000_000_000
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(payload), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    })));
    await expect(fetchFreedomMarketStatus()).resolves.toMatchObject({
      marketStatus: payload.marketStatus
    });
  });

  it('accepts the explicit MIXED state instead of coercing two differing exchanges to a calendar phase', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true, provider: 'Freedom TradeNet',
      marketStatus: { market: 'US equities', code: 'US', status: 'MIXED', source: 'US_EXCHANGES' },
      updatedAt: 1_800_000_000_000
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    await expect(fetchFreedomMarketStatus()).resolves.toMatchObject({
      marketStatus: { status: 'MIXED' }
    });
  });

  it.each(['PREV', 'PRE', 'OPEN', 'POST'])('rejects raw provider state %s until the Worker maps it to a UI phase', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      provider: 'Freedom TradeNet',
      marketStatus: { market: 'US equities', code: 'FIX', status, source: 'FIX' },
      updatedAt: 1_800_000_000_000
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    await expect(fetchFreedomMarketStatus()).rejects.toThrow();
  });

  it('rejects an absent US-equities status instead of showing an unsupported placeholder', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: false, error: 'US equity market status is temporarily unavailable.'
    }), { status: 502, headers: { 'Content-Type': 'application/json' } })));
    await expect(fetchFreedomMarketStatus()).rejects.toThrow();
  });
});

describe('persistent Freedom quote stream transport', () => {
  it('normalizes ticker symbols and obtains a short-lived one-use ticket over authenticated HTTPS', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      ticket: 'a'.repeat(64),
      expiresAt: 1_800_000_000_000
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(createFreedomQuoteStreamTicket([' googl ', 'AAPL', 'GOOGL']))
      .resolves.toEqual({
        ticket: 'a'.repeat(64),
        expiresAt: 1_800_000_000_000,
        symbols: ['GOOGL.US', 'AAPL.US']
      });

    const [requestUrl, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const url = new URL(requestUrl);
    expect(url.searchParams.get('action')).toBe('freedom-quote-stream-ticket');
    expect(url.searchParams.get('symbols')).toBe('GOOGL.US,AAPL.US');
    expect(url.searchParams.get('batchProtocolVersion')).toBe('1');
    expect(requestInit.headers).toMatchObject({
      'X-App-Auth': 'test-gateway-secret',
      Authorization: 'Bearer test-gateway-secret'
    });
    expect(requestInit.cache).toBe('no-store');
  });

  it('requests an administrator account ticket with the batched socket protocol enabled', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true, ticket: 'c'.repeat(64), expiresAt: 1_800_000_000_000
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(createFreedomAccountStreamTicket()).resolves.toEqual({
      ticket: 'c'.repeat(64),
      expiresAt: 1_800_000_000_000,
      events: ['portfolio', 'orders']
    });
    const [requestUrl, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const url = new URL(requestUrl);
    expect(url.searchParams.get('action')).toBe('freedom-account-stream-ticket');
    expect(url.searchParams.get('batchProtocolVersion')).toBe('1');
    expect(requestInit.cache).toBe('no-store');
    expect(new Headers(requestInit.headers).get('X-App-Auth')).toBe('test-gateway-secret');
  });

  it('builds a browser WebSocket URL containing only the one-use ticket, never app credentials', () => {
    const url = new URL(buildFreedomQuoteStreamSocketUrl('b'.repeat(64)));
    expect(url.protocol).toBe('wss:');
    expect(url.searchParams.get('action')).toBe('freedom-quote-socket');
    expect(url.searchParams.get('ticket')).toBe('b'.repeat(64));
    expect(url.searchParams.has('SID')).toBe(false);
    expect(url.searchParams.has('secret')).toBe(false);
  });

  it('rejects invalid ticket responses and oversized ticker sets before opening a socket', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      ticket: 'not-a-ticket'
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(createFreedomQuoteStreamTicket(['AAPL'])).rejects.toThrow('server did not issue a valid quote stream ticket');
    await expect(createFreedomQuoteStreamTicket(
      Array.from({ length: 11 }, (_, index) => `TICKER${index}`)
    )).rejects.toThrow('between 1 and 10');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('administrator Market Depth stream transport', () => {
  it('requests a ticker-bound one-use ticket over authenticated HTTPS', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      ticket: 'd'.repeat(64),
      expiresAt: 1_800_000_000_000,
      symbol: 'GOOGL.US'
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(createFreedomMarketDepthStreamTicket(' googl '))
      .resolves.toEqual({
        ticket: 'd'.repeat(64),
        expiresAt: 1_800_000_000_000,
        symbol: 'GOOGL.US'
      });

    const [requestUrl, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(requestUrl).searchParams.get('action')).toBe('freedom-market-depth-stream-ticket');
    expect(new URL(requestUrl).searchParams.get('symbol')).toBe('GOOGL.US');
    expect(new URL(requestUrl).searchParams.get('batchProtocolVersion')).toBe('1');
    expect(requestInit.cache).toBe('no-store');
    const requestHeaders = new Headers(requestInit.headers);
    expect(requestHeaders.get('X-App-Auth')).toBe('test-gateway-secret');
    expect(requestHeaders.get('Authorization')).toBeTruthy();
  });

  it('builds a browser socket URL with only the scoped ticket', () => {
    const url = new URL(buildFreedomMarketDepthStreamSocketUrl('e'.repeat(64)));
    expect(url.protocol).toBe('wss:');
    expect(url.searchParams.get('action')).toBe('freedom-market-depth-socket');
    expect(url.searchParams.get('ticket')).toBe('e'.repeat(64));
    expect(url.searchParams.has('symbol')).toBe(false);
    expect(url.searchParams.has('SID')).toBe(false);
    expect(url.searchParams.has('secret')).toBe(false);
  });

  it('rejects invalid tickers and invalid ticket payloads', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      ticket: 'invalid',
      symbol: 'AAPL.US'
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(createFreedomMarketDepthStreamTicket('AAPL,MSFT')).rejects.toThrow('valid ticker');
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(createFreedomMarketDepthStreamTicket('AAPL')).rejects.toThrow('valid Market Depth stream ticket');
  });
});

describe('proxy request coalescing', () => {
  it('preserves safe provider cache metadata from the legacy news response header', async () => {
    const metadata = {
      provider: 'finnhub_news',
      fetchedAt: 12_000,
      freshUntil: 912_000,
      staleUntil: 912_000,
      freshness: 'fresh'
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify([
      { headline: 'Cached headline' }
    ]), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'X-Provider-Cache-Metadata': JSON.stringify(metadata)
      }
    })));

    const result = await proxyFetch('news', { symbol: 'AAPL' });
    expect(result).toEqual([{ headline: 'Cached headline' }]);
    expect(Array.isArray(result)).toBe(true);
    expect((result as typeof result & { cacheMetadata?: unknown }).cacheMetadata).toEqual(metadata);
  });

  it('shares identical concurrent market-data requests', async () => {
    let resolveFetch!: (value: any) => void;
    const fetchMock = vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }));
    vi.stubGlobal('fetch', fetchMock);

    const first = proxyFetch('news', { symbol: 'AAPL' });
    const second = proxyFetch('news', { symbol: 'AAPL' });
    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFetch({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ articles: [] })
    });
    await expect(Promise.all([first, second])).resolves.toEqual([{ articles: [] }, { articles: [] }]);
  });

  it('does not coalesce requests with different symbols', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ ok: true })
    });
    vi.stubGlobal('fetch', fetchMock);

    await Promise.all([
      proxyFetch('news', { symbol: 'AAPL' }),
      proxyFetch('news', { symbol: 'MSFT' })
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('prioritizes critical quote and interactive history reads ahead of background deep-data', async () => {
    const resolvers: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      new Promise<Response>((resolve) => { resolvers.push(resolve); })
    );
    vi.stubGlobal('fetch', fetchMock);
    const response = () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });

    const initialQuotes = ['AAPL', 'MSFT', 'GOOGL', 'NVDA'].map((symbol) =>
      proxyFetch('quote', { symbol }, { cache: 'no-store' })
    );
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));

    storage.setGatewaySecret('old-session-secret');
    const backgroundDeepData = proxyFetch('', { symbol: 'META' }, { method: 'POST' });
    storage.setGatewaySecret('new-session-secret');
    const nextQuote = proxyFetch('quote', { symbol: 'TSLA' }, { cache: 'no-store' });
    const foregroundTrades = fetchFreedomTradeNetTrades('2026-11-20', 'interactive');
    expect(getApiRequestSchedulerSnapshot()).toMatchObject({ active: 4, queued: 3 });

    resolvers[0](response());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));
    expect(new URL(fetchMock.mock.calls[4][0] as string).searchParams.get('action')).toBe('quote');
    expect(new Headers(fetchMock.mock.calls[4][1]?.headers).get('X-App-Auth')).toBe('new-session-secret');

    // Free one slot: the interactive history request must precede background deep-data.
    resolvers[1](response());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(6));
    expect(new URL(fetchMock.mock.calls[5][0] as string).searchParams.get('action')).toBe('freedom-trades');
    expect(new URL(fetchMock.mock.calls[5][0] as string).searchParams.get('fromDate')).toBe('2026-11-20');
    expect(new Headers(fetchMock.mock.calls[5][1]?.headers).get('X-App-Auth')).toBe('new-session-secret');

    resolvers[5](response());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(7));
    expect(new URL(fetchMock.mock.calls[6][0] as string).searchParams.has('action')).toBe(false);
    expect(new Headers(fetchMock.mock.calls[6][1]?.headers).get('X-App-Auth')).toBe('old-session-secret');

    for (const index of [2, 3, 4, 6]) resolvers[index](response());

    await Promise.all([...initialQuotes, backgroundDeepData, nextQuote, foregroundTrades]);
    expect(getApiRequestSchedulerSnapshot()).toMatchObject({ active: 0, queued: 0 });
  });
});

describe('cloud state sync', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('never trusts a Gateway Secret embedded in portfolio state', async () => {
    storage.setGatewaySecret('trusted-stored-secret');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers()
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const result = await pushCloudState({
        activeView: 'AAPL',
        balance: 1250,
        gatewaySecret: 'untrusted-state-secret'
      }, { showToast: vi.fn() });

      expect(result).toBe(true);
      expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
        'X-App-Auth': 'trusted-stored-secret',
        Authorization: 'Bearer trusted-stored-secret'
      });
    } finally {
      storage.setGatewaySecret('');
    }
  });

  it('reports cloud sync status through a callback without transport-layer DOM access', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ ETag: '"1"' })
    });
    const onStatusChange = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await pushCloudState(
      { activeView: 'AAPL', balance: 100 },
      { secret: 'cloud-encryption-secret', showToast: vi.fn(), onStatusChange }
    );

    expect(result).toBe(true);
    expect(onStatusChange).toHaveBeenCalledWith('synced');
  });

  it('gives an actionable recovery path for cloud revision conflicts without retrying a stale write', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      headers: new Headers({ ETag: '"8"' }),
      json: async () => ({
        error: 'Cloud portfolio changed since this device last synced. Pull the latest state before saving.',
        conflict: true,
        currentRevision: 8
      })
    });
    const showToast = vi.fn();
    const logAppMessage = vi.fn();
    const onStatusChange = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(pushCloudState(
      { activeView: 'CONFLICT-RECOVERY-TEST', balance: 42 },
      { secret: 'cloud-conflict-test-secret', showToast, logAppMessage, onStatusChange }
    )).resolves.toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(
      'Cloud data changed on another device. Export this device’s backup, pull the latest shared state, reconcile your changes, then sync again.',
      'error'
    );
    expect(logAppMessage).toHaveBeenCalledWith(expect.stringContaining('[Cloud Conflict]'));
    expect(onStatusChange).toHaveBeenCalledWith('conflict');
  });

  it('round-trips the append-only journal through encrypted cloud snapshot restoration', async () => {
    const secret = 'cloud-journal-round-trip-secret';
    const now = Date.now();
    const deposit = createPortfolioTransactionEvent({
      type: 'cash.deposit',
      effectiveAt: now - 60_000,
      grossAmount: 1_000,
      cashDelta: 1_000,
      note: 'Opening cash funding'
    }, {
      eventId: 'cloud-journal-deposit-001',
      actor: { type: 'user' },
      source: 'manual-funding'
    }, now - 60_000);
    const buy = createPortfolioTransactionEvent({
      type: 'trade.buy',
      effectiveAt: now - 30_000,
      ticker: 'AAPL',
      quantity: 2,
      positionQuantityDelta: 2,
      unitPrice: 100,
      grossAmount: 200,
      cashDelta: -200
    }, {
      eventId: 'cloud-journal-buy-001',
      actor: { type: 'user' },
      source: 'manual'
    }, now - 30_000);
    const rollover = createPortfolioTransactionEvent({
      type: 'margin.interest',
      effectiveAt: now - 15_000,
      grossAmount: 5,
      marginDebtDelta: 5,
      realizedMarginChargeDelta: 5,
      note: 'Recorded as realized margin interest.'
    }, {
      eventId: 'cloud-journal-rollover-001',
      actor: { type: 'system' },
      source: 'rollover'
    }, now - 15_000);
    const expectedEvents = [deposit, buy, rollover];
    const captured: { encryptedSnapshot?: { encryptedPayload: string } } = {};
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        captured.encryptedSnapshot = JSON.parse(String(init.body));
        return new Response('{}', { status: 200, headers: { ETag: '"1"' } });
      }
      if (!captured.encryptedSnapshot) throw new Error('Cloud snapshot was not uploaded before restoration.');
      return new Response(JSON.stringify(captured.encryptedSnapshot), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"1"' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(storage, 'saveState').mockReturnValue(true);
    const onRestored = vi.fn();

    const committed = await pushCloudState({
      activeView: 'AAPL',
      balance: -5,
      cashBalance: 800,
      realizedMarginCharged: 5,
      cashCushion: { freeCash: 800, holdings: [] },
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 2,
          currentPrice: 100,
          pt: 110,
          commBuy: 0,
          tranches: [{ qty: 2, price: 100, date: '2026-11-06' }]
        }
      },
      transactionEvents: expectedEvents,
      lastRolloverTimestamp: now
    }, {
      secret,
      showToast: vi.fn()
    });

    expect(committed).toBe(true);
    expect(captured.encryptedSnapshot?.encryptedPayload).toMatch(/^aesgcm:v2:/);
    const restored = await pullCloudState({
      state: {},
      secret,
      allowCloudWrites: false,
      pullCloudAndRewriteLocal: onRestored,
      showToast: vi.fn(),
      logAppMessage: vi.fn()
    });

    expect(restored.transactionEvents).toEqual(expectedEvents);
    expect(onRestored).toHaveBeenCalledWith(expect.objectContaining({
      transactionEvents: expectedEvents,
      positions: expect.objectContaining({ AAPL: expect.objectContaining({ shares: 2 }) }),
      cashCushion: expect.objectContaining({ freeCash: 800 }),
      balance: -5,
      realizedMarginCharged: 5
    }), false);
    expect(verifyPortfolioTransactionParity(restored.transactionEvents ?? [], restored).matches).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not mutate the live state when excluding local-only fields from cloud backup', async () => {
    const state = {
      activeView: 'AAPL',
      balance: 1250,
      gatewaySecret: 'local-only-secret',
      marginBalance: 500
    };
    const originalState = { ...state };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    const result = await pushCloudState(state, {
      secret: 'cloud-encryption-secret',
      showToast: vi.fn()
    });

    expect(result).toBe(true);
    expect(state).toEqual(originalState);
    expect(fetchMock.mock.calls[0][1].headers['If-Match']).toMatch(/^"\d+"$/);

    const request = fetchMock.mock.calls[0][1] as RequestInit;
    const payload = JSON.parse(String(request.body));
    expect(payload.encryptedPayload).toMatch(/^aesgcm:v2:[A-Za-z0-9+/]+=*:[A-Za-z0-9+/]+=*$/);
    expect(payload.encryptedPayload).not.toContain('cloud-encryption-secret');
  });
  it('does not persist a cloud response after the authenticated session changes mid-pull', async () => {
    let isCurrent = true;
    let resolveResponse!: (response: Response) => void;
    const responsePromise = new Promise<Response>((resolve) => { resolveResponse = resolve; });
    const fetchMock = vi.fn(() => responsePromise);
    vi.stubGlobal('fetch', fetchMock);
    const saveSpy = vi.spyOn(storage, 'saveState').mockReturnValue(true);
    const rewriteLocal = vi.fn();
    const reportResult = vi.fn();

    const pending = pullCloudState({
      state: { activeView: 'LOCAL', balance: 1000 },
      secret: 'cloud-encryption-secret',
      allowCloudWrites: false,
      isCurrentSession: () => isCurrent,
      pullCloudAndRewriteLocal: rewriteLocal,
      showToast: vi.fn(),
      logAppMessage: vi.fn()
    }, reportResult);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    isCurrent = false;
    resolveResponse(new Response(JSON.stringify({
      activeView: 'STALE-CLOUD',
      balance: 9999,
      lastRolloverTimestamp: Date.now()
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ETag: '"42"' }
    }));

    await pending;

    expect(saveSpy).not.toHaveBeenCalled();
    expect(rewriteLocal).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(false);
  });

  it('does not start a cloud request for an already-stale account session', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const reportResult = vi.fn();

    await pullCloudState({
      state: { activeView: 'LOCAL', balance: 1000 },
      secret: 'cloud-encryption-secret',
      isCurrentSession: () => false,
      showToast: vi.fn()
    }, reportResult);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(false);
  });

  it('imports shared portfolio state for read-only guests without posting legacy cloud history', async () => {
    const secret = 'guest-read-only-history-migration-secret';
    const encryptedPayload = await encryptV2Fixture({
      activeView: 'AAPL',
      balance: 1250,
      brokerExecutedTrades: [{ id: 'legacy-trade-1' }],
      cashflows: [{ id: 'legacy-cashflow-1' }],
      lastRolloverTimestamp: Date.now()
    }, secret);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(_input);
      const method = String(init?.method || 'GET').toUpperCase();
      if (url.endsWith('/api/state')) {
        return new Response(JSON.stringify({ encryptedPayload }), {
          status: 200, headers: { 'Content-Type': 'application/json', ETag: '"8"' }
        });
      }
      if (url.endsWith('/api/history') && method === 'HEAD') {
        return new Response(null, {
          status: 404, headers: { 'Content-Type': 'application/json', ETag: '"0"' }
        });
      }
      throw new Error('Unexpected request: ' + method + ' ' + url);
    });
    vi.stubGlobal('fetch', fetchMock);
    const rewriteLocal = vi.fn();
    const reportResult = vi.fn();
    const showToast = vi.fn();
    const logAppMessage = vi.fn();
    vi.spyOn(storage, 'saveState').mockReturnValue(true);

    const result = await pullCloudState({
      state: { activeView: 'LOCAL', balance: 0 },
      secret,
      allowCloudWrites: false,
      pullCloudAndRewriteLocal: rewriteLocal,
      showToast,
      logAppMessage
    }, reportResult);

    expect(showToast).not.toHaveBeenCalled();
    expect(result.activeView).toBe('AAPL');
    expect(rewriteLocal).toHaveBeenCalledWith(expect.objectContaining({ activeView: 'AAPL' }), false);
    expect(reportResult).toHaveBeenCalledWith(true);
    expect(fetchMock.mock.calls.map(call => (call[1] as RequestInit)?.method || 'GET')).toEqual(['GET', 'HEAD']);
  });

  it('returns false when a failed cloud pull falls back to a truthy local state', async () => {
    const localState = { activeView: 'AAPL', balance: 1250 };
    const fetchMock = vi.fn().mockRejectedValue(new Error('Network unavailable'));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await syncCloudState('pull', {
      state: localState,
      secret: 'cloud-encryption-secret',
      showToast: vi.fn(),
      logAppMessage: vi.fn()
    });

    expect(result).toBe(false);
  });
});


describe('cloud revision conflict handling', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('serializes concurrent pushes and uses the revision returned by the prior push', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ ETag: '"42"' }),
        json: async () => ({})
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ ETag: '"43"' }),
        json: async () => ({})
      });
    vi.stubGlobal('fetch', fetchMock);

    const results = await Promise.all([
      pushCloudState({ activeView: 'AAPL', balance: 100 }, {
        secret: 'cloud-encryption-secret',
        showToast: vi.fn()
      }),
      pushCloudState({ activeView: 'MSFT', balance: 200 }, {
        secret: 'cloud-encryption-secret',
        showToast: vi.fn()
      })
    ]);

    expect(results).toEqual([true, true]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondHeaders = fetchMock.mock.calls[1][1].headers as Record<string, string>;
    expect(secondHeaders['If-Match']).toBe('"42"');
  });

  it('retries an ambiguous cloud snapshot write with the same idempotency key and request body', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('connection reset after request submission'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, revision: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"1"' }
      }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(pushCloudState({ positions: { AAPL: { shares: 2 } }, balance: -200 }, {
      secret: 'cloud-idempotency-client-secret',
      showToast: vi.fn()
    })).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = fetchMock.mock.calls[0] as [RequestInfo | URL, RequestInit];
    const retry = fetchMock.mock.calls[1] as [RequestInfo | URL, RequestInit];
    const firstHeaders = first[1].headers as Record<string, string>;
    const retryHeaders = retry[1].headers as Record<string, string>;
    expect(firstHeaders['Idempotency-Key']).toMatch(/^cloud:/);
    expect(retryHeaders['Idempotency-Key']).toBe(firstHeaders['Idempotency-Key']);
    expect(retryHeaders['If-Match']).toBe(firstHeaders['If-Match']);
    expect(retry[1].body).toBe(first[1].body);
  });

  it('retries a transient server failure but does not retry a cloud revision conflict', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'temporary failure' }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, revision: 1 }), {
        status: 200, headers: { 'Content-Type': 'application/json', ETag: '"1"' }
      }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(pushCloudState({ activeView: 'AAPL', balance: 100 }, {
      secret: 'cloud-idempotency-503-secret',
      showToast: vi.fn()
    })).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers)
      .toMatchObject((fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>);

    const conflictMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: 'Cloud portfolio changed on another device.'
    }), { status: 409, headers: { 'Content-Type': 'application/json', ETag: '"8"' } }));
    vi.stubGlobal('fetch', conflictMock);
    await expect(pushCloudState({ activeView: 'MSFT', balance: 200 }, {
      secret: 'cloud-idempotency-conflict-secret',
      showToast: vi.fn()
    })).resolves.toBe(false);
    expect(conflictMock).toHaveBeenCalledTimes(1);
  });

  it('drops a queued push when its account session changes before the write starts', async () => {
    let resolveFirstResponse!: (response: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => { resolveFirstResponse = resolve; });
    const fetchMock = vi.fn().mockImplementationOnce(() => firstResponse);
    vi.stubGlobal('fetch', fetchMock);

    const first = pushCloudState({ activeView: 'FIRST', balance: 100 }, {
      secret: 'cloud-encryption-secret',
      showToast: vi.fn()
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    let isCurrent = true;
    const second = pushCloudState({ activeView: 'STALE-SECOND', balance: 200 }, {
      secret: 'cloud-encryption-secret',
      isCurrentSession: () => isCurrent,
      showToast: vi.fn()
    });
    isCurrent = false;
    resolveFirstResponse(new Response('{}', {
      status: 200,
      headers: new Headers({ ETag: '"42"' })
    }));

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a conflict instead of silently overwriting a newer cloud state', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      headers: new Headers({ ETag: '"7"' }),
      json: async () => ({ error: 'Cloud portfolio changed since this device last synced.' })
    });
    vi.stubGlobal('fetch', fetchMock);
    const showToast = vi.fn();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await pushCloudState({ activeView: 'AAPL', balance: 1250 }, {
      secret: 'cloud-encryption-secret',
      showToast
    });

    expect(result).toBe(false);
    expect(showToast).toHaveBeenCalledWith(
      'Cloud data changed on another device. Export this device’s backup, pull the latest shared state, reconcile your changes, then sync again.',
      'error'
    );
  });
});


describe('cloud pull persistence failures', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not report success or rewrite the UI when local persistence fails', async () => {
    const secret = 'cloud-encryption-secret';
    const encryptedPayload = CryptoJS.AES.encrypt(
      JSON.stringify({ activeView: 'AAPL', balance: 1250, lastRolloverTimestamp: Date.now() }),
      secret
    ).toString();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ ETag: '"4"' }),
      json: async () => ({ encryptedPayload })
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(storage, 'saveState').mockReturnValue(false);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const rewriteLocal = vi.fn();
    const applyCloudSnapshot = vi.fn((snapshot: Record<string, unknown>) => {
      if (!storage.saveState(snapshot)) {
        throw new Error('Cloud state was downloaded but could not be saved to this device. Check browser storage availability and free space, then retry.');
      }
      rewriteLocal(snapshot);
    });
    const showToast = vi.fn();
    const reportResult = vi.fn();

    await pullCloudState({
      state: { activeView: 'MSFT', balance: 1000 },
      secret,
      pullCloudAndRewriteLocal: applyCloudSnapshot,
      showToast,
      logAppMessage: vi.fn()
    }, reportResult);

    expect(applyCloudSnapshot).toHaveBeenCalledTimes(1);
    expect(reportResult).toHaveBeenCalledWith(false);
    expect(rewriteLocal).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('Cloud sync failed', 'error');
  });
});



describe('versioned cloud encryption', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('rejects modified AES-GCM ciphertext without persisting it', async () => {
    const secret = 'cloud-encryption-secret';
    const validPayload = {
      encryptedPayload: 'aesgcm:v2:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA=='
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ ETag: '"44"' }),
      json: async () => validPayload
    });
    vi.stubGlobal('fetch', fetchMock);
    const saveSpy = vi.spyOn(storage, 'saveState').mockReturnValue(true);
    const reportResult = vi.fn();
    const showToast = vi.fn();

    await pullCloudState({
      state: { activeView: 'LOCAL', balance: 1000 },
      secret,
      showToast,
      logAppMessage: vi.fn()
    }, reportResult);

    expect(saveSpy).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(false);
    expect(showToast).toHaveBeenCalledWith('Cloud sync failed', 'error');
  });

  it('rejects malformed decrypted portfolio containers before replacing local state', async () => {
    const secret = 'cloud-encryption-secret';
    const encryptedPayload = await encryptV2Fixture({
      positions: null,
      cashCushion: { freeCash: 10, holdings: [] },
      closedTrades: []
    }, secret);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ encryptedPayload }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ETag: '"69"' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const saveSpy = vi.spyOn(storage, 'saveState').mockReturnValue(true);
    const showToast = vi.fn();

    await pullCloudState({
      state: { activeView: 'LOCAL' },
      secret,
      allowCloudWrites: false,
      showToast,
      logAppMessage: vi.fn()
    });

    expect(saveSpy).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('Cloud sync failed', 'error');
  });

  it('reads legacy CryptoJS ciphertext, writes AES-GCM, and verifies the saved replacement', async () => {
    const secret = 'cloud-encryption-secret';
    const legacyPayload = CryptoJS.AES.encrypt(JSON.stringify({
      activeView: 'AAPL',
      balance: 1250,
      lastRolloverTimestamp: Date.now()
    }), secret).toString();
    let revision = 70;
    let storedPayload = legacyPayload;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        storedPayload = JSON.parse(String(init.body)).encryptedPayload;
        revision += 1;
        return new Response(JSON.stringify({ success: true, revision }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
        });
      }
      return new Response(JSON.stringify({ encryptedPayload: storedPayload }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(storage, 'saveState').mockReturnValue(true);
    const showToast = vi.fn();

    const result = await pullCloudState({
      state: { activeView: 'LOCAL', balance: 0 },
      secret,
      showToast,
      logAppMessage: vi.fn()
    });

    expect(result.activeView).toBe('AAPL');
    expect(fetchMock.mock.calls.map(call => (call[1] as RequestInit).method || 'GET')).toEqual(['GET', 'POST', 'GET']);
    expect(storedPayload).toMatch(/^aesgcm:v2:/);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('keeps the local portfolio and reports a failed encryption upgrade', async () => {
    const secret = 'cloud-encryption-failure-secret';
    const legacyPayload = CryptoJS.AES.encrypt(JSON.stringify({
      activeView: 'AAPL',
      balance: 1250,
      lastRolloverTimestamp: Date.now()
    }), secret).toString();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ encryptedPayload: legacyPayload }), {
        status: 200, headers: { 'Content-Type': 'application/json', ETag: '"80"' }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'temporarily unavailable' }), {
        status: 503, headers: { 'Content-Type': 'application/json' }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'temporarily unavailable again' }), {
        status: 503, headers: { 'Content-Type': 'application/json' }
      }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(storage, 'saveState').mockReturnValue(true);
    const showToast = vi.fn();

    const result = await pullCloudState({
      state: { activeView: 'LOCAL', balance: 0 },
      secret,
      showToast,
      logAppMessage: vi.fn()
    });

    expect(result.activeView).toBe('AAPL');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining('Cloud encryption upgrade could not be verified'),
      'error'
    );
  });
});

describe('Gateway Secret validation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('accepts valid credentials when cloud state exists', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        user: { id: 'admin-1', name: 'Admin', role: 'admin', createdAt: '2026-01-01T00:00:00.000Z' },
        cloudKey: 'shared-cloud-key',
        state: null,
        stateRevision: 0
      })
    }));
    await expect((await import('./api')).validateGatewaySecret('valid-secret')).resolves.toBe(true);
  });

  it('validates a guest session without requesting the shared portfolio endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        user: { id: 'guest-1', name: 'Guest', role: 'guest', createdAt: '2026-01-01T00:00:00.000Z' },
        guestPortfolio: {
          snapshot: { updatedAt: 0, tranches: [] },
          ledger: [],
          ledgerUpdatedAt: 0,
          revision: 0
        }
      })
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect((await import('./api')).validateGatewaySecret('valid-secret')).resolves.toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/auth/startup-bundle');
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('/api/state');
  });

  it('prepares the startup bundle at the entry handoff and reuses it during app validation', async () => {
    const user = {
      id: 'admin-1',
      name: 'Admin',
      role: 'admin',
      createdAt: '2026-01-01T00:00:00.000Z'
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      user,
      cloudKey: 'shared-cloud-key',
      state: null,
      stateRevision: 4
    }), { status: 200, headers: { 'Cache-Control': 'no-store' } }));
    vi.stubGlobal('fetch', fetchMock);
    storage.setGatewaySecret('entry-session-token');

    await expect(prepareSessionStartupBundle('entry-session-token')).resolves.toBe(true);
    await expect(prepareSessionStartupBundle('entry-session-token')).resolves.toBe(true);
    await expect(validateGatewaySecret('entry-session-token')).resolves.toBe(true);
    await expect(getCurrentUser()).resolves.toMatchObject({ id: 'admin-1', role: 'admin' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/auth/startup-bundle');
  });

  it('rejects invalid credentials', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    await expect((await import('./api')).validateGatewaySecret('wrong-secret')).resolves.toBe(false);
  });

  it('distinguishes unavailable validation from an invalid credential', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: 'gateway unavailable' })
    }));
    await expect((await import('./api')).validateGatewaySecret('valid-secret'))
      .rejects.toThrow('gateway unavailable');

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await expect((await import('./api')).validateGatewaySecret('valid-secret')).rejects.toThrow('offline');
  });

  it('does not make a request for an empty secret', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect((await import('./api')).validateGatewaySecret('  ')).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('guest portfolio projection API', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads only the authenticated guest projection', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      snapshot: { updatedAt: 100, tranches: [{
        id: 'AAPL:buy-1', ticker: 'AAPL', name: 'Apple', quantity: 2,
        averagePrice: 100, marketPrice: 120, marketValue: 240, purchasedAt: 50
      }] },
      ledger: [{ assignmentId: 'assignment-aapl', trancheId: 'AAPL:buy-1', ticker: 'AAPL', name: 'Apple', assignedQuantity: 2, openQuantity: 2, averagePrice: 100, purchasedAt: 50, assignedAt: 75, updatedAt: 100, endedAt: null, status: 'active' }],
      ledgerUpdatedAt: 100,
      revision: 3
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const { getGuestPortfolioSnapshot } = await import('./api');
    const snapshot = await getGuestPortfolioSnapshot();
    expect(snapshot.tranches).toHaveLength(1);
    expect(snapshot.tranches[0]).toMatchObject({ ticker: 'AAPL', quantity: 2 });
    expect(snapshot.ledger).toMatchObject([{ assignmentId: 'assignment-aapl', status: 'active', openQuantity: 2 }]);
    expect(snapshot.ledgerUpdatedAt).toBe(100);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/guest-portfolio');
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      Authorization: 'Bearer test-gateway-secret',
      'X-App-Auth': 'test-gateway-secret'
    });
  });

  it('publishes changed guest projections in one batch request and skips unchanged snapshots', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      success: true, revisions: { 'guest-1': 1, 'guest-2': 1 }
    }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const publications = [
      {
        guestId: 'guest-1',
        snapshot: { updatedAt: 100, tranches: [{ id: 'AAPL:1', ticker: 'AAPL', quantity: 2 }] as any, ledger: [], ledgerUpdatedAt: 0 },
        ledgerUpserts: [{
          assignmentId: 'assignment-aapl', trancheId: 'AAPL:1', ticker: 'AAPL', name: 'Apple',
          assignedQuantity: 2, openQuantity: 2, averagePrice: 100, purchasedAt: 50,
          assignedAt: 75, updatedAt: 100, endedAt: null, status: 'active' as const
        }],
        retainedAssignmentIds: ['assignment-aapl']
      },
      {
        guestId: 'guest-2',
        snapshot: { updatedAt: 100, tranches: [{ id: 'MSFT:1', ticker: 'MSFT', quantity: 3 }] as any, ledger: [], ledgerUpdatedAt: 0 },
        ledgerUpserts: [],
        retainedAssignmentIds: []
      }
    ];

    await publishGuestPortfolioSnapshots(publications);
    await publishGuestPortfolioSnapshots(publications.map(item => ({
      ...item,
      snapshot: { ...item.snapshot, updatedAt: 200 },
      ledgerUpserts: item.ledgerUpserts?.map(record => ({ ...record, updatedAt: 200 }))
    })));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/guest-portfolio');
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toMatchObject({
      snapshots: [
        {
          guestId: 'guest-1',
          snapshot: { tranches: [expect.objectContaining({ ticker: 'AAPL' })] },
          ledgerUpserts: [expect.objectContaining({ assignmentId: 'assignment-aapl', openQuantity: 2 })],
          retainedAssignmentIds: ['assignment-aapl']
        },
        { guestId: 'guest-2', snapshot: { tranches: [expect.objectContaining({ ticker: 'MSFT' })] }, ledgerUpserts: [], retainedAssignmentIds: [] }
      ]
    });
  });

  it('publishes a guest-only projection using the authenticated administrator session', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, revision: 4 }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const snapshot = {
      updatedAt: 200,
      tranches: [{
        id: 'MSFT:buy-2', ticker: 'MSFT', name: 'Microsoft', quantity: 1.5,
        averagePrice: 300, marketPrice: 320, marketValue: 480, purchasedAt: 60
      } as any],
      ledger: [],
      ledgerUpdatedAt: 0
    };
    await publishGuestPortfolioSnapshot('guest-1', snapshot);
    await publishGuestPortfolioSnapshot('guest-1', { ...snapshot, updatedAt: 300 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/guest-portfolio');
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toMatchObject({
      snapshots: [{
        guestId: 'guest-1',
        snapshot: { tranches: [expect.objectContaining({ ticker: 'MSFT', quantity: 1.5 })] }
      }]
    });
    await publishGuestPortfolioSnapshot('guest-1', {
      ...snapshot, updatedAt: 400,
      tranches: [{ ...snapshot.tranches[0], marketPrice: 321, marketValue: 481.5 }]
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('proxy request authentication', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not allow request-specific headers to override Gateway authentication', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ ok: true })
    });
    vi.stubGlobal('fetch', fetchMock);

    await proxyFetch('news', {}, {
      secret: 'trusted-secret',
      headers: {
        'X-App-Auth': 'attacker-controlled-secret',
        Authorization: 'Bearer attacker-controlled-secret',
        'X-Custom-Header': 'preserved'
      }
    });

    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers['X-App-Auth']).toBe('trusted-secret');
    expect(headers.Authorization).toBe('Bearer trusted-secret');
    expect(headers['X-Custom-Header']).toBe('preserved');
  });
});


describe('cloud pull revision safety', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not trust a cloud revision when its payload cannot be decrypted', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ ETag: '"99"' }),
        json: async () => ({ encryptedPayload: 'invalid-ciphertext' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ ETag: '"100"' })
      });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await pullCloudState({
      state: { activeView: 'LOCAL', balance: 1000 },
      secret: 'cloud-encryption-secret',
      showToast: vi.fn(),
      logAppMessage: vi.fn()
    });

    await pushCloudState({ activeView: 'LOCAL', balance: 1000 }, {
      secret: 'cloud-encryption-secret',
      showToast: vi.fn()
    });

    const pushRequest = fetchMock.mock.calls[1][1] as RequestInit;
    expect((pushRequest.headers as Record<string, string>)['If-Match']).not.toBe('"99"');
  });
});


describe('queued writes during concurrent cloud pulls', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not adopt a revision learned from a pull after a queued snapshot was submitted', async () => {
    let resolveFirstPush!: (response: any) => void;
    const firstPushResponse = new Promise((resolve) => {
      resolveFirstPush = resolve;
    });
    const secret = 'cloud-encryption-secret';
    const encryptedPayload = await encryptV2Fixture({
      activeView: 'CLOUD',
      balance: 200,
      lastRolloverTimestamp: Date.now()
    }, secret);
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => firstPushResponse)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ ETag: '"99"' }),
        json: async () => ({ encryptedPayload })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        headers: new Headers({ ETag: '"99"' }),
        json: async () => ({ error: 'Cloud portfolio changed since this device last synced.' })
      });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const first = pushCloudState({ activeView: 'FIRST', balance: 1 }, {
      secret, showToast: vi.fn()
    });
    const second = pushCloudState({ activeView: 'STALE_QUEUED', balance: 2 }, {
      secret, showToast: vi.fn()
    });
    // AES-GCM encryption is asynchronous; wait until the first write has actually started.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    await pullCloudState({
      state: { activeView: 'LOCAL', balance: 0 },
      secret,
      showToast: vi.fn(),
      logAppMessage: vi.fn()
    });

    resolveFirstPush({
      ok: true,
      status: 200,
      headers: new Headers({ ETag: '"100"' }),
      json: async () => ({ success: true })
    });
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);

    const firstHeaders = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    const secondHeaders = fetchMock.mock.calls[2][1].headers as Record<string, string>;
    expect(secondHeaders['If-Match']).toBe(firstHeaders['If-Match']);
    expect(secondHeaders['If-Match']).not.toBe('"99"');
  });
});

describe('proxyFetch gateway authentication', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('rejects empty credentials before making a network request', async () => {
    storage.setGatewaySecret('');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(proxyFetch('freedom-trades')).rejects.toThrow('Gateway Secret is not available');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses an explicit secret and attaches both gateway authentication headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(proxyFetch('freedom-trades', {}, { secret: 'test-gateway-secret' })).resolves.toEqual({});
    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(request.headers).toMatchObject({
      'X-App-Auth': 'test-gateway-secret',
      Authorization: 'Bearer test-gateway-secret'
    });
  });
});

describe('Yahoo deep-data request deduplication', () => {
  afterEach(() => {
    clearYahooDeepStockDataCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shares an in-flight request and caches the result by normalized ticker', async () => {
    clearYahooDeepStockDataCache();
    let resolveResponse!: (value: any) => void;
    const fetchMock = vi.fn(() => new Promise((resolve) => {
      resolveResponse = resolve;
    }));
    vi.stubGlobal('fetch', fetchMock);

    const first = fetchYahooDeepStockData('aapl');
    const second = fetchYahooDeepStockData(' AAPL ');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const payload = { symbol: 'AAPL', analystTargets: { median: 200 }, valuation: { peForward: 20 } };
    const normalizedPayload = normalizeYahooDeepStockData(payload);
    resolveResponse({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => payload
    });

    await expect(Promise.all([first, second])).resolves.toEqual([normalizedPayload, normalizedPayload]);
    await expect(fetchYahooDeepStockData('AAPL')).resolves.toEqual(normalizedPayload);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reuses successful batch data and supports an explicit forced refresh', async () => {
    clearYahooDeepStockDataCache();
    const cached = { symbol: 'MSFT', analystTargets: { median: 450 } };
    const normalizedCached = normalizeYahooDeepStockData(cached);
    rememberYahooDeepStockData(cached);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ ...cached, analystTargets: { median: 460 } })
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchYahooDeepStockData('MSFT')).resolves.toEqual(normalizedCached);
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(fetchYahooDeepStockData('MSFT', true)).resolves.toEqual(normalizeYahooDeepStockData({
      ...cached,
      analystTargets: { median: 460 }
    }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('evicts the oldest deep-data cache entry after the cache reaches its bound', async () => {
    clearYahooDeepStockDataCache();
    for (let index = 0; index <= 500; index += 1) {
      rememberYahooDeepStockData({ symbol: `CACHE${String(index).padStart(3, '0')}`, analystTargets: { median: index } });
    }

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ symbol: 'CACHE000', analystTargets: { median: 99 } })
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchYahooDeepStockData('CACHE000')).resolves.toMatchObject({
      symbol: 'CACHE000',
      analystTargets: { median: 99 }
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not cache failed ticker payloads', async () => {
    clearYahooDeepStockDataCache();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ symbol: 'BAD', error: 'Yahoo unavailable' })
    });
    vi.stubGlobal('fetch', fetchMock);

    await fetchYahooDeepStockData('BAD');
    await fetchYahooDeepStockData('BAD');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});


describe('abortable market-data transport', () => {
  it('does not coalesce signal-scoped requests during closed market sessions', async () => {
    setMarketRequestSessionForTests('CLOSED');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => [{ headline: 'News' }]
    });
    vi.stubGlobal('fetch', fetchMock);
    const firstController = new AbortController();
    const secondController = new AbortController();

    await Promise.all([
      proxyFetch('news', { symbol: 'AAPL' }, { signal: firstController.signal }),
      proxyFetch('news', { symbol: 'AAPL' }, { signal: secondController.signal })
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchMock.mock.calls[1][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchMock.mock.calls[0][1]?.signal).not.toBe(firstController.signal);
    expect(fetchMock.mock.calls[1][1]?.signal).not.toBe(secondController.signal);
  });
});


describe('market news request deduplication', () => {
  afterEach(() => {
    clearYahooDeepStockDataCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('caches news by ticker and refreshes only when explicitly requested', async () => {
    clearYahooDeepStockDataCache();
    let newsRequestCount = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _options?: RequestInit) => ({
      ok: true,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => [{ headline: newsRequestCount++ === 0 ? 'First result' : 'Fresh result' }]
    } as Response));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchMarketNews('aapl')).resolves.toEqual([{ headline: 'First result' }]);
    await expect(fetchMarketNews(' AAPL ')).resolves.toEqual([{ headline: 'First result' }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(fetchMarketNews('AAPL', true)).resolves.toEqual([{ headline: 'Fresh result' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ cache: 'no-store' });
  });
});


describe('Stocktwits stream cache and refresh', () => {
  afterEach(() => {
    clearYahooDeepStockDataCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('caches normalized symbols and supports a forced refresh', async () => {
    clearYahooDeepStockDataCache();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        json: async () => ({ messages: [{ id: 1, body: 'First stream' }] })
      })
      .mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        json: async () => ({ messages: [{ id: 2, body: 'Fresh stream' }] })
      });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchStocktwitsStream('aapl')).resolves.toMatchObject({
      symbol: 'AAPL',
      messages: [{ id: 1, body: 'First stream' }]
    });
    await expect(fetchStocktwitsStream(' AAPL ')).resolves.toMatchObject({
      symbol: 'AAPL',
      messages: [{ id: 1, body: 'First stream' }]
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(fetchStocktwitsStream('AAPL', true)).resolves.toMatchObject({
      symbol: 'AAPL',
      messages: [{ id: 2, body: 'Fresh stream' }]
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ cache: 'no-store' });
  });
});


describe('Gateway validation response reuse', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('validates and fetches the encrypted administrator snapshot in one startup-bundle request', async () => {
    const secret = 'validated-once-secret';
    const encryptedPayload = await encryptV2Fixture({
      activeView: 'AAPL',
      balance: 0,
      lastRolloverTimestamp: Date.now()
    }, secret);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === '/api/auth/startup-bundle') {
        return new Response(JSON.stringify({
          user: {
            id: 'admin-1',
            name: 'Administrator',
            role: 'admin',
            createdAt: '2026-01-01T00:00:00.000Z'
          },
          cloudKey: 'shared-cloud-key',
          state: { encryptedPayload },
          stateRevision: 5
        }), {
          status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
        });
      }
      throw new Error('Unexpected request: ' + pathname);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(storage, 'saveState').mockReturnValue(true);

    await expect(validateGatewaySecret(secret)).resolves.toBe(true);
    const reportResult = vi.fn();
    const showToast = vi.fn();
    const logAppMessage = vi.fn();
    await pullCloudState({
      state: { activeView: 'LOCAL', balance: 100 },
      secret,
      showToast,
      logAppMessage
    }, reportResult);

    expect(showToast).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(true);
    expect(fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      '/api/auth/startup-bundle'
    ]);
  });
});


describe('fallback provider quote normalization', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('normalizes Finnhub quotes and preserves supplied change values', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ c: 105, pc: 100, d: 5, dp: 5 })
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchFallbackQuote('aapl', 'finnhub')).resolves.toEqual({
      symbol: 'AAPL',
      price: 105,
      previousClose: 100,
      change: 5,
      changePercent: 5,
      sourceName: 'Finnhub'
    });
    expect(fetchMock.mock.calls[0][0]).toContain('action=provider-quote');
    expect(fetchMock.mock.calls[0][0]).toContain('provider=finnhub');
  });

  it('does not infer Twelve Data movement when the provider omits it', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ close: '210', previous_close: '200' })
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchFallbackQuote('msft', 'twelvedata')).resolves.toEqual({
      symbol: 'MSFT',
      price: 210,
      previousClose: 200,
      change: null,
      changePercent: null,
      sourceName: 'Twelve Data'
    });
  });

  it('rejects a fallback response without a positive finite quote', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ c: 0, pc: 100 })
    }));

    await expect(fetchFallbackQuote('BAD', 'finnhub')).rejects.toThrow('no valid quote');
  });

  it('rejects malformed payloads and boolean values instead of coercing them to prices', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ c: true, pc: false, d: true, dp: false })
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchFallbackQuote('BAD', 'finnhub')).rejects.toThrow('no valid quote');

    fetchMock.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => null
    });
    await expect(fetchFallbackQuote('BAD', 'finnhub')).rejects.toThrow('no valid quote');
  });
});


describe('lightweight Yahoo quote batching', () => {
  beforeEach(() => {
    clearYahooDeepStockDataCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('batches distinct symbols requested in the same turn and caches successful quotes', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => [
        { symbol: 'AAPL', price: { current: 210 } },
        { symbol: 'MSFT', price: { current: 420 } }
      ]
    });
    vi.stubGlobal('fetch', fetchMock);

    const [aapl, msft] = await Promise.all([
      fetchYahooQuoteData('aapl'),
      fetchYahooQuoteData('MSFT')
    ]);

    expect(aapl?.price).toMatchObject({ current: 210 });
    expect(msft?.price).toMatchObject({ current: 420 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('symbol')).toBe('AAPL,MSFT');

    const cached = await fetchYahooQuoteData('AAPL');
    expect(cached?.price).toMatchObject({ current: 210 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('Yahoo quote batch contract handling', () => {
  beforeEach(() => clearYahooDeepStockDataCache());

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resolves omitted batch symbols with explicit errors so callers can use fallback providers', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => [{ symbol: 'AAPL', price: { current: 210 } }]
    });
    vi.stubGlobal('fetch', fetchMock);

    const [aapl, msft] = await Promise.all([
      fetchYahooQuoteData('AAPL'),
      fetchYahooQuoteData('MSFT')
    ]);

    expect(aapl?.price).toMatchObject({ current: 210 });
    expect(msft).toMatchObject({
      symbol: 'MSFT',
      error: 'Yahoo batch response omitted this symbol.'
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('Yahoo deep-data forced refresh', () => {
  beforeEach(() => clearYahooDeepStockDataCache());

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('bypasses cached data when force is true', async () => {
    const makeResponse = (price: number) => ({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ symbol: 'AAPL', price: { current: price } })
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(makeResponse(210))
      .mockResolvedValueOnce(makeResponse(212));
    vi.stubGlobal('fetch', fetchMock);

    const first = await fetchYahooDeepStockData('AAPL');
    const cached = await fetchYahooDeepStockData('AAPL');
    const refreshed = await fetchYahooDeepStockData('AAPL', true);

    expect(first.price.current).toBe(210);
    expect(cached.price.current).toBe(210);
    expect(refreshed.price.current).toBe(212);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST' });
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'POST', cache: 'no-store' });
  });

  it('does not join an in-flight request on force or let the older response overwrite the cache', async () => {
    const makeResponse = (price: number) => ({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ symbol: 'AAPL', price: { current: price } })
    });
    const resolvers: Array<(value: any) => void> = [];
    const fetchMock = vi.fn(() => new Promise<any>(resolve => { resolvers.push(resolve); }));
    vi.stubGlobal('fetch', fetchMock);

    const olderRequest = fetchYahooDeepStockData('AAPL');
    const forcedRequest = fetchYahooDeepStockData('AAPL', true);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    resolvers[1](makeResponse(212));
    expect((await forcedRequest).price.current).toBe(212);
    resolvers[0](makeResponse(210));
    expect((await olderRequest).price.current).toBe(210);

    const cached = await fetchYahooDeepStockData('AAPL');
    expect(cached.price.current).toBe(212);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

});


describe('closed-history cloud write serialization', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('force-clears cloud history, including after another device repopulates a previously empty record', async () => {
    const secret = 'full-reset-history-secret';
    let revision = 4;
    let storedPayload = await encryptV2Fixture({
      brokerExecutedTrades: [{ id: 'old-trade' }],
      cashflows: [{ id: 'old-fee' }]
    }, secret);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const expectedRevision = Number(String((init.headers as Record<string, string>)['If-Match']).replaceAll('"', ''));
        if (expectedRevision !== revision) {
          return new Response(JSON.stringify({ conflict: true, currentRevision: revision }), {
            status: 409,
            headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
          });
        }
        storedPayload = JSON.parse(String(init.body)).encryptedPayload;
        revision += 1;
        return new Response(JSON.stringify({ success: true, revision }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
        });
      }
      return new Response(JSON.stringify({ encryptedPayload: storedPayload }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // First reset establishes a locally remembered empty fingerprint.
    await expect(clearCloudHistory(secret)).resolves.toBe(true);
    await expect(pullCloudHistory(secret)).resolves.toEqual({
      brokerExecutedTrades: [],
      cashflows: []
    });

    // Simulate another device adding executions after the first reset.
    storedPayload = await encryptV2Fixture({
      brokerExecutedTrades: [{ id: 'new-device-trade' }],
      cashflows: [{ id: 'new-device-fee' }]
    }, secret);
    revision += 1;

    // A later reset must bypass the old empty fingerprint and use the latest revision.
    await expect(clearCloudHistory(secret)).resolves.toBe(true);
    await expect(pullCloudHistory(secret)).resolves.toEqual({
      brokerExecutedTrades: [],
      cashflows: []
    });

    const historyCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes('/api/history'));
    expect(historyCalls.map((call) => (call[1] as RequestInit).method)).toEqual([
      'GET', 'POST', 'HEAD', 'GET', 'POST', 'HEAD'
    ]);
    expect((historyCalls[4][1] as RequestInit).headers).toMatchObject({ 'If-Match': `"${revision - 1}"` });
  });

  it('retries an ambiguous broker-history cloud write with its original idempotency key', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('connection reset after commit'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, revision: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"1"' }
      }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(pushCloudHistory({
      brokerExecutedTrades: [{ id: 'execution-retry-1', ticker: 'AAPL', quantity: 1 }],
      cashflows: [{ id: 'commission-retry-1', amount: -1 }]
    }, 'history-cloud-idempotency-secret', 0)).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = fetchMock.mock.calls[0][1] as RequestInit;
    const retry = fetchMock.mock.calls[1][1] as RequestInit;
    const firstHeaders = first.headers as Record<string, string>;
    const retryHeaders = retry.headers as Record<string, string>;
    expect(firstHeaders['Idempotency-Key']).toMatch(/^cloud:/);
    expect(retryHeaders['Idempotency-Key']).toBe(firstHeaders['Idempotency-Key']);
    expect(retryHeaders['If-Match']).toBe('"0"');
    expect(retry.body).toBe(first.body);
  });

  it('drops a queued history write when its account session becomes stale', async () => {
    let resolveFirstResponse!: (response: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => { resolveFirstResponse = resolve; });
    const fetchMock = vi.fn(() => firstResponse);
    vi.stubGlobal('fetch', fetchMock);

    const first = pushCloudHistory({
      brokerExecutedTrades: [{ id: 'first-session-trade' }],
      cashflows: [{ id: 'first-session-fee' }]
    }, 'queued-history-session-secret', 0);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    let isCurrent = true;
    const second = pushCloudHistory({
      brokerExecutedTrades: [{ id: 'stale-session-trade' }],
      cashflows: [{ id: 'stale-session-fee' }]
    }, 'queued-history-session-secret', 0, { isCurrentSession: () => isCurrent });
    isCurrent = false;
    resolveFirstResponse(new Response('{}', {
      status: 200,
      headers: new Headers({ ETag: '"1"' })
    }));

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not clear cloud history when a queued full reset becomes stale after an account switch', async () => {
    let resolveFirstResponse!: (response: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => { resolveFirstResponse = resolve; });
    const fetchMock = vi.fn(() => firstResponse);
    vi.stubGlobal('fetch', fetchMock);

    const secret = 'queued-reset-history-secret';
    const first = pushCloudHistory({
      brokerExecutedTrades: [{ id: 'prior-history-trade' }],
      cashflows: [{ id: 'prior-history-fee' }]
    }, secret, 0);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    let isCurrent = true;
    const reset = clearCloudHistory(secret, { isCurrentSession: () => isCurrent });
    isCurrent = false;
    resolveFirstResponse(new Response('{}', {
      status: 200,
      headers: new Headers({ ETag: '"1"' })
    }));

    await expect(first).resolves.toBe(true);
    await expect(reset).resolves.toBe(false);
    // The queued forced-empty write must stop before its revision GET or POST.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('binds a full portfolio reset to the confirming admin session and credential', () => {
    const source = readFileSync(new URL('../bootstrap/portfolioApplicationRuntime.ts', import.meta.url), 'utf8');
    const start = source.indexOf('async function resetToBlankState');
    const end = source.indexOf('\nfunction calcCommission', start);
    const reset = source.slice(start, end);

    expect(reset).toContain('const resetSession = currentAccountSessionGuard.capture()');
    expect(reset).toContain('const resetSecret = getGatewaySecret()');
    expect(reset).toContain('if (!isResetSessionCurrent()) return');
    expect(reset).toContain('clearCloudHistory(resetSecret, { isCurrentSession: isResetSessionCurrent })');
  });

  it('serializes concurrent history pushes so each reads the revision after the previous write', async () => {
    let revision = 4;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const expectedRevision = Number(String((init.headers as Record<string, string>)['If-Match']).replaceAll('"', ''));
        if (expectedRevision !== revision) {
          return new Response(JSON.stringify({ conflict: true, currentRevision: revision }), {
            status: 409,
            headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
          });
        }
        revision += 1;
        return new Response(JSON.stringify({ success: true, revision }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
        });
      }
      return new Response(JSON.stringify({ encryptedPayload: 'existing-history' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = pushCloudHistory({
      brokerExecutedTrades: [{ id: 'trade-1' }],
      cashflows: [{ id: 'fee-1' }]
    }, 'history-secret');
    const second = pushCloudHistory({
      brokerExecutedTrades: [{ id: 'trade-2' }],
      cashflows: [{ id: 'fee-2' }]
    }, 'history-secret');

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    const historyCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes('/api/history'));
    expect(historyCalls).toHaveLength(4);
    expect(historyCalls.map((call) => (call[1] as RequestInit).method)).toEqual([
      'GET', 'POST', 'GET', 'POST'
    ]);
    expect((historyCalls[1][1] as RequestInit).headers).toMatchObject({ 'If-Match': '"4"' });
    expect((historyCalls[3][1] as RequestInit).headers).toMatchObject({ 'If-Match': '"5"' });
  });
});


describe('closed-history request deduplication', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips a second save when newly allocated arrays contain the same history', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response(JSON.stringify({ success: true }), {
        status: 200, headers: { 'Content-Type': 'application/json', ETag: '"2"'
        }
      });
      return new Response(JSON.stringify({ encryptedPayload: 'existing-history' }), {
        status: 200, headers: { 'Content-Type': 'application/json', ETag: '"1"' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const first = { brokerExecutedTrades: [{ id: 'same-trade' }], cashflows: [{ id: 'same-fee' }] };
    const second = { brokerExecutedTrades: [{ id: 'same-trade' }], cashflows: [{ id: 'same-fee' }] };

    await expect(pushCloudHistory(first, 'same-history-secret')).resolves.toBe(true);
    await expect(pushCloudHistory(second, 'same-history-secret')).resolves.toBe(false);
    await expect(pushCloudHistory(second, 'same-history-secret', undefined, { force: true })).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.map((call) => (call[1] as RequestInit).method)).toEqual(['GET', 'POST', 'POST']);
  });

  it('upgrades legacy Closed History to AES-GCM and verifies the stored record', async () => {
    const secret = 'legacy-history-migration-secret';
    const originalHistory = {
      brokerExecutedTrades: [{ id: 'legacy-trade-1' }],
      cashflows: [{ id: 'legacy-fee-1' }]
    };
    let revision = 20;
    let storedPayload = CryptoJS.AES.encrypt(JSON.stringify(originalHistory), secret).toString();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        storedPayload = JSON.parse(String(init.body)).encryptedPayload;
        revision += 1;
        return new Response(JSON.stringify({ success: true, revision }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
        });
      }
      return new Response(JSON.stringify({ encryptedPayload: storedPayload }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(pullCloudHistory(secret)).resolves.toEqual(originalHistory);
    expect(fetchMock.mock.calls.map(call => (call[1] as RequestInit).method || 'GET')).toEqual(['GET', 'POST', 'GET']);
    expect(storedPayload).toMatch(/^aesgcm:v2:/);
  });

  it('retains legacy Closed History and retries a failed encryption migration', async () => {
    const secret = 'retry-history-migration-secret';
    const originalHistory = {
      brokerExecutedTrades: [{ id: 'retained-trade' }],
      cashflows: [{ id: 'retained-fee' }]
    };
    const legacyPayload = CryptoJS.AES.encrypt(JSON.stringify(originalHistory), secret).toString();
    let storedPayload = legacyPayload;
    let revision = 30;
    let writesToFail = 2;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        if (writesToFail > 0) {
          writesToFail -= 1;
          return new Response(JSON.stringify({ error: 'temporary write failure' }), {
            status: 503, headers: { 'Content-Type': 'application/json' }
          });
        }
        storedPayload = JSON.parse(String(init.body)).encryptedPayload;
        revision += 1;
        return new Response(JSON.stringify({ success: true, revision }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
        });
      }
      return new Response(JSON.stringify({ encryptedPayload: storedPayload }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: `"${revision}"` }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const migrationFailure = vi.fn();

    await expect(pullCloudHistory(secret, {
      onEncryptionMigrationFailure: migrationFailure
    })).resolves.toEqual(originalHistory);
    expect(migrationFailure).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('HTTP 503') }));
    expect(storedPayload).toBe(legacyPayload);

    await expect(pullCloudHistory(secret)).resolves.toEqual(originalHistory);
    expect(fetchMock.mock.calls.map(call => (call[1] as RequestInit).method || 'GET')).toEqual([
      'GET', 'POST', 'POST', 'GET', 'POST', 'GET'
    ]);
    expect(storedPayload).toMatch(/^aesgcm:v2:/);
  });

  it('rejects malformed decrypted Closed History arrays instead of replacing them with empty rows', async () => {
    const secret = 'invalid-history-payload-secret';
    const encryptedPayload = await encryptV2Fixture({ brokerExecutedTrades: {}, cashflows: [] }, secret);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ encryptedPayload }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ETag: '"9"' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(pullCloudHistory(secret)).rejects.toThrow('Invalid cloud history');
  });

  it('shares one in-flight cloud history read among concurrent callers', async () => {
    const secret = 'shared-history-read-secret';
    const encryptedPayload = await encryptV2Fixture({
      brokerExecutedTrades: [{ id: 'trade-1' }],
      cashflows: [{ id: 'fee-1' }]
    }, secret);
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; }));
    vi.stubGlobal('fetch', fetchMock);

    const first = pullCloudHistory(secret);
    const second = pullCloudHistory(secret);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFetch(new Response(JSON.stringify({ encryptedPayload }), {
      status: 200, headers: { 'Content-Type': 'application/json', ETag: '"7"' }
    }));

    await expect(Promise.all([first, second])).resolves.toEqual([
      { brokerExecutedTrades: [{ id: 'trade-1' }], cashflows: [{ id: 'fee-1' }] },
      { brokerExecutedTrades: [{ id: 'trade-1' }], cashflows: [{ id: 'fee-1' }] }
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});


describe('closed-history migration revision reuse', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses the revision from the migration GET instead of issuing a second GET before POST', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ETag: '"1"' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(pushCloudHistory({
      brokerExecutedTrades: [{ id: 'migration-revision-reuse-trade-20261028' }],
      cashflows: [{ id: 'migration-revision-reuse-fee-20261028' }]
    }, 'migration-revision-reuse-secret-20261028', 0)).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe('POST');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ 'If-Match': '"0"' });
  });
});




describe('cloud state write deduplication', () => {
  it('skips an unchanged snapshot when only lastUpdated differs', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), {
        status: 200, headers: { 'Content-Type': 'application/json', ETag: '"31"' }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), {
        status: 200, headers: { 'Content-Type': 'application/json', ETag: '"32"' }
      }));
    vi.stubGlobal('fetch', fetchMock);
    const options = { secret: 'cloud-state-dedupe-secret', showToast: vi.fn() };
    const state = { activeView: 'BALANCE', balance: 100, lastUpdated: 100 };
    await expect(pushCloudState(state, options)).resolves.toBe(true);
    await expect(pushCloudState({ ...state, lastUpdated: 200 }, options)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(pushCloudState({ ...state, balance: 101, lastUpdated: 300 }, options)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('closed-history migration/read race', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns the just-migrated record to a concurrent load that initially saw 404', async () => {
    const secret = 'migration-read-race-secret-20261028';
    let resolveInitialGet!: (response: Response) => void;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ success: true, revision: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"1"' }
        }));
      }
      return new Promise<Response>((resolve) => { resolveInitialGet = resolve; });
    });
    vi.stubGlobal('fetch', fetchMock);

    const concurrentRead = pullCloudHistory(secret);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const migrated = {
      brokerExecutedTrades: [{ id: 'migration-race-trade' }],
      cashflows: [{ id: 'migration-race-fee' }]
    };
    await expect(pushCloudHistory(migrated, secret, 0)).resolves.toBe(true);
    resolveInitialGet(new Response(JSON.stringify({ error: 'Portfolio state not found.' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json', ETag: '"0"' }
    }));

    await expect(concurrentRead).resolves.toEqual(migrated);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((call) => (call[1] as RequestInit).method)).toEqual(['GET', 'POST']);
  });
});

describe('Freedom cashflow request cache', () => {
  it('shares in-flight reads, caches the snapshot briefly, and scopes it to the active credential', async () => {
    clearFreedomCashflowCache();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { cashflows: [] } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    const [first, second] = await Promise.all([fetchFreedomCashflows(), fetchFreedomCashflows()]);
    expect(first).toEqual(second);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await fetchFreedomCashflows();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    storage.setGatewaySecret('another-test-gateway-secret');
    await fetchFreedomCashflows();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not reuse a cashflow cache entry for a different date range', async () => {
    clearFreedomCashflowCache();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify({ data: { cashflows: [] } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    await fetchFreedomCashflows('2026-10-29');
    await fetchFreedomCashflows('2026-10-29');
    await fetchFreedomCashflows('2026-10-30');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('fromDate')).toBe('2026-10-29');
    expect(new URL(String(fetchMock.mock.calls[1][0])).searchParams.get('fromDate')).toBe('2026-10-30');
  });

  it('passes an incremental TradeNet execution date to the authenticated Worker route', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify({ data: { trades: { trade: [] } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    await fetchFreedomTradeNetTrades('2026-10-29');

    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('action')).toBe('freedom-trades');
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('fromDate')).toBe('2026-10-29');
  });
});


describe('closed-session market request cache integration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('bypasses the closed-session response cache for an explicit no-store market refresh', async () => {
    setMarketRequestSessionForTests('CLOSED');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ articles: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    await proxyFetch('news', { symbol: 'AAPL' });
    await proxyFetch('news', { symbol: 'AAPL' });
    await proxyFetch('news', { symbol: 'AAPL' }, { cache: 'no-store' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('bypasses the closed-session cache for forced deep-data requests', async () => {
    setMarketRequestSessionForTests('CLOSED');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const symbol = url.searchParams.get('symbol');
      return new Response(JSON.stringify({
        symbol,
        analystTargets: { median: symbol === 'AAPL' ? 200 : 450 }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchYahooDeepStockData('AAPL', true)).resolves.toMatchObject({
      symbol: 'AAPL', analystTargets: { median: 200 }
    });
    await expect(fetchYahooDeepStockData('AAPL', true)).resolves.toMatchObject({
      symbol: 'AAPL', analystTargets: { median: 200 }
    });
    await expect(fetchYahooDeepStockData('MSFT', true)).resolves.toMatchObject({
      symbol: 'MSFT', analystTargets: { median: 450 }
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retain provider error payloads, allowing a later retry', async () => {
    setMarketRequestSessionForTests('CLOSED');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ symbol: 'AAPL', error: 'Yahoo unavailable' }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ symbol: 'AAPL', analystTargets: { median: 215 } }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchYahooDeepStockData('AAPL', true)).resolves.toMatchObject({ error: 'Yahoo unavailable' });
    await expect(fetchYahooDeepStockData('AAPL', true)).resolves.toMatchObject({ analystTargets: { median: 215 } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not throttle or session-cache broker account positions', async () => {
    setMarketRequestSessionForTests('CLOSED');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ positions: [] }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    await proxyFetch('freedom-positions', {}, { cache: 'no-store' });
    await proxyFetch('freedom-positions', {}, { cache: 'no-store' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});


describe('Margin Intelligence encryption migration API', () => {
  const inventory = {
    totalRecords: 3, plaintextRecords: 1, encryptedV2Records: 1,
    legacyEncryptedRecords: 0, unreadableRecords: 1,
    scannedAt: '2026-11-08T00:00:00.000Z', migrationReady: false
  };

  it('loads aggregate inventory using a no-store authenticated request', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(inventory), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchMarginDigestMigrationInventory()).resolves.toEqual(inventory);
    const [url, init] = fetchMock.mock.calls[0] as [string | URL, RequestInit];
    expect(new URL(String(url)).pathname).toBe('/api/margin-digest-migration');
    expect(init.method).toBe('GET');
    expect(init.cache).toBe('no-store');
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe('Bearer test-gateway-secret');
    expect(headers.get('X-App-Auth')).toBe('test-gateway-secret');
  });

  it('submits bounded resumable batches and validates the returned cursor', async () => {
    const batch = {
      scanned: 25, migrated: 25, alreadyEncrypted: 0, unreadable: 0, conflicts: 0,
      nextCursor: 'marginDigestRecord:position:GOOGL', done: false
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(batch), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(migrateMarginDigestBatch({ limit: 25 })).resolves.toEqual(batch);
    const [url, init] = fetchMock.mock.calls[0] as [string | URL, RequestInit];
    expect(new URL(String(url)).pathname).toBe('/api/margin-digest-migration');
    expect(init.method).toBe('POST');
    expect(init.cache).toBe('no-store');
    expect(JSON.parse(String(init.body))).toEqual({ limit: 25 });
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
    await expect(migrateMarginDigestBatch({ cursor: 'not-a-digest-cursor' })).rejects.toThrow('batch settings are invalid');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed aggregate inventory responses before displaying them', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ...inventory, plaintextRecords: -1
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchMarginDigestMigrationInventory()).rejects.toThrow('inventory response was invalid');
  });

  it('rejects aggregate counts that do not reconcile to the total or readiness flag', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ...inventory, totalRecords: 4
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchMarginDigestMigrationInventory()).rejects.toThrow('inventory response was invalid');
  });

  it('rejects impossible or inconsistent batch progress responses', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      scanned: 25, migrated: 24, alreadyEncrypted: 0, unreadable: 0, conflicts: 0,
      nextCursor: null, done: true
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(migrateMarginDigestBatch({ limit: 25 })).rejects.toThrow('batch response was invalid');
  });
});

describe('encrypted synced margin intelligence digests', () => {
  const digest = {
    key: 'position:GOOGL',
    title: 'GOOGL · Position Review',
    scope: 'position' as const,
    ticker: 'GOOGL',
    analysis: 'private portfolio analysis text',
    articles: [{ ticker: 'GOOGL', headline: 'private article headline', source: 'Private Research', url: 'https://example.test/private-story' }],
    syncedAt: '2026-11-06T00:00:00.000Z'
  };

  it('writes only the lookup key and AES-GCM ciphertext to cloud storage', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, revision: 8 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ETag: '"8"' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(saveSyncedMarginDigest(digest, 7)).resolves.toBe(8);
    const [url, init] = fetchMock.mock.calls[0] as [string | URL, RequestInit];
    expect(new URL(String(url)).pathname).toBe('/api/margin-digest');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['If-Match']).toBe('"7"');
    const body = JSON.parse(String(init.body));
    expect(Object.keys(body).sort()).toEqual(['encryptedPayload', 'key']);
    expect(body.key).toBe(digest.key);
    expect(body.encryptedPayload).toMatch(/^aesgcm:v2:/);
    expect(body.encryptedPayload).not.toContain(digest.analysis);
    expect(JSON.stringify(body)).not.toContain('private article headline');
    expect(JSON.stringify(body)).not.toContain('private portfolio analysis text');
  });

  it('decrypts an encrypted digest without attempting a migration write', async () => {
    const encryptedPayload = await encryptV2Fixture(digest, 'test-gateway-secret');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      key: digest.key,
      encryptedPayload
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ETag: '"4"' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(loadSyncedMarginDigest(digest.key)).resolves.toEqual({ digest, revision: 4, migrationStatus: 'not-required' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('migrates a legacy plaintext digest with an optimistic revision write', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(digest), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"3"' }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, revision: 4 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"4"' }
      }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(loadSyncedMarginDigest(digest.key)).resolves.toEqual({ digest, revision: 4, migrationStatus: 'migrated' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [writeUrl, writeInit] = fetchMock.mock.calls[1] as [string | URL, RequestInit];
    expect(new URL(String(writeUrl)).pathname).toBe('/api/margin-digest');
    expect(writeInit.method).toBe('POST');
    expect((writeInit.headers as Record<string, string>)['If-Match']).toBe('"3"');
    const body = JSON.parse(String(writeInit.body));
    expect(Object.keys(body).sort()).toEqual(['encryptedPayload', 'key']);
    expect(body.encryptedPayload).toMatch(/^aesgcm:v2:/);
    expect(JSON.stringify(body)).not.toContain('private portfolio analysis text');
  });

  it('keeps a legacy digest readable if the background encryption migration cannot be saved', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(digest), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"3"' }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'temporary unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' }
      }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(loadSyncedMarginDigest(digest.key)).resolves.toEqual({ digest, revision: 3, migrationStatus: 'pending' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects an encrypted record whose decrypted digest does not match its lookup key', async () => {
    const encryptedPayload = await encryptV2Fixture({ ...digest, key: 'portfolio' }, 'test-gateway-secret');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      key: digest.key,
      encryptedPayload
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ETag: '"4"' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(loadSyncedMarginDigest(digest.key)).resolves.toBeNull();
  });
});


describe('proxy request-specific timeout', () => {
  it('honors a longer bounded timeout for Margin Intelligence Gemini requests', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const request = proxyFetch('gemini', {}, {
      method: 'POST',
      body: JSON.stringify({ prompt: 'position review' }),
      cache: 'no-store',
      timeoutMs: 55_000
    });
    const rejected = expect(request).rejects.toThrow('Request timed out after 55 seconds.');
    await vi.advanceTimersByTimeAsync(54_999);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(fetchMock.mock.calls[0][1]).not.toHaveProperty('timeoutMs');
  });
});

describe('Freedom TradeNet proxy request deadline', () => {
  it('keeps the browser deadline above the upstream TradeNet request budget', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        })
      );
      vi.stubGlobal('fetch', fetchMock);

      const request = proxyFetch('freedom-quote-stream', { symbol: 'AAPL.US' }, { cache: 'no-store' });
      expect(fetchMock).toHaveBeenCalledOnce();
      const timedOut = expect(request).rejects.toThrow(
        `Request timed out after ${TRADE_NET_CLIENT_TIMEOUT_MS / 1000} seconds.`
      );

      await vi.advanceTimersByTimeAsync(TRADE_NET_CLIENT_TIMEOUT_MS - 1);
      expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await timedOut;
      expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
