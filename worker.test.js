import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

async function encryptMarginDigestFixture(digest, keyMaterial) {
  const keyDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keyMaterial));
  const key = await crypto.subtle.importKey("raw", keyDigest, { name: "AES-GCM" }, false, ["encrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, tagLength: 128 },
    key,
    new TextEncoder().encode(JSON.stringify(digest))
  );
  const toBase64 = (bytes) => {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  };
  return "aesgcm:v2:" + toBase64(nonce) + ":" + toBase64(new Uint8Array(ciphertext));
}

function tamperAesGcmV2Tag(payload) {
  const parts = payload.split(":");
  if (parts.length !== 4 || parts[0] !== "aesgcm" || parts[1] !== "v2") {
    throw new Error("Invalid AES-GCM v2 test fixture.");
  }
  const binary = atob(parts[3]);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  bytes[bytes.length - 1] ^= 1;
  let output = "";
  for (const byte of bytes) output += String.fromCharCode(byte);
  return parts[0] + ":" + parts[1] + ":" + parts[2] + ":" + btoa(output);
}
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { clearProviderResponseStateForTests, fetchWithTimeout, normalizeMarketState, normalizeFreedomUsMarketPhase, selectFreedomUsMarketStatus, sanitizeFreedomPositions, sanitizeFreedomBrokerReportNetAssets, sanitizeFreedomActiveOrders, sanitizeFreedomMarketDepth } from './worker.js';
import { PortfolioStateDO } from './state-store.js';
import { BrokerStreamDO } from './worker/brokerStreamStore.js';
import { logServerDiagnostic } from './safeServerDiagnostics.js';
import { createFreedomMarketDepthBook } from './src/services/freedomMarketDepth.js';
import { createTradeNetSafeError } from './worker/tradenetErrors.js';
import { createFreedomRouteHandlers } from './worker/freedomRoutes.js';
import { authorizeWorkerRequest, dispatchAuthenticatedWorkerRequest, prepareWorkerRequest } from './worker/requestDispatch.js';

const WORKER_STREAM_INTERNAL_SECRET = "worker-stream-test-internal-secret-at-least-32-bytes";

function createWorkerStreamBindings(stateNamespace, stateStub, extra = {}) {
  const brokerStub = {
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/internal/freedom-tradenet-cooldown/migration" && request.method === "GET") {
        return new Response(JSON.stringify({ ok: true, migrated: true }), {
          status: 200, headers: { "Content-Type": "application/json" }
        });
      }
      return stateStub.fetch(request);
    }
  };
  return {
    TENANT_INTERNAL_AUTH_SECRET: WORKER_STREAM_INTERNAL_SECRET,
    PORTFOLIO_STATE_DO: stateNamespace,
    BROKER_STREAM_DO: {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => brokerStub)
    },
    ...extra
  };
}

afterEach(() => {
  clearProviderResponseStateForTests();
});

describe('Worker deployment health endpoint', () => {
  it('returns only public service identity and the validated deployment SHA without account authentication', async () => {
    const deploymentSha = 'a'.repeat(40);
    const response = await worker.fetch(new Request('https://worker.test/health'), {
      ALLOWED_ORIGINS: 'https://armave.github.io',
      DEPLOYMENT_SHA: deploymentSha
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('Retry-After');
    expect(await response.json()).toEqual({
      ok: true,
      service: 'trading-proxy',
      deploymentSha
    });
  });

  it('allows the authenticated cloud-history HEAD method through CORS preflight', async () => {
    const response = await worker.fetch(new Request('https://worker.test/api/history', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://armave.github.io',
        'Access-Control-Request-Method': 'HEAD',
        'Access-Control-Request-Headers': 'x-app-auth'
      }
    }), { ALLOWED_ORIGINS: 'https://armave.github.io' });

    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Methods')).toContain('HEAD');
    expect(response.headers.get('Access-Control-Allow-Headers')).toContain('X-App-Auth');
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('ETag');
  });

  it('rejects non-GET requests to the public health endpoint', async () => {
    const response = await worker.fetch(new Request('https://worker.test/health', { method: 'POST' }), {
      ALLOWED_ORIGINS: 'https://armave.github.io',
      DEPLOYMENT_SHA: 'b'.repeat(40)
    });
    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({ error: 'Health endpoint only supports GET.' });
  });

  it('never reports an invalid deployment version as a verified SHA', async () => {
    const response = await worker.fetch(new Request('https://worker.test/health'), {
      ALLOWED_ORIGINS: 'https://armave.github.io',
      DEPLOYMENT_SHA: 'not-a-commit'
    });
    expect(await response.json()).toEqual({
      ok: true,
      service: 'trading-proxy',
      deploymentSha: null
    });
  });
});

describe('Worker account authorization role validation', () => {
  it('rejects verified principals with unsupported roles before dispatch', async () => {
    const stateStub = {
      fetch: vi.fn(async (request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'account-1', role: 'manager' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ setupRequired: false }), {
          status: 200, headers: { 'Content-Type': 'application/json' }
        });
      })
    };
    const env = {
      PORTFOLIO_STATE_DO: {
        idFromName: vi.fn((name) => name),
        get: vi.fn(() => stateStub)
      }
    };
    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-quote&symbol=AAPL', {
      headers: { 'X-App-Auth': 'verified-session' }
    }), env);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized gateway access.' });
    expect(stateStub.fetch).toHaveBeenCalledTimes(1);
    expect(new URL(stateStub.fetch.mock.calls[0][0].url).pathname).toBe('/api/auth/verify');
  });
});

describe('production Margin Intelligence digest enforcement', () => {
  it('keeps encrypted-only digest writes enabled in the production Wrangler configuration', () => {
    const config = readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8');
    expect(config).toContain('"MARGIN_DIGEST_ENCRYPTION_REQUIRED": "true"');
    expect(config).toContain('"ENVIRONMENT": "production"');
    expect(config).toContain('"ALLOWED_ORIGINS": "https://armave.github.io"');
    expect(config).toContain('"PROXY_RATE_LIMITER_REQUIRED": "true"');
  });
});

describe('upstream timeout coverage', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps the timeout active until the upstream response body is consumed', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_input, init) => new Response(new ReadableStream({
      start(controller) {
        init.signal.addEventListener('abort', () => controller.error(new Error('upstream aborted')), { once: true });
      }
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await fetchWithTimeout('https://upstream.test/data', {}, 50);
    const bodyRead = response.text();
    const rejectedBody = expect(bodyRead).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(51);
    await rejectedBody;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('Freedom active orders proxy', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('requests active orders with a fixed read-only command and returns sanitized limit data', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      orders: { order: [
        { order_id: 77, instr: 'AAPL.US', oper: 3, type: 2, p: 210.25, q: 10, leaves_qty: 6, stat: 'active', private_account: 'do-not-return' }
      ] }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-orders', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_PUBLIC_KEY: 'public-key',
      FREEDOM_PRIVATE_KEY: 'private-key'
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      data: { orders: { order: [{
        order_id: '77', instr: 'AAPL.US', oper: 3, type: 2, p: 210.25, q: 10, leaves_qty: 6, stat: 'active'
      }] } }
    });
    expect(JSON.stringify(body)).not.toContain('do-not-return');
    const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(requestBody).toEqual({ active_only: 1 });
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://tradernet.com/api/getNotifyOrderJson');
  });
});

describe('Freedom authenticated orders WebSocket diagnostic', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('opens the SID-authenticated socket and returns a sanitized orders snapshot plus preview', async () => {
    const listeners = new Map();
    const socket = {
      addEventListener: vi.fn((name, callback) => {
        const callbacks = listeners.get(name) || [];
        callbacks.push(callback);
        listeners.set(name, callbacks);
      }),
      accept: vi.fn(),
      send: vi.fn((message) => {
        expect(JSON.parse(message)).toEqual(['orders']);
        queueMicrotask(() => {
          for (const callback of listeners.get('message') || []) {
            callback({ data: JSON.stringify(['userData', {
              isDemo: false, real: true, mode: 'prod', authLogin: 'broker-login', account: 'private-account'
            }]) });
            callback({ data: JSON.stringify(['orders', [{
              id: 77, instr: 'GOOGL.US', oper: 3, type: 2, p: 353, q: 2,
              leaves_qty: 2, stat: 'active', account: 'private-account',
              trade: [{
                id: 999999, date: '2026-11-03T09:40:00', p: 352.5, q: 2, v: 705,
                profit: 0, acd: 0, fv: 1, go_sum: 100, owner_login: 'private-login'
              }]
            }]]) });
          }
        });
      }),
      close: vi.fn()
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce({ status: 101, headers: new Headers(), webSocket: socket });
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-orders-stream', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      diagnostics: {
        handshakeResponseReceived: true,
        handshakeStatus: 101,
        connectionOpened: true,
        ordersSubscriptionSent: true,
        userDataReceived: true,
        isDemo: false,
        sessionMode: 'prod',
        ordersEventReceived: true,
        phase: 'orders_event_received'
      }
    });
    expect(body.diagnostics).toMatchObject({
      ordersPayloadType: 'array',
      ordersPayloadItemKeys: ['id', 'instr', 'leaves_qty', 'oper', 'p', 'q', 'stat', 'trade', 'type'],
      ordersPreviewCount: 1,
      ordersPreview: [{
        instr: 'GOOGL.US', oper: 3, type: 2, p: 353, q: 2, leaves_qty: 2, stat: 'active'
      }],
      ordersTradeOrdersCount: 1,
      ordersTradeCount: 1,
      ordersTradeItemKeys: ['acd', 'date', 'fv', 'go_sum', 'id', 'p', 'profit', 'q', 'v'],
      ordersTradePreview: [{
        instr: 'GOOGL.US', date: '2026-11-03T09:40:00',
        p: 352.5, q: 2, v: 705, profit: 0, acd: 0, fv: 1, go_sum: 100
      }]
    });
    expect(body.data.orders.order).toEqual([{
      order_id: '77', instr: 'GOOGL.US', oper: 3, type: 2,
      p: 353, q: 2, leaves_qty: 2, stat: 'active'
    }]);
    expect(body.data.trades.trade).toEqual([{
      order_id: '77',
      instr: 'GOOGL.US',
      side: 'SELL',
      curr: '',
      date: '2026-11-03T09:40:00',
      p: 352.5,
      q: 2,
      v: 705,
      profit: 0,
      acd: 0,
      fv: 1,
      go_sum: 100,
      id: '999999'
    }]);
    const serializedOrders = JSON.stringify(body);
    for (const privateValue of ['private-account', 'private-login', 'owner_login']) {
      expect(serializedOrders).not.toContain(privateValue);
    }
    expect(body.diagnostics.ordersPreview[0]).not.toHaveProperty('order_id');
    expect(body.diagnostics.ordersTradePreview[0]).not.toHaveProperty('id');
    expect(String(fetchMock.mock.calls[1][0])).toMatch(/^https:\/\/wss\.tradernet\.com\//);
    expect(new URL(String(fetchMock.mock.calls[1][0])).searchParams.get('SID')).toBe('s'.repeat(48));
    expect(socket.close).toHaveBeenCalled();
  });

  it('does not expose broker credentials or attempt a socket when login secrets are missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-orders-stream', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), { GATEWAY_SECRET: 'test-secret' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: false,
      error: 'FREEDOM_LOGIN and FREEDOM_PASSWORD must be configured as Worker secrets.',
      diagnostics: null
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Freedom authenticated portfolio and market WebSocket event diagnostics', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function makeEventSocket(expectedEvent, payload, userData, subscriptionData, onSubscribed) {
    const authenticatedUserData = userData === undefined
      ? (expectedEvent === 'portfolio'
        ? { isDemo: false, real: true, mode: 'prod', authLogin: 'broker-login' }
        : { mode: 'prod' })
      : userData;
    const listeners = new Map();
    const socket = {
      addEventListener: vi.fn((name, callback) => {
        const callbacks = listeners.get(name) || [];
        callbacks.push(callback);
        listeners.set(name, callbacks);
      }),
      accept: vi.fn(),
      send: vi.fn((message) => {
        const subscriptionEvent = expectedEvent === 'b' ? 'orderBook' : expectedEvent;
        expect(JSON.parse(message)).toEqual(subscriptionData === undefined
          ? [subscriptionEvent]
          : [subscriptionEvent, subscriptionData]);
        queueMicrotask(() => {
          for (const callback of listeners.get('message') || []) {
            callback({ data: JSON.stringify(['userData', authenticatedUserData]) });
            const eventPayloads = expectedEvent === 'b' && Array.isArray(payload) ? payload : [payload];
            for (const eventPayload of eventPayloads) {
              callback({ data: JSON.stringify([expectedEvent, eventPayload]) });
            }
          }
          onSubscribed?.();
        });
      }),
      close: vi.fn()
    };
    return socket;
  }

  async function runEventDiagnostic(eventName, payload, userData, action = 'freedom-event-stream', symbol) {
    const subscriptionData = eventName === 'b' && symbol
      ? [symbol.includes('.') ? symbol : `${symbol}.US`]
      : undefined;
    let resolveSubscribed;
    const subscriptionReady = new Promise(resolve => { resolveSubscribed = resolve; });
    const socket = makeEventSocket(eventName, payload, userData, subscriptionData, resolveSubscribed);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce({ status: 101, headers: new Headers(), webSocket: socket });
    vi.stubGlobal('fetch', fetchMock);
    const query = new URLSearchParams({ action, event: eventName });
    if (symbol) query.set('symbol', symbol);
    const responsePromise = worker.fetch(new Request(
      'https://worker.test/?' + query.toString(),
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    if (action === 'freedom-market-depth' && vi.isFakeTimers()) {
      // Advance only after the mocked handshake has opened the socket,
      // sent its subscription, and dispatched the initial event messages.
      await subscriptionReady;
      await vi.advanceTimersByTimeAsync(8000);
    }
    const response = await responsePromise;
    return { response, socket, fetchMock };
  }

  it('probes one market-depth symbol and returns only bounded payload schema', async () => {
    const payload = {
      bids: [{ price: 99.5, quantity: 12, privateAccount: 'must-not-leak' }],
      asks: [{ price: 100.5, quantity: 9, owner_login: 'private-login' }],
      secret: 'private-value'
    };
    const { response, socket, fetchMock } = await runEventDiagnostic(
      'b', payload, { isDemo: false, mode: 'prod' }, 'freedom-event-stream', 'AAPL'
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body, JSON.stringify(body)).toMatchObject({
      ok: true,
      event: 'b',
      symbol: 'AAPL.US',
      data: {
        event: 'b',
        payloadType: 'object',
        shape: {
          type: 'object',
          keys: ['asks', 'bids', 'secret'],
          fieldTypes: {
            asks: {
              type: 'array',
              length: 1,
              item: {
                type: 'object',
                keys: ['owner_login', 'price', 'quantity'],
                fieldTypes: { owner_login: 'string', price: 'number', quantity: 'number' }
              }
            }
          }
        }
      }
    });
    expect(body.diagnostics).toMatchObject({
      requestedEvent: 'b',
      subscriptionEvent: 'orderBook',
      responseEvent: 'b'
    });
    expect(JSON.stringify(body)).not.toContain('private-value');
    expect(JSON.stringify(body)).not.toContain('private-login');
    expect(JSON.stringify(body)).not.toContain('must-not-leak');
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify(['orderBook', ['AAPL.US']]));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('requires exactly one valid symbol before opening a depth stream', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-event-stream&event=b&symbol=AAPL%2CMSFT',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'Provide exactly one symbol to test TradeNet market depth.'
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports the full observed portfolio field schema without returning financial values or identifiers', async () => {
    const portfolio = {
      acc_srv_tm: '2026-11-03T09:00:00',
      loaded: true,
      m_id: 17,
      acc: [{
        curr: 'USD', currval: 1000, forecast_in: 10, forecast_out: 20,
        k: 1, s: 970, sql_exec_tm: '0.01', t: 2, t2_in: 3, t2_out: 4
      }],
      pos: [{
        Yield: 1, acc_pos_id: 99, accruedint_a: 2, acd: 3, bal_price_a: 4,
        base_contract_code: 'USD', base_currency: 'USD', close_price: 5,
        curr: 'USD', currval: 6, face_val_a: 7, fv: 8, go: 9, i: 'GOOGL.US',
        instr_id: 10, issue_nb: 'issue', k: 11, ltr: 'letter', market_value: 12,
        mkt_id: 13, mkt_price: 14, name: 'Google', name2: 'Alphabet',
        open_bal: 15, profit_close: 16, q: 17, s: 18, t: 19, vm: 20,
        owner_login: 'private-login'
      }],
      owner_login: 'private-login'
    };
    const { response, socket, fetchMock } = await runEventDiagnostic('portfolio', portfolio);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      event: 'portfolio',
      data: {
        event: 'portfolio',
        payloadType: 'object',
        topLevelKeys: ['acc', 'acc_srv_tm', 'loaded', 'm_id', 'owner_login', 'pos'],
        topLevelFieldTypes: {
          acc: { type: 'array', length: 1, item: { type: 'object' } },
          acc_srv_tm: 'string',
          loaded: 'boolean',
          m_id: 'number',
          pos: { type: 'array', length: 1, item: { type: 'object' } }
        },
        accountsCount: 1,
        accountItemKeys: ['curr', 'currval', 'forecast_in', 'forecast_out', 'k', 's', 'sql_exec_tm', 't', 't2_in', 't2_out'],
        accountItemTypes: {
          curr: 'string', currval: 'number', forecast_in: 'number', forecast_out: 'number',
          k: 'number', s: 'number', sql_exec_tm: 'string', t: 'number', t2_in: 'number', t2_out: 'number'
        },
        positionsCount: 1,
        positionItemKeys: [
          'Yield', 'acc_pos_id', 'accruedint_a', 'acd', 'bal_price_a', 'base_contract_code',
          'base_currency', 'close_price', 'curr', 'currval', 'face_val_a', 'fv', 'go',
          'i', 'instr_id', 'issue_nb', 'k', 'ltr', 'market_value', 'mkt_id', 'mkt_price',
          'name', 'name2', 'open_bal', 'profit_close', 'q', 's', 't', 'vm'
        ],
        positionItemTypes: {
          Yield: 'number', acc_pos_id: 'number', acd: 'number', accruedint_a: 'number',
          bal_price_a: 'number', base_contract_code: 'string', base_currency: 'string',
          close_price: 'number', curr: 'string', currval: 'number', face_val_a: 'number',
          fv: 'number', go: 'number', i: 'string', instr_id: 'number', issue_nb: 'string',
          k: 'number', ltr: 'string', market_value: 'number', mkt_id: 'number',
          mkt_price: 'number', name: 'string', name2: 'string', open_bal: 'number',
          profit_close: 'number', q: 'number', s: 'number', t: 'number', vm: 'number'
        }
      },
      diagnostics: {
        requestedEvent: 'portfolio',
        handshakeStatus: 101,
        connectionOpened: true,
        subscriptionSent: true,
        userDataReceived: true,
        sessionMode: 'prod',
        eventReceived: true,
        phase: 'event_received'
      }
    });
    const serialized = JSON.stringify(body);
    for (const secret of ['private-login', 'GOOGL.US', 'Google', 'Alphabet', '1000', '970', '293.94', '"issue"', 'letter']) {
      expect(serialized).not.toContain(secret);
    }
    expect(String(fetchMock.mock.calls[1][0])).toMatch(/^https:\/\/wss\.tradernet\.com\//);
    expect(socket.close).toHaveBeenCalled();
  });

  it('returns documented public market status and schedule fields while stripping unrelated payload data', async () => {
    const { response, socket } = await runEventDiagnostic('markets', {
      t: '2026-11-03 09:00:00',
      m: [{
        c: '16:00:00', date: Array(12).fill('redacted'), dt: -420,
        ev: Array(8).fill('redacted'), mkt_id: 1, n: 'NASDAQ', n2: 'NASDAQ',
        o: '09:30:00', p: 'pre', post: 'post', s: 'OPEN',
        tz: 'America/New_York', private_field: 'private-market-value'
      }]
    }, { isDemo: false, mode: 'prod' });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      event: 'markets',
      data: {
        event: 'markets',
        payloadType: 'object',
        topLevelKeys: ['m', 't'],
        topLevelFieldTypes: {
          m: { type: 'array', length: 1, item: { type: 'object' } },
          t: 'string'
        },
        serverTime: '2026-11-03 09:00:00',
        marketsCount: 1,
        marketItemKeys: ['c', 'date', 'dt', 'ev', 'mkt_id', 'n', 'n2', 'o', 'p', 'post', 's', 'tz'],
        marketItemTypes: {
          c: 'string',
          date: { type: 'array', length: 12, item: 'string' },
          dt: 'number',
          ev: { type: 'array', length: 8, item: 'string' },
          mkt_id: 'number',
          n: 'string', n2: 'string', o: 'string', p: 'string',
          post: 'string', s: 'string', tz: 'string'
        },
        marketPreview: [{
          n: 'NASDAQ', n2: 'NASDAQ', s: 'OPEN',
          o: '09:30:00', c: '16:00:00', dt: -420
        }]
      }
    });
    const serialized = JSON.stringify(body);
    for (const privateValue of ['America/New_York', 'redacted', 'private-market-value']) {
      expect(serialized).not.toContain(privateValue);
    }
    expect(body.data.marketPreview[0]).toEqual({
      n: 'NASDAQ', n2: 'NASDAQ', s: 'OPEN',
      o: '09:30:00', c: '16:00:00', dt: -420
    });
    expect(body.data.marketPreview[0]).not.toHaveProperty('post');
    expect(body.message).toContain('market status and schedule');
    expect(socket.close).toHaveBeenCalled();
  });

  it('returns one compact US-equities status and prefers the combined FIX market', async () => {
    const { response, socket } = await runEventDiagnostic('markets', {
      t: '2026-11-03 09:00:00',
      m: [
        { n: 'NASDAQ', n2: 'NASDAQ', s: 'OPEN', o: '09:30:00', c: '16:00:00' },
        { n: 'NYSE', n2: 'NYSE', s: 'CLOSE', o: '09:30:00', c: '16:00:00' },
        { n: 'US Equities', n2: 'FIX', s: 'OPEN', o: '09:30:00', c: '16:00:00' },
        { n: 'LSE', n2: 'LSE', s: 'OPEN' }
      ]
    }, { isDemo: false, mode: 'prod' }, 'freedom-market-status');

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      marketStatus: {
        market: 'US equities', code: 'FIX', status: 'MARKET', source: 'FIX',
        name: 'US Equities', providerStatus: 'OPEN',
        openTime: '09:30:00', closeTime: '16:00:00',
        timezoneOffset: null, providerTime: '2026-11-03 09:00:00'
      }
    });
    expect(body).not.toHaveProperty('markets');
    expect(body).not.toHaveProperty('marketPreview');
    expect(body).not.toHaveProperty('diagnostics');
    expect(body).not.toHaveProperty('serverTime');
    expect(body.marketStatus).not.toHaveProperty('sid');
    expect(body.marketStatus).not.toHaveProperty('account');
    expect(socket.close).toHaveBeenCalled();
  });

  it('reports MIXED when Nasdaq and NYSE publish different states instead of selecting one exchange', async () => {
    const { response } = await runEventDiagnostic('markets', {
      t: '2026-11-03 09:00:00',
      m: [
        { n: 'NASDAQ', n2: 'NASDAQ', s: 'OPEN', o: '09:30:00', c: '16:00:00', dt: '+03:00' },
        { n: 'NYSE', n2: 'NYSE', s: 'CLOSE', o: '09:30:00', c: '16:00:00', dt: '+03:00' },
        { n: 'LSE', n2: 'LSE', s: 'OPEN' }
      ]
    }, { isDemo: false, mode: 'prod' }, 'freedom-market-status');

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.marketStatus).toMatchObject({
      market: 'US equities', code: 'US', status: 'MIXED', source: 'US_EXCHANGES',
      name: 'NASDAQ / NYSE', providerStatus: 'MIXED',
      providerTime: '2026-11-03 09:00:00',
      exchanges: [
        { name: 'NASDAQ', code: 'NASDAQ', providerStatus: 'OPEN', openTime: '09:30:00', closeTime: '16:00:00', timezoneOffset: '+03:00' },
        { name: 'NYSE', code: 'NYSE', providerStatus: 'CLOSE', openTime: '09:30:00', closeTime: '16:00:00', timezoneOffset: '+03:00' }
      ]
    });
    expect(JSON.stringify(body)).not.toContain('LSE');
    expect(body).not.toHaveProperty('markets');
    expect(body).not.toHaveProperty('marketPreview');
    expect(body).not.toHaveProperty('diagnostics');
  });

  it('preserves schedule metadata when the two US exchanges agree', () => {
    const status = selectFreedomUsMarketStatus({
      serverTime: '2026-11-03 09:00:00',
      marketPreview: [
        { n: 'NASDAQ', n2: 'NASDAQ', s: 'OPEN', o: '09:30:00', c: '16:00:00', dt: '+03:00' },
        { n: 'NYSE', n2: 'NYSE', s: 'OPEN', o: '09:30:00', c: '16:00:00', dt: '+03:00' }
      ]
    });
    expect(status).toMatchObject({
      status: 'MARKET', source: 'US_EXCHANGES',
      name: 'NASDAQ', providerStatus: 'OPEN',
      openTime: '09:30:00', closeTime: '16:00:00',
      timezoneOffset: '+03:00', providerTime: '2026-11-03 09:00:00'
    });
  });

  it.each([
    ['PREV', 'PREMARKET'],
    ['PRE', 'PREMARKET'],
    ['PREPRE', 'PREMARKET'],
    ['PRE-MARKET', 'PREMARKET'],
    ['OPEN', 'MARKET'],
    ['REGULAR', 'MARKET'],
    ['POST', 'POSTMARKET'],
    ['POSTPOST', 'POSTMARKET'],
    ['POST-MARKET', 'POSTMARKET'],
    ['CLOSE', 'CLOSED'],
    ['CLOSED', 'CLOSED']
  ])('normalizes TradeNet market phase %s to %s', (providerStatus, expected) => {
    expect(normalizeFreedomUsMarketPhase(providerStatus)).toBe(expected);
    expect(selectFreedomUsMarketStatus({
      marketPreview: [{ n: 'US Equities', n2: 'FIX', s: providerStatus }]
    })).toMatchObject({ market: 'US equities', code: 'FIX', status: expected });
  });

  it('does not leak unrecognized provider status values to the UI', () => {
    expect(normalizeFreedomUsMarketPhase('PREV_UNKNOWN')).toBeNull();
    expect(selectFreedomUsMarketStatus({
      marketPreview: [{ n: 'US Equities', n2: 'FIX', s: 'PREV_UNKNOWN' }]
    })).toBeNull();
  });

  it('does not subscribe to security-session events as a market schedule source', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-event-stream&event=sessions',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), { GATEWAY_SECRET: 'test-secret' });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'Unsupported TradeNet stream event. Allowed events: portfolio, markets, b.'
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns a sanitized USD portfolio snapshot for read-only REST reconciliation', async () => {
    const payload = {
      loaded: true,
      acc_srv_tm: '2026-11-03T09:00:00',
      m_id: 77,
      acc: [
        { curr: 'USD', s: 10000, currval: 10020, forecast_in: 50, forecast_out: 10, t2_in: 20, t2_out: 5, login: 'private-user' },
        { curr: 'EUR', s: 900, currval: 910 }
      ],
      pos: [
        { i: 'GOOGL.US', name: 'Google', q: 31, curr: 'USD', mkt_price: 300, market_value: 9300, bal_price_a: 280, profit_close: 620, acc_pos_id: 12, account_id: 'private-account' },
        { i: 'DUMMY.EU', q: 10, curr: 'EUR', mkt_price: 50, market_value: 500 }
      ]
    };
    const socket = makeEventSocket('portfolio', payload);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce({ status: 101, headers: new Headers(), webSocket: socket });
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-portfolio-snapshot',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      source: 'authenticated_websocket',
      data: {
        result: {
          ps: {
            loaded: true,
            acc: [{
              curr: 'USD', s: 10000, currval: 10020,
              forecast_in: 50, forecast_out: 10, t2_in: 20, t2_out: 5
            }],
            pos: [{
              i: 'GOOGL.US', name: 'Google', q: 31, curr: 'USD',
              mkt_price: 300, market_value: 9300, bal_price_a: 280,
              profit_close: 620, acc_pos_id: 12
            }]
          }
        }
      }
    });
    expect(body.data.result.ps.acc).toHaveLength(1);
    expect(body.data.result.ps.pos).toHaveLength(1);
    const serialized = JSON.stringify(body);
    for (const secret of ['private-user', 'private-account', 'DUMMY.EU', 'EUR', 'acc_srv_tm', 'm_id', 'SID']) {
      expect(serialized).not.toContain(secret);
    }
    expect(socket.close).toHaveBeenCalled();
  });

  it('reports redacted TradeNet login validation diagnostics without exposing challenge data', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      success: false,
      logged: false,
      verificationRequired: true,
      challengeToken: 'must-not-leak'
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream&symbol=GOOGL.US',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: false,
      error: 'TradeNet login failed or requested additional verification.',
      diagnostics: {
        phase: 'login_response_validation',
        loginResponseReceived: true,
        loginHttpStatus: 200,
        payloadReceived: true,
        success: false,
        logged: false,
        sidPresent: false,
        productionSession: null,
        verificationChallengeIndicated: true,
        failedChecks: [
          'success_not_true', 'logged_not_true', 'sid_missing_or_invalid',
          'production_session_not_confirmed'
        ]
      }
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('must-not-leak');
    expect(serialized).not.toContain('challengeToken');
    expect(serialized).not.toContain('broker-login');
    expect(serialized).not.toContain('broker-password');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [loginUrl, loginInit] = fetchMock.mock.calls[0];
    expect(String(loginUrl)).toBe('https://tradernet.am/api/authByLogin');
    expect(new Headers(loginInit.headers).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(loginInit.body))).toEqual({
      login: 'broker-login',
      password: 'broker-password',
      rememberMe: 1,
      getAccounts: false
    });
  });

  it('surfaces TradeNet documented errMsg/code login failures in sanitized diagnostics', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      errMsg: 'Bad json',
      code: 2
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream&symbol=GOOGL.US',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });

    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: false,
      error: 'TradeNet login failed or requested additional verification.',
      diagnostics: {
        phase: 'login_response_validation',
        providerErrorFieldPresent: true,
        providerErrorCode: 2,
        providerErrorCategory: 'provider_rejected',
        failedChecks: [
          'success_not_true',
          'logged_not_true',
          'sid_missing_or_invalid',
          'production_session_not_confirmed',
          'provider_returned_login_error'
        ]
      }
    });
    expect(JSON.stringify(body)).not.toContain('broker-login');
    expect(JSON.stringify(body)).not.toContain('broker-password');
    expect(JSON.stringify(body)).not.toContain('SID');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('redacts email and credential-like values from provider login errors', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      errMsg: 'Invalid password for private.user@example.com (login: private-user)',
      code: 'AUTH_DENIED'
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream&symbol=GOOGL.US',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    const body = await response.json();
    expect(body.diagnostics).toMatchObject({ providerErrorCode: 'AUTH_DENIED' });
    expect(body.diagnostics).not.toHaveProperty('providerErrorMessage');
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('private.user@example.com');
    expect(serialized).not.toContain('private-user');
    expect(serialized).not.toContain('broker-password');
  });

  it('rejects an unloaded portfolio WebSocket event instead of fabricating a loaded snapshot', async () => {
    const socket = makeEventSocket('portfolio', {
      loaded: false,
      acc: [{ curr: 'USD', s: 100 }],
      pos: []
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce({ status: 101, headers: new Headers(), webSocket: socket });
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-portfolio-snapshot',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain('not fully loaded');
    expect(body).not.toHaveProperty('data');
    expect(socket.close).toHaveBeenCalled();
  });

  it('rejects event names outside the read-only allowlist before login or socket access', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-event-stream&event=orders',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), { GATEWAY_SECRET: 'test-secret' });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Unsupported TradeNet stream event. Allowed events: portfolio, markets, b.'
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('collects an authenticated depth window and returns accumulated levels without raw broker fields', async () => {
    vi.useFakeTimers();
    const updates = [
      {
        i: 'AAPL.US', n: 1, cnt: 2,
        ins: [
          { k: 0, p: 205.75, q: 4, s: 'S' },
          { k: 1, p: 205.5, q: 3, s: 'B', owner_login: 'private-login' }
        ],
        account: 'private-value'
      },
      {
        i: 'AAPL.US', n: 2, cnt: 3,
        del: [{ k: 1, p: 205.5, s: 'B' }],
        ins: [
          { k: 1, p: 205.6, q: 7, s: 'B' },
          { k: 2, p: 205.55, q: 4, s: 'B' }
        ],
        upd: [{ k: 2, p: 205.55, q: 5, s: 'B' }]
      },
      {
        i: 'AAPL.US', n: 3, cnt: 2,
        del: [{ k: 2, p: 205.55, s: 'B' }]
      }
    ];
    const { response, socket } = await runEventDiagnostic(
      'b', updates, { isDemo: false, mode: 'prod' }, 'freedom-market-depth', 'AAPL'
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      source: 'authenticated_websocket_snapshot',
      symbol: 'AAPL.US',
      data: {
        sequence: 3,
        reportedDepth: 2,
        updateCount: 3,
        insertionsApplied: 4,
        rowUpdatesApplied: 1,
        deletionsApplied: 2,
        captureDurationMs: 8000,
        bids: [{ position: 1, price: 205.6, quantity: 7 }],
        asks: [{ position: 0, price: 205.75, quantity: 4 }]
      }
    });
    expect(body.updatedAt).toEqual(expect.any(Number));
    expect(JSON.stringify(body)).not.toMatch(/private-login|private-value|owner_login|account/);
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify(['orderBook', ['AAPL.US']]));
    expect(socket.close).toHaveBeenCalled();
  });

  it('rejects multiple symbols before creating an authenticated depth session', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-market-depth&symbol=AAPL%2CMSFT',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), { GATEWAY_SECRET: 'test-secret' });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'Provide exactly one symbol for Market Depth.'
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns an explicit failure when no depth event arrives during the collection window', async () => {
    vi.useFakeTimers();
    const { response, socket } = await runEventDiagnostic(
      'b', [], { isDemo: false, mode: 'prod' }, 'freedom-market-depth', 'AAPL'
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: 'Authenticated TradeNet Market Depth snapshot was not received.'
    });
    expect(socket.close).toHaveBeenCalled();
  });

  it('rejects oversized depth updates instead of silently truncating the order book', async () => {
    const payload = {
      i: 'AAPL.US',
      ins: Array.from({ length: 1001 }, (_, k) => ({ k, p: 100 + k, q: 1, s: 'B' }))
    };
    const { response, socket } = await runEventDiagnostic(
      'b', payload, { isDemo: false, mode: 'prod' }, 'freedom-market-depth', 'AAPL'
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: 'TradeNet sent more Market Depth data than this snapshot can safely process.'
    });
    expect(socket.close).toHaveBeenCalled();
  });
});

describe('sanitizeFreedomActiveOrders', () => {
  it('accepts the top-level array used by the authenticated WebSocket orders event', () => {
    const result = sanitizeFreedomActiveOrders([
      { id: 77, instr: 'GOOGL.US', oper: 3, type: 2, p: 353, q: 50, leaves_qty: 12, stat: 'active', account: 'private' }
    ]);
    expect(result.orders.order).toEqual([
      { order_id: '77', instr: 'GOOGL.US', oper: 3, type: 2, p: 353, q: 50, leaves_qty: 12, stat: 'active' }
    ]);
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('returns only safe order fields and preserves remaining quantity for partial fills', () => {
    const result = sanitizeFreedomActiveOrders({
      data: { result: { orders: { order: [
        { order_id: 42, instr: 'AAPL.US', oper: 3, type: 2, p: 212.5, q: 10, leaves_qty: 4, stat: 'active', account: 'private', token: 'secret' },
        { order_id: 43, instr: 'MSFT.US', oper: 1, type: 2, p: 400, q: 2, stat: 'active' }
      ] } } }
    });
    expect(result.orders.order).toEqual([
      { order_id: '42', instr: 'AAPL.US', oper: 3, type: 2, p: 212.5, q: 10, leaves_qty: 4, stat: 'active' },
      { order_id: '43', instr: 'MSFT.US', oper: 1, type: 2, p: 400, q: 2, leaves_qty: 2, stat: 'active' }
    ]);
    expect(JSON.stringify(result)).not.toContain('private');
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('preserves orders that identify the instrument with instr_nm', () => {
    const result = sanitizeFreedomActiveOrders({
      orders: { order: [
        { order_id: 77, instr_nm: 'AAPL.US', oper: 3, type: 2, p: 353, q: 50, leaves_qty: 50, stat: 'active' }
      ] }
    });
    expect(result.orders.order).toEqual([
      { order_id: '77', instr: 'AAPL.US', oper: 3, type: 2, p: 353, q: 50, leaves_qty: 50, stat: 'active' }
    ]);
  });

  it('returns an empty order list for an unrecognized response shape', () => {
    expect(sanitizeFreedomActiveOrders({ unexpected: true })).toEqual({
      orders: { order: [] },
      trades: { trade: [] }
    });
  });
});

describe('sanitizeFreedomBrokerReportNetAssets', () => {
  const reportDate = '2026-12-22';
  const receivedAt = Date.UTC(2026, 11, 23, 0, 10);

  it('returns broker net_assets directly without rebuilding it from position values', () => {
    const result = sanitizeFreedomBrokerReportNetAssets({
      result: { data: { report: {
        account: {
          net_assets: '8237.33000000',
          net_assets_currency: 'USD',
          positions_from_ts: {
            ps: {
              acc: [{ curr: 'USD', s: 1000 }],
              pos: [{ i: 'AAPL.US', q: 1, posval: 7237.33, market_value: 999999, close_price: 999999 }]
            }
          }
        }
      } } }
    }, reportDate, receivedAt);

    expect(result).toEqual({
      reportDate,
      timestamp: Date.UTC(2026, 11, 22),
      netAssets: 8237.33,
      currency: 'USD',
      source: 'tradenet-broker-report',
      reportType: 'account_at_end',
      timePeriod: '23:59:59',
      receivedAt
    });
  });

  it('preserves a broker-reported zero net assets value', () => {
    expect(sanitizeFreedomBrokerReportNetAssets({
      result: { data: { report: {
        account: {
          net_assets: 0,
          positions_from_ts: { ps: { acc: [{ curr: 'USD' }], pos: [] } }
        }
      }
    } } }, reportDate, receivedAt).netAssets).toBe(0);
  });

  it.each([
    ['missing report', {}, 'missing_net_assets'],
    ['missing total', { report: { account: { positions_from_ts: { ps: { acc: [], pos: [] } } } } }, 'missing_net_assets'],
    ['invalid total', { report: { account: { net_assets: 'unknown', positions_from_ts: { ps: { acc: [{ curr: 'USD' }], pos: [] } } } } }, 'invalid_net_assets'],
    ['whitespace-only total', { report: { account: { net_assets: '   ', positions_from_ts: { ps: { acc: [{ curr: 'USD' }], pos: [] } } } } }, 'missing_net_assets'],
    ['array total', { report: { account: { net_assets: [], positions_from_ts: { ps: { acc: [{ curr: 'USD' }], pos: [] } } } } }, 'invalid_net_assets'],
    ['object total', { report: { account: { net_assets: {}, positions_from_ts: { ps: { acc: [{ curr: 'USD' }], pos: [] } } } } }, 'invalid_net_assets'],
    ['boolean total', { report: { account: { net_assets: false, positions_from_ts: { ps: { acc: [{ curr: 'USD' }], pos: [] } } } } }, 'invalid_net_assets'],
    ['non-finite number', { report: { account: { net_assets: Number.POSITIVE_INFINITY, positions_from_ts: { ps: { acc: [{ curr: 'USD' }], pos: [] } } } } }, 'invalid_net_assets'],
    ['missing positions snapshot', { report: { account: { net_assets: 10 } } }, 'incomplete_account_snapshot'],
    ['ambiguous currency', { report: { account: { net_assets: 10, positions_from_ts: { ps: { acc: [{ curr: 'USD' }, { curr: 'EUR' }], pos: [] } } } } }, 'currency_unavailable'],
    ['non-USD currency', { report: { account: { net_assets: 10, currency: 'EUR', positions_from_ts: { ps: { acc: [], pos: [] } } } } }, 'non_usd_currency']
  ])('rejects %s without creating an observation', (_label, payload, reason) => {
    let error = null;
    try {
      sanitizeFreedomBrokerReportNetAssets(payload, reportDate, receivedAt);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: 'broker_report_invalid',
      status: 502,
      diagnostics: {
        phase: 'broker_report_validation',
        reason
      }
    });
  });

  it('rejects invalid report dates and receipt timestamps', () => {
    const valid = {
      report: {
        account: {
          net_assets: 10,
          currency: 'USD',
          positions_from_ts: { ps: { acc: [], pos: [] } }
        }
      }
    };
    expect(() => sanitizeFreedomBrokerReportNetAssets(valid, '2026-02-30', receivedAt)).toThrow('date is invalid');
    expect(() => sanitizeFreedomBrokerReportNetAssets(valid, reportDate, 0)).toThrow('receipt time is invalid');
  });

  it('does not expose raw account, cash or position payloads', () => {
    const result = sanitizeFreedomBrokerReportNetAssets({
      result: { data: { report: {
        account: {
          net_assets: 100,
          currency: 'USD',
          account_id: 'private-account',
          positions_from_ts: {
            ps: {
              acc: [{ curr: 'USD', s: 50, private_cash: 'secret' }],
              pos: [{ i: 'AAPL.US', q: 1, posval: 50, private_position: 'secret' }]
            }
          }
        }
      } } }
    }, reportDate, receivedAt);
    expect(JSON.stringify(result)).not.toContain('private-account');
    expect(JSON.stringify(result)).not.toContain('private_cash');
    expect(JSON.stringify(result)).not.toContain('private_position');
  });
});

describe('sanitizeFreedomPositions', () => {
  it('keeps only normalized USD balance and position fields', () => {
    const result = sanitizeFreedomPositions({
      data: { result: { ps: {
        loaded: true,
        key: 'private-account-key',
        acc: [
          { curr: 'USD', s: -17053.5, currval: 80.54, forecast_in: 1, forecast_out: 2, t2_in: 3, t2_out: 4, sql_exec_tm: 'timestamp', secret: 'remove' },
          { curr: 'AED', s: 22.09 }
        ],
        pos: [
          { i: 'GOOGL.US', name: 'Alphabet', q: 81, curr: 'USD', mkt_price: 321.09, market_value: 26001, bal_price_a: 338.01, profit_close: -1212.39, acc_pos_id: 159573060, instr_id: 123, issue_nb: 'secret', sql_exec_tm: 'timestamp' },
          { i: 'AED.STOCK', q: 1, curr: 'AED' }
        ]
      } } }
    });

    expect(result.data.result.ps.acc).toEqual([{
      curr: 'USD', s: -17053.5, currval: 80.54,
      forecast_in: 1, forecast_out: 2, t2_in: 3, t2_out: 4
    }]);
    expect(result.data.result.ps.pos).toEqual([{
      i: 'GOOGL.US', name: 'Alphabet', q: 81, curr: 'USD',
      mkt_price: 321.09, market_value: 26001,
      bal_price_a: 338.01, profit_close: -1212.39, acc_pos_id: 159573060,
      instr_id: '123', issue_nb: 'secret', t: null, k: null, go: null, vm: null
    }]);
    expect(JSON.stringify(result)).not.toContain('private-account-key');
    expect(JSON.stringify(result)).not.toContain('sql_exec_tm');
    expect(JSON.stringify(result)).not.toContain('secret:');
  });

  it('maps the documented position s alias to market_value without overriding an explicit value or zero', () => {
    const result = sanitizeFreedomPositions({
      data: { result: { ps: {
        loaded: true,
        acc: [{ curr: 'USD', s: 1_000 }],
        pos: [
          { i: 'AAPL.US', q: 2, curr: 'USD', mkt_price: 180.25, s: '360.50000000' },
          { i: 'MSFT.US', q: 1, curr: 'USD', mkt_price: 250, market_value: 250, s: 999 },
          { i: 'NVDA.US', q: 1, curr: 'USD', mkt_price: 0, market_value: 0, s: 500 }
        ]
      } } }
    });

    expect(result.data.result.ps.pos.map(position => position.market_value)).toEqual([
      360.5,
      250,
      0
    ]);
    expect(result.data.result.ps.pos.every(position => !Object.prototype.hasOwnProperty.call(position, 's'))).toBe(true);
  });

  it('does not substitute the account exchange rate for a missing available-funds amount', () => {
    const payload = {
      data: { result: { ps: {
        loaded: true,
        acc: [{ curr: 'USD', currval: 1.25 }],
        pos: []
      } } }
    };

    expect(() => sanitizeFreedomPositions(payload)).toThrow('without a valid balance amount');
    expect(() => BrokerStreamDO.prototype.sanitizeFreedomPortfolioStreamPayload.call({}, payload))
      .toThrow('without a valid amount');
  });

  it('preserves signed short quantities and the documented position margin/instrument metadata', () => {
    const result = sanitizeFreedomPositions({
      data: { result: { ps: {
        loaded: true, acc: [],
        pos: [{
          i: 'TSLA.US', q: -3, curr: 'USD', instr_id: 'instrument-2',
          issue_nb: 'US88160R1014', t: 'stock', k: 'equity', go: 120, vm: -12
        }]
      } } }
    });
    expect(result.data.result.ps.pos[0]).toMatchObject({
      i: 'TSLA.US', q: -3, instr_id: 'instrument-2',
      issue_nb: 'US88160R1014', t: 'stock', k: 'equity', go: 120, vm: -12
    });
  });

  it.each([
    ['missing acc array', { result: { ps: { loaded: true, pos: [] } } }],
    ['missing pos array', { result: { ps: { loaded: true, acc: [] } } }],
    ['malformed q', { result: { ps: { loaded: true, acc: [], pos: [{ i: 'AAPL.US', curr: 'USD', q: true }] } } }],
    ['missing q', { result: { ps: { loaded: true, acc: [], pos: [{ i: 'AAPL.US', curr: 'USD' }] } } }]
  ])('rejects incomplete portfolio payloads (%s) instead of fabricating zero exposure', (_label, input) => {
    expect(() => sanitizeFreedomPositions(input)).toThrow();
  });

  it.each([
    ['result.ps envelope', { result: { ps: { loaded: true, acc: [], pos: [] } } }],
    ['direct ps envelope', { ps: { loaded: 'true', acc: [], pos: [] } }],
    ['positions without loaded flag', { result: { ps: { acc: [], pos: [] } } }]
  ])('accepts %s', (_label, input) => {
    const result = sanitizeFreedomPositions(input);
    expect(result.data.result.ps.loaded).toBe(true);
    expect(result.data.result.ps.acc).toEqual([]);
    expect(result.data.result.ps.pos).toEqual([]);
  });

  it('rejects unloaded or malformed positions data', () => {
    expect(() => sanitizeFreedomPositions({ data: { result: { ps: { loaded: false } } } })).toThrow();
    expect(() => sanitizeFreedomPositions({})).toThrow();
  });
});

describe('Freedom Market Depth snapshot', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('applies depth updates and returns bounded public bid and ask levels only', () => {
    const result = sanitizeFreedomMarketDepth({
      i: 'AAPL.US',
      n: 17,
      cnt: 2,
      level: 3,
      min_step: 0.01,
      step_price: 0.01,
      ins: [
        { k: 0, p: 202.75, q: 8, s: 'S', owner_login: 'private-login' },
        { k: 1, p: 202.5, q: 12, s: 'B' }
      ],
      upd: [{ k: 1, p: 202.5, q: 14, s: 'B', account_id: 'private-account' }],
      account: 'private-value'
    }, 'AAPL.US');

    expect(result).toEqual({
      symbol: 'AAPL.US',
      sequence: 17,
      reportedDepth: 2,
      providerFeedLevel: 3,
      minStep: 0.01,
      stepPrice: 0.01,
      providerLevelCount: 2,
      providerBidRowCount: 1,
      providerAskRowCount: 1,
      initialSequence: 17,
      initialReportedDepth: 2,
      initialRawInsertionCount: 2,
      initialAcceptedInsertionCount: 2,
      initialRejectedInsertionCount: 0,
      initialBidInsertionCount: 1,
      initialAskInsertionCount: 1,
      updateCount: 1,
      insertionsApplied: 2,
      rowUpdatesApplied: 1,
      deletionsApplied: 0,
      bids: [{ position: 1, price: 202.5, quantity: 14 }],
      asks: [{ position: 0, price: 202.75, quantity: 8 }]
    });
    expect(JSON.stringify(result)).not.toMatch(/private-login|private-account|private-value/);
    expect(() => sanitizeFreedomMarketDepth({ i: 'MSFT.US', ins: [] }, 'AAPL.US')).toThrow(/requested symbol/);
  });

  it('defaults a missing TradeNet feed level to one without changing the received book rows', () => {
    const result = sanitizeFreedomMarketDepth({
      i: 'AAPL.US',
      ins: [{ k: 0, p: 100, q: 5, s: 'B' }]
    }, 'AAPL.US');

    expect(result).toMatchObject({
      providerFeedLevel: 1,
      providerLevelCount: 1,
      bids: [{ position: 0, price: 100, quantity: 5 }],
      asks: []
    });
    expect(() => sanitizeFreedomMarketDepth({
      i: 'AAPL.US',
      level: 1.25,
      ins: []
    }, 'AAPL.US')).toThrow(/feed level was invalid/);
  });

  it('preserves position-only and numeric delete rows while sanitizing broker depth updates', () => {
    const result = sanitizeFreedomMarketDepth([
      {
        i: 'AAPL.US',
        n: 0,
        cnt: 2,
        ins: [
          { k: 0, p: 101, q: 10, s: 'S' },
          { k: 1, p: 100, q: 20, s: 'B' }
        ]
      },
      {
        i: 'AAPL.US',
        n: 1,
        cnt: 2,
        del: [{ k: 0, p: 101 }],
        ins: [{ k: 0, p: 101.5, q: 12, s: 'S' }],
        upd: [{ k: 1, p: 100, q: 25, s: 'B' }]
      },
      {
        i: 'AAPL.US',
        n: 2,
        cnt: 2,
        del: [0],
        ins: [{ k: 0, p: 102, q: 13, s: 'S' }],
        upd: [{ k: 1, p: 100, q: 26, s: 'B' }]
      }
    ], 'AAPL.US');

    expect(result).toMatchObject({
      sequence: 2,
      deletionsApplied: 2,
      asks: [{ position: 0, price: 102, quantity: 13 }],
      bids: [{ position: 1, price: 100, quantity: 26 }]
    });
  });

  it('retains the maximum bounded depth per side', () => {
    const ins = Array.from({ length: 1205 }, (_, k) => ({
      k, p: 100 + k, q: 1, s: 'B'
    }));
    const result = sanitizeFreedomMarketDepth({ i: 'AAPL.US', ins }, 'AAPL.US');
    expect(result.bids).toHaveLength(1000);
    expect(result.asks).toHaveLength(0);
  });

  it('accumulates inserts, updates, and deletes across the shared bid/ask position space', () => {
    const result = sanitizeFreedomMarketDepth([
      {
        i: 'AAPL.US', n: 0, cnt: 4,
        ins: [
          { k: 0, p: 101, q: 11, s: 'S' },
          { k: 1, p: 102, q: 22, s: 'S' },
          { k: 2, p: 100, q: 10, s: 'B' },
          { k: 3, p: 99, q: 20, s: 'B' }
        ]
      },
      {
        i: 'AAPL.US', n: 1, cnt: 5,
        ins: [{ k: 0, p: 100.5, q: 8, s: 'S' }],
        upd: [{ k: 3, p: 100, q: 14, s: 'B' }]
      },
      {
        i: 'AAPL.US', n: 2, cnt: 4,
        del: [{ k: 2, p: 102, s: 'S' }],
        upd: [{ k: 2, p: 100, q: 15, s: 'B' }]
      }
    ], 'AAPL.US', 8000);

    expect(result).toMatchObject({
      symbol: 'AAPL.US',
      sequence: 2,
      reportedDepth: 4,
      updateCount: 3,
      insertionsApplied: 5,
      rowUpdatesApplied: 2,
      deletionsApplied: 1,
      captureDurationMs: 8000,
      asks: [
        { position: 0, price: 100.5, quantity: 8 },
        { position: 1, price: 101, quantity: 11 }
      ],
      bids: [
        { position: 2, price: 100, quantity: 15 },
        { position: 3, price: 99, quantity: 20 }
      ]
    });
  });

});

describe('normalizeMarketState', () => {
  it.each([
    ['PREPRE', 'PRE'],
    ['PRE', 'PRE'],
    ['REGULAR', 'REGULAR'],
    ['POSTPOST', 'POST'],
    ['POST', 'POST'],
    ['CLOSED', 'CLOSED'],
    [undefined, 'CLOSED'],
    [null, 'CLOSED']
  ])('normalizes %s to %s', (input, expected) => {
    expect(normalizeMarketState(input)).toBe(expected);
  });
});


describe('gateway browser-origin boundary', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('allows an origin configured through the environment and never returns a wildcard', async () => {
    const appOrigin = 'https://portfolio.example.test';
    const response = await worker.fetch(
      new Request('https://worker.test/?action=state', {
        headers: { Origin: appOrigin, 'X-App-Auth': 'test-secret' }
      }),
      {
        GATEWAY_SECRET: 'test-secret',
        ALLOWED_ORIGINS: appOrigin,
        PORTFOLIO_STATE_DO: {
          idFromName: vi.fn().mockReturnValue('personal-state'),
          get: vi.fn().mockReturnValue({
            fetch: vi.fn(async (request) => {
              if (new URL(request.url).pathname === '/api/auth/verify') {
                return new Response(JSON.stringify({ user: { id: 'admin-id', role: 'admin', name: 'Admin' } }), {
                  status: 200, headers: { 'Content-Type': 'application/json' }
                });
              }
              return new Response(JSON.stringify({ encryptedPayload: 'ciphertext' }), {
                status: 200, headers: { ETag: '"4"' }
              });
            })
          })
        }
      }
    );

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(appOrigin);
    expect(response.headers.get('Access-Control-Allow-Origin')).not.toBe('*');
    expect(response.headers.get('ETag')).toBe('"4"');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('rejects browser origins outside the configured personal-app allowlist', async () => {
    const response = await worker.fetch(
      new Request('https://worker.test/?action=state', {
        headers: { Origin: 'https://untrusted.example', 'X-App-Auth': 'test-secret' }
      }),
      { GATEWAY_SECRET: 'test-secret', ALLOWED_ORIGINS: 'https://portfolio.example.test' }
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Origin is not allowed.' });
  });

  it('supports an explicitly configured trusted deployment origin', async () => {
    const response = await worker.fetch(
      new Request('https://worker.test/?action=state', {
        headers: { Origin: 'https://portfolio.example', 'X-App-Auth': 'test-secret' }
      }),
      { GATEWAY_SECRET: 'test-secret', ALLOWED_ORIGINS: 'https://portfolio.example' }
    );

    expect(response.status).toBe(500);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://portfolio.example');
  });
});

describe('stocktwits proxy', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns a bounded public symbol stream through the authenticated proxy', async () => {
    const upstreamMessages = Array.from({ length: 45 }, (_, id) => ({
      id,
      body: `Message ${id}`,
      created_at: '2026-10-20T12:00:00Z',
      ...(id % 3 === 0 ? { conversation: { parent_message_id: id - 1 } } : {})
    }));
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      symbol: { symbol: 'AAPL' },
      messages: upstreamMessages
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(
      new Request('https://worker.test/?action=stocktwits&symbol=AAPL', {
        headers: { 'X-App-Auth': 'test-secret' }
      }),
      { GATEWAY_SECRET: 'test-secret' }
    );

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.symbol).toBe('AAPL');
    expect(data.messages).toHaveLength(30);
    expect(data.messages.every((message) => message.conversation?.parent_message_id == null)).toBe(true);
    expect(data.streamUrl).toBe('https://stocktwits.com/symbol/AAPL');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.stocktwits.com/api/2/streams/symbol/AAPL.json',
      expect.objectContaining({ headers: expect.objectContaining({ Accept: 'application/json' }) })
    );
  });

  it('redacts upstream error bodies, preserves status, and rejects multiple symbols', async () => {
    const sensitiveMessage = 'Authorization: Bearer stocktwits-provider-secret https://upstream.example/stream?token=private';
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: sensitiveMessage }), {
      status: 429, headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(
      new Request('https://worker.test/?action=stocktwits&symbol=AAPL', {
        headers: { 'X-App-Auth': 'test-secret' }
      }),
      { GATEWAY_SECRET: 'test-secret' }
    );
    expect(response.status).toBe(429);
    const error = await response.json();
    expect(error).toEqual({ error: 'Stocktwits is rate limited; retry later.' });
    expect(JSON.stringify(error)).not.toContain(sensitiveMessage);

    const multiple = await worker.fetch(
      new Request('https://worker.test/?action=stocktwits&symbol=AAPL%2CMSFT', {
        headers: { 'X-App-Auth': 'test-secret' }
      }),
      { GATEWAY_SECRET: 'test-secret' }
    );
    expect(multiple.status).toBe(400);
  });

  it('returns a fixed error when the Stocktwits request fails before an HTTP response', async () => {
    const sensitiveMessage = 'Authorization: Bearer stocktwits-provider-secret https://upstream.example/stream?token=private';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(sensitiveMessage)));

    const response = await worker.fetch(
      new Request('https://worker.test/?action=stocktwits&symbol=AAPL', {
        headers: { 'X-App-Auth': 'test-secret' }
      }),
      { GATEWAY_SECRET: 'test-secret' }
    );
    expect(response.status).toBe(502);
    const error = await response.json();
    expect(error).toEqual({ error: 'Stocktwits stream is temporarily unavailable.' });
    expect(JSON.stringify(error)).not.toContain(sensitiveMessage);
  });
});



describe('TradeNet error response sanitization', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not return raw upstream errors or TradeNet credentials in HTTP responses', async () => {
    const sentinel = 'provider-private-error Authorization: Bearer upstream-private-sentinel https://provider.example/?token=private';
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      errMsg: sentinel,
      error: sentinel,
      message: sentinel
    }), { status: 400, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-quote&symbol=AAPL', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_PUBLIC_KEY: 'tradenet-public-sentinel',
      FREEDOM_PRIVATE_KEY: 'tradenet-private-sentinel'
    });

    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload).toMatchObject({
      ok: false,
      error: 'TradeNet rejected the request.',
      diagnostics: {
        phase: 'api_response',
        reason: 'upstream_http_error',
        requestCommand: 'getStockQuotesJson',
        upstreamHttpStatus: 400
      }
    });
    const serialized = JSON.stringify(payload);
    for (const secret of [sentinel, 'tradenet-public-sentinel', 'tradenet-private-sentinel', 'upstream-private-sentinel']) {
      expect(serialized).not.toContain(secret);
    }
    const [, init] = fetchMock.mock.calls[0];
    expect(new Headers(init.headers).get('X-NtApi-PublicKey')).toBe('tradenet-public-sentinel');
    expect(new Headers(init.headers).get('X-NtApi-Sig')).toBeTruthy();
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('tradenet-private-sentinel');
  });
});

describe('Freedom quote endpoint', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses the documented getStockQuotesJson command and tickers array', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      q: [{
        c: 'GOOGL.US',
        ltp: '279.84',
        pp: '274.00',
        chg: '5.84',
        pcp: '2.1314',
        ltt: 1793450000
      }]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(
      new Request('https://worker.test/?action=freedom-quote&symbol=GOOGL.US', {
        headers: { 'X-App-Auth': 'test-secret' }
      }),
      {
        GATEWAY_SECRET: 'test-secret',
        FREEDOM_PUBLIC_KEY: 'public-key',
        FREEDOM_PRIVATE_KEY: 'private-key'
      }
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      symbol: 'GOOGL.US',
      data: {
        q: [{ c: 'GOOGL.US', ltp: '279.84', pp: '274.00', chg: '5.84', pcp: '2.1314' }]
      }
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [upstreamUrl, upstreamInit] = fetchMock.mock.calls[0];
    expect(String(upstreamUrl)).toBe('https://tradernet.com/api/getStockQuotesJson');
    expect(upstreamInit.method).toBe('POST');
    expect(JSON.parse(upstreamInit.body)).toEqual({ tickers: ['GOOGL.US'] });
    const timestamp = upstreamInit.headers['X-NtApi-Timestamp'];
    expect(upstreamInit.headers['X-NtApi-Sig']).toBe(
      createHmac('sha256', 'private-key').update(upstreamInit.body + timestamp).digest('hex')
    );
  });

  it('keeps concurrent quote cache misses isolated to their incoming Worker requests', async () => {
    const ticker = 'PTCONCURRENT.US';
    const resolvers = [];
    const fetchMock = vi.fn(() => new Promise((resolve) => resolvers.push(resolve)));
    vi.stubGlobal('fetch', fetchMock);

    const fetchQuote = () => worker.fetch(new Request(
      `https://worker.test/?action=freedom-quote&symbol=${ticker}`,
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_PUBLIC_KEY: 'public-key',
      FREEDOM_PRIVATE_KEY: 'private-key'
    });

    const first = fetchQuote();
    const second = fetchQuote();

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    for (const resolve of resolvers) {
      resolve(new Response(JSON.stringify({
        q: [{ c: ticker, ltp: '123.45', pp: '120.00' }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }

    const responses = await Promise.all([first, second]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);

    const payloads = await Promise.all(responses.map(response => response.json()));
    expect(payloads).toEqual(expect.arrayContaining([
      expect.objectContaining({ ok: true, symbol: ticker }),
      expect.objectContaining({ ok: true, symbol: ticker })
    ]));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('Freedom authenticated quote WebSocket stream', () => {
  afterEach(() => vi.unstubAllGlobals());

  function makeQuoteSocket(expectedSymbol, payload, userData = { isDemo: false, mode: 'prod' }) {
    const listeners = new Map();
    const socket = {
      addEventListener: vi.fn((name, callback) => {
        const callbacks = listeners.get(name) || [];
        callbacks.push(callback);
        listeners.set(name, callbacks);
      }),
      accept: vi.fn(),
      send: vi.fn((message) => {
        expect(JSON.parse(message)).toEqual(['quotes', [expectedSymbol]]);
        queueMicrotask(() => {
          for (const callback of listeners.get('message') || []) {
            callback({ data: JSON.stringify(['userData', userData]) });
            callback({ data: JSON.stringify(['q', payload]) });
          }
        });
      }),
      close: vi.fn()
    };
    return socket;
  }

  it('subscribes with the raw quotes event and returns only the requested allowlisted quote fields', async () => {
    const payload = {
      q: [{
        c: 'GOOGL.US', n: 17, name: 'Alphabet', name2: 'Alphabet Inc.',
        pp: '274.00', op: '276.10', ltp: '280.49', lts: 3,
        ltt: '2026-11-03T09:40:00', chg: '6.49', pcp: '2.3686',
        bbp: '280.40', bap: '280.50', bbs: 10, bas: 12,
        mintp: '276.00', maxtp: '281.00', vol: 12345, vlt: 345678,
        trades: 121, mrg: 'M', x_curr: 'USD',
        private_login: 'must-not-leak',
        private_account: 'must-not-leak',
        x_descr: 'omit long unneeded descriptor'
      }]
    };
    const socket = makeQuoteSocket('GOOGL.US', payload);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce({ status: 101, headers: new Headers(), webSocket: socket });
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream&symbol=GOOGL.US',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      source: 'authenticated_websocket',
      symbol: 'GOOGL.US',
      data: {
        q: [{
          c: 'GOOGL.US',
          ltp: '280.49',
          pp: '274.00',
          chg: '6.49',
          pcp: '2.3686',
          bbp: '280.40',
          bap: '280.50',
          vol: 12345,
          x_curr: 'USD'
        }]
      },
      diagnostics: {
        requestedEvent: 'quotes',
        responseEvent: 'q',
        requestedSymbol: 'GOOGL.US',
        handshakeStatus: 101
      }
    });
    const serialized = JSON.stringify(body);
    for (const secret of ['must-not-leak', 'private_login', 'private_account', 'x_descr', 'SID']) {
      expect(serialized).not.toContain(secret);
    }
    expect(socket.close).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain('wss.tradernet.com');
  });

  it('uses the shared Durable Object SID broker instead of logging in for each quote request', async () => {
    const sid = 's'.repeat(48);
    const socket = makeQuoteSocket('GOOGL.US', {
      q: [{ c: 'GOOGL.US', ltp: 280.55, pp: 279.84 }]
    });
    const stateStub = {
      fetch: vi.fn(async (request) => {
        const requestUrl = typeof request === 'string' ? request : request.url;
        const url = new URL(requestUrl);
        if (url.pathname === '/api/auth/status') {
          return new Response(JSON.stringify({ setupRequired: true }), { status: 200 });
        }
        if (url.pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ error: 'Not authenticated yet.' }), { status: 401 });
        }
        if (url.pathname === '/internal/freedom-tradenet-session') {
          return new Response(JSON.stringify({ ok: true, sid, expiresInSeconds: 1800 }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error('Unexpected session broker path: ' + url.pathname);
      })
    };
    const namespace = {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => stateStub)
    };
    const fetchMock = vi.fn().mockResolvedValueOnce({
      status: 101, headers: new Headers(), webSocket: socket
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream&symbol=GOOGL.US',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), createWorkerStreamBindings(namespace, stateStub, {
      GATEWAY_SECRET: 'test-secret'
    }));

    expect(response.status).toBe(200);
    expect((await response.json()).ok).toBe(true);
    expect(namespace.idFromName).toHaveBeenCalledWith('portfolio_state');
    const internalSessionRequest = stateStub.fetch.mock.calls
      .map(([input, init]) => input instanceof Request ? input : new Request(input, init))
      .find((request) => new URL(request.url).pathname === '/internal/freedom-tradenet-session');
    expect(internalSessionRequest).toBeInstanceOf(Request);
    expect(internalSessionRequest.url).toBe('https://broker-stream.internal/internal/freedom-tradenet-session');
    expect(internalSessionRequest.method).toBe('GET');
    expect(internalSessionRequest.headers.get('X-Portfolio-State-Timestamp')).toMatch(/^\d+$/);
    expect(internalSessionRequest.headers.get('X-Portfolio-State-Nonce')).toMatch(/^[a-f0-9]{32}$/i);
    expect(internalSessionRequest.headers.get('X-Portfolio-State-Assertion')).toMatch(/^[a-f0-9]{64}$/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('SID')).toBe(sid);
  });

  it('invalidates the shared cached SID when TradeNet reports a demo session', async () => {
    const sid = 's'.repeat(48);
    const socket = makeQuoteSocket(
      'GOOGL.US',
      { q: [{ c: 'GOOGL.US', ltp: 280.55 }] },
      { isDemo: true, mode: 'demo' }
    );
    const stateStub = {
      fetch: vi.fn(async (request) => {
        const requestUrl = typeof request === 'string' ? request : request.url;
        const url = new URL(requestUrl);
        if (url.pathname === '/api/auth/status') {
          return new Response(JSON.stringify({ setupRequired: true }), { status: 200 });
        }
        if (url.pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ error: 'Not authenticated yet.' }), { status: 401 });
        }
        if (url.pathname === '/internal/freedom-tradenet-session') {
          return new Response(JSON.stringify({ ok: true, sid }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.pathname === '/internal/freedom-tradenet-session/invalidate') {
          return new Response(JSON.stringify({ ok: true, invalidated: true }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error('Unexpected session broker path: ' + url.pathname);
      })
    };
    const namespace = {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => stateStub)
    };
    const fetchMock = vi.fn().mockResolvedValueOnce({
      status: 101, headers: new Headers(), webSocket: socket
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream&symbol=GOOGL.US',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), createWorkerStreamBindings(namespace, stateStub, {
      GATEWAY_SECRET: 'test-secret'
    }));

    expect(response.status).toBe(403);
    const invalidationCall = stateStub.fetch.mock.calls.find(([request]) => {
      const requestUrl = typeof request === 'string' ? request : request.url;
      return new URL(requestUrl).pathname === '/internal/freedom-tradenet-session/invalidate';
    });
    expect(invalidationCall).toBeDefined();
    const invalidationRequest = invalidationCall[0] instanceof Request
      ? invalidationCall[0]
      : new Request(invalidationCall[0], invalidationCall[1]);
    await expect(invalidationRequest.clone().json()).resolves.toEqual({ sid });
    expect(JSON.stringify(await response.json())).not.toContain(sid);
  });

  it('summarizes nested quote event wrappers without returning quote prices', async () => {
    const socket = makeQuoteSocket('GOOGL.US', {
      data: {
        result: {
          q: [{ symbol: 'GOOGL.US', last: 280.49, bid: 280.40, ask: 280.50 }]
        }
      }
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce({ status: 101, headers: new Headers(), webSocket: socket });
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream&symbol=GOOGL.US',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.diagnostics.eventSummary).toMatchObject({
      quoteContainerPath: 'payload.data.result.q',
      quotesCount: 1,
      quoteItemKeys: ['ask', 'bid', 'last', 'symbol'],
      returnedSymbols: ['GOOGL.US']
    });
    expect(JSON.stringify(body)).not.toContain('280.49');
    expect(JSON.stringify(body)).not.toContain('280.40');
    expect(JSON.stringify(body)).not.toContain('280.50');
  });

  it('accepts the production q event as one direct quote object and retains the documented ltp field', async () => {
    const directQuote = {
      c: 'GOOGL.US', n: 17, name: 'Alphabet Inc.',
      bbp: 280.40, bap: 280.50, bbs: 10, bas: 12,
      pp: 274.00, op: 276.10, ltp: 280.49, lts: 3,
      ltt: '2026-11-03T09:40:00', UTCOffset: '-04:00', acc_srv_tm: '2026-11-03T13:40:01Z', chg: 6.49, pcp: 2.3686,
      vol: 12345, vlt: 345678,
      ClosePrice: 274.00, TradingReferencePrice: 276.10,
      UTCOffset: '+00:00', Volatility: 0.25, TradingSessionSubID: 'REGULAR',
      acc_srv_tm: '2026-11-03T09:40:01Z', acd: 0,
      base_contract_code: 'GOOGL', base_currency: 'USD', base_ltr: 'NASDAQ',
      bat: 0, bbt: 0, codesub_nm: 'NASDAQ', cpn: 0, cpp: 0, delta: 0,
      dpb: 0, dps: 0, emitent_type: 'STOCK', fv: 0, gamma: 0, indap: 0, indbp: 0,
      later_field_1: 'ignored', later_field_2: 'ignored', later_field_3: 'ignored',
      later_field_4: 'ignored', later_field_5: 'ignored', later_field_6: 'ignored',
      later_field_7: 'ignored', later_field_8: 'ignored', later_field_9: 'ignored',
      later_field_10: 'ignored'
    };
    const socket = makeQuoteSocket('GOOGL.US', directQuote);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce({ status: 101, headers: new Headers(), webSocket: socket });
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream&symbol=GOOGL.US',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true,
      source: 'authenticated_websocket',
      symbol: 'GOOGL.US',
      data: { q: [{
        c: 'GOOGL.US', ltp: 280.49, pp: 274, op: 276.1,
        bbp: 280.4, bap: 280.5, chg: 6.49, pcp: 2.3686, vol: 12345,

      }] },
      diagnostics: {
        responseEvent: 'q',
        requestedSymbol: 'GOOGL.US',
        handshakeStatus: 101,
        quoteFieldCount: expect.any(Number)
      }
    });
    expect(body.data.q[0].UTCOffset).toEqual(expect.any(String));
    expect(body.data.q[0].acc_srv_tm).toEqual(expect.any(String));
    expect(body.data.q[0]).not.toHaveProperty('later_field_1');
    expect(body.data.q[0]).not.toHaveProperty('TradingReferencePrice');
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify(['quotes', ['GOOGL.US']]));
    expect(socket.close).toHaveBeenCalled();
  });

  it('rejects invalid or multiple symbols before authentication', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream&symbol=GOOGL.US%2CMETA.US',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), { GATEWAY_SECRET: 'test-secret' });
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails safely when the quote event does not contain the requested ticker', async () => {
    const socket = makeQuoteSocket('GOOGL.US', { q: [{ c: 'META.US', ltp: 500 }] });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce({ status: 101, headers: new Headers(), webSocket: socket });
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream&symbol=GOOGL.US',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain('did not return the requested symbol');
    expect(body.diagnostics).toMatchObject({
      phase: 'event_received',
      requestedEvent: 'quotes',
      responseEvent: 'q',
      requestedSymbol: 'GOOGL.US',
      connectionOpened: true,
      userDataReceived: true,
      eventReceived: true,
      eventSummary: {
        event: 'quotes',
        quoteContainerPath: 'payload.q',
        quotesCount: 1,
        quoteItemKeys: ['c', 'ltp'],
        returnedSymbols: ['META.US']
      }
    });
    expect(JSON.stringify(body)).not.toContain('500');
    expect(JSON.stringify(body)).not.toContain('SID');
  });
});

describe('Freedom trades Worker action', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requests the complete TradeNet history without the latest-100 cap', async () => {
    const fullHistory = {
      trades: {
        max_trade_id: [{ '@text': '900003' }],
        trade: [
          { id: '100001', instr_nm: 'META.US', type: '1', q: '14', p: '310', date: '2026-09-01T10:00:00' },
          { id: '900002', instr_nm: 'META.US', type: '2', q: '3', p: '620', date: '2026-10-29T10:00:00', profit: '930' }
        ]
      }
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(fullHistory), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-trades', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_PUBLIC_KEY: 'public-key',
      FREEDOM_PRIVATE_KEY: 'private-key'
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      data: {
        trades: {
          trade: [
            expect.objectContaining({ id: '100001' }),
            expect.objectContaining({ id: '900002' })
          ]
        }
      }
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [upstreamUrl, upstreamInit] = fetchMock.mock.calls[0];
    expect(String(upstreamUrl)).toBe('https://tradernet.com/api/getTradesHistory');
    expect(upstreamInit.method).toBe('POST');
    expect(JSON.parse(upstreamInit.body)).toEqual({ sort: 0 });
  });

  it('requests only executions on or after a validated date through now', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ trades: { trade: [] } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-trades&fromDate=2026-10-29', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), {
      GATEWAY_SECRET: 'test-secret',
      FREEDOM_PUBLIC_KEY: 'public-key',
      FREEDOM_PRIVATE_KEY: 'private-key'
    });

    expect(response.status).toBe(200);
    const [, upstreamInit] = fetchMock.mock.calls[0];
    const params = JSON.parse(upstreamInit.body);
    expect(params).toMatchObject({ beginDate: '2026-10-29T00:00:00', sort: 0 });
    expect(params.endDate).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    expect(params).not.toHaveProperty('max');
  });

  it('rejects malformed incremental trade dates before calling TradeNet', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-trades&fromDate=not-a-date', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), { GATEWAY_SECRET: 'test-secret', FREEDOM_PUBLIC_KEY: 'public-key', FREEDOM_PRIVATE_KEY: 'private-key' });
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Freedom news fallback', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back to Finnhub when the TradeNet news endpoint returns HTTP 404', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { headline: 'Alphabet earnings update', url: 'https://example.com/news', datetime: 1790000000 }
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(
      new Request('https://worker.test/?action=freedom-news&symbol=GOOGL.US', {
        headers: { 'X-App-Auth': 'test-secret' }
      }),
      {
        GATEWAY_SECRET: 'test-secret',
        FREEDOM_PUBLIC_KEY: 'public-key',
        FREEDOM_PRIVATE_KEY: 'private-key',
        FINNHUB_KEY: 'finnhub-key'
      }
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      provider: 'Finnhub fallback (TradeNet news unavailable)',
      symbol: 'GOOGL.US',
      data: [{ headline: 'Alphabet earnings update' }]
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain('symbol=GOOGL');
  });
});

describe('provider-quote proxy validation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const request = (query) => new Request(`https://worker.test/?action=provider-quote&${query}`, {
    headers: { 'X-App-Auth': 'test-secret' }
  });

  it('preserves an upstream rate-limit status instead of reporting a successful quote', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: 'rate limit exceeded' }),
      { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '7' } }
    )));

    const response = await worker.fetch(
      request('provider=finnhub&symbol=AAPL'),
      { GATEWAY_SECRET: 'test-secret', FINNHUB_KEY: 'provider-key' }
    );

    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(await response.json()).toEqual({ error: 'Finnhub quote is rate limited; retry later.' });
  });

  it('keeps symbol-specific failures scoped to one ticker and returns cooldown hints', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'unsupported instrument' }), {
        status: 400, headers: { 'Content-Type': 'application/json' }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ price: 123.45 }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      }));
    vi.stubGlobal('fetch', fetchMock);
    const env = { GATEWAY_SECRET: 'test-secret', TWELVE_KEY: 'provider-key' };

    const first = await worker.fetch(request('provider=twelvedata&symbol=PT-SCOPE-BAD'), env);
    const sameSymbolRetry = await worker.fetch(request('provider=twelvedata&symbol=PT-SCOPE-BAD'), env);
    const otherSymbol = await worker.fetch(request('provider=twelvedata&symbol=PT-SCOPE-GOOD'), env);

    expect(first.status).toBe(400);
    expect(sameSymbolRetry.status).toBe(429);
    expect(Number(sameSymbolRetry.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(otherSymbol.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects a missing provider key before making an upstream request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(
      request('provider=finnhub&symbol=AAPL'),
      { GATEWAY_SECRET: 'test-secret' }
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('not configured') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects unsupported providers', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(
      request('provider=unknown&symbol=AAPL'),
      { GATEWAY_SECRET: 'test-secret' }
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Unsupported quote provider.' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects missing symbols', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(
      request('provider=finnhub'),
      { GATEWAY_SECRET: 'test-secret', FINNHUB_KEY: 'provider-key' }
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('symbol') });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});



describe("Margin Intelligence encryption migration Worker boundary", () => {
  it("routes inventory requests to the identity Durable Object for administrators only", async () => {
    let role = "admin";
    const stateStub = {
      fetch: vi.fn(async (request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/api/auth/verify") {
          return new Response(JSON.stringify({ user: { id: "user-1", role } }), {
            status: 200, headers: { "Content-Type": "application/json" }
          });
        }
        if (pathname === "/api/margin-digest-migration") {
          return new Response(JSON.stringify({ totalRecords: 0, plaintextRecords: 0, migrationReady: true }), {
            status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
          });
        }
        throw new Error("Unexpected Durable Object path: " + pathname);
      })
    };
    const namespace = {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => stateStub)
    };
    const adminResponse = await worker.fetch(new Request("https://worker.test/api/margin-digest-migration", {
      headers: { "X-App-Auth": "admin-session", Authorization: "Bearer admin-session" }
    }), { PORTFOLIO_STATE_DO: namespace });
    expect(adminResponse.status).toBe(200);
    expect(namespace.idFromName).toHaveBeenCalledWith("portfolio_state");
    expect(stateStub.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      "/api/auth/verify", "/api/margin-digest-migration"
    ]);

    role = "guest";
    stateStub.fetch.mockClear();
    const guestResponse = await worker.fetch(new Request("https://worker.test/api/margin-digest-migration", {
      headers: { "X-App-Auth": "guest-session", Authorization: "Bearer guest-session" }
    }), { PORTFOLIO_STATE_DO: namespace });
    expect(guestResponse.status).toBe(403);
    expect(stateStub.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      "/api/auth/verify"
    ]);
  });
});

describe('BrokerStreamDO TradeNet portfolio stream sanitization', () => {
  function makeStore() {
    const values = new Map();
    const storage = {
      get: async key => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async key => values.delete(key),
      list: async () => new Map(),
      transaction: async callback => callback({
        get: async key => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async key => values.delete(key)
      })
    };
    return new BrokerStreamDO({ storage }, {
      PORTFOLIO_KV: { get: async () => null }
    });
  }

  it('persists a provider login lockout across Durable Object restarts without storing credentials or provider text', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      error: 'You have run out of login attempts. Please wait 9 hours before trying again.',
      blocked: true,
      title: 'You have run out of login attempts'
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const store = makeStore();
    store.env.FREEDOM_LOGIN = 'broker-login';
    store.env.FREEDOM_PASSWORD = 'broker-password';

    await expect(store.getFreedomTradeNetSession()).rejects.toMatchObject({
      status: 423,
      diagnostics: {
        phase: 'login_blocked',
        retryAfterSeconds: expect.any(Number),
        failedChecks: expect.arrayContaining(['login_blocked_cooldown'])
      }
    });

    const storedCooldown = await store.ctx.storage.get('freedom:tradenet-login-cooldown:v1');
    expect(storedCooldown.kind).toBe('login_blocked');
    expect(storedCooldown.until).toBeGreaterThan(Date.now() + 8 * 60 * 60 * 1000);
    expect(storedCooldown.until).toBeLessThanOrEqual(Date.now() + 9 * 60 * 60 * 1000);
    expect(storedCooldown).not.toHaveProperty('message');
    expect(JSON.stringify(storedCooldown)).not.toContain('broker-login');
    expect(JSON.stringify(storedCooldown)).not.toContain('broker-password');

    const restartedStore = new BrokerStreamDO({ storage: store.ctx.storage }, {
      PORTFOLIO_KV: { get: async () => null },
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    await expect(restartedStore.getFreedomTradeNetSession()).rejects.toMatchObject({
      status: 423,
      diagnostics: { phase: 'login_blocked_cooldown' }
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps a provider lockout blocked without inventing a retry time when TradeNet omits the wait duration', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      error: 'You have run out of login attempts.',
      blocked: true,
      title: 'You have run out of login attempts'
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const store = makeStore();
    store.env.FREEDOM_LOGIN = 'broker-login';
    store.env.FREEDOM_PASSWORD = 'broker-password';

    await expect(store.getFreedomTradeNetSession()).rejects.toMatchObject({
      status: 423,
      diagnostics: {
        phase: 'login_blocked',
        retryWindowSource: 'not_provided'
      }
    });

    const storedCooldown = await store.ctx.storage.get('freedom:tradenet-login-cooldown:v1');
    expect(storedCooldown).toEqual({ kind: 'login_blocked', until: null });

    const restartedStore = new BrokerStreamDO({ storage: store.ctx.storage }, {
      PORTFOLIO_KV: { get: async () => null },
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    await expect(restartedStore.getFreedomTradeNetSession()).rejects.toMatchObject({
      status: 423,
      diagnostics: {
        phase: 'login_blocked_cooldown',
        retryWindowSource: 'not_provided'
      }
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails closed on a malformed upstream portfolio event without publishing or retaining it', () => {
    const store = makeStore();
    const upstream = { close: vi.fn() };
    store.freedomAccountUpstream = upstream;
    store.freedomAccountUpstreamReady = true;
    store.getFreedomAccountClients = () => [];
    const previous = { type: 'portfolio', data: { lastKnownGood: true }, receivedAt: 100 };
    store.freedomAccountLastByEvent.set('portfolio', previous);
    const status = vi.spyOn(store, 'broadcastFreedomAccountStatus').mockImplementation(() => {});

    expect(() => store.processFreedomAccountEvent('portfolio', {
      loaded: true,
      acc: [{ curr: 'USD', currval: 1.25 }],
      pos: []
    })).not.toThrow();

    expect(store.freedomAccountLastByEvent.get('portfolio')).toBe(previous);
    expect(status).toHaveBeenCalledWith('reconnecting');
    expect(upstream.close).toHaveBeenCalledWith(1000, 'Invalid TradeNet account snapshot');
    expect(store.freedomAccountUpstream).toBeNull();
  });

  it('accepts a valid empty account and positions snapshot', () => {
    const store = makeStore();
    expect(store.sanitizeFreedomPortfolioStreamPayload({
      loaded: true, acc: [], pos: []
    })).toEqual({ data: { result: { ps: { loaded: true, acc: [], pos: [] } } } });
  });

  it('preserves negative q and documented position margin/instrument fields', () => {
    const store = makeStore();
    const result = store.sanitizeFreedomPortfolioStreamPayload({
      loaded: true, acc: [],
      pos: [{
        i: 'TSLA.US', q: -3, curr: 'USD', instr_id: 'instrument-2',
        issue_nb: 'US88160R1014', t: 'stock', k: 'equity', go: 120, vm: -12
      }]
    });
    expect(result.data.result.ps.pos[0]).toMatchObject({
      i: 'TSLA.US', q: -3, instr_id: 'instrument-2',
      issue_nb: 'US88160R1014', t: 'stock', k: 'equity', go: 120, vm: -12
    });
  });

  it.each([
    ['missing quantity', { loaded: true, acc: [], pos: [{ i: 'AAPL.US', curr: 'USD' }] }],
    ['malformed quantity', { loaded: true, acc: [], pos: [{ i: 'AAPL.US', curr: 'USD', q: true }] }],
    ['missing ticker', { loaded: true, acc: [], pos: [{ curr: 'USD', q: 3 }] }]
  ])('rejects %s rather than treating it as an empty or zero position', (_label, payload) => {
    const store = makeStore();
    expect(() => store.sanitizeFreedomPortfolioStreamPayload(payload)).toThrow();
  });

  it('returns null for an unloaded or incomplete stream envelope', () => {
    const store = makeStore();
    expect(store.sanitizeFreedomPortfolioStreamPayload({ loaded: false, acc: [], pos: [] })).toBeNull();
    expect(store.sanitizeFreedomPortfolioStreamPayload({ loaded: true, acc: [] })).toBeNull();
  });

  it('preserves unclassified-currency rows as minimal markers for partial client-side validation', () => {
    const store = makeStore();
    const result = store.sanitizeFreedomPortfolioStreamPayload({
      loaded: true,
      acc: [
        { curr: 'USD', s: '100' },
        { s: '500', private_account: 'must-not-forward' },
        { curr: 'EUR', s: '250' },
        null
      ],
      pos: [
        { curr: 'USD', i: 'AAPL.US', q: 2 },
        { i: 'MSFT.US', q: 3, private_account: 'must-not-forward' },
        { curr: 'EUR', i: 'SAP', q: 4 }
      ]
    });

    expect(result).toEqual({
      data: { result: { ps: {
        loaded: true,
        acc: [{ curr: 'USD', s: 100, currval: null, forecast_in: null, forecast_out: null, t2_in: null, t2_out: null }, { curr: '' }, { curr: '' }],
        pos: [{ i: 'AAPL.US', name: 'AAPL.US', q: 2, curr: 'USD', mkt_price: null, market_value: null,
          bal_price_a: null, profit_close: null, acc_pos_id: null, instr_id: null, issue_nb: null,
          t: null, k: null, go: null, vm: null }, { curr: '' }]
      } } }
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('must-not-forward');
    expect(serialized).not.toContain('EUR');
    expect(serialized).not.toContain('SAP');
  });
});

describe('PortfolioStateDO optimistic concurrency', () => {
  function makeDurableObject(legacyPayload = null, envOverrides = {}) {
    const values = new Map();
    const storage = {
      get: async (key) => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async (key) => values.delete(key),
      list: async ({ prefix = "", startAfter, limit = 1000 } = {}) => {
        const entries = [...values.entries()].filter(([key]) => key.startsWith(prefix) && (!startAfter || key > startAfter)).sort(([a], [b]) => a.localeCompare(b)).slice(0, limit);
        return new Map(entries);
      },
      transaction: async (callback) => callback({
        get: async (key) => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async (key) => values.delete(key)
      })
    };
    const ctx = { storage };
    const env = {
      PORTFOLIO_KV: { get: async (key) => key === 'portfolio_state' ? legacyPayload : null },
      ...envOverrides
    };
    const store = new PortfolioStateDO(ctx, env);
    store.resolveSession = async () => ({ user: { id: 'storage-test-admin', role: 'admin' } });
    return store;
  }

  function makeAuthenticatedDigestWorker(role = 'admin') {
    const store = makeDurableObject(null, { MARGIN_DIGEST_ENCRYPTION_REQUIRED: 'true' });
    const stateStub = {
      fetch: vi.fn(async (request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'digest-test-user', role } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return store.fetch(request);
      })
    };
    const namespace = {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => stateStub)
    };
    return {
      store,
      stateStub,
      namespace,
      env: { PORTFOLIO_STATE_DO: namespace }
    };
  }

  it('enforces encrypted digest writes through the authenticated Worker route and preserves read revisions', async () => {
    const { store, stateStub, namespace, env } = makeAuthenticatedDigestWorker();
    const adminHeaders = { 'X-App-Auth': 'admin-session' };
    const post = (body, revision) => worker.fetch(new Request('https://worker.test/api/margin-digest', {
      method: 'POST',
      headers: {
        ...adminHeaders,
        'Content-Type': 'application/json',
        'If-Match': `"${revision}"`
      },
      body: JSON.stringify(body)
    }), env);

    const plaintext = await post({
      key: 'portfolio',
      title: 'Legacy portfolio review',
      analysis: 'must never be accepted',
      articles: [],
      syncedAt: '2026-11-17T00:00:00.000Z'
    }, 0);
    expect(plaintext.status).toBe(400);
    await expect(plaintext.json()).resolves.toMatchObject({
      error: 'Margin digest encryption is required.'
    });

    const envelope = {
      key: 'portfolio',
      encryptedPayload: 'aesgcm:v2:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA'
    };
    const encryptedWrite = await post(envelope, 0);
    expect(encryptedWrite.status).toBe(200);
    expect(encryptedWrite.headers.get('ETag')).toBe('"1"');

    const read = await worker.fetch(new Request(
      'https://worker.test/api/margin-digest?key=portfolio',
      { headers: adminHeaders }
    ), env);
    expect(read.status).toBe(200);
    expect(read.headers.get('ETag')).toBe('"1"');
    await expect(read.json()).resolves.toEqual(envelope);

    const staleWrite = await post({
      key: 'portfolio',
      encryptedPayload: 'aesgcm:v2:BBBBBBBBBBBBBBBB:BBBBBBBBBBBBBBBBBBBBBBBB'
    }, 0);
    expect(staleWrite.status).toBe(409);
    expect(staleWrite.headers.get('ETag')).toBe('"1"');

    const latest = await store.fetch(new Request('https://worker.test/api/margin-digest?key=portfolio'));
    await expect(latest.json()).resolves.toEqual(envelope);
    expect(namespace.idFromName).toHaveBeenCalledWith('portfolio_state');
    expect(stateStub.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/auth/verify',
      '/api/margin-digest',
      '/api/auth/verify',
      '/api/margin-digest',
      '/api/auth/verify',
      '/api/margin-digest',
      '/api/auth/verify',
      '/api/margin-digest'
    ]);
  });

  it('keeps Margin Intelligence digest reads administrator-only at the public Worker boundary', async () => {
    const { stateStub, env } = makeAuthenticatedDigestWorker('guest');

    const unauthenticated = await worker.fetch(new Request(
      'https://worker.test/api/margin-digest?key=portfolio'
    ), env);
    expect(unauthenticated.status).toBe(401);

    const guest = await worker.fetch(new Request(
      'https://worker.test/api/margin-digest?key=portfolio',
      { headers: { 'X-App-Auth': 'guest-session' } }
    ), env);
    expect(guest.status).toBe(403);
    expect(stateStub.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/auth/verify'
    ]);
  });

  it('preserves encrypted cloud snapshot revisions, idempotency conflicts and superseded retries through the authenticated Worker route', async () => {
    const { store, stateStub, namespace, env } = makeAuthenticatedDigestWorker();
    const snapshot = { encryptedPayload: 'encrypted-cloud-snapshot-fixture' };
    const newerSnapshot = { encryptedPayload: 'encrypted-cloud-snapshot-newer-fixture' };
    const write = (idempotencyKey, body = snapshot, revision = 0) => worker.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: {
        'X-App-Auth': 'admin-session',
        'Content-Type': 'application/json',
        'If-Match': `"${revision}"`,
        'Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify(body)
    }), env);

    const first = await write('worker-cloud-snapshot-retry-0001');
    expect(first.status).toBe(200);
    expect(first.headers.get('ETag')).toBe('"1"');
    await expect(first.json()).resolves.toMatchObject({ success: true, revision: 1 });

    const retry = await write('worker-cloud-snapshot-retry-0001');
    expect(retry.status).toBe(200);
    expect(retry.headers.get('ETag')).toBe('"1"');
    expect(retry.headers.get('Idempotency-Replayed')).toBe('true');
    await expect(retry.json()).resolves.toMatchObject({
      success: true,
      revision: 1,
      committedRevision: 1,
      replayed: true
    });

    const keyReuse = await write('worker-cloud-snapshot-retry-0001', {
      encryptedPayload: 'different-payload-must-not-reuse-key'
    }, 1);
    expect(keyReuse.status).toBe(409);
    expect(keyReuse.headers.get('ETag')).toBe('"1"');
    await expect(keyReuse.json()).resolves.toMatchObject({
      conflict: true,
      idempotencyConflict: true,
      currentRevision: 1
    });

    const stale = await write('worker-cloud-snapshot-stale-0001', snapshot, 0);
    expect(stale.status).toBe(409);
    expect(stale.headers.get('ETag')).toBe('"1"');

    const newer = await write('worker-cloud-snapshot-newer-0001', newerSnapshot, 1);
    expect(newer.status).toBe(200);
    expect(newer.headers.get('ETag')).toBe('"2"');
    await expect(newer.json()).resolves.toMatchObject({ success: true, revision: 2 });

    const delayedRetry = await write('worker-cloud-snapshot-retry-0001');
    expect(delayedRetry.status).toBe(409);
    expect(delayedRetry.headers.get('ETag')).toBe('"2"');
    await expect(delayedRetry.json()).resolves.toMatchObject({
      conflict: true,
      idempotencySuperseded: true,
      currentRevision: 2
    });

    const read = await worker.fetch(new Request('https://worker.test/api/state', {
      headers: { 'X-App-Auth': 'admin-session' }
    }), env);
    expect(read.status).toBe(200);
    expect(read.headers.get('ETag')).toBe('"2"');
    await expect(read.json()).resolves.toEqual(newerSnapshot);

    const receipts = await store.ctx.storage.get('cloud-write-idempotency:record');
    expect(receipts).toHaveLength(2);
    expect(receipts.map(receipt => receipt.key)).toEqual([
      'worker-cloud-snapshot-retry-0001',
      'worker-cloud-snapshot-newer-0001'
    ]);
    expect(JSON.stringify(receipts)).not.toContain(snapshot.encryptedPayload);
    expect(JSON.stringify(receipts)).not.toContain(newerSnapshot.encryptedPayload);
    expect(namespace.idFromName).toHaveBeenCalledWith('portfolio_state');
    expect(stateStub.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual(
      Array.from({ length: 7 }, () => ['/api/auth/verify', '/api/state']).flat()
    );
  });

  it('allows only authenticated administrators to read cloud-record revision metadata', async () => {
    const { store, stateStub, env } = makeAuthenticatedDigestWorker();
    const missing = await worker.fetch(new Request('https://worker.test/api/history', {
      method: 'HEAD',
      headers: { 'X-App-Auth': 'admin-session' }
    }), env);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('ETag')).toBe('"0"');
    expect(await missing.text()).toBe('');

    const write = await store.fetch(new Request('https://worker.test/api/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ encryptedPayload: 'encrypted-history-fixture' })
    }));
    expect(write.status).toBe(200);

    const current = await worker.fetch(new Request('https://worker.test/api/history', {
      method: 'HEAD',
      headers: { 'X-App-Auth': 'admin-session' }
    }), env);
    expect(current.status).toBe(200);
    expect(current.headers.get('ETag')).toBe('"1"');
    expect(current.headers.get('Cache-Control')).toBe('no-store');
    expect(await current.text()).toBe('');
    expect(stateStub.fetch.mock.calls.slice(-2).map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/auth/verify',
      '/api/history'
    ]);

    // The portfolio snapshot uses the same metadata-only contract. A missing
    // record is a confirmed empty baseline only at revision zero.
    const stateMissing = await worker.fetch(new Request('https://worker.test/api/state', {
      method: 'HEAD',
      headers: { 'X-App-Auth': 'admin-session' }
    }), env);
    expect(stateMissing.status).toBe(404);
    expect(stateMissing.headers.get('ETag')).toBe('"0"');
    expect(stateMissing.headers.get('Cache-Control')).toBe('no-store');
    expect(await stateMissing.text()).toBe('');

    const stateWrite = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ encryptedPayload: 'encrypted-state-fixture' })
    }));
    expect(stateWrite.status).toBe(200);

    const stateCurrent = await worker.fetch(new Request('https://worker.test/api/state', {
      method: 'HEAD',
      headers: { 'X-App-Auth': 'admin-session' }
    }), env);
    expect(stateCurrent.status).toBe(200);
    expect(stateCurrent.headers.get('ETag')).toBe('"1"');
    expect(stateCurrent.headers.get('Cache-Control')).toBe('no-store');
    expect(await stateCurrent.text()).toBe('');
    expect(stateStub.fetch.mock.calls.slice(-2).map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/auth/verify',
      '/api/state'
    ]);

    // Neither record's metadata probe bypasses authentication or guest role checks.
    for (const path of ['/api/history', '/api/state']) {
      const unauthenticated = await worker.fetch(new Request('https://worker.test' + path, {
        method: 'HEAD'
      }), env);
      expect(unauthenticated.status).toBe(401);

      const guest = makeAuthenticatedDigestWorker('guest');
      const denied = await worker.fetch(new Request('https://worker.test' + path, {
        method: 'HEAD',
        headers: { 'X-App-Auth': 'guest-session' }
      }), guest.env);
      expect(denied.status).toBe(403);
    }
  });

  it('rejects unauthenticated and guest cloud snapshot writes at the public Worker boundary', async () => {
    const { stateStub, env } = makeAuthenticatedDigestWorker('guest');
    const body = JSON.stringify({ encryptedPayload: 'must-not-be-written' });
    const headers = {
      'Content-Type': 'application/json',
      'If-Match': '"0"',
      'Idempotency-Key': 'guest-cloud-snapshot-0001'
    };

    const unauthenticated = await worker.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers,
      body
    }), env);
    expect(unauthenticated.status).toBe(401);

    const guest = await worker.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { ...headers, 'X-App-Auth': 'guest-session' },
      body
    }), env);
    expect(guest.status).toBe(403);
    await expect(guest.json()).resolves.toMatchObject({
      error: 'Guest accounts have read-only access.'
    });
    // The unauthenticated request is rejected before session lookup; only
    // the authenticated guest request reaches the auth verification route.
    expect(stateStub.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/auth/verify'
    ]);
  });

  it('requires valid cloud write preconditions and idempotency keys at the public Worker boundary', async () => {
    const { store, stateStub, env } = makeAuthenticatedDigestWorker();
    const post = (headers) => worker.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: {
        'X-App-Auth': 'admin-session',
        'Content-Type': 'application/json',
        ...headers
      },
      body: JSON.stringify({ encryptedPayload: 'encrypted-cloud-precondition-fixture' })
    }), env);

    const missingRevision = await post({});
    expect(missingRevision.status).toBe(428);
    await expect(missingRevision.json()).resolves.toMatchObject({
      error: 'If-Match revision is required for cloud writes.'
    });

    const invalidRevision = await post({ 'If-Match': 'not-a-revision' });
    expect(invalidRevision.status).toBe(400);
    await expect(invalidRevision.json()).resolves.toMatchObject({
      error: 'Invalid If-Match revision.'
    });

    const invalidIdempotencyKey = await post({
      'If-Match': '"0"',
      'Idempotency-Key': 'contains spaces'
    });
    expect(invalidIdempotencyKey.status).toBe(400);
    await expect(invalidIdempotencyKey.json()).resolves.toMatchObject({
      error: 'Invalid Idempotency-Key header.'
    });

    // The Worker authenticates each request and forwards it to the Durable
    // Object, where precondition validation rejects it before persistence.
    expect(stateStub.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual(
      Array.from({ length: 3 }, () => ['/api/auth/verify', '/api/state']).flat()
    );
    expect(await store.ctx.storage.get('record')).toBeUndefined();
    expect(await store.ctx.storage.get('cloud-write-idempotency:record')).toBeUndefined();
  });

  it('serves a metadata-only HEAD for encrypted cloud history without reading chunk payloads', async () => {
    const values = new Map([
      ['historyRecord', {
        format: 'cloud-record-chunks-v1',
        revision: 1,
        chunkCount: 1,
        byteLength: 1,
        sha256: '0'.repeat(64)
      }],
      ['historyRecord:chunk:1:0', 'corrupt-chunk']
    ]);
    const storage = {
      get: vi.fn(async key => values.get(key)),
      put: vi.fn(async (key, value) => values.set(key, value)),
      delete: vi.fn(async key => values.delete(key)),
      transaction: vi.fn(async callback => callback({
        get: async key => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async key => values.delete(key)
      }))
    };
    const store = new PortfolioStateDO({ storage }, {});
    store.resolveSession = async () => ({ user: { id: 'storage-test-admin', role: 'admin' } });

    // The manifest is readable, but a full read would fail closed on its
    // corrupt chunk. HEAD must not load, decode, or checksum that payload.
    const head = await store.fetch(new Request('https://worker.test/api/history', { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(head.headers.get('ETag')).toBe('"1"');
    expect(head.headers.get('Cache-Control')).toBe('no-store');
    expect(await head.text()).toBe('');

    const fullRead = await store.fetch(new Request('https://worker.test/api/history'));
    expect(fullRead.status).toBe(503);
  });

  it('serves a metadata-only HEAD for encrypted portfolio state without reading chunk payloads', async () => {
    const values = new Map([
      ['record', {
        format: 'cloud-record-chunks-v1',
        revision: 1,
        chunkCount: 1,
        byteLength: 1,
        sha256: '0'.repeat(64)
      }],
      ['record:chunk:1:0', 'corrupt-chunk']
    ]);
    const storage = {
      get: vi.fn(async key => values.get(key)),
      put: vi.fn(async (key, value) => values.set(key, value)),
      delete: vi.fn(async key => values.delete(key)),
      transaction: vi.fn(async callback => callback({
        get: async key => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async key => values.delete(key)
      }))
    };
    const store = new PortfolioStateDO({ storage }, {});
    store.resolveSession = async () => ({ user: { id: 'storage-test-admin', role: 'admin' } });

    const head = await store.fetch(new Request('https://worker.test/api/state', { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(head.headers.get('ETag')).toBe('"1"');
    expect(head.headers.get('Cache-Control')).toBe('no-store');
    expect(await head.text()).toBe('');
    // The first read checks the one-time migration marker; the record reads
    // initialize the DO and return only the manifest, never its corrupt chunk.
    expect(storage.get.mock.calls.map(([key]) => key)).toEqual([
      'migration:market-depth-session-cleanup',
      'record',
      'record'
    ]);

    // A regular GET still validates the complete encrypted record and fails
    // closed when a chunk is corrupt; HEAD never claims that payload is valid.
    const fullRead = await store.fetch(new Request('https://worker.test/api/state'));
    expect(fullRead.status).toBe(503);
  });

  it('marks empty, current, and stale cloud-state reads as non-cacheable', async () => {
    const store = makeDurableObject();

    const missing = await store.fetch(new Request('https://worker.test/api/state'));
    expect(missing.status).toBe(404);
    expect(missing.headers.get('Cache-Control')).toBe('no-store');

    const firstWrite = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ encryptedPayload: 'first' })
    }));
    expect(firstWrite.status).toBe(200);

    const staleWrite = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ encryptedPayload: 'stale' })
    }));
    expect(staleWrite.status).toBe(409);
    expect(staleWrite.headers.get('Cache-Control')).toBe('no-store');

    const latest = await store.fetch(new Request('https://worker.test/api/state'));
    expect(latest.status).toBe(200);
    expect(latest.headers.get('Cache-Control')).toBe('no-store');
    expect(latest.headers.get('ETag')).toBe('"1"');
  });

  it('accepts a write at the current revision and rejects a stale write', async () => {
    const store = makeDurableObject();
    const firstWrite = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ encryptedPayload: 'first' })
    }));
    expect(firstWrite.status).toBe(200);
    expect(firstWrite.headers.get('ETag')).toBe('"1"');

    const staleWrite = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ encryptedPayload: 'stale' })
    }));
    expect(staleWrite.status).toBe(409);
    expect(staleWrite.headers.get('ETag')).toBe('"1"');

    const latest = await store.fetch(new Request('https://worker.test/api/state'));
    expect(await latest.json()).toEqual({ encryptedPayload: 'first' });
    expect(latest.headers.get('ETag')).toBe('"1"');
  });

  it('replays an identical cloud write after an ambiguous response without incrementing the revision twice', async () => {
    const store = makeDurableObject();
    const headers = {
      'Content-Type': 'application/json',
      'If-Match': '"0"',
      'Idempotency-Key': 'cloud-write-retry-0001'
    };
    const body = JSON.stringify({ encryptedPayload: 'stable-encrypted-snapshot' });

    const first = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST', headers, body
    }));
    expect(first.status).toBe(200);
    expect(first.headers.get('ETag')).toBe('"1"');

    const retry = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST', headers, body
    }));
    expect(retry.status).toBe(200);
    expect(retry.headers.get('ETag')).toBe('"1"');
    expect(retry.headers.get('Idempotency-Replayed')).toBe('true');
    expect(await retry.json()).toMatchObject({
      success: true, revision: 1, committedRevision: 1, replayed: true
    });

    const receipts = await store.ctx.storage.get('cloud-write-idempotency:record');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ key: 'cloud-write-retry-0001', revision: 1 });
    expect(JSON.stringify(receipts)).not.toContain('stable-encrypted-snapshot');
    const latest = await store.fetch(new Request('https://worker.test/api/state'));
    expect(await latest.json()).toEqual({ encryptedPayload: 'stable-encrypted-snapshot' });
    expect(latest.headers.get('ETag')).toBe('"1"');
  });

  it('rejects reuse of an idempotency key for a different payload without changing the snapshot', async () => {
    const store = makeDurableObject();
    const first = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"', 'Idempotency-Key': 'cloud-write-conflict-0001' },
      body: JSON.stringify({ encryptedPayload: 'first' })
    }));
    expect(first.status).toBe(200);

    const conflictingRetry = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"1"', 'Idempotency-Key': 'cloud-write-conflict-0001' },
      body: JSON.stringify({ encryptedPayload: 'different' })
    }));
    expect(conflictingRetry.status).toBe(409);
    expect(await conflictingRetry.json()).toMatchObject({ conflict: true, idempotencyConflict: true });

    const latest = await store.fetch(new Request('https://worker.test/api/state'));
    expect(await latest.json()).toEqual({ encryptedPayload: 'first' });
    expect(latest.headers.get('ETag')).toBe('"1"');
  });

  it('does not acknowledge an old retry after a newer device has superseded its snapshot', async () => {
    const store = makeDurableObject();
    const originalHeaders = {
      'Content-Type': 'application/json',
      'If-Match': '"0"',
      'Idempotency-Key': 'cloud-write-old-0001'
    };
    const originalBody = JSON.stringify({ encryptedPayload: 'older-snapshot' });
    const first = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST', headers: originalHeaders, body: originalBody
    }));
    expect(first.status).toBe(200);

    const newer = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"1"', 'Idempotency-Key': 'cloud-write-new-0001' },
      body: JSON.stringify({ encryptedPayload: 'newer-snapshot' })
    }));
    expect(newer.status).toBe(200);

    const delayedRetry = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST', headers: originalHeaders, body: originalBody
    }));
    expect(delayedRetry.status).toBe(409);
    expect(await delayedRetry.json()).toMatchObject({
      conflict: true, idempotencySuperseded: true, currentRevision: 2
    });
    const latest = await store.fetch(new Request('https://worker.test/api/state'));
    expect(await latest.json()).toEqual({ encryptedPayload: 'newer-snapshot' });
    expect(latest.headers.get('ETag')).toBe('"2"');
  });

  it('validates idempotency keys and keeps legacy writes without the optional header compatible', async () => {
    const store = makeDurableObject();
    const invalid = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"', 'Idempotency-Key': 'contains spaces' },
      body: JSON.stringify({ encryptedPayload: 'invalid-key' })
    }));
    expect(invalid.status).toBe(400);

    const legacy = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ encryptedPayload: 'legacy-client' })
    }));
    expect(legacy.status).toBe(200);
    expect(legacy.headers.get('ETag')).toBe('"1"');
    expect(await store.ctx.storage.get('cloud-write-idempotency:record')).toBeUndefined();
  });

  it('allows only one of two simultaneous writes using the same revision', async () => {
    const values = new Map();
    let transactionQueue = Promise.resolve();
    const storage = {
      get: async (key) => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async (key) => values.delete(key),
      transaction: (callback) => {
        const transaction = transactionQueue.then(() => callback({
          get: async (key) => values.get(key),
          put: async (key, value) => values.set(key, value),
          delete: async (key) => values.delete(key)
        }));
        transactionQueue = transaction.then(() => undefined, () => undefined);
        return transaction;
      }
    };
    const store = new PortfolioStateDO({ storage }, {});
    store.resolveSession = async () => ({ user: { id: 'storage-test-admin', role: 'admin' } });
    const write = (encryptedPayload) => store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ encryptedPayload })
    }));

    const responses = await Promise.all([write('first'), write('second')]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const latest = await store.fetch(new Request('https://worker.test/api/state'));
    expect(latest.headers.get('ETag')).toBe('"1"');
    expect(['first', 'second']).toContain((await latest.json()).encryptedPayload);
  });


  it('replays simultaneous same-key cloud writes as one committed revision and one receipt', async () => {
    const values = new Map();
    let transactionQueue = Promise.resolve();
    const storage = {
      get: async (key) => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async (key) => values.delete(key),
      transaction: (callback) => {
        const transaction = transactionQueue.then(() => callback({
          get: async (key) => values.get(key),
          put: async (key, value) => values.set(key, value),
          delete: async (key) => values.delete(key)
        }));
        transactionQueue = transaction.then(() => undefined, () => undefined);
        return transaction;
      }
    };
    const store = new PortfolioStateDO({ storage }, {});
    store.resolveSession = async () => ({ user: { id: 'storage-test-admin', role: 'admin' } });
    const body = JSON.stringify({ encryptedPayload: 'same-tab-retry-snapshot' });
    const write = () => store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': '"0"',
        'Idempotency-Key': 'cloud-write-concurrent-replay-0001'
      },
      body
    }));

    const responses = await Promise.all([write(), write()]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(responses.map((response) => response.headers.get('ETag'))).toEqual(['"1"', '"1"']);
    expect(responses.filter((response) => response.headers.get('Idempotency-Replayed') === 'true')).toHaveLength(1);
    const responseBodies = await Promise.all(responses.map((response) => response.json()));
    expect(responseBodies).toEqual(expect.arrayContaining([
      { success: true, revision: 1 },
      { success: true, revision: 1, committedRevision: 1, replayed: true }
    ]));

    const receipts = values.get('cloud-write-idempotency:record');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      key: 'cloud-write-concurrent-replay-0001',
      revision: 1
    });
    expect(JSON.stringify(receipts)).not.toContain('same-tab-retry-snapshot');

    const latest = await store.fetch(new Request('https://worker.test/api/state'));
    expect(await latest.json()).toEqual({ encryptedPayload: 'same-tab-retry-snapshot' });
    expect(latest.headers.get('ETag')).toBe('"1"');
  });

  it('stores margin digests as ciphertext-only envelopes and preserves per-key revisions', async () => {
    const store = makeDurableObject();
    const envelope = {
      key: 'position:GOOGL',
      encryptedPayload: 'aesgcm:v2:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA'
    };
    const write = await store.fetch(new Request('https://worker.test/api/margin-digest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify(envelope)
    }));
    expect(write.status).toBe(200);
    expect(write.headers.get('ETag')).toBe('"1"');

    const stored = await store.ctx.storage.get('marginDigestRecord:position:GOOGL');
    expect(stored.payload).toBe(JSON.stringify(envelope));
    expect(stored.payload).not.toContain('analysis');
    expect(stored.payload).not.toContain('GOOGL · Position Review');

    const read = await store.fetch(new Request('https://worker.test/api/margin-digest?key=position%3AGOOGL'));
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(envelope);
    expect(read.headers.get('ETag')).toBe('"1"');

    const missing = await store.fetch(new Request('https://worker.test/api/margin-digest?key=portfolio'));
    expect(missing.status).toBe(404);
  });

  it('replays an identical idempotent write for a keyed encrypted cloud record', async () => {
    const store = makeDurableObject();
    const envelope = {
      key: 'portfolio',
      encryptedPayload: 'aesgcm:v2:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA'
    };
    const headers = {
      'Content-Type': 'application/json',
      'If-Match': '"0"',
      'Idempotency-Key': 'cloud-margin-digest-retry-0001'
    };
    const body = JSON.stringify(envelope);

    const first = await store.fetch(new Request('https://worker.test/api/margin-digest', {
      method: 'POST', headers, body
    }));
    expect(first.status).toBe(200);
    expect(first.headers.get('ETag')).toBe('"1"');

    const retry = await store.fetch(new Request('https://worker.test/api/margin-digest', {
      method: 'POST', headers, body
    }));
    expect(retry.status).toBe(200);
    expect(retry.headers.get('ETag')).toBe('"1"');
    expect(retry.headers.get('Idempotency-Replayed')).toBe('true');
    expect(await retry.json()).toMatchObject({
      success: true, revision: 1, committedRevision: 1, replayed: true
    });

    const receipts = await store.ctx.storage.get('cloud-write-idempotency:marginDigestRecord:portfolio');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ key: 'cloud-margin-digest-retry-0001', revision: 1 });
    expect(JSON.stringify(receipts)).not.toContain(envelope.encryptedPayload);

    const latest = await store.fetch(new Request('https://worker.test/api/margin-digest?key=portfolio'));
    expect(latest.status).toBe(200);
    expect(await latest.json()).toEqual(envelope);
    expect(latest.headers.get('ETag')).toBe('"1"');
  });

  it('keeps legacy plaintext digest reads and writes available during the compatibility window', async () => {
    const store = makeDurableObject();
    const legacyDigest = {
      key: 'portfolio',
      title: 'Portfolio Review',
      scope: 'portfolio',
      analysis: 'legacy readable review',
      articles: [],
      syncedAt: '2026-10-28T05:00:00.000Z'
    };
    const write = await store.fetch(new Request('https://worker.test/api/margin-digest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify(legacyDigest)
    }));
    expect(write.status).toBe(200);
    const read = await store.fetch(new Request('https://worker.test/api/margin-digest?key=portfolio'));
    expect(await read.json()).toEqual(legacyDigest);
  });

  it('rejects plaintext writes and extra plaintext fields when encrypted digests are required', async () => {
    const store = makeDurableObject(null, { MARGIN_DIGEST_ENCRYPTION_REQUIRED: 'true' });
    const legacyDigest = {
      key: 'portfolio',
      title: 'Portfolio Review',
      scope: 'portfolio',
      analysis: 'must not be stored',
      articles: [],
      syncedAt: '2026-10-28T05:00:00.000Z'
    };
    const retainedLegacyDigest = { ...legacyDigest, key: 'position:GOOGL' };
    await store.ctx.storage.put('marginDigestRecord:position:GOOGL', {
      payload: JSON.stringify(retainedLegacyDigest),
      revision: 7
    });
    const legacyRead = await store.fetch(new Request(
      'https://worker.test/api/margin-digest?key=position%3AGOOGL'
    ));
    expect(legacyRead.status).toBe(200);
    await expect(legacyRead.json()).resolves.toEqual(retainedLegacyDigest);

    const plaintextWrite = await store.fetch(new Request('https://worker.test/api/margin-digest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify(legacyDigest)
    }));
    expect(plaintextWrite.status).toBe(400);

    const validEnvelope = {
      key: 'portfolio',
      encryptedPayload: 'aesgcm:v2:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA'
    };
    const encryptedWrite = await store.fetch(new Request('https://worker.test/api/margin-digest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify(validEnvelope)
    }));
    expect(encryptedWrite.status).toBe(200);

    const mixedPayloadWrite = await store.fetch(new Request('https://worker.test/api/margin-digest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"1"' },
      body: JSON.stringify({ ...validEnvelope, analysis: 'plaintext leak' })
    }));
    expect(mixedPayloadWrite.status).toBe(400);
  });

  it('rejects invalid margin digest keys, malformed encrypted envelopes, and stale writes', async () => {
    const store = makeDurableObject();
    const invalid = await store.fetch(new Request('https://worker.test/api/margin-digest?key=bad%2Fkey'));
    expect(invalid.status).toBe(400);

    const malformed = await store.fetch(new Request('https://worker.test/api/margin-digest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ key: 'portfolio', encryptedPayload: 'aesgcm:v2:bad-envelope' })
    }));
    expect(malformed.status).toBe(400);

    const envelope = { key: 'portfolio', encryptedPayload: 'aesgcm:v2:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA' };
    const first = await store.fetch(new Request('https://worker.test/api/margin-digest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify(envelope)
    }));
    expect(first.status).toBe(200);
    const stale = await store.fetch(new Request('https://worker.test/api/margin-digest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify(envelope)
    }));
    expect(stale.status).toBe(409);
  });


  it("inventories Margin Intelligence digest formats without returning digest contents", async () => {
    const store = makeDurableObject(null, { MARGIN_DIGEST_ENCRYPTION_REQUIRED: "false" });
    await store.ctx.storage.put("auth:cloud-encryption-key", "test-workspace-key");
    const plaintext = {
      key: "position:GOOGL", analysis: "private analysis text", articles: [],
      syncedAt: "2026-11-06T00:00:00.000Z"
    };
    await store.ctx.storage.put("marginDigestRecord:position:GOOGL", {
      payload: JSON.stringify(plaintext), revision: 3
    });
    const validEncryptedPayload = await encryptMarginDigestFixture({
      key: "portfolio", analysis: "private encrypted analysis", articles: [],
      syncedAt: "2026-11-06T00:00:00.000Z"
    }, "test-workspace-key");
    await store.ctx.storage.put("marginDigestRecord:portfolio", {
      payload: JSON.stringify({ key: "portfolio", encryptedPayload: validEncryptedPayload }),
      revision: 4
    });
    const tamperedPayload = tamperAesGcmV2Tag(await encryptMarginDigestFixture({
      key: "position:AMD", analysis: "tampered encrypted analysis", articles: [],
      syncedAt: "2026-11-06T00:00:00.000Z"
    }, "test-workspace-key"));
    await store.ctx.storage.put("marginDigestRecord:position:AMD", {
      payload: JSON.stringify({ key: "position:AMD", encryptedPayload: tamperedPayload }),
      revision: 1
    });
    await store.ctx.storage.put("marginDigestRecord:position:MSFT", {
      payload: "{malformed", revision: 1
    });
    await store.ctx.storage.put("marginDigestRecord:position:TSLA", {
      payload: JSON.stringify({ key: "position:TSLA", encryptedPayload: "aesgcm:v2:bad-envelope" }),
      revision: 1
    });
    await store.ctx.storage.put("marginDigestRecord:position:NVDA", {
      payload: JSON.stringify({ key: "position:NVDA", encryptedPayload: "aesgcm:v2:AAAAAAAAAAAAAAAA:!!!!!!!!!!!!!!!!!!!!!!!!" }),
      revision: 1
    });
    store.resolveSession = async () => ({ user: { id: "admin-1", role: "admin" } });

    const response = await store.fetch(new Request("https://store.test/api/margin-digest-migration"));
    expect(response.status).toBe(200);
    const inventory = await response.json();
    expect(inventory).toMatchObject({
      totalRecords: 6, plaintextRecords: 1, encryptedV2Records: 1,
      legacyEncryptedRecords: 0, unreadableRecords: 4, migrationReady: false
    });
    expect(JSON.stringify(inventory)).not.toContain("private analysis text");
    expect(JSON.stringify(inventory)).not.toContain("GOOGL");
  });

  it("migrates plaintext digest records to AES-GCM v2 with a revision-guarded update", async () => {
    const store = makeDurableObject(null, { MARGIN_DIGEST_ENCRYPTION_REQUIRED: "false" });
    await store.ctx.storage.put("auth:cloud-encryption-key", "test-workspace-key");
    const digest = {
      key: "position:GOOGL", analysis: "private analysis text",
      articles: [{ headline: "private headline" }],
      syncedAt: "2026-11-06T00:00:00.000Z"
    };
    await store.ctx.storage.put("marginDigestRecord:position:GOOGL", {
      payload: JSON.stringify(digest), revision: 7
    });
    store.resolveSession = async () => ({ user: { id: "admin-1", role: "admin" } });

    const response = await store.fetch(new Request("https://store.test/api/margin-digest-migration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: 10 })
    }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      scanned: 1, migrated: 1, alreadyEncrypted: 0, unreadable: 0, conflicts: 0, done: true
    });

    const stored = await store.ctx.storage.get("marginDigestRecord:position:GOOGL");
    expect(stored.revision).toBe(8);
    const envelope = JSON.parse(stored.payload);
    expect(Object.keys(envelope).sort()).toEqual(["encryptedPayload", "key"]);
    expect(envelope.encryptedPayload).toMatch(/^aesgcm:v2:/);
    expect(stored.payload).not.toContain("private analysis text");
    expect(stored.payload).not.toContain("private headline");

    const repeated = await store.fetch(new Request("https://store.test/api/margin-digest-migration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: 10 })
    }));
    await expect(repeated.json()).resolves.toMatchObject({
      scanned: 1, migrated: 0, alreadyEncrypted: 1, unreadable: 0, conflicts: 0, done: true
    });
    const inventory = await store.fetch(new Request("https://store.test/api/margin-digest-migration"));
    await expect(inventory.json()).resolves.toMatchObject({
      totalRecords: 1, plaintextRecords: 0, encryptedV2Records: 1, migrationReady: true
    });
  });

  it("resumes digest migration across bounded storage pages", async () => {
    const store = makeDurableObject(null, { MARGIN_DIGEST_ENCRYPTION_REQUIRED: "false" });
    await store.ctx.storage.put("auth:cloud-encryption-key", "test-workspace-key");
    store.resolveSession = async () => ({ user: { id: "admin-1", role: "admin" } });
    for (const ticker of ["AAPL", "MSFT"]) {
      await store.ctx.storage.put("marginDigestRecord:position:" + ticker, {
        payload: JSON.stringify({
          key: "position:" + ticker,
          analysis: "private analysis",
          articles: [],
          syncedAt: "2026-11-06T00:00:00.000Z"
        }),
        revision: 1
      });
    }

    const first = await store.fetch(new Request("https://store.test/api/margin-digest-migration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: 1 })
    }));
    const firstResult = await first.json();
    expect(firstResult).toMatchObject({ scanned: 1, migrated: 1, done: false });
    expect(firstResult.nextCursor).toMatch(/^marginDigestRecord:/);

    const second = await store.fetch(new Request("https://store.test/api/margin-digest-migration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: 1, cursor: firstResult.nextCursor })
    }));
    await expect(second.json()).resolves.toMatchObject({
      scanned: 1, migrated: 1, unreadable: 0, conflicts: 0, done: true, nextCursor: null
    });

    const inventory = await store.fetch(new Request("https://store.test/api/margin-digest-migration"));
    await expect(inventory.json()).resolves.toMatchObject({
      totalRecords: 2, plaintextRecords: 0, encryptedV2Records: 2, migrationReady: true
    });
  });

  it("counts all digest records when the inventory spans multiple storage pages", async () => {
    const store = makeDurableObject();
    await store.ctx.storage.put("auth:cloud-encryption-key", "test-workspace-key");
    store.resolveSession = async () => ({ user: { id: "admin-1", role: "admin" } });
    for (let index = 0; index < 105; index += 1) {
      const key = "position:T" + String(index).padStart(3, "0");
      const encryptedPayload = await encryptMarginDigestFixture({
        key, analysis: "private analysis", articles: [],
        syncedAt: "2026-11-06T00:00:00.000Z"
      }, "test-workspace-key");
      await store.ctx.storage.put("marginDigestRecord:" + key, {
        payload: JSON.stringify({ key, encryptedPayload }),
        revision: 1
      });
    }

    const response = await store.fetch(new Request("https://store.test/api/margin-digest-migration"));
    await expect(response.json()).resolves.toMatchObject({
      totalRecords: 105,
      plaintextRecords: 0,
      encryptedV2Records: 105,
      legacyEncryptedRecords: 0,
      unreadableRecords: 0,
      migrationReady: true
    });
  });

  it("does not overwrite a digest changed while an encryption batch is running", async () => {
    const store = makeDurableObject(null, { MARGIN_DIGEST_ENCRYPTION_REQUIRED: "false" });
    await store.ctx.storage.put("auth:cloud-encryption-key", "test-workspace-key");
    store.resolveSession = async () => ({ user: { id: "admin-1", role: "admin" } });
    const storageKey = "marginDigestRecord:position:GOOGL";
    const original = {
      key: "position:GOOGL",
      analysis: "original private analysis",
      articles: [],
      syncedAt: "2026-11-06T00:00:00.000Z"
    };
    const concurrent = {
      key: "position:GOOGL",
      analysis: "newer analysis from another device",
      articles: [],
      syncedAt: "2026-11-07T00:00:00.000Z"
    };
    await store.ctx.storage.put(storageKey, { payload: JSON.stringify(original), revision: 7 });
    const transaction = store.ctx.storage.transaction;
    store.ctx.storage.transaction = async (callback) => transaction(async (tx) => {
      await tx.put(storageKey, { payload: JSON.stringify(concurrent), revision: 8 });
      return callback(tx);
    });

    const response = await store.fetch(new Request("https://store.test/api/margin-digest-migration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: 1 })
    }));
    await expect(response.json()).resolves.toMatchObject({
      scanned: 1, migrated: 0, conflicts: 1, done: true
    });
    await expect(store.ctx.storage.get(storageKey)).resolves.toEqual({
      payload: JSON.stringify(concurrent), revision: 8
    });
  });

  it("rejects guests from digest migration inventory and write operations", async () => {
    const store = makeDurableObject();
    store.resolveSession = async () => ({ user: { id: "guest-1", role: "guest" } });
    const inventory = await store.fetch(new Request("https://store.test/api/margin-digest-migration"));
    const migration = await store.fetch(new Request("https://store.test/api/margin-digest-migration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: 10 })
    }));
    expect(inventory.status).toBe(403);
    expect(migration.status).toBe(403);
  });

  it('migrates an existing KV portfolio without changing its payload', async () => {
    const store = makeDurableObject(JSON.stringify({ encryptedPayload: 'legacy' }));
    const response = await store.fetch(new Request('https://worker.test/api/state'));
    expect(response.status).toBe(200);
    expect(response.headers.get('ETag')).toBe('"1"');
    expect(await response.json()).toEqual({ encryptedPayload: 'legacy' });
  });

  it('rejects malformed cloud state payloads and oversized bodies', async () => {
    const store = makeDurableObject();
    const malformed = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ unexpected: 'plain-text-state' })
    }));
    expect(malformed.status).toBe(400);

    const oversized = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ encryptedPayload: 'x'.repeat(20 * 1024 * 1024) })
    }));
    expect(oversized.status).toBe(413);
  });

  it('rejects chunked oversized cloud writes without Content-Length', async () => {
    const store = makeDurableObject();
    const chunk = new Uint8Array(1024 * 1024);
    let chunksSent = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (chunksSent === 21) {
          controller.close();
          return;
        }
        chunksSent += 1;
        controller.enqueue(chunk);
      }
    });
    const response = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body,
      duplex: 'half'
    }));

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'Cloud state payload exceeds the 20 MB limit.' });
  });

  it('requires a revision for every write', async () => {
    const store = makeDurableObject();
    const response = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ encryptedPayload: 'unsafe' })
    }));
    expect(response.status).toBe(428);
  });
});


describe('news proxy validation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const request = () => new Request('https://worker.test/?action=news&symbol=AAPL', {
    headers: { 'X-App-Auth': 'test-secret' }
  });

  it('redacts Finnhub upstream error bodies while preserving the rate-limit status', async () => {
    const sensitiveMessage = 'Authorization: Bearer finnhub-provider-secret https://upstream.example/news?token=private';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: sensitiveMessage }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    )));
    const response = await worker.fetch(request(), { GATEWAY_SECRET: 'test-secret', FINNHUB_KEY: 'provider-key' });
    expect(response.status).toBe(429);
    const error = await response.json();
    expect(error).toEqual({ error: 'Finnhub company news is rate limited; retry later.' });
    expect(JSON.stringify(error)).not.toContain(sensitiveMessage);
  });

  it('returns a fixed error when the Finnhub news request fails before an HTTP response', async () => {
    const sensitiveMessage = 'Authorization: Bearer finnhub-provider-secret https://upstream.example/news?token=private';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(sensitiveMessage)));
    const response = await worker.fetch(request(), { GATEWAY_SECRET: 'test-secret', FINNHUB_KEY: 'provider-key' });
    expect(response.status).toBe(502);
    const error = await response.json();
    expect(error).toEqual({ error: 'Finnhub company news is temporarily unavailable.' });
    expect(JSON.stringify(error)).not.toContain(sensitiveMessage);
  });

  it('returns a configuration error without calling Finnhub when the key is missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(request(), { GATEWAY_SECRET: 'test-secret' });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('not configured') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns at most ten news items for the frontend', async () => {
    const news = Array.from({ length: 100 }, (_, index) => ({ headline: `News ${index + 1}` }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(news), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    })));
    const response = await worker.fetch(request(), { GATEWAY_SECRET: 'test-secret', FINNHUB_KEY: 'provider-key' });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(news.slice(0, 10));
    expect(response.headers.get("X-Provider-Cache-Metadata")).toMatch(/"provider":"finnhub_news"/);
  });

  it('rejects a successful but malformed Finnhub response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ unexpected: true }), { status: 200 })));
    const response = await worker.fetch(request(), { GATEWAY_SECRET: 'test-secret', FINNHUB_KEY: 'provider-key' });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('invalid news response') });
  });
});


describe('Worker request hardening', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  const authed = (url, init = {}) => new Request(url, {
    ...init,
    headers: { 'X-App-Auth': 'test-secret', ...(init.headers || {}) }
  });

  it('rejects unsupported methods before any upstream fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(authed('https://worker.test/?symbol=AAPL', { method: 'DELETE' }), { GATEWAY_SECRET: 'test-secret' });
    expect(response.status).toBe(405);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects invalid symbols and batches larger than ten tickers', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const invalid = await worker.fetch(authed('https://worker.test/?symbol=AAPL%2F..'), { GATEWAY_SECRET: 'test-secret' });
    expect(invalid.status).toBe(400);
    const oversized = await worker.fetch(authed('https://worker.test/?symbol=A,B,C,D,E,F,G,H,I,J,K'), { GATEWAY_SECRET: 'test-secret' });
    expect(oversized.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the Gemini attempt timeout active until its response body is consumed', async () => {
    vi.useFakeTimers();
    let firstSignal;
    const fetchMock = vi.fn()
      .mockImplementationOnce(async (_input, init) => {
        firstSignal = init.signal;
        return new Response(new ReadableStream({
          start(controller) {
            init.signal.addEventListener('abort', () => controller.error(new Error('Gemini body aborted')), { once: true });
          }
        }), { status: 200 });
      })
      .mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      }));
    vi.stubGlobal('fetch', fetchMock);

    const responsePromise = worker.fetch(authed('https://worker.test/?action=gemini', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello' })
    }), { GATEWAY_SECRET: 'test-secret', GEMINI_KEY: 'provider-key' });

    // Let the request reach the upstream fetch before advancing its timeout.
    // The worker performs async request parsing before starting the Gemini attempt.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1), { timeout: 1000 });
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(1_000);
    const response = await responsePromise;

    expect(firstSignal.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(response.status).toBe(200);
  }, 20_000);

  it('does not return raw Gemini upstream exception details to the client', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(
      new Error('https://generativelanguage.googleapis.com/private?key=provider-secret AAPL')
    );
    vi.stubGlobal('fetch', fetchMock);

    const responsePromise = worker.fetch(authed('https://worker.test/?action=gemini', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello' })
    }), { GATEWAY_SECRET: 'test-secret', GEMINI_KEY: 'provider-key' });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1), { timeout: 1000 });
    await vi.runAllTimersAsync();
    const response = await responsePromise;

    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).toContain('Gemini provider failure (HTTP 502, NETWORK_ERROR).');
    expect(body).toContain('Worker did not receive a response from Google.');
    expect(body).not.toContain('generativelanguage.googleapis.com');
    expect(body).not.toContain('provider-secret');
    expect(body).not.toContain('AAPL');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('rejects invalid Gemini payloads, oversized prompts, and unapproved models', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const env = { GATEWAY_SECRET: 'test-secret', GEMINI_KEY: 'provider-key' };
    const invalid = await worker.fetch(authed('https://worker.test/?action=gemini', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 42 })
    }), env);
    expect(invalid.status).toBe(400);
    const oversized = await worker.fetch(authed('https://worker.test/?action=gemini', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'x'.repeat(12001) })
    }), env);
    expect(oversized.status).toBe(413);
    const model = await worker.fetch(authed('https://worker.test/?action=gemini', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'hello', model: 'attacker-model' })
    }), env);
    expect(model.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects oversized request bodies and unsupported actions', async () => {
    const oversized = await worker.fetch(authed('https://worker.test/?action=gemini', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'x'.repeat(70000) })
    }), { GATEWAY_SECRET: 'test-secret', GEMINI_KEY: 'provider-key' });
    expect(oversized.status).toBe(413);
    const unknown = await worker.fetch(authed('https://worker.test/?action=unknown&symbol=AAPL'), { GATEWAY_SECRET: 'test-secret' });
    expect(unknown.status).toBe(400);
  });
});


describe('PortfolioStateDO payload validation', () => {
  function makeStore() {
    const values = new Map();
    const storage = {
      get: async (key) => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async (key) => values.delete(key),
      transaction: async (callback) => callback({
        get: async (key) => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async (key) => values.delete(key)
      })
    };
    const store = new PortfolioStateDO({ storage }, {});
    store.resolveSession = async () => ({ user: { id: 'storage-test-admin', role: 'admin' } });
    return store;
  }

  it('rejects missing or empty encrypted payloads without creating a revision', async () => {
    const store = makeStore();
    for (const body of [{}, { encryptedPayload: '   ' }, { encryptedPayload: 123 }]) {
      const response = await store.fetch(new Request('https://worker.test/api/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
        body: JSON.stringify(body)
      }));
      expect(response.status).toBe(400);
    }
    const latest = await store.fetch(new Request('https://worker.test/api/state'));
    expect(latest.status).toBe(404);
    expect(latest.headers.get('ETag')).toBe('"0"');
  });

  function makeSqliteLimitedStore({ failChunkWriteAt = 0 } = {}) {
    const values = new Map();
    const maximumValueBytes = 512 * 1024;
    let chunkWrites = 0;
    const valueBytes = (value) => typeof value === 'string'
      ? new TextEncoder().encode(value).byteLength
      : new TextEncoder().encode(JSON.stringify(value)).byteLength;
    const putValue = async (target, key, value) => {
      if (valueBytes(value) > maximumValueBytes) throw new Error('SQLITE_TOOBIG: simulated row limit');
      if (String(key).includes(':chunk:')) {
        chunkWrites += 1;
        if (failChunkWriteAt > 0 && chunkWrites === failChunkWriteAt) {
          throw new Error('Simulated chunk storage failure.');
        }
      }
      target.set(key, value);
    };
    const storage = {
      get: async (key) => values.get(key),
      put: async (key, value) => putValue(values, key, value),
      delete: async (key) => values.delete(key),
      transaction: async (callback) => {
        const staged = new Map(values);
        const transaction = {
          get: async (key) => staged.get(key),
          put: async (key, value) => putValue(staged, key, value),
          delete: async (key) => staged.delete(key)
        };
        const result = await callback(transaction);
        values.clear();
        for (const [key, value] of staged) values.set(key, value);
        return result;
      }
    };
    const store = new PortfolioStateDO({ storage }, {});
    store.resolveSession = async () => ({ user: { id: 'storage-test-admin', role: 'admin' } });
    return { store, values };
  }

  it('chunks large encrypted history below the SQLite row ceiling and reassembles it with its revision', async () => {
    const { store, values } = makeSqliteLimitedStore();
    const encryptedPayload = 'x'.repeat(3 * 1024 * 1024);
    const serialized = JSON.stringify({ encryptedPayload });
    const headers = {
      'Content-Type': 'application/json',
      'If-Match': '"0"',
      'Idempotency-Key': 'cloud-history-chunked-write-0001'
    };
    const write = () => store.fetch(new Request('https://worker.test/api/history', {
      method: 'POST', headers, body: serialized
    }));

    const first = await write();
    expect(first.status).toBe(200);
    expect(first.headers.get('ETag')).toBe('"1"');
    const manifest = values.get('historyRecord');
    expect(manifest).toMatchObject({
      format: 'cloud-record-chunks-v1',
      revision: 1,
      byteLength: new TextEncoder().encode(serialized).byteLength
    });
    const chunkEntries = [...values.entries()].filter(([key]) => key.startsWith('historyRecord:chunk:1:'));
    expect(chunkEntries).toHaveLength(manifest.chunkCount);
    expect(chunkEntries.every(([, value]) => new TextEncoder().encode(value).byteLength <= 512 * 1024)).toBe(true);

    const read = await store.fetch(new Request('https://worker.test/api/history'));
    expect(read.status).toBe(200);
    expect(read.headers.get('ETag')).toBe('"1"');
    expect(await read.text()).toBe(serialized);

    const replay = await write();
    expect(replay.status).toBe(200);
    expect(replay.headers.get('ETag')).toBe('"1"');
    expect(replay.headers.get('Idempotency-Replayed')).toBe('true');

    const replacement = await store.fetch(new Request('https://worker.test/api/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"1"' },
      body: JSON.stringify({ encryptedPayload: 'compact-replacement' })
    }));
    expect(replacement.status).toBe(200);
    expect(replacement.headers.get('ETag')).toBe('"2"');
    expect([...values.keys()].some((key) => key.startsWith('historyRecord:chunk:1:'))).toBe(false);
    const latest = await store.fetch(new Request('https://worker.test/api/history'));
    expect(await latest.json()).toEqual({ encryptedPayload: 'compact-replacement' });
    expect(latest.headers.get('ETag')).toBe('"2"');
  }, 15_000);

  it('chunks oversized portfolio snapshots using the same bounded record format', async () => {
    const { store, values } = makeSqliteLimitedStore();
    const encryptedPayload = 'y'.repeat(2 * 1024 * 1024);
    const serialized = JSON.stringify({ encryptedPayload });
    const write = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: serialized
    }));
    expect(write.status).toBe(200);
    const read = await store.fetch(new Request('https://worker.test/api/state'));
    expect(await read.text()).toBe(serialized);
    expect(values.get('record')).toMatchObject({ format: 'cloud-record-chunks-v1', revision: 1 });
  });

  it('leaves the previous cloud record untouched when a chunk write fails', async () => {
    const { store, values } = makeSqliteLimitedStore({ failChunkWriteAt: 2 });
    const encryptedPayload = 'z'.repeat(2 * 1024 * 1024);
    await expect(store.fetch(new Request('https://worker.test/api/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ encryptedPayload })
    }))).rejects.toThrow('Simulated chunk storage failure.');
    expect(values.has('historyRecord')).toBe(false);
    expect([...values.keys()].some((key) => key.startsWith('historyRecord:chunk:'))).toBe(false);
  });

  it('continues to read existing single-record cloud history during the chunked-format rollout', async () => {
    const { store, values } = makeSqliteLimitedStore();
    const legacy = JSON.stringify({ encryptedPayload: 'existing-history-record' });
    values.set('historyRecord', { payload: legacy, revision: 7 });
    const read = await store.fetch(new Request('https://worker.test/api/history'));
    expect(read.status).toBe(200);
    expect(read.headers.get('ETag')).toBe('"7"');
    expect(await read.text()).toBe(legacy);
  });

  it('rejects oversized cloud payloads before writing', async () => {
    const store = makeStore();
    const response = await store.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"0"' },
      body: JSON.stringify({ encryptedPayload: 'x'.repeat(20 * 1024 * 1024) })
    }));
    expect(response.status).toBe(413);
    const latest = await store.fetch(new Request('https://worker.test/api/state'));
    expect(latest.status).toBe(404);
  });
});


describe('legacy Yahoo quote POST compatibility', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('allows a JSON POST to the default Yahoo market-data route', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'Set-Cookie': 'A1=test-cookie; Path=/' } }))
      .mockResolvedValueOnce(new Response('test-crumb', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        chart: { result: [{ meta: { symbol: 'AAPL' }, timestamp: [], indicators: { quote: [{ close: [] }] } }], error: null }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?symbol=AAPL', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App-Auth': 'test-secret' },
      body: JSON.stringify({})
    }), { GATEWAY_SECRET: 'test-secret' });

    expect(response.status).not.toBe(405);
    expect(await response.json()).not.toHaveProperty('error', 'POST is only supported for Gemini and cloud state actions.');
  });

  it('continues to reject POST for GET-only provider actions', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request('https://worker.test/?action=provider-quote&provider=finnhub&symbol=AAPL', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App-Auth': 'test-secret' },
      body: JSON.stringify({})
    }), { GATEWAY_SECRET: 'test-secret', FINNHUB_KEY: 'provider-key' });
    expect(response.status).toBe(405);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

 
describe('Yahoo chart quote daily movement', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses only session-matched provider movement and leaves missing provider fields unavailable', async () => {
    const quoteMeta = {
      AAPL: {
        marketState: 'REGULAR',
        regularMarketPrice: 110,
        chartPreviousClose: 100,
        regularMarketChange: 1.25,
        regularMarketChangePercent: 1.2
      },
      MSFT: {
        marketState: 'REGULAR',
        regularMarketPrice: 220,
        chartPreviousClose: 210
      },
      GOOGL: {
        marketState: 'PRE',
        regularMarketPrice: 102,
        preMarketPrice: 105,
        chartPreviousClose: 100,
        regularMarketChange: 2.4,
        regularMarketChangePercent: 2.3,
        preMarketChange: 1.7,
        preMarketChangePercent: 1.65
      },
      NVDA: {
        marketState: 'POST',
        regularMarketPrice: 98,
        postMarketPrice: 99,
        chartPreviousClose: 100,
        regularMarketChange: -2,
        regularMarketChangePercent: -2,
        postMarketChange: -0.6,
        postMarketChangePercent: -0.61
      }
    };
    const fetchMock = vi.fn(async input => {
      const ticker = new URL(String(input)).pathname.split('/').at(-1);
      return new Response(JSON.stringify({
        chart: {
          result: [{
            meta: { symbol: ticker, ...quoteMeta[ticker] },
            timestamp: [1_800_000_000],
            indicators: { quote: [{ close: [quoteMeta[ticker].regularMarketPrice] }] }
          }],
          error: null
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request(
      'https://worker.test/?action=quote&symbol=AAPL,MSFT,GOOGL,NVDA',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), { GATEWAY_SECRET: 'test-secret' });

    expect(response.status).toBe(200);
    const quotes = await response.json();
    expect(quotes).toHaveLength(4);
    expect(quotes[0].price).toMatchObject({
      current: 110, previousClose: 100, change: 1.25, changePercent: 1.2
    });
    expect(quotes[1].price).toMatchObject({
      current: 220, previousClose: 210, change: null, changePercent: null
    });
    expect(quotes[2].price).toMatchObject({
      current: 105, previousClose: 100, change: 1.7, changePercent: 1.65,
      marketState: 'PRE'
    });
    expect(quotes[3].price).toMatchObject({
      current: 99, previousClose: 100, change: -0.6, changePercent: -0.61,
      marketState: 'POST'
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('Freedom cashflows Worker action', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const env = () => ({
    GATEWAY_SECRET: 'test-secret',
    ALLOWED_ORIGINS: 'https://app.test',
    FREEDOM_PUBLIC_KEY: 'public-test-key',
    FREEDOM_PRIVATE_KEY: 'private-test-key'
  });

  it('requests an explicit first page and returns an empty complete history', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ total: 0, cashflow: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-cashflows', {
      headers: { 'X-App-Auth': 'test-secret', Origin: 'https://app.test' }
    }), env());

    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.test');
    expect(await response.json()).toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      data: { total: 0, cashflow: [] }
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [upstreamUrl, upstreamInit] = fetchMock.mock.calls[0];
    expect(upstreamUrl).toBe('https://tradernet.com/api/getUserCashFlows');
    expect(upstreamInit.method).toBe('POST');
    expect(JSON.parse(upstreamInit.body)).toEqual({
      page: { take: 1_000, skip: 0 },
      sort: { field: 'datetime', dir: 'ASC' }
    });
  });

  it('retrieves every page when TradeNet history exceeds its 1,000-row default', async () => {
    const total = 2_050;
    const fetchMock = vi.fn(async (_url, init) => {
      const { page } = JSON.parse(init.body);
      const count = Math.min(page.take, total - page.skip);
      const cashflow = Array.from({ length: count }, (_, index) => ({
        id: String(page.skip + index + 1),
        datetime: '2026-11-01 10:00:00',
        sum: '-1.25',
        currency: 'USD'
      }));
      return new Response(JSON.stringify({ total, cashflow }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-cashflows', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), env());

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.data.total).toBe(total);
    expect(payload.data.cashflow).toHaveLength(total);
    expect(payload.data.cashflow[0].id).toBe('1');
    expect(payload.data.cashflow.at(-1).id).toBe(String(total));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
      { page: { take: 1_000, skip: 0 }, sort: { field: 'datetime', dir: 'ASC' } },
      { page: { take: 1_000, skip: 1_000 }, sort: { field: 'datetime', dir: 'ASC' } },
      { page: { take: 1_000, skip: 2_000 }, sort: { field: 'datetime', dir: 'ASC' } }
    ]);
  });

  it('applies an inclusive incremental date filter on every paginated request', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ total: 0, cashflow: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-cashflows&fromDate=2026-10-29', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), env());

    expect(response.status).toBe(200);
    const [, upstreamInit] = fetchMock.mock.calls[0];
    expect(JSON.parse(upstreamInit.body)).toEqual({
      page: { take: 1_000, skip: 0 },
      sort: { field: 'datetime', dir: 'ASC' },
      filters: [{ field: 'date', operator: 'eqormore', value: '2026-10-29' }]
    });
  });

  it('fails closed when pagination totals change or an intermediate page is incomplete', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        total: 1_001,
        cashflow: Array.from({ length: 1_000 }, (_, index) => ({ id: String(index + 1) }))
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        total: 1_002,
        cashflow: [{ id: '1001' }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-cashflows', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), env());

    expect(response.status).toBe(502);
    expect((await response.json()).error).toMatch(/total changed during pagination/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects histories beyond the safe retrieval cap without returning a partial list', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ total: 50_001, cashflow: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-cashflows', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), env());

    expect(response.status).toBe(502);
    expect((await response.json()).error).toMatch(/safe retrieval limit/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed incremental cashflow dates before calling TradeNet', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-cashflows&fromDate=2026-02-30', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), env());
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});




describe("Broker stream binding failure isolation", () => {
  it("does not fall back to direct TradeNet login in production when v3 is unavailable", async () => {
    const directFetch = vi.fn(async () => new Response(JSON.stringify({ sid: "unexpected" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", directFetch);
    try {
      const migrateCooldown = vi.fn(async () => null);
      const routes = createFreedomRouteHandlers({
        getPortfolioStateStub: () => null,
        getBrokerStreamStub: () => null,
        ensureBrokerStreamCooldownMigrated: migrateCooldown,
        withProviderCache: async (_provider, _key, fetcher) => fetcher(),
        fetchWithTimeout: async (input, init) => fetch(input, init),
        logServerDiagnostic: vi.fn()
      });
      const url = new URL("https://worker.test/?action=freedom-market-status");
      const response = await routes.handleFreedomRoute(
        new Request(url),
        {
          ENVIRONMENT: "production",
          FREEDOM_LOGIN: "configured-login",
          FREEDOM_PASSWORD: "configured-password"
        },
        url,
        "freedom-market-status",
        "",
        "admin",
        "admin-account",
        { "Content-Type": "application/json" }
      );

      expect(response).toBeInstanceOf(Response);
      expect(response.status).toBeGreaterThanOrEqual(500);
      expect(directFetch).not.toHaveBeenCalled();
      expect(migrateCooldown).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Freedom broker Net Assets report Worker action', () => {
  afterEach(() => vi.unstubAllGlobals());

  function createWorkerHarness(role = 'admin', accountId = 'broker-report-user') {
    const values = new Map();
    const storage = {
      get: async (key) => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async (key) => values.delete(key),
      transaction: async (callback) => callback({
        get: async (key) => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async (key) => values.delete(key)
      })
    };
    const brokerValues = new Map();
    const brokerStorage = {
      get: async (key) => brokerValues.get(key),
      put: async (key, value) => brokerValues.set(key, value),
      delete: async (key) => brokerValues.delete(key),
      list: async () => new Map(),
      transaction: async (callback) => callback({
        get: async (key) => brokerValues.get(key),
        put: async (key, value) => brokerValues.set(key, value),
        delete: async (key) => brokerValues.delete(key)
      })
    };
    const internalSecret = 'broker-report-test-marker-' + 'x'.repeat(40);
    const store = new PortfolioStateDO({ storage }, { TENANT_INTERNAL_AUTH_SECRET: internalSecret });
    const brokerStore = new BrokerStreamDO({ storage: brokerStorage }, {
      TENANT_INTERNAL_AUTH_SECRET: internalSecret
    });
    const brokerStub = {
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === '/internal/freedom-tradenet-cooldown/migration' && request.method === 'GET') {
          return new Response(JSON.stringify({ ok: true, migrated: true }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        return brokerStore.fetch(request);
      }
    };
    const stateStub = {
      fetch: async (request) => {
        if (new URL(request.url).pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: accountId, role } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        return store.fetch(request);
      }
    };
    return {
      env: {
        PORTFOLIO_STATE_DO: {
          idFromName: vi.fn(() => 'portfolio_state'),
          get: vi.fn(() => stateStub)
        },
        BROKER_STREAM_DO: {
          idFromName: vi.fn(() => 'broker_stream'),
          get: vi.fn(() => brokerStub)
        },
        TENANT_INTERNAL_AUTH_SECRET: internalSecret,
        FREEDOM_PUBLIC_KEY: 'test-public-key',
        FREEDOM_PRIVATE_KEY: 'test-private-key'
      }
    };
  }

  it('requests the fixed account_at_end broker report and returns only its USD total', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      result: { data: { report: {
        account: {
          net_assets: '8237.33000000',
          net_assets_currency: 'USD',
          positions_from_ts: {
            ps: {
              acc: [{ curr: 'USD', s: 1000 }],
              pos: [{ i: 'AAPL.US', q: 1, posval: 7237.33, market_value: 999999, close_price: 999999 }]
            }
          }
        }
      } } }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const harness = createWorkerHarness('admin');
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-net-assets-report&date=2026-12-22',
      { headers: { 'X-App-Auth': 'admin-session' } }
    ), harness.env);

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const payload = await response.json();
    expect(payload).toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      observation: {
        reportDate: '2026-12-22',
        netAssets: 8237.33,
        currency: 'USD',
        source: 'tradenet-broker-report',
        reportType: 'account_at_end',
        timePeriod: '23:59:59'
      }
    });
    expect(payload.observation.receivedAt).toEqual(expect.any(Number));
    expect(JSON.stringify(payload)).not.toContain('999999');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe('https://tradernet.com/api/getBrokerReport');
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      date_start: '2026-12-21',
      date_end: '2026-12-22',
      time_period: '23:59:59',
      type: 'account_at_end'
    });

    const historyResponse = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-net-assets-history',
      { headers: { 'X-App-Auth': 'admin-session' } }
    ), harness.env);
    expect(historyResponse.status).toBe(200);
    expect(await historyResponse.json()).toMatchObject({
      ok: true,
      observations: [{ reportDate: '2026-12-22', netAssets: 8237.33 }]
    });
  });

  it('rejects non-GET requests and invalid report dates before contacting TradeNet', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const harness = createWorkerHarness('admin');
    const post = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-net-assets-report&date=2026-12-22',
      { method: 'POST', headers: { 'X-App-Auth': 'admin-session' } }
    ), harness.env);
    const invalidDate = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-net-assets-report&date=2026-02-30',
      { headers: { 'X-App-Auth': 'admin-session' } }
    ), harness.env);

    expect(post.status).toBe(405);
    expect(invalidDate.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('denies guest sessions and does not call the broker', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const harness = createWorkerHarness('guest');
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-net-assets-report&date=2026-12-22',
      { headers: { 'X-App-Auth': 'guest-session' } }
    ), harness.env);

    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires the authenticated account id and ignores caller-supplied identity parameters', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const harness = createWorkerHarness('admin', '');
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-net-assets-report&date=2026-12-22&accountId=forged-account',
      { headers: { 'X-App-Auth': 'admin-session' } }
    ), harness.env);

    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

});

describe('Cloudflare authentication edge rate limiting', () => {
  const origin = 'https://portfolio.example.test';
  const clientIp = '203.0.113.42';

  function buildEnv({
    decision = { success: true },
    limiter = { limit: vi.fn(async () => decision) },
    required = 'true',
    doFetch = vi.fn(async () => new Response(JSON.stringify({ token: 'session-token' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }))
  } = {}) {
    return {
      GATEWAY_SECRET: 'test-gateway-secret',
      ALLOWED_ORIGINS: origin,
      AUTH_EDGE_LIMITER_REQUIRED: required,
      AUTH_EDGE_RATE_LIMITER: limiter,
      PORTFOLIO_STATE_DO: {
        idFromName: vi.fn().mockReturnValue('portfolio_state'),
        get: vi.fn().mockReturnValue({ fetch: doFetch })
      },
      doFetch,
      limiter
    };
  }

  function authRequest(pathname, headers = {}, body = '{}') {
    return new Request(`https://worker.test${pathname}`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'CF-Connecting-IP': clientIp,
        ...headers
      },
      body
    });
  }

  function authGetRequest(pathname, headers = {}) {
    return new Request(`https://worker.test${pathname}`, {
      method: 'GET',
      headers: {
        Origin: origin,
        'CF-Connecting-IP': clientIp,
        ...headers
      }
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('checks the Cloudflare-generated client address before forwarding a login request', async () => {
    const env = buildEnv();
    const response = await worker.fetch(authRequest('/api/auth/login', {
      'X-Forwarded-For': '198.51.100.200'
    }), env);

    expect(response.status).toBe(200);
    expect(env.limiter.limit).toHaveBeenCalledWith({
      key: `auth:/api/auth/login:${clientIp}`
    });
    expect(env.doFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects over-limit auth requests before the Durable Object and preserves retry/CORS headers', async () => {
    const env = buildEnv({ decision: { success: false } });
    const response = await worker.fetch(authRequest('/api/auth/login'), env);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: 'Too many authentication requests. Try again shortly.'
    });
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(env.doFetch).not.toHaveBeenCalled();
  });

  it('logs over-limit auth events with only the fixed event type and allowlisted route', async () => {
    const output = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const privateBody = JSON.stringify({ username: 'private-auth-user', password: 'private-auth-password', token: 'private-auth-session-token' });
    const response = await worker.fetch(authRequest('/api/auth/login', {}, privateBody), buildEnv({ decision: { success: false } }));
    expect(response.status).toBe(429);
    expect(output).toHaveBeenCalledOnce();
    const event = JSON.parse(String(output.mock.calls[0][0]));
    expect(event).toEqual({ type: 'auth_edge_rate_limited', route: '/api/auth/login' });
    for (const secret of [clientIp, 'private-auth-user', 'private-auth-password', 'private-auth-session-token']) {
      expect(JSON.stringify(event)).not.toContain(secret);
    }
  });

  it('does not serialize limiter exceptions or auth request content on limiter failure', async () => {
    const output = vi.spyOn(console, 'error').mockImplementation(() => {});
    const privateBody = JSON.stringify({ username: 'error-auth-user', password: 'error-auth-password', token: 'error-auth-session-token' });
    const env = buildEnv({ limiter: { limit: vi.fn().mockRejectedValue(new Error('private-binding-detail https://edge.example/?token=secret')) } });
    const response = await worker.fetch(authRequest('/api/auth/login', {}, privateBody), env);
    expect(response.status).toBe(503);
    expect(output).toHaveBeenCalledOnce();
    const event = JSON.parse(String(output.mock.calls[0][0]));
    expect(event).toEqual({ type: 'auth_edge_rate_limit_error', route: '/api/auth/login' });
    for (const secret of [clientIp, 'private-binding-detail', 'edge.example', 'token=secret', 'error-auth-user', 'error-auth-password', 'error-auth-session-token']) {
      expect(JSON.stringify(event)).not.toContain(secret);
    }
    expect(env.doFetch).not.toHaveBeenCalled();
  });

  it('uses independent route keys for login and account/password mutations', async () => {
    const env = buildEnv();
    await worker.fetch(authRequest('/api/auth/login'), env);
    await worker.fetch(authRequest('/api/auth/verify'), env);
    await worker.fetch(authRequest('/api/auth/me'), env);
    await worker.fetch(authRequest('/api/auth/cloud-key'), env);
    await worker.fetch(authGetRequest('/api/auth/startup-bundle', {
      Authorization: 'Bearer session-token'
    }), env);
    await worker.fetch(authRequest('/api/auth/users'), env);
    await worker.fetch(authRequest('/api/auth/preview'), env);

    expect(env.limiter.limit.mock.calls.map(([argument]) => argument.key)).toEqual([
      `auth:/api/auth/login:${clientIp}`,
      `auth:/api/auth/verify:${clientIp}`,
      `auth:/api/auth/me:${clientIp}`,
      `auth:/api/auth/cloud-key:${clientIp}`,
      `auth:/api/auth/startup-bundle:${clientIp}`,
      `auth:/api/auth/users:${clientIp}`,
      `auth:/api/auth/preview:${clientIp}`
    ]);
    expect(env.doFetch).toHaveBeenCalledTimes(7);
  });

  it('applies guest account limiting to the single startup-bundle DO response', async () => {
    const env = buildEnv();
    const guestLimiter = { limit: vi.fn(async () => ({ success: false })) };
    env.GUEST_ACCOUNT_RATE_LIMITER = guestLimiter;
    env.doFetch.mockResolvedValue(new Response(JSON.stringify({
      user: { id: 'guest-42', role: 'guest' },
      guestPortfolio: { snapshot: { updatedAt: 0, tranches: [] }, ledger: [], ledgerUpdatedAt: 0, revision: 0 }
    }), { status: 200, headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Portfolio-Auth-Role': 'guest',
      'X-Portfolio-Auth-Account': 'guest-42'
    } }));

    const response = await worker.fetch(authGetRequest('/api/auth/startup-bundle', {
      Authorization: 'Bearer valid-guest-token'
    }), env);

    expect(response.status).toBe(429);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(guestLimiter.limit).toHaveBeenCalledWith({
      key: `proxy:me:guest-42:${clientIp}`
    });
    // The response already contains a validated principal; do not spend another
    // Durable Object request on /api/auth/verify for the guest limiter key.
    expect(env.doFetch).toHaveBeenCalledTimes(1);
  });

  it('strips Durable Object principal metadata before returning the bundle to the browser', async () => {
    const env = buildEnv();
    env.GUEST_ACCOUNT_RATE_LIMITER = { limit: vi.fn(async () => ({ success: true })) };
    env.doFetch.mockResolvedValue(new Response(JSON.stringify({
      user: { id: 'guest-42', role: 'guest' },
      guestPortfolio: { snapshot: { updatedAt: 0, tranches: [] }, ledger: [], ledgerUpdatedAt: 0, revision: 0 }
    }), { status: 200, headers: {
      'Cache-Control': 'no-store',
      'X-Portfolio-Auth-Role': 'guest',
      'X-Portfolio-Auth-Account': 'guest-42'
    } }));

    const response = await worker.fetch(authGetRequest('/api/auth/startup-bundle', {
      Authorization: 'Bearer valid-guest-token'
    }), env);

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Portfolio-Auth-Role')).toBeNull();
    expect(response.headers.get('X-Portfolio-Auth-Account')).toBeNull();
    expect(env.doFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects non-GET startup-bundle requests without forwarding a mutation', async () => {
    const env = buildEnv();
    const response = await worker.fetch(authRequest('/api/auth/startup-bundle'), env);

    expect(response.status).toBe(405);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(env.doFetch).not.toHaveBeenCalled();
  });

  it('fails closed in production when the required binding is missing', async () => {
    const env = buildEnv({ limiter: undefined });
    delete env.AUTH_EDGE_RATE_LIMITER;
    const response = await worker.fetch(authRequest('/api/auth/login'), env);

    expect(response.status).toBe(503);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    expect(env.doFetch).not.toHaveBeenCalled();
  });

  it('fails closed in production when the edge limiter cannot make a decision', async () => {
    const env = buildEnv({
      limiter: { limit: vi.fn().mockRejectedValue(new Error('internal binding detail')) }
    });
    const response = await worker.fetch(authRequest('/api/auth/login'), env);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'Authentication protection is temporarily unavailable.'
    });
    expect(env.doFetch).not.toHaveBeenCalled();
  });

  it('fails closed when a production request has no trusted Cloudflare client address', async () => {
    const env = buildEnv();
    const request = authRequest('/api/auth/login', {
      'CF-Connecting-IP': '',
      'X-Forwarded-For': clientIp
    });
    const response = await worker.fetch(request, env);

    expect(response.status).toBe(503);
    expect(env.limiter.limit).not.toHaveBeenCalled();
    expect(env.doFetch).not.toHaveBeenCalled();
  });

  it('does not rate-limit non-sensitive auth reads or non-auth routes', async () => {
    const env = buildEnv();
    const status = await worker.fetch(new Request('https://worker.test/api/auth/status', {
      headers: { Origin: origin }
    }), env);
    expect(status.status).toBe(200);
    expect(env.limiter.limit).not.toHaveBeenCalled();
  });

  it('allows development/unit-test mode to run without a configured edge binding', async () => {
    const env = buildEnv({ required: 'false', limiter: undefined });
    delete env.AUTH_EDGE_RATE_LIMITER;
    const response = await worker.fetch(authRequest('/api/auth/login'), env);

    expect(response.status).toBe(200);
    expect(env.doFetch).toHaveBeenCalledTimes(1);
  });
});

describe('gateway authentication and request contract', () => {

  it('rejects a mismatched bootstrap secret without forwarding the request', async () => {
    const forwarded = [];
    const response = await worker.fetch(new Request('https://worker.test/api/auth/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Primary Admin',
        password: 'a-long-password-123',
        bootstrapSecret: 'incorrect-gateway-secret'
      })
    }), {
      GATEWAY_SECRET: 'configured-gateway-secret',
      PORTFOLIO_STATE_DO: {
        idFromName: vi.fn().mockReturnValue('portfolio_state'),
        get: vi.fn().mockReturnValue({
          fetch: vi.fn(async (request) => {
            forwarded.push(request);
            return new Response(JSON.stringify({ token: 'unexpected-token' }), { status: 201 });
          })
        })
      }
    });

    expect(response.status).toBe(401);
    expect(forwarded).toHaveLength(0);
  });

  it('allows the exact local Vite origin for initial admin bootstrap', async () => {
    const forwarded = [];
    const response = await worker.fetch(new Request('https://worker.test/api/auth/bootstrap', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name: 'Primary Admin',
        password: 'a-long-password-123',
        bootstrapSecret: 'test-gateway-secret'
      })
    }), {
      GATEWAY_SECRET: 'test-gateway-secret',
      ALLOWED_ORIGINS: 'http://localhost:5173',
      PORTFOLIO_STATE_DO: {
        idFromName: vi.fn().mockReturnValue('portfolio_state'),
        get: vi.fn().mockReturnValue({
          fetch: vi.fn(async (request) => {
            forwarded.push(request);
            return new Response(JSON.stringify({ token: 'session-token' }), {
              status: 201,
              headers: { 'Content-Type': 'application/json' }
            });
          })
        })
      }
    });

    expect(response.status).toBe(201);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
    expect(await response.json()).toEqual({ token: 'session-token' });
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].headers.get('X-Bootstrap-Authorized')).toBe('true');
    const workspaceKey = forwarded[0].headers.get('X-Workspace-Encryption-Key');
    expect(workspaceKey).toMatch(/^[a-f0-9]{64}$/);
    expect(workspaceKey).not.toBe('test-gateway-secret');
    expect(await forwarded[0].json()).toEqual({
      name: 'Primary Admin',
      password: 'a-long-password-123'
    });
  });

  it('returns a CORS-readable diagnostic when the account Durable Object throws', async () => {
    const response = await worker.fetch(new Request('https://worker.test/api/auth/bootstrap', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name: 'Primary Admin',
        password: 'a-long-password-123',
        bootstrapSecret: 'test-gateway-secret'
      })
    }), {
      GATEWAY_SECRET: 'test-gateway-secret',
      ALLOWED_ORIGINS: 'http://localhost:5173',
      PORTFOLIO_STATE_DO: {
        idFromName: vi.fn().mockReturnValue('portfolio_state'),
        get: vi.fn().mockReturnValue({
          fetch: vi.fn().mockRejectedValue(new Error('Durable Object unavailable'))
        })
      }
    });

    expect(response.status).toBe(503);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
    expect(await response.json()).toEqual({
      error: 'Account service unavailable. Check the Cloudflare Worker logs.'
    });
  });


  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['missing credential', {}],
    ['incorrect app credential', { 'X-App-Auth': 'wrong-secret' }],
    ['incorrect bearer credential', { Authorization: 'Bearer wrong-secret' }]
  ])('rejects %s before invoking an upstream provider', async (_label, headers) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=provider-quote&provider=finnhub&symbol=AAPL', {
      headers
    }), {
      GATEWAY_SECRET: 'expected-secret',
      FINNHUB_KEY: 'provider-key'
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized gateway access.' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects unsupported methods before proxying', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=quote&symbol=AAPL', {
      method: 'PUT',
      headers: { 'X-App-Auth': 'expected-secret' }
    }), { GATEWAY_SECRET: 'expected-secret' });

    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({ error: 'Method not allowed.' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects unknown actions after gateway authentication', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=unknown-action', {
      headers: { 'X-App-Auth': 'expected-secret' }
    }), { GATEWAY_SECRET: 'expected-secret' });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Unsupported action.' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});


describe('gateway input bounds', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects invalid provider symbols before making upstream requests', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=provider-quote&provider=finnhub&symbol=%3Cscript%3E', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), {
      GATEWAY_SECRET: 'test-secret',
      FINNHUB_KEY: 'provider-key'
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('Invalid symbol list.') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects declared oversized request bodies before provider access', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=provider-quote&provider=finnhub&symbol=AAPL', {
      headers: {
        'X-App-Auth': 'test-secret',
        'Content-Length': String(20 * 1024 * 1024 + 1)
      }
    }), {
      GATEWAY_SECRET: 'test-secret',
      FINNHUB_KEY: 'provider-key'
    });

    expect(response.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});


describe('streamed request body limits', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects a chunked oversized POST even when Content-Length is absent', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const chunk = new Uint8Array(1024 * 1024);
    let chunksSent = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (chunksSent === 21) {
          controller.close();
          return;
        }
        chunksSent += 1;
        controller.enqueue(chunk);
      }
    });
    const request = new Request('https://worker.test/?action=gemini', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App-Auth': 'test-secret' },
      body,
      duplex: 'half'
    });

    const response = await worker.fetch(request, { GATEWAY_SECRET: 'test-secret' });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'Request body exceeds the 20 MB limit.' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});


describe('authenticate before consuming request bodies', () => {
  it('rejects unauthenticated POSTs without reading their body stream', async () => {
    let reads = 0;
    const body = new ReadableStream({
      pull(controller) {
        reads += 1;
        controller.enqueue(new TextEncoder().encode('{"prompt":"sensitive"}'));
      }
    }, { highWaterMark: 0 });
    const request = new Request('https://worker.test/?action=gemini', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      duplex: 'half'
    });

    const response = await worker.fetch(request, { GATEWAY_SECRET: 'expected-secret' });

    expect(response.status).toBe(401);
    expect(reads).toBe(0);
  });

  it('rejects authenticated POSTs to GET-only actions before reading their body stream', async () => {
    let reads = 0;
    const body = new ReadableStream({
      pull(controller) {
        reads += 1;
        controller.enqueue(new TextEncoder().encode('{"unused":true}'));
      }
    }, { highWaterMark: 0 });
    const request = new Request('https://worker.test/?action=provider-quote&provider=finnhub&symbol=AAPL', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App-Auth': 'expected-secret' },
      body,
      duplex: 'half'
    });

    const response = await worker.fetch(request, { GATEWAY_SECRET: 'expected-secret' });

    expect(response.status).toBe(405);
    expect(reads).toBe(0);
  });
});


describe('Gateway compatibility during account migration', () => {
  it('accepts the existing Gateway credential only until the first account is bootstrapped', async () => {
    let setupRequired = true;
    const doStub = {
      fetch: vi.fn(async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/api/auth/status") {
          return new Response(JSON.stringify({ setupRequired }), { status: 200 });
        }
        if (path === "/api/auth/verify") {
          return new Response(JSON.stringify({ error: "No account session" }), { status: 401 });
        }
        return new Response(JSON.stringify({ encryptedPayload: "existing-ciphertext" }), {
          status: 200,
          headers: { ETag: '"1"' }
        });
      })
    };
    const env = {
      GATEWAY_SECRET: "legacy-test-secret",
      PORTFOLIO_STATE_DO: {
        idFromName: vi.fn().mockReturnValue("portfolio_state"),
        get: vi.fn().mockReturnValue(doStub)
      }
    };
    const legacyRequest = () => new Request("https://worker.test/?action=state", {
      headers: { "X-App-Auth": "legacy-test-secret" }
    });

    const beforeBootstrap = await worker.fetch(legacyRequest(), env);
    expect(beforeBootstrap.status).toBe(200);
    expect(await beforeBootstrap.json()).toEqual({ encryptedPayload: "existing-ciphertext" });

    setupRequired = false;
    const afterBootstrap = await worker.fetch(legacyRequest(), env);
    expect(afterBootstrap.status).toBe(401);
  });
});



describe('guest read-only Yahoo deep-data access', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('allows an authenticated guest to POST the legacy default Yahoo read-only route', async () => {
    const stateStub = {
      fetch: vi.fn(async request => {
        if (new URL(request.url).pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'guest-market-data', role: 'guest' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error('Unexpected state-service request.');
      })
    };
    const namespace = {
      idFromName: vi.fn().mockReturnValue('portfolio-state'),
      get: vi.fn().mockReturnValue(stateStub)
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', {
        status: 200,
        headers: { 'Set-Cookie': 'A1=test-cookie; Path=/' }
      }))
      .mockResolvedValueOnce(new Response('test-crumb', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        quoteSummary: {
          result: [{
            price: { regularMarketPrice: { raw: 171.25 }, marketState: 'CLOSED' },
            financialData: { targetMeanPrice: { raw: 200 } }
          }]
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?symbol=GOOGL', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Auth': 'guest-session-token',
        Authorization: 'Bearer guest-session-token'
      }
    }), { PORTFOLIO_STATE_DO: namespace });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      symbol: 'GOOGL',
      analystTargets: { mean: 200 }
    });
    expect(stateStub.fetch).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[2][0])).toContain('/v10/finance/quoteSummary/GOOGL?');
  });

  it('reuses completed Yahoo research through public KV without refreshing Yahoo credentials', async () => {
    const stateStub = {
      fetch: vi.fn(async request => {
        if (new URL(request.url).pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'guest-public-research', role: 'guest' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error('Unexpected state-service request.');
      })
    };
    const namespace = {
      idFromName: vi.fn().mockReturnValue('portfolio-state'),
      get: vi.fn().mockReturnValue(stateStub)
    };
    const values = new Map();
    const kv = {
      get: vi.fn(async (key, type) => {
        expect(type).toBe('json');
        return values.has(key) ? JSON.parse(values.get(key)) : null;
      }),
      put: vi.fn(async (key, value, options) => {
        expect(options.expirationTtl).toBeGreaterThanOrEqual(60);
        values.set(key, value);
      }),
      delete: vi.fn(async key => values.delete(key))
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'Set-Cookie': 'A1=cache-cookie; Path=/' } }))
      .mockResolvedValueOnce(new Response('cache-crumb', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        quoteSummary: {
          result: [{
            price: { regularMarketPrice: { raw: 171.25 }, marketState: 'CLOSED' },
            financialData: {
              targetMeanPrice: { raw: 215 },
              targetMedianPrice: { raw: 220 },
              numberOfAnalystOpinions: { raw: 31 }
            }
          }]
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const env = { PORTFOLIO_STATE_DO: namespace, PORTFOLIO_KV: kv };
    const request = () => worker.fetch(new Request('https://worker.test/?symbol=RESEARCHCACHE', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Auth': 'guest-session-token',
        Authorization: 'Bearer guest-session-token'
      }
    }), env);

    const first = await request();
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({
      analystTargets: { mean: 215, median: 220, numberOfAnalysts: 31 },
      cacheMetadata: { provider: 'yahoo_deep', freshness: 'fresh' }
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(kv.put).toHaveBeenCalledTimes(1);
    const [cacheKey] = kv.put.mock.calls[0];
    expect(cacheKey).toMatch(/^market-data:v1:yahoo_deep:[a-f0-9]{64}$/);
    expect(cacheKey).not.toContain('RESEARCHCACHE');

    const second = await request();
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({
      analystTargets: { mean: 215, median: 220 },
      cacheMetadata: { provider: 'yahoo_deep', freshness: 'fresh' }
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('serves last-known-good Yahoo research as explicitly stale during a failed refresh', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const stateStub = {
      fetch: vi.fn(async request => new URL(request.url).pathname === '/api/auth/verify'
        ? new Response(JSON.stringify({ user: { id: 'guest-stale-research', role: 'guest' } }), {
          status: 200, headers: { 'Content-Type': 'application/json' }
        })
        : new Response('{}', { status: 200 }))
    };
    const namespace = {
      idFromName: vi.fn().mockReturnValue('portfolio-state'),
      get: vi.fn().mockReturnValue(stateStub)
    };
    const values = new Map();
    const kv = {
      get: vi.fn(async (key, type) => {
        expect(type).toBe('json');
        return values.has(key) ? JSON.parse(values.get(key)) : null;
      }),
      put: vi.fn(async (key, value) => values.set(key, value)),
      delete: vi.fn(async key => values.delete(key))
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'Set-Cookie': 'A1=stale-cookie; Path=/' } }))
      .mockResolvedValueOnce(new Response('stale-crumb', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        quoteSummary: { result: [{ financialData: { targetMedianPrice: { raw: 250 } } }] }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const env = { PORTFOLIO_STATE_DO: namespace, PORTFOLIO_KV: kv };
    const request = () => worker.fetch(new Request('https://worker.test/?symbol=STALECACHE', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Auth': 'guest-session-token',
        Authorization: 'Bearer guest-session-token'
      }
    }), env);

    const first = await request();
    const original = await first.json();
    expect(original.cacheMetadata.freshness).toBe('fresh');

    now += 6 * 60 * 60 * 1000 + 1;
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'Set-Cookie': 'A1=retry-cookie; Path=/' } }))
      .mockResolvedValueOnce(new Response('retry-crumb', { status: 200 }))
      .mockResolvedValueOnce(new Response('upstream unavailable', { status: 503 }));

    const staleResponse = await request();
    expect(staleResponse.status).toBe(200);
    const stale = await staleResponse.json();
    expect(stale.analystTargets.median).toBe(250);
    expect(stale.cacheMetadata).toMatchObject({
      provider: 'yahoo_deep',
      fetchedAt: original.cacheMetadata.fetchedAt,
      freshness: 'stale'
    });
    expect(fetchMock).toHaveBeenCalledTimes(6);

    // Let the provider-wide cooldown expire and prove a successful retry clears it.
    now += 20_000;
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'Set-Cookie': 'A1=recovered-cookie; Path=/' } }))
      .mockResolvedValueOnce(new Response('recovered-crumb', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        quoteSummary: { result: [{ financialData: { targetMedianPrice: { raw: 260 } } }] }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const recoveredResponse = await request();
    expect(recoveredResponse.status).toBe(200);
    await expect(recoveredResponse.json()).resolves.toMatchObject({
      analystTargets: { median: 260 },
      cacheMetadata: { freshness: 'fresh' }
    });
    expect(fetchMock).toHaveBeenCalledTimes(9);
  });

  it('continues to reject guest POST requests outside the read-only Yahoo route', async () => {
    const stateStub = {
      fetch: vi.fn(async request => new URL(request.url).pathname === '/api/auth/verify'
        ? new Response(JSON.stringify({ user: { id: 'guest-market-data', role: 'guest' } }), {
          status: 200, headers: { 'Content-Type': 'application/json' }
        })
        : new Response('{}', { status: 200 }))
    };
    const namespace = {
      idFromName: vi.fn().mockReturnValue('portfolio-state'),
      get: vi.fn().mockReturnValue(stateStub)
    };
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=gemini', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Auth': 'guest-session-token',
        Authorization: 'Bearer guest-session-token'
      },
      body: JSON.stringify({ prompt: 'This must not reach a provider.' })
    }), { PORTFOLIO_STATE_DO: namespace });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'Guest accounts have read-only access.' });
    expect(stateStub.fetch).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});


describe('guest data isolation at the Worker boundary', () => {
  it('denies guest access to shared portfolio state and account-wide broker reads', async () => {
    const stateStub = {
      fetch: vi.fn(async (request) => {
        if (new URL(request.url).pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'guest-1', role: 'guest' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error('Protected request reached the state service.');
      })
    };
    const env = {
      PORTFOLIO_STATE_DO: {
        idFromName: vi.fn().mockReturnValue('portfolio-state'),
        get: vi.fn().mockReturnValue(stateStub)
      }
    };
    const headers = { 'X-App-Auth': 'guest-session-token', Authorization: 'Bearer guest-session-token' };

    const stateResponse = await worker.fetch(new Request('https://worker.test/api/state', { headers }), env);
    const historyResponse = await worker.fetch(new Request('https://worker.test/api/history', { headers }), env);
    const tradesResponse = await worker.fetch(new Request('https://worker.test/?action=freedom-trades', { headers }), env);
    const positionsResponse = await worker.fetch(new Request('https://worker.test/?action=freedom-positions', { headers }), env);
    const brokerReportResponse = await worker.fetch(new Request('https://worker.test/?action=freedom-net-assets-report&date=2026-12-22', { headers }), env);
    const ordersStreamResponse = await worker.fetch(new Request('https://worker.test/?action=freedom-orders-stream', { headers }), env);
    const portfolioSnapshotResponse = await worker.fetch(new Request('https://worker.test/?action=freedom-portfolio-snapshot', { headers }), env);
    const cashflowsResponse = await worker.fetch(new Request('https://worker.test/?action=freedom-cashflows', { headers }), env);
    const portfolioEventResponse = await worker.fetch(new Request('https://worker.test/?action=freedom-event-stream&event=portfolio', { headers }), env);
    const marketDepthResponse = await worker.fetch(new Request('https://worker.test/?action=freedom-market-depth&symbol=AAPL', { headers }), env);
    const opqResponse = await worker.fetch(new Request('https://worker.test/?action=freedom-opq', { headers }), env);
    const limitsProbeResponse = await worker.fetch(new Request('https://worker.test/?action=freedom-trading-limits-probe&instrumentId=40000019798', { headers }), env);

    expect(stateResponse.status).toBe(403);
    expect(historyResponse.status).toBe(403);
    expect(tradesResponse.status).toBe(403);
    expect(positionsResponse.status).toBe(403);
    expect(brokerReportResponse.status).toBe(403);
    expect(ordersStreamResponse.status).toBe(403);
    expect(portfolioSnapshotResponse.status).toBe(403);
    expect(cashflowsResponse.status).toBe(403);
    expect(portfolioEventResponse.status).toBe(403);
    expect(marketDepthResponse.status).toBe(403);
    expect(opqResponse.status).toBe(400);
    expect(limitsProbeResponse.status).toBe(400);
    expect(stateStub.fetch).toHaveBeenCalledTimes(12);
    expect(stateStub.fetch.mock.calls.every(([request]) => new URL(request.url).pathname === '/api/auth/verify')).toBe(true);
  });

  it('keeps public quote and Market Depth tickets available while the private TradeNet SID is locked', async () => {
    const retryAfterSeconds = 9 * 60 * 60;
    const requestedPaths = [];
    const stateStub = {
      fetch: vi.fn(async (request) => {
        const url = new URL(typeof request === 'string' ? request : request.url);
        requestedPaths.push(url.pathname);
        if (url.pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'admin-locked', role: 'admin' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.pathname === '/internal/freedom-tradenet-session') {
          return new Response(JSON.stringify({
            ok: false,
            error: 'TradeNet login is blocked by the provider. Use password recovery or contact broker support before retrying.',
            diagnostics: { phase: 'login_blocked_cooldown', retryAfterSeconds }
          }), {
            status: 423,
            headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfterSeconds) }
          });
        }
        if (url.pathname === '/internal/freedom-market-depth-stream-ticket') {
          return Response.json({ ok: true, ticket: 'd'.repeat(64), symbol: 'GOOGL.US', expiresAt: Date.now() + 60_000 });
        }
        if (url.pathname === '/internal/freedom-quote-stream-ticket') {
          return Response.json({ ok: true, ticket: 'c'.repeat(64), expiresAt: Date.now() + 60_000 });
        }
        throw new Error('Unexpected broker request while testing SID lockout: ' + url.pathname);
      })
    };
    const namespace = { idFromName: vi.fn((name) => name), get: vi.fn(() => stateStub) };
    const headers = { 'X-App-Auth': 'admin-session-token', Authorization: 'Bearer admin-session-token' };

    const accountResponse = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-account-stream-ticket', { headers }
    ), createWorkerStreamBindings(namespace, stateStub));
    expect(accountResponse.status).toBe(423);
    expect(accountResponse.headers.get('Retry-After')).toBe(String(retryAfterSeconds));
    expect(await accountResponse.json()).toMatchObject({
      ok: false,
      provider: 'Freedom TradeNet',
      diagnostics: { phase: 'login_blocked_cooldown', retryAfterSeconds }
    });

    const depthResponse = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-market-depth-stream-ticket&symbol=GOOGL', { headers }
    ), createWorkerStreamBindings(namespace, stateStub));
    expect(depthResponse.status).toBe(200);
    await expect(depthResponse.json()).resolves.toMatchObject({
      ok: true, ticket: 'd'.repeat(64), symbol: 'GOOGL.US'
    });

    const quoteResponse = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream-ticket&symbols=GOOGL.US', { headers }
    ), createWorkerStreamBindings(namespace, stateStub));
    expect(quoteResponse.status, JSON.stringify(await quoteResponse.clone().json())).toBe(200);
    await expect(quoteResponse.json()).resolves.toMatchObject({
      ok: true, ticket: 'c'.repeat(64), symbols: ['GOOGL.US']
    });

    expect(requestedPaths.filter(path => path === '/internal/freedom-tradenet-session')).toHaveLength(1);
    expect(requestedPaths.filter(path => path.includes('stream-ticket'))).toEqual([
      '/internal/freedom-market-depth-stream-ticket',
      '/internal/freedom-quote-stream-ticket'
    ]);
  });


  it("migrates the legacy cooldown before broker session use and routes streams to v3", async () => {
    const secret = "phase-four-internal-auth-secret-at-least-32-bytes";
    const legacyCooldown = { kind: "login_blocked", until: null };
    const legacyPaths = [];
    const brokerCalls = [];
    const stateStub = {
      fetch: vi.fn(async (request) => {
        const url = new URL(request.url);
        legacyPaths.push(url.pathname);
        if (url.pathname === "/api/auth/verify") {
          return new Response(JSON.stringify({ user: { id: "admin-phase-four", role: "admin" } }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (url.pathname === "/internal/freedom-tradenet-cooldown/export") {
          expect(request.headers.get("X-Portfolio-State-Assertion")).toMatch(/^[a-f0-9]{64}$/);
          return new Response(JSON.stringify({ ok: true, cooldown: legacyCooldown }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        throw new Error("Unexpected v1 route during broker migration: " + url.pathname);
      })
    };
    const brokerStub = {
      fetch: vi.fn(async (request) => {
        const url = new URL(request.url);
        brokerCalls.push({ path: url.pathname, method: request.method });
        expect(request.headers.get("X-Portfolio-State-Assertion")).toMatch(/^[a-f0-9]{64}$/);
        if (url.pathname === "/internal/freedom-tradenet-cooldown/migration" && request.method === "GET") {
          return new Response(JSON.stringify({ ok: true, migrated: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (url.pathname === "/internal/freedom-tradenet-cooldown/migration" && request.method === "POST") {
          await expect(request.json()).resolves.toEqual({ cooldown: legacyCooldown });
          return new Response(JSON.stringify({ ok: true, migrated: true, alreadyMigrated: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (url.pathname === "/internal/freedom-tradenet-session") {
          return new Response(JSON.stringify({ ok: true, sid: "s".repeat(48), expiresInSeconds: 1800 }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (url.pathname === "/internal/freedom-account-stream-ticket") {
          await expect(request.json()).resolves.toEqual({
            accountId: "admin-phase-four",
            role: "admin"
          });
          return new Response(JSON.stringify({ ok: true, ticket: "a".repeat(64), expiresAt: Date.now() + 60_000 }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        throw new Error("Unexpected v3 broker stream route: " + url.pathname);
      })
    };
    const namespace = (stub) => ({
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => stub)
    });

    const response = await worker.fetch(new Request(
      "https://worker.test/?action=freedom-account-stream-ticket",
      { headers: { "X-App-Auth": "admin-phase-four-session", Authorization: "Bearer admin-phase-four-session" } }
    ), {
      ENVIRONMENT: "production",
      TENANT_INTERNAL_AUTH_SECRET: secret,
      PORTFOLIO_STATE_DO: namespace(stateStub),
      BROKER_STREAM_DO: namespace(brokerStub)
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      provider: "Freedom TradeNet",
      ticket: "a".repeat(64)
    });
    expect(legacyPaths).toEqual([
      "/api/auth/verify",
      "/internal/freedom-tradenet-cooldown/export"
    ]);
    expect(brokerCalls).toEqual([
      { path: "/internal/freedom-tradenet-cooldown/migration", method: "GET" },
      { path: "/internal/freedom-tradenet-cooldown/migration", method: "POST" },
      { path: "/internal/freedom-tradenet-session", method: "GET" },
      { path: "/internal/freedom-account-stream-ticket", method: "POST" }
    ]);
  });

  it('issues a one-use public quote socket ticket for the authenticated guest account', async () => {
    const stateStub = {
      fetch: vi.fn(async (request) => {
        const url = new URL(typeof request === 'string' ? request : request.url);
        if (url.pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'guest-7', role: 'guest' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.pathname === '/internal/freedom-tradenet-session') {
          return new Response(JSON.stringify({ ok: true, sid: 's'.repeat(48), expiresInSeconds: 1800 }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.pathname === '/internal/freedom-quote-stream-ticket') {
          const body = await request.json();
          expect(body).toEqual({
            accountId: 'guest-7',
            role: 'guest',
            symbols: ['GOOGL.US', 'AAPL.US'],
            batchProtocolVersion: 1
          });
          return new Response(JSON.stringify({
            ok: true, ticket: 'a'.repeat(64), expiresAt: Date.now() + 60_000
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error('Unexpected Durable Object path: ' + url.pathname);
      })
    };
    const namespace = {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => stateStub)
    };
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream-ticket&symbols=GOOGL.US%2CAAPL.US&batchProtocolVersion=1',
      { headers: { 'X-App-Auth': 'guest-session-token', Authorization: 'Bearer guest-session-token' } }
    ), createWorkerStreamBindings(namespace, stateStub));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      ticket: 'a'.repeat(64),
      symbols: ['GOOGL.US', 'AAPL.US']
    });
    expect(namespace.idFromName).toHaveBeenCalledWith('portfolio_state');
  });

  it('issues a ticker-scoped Market Depth socket ticket only for authenticated administrators', async () => {
    let role = 'admin';
    const stateStub = {
      fetch: vi.fn(async request => {
        const url = new URL(typeof request === 'string' ? request : request.url);
        if (url.pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'admin-2', role } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.pathname === '/internal/freedom-tradenet-session') {
          return new Response(JSON.stringify({ ok: true, sid: 's'.repeat(48), expiresInSeconds: 1800 }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.pathname === '/internal/freedom-market-depth-stream-ticket') {
          expect(await request.json()).toEqual({
            accountId: 'admin-2',
            role: 'admin',
            symbol: 'GOOGL.US',
            batchProtocolVersion: 1
          });
          return new Response(JSON.stringify({
            ok: true, ticket: 'f'.repeat(64), expiresAt: Date.now() + 60_000, symbol: 'GOOGL.US'
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error('Unexpected Durable Object path: ' + url.pathname);
      })
    };
    const namespace = {
      idFromName: vi.fn(name => name),
      get: vi.fn(() => stateStub)
    };
    const request = () => worker.fetch(new Request(
      'https://worker.test/?action=freedom-market-depth-stream-ticket&symbol=googl&batchProtocolVersion=1',
      { headers: { 'X-App-Auth': 'admin-session-token', Authorization: '******' } }
    ), createWorkerStreamBindings(namespace, stateStub));

    const response = await request();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      ticket: 'f'.repeat(64),
      symbol: 'GOOGL.US'
    });

    role = 'guest';
    const guestResponse = await request();
    expect(guestResponse.status).toBe(403);
  });

  it('allows guests to receive the sanitized public q quote stream through the server-side broker session', async () => {
    const listeners = new Map();
    const socket = {
      addEventListener: vi.fn((name, callback) => {
        const callbacks = listeners.get(name) || [];
        callbacks.push(callback);
        listeners.set(name, callbacks);
      }),
      accept: vi.fn(),
      send: vi.fn((message) => {
        expect(JSON.parse(message)).toEqual(['quotes', ['GOOGL.US']]);
        queueMicrotask(() => {
          for (const callback of listeners.get('message') || []) {
            callback({ data: JSON.stringify(['userData', { isDemo: false, mode: 'prod' }]) });
            callback({ data: JSON.stringify(['q', {
              c: 'GOOGL.US', ltp: 280.55, pp: 279.84, chg: 0.71,
              pcp: 0.25, bbp: 280.5, bap: 280.6, vol: 1234,
              ltt: '2026-11-03T10:00:00', UTCOffset: -300
            }]) });
          }
        });
      }),
      close: vi.fn()
    };
    const fetchMock = vi.fn().mockResolvedValue({
      status: 101, headers: new Headers(), webSocket: socket
    });
    vi.stubGlobal('fetch', fetchMock);

    const stateStub = {
      fetch: vi.fn(async (request) => {
        const requestUrl = typeof request === 'string' ? request : request.url;
        const pathname = new URL(requestUrl).pathname;
        if (pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'guest-1', role: 'guest' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (pathname === '/internal/freedom-tradenet-session') {
          return new Response(JSON.stringify({ ok: true, sid: 's'.repeat(48), expiresInSeconds: 1800 }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error('Unexpected Durable Object path: ' + pathname);
      })
    };
    const namespace = {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => stateStub)
    };
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-quote-stream&symbol=GOOGL.US',
      { headers: { 'X-App-Auth': 'guest-session-token', Authorization: 'Bearer guest-session-token' } }
    ), createWorkerStreamBindings(namespace, stateStub));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      source: 'authenticated_websocket',
      symbol: 'GOOGL.US',
      data: { q: [{ c: 'GOOGL.US', ltp: 280.55, bbp: 280.5, bap: 280.6 }] }
    });
    expect(namespace.idFromName).toHaveBeenCalledWith('portfolio_state');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(socket.close).toHaveBeenCalled();
  });

  it('preserves TradeNet login lockout status for market status and portfolio snapshot diagnostics', async () => {
    const retryAfterSeconds = 9 * 60 * 60;
    const stateStub = {
      fetch: vi.fn(async (request) => {
        const url = new URL(typeof request === 'string' ? request : request.url);
        if (url.pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'admin-locked', role: 'admin' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.pathname === '/internal/freedom-tradenet-session') {
          return new Response(JSON.stringify({
            ok: false,
            error: 'TradeNet login is blocked by the provider. Use password recovery or contact broker support before retrying.',
            diagnostics: { phase: 'login_blocked_cooldown', retryAfterSeconds }
          }), {
            status: 423,
            headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfterSeconds) }
          });
        }
        throw new Error('Unexpected Durable Object path: ' + url.pathname);
      })
    };
    const namespace = { idFromName: vi.fn((name) => name), get: vi.fn(() => stateStub) };
    const headers = {
      'X-App-Auth': 'admin-session-token',
      Authorization: 'Bearer admin-session-token'
    };

    const marketStatus = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-market-status', { headers }
    ), createWorkerStreamBindings(namespace, stateStub));
    const portfolioSnapshot = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-portfolio-snapshot', { headers }
    ), createWorkerStreamBindings(namespace, stateStub));

    for (const response of [marketStatus, portfolioSnapshot]) {
      expect(response.status).toBe(423);
      expect(response.headers.get('Retry-After')).toBe(String(retryAfterSeconds));
      expect(await response.json()).toMatchObject({
        ok: false,
        error: expect.stringContaining('TradeNet login is blocked'),
        diagnostics: { phase: 'login_blocked_cooldown', retryAfterSeconds }
      });
    }
    expect(namespace.idFromName).toHaveBeenCalledWith('portfolio_state');
    expect(stateStub.fetch.mock.calls.filter(([request]) =>
      new URL(typeof request === 'string' ? request : request.url).pathname === '/internal/freedom-tradenet-session'
    )).toHaveLength(2);
  });

  it('allows guests to read public markets events but not private portfolio events', async () => {
    const makeSocket = (event, payload) => {
      const listeners = new Map();
      const socket = {
        addEventListener: vi.fn((name, callback) => {
          const callbacks = listeners.get(name) || [];
          callbacks.push(callback);
          listeners.set(name, callbacks);
        }),
        accept: vi.fn(),
        send: vi.fn((message) => {
          expect(JSON.parse(message)).toEqual([event]);
          queueMicrotask(() => {
            for (const callback of listeners.get('message') || []) {
              callback({ data: JSON.stringify(['userData', { isDemo: false, mode: 'prod' }]) });
              callback({ data: JSON.stringify([event, payload]) });
            }
          });
        }),
        close: vi.fn()
      };
      return socket;
    };
    const socket = makeSocket('markets', {
      m: [{ n: 'NASDAQ', n2: 'NASDAQ', s: 'OPEN', o: '09:30:00', c: '16:00:00', dt: -420 }],
      t: '2026-11-03T10:00:00'
    });
    const fetchMock = vi.fn().mockResolvedValue({
      status: 101, headers: new Headers(), webSocket: socket
    });
    vi.stubGlobal('fetch', fetchMock);
    const stateStub = {
      fetch: vi.fn(async (request) => {
        const requestUrl = typeof request === 'string' ? request : request.url;
        const pathname = new URL(requestUrl).pathname;
        if (pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'guest-1', role: 'guest' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (pathname === '/internal/freedom-tradenet-session') {
          return new Response(JSON.stringify({ ok: true, sid: 's'.repeat(48), expiresInSeconds: 1800 }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error('Unexpected Durable Object path: ' + pathname);
      })
    };
    const namespace = { idFromName: vi.fn((name) => name), get: vi.fn(() => stateStub) };
    const headers = { 'X-App-Auth': 'guest-session-token', Authorization: 'Bearer guest-session-token' };

    const marketsResponse = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-market-status&event=markets', { headers }
    ), createWorkerStreamBindings(namespace, stateStub));
    expect(marketsResponse.status).toBe(200);
    const marketBody = await marketsResponse.json();
    expect(marketBody).toMatchObject({
      ok: true,
      marketStatus: {
        market: 'US equities', code: 'US', status: 'MARKET', source: 'US_EXCHANGES',
        name: 'NASDAQ', providerStatus: 'OPEN',
        openTime: '09:30:00', closeTime: '16:00:00',
        timezoneOffset: -420, providerTime: '2026-11-03T10:00:00',
        exchanges: [{
          name: 'NASDAQ', code: 'NASDAQ', providerStatus: 'OPEN',
          openTime: '09:30:00', closeTime: '16:00:00', timezoneOffset: -420
        }]
      }
    });
    expect(JSON.stringify(marketBody)).not.toContain('s'.repeat(48));
    expect(marketBody).not.toHaveProperty('serverTime');

    const diagnosticResponse = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-event-stream&event=markets', { headers }
    ), createWorkerStreamBindings(namespace, stateStub));
    expect(diagnosticResponse.status).toBe(403);

    const portfolioResponse = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-event-stream&event=portfolio', { headers }
    ), createWorkerStreamBindings(namespace, stateStub));
    expect(portfolioResponse.status).toBe(403);

    const limitsProbeResponse = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-trading-limits-probe', { headers }
    ), createWorkerStreamBindings(namespace, stateStub));
    expect(limitsProbeResponse.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stateStub.fetch.mock.calls.filter(([request]) => {
      const requestUrl = typeof request === 'string' ? request : request.url;
      return new URL(requestUrl).pathname === '/api/auth/verify';
    })).toHaveLength(4);
  });

  it('routes the guest endpoint without exposing the shared-state route', async () => {
    const stateStub = {
      fetch: vi.fn(async (request) => {
        const requestUrl = typeof request === 'string' ? request : request.url;
        const pathname = new URL(requestUrl).pathname;
        if (pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'guest-1', role: 'guest' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (pathname === '/api/guest-portfolio') {
          return new Response(JSON.stringify({ snapshot: { updatedAt: 10, tranches: [] }, revision: 2 }), {
            status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
          });
        }
        throw new Error('Unexpected Durable Object path: ' + pathname);
      })
    };
    const response = await worker.fetch(new Request('https://worker.test/api/guest-portfolio', {
      headers: { 'X-App-Auth': 'guest-session-token', Authorization: 'Bearer guest-session-token' }
    }), {
      PORTFOLIO_STATE_DO: {
        idFromName: vi.fn().mockReturnValue('portfolio-state'),
        get: vi.fn().mockReturnValue(stateStub)
      }
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      snapshot: { updatedAt: 10, tranches: [] },
      revision: 2
    });
    expect(stateStub.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/auth/verify', '/api/guest-portfolio'
    ]);
  });
});

describe('Durable Object persistent quote stream tickets and q forwarding', () => {
  function createStorage() {
    const values = new Map();
    const storage = {
      get: vi.fn(async (key) => values.get(key)),
      put: vi.fn(async (key, value) => values.set(key, value)),
      delete: vi.fn(async (key) => values.delete(key)),
      transaction: vi.fn(async (callback) => callback({
        get: async (key) => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async (key) => values.delete(key)
      }))
    };
    return { storage, values };
  }

  it('consumes quote tickets exactly once and rejects a replay', async () => {
    const { storage } = createStorage();
    const store = new BrokerStreamDO({ storage }, {});
    const issuedResponse = await store.handleFreedomQuoteStreamTicketRequest(new Request(
      'https://state.test/internal/freedom-quote-stream-ticket',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: 'guest-1', role: 'guest', symbols: ['GOOGL.US', 'AAPL.US']
        })
      }
    ));
    expect(issuedResponse.status).toBe(200);
    const issued = await issuedResponse.json();
    expect(issued.ok).toBe(true);
    expect(issued.ticket).toMatch(/^[a-f0-9]{64}$/);

    await expect(store.consumeFreedomQuoteStreamTicket(issued.ticket)).resolves.toEqual({
      accountId: 'guest-1',
      role: 'guest',
      symbols: ['GOOGL.US', 'AAPL.US']
    });
    await expect(store.consumeFreedomQuoteStreamTicket(issued.ticket)).resolves.toBeNull();

    const batchResponse = await store.handleFreedomQuoteStreamTicketRequest(new Request(
      'https://state.test/internal/freedom-quote-stream-ticket',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: 'guest-1', role: 'guest', symbols: ['GOOGL.US'], batchProtocolVersion: 1
        })
      }
    ));
    const batchTicket = await batchResponse.json();
    await expect(store.consumeFreedomQuoteStreamTicket(batchTicket.ticket)).resolves.toEqual({
      accountId: 'guest-1',
      role: 'guest',
      symbols: ['GOOGL.US'],
      batchProtocolVersion: 1
    });
  });

  it('shares one authenticated upstream q connection and forwards only allowlisted quote fields', async () => {
    const listeners = new Map();
    const upstream = {
      addEventListener: vi.fn((name, callback) => {
        const callbacks = listeners.get(name) || [];
        callbacks.push(callback);
        listeners.set(name, callbacks);
      }),
      accept: vi.fn(),
      send: vi.fn((message) => {
        expect(JSON.parse(message)).toEqual(['quotes', ['GOOGL.US']]);
        queueMicrotask(() => {
          for (const callback of listeners.get('message') || []) {
            callback({ data: JSON.stringify(['userData', { isDemo: false, mode: 'prod' }]) });
            callback({ data: JSON.stringify(['q', {
              c: 'GOOGL.US', ltp: 280.55, pp: 279.84, chg: 0.71,
              bbp: 280.5, bap: 280.6, ltt: '2026-11-03T10:00:00',
              UTCOffset: -300, owner_login: 'private-login',
              account: 'private-account', raw_secret: 'must-not-forward'
            }]) });
          }
        });
      }),
      close: vi.fn(),
      readyState: 1
    };
    const browserMessages = [];
    const browserClient = {
      readyState: 1,
      deserializeAttachment: () => ({ symbols: ['GOOGL.US'], role: 'guest', accountId: 'guest-1' }),
      send: vi.fn((message) => browserMessages.push(JSON.parse(message)))
    };
    const sockets = [browserClient];
    const { storage } = createStorage();
    const ctx = {
      storage,
      getWebSockets: vi.fn(() => sockets)
    };
    const store = new BrokerStreamDO(ctx, {
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce({ status: 101, webSocket: upstream, headers: new Headers() });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await store.ensureFreedomQuoteUpstream(['GOOGL.US']);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);
      expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(false);
      expect(upstream.accept).toHaveBeenCalled();
      expect(browserMessages).toContainEqual(expect.objectContaining({
        type: 'quote',
        symbol: 'GOOGL.US',
        data: expect.objectContaining({ c: 'GOOGL.US', ltp: 280.55, bbp: 280.5, bap: 280.6 })
      }));
      const serialized = JSON.stringify(browserMessages);
      expect(serialized).not.toContain('private-login');
      expect(serialized).not.toContain('private-account');
      expect(serialized).not.toContain('must-not-forward');
      expect(store.freedomQuoteUpstreamReady).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rebuilds the shared q connection when active browser clients drop previously subscribed tickers', async () => {
    let activeSymbols = ['GOOGL.US', 'AAPL.US'];
    const browserClient = {
      readyState: 1,
      deserializeAttachment: () => ({ symbols: activeSymbols, role: 'guest', accountId: 'guest-1' }),
      send: vi.fn()
    };
    const sockets = [browserClient];
    const upstreams = [];
    const makeUpstream = (expectedSymbols) => {
      const listeners = new Map();
      const upstream = {
        addEventListener: vi.fn((name, callback) => {
          const callbacks = listeners.get(name) || [];
          callbacks.push(callback);
          listeners.set(name, callbacks);
        }),
        accept: vi.fn(),
        send: vi.fn((message) => {
          expect(JSON.parse(message)).toEqual(['quotes', expectedSymbols]);
          queueMicrotask(() => {
            const callbacks = listeners.get('message') || [];
            const deliver = (packet) => callbacks.forEach((callback) =>
              callback({ data: JSON.stringify(packet) })
            );
            deliver(['userData', { isDemo: false, real: true, mode: 'prod' }]);
            expectedSymbols.forEach((symbol, index) => deliver(['q', {
              c: symbol, ltp: 280 + index, pp: 279, chg: 1
            }]));
          });
        }),
        close: vi.fn(),
        readyState: 1
      };
      upstreams.push(upstream);
      return upstream;
    };
    const { storage } = createStorage();
    const ctx = {
      storage,
      getWebSockets: vi.fn(() => sockets)
    };
    const store = new BrokerStreamDO(ctx, {
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockImplementationOnce(async () => ({
        status: 101, webSocket: makeUpstream(['AAPL.US', 'GOOGL.US']), headers: new Headers()
      }))
      .mockImplementationOnce(async () => ({
        status: 101, webSocket: makeUpstream(['AAPL.US']), headers: new Headers()
      }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await store.ensureFreedomQuoteUpstream(activeSymbols);
      expect(store.freedomQuoteSubscribedSymbols).toEqual(new Set(['AAPL.US', 'GOOGL.US']));
      expect(store.freedomQuoteLastBySymbol.has('GOOGL.US')).toBe(true);
      expect(store.freedomQuoteLastBySymbol.has('AAPL.US')).toBe(true);

      activeSymbols = ['AAPL.US'];
      await store.ensureFreedomQuoteUpstream();

      expect(upstreams).toHaveLength(2);
      expect(upstreams[0].close).toHaveBeenCalledWith(1000, 'Quote subscription set changed');
      expect(upstreams[1].send).toHaveBeenCalledWith(JSON.stringify(['quotes', ['AAPL.US']]));
      expect(store.freedomQuoteSubscribedSymbols).toEqual(new Set(['AAPL.US']));
      expect(store.freedomQuoteLastBySymbol.has('GOOGL.US')).toBe(false);
      expect(store.freedomQuoteLastBySymbol.has('AAPL.US')).toBe(true);
      expect(store.freedomQuoteUpstreamReady).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Durable Object private portfolio and orders stream', () => {
  function createStorage() {
    const values = new Map();
    return {
      values,
      storage: {
        get: vi.fn(async (key) => values.get(key)),
        put: vi.fn(async (key, value) => values.set(key, value)),
        delete: vi.fn(async (key) => values.delete(key)),
        transaction: vi.fn(async (callback) => callback({
          get: async (key) => values.get(key),
          put: async (key, value) => values.set(key, value),
          delete: async (key) => values.delete(key)
        }))
      }
    };
  }

  it('issues admin-only, single-use account stream tickets', async () => {
    const { storage } = createStorage();
    const store = new BrokerStreamDO({ storage }, {});
    const guest = await store.handleFreedomAccountStreamTicketRequest(new Request(
      'https://state.test/internal/freedom-account-stream-ticket',
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'guest-1', role: 'guest' }) }
    ));
    expect(guest.status).toBe(403);

    const response = await store.handleFreedomAccountStreamTicketRequest(new Request(
      'https://state.test/internal/freedom-account-stream-ticket',
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'admin-1', role: 'admin' }) }
    ));
    expect(response.status).toBe(200);
    const { ticket } = await response.json();
    expect(ticket).toMatch(/^[a-f0-9]{64}$/);
    await expect(store.consumeFreedomAccountStreamTicket(ticket)).resolves.toEqual({
      accountId: 'admin-1', role: 'admin'
    });
    await expect(store.consumeFreedomAccountStreamTicket(ticket)).resolves.toBeNull();

    const batchResponse = await store.handleFreedomAccountStreamTicketRequest(new Request(
      'https://state.test/internal/freedom-account-stream-ticket',
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'admin-1', role: 'admin', batchProtocolVersion: 1 }) }
    ));
    const batchTicket = await batchResponse.json();
    await expect(store.consumeFreedomAccountStreamTicket(batchTicket.ticket)).resolves.toEqual({
      accountId: 'admin-1', role: 'admin', batchProtocolVersion: 1
    });
  });

  it('subscribes to portfolio and order updates and forwards sanitized snapshots and fills', async () => {
    const listeners = new Map();
    const upstream = {
      addEventListener: vi.fn((name, callback) => {
        const callbacks = listeners.get(name) || [];
        callbacks.push(callback);
        listeners.set(name, callbacks);
      }),
      accept: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
      readyState: 1
    };
    upstream.send.mockImplementation(() => {
      queueMicrotask(() => {
        const callbacks = listeners.get('message') || [];
        const sendEvent = (packet) => callbacks.forEach((callback) =>
          callback({ data: JSON.stringify(packet) })
        );
        sendEvent(['userData', { isDemo: false, real: true, mode: 'prod', authLogin: 'broker-login', owner_login: 'private-login' }]);
        sendEvent(['portfolio', {
          loaded: true,
          acc: [
            { curr: 'USD', s: '9000', forecast_in: '10', forecast_out: '5', t2_in: '0', t2_out: '0' },
            { curr: 'EUR', s: '500', private_account: 'hidden' }
          ],
          pos: [{
            i: 'GOOGL.US', name: 'Alphabet', q: 50, curr: 'USD',
            mkt_price: 294, market_value: 14700, bal_price_a: 337.7,
            profit_close: -2185, acc_pos_id: 77, owner_login: 'private-login'
          }]
        }]);
        sendEvent(['orders', [{
          order_id: 7001, instr: 'GOOGL.US', oper: 2, type: 2, p: 353,
          q: 10, leaves_qty: 10, stat: 10, date: '2026-11-03T09:30:00',
          owner_login: 'private-login',
          trade: [{
            id: 9001, date: '2026-11-03T09:31:00', p: 352.5, q: 2,
            v: 705, profit: 0, acd: 0, fv: 1, go_sum: 100,
            owner_login: 'private-login'
          }]
        }]]);
      });
    });

    const browserMessages = [];
    const accountClient = {
      readyState: 1,
      deserializeAttachment: () => ({ accountId: 'admin-1', role: 'admin', stream: 'account' }),
      send: vi.fn((message) => browserMessages.push(JSON.parse(message)))
    };
    const { storage } = createStorage();
    const ctx = {
      storage,
      getWebSockets: vi.fn((tag) => tag === 'freedom-tradenet-account' ? [accountClient] : [])
    };
    const store = new BrokerStreamDO(ctx, {
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce({ status: 101, webSocket: upstream, headers: new Headers() });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await store.ensureFreedomAccountUpstream();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);
      expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(false);
      expect(upstream.accept).toHaveBeenCalled();
      expect(upstream.send.mock.calls.map(([payload]) => JSON.parse(payload))).toEqual([
        ['portfolio'], ['orders']
      ]);
      const portfolio = browserMessages.find((message) => message.type === 'portfolio');
      expect(portfolio.data.data.result.ps).toMatchObject({
        loaded: true,
        acc: [{ curr: 'USD', s: 9000 }],
        pos: [{ i: 'GOOGL.US', q: 50 }]
      });
      const orders = browserMessages.find((message) => message.type === 'orders');
      expect(orders.data.data.orders.order[0]).toMatchObject({
        order_id: '7001', instr: 'GOOGL.US', oper: 2, p: 353
      });
      expect(orders.data.data.trades.trade[0]).toMatchObject({
        id: '9001', order_id: '7001', instr: 'GOOGL.US', side: 'BUY', p: 352.5, q: 2
      });
      const serialized = JSON.stringify(browserMessages);
      expect(serialized).not.toContain('private-login');
      expect(serialized).not.toContain('hidden');
      expect(store.freedomAccountUpstreamReady).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects malformed-only and mixed orders events without mutating the last valid snapshot', () => {
    const { storage } = createStorage();
    const store = new BrokerStreamDO({ storage }, {});
    store.freedomAccountOrdersById.set('existing-1', {
      order_id: 'existing-1', instr: 'AAPL.US', stat: 'active', trade: []
    });
    store.freedomAccountOrdersSnapshotReceived = false;
    const client = {
      readyState: 1,
      deserializeAttachment: () => ({ accountId: 'admin-1', role: 'admin', stream: 'account' }),
      send: vi.fn()
    };
    store.getFreedomAccountClients = () => [client];
    store.queueFreedomSocketData = vi.fn();
    store.broadcastFreedomAccountStatus = vi.fn();
    store.recordFreedomUpstreamFailure = vi.fn();

    expect(store.sanitizeFreedomOrderStreamPayload([
      { order_id: 2, instr: '   ', oper: 3 }
    ])).toBeNull();
    expect(store.sanitizeFreedomOrderStreamPayload([
      { order_id: 2, instr: 'MSFT.US', oper: 3, q: 1 },
      { order_id: 3, instr: null, oper: 1, q: 2 }
    ])).toBeNull();
    store.processFreedomAccountEvent('orders', [
      { order_id: 2, instr: 'MSFT.US', oper: 3, q: 1 },
      { order_id: 3, instr: null, oper: 1, q: 2 }
    ]);

    expect([...store.freedomAccountOrdersById.keys()]).toEqual(['existing-1']);
    expect(store.freedomAccountOrdersSnapshotReceived).toBe(false);
    expect(store.queueFreedomSocketData).not.toHaveBeenCalled();
    expect(store.broadcastFreedomAccountStatus).toHaveBeenCalledWith('reconnecting');
    expect(store.recordFreedomUpstreamFailure).toHaveBeenCalledWith('account');
  });

  it('rejects retained order and fill caps without partially mutating the last-known-good snapshot', () => {
    const { storage } = createStorage();
    const store = new BrokerStreamDO({ storage }, {});
    store.freedomAccountOrdersById = new Map(Array.from({ length: 1000 }, (_, index) => [
      'existing-' + index,
      { order_id: 'existing-' + index, instr: 'AAPL.US', trade: [] }
    ]));
    expect(store.sanitizeFreedomOrderStreamPayload([
      { order_id: 'new-order', instr: 'MSFT.US' }
    ])).toBeNull();
    expect(store.freedomAccountOrdersById.size).toBe(1000);
    expect(store.freedomAccountOrdersById.has('new-order')).toBe(false);
    expect(store.freedomAccountOrdersSnapshotReceived).toBe(false);

    const fillStore = new BrokerStreamDO({ storage }, {});
    const existingFills = Array.from({ length: 1000 }, (_, index) => ({ id: 'fill-' + index }));
    fillStore.freedomAccountOrdersById.set('order-1', {
      order_id: 'order-1', instr: 'AAPL.US', trade: existingFills
    });
    expect(fillStore.sanitizeFreedomOrderStreamPayload([{
      order_id: 'order-1', instr: 'AAPL.US', trade: [{ id: 'fill-over-cap' }]
    }])).toBeNull();
    expect(fillStore.freedomAccountOrdersById.get('order-1').trade).toHaveLength(1000);
    expect(fillStore.freedomAccountOrdersSnapshotReceived).toBe(false);
  });

  it('rejects a global fill collection above the response cap without marking it complete', () => {
    const { storage } = createStorage();
    const store = new BrokerStreamDO({ storage }, {});
    const rows = Array.from({ length: 500 }, (_, orderIndex) => ({
      order_id: 'order-' + orderIndex,
      instr: 'AAPL.US',
      trade: Array.from({ length: 11 }, (_, tradeIndex) => ({
        id: 'fill-' + orderIndex + '-' + tradeIndex
      }))
    }));

    expect(store.sanitizeFreedomOrderStreamPayload(rows)).toBeNull();
    expect(store.freedomAccountOrdersById.size).toBe(0);
    expect(store.freedomAccountOrdersSnapshotReceived).toBe(false);
  });

  it('rejects truncated and malformed embedded-fill snapshots without partial order accumulation', () => {
    const { storage } = createStorage();
    const store = new BrokerStreamDO({ storage }, {});
    const tooManyRows = Array.from({ length: 501 }, (_, index) => ({
      order_id: index + 1, instr: 'AAPL.US'
    }));

    expect(store.sanitizeFreedomOrderStreamPayload(tooManyRows)).toBeNull();
    expect(store.sanitizeFreedomOrderStreamPayload([{
      order_id: 1,
      instr: 'AAPL.US',
      trade: [{ id: 10 }, null]
    }])).toBeNull();
    expect(store.freedomAccountOrdersById.size).toBe(0);
    expect(store.freedomAccountOrdersSnapshotReceived).toBe(false);
  });

  it('continues to accept a legitimate empty orders snapshot as an authoritative clear', () => {
    const { storage } = createStorage();
    const store = new BrokerStreamDO({ storage }, {});
    store.freedomAccountOrdersById.set('existing-1', {
      order_id: 'existing-1', instr: 'AAPL.US', stat: 'active', trade: []
    });

    expect(store.sanitizeFreedomOrderStreamPayload([])).toEqual({
      data: { orders: { order: [] }, trades: { trade: [] } }
    });
    expect(store.freedomAccountOrdersById.size).toBe(0);
    expect(store.freedomAccountOrdersSnapshotReceived).toBe(true);
  });

});

describe('Durable Object TradeNet rejected SID recovery', () => {
  function makeStore() {
    const values = new Map();
    const storage = {
      get: async key => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async key => values.delete(key),
      transaction: async callback => callback({
        get: async key => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async key => values.delete(key)
      })
    };
    return new BrokerStreamDO({ storage }, {});
  }

  function stubRejectedUpgrade(status) {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      status,
      webSocket: null,
      headers: new Headers()
    }));
  }

  it.each([401, 403])('invalidates the cached SID rejected by the account stream upgrade (%i)', async status => {
    const store = makeStore();
    store.freedomTradeNetSession = { sid: 's'.repeat(48), expiresAt: Date.now() + 60_000 };
    stubRejectedUpgrade(status);
    try {
      await expect(store.connectFreedomAccountUpstream()).rejects.toMatchObject({ status });
      expect(store.freedomTradeNetSession).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([401, 403])('invalidates the cached SID rejected by the quote stream upgrade (%i)', async status => {
    const store = makeStore();
    store.freedomTradeNetSession = { sid: 'q'.repeat(48), expiresAt: Date.now() + 60_000 };
    stubRejectedUpgrade(status);
    try {
      await expect(store.connectFreedomQuoteUpstream(['AAPL.US'])).rejects.toMatchObject({ status });
      expect(store.freedomTradeNetSession).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([401, 403])('invalidates the cached SID rejected by the Market Depth upgrade (%i)', async status => {
    const store = makeStore();
    store.freedomTradeNetSession = { sid: 'd'.repeat(48), expiresAt: Date.now() + 60_000 };
    const session = { streamId: 'stream-1', symbol: 'AAPL.US' };
    store.freedomDepthStreams.set(session.streamId, session);
    stubRejectedUpgrade(status);
    try {
      await expect(store.connectFreedomMarketDepthUpstream(session)).rejects.toMatchObject({ status });
      expect(store.freedomTradeNetSession).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('closes a late upstream Market Depth socket when the browser session has ended', async () => {
    const store = makeStore();
    store.freedomTradeNetSession = { sid: 'd'.repeat(48), expiresAt: Date.now() + 60_000 };
    const session = { streamId: 'closed-before-upgrade', symbol: 'AAPL.US' };
    store.freedomDepthStreams.set(session.streamId, session);
    let resolveUpgrade;
    const upgrade = new Promise(resolve => { resolveUpgrade = resolve; });
    vi.stubGlobal('fetch', vi.fn(() => upgrade));

    try {
      const connecting = store.connectFreedomMarketDepthUpstream(session);
      await Promise.resolve();
      await Promise.resolve();
      store.freedomDepthStreams.delete(session.streamId);
      const socket = { close: vi.fn() };
      resolveUpgrade({ status: 101, webSocket: socket, headers: new Headers() });

      await expect(connecting).rejects.toThrow('Market Depth session was closed before TradeNet connected.');
      expect(socket.close).toHaveBeenCalledWith(
        1000,
        'Market Depth session closed before TradeNet connected'
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not invalidate a newer SID when an older in-flight socket upgrade is rejected', async () => {
    const store = makeStore();
    store.freedomTradeNetSession = { sid: 'o'.repeat(48), expiresAt: Date.now() + 60_000 };
    const replacement = { sid: 'n'.repeat(48), expiresAt: Date.now() + 60_000 };
    vi.stubGlobal('fetch', vi.fn(async () => {
      store.freedomTradeNetSession = replacement;
      return { status: 401, webSocket: null, headers: new Headers() };
    }));
    try {
      await expect(store.connectFreedomQuoteUpstream(['AAPL.US'])).rejects.toMatchObject({ status: 401 });
      expect(store.freedomTradeNetSession).toBe(replacement);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Durable Object administrator Market Depth live stream', () => {
  function createStorage() {
    const values = new Map();
    return {
      storage: {
        get: vi.fn(async key => values.get(key)),
        put: vi.fn(async (key, value) => values.set(key, value)),
        delete: vi.fn(async key => values.delete(key)),
        transaction: vi.fn(async callback => callback({
          get: async key => values.get(key),
          put: async (key, value) => values.set(key, value),
          delete: async key => values.delete(key)
        })),
        setAlarm: vi.fn(async () => undefined),
        deleteAlarm: vi.fn(async () => undefined)
      }
    };
  }

  it('issues ticker-bound single-use tickets only for administrators', async () => {
    const { storage } = createStorage();
    const store = new BrokerStreamDO({ storage }, {});
    const guest = await store.handleFreedomMarketDepthStreamTicketRequest(new Request(
      'https://state.test/internal/freedom-market-depth-stream-ticket',
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'guest-1', role: 'guest', symbol: 'AAPL' }) }
    ));
    expect(guest.status).toBe(403);

    const response = await store.handleFreedomMarketDepthStreamTicketRequest(new Request(
      'https://state.test/internal/freedom-market-depth-stream-ticket',
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'admin-1', role: 'admin', symbol: 'googl' }) }
    ));
    expect(response.status).toBe(200);
    const issued = await response.json();
    expect(issued).toMatchObject({ ok: true, symbol: 'GOOGL.US' });
    await expect(store.consumeFreedomMarketDepthStreamTicket(issued.ticket)).resolves.toEqual({
      accountId: 'admin-1', role: 'admin', symbol: 'GOOGL.US'
    });
    await expect(store.consumeFreedomMarketDepthStreamTicket(issued.ticket)).resolves.toBeNull();

    const batchResponse = await store.handleFreedomMarketDepthStreamTicketRequest(new Request(
      'https://state.test/internal/freedom-market-depth-stream-ticket',
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: 'admin-1', role: 'admin', symbol: 'AAPL.US', batchProtocolVersion: 1
        }) }
    ));
    const batchTicket = await batchResponse.json();
    await expect(store.consumeFreedomMarketDepthStreamTicket(batchTicket.ticket)).resolves.toEqual({
      accountId: 'admin-1', role: 'admin', symbol: 'AAPL.US', batchProtocolVersion: 1
    });
  });

  it('returns the browser upgrade before the TradeNet upstream handshake completes', async () => {
    const { storage } = createStorage();
    const client = { readyState: 1 };
    const socketMessages = [];
    const server = {
      readyState: 1,
      serializeAttachment: vi.fn(),
      send: vi.fn(message => socketMessages.push(JSON.parse(message))),
      close: vi.fn()
    };
    const backgroundTasks = [];
    const ctx = {
      storage,
      acceptWebSocket: vi.fn(),
      waitUntil: vi.fn(promise => backgroundTasks.push(promise))
    };
    const store = new BrokerStreamDO(ctx, {});
    let resolveUpstream;
    const upstreamHandshake = new Promise(resolve => { resolveUpstream = resolve; });
    store.connectFreedomMarketDepthUpstream = vi.fn(() => upstreamHandshake);
    const ticketResponse = await store.handleFreedomMarketDepthStreamTicketRequest(new Request(
      'https://state.test/internal/freedom-market-depth-stream-ticket',
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'admin-1', role: 'admin', symbol: 'GOOGL' }) }
    ));
    const { ticket } = await ticketResponse.json();

    class TestWebSocketPair {
      constructor() {
        this[0] = client;
        this[1] = server;
      }
    }
    class TestResponse {
      constructor(_body, init = {}) {
        this.status = init.status ?? 200;
        this.webSocket = init.webSocket ?? null;
        this.headers = init.headers ?? new Headers();
      }
    }
    vi.stubGlobal('WebSocketPair', TestWebSocketPair);
    vi.stubGlobal('Response', TestResponse);
    try {
      const response = await store.handleFreedomMarketDepthStreamSocketRequest(new Request(
        'https://state.test/internal/freedom-market-depth-stream-socket?ticket=' + ticket,
        { headers: { Upgrade: 'websocket' } }
      ));

      expect(response.status).toBe(101);
      expect(response.webSocket).toBe(client);
      expect(ctx.acceptWebSocket).toHaveBeenCalledWith(server, ['freedom-tradenet-depth']);
      expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
      expect(store.connectFreedomMarketDepthUpstream).toHaveBeenCalledTimes(1);
      expect(socketMessages).toEqual([]);

      resolveUpstream();
      await backgroundTasks[0];
      expect(socketMessages).toEqual([{
        type: 'ready',
        provider: 'Freedom TradeNet',
        transport: 'websocket',
        symbol: 'GOOGL.US'
      }]);
    } finally {
      store.closeFreedomMarketDepthSession([...store.freedomDepthStreams.keys()][0], 'Test complete');
      vi.unstubAllGlobals();
    }
  });

  it('reports a sanitized upstream failure over the accepted browser socket', async () => {
    const { storage } = createStorage();
    const client = { readyState: 1 };
    const socketMessages = [];
    const server = {
      readyState: 1,
      serializeAttachment: vi.fn(),
      send: vi.fn(message => socketMessages.push(JSON.parse(message))),
      close: vi.fn()
    };
    const backgroundTasks = [];
    const ctx = {
      storage,
      acceptWebSocket: vi.fn(),
      waitUntil: vi.fn(promise => backgroundTasks.push(promise))
    };
    const store = new BrokerStreamDO(ctx, {});
    const sentinel = 'upstream secret session failure token=do-not-forward';
    store.connectFreedomMarketDepthUpstream = vi.fn(async () => {
      throw Object.assign(new Error(sentinel), { status: 502 });
    });
    const ticketResponse = await store.handleFreedomMarketDepthStreamTicketRequest(new Request(
      'https://state.test/internal/freedom-market-depth-stream-ticket',
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'admin-1', role: 'admin', symbol: 'GOOGL' }) }
    ));
    const { ticket } = await ticketResponse.json();

    class TestWebSocketPair {
      constructor() {
        this[0] = client;
        this[1] = server;
      }
    }
    class TestResponse {
      constructor(_body, init = {}) {
        this.status = init.status ?? 200;
        this.webSocket = init.webSocket ?? null;
        this.headers = init.headers ?? new Headers();
      }
    }
    vi.stubGlobal('WebSocketPair', TestWebSocketPair);
    vi.stubGlobal('Response', TestResponse);
    try {
      const response = await store.handleFreedomMarketDepthStreamSocketRequest(new Request(
        'https://state.test/internal/freedom-market-depth-stream-socket?ticket=' + ticket,
        { headers: { Upgrade: 'websocket' } }
      ));
      await backgroundTasks[0];

      expect(response.status).toBe(101);
      expect(socketMessages).toEqual([{
        type: 'error',
        message: 'TradeNet is temporarily unavailable.'
      }]);
      expect(JSON.stringify(socketMessages)).not.toContain(sentinel);
      expect(server.close).toHaveBeenCalledWith(1000, 'Market Depth stream closed.');
      expect(store.freedomDepthStreams.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('subscribes upstream with the documented maximum book request and sanitizes live updates', async () => {
    const listeners = new Map();
    const upstream = {
      addEventListener: vi.fn((name, callback) => {
        listeners.set(name, [...(listeners.get(name) || []), callback]);
      }),
      accept: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
      readyState: 1
    };
    const browserMessages = [];
    const client = {
      readyState: 1,
      send: vi.fn(message => browserMessages.push(JSON.parse(message))),
      close: vi.fn()
    };
    upstream.send.mockImplementation(message => {
      expect(JSON.parse(message)).toEqual(['orderBook', ['GOOGL.US']]);
      queueMicrotask(() => {
        for (const callback of listeners.get('message') || []) {
          callback({ data: JSON.stringify(['userData', { isDemo: false, real: true, mode: 'prod' }]) });
          callback({ data: JSON.stringify(['b', {
            i: 'GOOGL.US',
            n: 1,
            cnt: 3,
            ins: [
              { k: 0, p: 287.79, q: 20, s: 'S', account_id: 'private-account' },
              { k: 1, p: 287.72, q: 10, s: 'B', owner_login: 'private-login' },
              { k: 2, p: 287.72, q: 5, s: 'B' }
            ]
          }]) });
        }
      });
    });
    const { storage } = createStorage();
    const ctx = {
      storage,
      getWebSockets: vi.fn(() => [client])
    };
    const store = new BrokerStreamDO(ctx, {
      FREEDOM_LOGIN: 'broker-login',
      FREEDOM_PASSWORD: 'broker-password'
    });
    const session = {
      streamId: 'stream-1',
      accountId: 'admin-1',
      role: 'admin',
      symbol: 'GOOGL.US',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      upstream: null,
      client,
      ready: false,
      waiter: null,
      pendingUpdates: [],
      book: createFreedomMarketDepthBook('GOOGL.US'),
      lastUpdatedAt: 0
    };
    store.freedomDepthStreams.set(session.streamId, session);

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: 's'.repeat(48), real: true
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce({ status: 101, webSocket: upstream, headers: new Headers() });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await store.connectFreedomMarketDepthUpstream(session);
      await Promise.resolve();
      expect(upstream.accept).toHaveBeenCalled();
      expect(browserMessages).toContainEqual(expect.objectContaining({
        type: 'depth',
        symbol: 'GOOGL.US',
        data: expect.objectContaining({
          bids: [
            { position: 1, price: 287.72, quantity: 10 },
            { position: 2, price: 287.72, quantity: 5 }
          ],
          asks: [{ position: 0, price: 287.79, quantity: 20 }]
        })
      }));
      expect(JSON.stringify(browserMessages)).not.toMatch(/private-login|private-account|owner_login|account_id/);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      store.closeFreedomMarketDepthSession(session.streamId, 'Modal closed');
      expect(upstream.close).toHaveBeenCalledWith(1000, 'Modal closed');
      expect(store.freedomDepthStreams.has(session.streamId)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });


  it('redacts TradeNet errors from WebSocket upgrade responses and Market Depth error frames', async () => {
    const values = new Map();
    const storage = {
      get: async key => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async key => values.delete(key),
      list: async () => new Map(),
      transaction: async callback => callback({
        get: async key => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async key => values.delete(key)
      })
    };
    const store = new BrokerStreamDO({ storage }, {});
    const ticketResponse = await store.handleFreedomQuoteStreamTicketRequest(new Request(
      'https://state.test/internal/freedom-quote-stream-ticket',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'guest-1', role: 'guest', symbols: ['AAPL.US'] })
      }
    ));
    const { ticket } = await ticketResponse.json();
    const sentinel = 'TradeNet upstream socket rejected token=broker-private-sentinel https://upstream.example/?sid=private';
    store.ensureFreedomQuoteUpstream = async () => {
      throw Object.assign(new Error(sentinel), {
        status: 429,
        diagnostics: {
          phase: 'login_rate_limit_cooldown',
          retryAfterSeconds: 45,
          providerErrorMessage: sentinel,
          sid: 'broker-private-sentinel'
        }
      });
    };

    const upgradeResponse = await store.handleFreedomQuoteStreamSocketRequest(new Request(
      'https://state.test/internal/freedom-quote-stream-socket?ticket=' + ticket,
      { headers: { Upgrade: 'websocket' } }
    ));
    expect(upgradeResponse.status).toBe(429);
    expect(upgradeResponse.headers.get('Retry-After')).toBe('45');
    const upgradePayload = await upgradeResponse.json();
    expect(upgradePayload.error).toBe('TradeNet is rate limited. Retry after the indicated interval.');
    expect(JSON.stringify(upgradePayload)).not.toContain(sentinel);
    expect(JSON.stringify(upgradePayload)).not.toContain('broker-private-sentinel');

    const socketMessages = [];
    const client = {
      readyState: 1,
      send: vi.fn(message => socketMessages.push(JSON.parse(message))),
      close: vi.fn()
    };
    const session = { streamId: 'redaction-test', client, waiter: null, pendingUpdates: [], upstream: null };
    store.freedomDepthStreams.set(session.streamId, session);
    const fixedMarketDepthErrors = [
      [createTradeNetSafeError('market_depth_max_duration'), 'This live Market Depth session reached its maximum duration. Close and reopen the modal to continue.'],
      [createTradeNetSafeError('market_depth_update_oversized'), 'TradeNet sent an oversized Market Depth update.'],
      [createTradeNetSafeError('market_depth_out_of_sync'), 'TradeNet Market Depth could not recover synchronization after repeated resubscription attempts.']
    ];
    for (const [error] of fixedMarketDepthErrors) {
      store.sendFreedomMarketDepthError(session, error);
    }
    expect(socketMessages).toEqual(fixedMarketDepthErrors.map(([, message]) => ({ type: 'error', message })));
    expect(JSON.stringify(socketMessages)).not.toContain(sentinel);

    socketMessages.length = 0;
    store.sendFreedomMarketDepthError(session, new Error(sentinel));
    store.sendFreedomMarketDepthError(session, sentinel);
    expect(socketMessages).toEqual([
      { type: 'error', message: 'TradeNet is temporarily unavailable.' },
      { type: 'error', message: 'TradeNet is temporarily unavailable.' }
    ]);
    expect(JSON.stringify(socketMessages)).not.toContain(sentinel);
    expect(JSON.stringify(socketMessages)).not.toContain('broker-private-sentinel');
    store.closeFreedomMarketDepthSession(session.streamId, sentinel);
    expect(client.close).toHaveBeenCalledWith(1000, 'Market Depth stream closed.');
    expect(JSON.stringify(client.close.mock.calls)).not.toContain(sentinel);
    expect(JSON.stringify(client.close.mock.calls)).not.toContain('broker-private-sentinel');
  });

  it('clears the WebSocket connect timeout after upgrade so it cannot abort the live stream', async () => {
    vi.useFakeTimers();
    const listeners = new Map();
    const upstream = {
      addEventListener: vi.fn((name, callback) => {
        listeners.set(name, [...(listeners.get(name) || []), callback]);
      }),
      accept: vi.fn(),
      send: vi.fn(() => queueMicrotask(() => {
        for (const callback of listeners.get('message') || []) {
          callback({ data: JSON.stringify(['userData', { isDemo: false, real: true, mode: 'prod' }]) });
        }
      })),
      close: vi.fn(),
      readyState: 1
    };
    const fetchMock = vi.fn().mockResolvedValue({
      status: 101, webSocket: upstream, headers: new Headers()
    });
    vi.stubGlobal('fetch', fetchMock);
    const { storage } = createStorage();
    const store = new BrokerStreamDO({ storage }, {});
    store.freedomTradeNetSession = { sid: 's'.repeat(48), expiresAt: Date.now() + 60_000 };
    const session = {
      streamId: 'stream-timeout',
      accountId: 'admin-1',
      role: 'admin',
      symbol: 'AAPL.US',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      upstream: null,
      client: null,
      ready: false,
      waiter: null,
      pendingUpdates: [],
      book: createFreedomMarketDepthBook('AAPL.US'),
      lastUpdatedAt: 0
    };
    store.freedomDepthStreams.set(session.streamId, session);

    try {
      await store.connectFreedomMarketDepthUpstream(session);
      const { signal } = fetchMock.mock.calls[0][1];
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(12_001);
      expect(signal.aborted).toBe(false);
      expect(upstream.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('Durable Object guest portfolio ownership', () => {
  async function makeScopedStore() {
    const values = new Map();
    const storage = {
      get: async (key) => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async (key) => values.delete(key),
      list: async ({ prefix = "", limit = Number.POSITIVE_INFINITY, startAfter } = {}) =>
        new Map([...values.entries()]
          .filter(([key]) => key.startsWith(prefix) && (typeof startAfter !== "string" || key > startAfter))
          .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
          .slice(0, limit)),
      transaction: async (callback) => callback({
        get: async (key) => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async (key) => values.delete(key)
      })
    };
    const users = [
      { id: 'admin-1', name: 'Admin', role: 'admin' },
      { id: 'guest-1', name: 'Guest One', role: 'guest' },
      { id: 'guest-2', name: 'Guest Two', role: 'guest' }
    ];
    values.set('auth:users', users);
    values.set('auth:cloud-encryption-key', 'workspace-secret');
    const issueTestSession = async (token, userId) => {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
      const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
      const issuedAt = Date.now();
      values.set('auth:session:' + hex, {
        userId,
        issuedAt,
        expiresAt: issuedAt + 60_000
      });
    };
    await issueTestSession('admin-token', 'admin-1');
    await issueTestSession('guest-one-token', 'guest-1');
    await issueTestSession('guest-two-token', 'guest-2');
    return { store: new PortfolioStateDO({ storage }, {}), values };
  }

  const authHeaders = (token, extra = {}) => ({
    'Content-Type': 'application/json',
    'X-App-Auth': token,
    Authorization: 'Bearer ' + token,
    ...extra
  });

  it('lets admins publish a projection and binds guest reads to the active session', async () => {
    const { store, values } = await makeScopedStore();
    const write = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({
        guestId: 'guest-1',
        snapshot: {
          updatedAt: 20,
          tranches: [{
            id: 'AAPL:buy-1', ticker: 'aapl', name: 'Apple', quantity: 2.5,
            averagePrice: 100, marketPrice: 120, unexpected: 'must-not-persist'
          }]
        }
      })
    }));
    expect(write.status).toBe(200);
    expect(write.headers.get('ETag')).toBe('"1"');
    const storedProjection = values.get('guest-portfolio:guest-1');
    expect(storedProjection.encryptedSnapshot).toMatch(/^aesgcm:v1:/);
    expect(storedProjection.snapshot).toBeUndefined();

    const guestOne = await store.fetch(new Request('https://store.test/api/guest-portfolio?guestId=guest-2', {
      headers: authHeaders('guest-one-token')
    }));
    expect(guestOne.status).toBe(200);
    const guestOneBody = await guestOne.json();
    expect(guestOneBody.snapshot.tranches).toEqual([{
      id: 'AAPL:buy-1', ticker: 'AAPL', name: 'Apple', quantity: 2.5,
      averagePrice: 100, marketPrice: 120, marketValue: 300, purchasedAt: null
    }]);
    expect(JSON.stringify(guestOneBody)).not.toContain('unexpected');

    const guestTwo = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-two-token')
    }));
    await expect(guestTwo.json()).resolves.toMatchObject({ snapshot: { updatedAt: 0, tranches: [] } });
  });

  it('publishes multiple guest projections in one atomic batch request', async () => {
    const { store, values } = await makeScopedStore();
    const response = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({
        snapshots: [
          {
            guestId: 'guest-1',
            snapshot: {
              updatedAt: 20,
              tranches: [{
                id: 'AAPL:buy-1', ticker: 'aapl', name: 'Apple', quantity: 2.5,
                averagePrice: 100, marketPrice: 120, unexpected: 'must-not-persist'
              }]
            }
          },
          {
            guestId: 'guest-2',
            snapshot: { updatedAt: 30, tranches: [] }
          }
        ]
      })
    }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      revisions: { 'guest-1': 1, 'guest-2': 1 }
    });
    expect(values.get('guest-portfolio:guest-1').encryptedSnapshot).toMatch(/^aesgcm:v1:/);
    expect(values.get('guest-portfolio:guest-2').encryptedSnapshot).toMatch(/^aesgcm:v1:/);

    const guestOne = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-one-token')
    }));
    await expect(guestOne.json()).resolves.toMatchObject({
      snapshot: {
        updatedAt: 20,
        tranches: [{ id: 'AAPL:buy-1', ticker: 'AAPL', quantity: 2.5, marketValue: 300 }]
      }
    });
    const guestTwo = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-two-token')
    }));
    await expect(guestTwo.json()).resolves.toMatchObject({
      snapshot: { updatedAt: 30, tranches: [] }
    });
  });

  it('rejects an invalid guest batch without partially writing any projection', async () => {
    const { store, values } = await makeScopedStore();
    const response = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({
        snapshots: [
          { guestId: 'guest-1', snapshot: { updatedAt: 20, tranches: [] } },
          { guestId: 'not-a-guest', snapshot: { updatedAt: 30, tranches: [] } }
        ]
      })
    }));
    expect(response.status).toBe(404);
    expect(values.has('guest-portfolio:guest-1')).toBe(false);
    expect(values.has('guest-portfolio:guest-2')).toBe(false);
  });

  it('rejects guest writes, cross-guest reads, and guest access to the workspace key', async () => {
    const { store } = await makeScopedStore();
    const guestWrite = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('guest-one-token'),
      body: JSON.stringify({ guestId: 'guest-2', snapshot: { updatedAt: 1, tranches: [] } })
    }));
    const cloudKey = await store.fetch(new Request('https://store.test/api/auth/cloud-key', {
      headers: authHeaders('guest-one-token')
    }));
    const adminRead = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('admin-token')
    }));
    expect(guestWrite.status).toBe(403);
    expect(cloudKey.status).toBe(403);
    expect(adminRead.status).toBe(403);
  });

  it('revokes a guest’s existing session when an administrator resets that guest’s password', async () => {
    const { store } = await makeScopedStore();
    const update = await store.fetch(new Request('https://store.test/api/auth/users', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({
        action: 'update',
        id: 'guest-1',
        password: 'a-new-valid-password'
      })
    }));
    expect(update.status).toBe(200);

    const revokedGuestSession = await store.fetch(new Request('https://store.test/api/auth/me', {
      headers: authHeaders('guest-one-token')
    }));
    const unaffectedGuestSession = await store.fetch(new Request('https://store.test/api/auth/me', {
      headers: authHeaders('guest-two-token')
    }));
    expect(revokedGuestSession.status).toBe(401);
    expect(unaffectedGuestSession.status).toBe(200);
  });

  it('persists an encrypted per-guest tranche ledger and keeps it scoped to that guest', async () => {
    const { store, values } = await makeScopedStore();
    const assignment = {
      assignmentId: 'assignment-aapl-1',
      trancheId: 'AAPL:buy-1',
      ticker: 'AAPL',
      name: 'Apple',
      assignedQuantity: 3,
      openQuantity: 3,
      averagePrice: 100,
      marketPrice: 120,
      purchasedAt: 10,
      assignedAt: 20,
      updatedAt: 30,
      endedAt: null,
      status: 'active'
    };
    const write = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({
        snapshots: [{
          guestId: 'guest-1',
          snapshot: {
            updatedAt: 30,
            tranches: [{
              id: 'AAPL:buy-1', ticker: 'AAPL', name: 'Apple', quantity: 3,
              averagePrice: 100, marketPrice: 120, purchasedAt: 10
            }]
          },
          ledgerUpserts: [assignment],
          retainedAssignmentIds: ['assignment-aapl-1']
        }]
      })
    }));
    expect(write.status).toBe(200);
    const stored = values.get('guest-portfolio:guest-1');
    expect(stored.encryptedLedger).toMatch(/^aesgcm:v1:/);
    expect(stored.ledger).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain('assignment-aapl-1');

    const guestOne = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-one-token')
    }));
    await expect(guestOne.json()).resolves.toMatchObject({
      ledger: [{
        assignmentId: 'assignment-aapl-1',
        trancheId: 'AAPL:buy-1',
        assignedQuantity: 3,
        openQuantity: 3,
        marketValue: 360,
        status: 'active'
      }]
    });

    const guestTwo = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-two-token')
    }));
    await expect(guestTwo.json()).resolves.toMatchObject({ ledger: [] });
  });

  it('updates open shares, marks sold tranches closed, and preserves assignment history', async () => {
    const { store } = await makeScopedStore();
    const publish = async (openQuantity, retainedAssignmentIds, ledgerUpserts = []) => store.fetch(
      new Request('https://store.test/api/guest-portfolio', {
        method: 'POST',
        headers: authHeaders('admin-token'),
        body: JSON.stringify({
          snapshots: [{
            guestId: 'guest-1',
            snapshot: { updatedAt: 40, tranches: [] },
            ledgerUpserts,
            retainedAssignmentIds
          }]
        })
      })
    );
    const base = {
      assignmentId: 'assignment-msft-1',
      trancheId: 'MSFT:buy-1',
      ticker: 'MSFT',
      name: 'Microsoft',
      assignedQuantity: 4,
      openQuantity: 4,
      averagePrice: 100,
      marketPrice: 110,
      purchasedAt: 5,
      assignedAt: 10,
      updatedAt: 20,
      endedAt: null,
      status: 'active'
    };
    await expect(publish(4, [base.assignmentId], [base])).resolves.toMatchObject({ status: 200 });
    await expect(publish(1.5, [base.assignmentId], [{
      ...base, openQuantity: 1.5, marketPrice: 120, updatedAt: 30
    }])).resolves.toMatchObject({ status: 200 });

    const partial = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-one-token')
    }));
    await expect(partial.json()).resolves.toMatchObject({
      ledger: [{
        assignedQuantity: 4,
        openQuantity: 1.5,
        marketValue: 180,
        status: 'active'
      }]
    });

    await expect(publish(0, [base.assignmentId])).resolves.toMatchObject({ status: 200 });
    const closed = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-one-token')
    }));
    await expect(closed.json()).resolves.toMatchObject({
      ledger: [{
        assignmentId: base.assignmentId,
        assignedQuantity: 4,
        openQuantity: 0,
        marketValue: null,
        status: 'closed',
        endedAt: 40
      }]
    });

    await expect(publish(0, [])).resolves.toMatchObject({ status: 200 });
    const afterUnassign = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-one-token')
    }));
    await expect(afterUnassign.json()).resolves.toMatchObject({
      ledger: [{ status: 'closed', openQuantity: 0 }]
    });
  });

  it('replaces the assigned quantity when a closed-trade LOTS row is edited', async () => {
    const { store } = await makeScopedStore();
    const publish = (assignedQuantity, updatedAt) => store.fetch(
      new Request('https://store.test/api/guest-portfolio', {
        method: 'POST',
        headers: authHeaders('admin-token'),
        body: JSON.stringify({
          snapshots: [{
            guestId: 'guest-1',
            snapshot: { updatedAt, tranches: [] },
            ledgerUpserts: [{
              assignmentId: 'closed-trade:row-a:guest-a',
              trancheId: 'closed-trade:row-a',
              ticker: 'AAPL',
              name: 'Apple',
              assignedQuantity,
              openQuantity: 0,
              averagePrice: null,
              marketPrice: null,
              purchasedAt: null,
              assignedAt: 10,
              updatedAt,
              endedAt: 10,
              status: 'closed'
            }],
            retainedAssignmentIds: []
          }]
        })
      })
    );

    expect((await publish(4, 20)).status).toBe(200);
    expect((await publish(2, 30)).status).toBe(200);
    const guestRead = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-one-token')
    }));
    await expect(guestRead.json()).resolves.toMatchObject({
      ledger: [{
        assignmentId: 'closed-trade:row-a:guest-a',
        assignedQuantity: 2,
        openQuantity: 0,
        status: 'closed'
      }]
    });
  });

  it('persists optional realized net P&L for closed-trade LOTS records', async () => {
    const { store } = await makeScopedStore();
    const response = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({
        snapshots: [{
          guestId: 'guest-1',
          snapshot: { updatedAt: 500, tranches: [] },
          ledgerUpserts: [{
            assignmentId: 'closed-trade:row-pnl:guest-1',
            trancheId: 'closed-trade:row-pnl',
            ticker: 'META',
            name: 'Meta',
            assignedQuantity: 3,
            openQuantity: 0,
            averagePrice: 450,
            netProfit: -75.5,
            marketPrice: null,
            operationAt: 1721000000000,
            value: 1350,
            purchasedAt: 1720000000000,
            assignedAt: 100,
            updatedAt: 500,
            endedAt: 100,
            status: 'closed'
          }],
          retainedAssignmentIds: []
        }]
      })
    }));
    expect(response.status).toBe(200);
    const guestRead = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-one-token')
    }));
    await expect(guestRead.json()).resolves.toMatchObject({
      ledger: [{
        assignmentId: 'closed-trade:row-pnl:guest-1',
        averagePrice: 450,
        netProfit: -75.5,
        operationAt: 1721000000000,
        value: 1350,
        purchasedAt: 1720000000000,
        status: 'closed'
      }]
    });
  });

  it('marks a still-open tranche unassigned when the guest link is removed', async () => {
    const { store } = await makeScopedStore();
    const record = {
      assignmentId: 'assignment-nvda-1', trancheId: 'NVDA:buy-1', ticker: 'NVDA', name: 'NVIDIA',
      assignedQuantity: 5, openQuantity: 5, averagePrice: 100, marketPrice: 120,
      purchasedAt: 10, assignedAt: 20, updatedAt: 30, endedAt: null, status: 'active'
    };
    const publish = (retainedAssignmentIds) => store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({
        snapshots: [{
          guestId: 'guest-1',
          snapshot: { updatedAt: 40, tranches: [] },
          ledgerUpserts: retainedAssignmentIds.length ? [record] : [],
          retainedAssignmentIds
        }]
      })
    }));
    expect((await publish([record.assignmentId])).status).toBe(200);
    expect((await publish([])).status).toBe(200);

    const guestRead = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-one-token')
    }));
    await expect(guestRead.json()).resolves.toMatchObject({
      ledger: [{
        assignmentId: record.assignmentId,
        assignedQuantity: 5,
        openQuantity: 0,
        marketValue: null,
        status: 'unassigned',
        endedAt: 40
      }]
    });
  });

  it('keeps an existing ledger when a legacy client only posts the live snapshot', async () => {
    const { store } = await makeScopedStore();
    const record = {
      assignmentId: 'assignment-tsla-1', trancheId: 'TSLA:buy-1', ticker: 'TSLA', name: 'Tesla',
      assignedQuantity: 2, openQuantity: 2, averagePrice: 200, marketPrice: 210,
      purchasedAt: 10, assignedAt: 20, updatedAt: 30, endedAt: null, status: 'active'
    };
    await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({
        guestId: 'guest-1',
        snapshot: { updatedAt: 30, tranches: [] },
        ledgerUpserts: [record],
        retainedAssignmentIds: [record.assignmentId]
      })
    }));
    const legacyWrite = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({
        guestId: 'guest-1',
        snapshot: { updatedAt: 40, tranches: [] }
      })
    }));
    expect(legacyWrite.status).toBe(200);

    const guestRead = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      headers: authHeaders('guest-one-token')
    }));
    await expect(guestRead.json()).resolves.toMatchObject({
      ledger: [{ assignmentId: record.assignmentId, status: 'active', openQuantity: 2 }]
    });
  });

  it('rejects malformed tranche ledger records before writing', async () => {
    const { store, values } = await makeScopedStore();
    const response = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({
        snapshots: [{
          guestId: 'guest-1',
          snapshot: { updatedAt: 20, tranches: [] },
          ledgerUpserts: [{
            assignmentId: 'bad', trancheId: 'AAPL:buy-1', ticker: 'AAPL',
            assignedQuantity: 2, openQuantity: -1, assignedAt: 10, updatedAt: 20, status: 'active'
          }],
          retainedAssignmentIds: ['bad']
        }]
      })
    }));
    expect(response.status).toBe(400);
    expect(values.has('guest-portfolio:guest-1')).toBe(false);
  });

  it('rejects malformed projections and nonexistent guest targets', async () => {
    const { store } = await makeScopedStore();
    const invalid = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({
        guestId: 'guest-1',
        snapshot: { updatedAt: 1, tranches: [{ id: 'bad', ticker: 'AAPL', quantity: -2 }] }
      })
    }));
    const missing = await store.fetch(new Request('https://store.test/api/guest-portfolio', {
      method: 'POST',
      headers: authHeaders('admin-token'),
      body: JSON.stringify({ guestId: 'not-a-guest', snapshot: { updatedAt: 1, tranches: [] } })
    }));
    expect(invalid.status).toBe(400);
    expect(missing.status).toBe(404);
  });
});



describe('Durable Object tenant directory ownership foundation', () => {
  async function makeTenantStore() {
    const values = new Map();
    const storage = {
      get: async (key) => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async (key) => values.delete(key),
      list: async ({ prefix = "", limit = Number.POSITIVE_INFINITY, startAfter } = {}) =>
        new Map([...values.entries()]
          .filter(([key]) => key.startsWith(prefix) && (typeof startAfter !== "string" || key > startAfter))
          .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
          .slice(0, limit)),
      transaction: async (callback) => callback({
        get: async (key) => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async (key) => values.delete(key)
      })
    };
    const users = [
      { id: 'admin-1', name: 'Admin', role: 'admin', createdAt: '2026-11-01T00:00:00.000Z' },
      { id: 'guest-1', name: 'Guest One', role: 'guest', createdAt: '2026-11-02T00:00:00.000Z' },
      { id: 'guest-2', name: 'Guest Two', role: 'guest', createdAt: '2026-11-03T00:00:00.000Z' }
    ];
    values.set('auth:users', users);
    values.set('auth:cloud-encryption-key', 'legacy-workspace-key');
    const issueSession = async (token, userId) => {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
      const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
      const issuedAt = Date.now();
      values.set('auth:session:' + hex, {
        userId, issuedAt, expiresAt: issuedAt + 60_000
      });
    };
    await issueSession('tenant-admin-token', 'admin-1');
    await issueSession('tenant-guest-one-token', 'guest-1');
    await issueSession('tenant-guest-two-token', 'guest-2');
    return { store: new PortfolioStateDO({ storage }, {}), values };
  }

  const headers = (token) => ({
    'Content-Type': 'application/json',
    'X-App-Auth': token,
    Authorization: 'Bearer ' + token
  });

  it('lazily maps the current shared admin workspace and read-only guest projections into a legacy tenant', async () => {
    const { store, values } = await makeTenantStore();
    const ownerResponse = await store.fetch(new Request('https://store.test/api/tenants', {
      headers: headers('tenant-admin-token')
    }));
    expect(ownerResponse.status).toBe(200);
    const ownerView = await ownerResponse.json();
    expect(ownerView).toMatchObject({
      version: 1,
      mode: 'directory-metadata-only',
      financialDataEnabled: false,
      tenants: [{
        tenant: { id: 'legacy-tenant-v1' },
        membership: { role: 'owner', capabilities: expect.arrayContaining(['tenant.members.manage']) },
        portfolios: [{ id: 'legacy-portfolio-v1', access: 'owner' }],
        memberships: expect.arrayContaining([
          expect.objectContaining({ userId: 'admin-1', role: 'owner', status: 'active' }),
          expect.objectContaining({ userId: 'guest-1', role: 'guest', status: 'active' })
        ])
      }]
    });

    const guestResponse = await store.fetch(new Request('https://store.test/api/tenants', {
      headers: headers('tenant-guest-one-token')
    }));
    expect(guestResponse.status).toBe(200);
    const guestView = await guestResponse.json();
    expect(guestView.tenants).toHaveLength(1);
    expect(guestView.tenants[0]).not.toHaveProperty('memberships');
    expect(guestView.tenants[0]).toMatchObject({
      tenant: { id: 'legacy-tenant-v1' },
      membership: { role: 'guest', capabilities: ['portfolio.projection.read'] },
      portfolios: [{ id: 'legacy-portfolio-v1', access: 'projection', capabilities: ['portfolio.projection.read'] }]
    });
    expect(JSON.stringify(guestView)).not.toContain('guest-2');
    expect(values.get('tenant:directory:v1').memberships).toHaveLength(3);
    expect([...values.keys()].some((key) => key.startsWith('tenant:audit:v1:'))).toBe(true);
  });

  it('creates a tenant, workspace and portfolio with explicit creator ownership and audit metadata only', async () => {
    const { store, values } = await makeTenantStore();
    const response = await store.fetch(new Request('https://store.test/api/tenants', {
      method: 'POST',
      headers: headers('tenant-admin-token'),
      body: JSON.stringify({
        name: 'Family Investments',
        workspaceName: 'Family Workspace',
        portfolioName: 'Long-term Portfolio'
      })
    }));
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toMatchObject({
      success: true,
      financialDataEnabled: false,
      tenant: { name: 'Family Investments', status: 'active' },
      workspace: { name: 'Family Workspace' },
      portfolio: { name: 'Long-term Portfolio' },
      membership: { role: 'owner', capabilities: expect.arrayContaining(['tenant.members.manage']) }
    });
    const directory = values.get('tenant:directory:v1');
    expect(directory.tenants).toHaveLength(2);
    expect(directory.memberships.find((item) => item.tenantId === body.tenant.id)).toMatchObject({
      userId: 'admin-1', role: 'owner', status: 'active'
    });
    const auditEvents = [...values.entries()].filter(([key]) => key.startsWith('tenant:audit:v1:')).map(([, value]) => value);
    expect(auditEvents.some((event) => event.type === 'tenant_created' && event.tenantId === body.tenant.id)).toBe(true);
    expect(directory).not.toHaveProperty('portfolioStates');
    expect(directory).not.toHaveProperty('encryptedPayload');
    expect(values.has('record')).toBe(false);
    expect(values.has('historyRecord')).toBe(false);
  });

  it('grants scoped investor/manager reads and a guest projection-only grant', async () => {
    const { store } = await makeTenantStore();
    const create = await store.fetch(new Request('https://store.test/api/tenants', {
      method: 'POST',
      headers: headers('tenant-admin-token'),
      body: JSON.stringify({ name: 'Research', workspaceName: 'Research workspace', portfolioName: 'Core book' })
    }));
    const { tenant, portfolio } = await create.json();

    const investor = await store.fetch(new Request('https://store.test/api/tenants/' + tenant.id + '/memberships', {
      method: 'POST',
      headers: headers('tenant-admin-token'),
      body: JSON.stringify({ userId: 'guest-2', role: 'investor', portfolioIds: [portfolio.id] })
    }));
    expect(investor.status).toBe(200);
    const investorBody = await investor.json();
    expect(investorBody.membership.capabilities).toContain('portfolio.performance.read');
    expect(investorBody.membership.capabilities).not.toContain('portfolio.transactions.write');

    const guest = await store.fetch(new Request('https://store.test/api/tenants/' + tenant.id + '/memberships', {
      method: 'POST',
      headers: headers('tenant-admin-token'),
      body: JSON.stringify({ userId: 'guest-1', role: 'guest', portfolioIds: [portfolio.id] })
    }));
    expect(guest.status).toBe(200);
    const guestBody = await guest.json();
    expect(guestBody.membership.capabilities).toEqual(['portfolio.projection.read']);

    const guestView = await store.fetch(new Request('https://store.test/api/tenants', {
      headers: headers('tenant-guest-one-token')
    }));
    const visible = await guestView.json();
    const newTenantView = visible.tenants.find((item) => item.tenant.id === tenant.id);
    expect(newTenantView.portfolios).toEqual([expect.objectContaining({
      id: portfolio.id,
      access: 'projection',
      capabilities: ['portfolio.projection.read']
    })]);
  });

  it('revokes a scoped membership immediately and retains an auditable revoked record', async () => {
    const { store, values } = await makeTenantStore();
    const create = await store.fetch(new Request('https://store.test/api/tenants', {
      method: 'POST',
      headers: headers('tenant-admin-token'),
      body: JSON.stringify({ name: 'Private Book' })
    }));
    const { tenant, portfolio } = await create.json();
    const grant = await store.fetch(new Request('https://store.test/api/tenants/' + tenant.id + '/memberships', {
      method: 'POST',
      headers: headers('tenant-admin-token'),
      body: JSON.stringify({ userId: 'guest-2', role: 'manager', portfolioIds: [portfolio.id] })
    }));
    expect(grant.status).toBe(200);

    const before = await store.fetch(new Request('https://store.test/api/tenants', {
      headers: headers('tenant-guest-two-token')
    }));
    expect((await before.json()).tenants.some((item) => item.tenant.id === tenant.id)).toBe(true);

    const revoke = await store.fetch(new Request('https://store.test/api/tenants/' + tenant.id + '/memberships/revoke', {
      method: 'POST',
      headers: headers('tenant-admin-token'),
      body: JSON.stringify({ userId: 'guest-2' })
    }));
    expect(revoke.status).toBe(200);
    const after = await store.fetch(new Request('https://store.test/api/tenants', {
      headers: headers('tenant-guest-two-token')
    }));
    expect((await after.json()).tenants.some((item) => item.tenant.id === tenant.id)).toBe(false);
    const directory = values.get('tenant:directory:v1');
    expect(directory.memberships.find((item) => item.tenantId === tenant.id && item.userId === 'guest-2').status).toBe('revoked');
    expect(directory.grants.find((item) => item.tenantId === tenant.id && item.userId === 'guest-2').status).toBe('revoked');
  });

  it('rejects cross-tenant management, owner self-assignment, forged capabilities and non-owner mutation', async () => {
    const { store } = await makeTenantStore();
    const first = await store.fetch(new Request('https://store.test/api/tenants', {
      method: 'POST', headers: headers('tenant-admin-token'),
      body: JSON.stringify({ name: 'First tenant' })
    }));
    const firstBody = await first.json();
    const second = await store.fetch(new Request('https://store.test/api/tenants', {
      method: 'POST', headers: headers('tenant-admin-token'),
      body: JSON.stringify({ name: 'Second tenant' })
    }));
    const secondBody = await second.json();

    const forged = await store.fetch(new Request('https://store.test/api/tenants/' + secondBody.tenant.id + '/memberships', {
      method: 'POST', headers: headers('tenant-guest-one-token'),
      body: JSON.stringify({ userId: 'guest-2', role: 'investor', portfolioIds: [secondBody.portfolio.id] })
    }));
    expect(forged.status).toBe(404);

    const selfElevation = await store.fetch(new Request('https://store.test/api/tenants/' + firstBody.tenant.id + '/memberships', {
      method: 'POST', headers: headers('tenant-admin-token'),
      body: JSON.stringify({ userId: 'guest-2', role: 'owner', portfolioIds: [firstBody.portfolio.id] })
    }));
    expect(selfElevation.status).toBe(400);

    const forgedCapabilities = await store.fetch(new Request('https://store.test/api/tenants/' + firstBody.tenant.id + '/memberships', {
      method: 'POST', headers: headers('tenant-admin-token'),
      body: JSON.stringify({ userId: 'guest-2', role: 'investor', portfolioIds: [firstBody.portfolio.id], capabilities: ['portfolio.transactions.write'] })
    }));
    expect(forgedCapabilities.status).toBe(400);
  });

  it('rejects non-GET/POST directory methods without provisioning or changing membership state', async () => {
    const { store, values } = await makeTenantStore();
    const initial = await store.fetch(new Request('https://store.test/api/tenants', {
      headers: headers('tenant-admin-token')
    }));
    expect(initial.status).toBe(200);
    const before = structuredClone(values.get('tenant:directory:v1'));

    const createBody = JSON.stringify({
      name: 'Must Not Be Created',
      workspaceName: 'No Workspace',
      portfolioName: 'No Portfolio'
    });
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const response = await store.fetch(new Request('https://store.test/api/tenants', {
        method,
        headers: headers('tenant-admin-token'),
        body: createBody
      }));
      expect(response.status).toBe(405);
    }

    const revoke = await store.fetch(new Request(
      'https://store.test/api/tenants/tenant-id-123456/memberships/revoke',
      {
        method: 'DELETE',
        headers: headers('tenant-admin-token'),
        body: JSON.stringify({ userId: 'guest-2' })
      }
    ));
    expect(revoke.status).toBe(405);
    expect(values.get('tenant:directory:v1')).toEqual(before);
    expect(values.get('tenant:directory:v1').tenants.some((item) => item.name === 'Must Not Be Created')).toBe(false);
  });

  it('fails closed for missing, invalid or expired authentication and malformed stored directory records', async () => {
    const { store, values } = await makeTenantStore();
    const unauthorized = await store.fetch(new Request('https://store.test/api/tenants'));
    expect(unauthorized.status).toBe(401);

    values.set('tenant:directory:v1', { version: 1, tenants: [], memberships: [] });
    const invalid = await store.fetch(new Request('https://store.test/api/tenants', {
      headers: headers('tenant-admin-token')
    }));
    expect(invalid.status).toBe(503);
    expect(values.get('tenant:directory:v1')).toMatchObject({ version: 1, tenants: [], memberships: [] });
  });

  it('fails closed and preserves any tenant directory with inconsistent ownership or grant relationships', async () => {
    const corruptions = [
      {
        name: 'duplicate tenant identifiers',
        mutate: (directory) => directory.tenants.push(structuredClone(directory.tenants[0]))
      },
      {
        name: 'workspace referencing a missing tenant',
        mutate: (directory) => { directory.workspaces[0].tenantId = 'tenant-missing-123'; }
      },
      {
        name: 'portfolio referencing a missing workspace',
        mutate: (directory) => { directory.portfolios[0].workspaceId = 'workspace-missing-123'; }
      },
      {
        name: 'membership with forged capabilities',
        mutate: (directory) => { directory.memberships[0].capabilities.push('portfolio.transactions.write'); }
      },
      {
        name: 'active grant with stale membership version',
        mutate: (directory) => { directory.grants[0].membershipVersion += 1; }
      },
      {
        name: 'grant referencing a portfolio in another tenant',
        mutate: (directory) => { directory.grants[0].tenantId = 'tenant-other-123'; }
      }
    ];

    for (const corruption of corruptions) {
      const { store, values } = await makeTenantStore();
      const initialized = await store.fetch(new Request('https://store.test/api/tenants', {
        headers: headers('tenant-admin-token')
      }));
      expect(initialized.status, corruption.name + ' baseline').toBe(200);

      const corruptedDirectory = structuredClone(values.get('tenant:directory:v1'));
      corruption.mutate(corruptedDirectory);
      values.set('tenant:directory:v1', corruptedDirectory);
      const retainedCorruption = structuredClone(corruptedDirectory);

      const response = await store.fetch(new Request('https://store.test/api/tenants', {
        headers: headers('tenant-admin-token')
      }));

      expect(response.status, corruption.name).toBe(503);
      expect(values.get('tenant:directory:v1'), corruption.name).toEqual(retainedCorruption);
    }
  });

  it('rejects duplicate membership identities and duplicate active portfolio grants', async () => {
    const { store, values } = await makeTenantStore();
    const initialized = await store.fetch(new Request('https://store.test/api/tenants', {
      headers: headers('tenant-admin-token')
    }));
    expect(initialized.status).toBe(200);

    const duplicateMemberships = structuredClone(values.get('tenant:directory:v1'));
    duplicateMemberships.memberships.push(structuredClone(duplicateMemberships.memberships[0]));
    values.set('tenant:directory:v1', duplicateMemberships);
    const duplicateMembershipResponse = await store.fetch(new Request('https://store.test/api/tenants', {
      headers: headers('tenant-admin-token')
    }));
    expect(duplicateMembershipResponse.status).toBe(503);
    expect(values.get('tenant:directory:v1')).toEqual(duplicateMemberships);

    const { store: grantStore, values: grantValues } = await makeTenantStore();
    const grantInitialized = await grantStore.fetch(new Request('https://store.test/api/tenants', {
      headers: headers('tenant-admin-token')
    }));
    expect(grantInitialized.status).toBe(200);
    const duplicateGrants = structuredClone(grantValues.get('tenant:directory:v1'));
    duplicateGrants.grants.push(structuredClone(duplicateGrants.grants[0]));
    grantValues.set('tenant:directory:v1', duplicateGrants);
    const duplicateGrantResponse = await grantStore.fetch(new Request('https://store.test/api/tenants', {
      headers: headers('tenant-admin-token')
    }));
    expect(duplicateGrantResponse.status).toBe(503);
    expect(grantValues.get('tenant:directory:v1')).toEqual(duplicateGrants);
  });

});

describe('tenant directory Worker routing', () => {
  it('rejects unsupported verbs and unknown tenant paths before forwarding them', async () => {
    const calls = [];
    const stub = {
      fetch: vi.fn(async (request) => {
        const url = new URL(request.url);
        calls.push(url.pathname);
        if (url.pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'guest-1', role: 'guest' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'Unexpected tenant directory forwarding.' }), { status: 500 });
      })
    };
    const binding = { idFromName: vi.fn((name) => name), get: vi.fn(() => stub) };

    const unsupportedMethod = await worker.fetch(new Request('https://worker.test/api/tenants', {
      method: 'PUT',
      headers: { 'X-App-Auth': 'guest-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Must not be created' })
    }), { PORTFOLIO_STATE_DO: binding });
    expect(unsupportedMethod.status).toBe(405);
    expect(calls).toEqual([]); // The Worker rejects unsupported methods before session forwarding.

    calls.length = 0;
    const unsupportedPath = await worker.fetch(new Request('https://worker.test/api/tenants/unknown/secret', {
      method: 'POST',
      headers: { 'X-App-Auth': 'guest-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'guest-2' })
    }), { PORTFOLIO_STATE_DO: binding });
    expect(unsupportedPath.status).toBe(404);
    expect(calls).toEqual(['/api/auth/verify']);

    // The directory exposes metadata only. Guessed financial data routes must
    // fail at the Worker allowlist and must never reach the legacy Durable Object.
    for (const path of [
      '/api/tenants/tenant-id-123456/state',
      '/api/tenants/tenant-id-123456/history',
      '/api/tenants/tenant-id-123456/backups',
      '/api/tenants/tenant-id-123456/portfolios/portfolio-id-123456'
    ]) {
      calls.length = 0;
      const financialRoute = await worker.fetch(new Request('https://worker.test' + path, {
        method: 'GET',
        headers: { 'X-App-Auth': 'guest-token' }
      }), { PORTFOLIO_STATE_DO: binding });
      expect(financialRoute.status, path).toBe(404);
      expect(calls, path).toEqual(['/api/auth/verify']);
    }
  });

  it('denies guest access to raw tenant snapshots even when the data plane is enabled', async () => {
    const calls = [];
    const identityStub = {
      fetch: vi.fn(async (request) => {
        const url = new URL(request.url);
        calls.push(url.pathname);
        if (url.pathname === '/api/auth/verify') return new Response(JSON.stringify({ user: { id: 'guest-tenant-1', role: 'guest' } }), { status: 200 });
        if (url.pathname === '/api/tenants') return new Response(JSON.stringify({
          version: 1, revision: 7, mode: 'tenant-financial-data', financialDataEnabled: true,
          tenants: [{
            tenant: { id: 'tenant-id-123456' },
            membership: { role: 'guest', status: 'active', membershipVersion: 2 },
            portfolios: [{ id: 'portfolio-id-123456', workspaceId: 'workspace-id-123456', access: 'projection', capabilities: ['portfolio.projection.read'] }]
          }]
        }), { status: 200 });
        return new Response(JSON.stringify({ error: 'Unexpected identity route.' }), { status: 500 });
      })
    };
    const identityBinding = { idFromName: vi.fn(() => 'portfolio_state'), get: vi.fn(() => identityStub) };
    const tenantStub = { fetch: vi.fn(async () => new Response('unexpected tenant read', { status: 500 })) };
    const tenantBinding = { idFromName: vi.fn(() => 'tenant-id-123456'), get: vi.fn(() => tenantStub) };
    const response = await worker.fetch(new Request(
      'https://worker.test/api/tenants/tenant-id-123456/workspaces/workspace-id-123456/portfolios/portfolio-id-123456/state',
      { method: 'GET', headers: { 'X-App-Auth': 'guest-token' } }
    ), { PORTFOLIO_STATE_DO: identityBinding, PORTFOLIO_TENANT_DO: tenantBinding,
      TENANT_INTERNAL_AUTH_SECRET: 'tenant-internal-auth-secret-that-is-at-least-32-characters' });
    expect(response.status).toBe(403);
    expect(tenantBinding.idFromName).not.toHaveBeenCalled();
    expect(tenantBinding.get).not.toHaveBeenCalled();
    expect(tenantStub.fetch).not.toHaveBeenCalled();
    expect(calls).toContain('/api/tenants');
  });

  it('fails closed before tenant DO access while the directory remains metadata-only', async () => {
    const calls = [];
    const identityStub = {
      fetch: vi.fn(async (request) => {
        const url = new URL(request.url);
        calls.push(url.pathname);
        if (url.pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'tenant-owner-1', role: 'admin' } }), { status: 200 });
        }
        if (url.pathname === '/api/tenants') {
          return new Response(JSON.stringify({
            version: 1,
            mode: 'directory-metadata-only',
            financialDataEnabled: false,
            tenants: [{
              tenant: { id: 'tenant-id-123456' },
              membership: { role: 'owner', status: 'active' },
              portfolios: [{ id: 'portfolio-id-123456', workspaceId: 'workspace-id-123456' }]
            }]
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'Unexpected identity route.' }), { status: 500 });
      })
    };
    const identityBinding = {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => identityStub)
    };
    const tenantStub = { fetch: vi.fn(async () => new Response('unexpected tenant storage access', { status: 500 })) };
    const tenantBinding = {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => tenantStub)
    };

    for (const method of ['GET', 'PUT']) {
      const response = await worker.fetch(new Request(
        'https://worker.test/api/tenants/tenant-id-123456/workspaces/workspace-id-123456/portfolios/portfolio-id-123456/state',
        {
          method,
          headers: {
            'X-App-Auth': 'owner-token',
            ...(method === 'PUT' ? { 'Content-Type': 'application/json' } : {})
          },
          ...(method === 'PUT' ? { body: JSON.stringify({ snapshot: { positions: {} } }) } : {})
        }
      ), {
        PORTFOLIO_STATE_DO: identityBinding,
        PORTFOLIO_TENANT_DO: tenantBinding,
        TENANT_INTERNAL_AUTH_SECRET: 'tenant-internal-auth-secret-that-is-at-least-32-characters'
      });

      expect(response.status, method).toBe(503);
      expect(await response.json()).toMatchObject({ error: 'Tenant financial storage is not enabled; activation and recovery gates remain open.' });
    }

    expect(calls).toEqual([
      '/api/auth/verify', '/api/auth/verify', '/api/tenants',
      '/api/auth/verify', '/api/auth/verify', '/api/tenants'
    ]);
    expect(tenantBinding.idFromName).not.toHaveBeenCalled();
    expect(tenantBinding.get).not.toHaveBeenCalled();
    expect(tenantStub.fetch).not.toHaveBeenCalled();
  });

  it('routes authenticated guest directory reads to the identity Durable Object', async () => {
    const calls = [];
    const stub = {
      fetch: vi.fn(async (request) => {
        const url = new URL(request.url);
        calls.push({ path: url.pathname, authorization: request.headers.get('Authorization') });
        if (url.pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'guest-1', role: 'guest' } }), { status: 200 });
        }
        if (url.pathname === '/api/tenants') {
          return new Response(JSON.stringify({
            version: 1, mode: 'directory-metadata-only', financialDataEnabled: false, tenants: []
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'Not found.' }), { status: 404 });
      })
    };
    const binding = {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => stub)
    };
    const response = await worker.fetch(new Request('https://worker.test/api/tenants', {
      headers: { 'X-App-Auth': 'guest-token' }
    }), { PORTFOLIO_STATE_DO: binding });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ mode: 'directory-metadata-only', financialDataEnabled: false });
    expect(binding.idFromName).toHaveBeenCalledWith('portfolio_state');
    expect(calls.map((call) => call.path)).toEqual(['/api/auth/verify', '/api/tenants']);
  });

  it('delegates tenant membership writes to scoped DO authorization but keeps shared portfolio writes guest-blocked', async () => {
    const calls = [];
    const stub = {
      fetch: vi.fn(async (request) => {
        const url = new URL(request.url);
        calls.push(url.pathname);
        if (url.pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'guest-1', role: 'guest' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'Tenant not found or membership management is not permitted.' }), { status: 404 });
      })
    };
    const binding = { idFromName: vi.fn((name) => name), get: vi.fn(() => stub) };
    const body = JSON.stringify({ userId: 'guest-2' });
    const delegated = await worker.fetch(new Request('https://worker.test/api/tenants/tenant-id-123456/memberships/revoke', {
      method: 'POST',
      headers: { 'X-App-Auth': 'guest-token', 'Content-Type': 'application/json' },
      body
    }), { PORTFOLIO_STATE_DO: binding });
    expect(delegated.status).toBe(404);
    expect(calls).toEqual(['/api/auth/verify', '/api/tenants/tenant-id-123456/memberships/revoke']);

    calls.length = 0;
    const legacyWrite = await worker.fetch(new Request('https://worker.test/api/state', {
      method: 'POST',
      headers: { 'X-App-Auth': 'guest-token', 'Content-Type': 'application/json' },
      body: '{}'
    }), { PORTFOLIO_STATE_DO: binding });
    expect(legacyWrite.status).toBe(403);
    expect(calls).toEqual(['/api/auth/verify']);
  });
});


describe('retired TradeNet session cleanup', () => {
  it('deletes the stored Market Depth SID once and records the migration', async () => {
    const values = new Map([['freedom:tradenet-session', {
      sid: 'sensitive-sid-value-123456',
      expiresAt: Date.now() + 60_000,
      real: true
    }]]);
    const storage = {
      get: vi.fn(async key => values.get(key)),
      put: vi.fn(async (key, value) => { values.set(key, value); }),
      delete: vi.fn(async key => values.delete(key))
    };
    const store = new PortfolioStateDO({ storage }, {});

    await store.clearRetiredTradeNetSession();
    expect(values.has('freedom:tradenet-session')).toBe(false);
    expect(values.get('migration:market-depth-session-cleanup')).toBe(true);

    await store.clearRetiredTradeNetSession();
    expect(storage.delete).toHaveBeenCalledTimes(1);
    expect(storage.put).toHaveBeenCalledTimes(1);
  });
});



describe('Finnhub exchange calendar route', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns sanitized holiday and early-close events plus a current session snapshot', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        exchange: 'L', timezone: 'Europe/London',
        data: [
          { eventName: 'Christmas Day', atDate: '2026-12-25', tradingHour: '' },
          { eventName: 'Christmas Eve', atDate: '2026-12-24', tradingHour: '08:00-12:30', rawSecret: 'hidden' },
          { eventName: 'Invalid date', atDate: '2026-02-30', tradingHour: '' }
        ]
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        exchange: 'L', timezone: 'Europe/London', isOpen: false,
        session: null, holiday: null, t: 1793966400, token: 'hidden'
      }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request(
      'https://worker.test/?action=market-calendar&exchange=LSE',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), { GATEWAY_SECRET: 'test-secret', FINNHUB_KEY: 'private-key' });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data).toMatchObject({
      provider: 'Finnhub',
      exchange: 'LSE',
      providerExchange: 'L',
      timeZone: 'Europe/London',
      holidays: ['2026-12-25'],
      earlyCloses: { '2026-12-24': 750 },
      marketStatus: { isOpen: false, timeZone: 'Europe/London', timestamp: 1793966400000 }
    });
    expect(data.events).toHaveLength(2);
    expect(JSON.stringify(data)).not.toContain('rawSecret');
    expect(JSON.stringify(data)).not.toContain('private-key');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects unsupported exchanges and missing provider credentials before fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const unsupported = await worker.fetch(new Request(
      'https://worker.test/?action=market-calendar&exchange=UNKNOWN',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), { GATEWAY_SECRET: 'test-secret', FINNHUB_KEY: 'key' });
    const missingKey = await worker.fetch(new Request(
      'https://worker.test/?action=market-calendar&exchange=NASDAQ',
      { headers: { 'X-App-Auth': 'test-secret' } }
    ), { GATEWAY_SECRET: 'test-secret' });
    expect(unsupported.status).toBe(400);
    expect(missingKey.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

  it('refreshes current market status faster than the holiday calendar', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-07T12:00:00.000Z'));
    try {
      const initialStatusTime = Math.floor(Date.now() / 1000);
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({
          exchange: 'HK', timezone: 'Asia/Hong_Kong',
          data: [{ eventName: 'Christmas Day', atDate: '2026-12-25', tradingHour: '' }]
        }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          exchange: 'HK', timezone: 'Asia/Hong_Kong', isOpen: false,
          session: 'closed', holiday: null, t: initialStatusTime
        }), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const env = { GATEWAY_SECRET: 'test-secret', FINNHUB_KEY: 'private-key' };
      const request = () => worker.fetch(new Request(
        'https://worker.test/?action=market-calendar&exchange=HKEX',
        { headers: { 'X-App-Auth': 'test-secret' } }
      ), env);

      const first = await request();
      expect(first.status).toBe(200);
      await first.json();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      vi.setSystemTime(new Date(Date.now() + 16_000));
      const refreshedStatusTime = Math.floor(Date.now() / 1000);
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        exchange: 'HK', timezone: 'Asia/Hong_Kong', isOpen: true,
        session: 'regular', holiday: null, t: refreshedStatusTime
      }), { status: 200 }));

      const second = await request();
      expect(second.status).toBe(200);
      await expect(second.json()).resolves.toMatchObject({
        marketStatus: { isOpen: true, timestamp: refreshedStatusTime * 1000 }
      });
      // The 6-hour holiday schedule is reused; the 15-second live session
      // snapshot has expired and is fetched again.
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

describe('Finnhub market-data routes',()=>{
 afterEach(()=>vi.unstubAllGlobals());
 it('returns sanitized historical OHLCV candles',async()=>{
  const fetchMock=vi.fn().mockResolvedValue(new Response(JSON.stringify({s:'ok',t:[1793966400],o:[280],h:[286],l:[279],c:[284.64],v:[1000]}),{status:200}));
  vi.stubGlobal('fetch',fetchMock);
  const response=await worker.fetch(new Request('https://worker.test/?action=provider-history&symbol=GOOGL&resolution=D&from=1793960000&to=1794060000',{headers:{'X-App-Auth':'test-secret'}}),{GATEWAY_SECRET:'test-secret',FINNHUB_KEY:'private-key'});
  expect(response.status).toBe(200);const data=await response.json();
  expect(data).toMatchObject({provider:'Finnhub',symbol:'GOOGL',points:[{timestamp:1793966400000,price:284.64,open:280,high:286,low:279,volume:1000}]});
  expect(JSON.stringify(data)).not.toContain('private-key');
 });
 it('rejects invalid history range/resolution and missing credentials',async()=>{
  const fetchMock=vi.fn();vi.stubGlobal('fetch',fetchMock);
  const bad=await worker.fetch(new Request('https://worker.test/?action=provider-history&symbol=GOOGL&resolution=2&from=1793960000&to=1794060000',{headers:{'X-App-Auth':'test-secret'}}),{GATEWAY_SECRET:'test-secret',FINNHUB_KEY:'key'});
  const noKey=await worker.fetch(new Request('https://worker.test/?action=provider-history&symbol=GOOGL&resolution=D&from=1793960000&to=1794060000',{headers:{'X-App-Auth':'test-secret'}}),{GATEWAY_SECRET:'test-secret'});
  expect(bad.status).toBe(400);expect(noKey.status).toBe(503);expect(fetchMock).not.toHaveBeenCalled();
 });
 it('returns typed earnings/dividend events and allows partial feed failure',async()=>{
   const fetchMock=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({earningsCalendar:[{symbol:'GOOGL',date:'2026-11-07',hour:'amc',epsEstimate:2.1,rawSecret:'hidden'}]}),{status:200})).mockResolvedValueOnce(new Response(JSON.stringify([{symbol:'GOOGL',date:'2026-11-10',amount:0.2,payDate:'2026-11-20',currency:'USD',rawSecret:'hidden'}]),{status:200})).mockResolvedValueOnce(new Response(JSON.stringify([{symbol:'GOOGL',date:'2026-11-20',fromFactor:1,toFactor:4,rawSecret:'hidden'}]),{status:200}));
  vi.stubGlobal('fetch',fetchMock);
   const response=await worker.fetch(new Request('https://worker.test/?action=market-events&symbol=GOOGL&from=2026-11-01&to=2026-11-30',{headers:{'X-App-Auth':'test-secret'}}),{GATEWAY_SECRET:'test-secret',FINNHUB_KEY:'private-key'});
  expect(response.status).toBe(200);const data=await response.json();
   expect(data).toMatchObject({earnings:[{date:'2026-11-07',epsEstimate:2.1}],dividends:[{date:'2026-11-10',amount:0.2,payDate:'2026-11-20',currency:'USD'}],corporateActions:[{date:'2026-11-20',fromFactor:1,toFactor:4}],corporateActionsAvailable:true});
  expect(JSON.stringify(data)).not.toContain('rawSecret');expect(JSON.stringify(data)).not.toContain('private-key');
 });
 it('withholds provider event rows that omit or mismatch their instrument symbol',async()=>{
  const fetchMock=vi.fn()
   .mockResolvedValueOnce(new Response(JSON.stringify({earningsCalendar:[
    {date:'2026-12-07',epsEstimate:2.1},
    {symbol:'MSFT',date:'2026-12-08',epsEstimate:2.2}
   ]}),{status:200}))
   .mockResolvedValueOnce(new Response(JSON.stringify([
    {date:'2026-12-10',amount:0.2,currency:'USD'},
    {symbol:'MSFT',date:'2026-12-11',amount:0.3,currency:'USD'}
   ]),{status:200}))
   .mockResolvedValueOnce(new Response(JSON.stringify([
    {date:'2026-12-20',fromFactor:1,toFactor:4},
    {symbol:'MSFT',date:'2026-12-21',fromFactor:1,toFactor:2}
   ]),{status:200}));
  vi.stubGlobal('fetch',fetchMock);
  const response=await worker.fetch(new Request('https://worker.test/?action=market-events&symbol=PT02SYMBOLCHECK&from=2026-12-01&to=2026-12-31',{headers:{'X-App-Auth':'test-secret'}}),{GATEWAY_SECRET:'test-secret',FINNHUB_KEY:'private-key'});
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
   earningsAvailable:true,dividendsAvailable:true,corporateActionsAvailable:true,
   earnings:[],dividends:[],corporateActions:[]
  });
 });
 it('keeps the available feed when the other feed fails',async()=>{
  const fetchMock=vi.fn(async input=>String(input).includes('/calendar/earnings')
   ?new Response(JSON.stringify({earningsCalendar:[{symbol:'PT02EVENTS',date:'2026-12-07'}]}),{status:200})
   :new Response('{}',{status:503}));
  vi.stubGlobal('fetch',fetchMock);
  const response=await worker.fetch(new Request('https://worker.test/?action=market-events&symbol=PT02EVENTS&from=2026-12-01&to=2026-12-31',{headers:{'X-App-Auth':'test-secret'}}),{GATEWAY_SECRET:'test-secret',FINNHUB_KEY:'key'});
  expect(response.status).toBe(200);await expect(response.json()).resolves.toMatchObject({earningsAvailable:true,dividendsAvailable:false,corporateActionsAvailable:false,earnings:[{date:'2026-12-07'}],dividends:[],corporateActions:[]});
 });
});


describe("Freedom daily historical candles", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("calls TradeNet getHloc with the documented daily timeframe and requested UTC date range", async () => {
    const hloc = [{ t: 1793491200, o: 280, h: 286, l: 279, c: 284.64, v: 1000 }];
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ hloc }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);

    const startAt = Date.parse("2026-11-01T00:00:00.000Z");
    const endAt = Date.parse("2026-11-07T23:59:00.000Z");
    const response = await worker.fetch(new Request(
      "https://worker.test/?action=freedom-history&symbol=GOOGL.US&startAt=" + startAt + "&endAt=" + endAt,
      { headers: { "X-App-Auth": "test-secret" } }
    ), {
      GATEWAY_SECRET: "test-secret",
      FREEDOM_PUBLIC_KEY: "public-key",
      FREEDOM_PRIVATE_KEY: "private-key"
    });

    expect(response.status).toBe(200);
    const responseBody = await response.json();
    expect(responseBody).toMatchObject({
      ok: true,
      provider: "Freedom TradeNet",
      symbol: "GOOGL.US",
      data: { hloc }
    });
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://tradernet.com/api/getHloc");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      id: "GOOGL.US",
      timeframe: 1440,
      date_from: "01.11.2026 00:00",
      date_to: "07.11.2026 23:59",
      count: 0,
      intervalMode: "ClosedRay"
    });
    const serialized = JSON.stringify(responseBody);
    expect(serialized).not.toContain("public-key");
    expect(serialized).not.toContain("private-key");
  });

  it("rejects malformed or overlong date ranges before reaching TradeNet", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const startAt = Date.parse("2025-01-01T00:00:00.000Z");
    const endAt = Date.parse("2026-11-07T00:00:00.000Z");
    const response = await worker.fetch(new Request(
      "https://worker.test/?action=freedom-history&symbol=GOOGL.US&startAt=" + startAt + "&endAt=" + endAt,
      { headers: { "X-App-Auth": "test-secret" } }
    ), {
      GATEWAY_SECRET: "test-secret",
      FREEDOM_PUBLIC_KEY: "public-key",
      FREEDOM_PRIVATE_KEY: "private-key"
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "Freedom history date range is invalid or exceeds the one-year limit."
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});


describe("server diagnostic log redaction", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("emits only an allowlisted server event and never serializes the supplied error", () => {
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("https://broker.example/private?token=secret AAPL $12,345");
    logServerDiagnostic("error", "gemini_provider_failed", error);
    expect(output).toHaveBeenCalledOnce();
    const entry = String(output.mock.calls[0][0]);
    expect(entry).toContain('"type":"server_diagnostic"');
    expect(entry).toContain('"category":"gemini_provider_failed"');
    for (const secret of ["broker.example", "token=secret", "AAPL", "$12,345"]) {
      expect(entry).not.toContain(secret);
    }
  });

  it("emits fixed broker Net Assets cron diagnostics without serializing errors", () => {
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    logServerDiagnostic("error", "broker_net_assets_cron_failed", new Error("broker account secret"));
    logServerDiagnostic("error", "broker_net_assets_cron_partial_failure", new Error("raw provider response"));
    expect(output.mock.calls.map(([entry]) => JSON.parse(String(entry)).category)).toEqual([
      "broker_net_assets_cron_failed",
      "broker_net_assets_cron_partial_failure"
    ]);
    for (const [entry] of output.mock.calls) {
      expect(String(entry)).not.toContain("broker account secret");
      expect(String(entry)).not.toContain("raw provider response");
    }
  });

  it("rejects caller-controlled diagnostic categories", () => {
    const output = vi.spyOn(console, "warn").mockImplementation(() => {});
    logServerDiagnostic("warn", "account-secret-token");
    expect(String(output.mock.calls[0][0])).toBe('{"type":"server_diagnostic","category":"unknown"}');
  });

  it("captures only allowlisted provider metrics for success, cache, and failure paths", async () => {
    // The earlier Finnhub 429 validation deliberately leaves a provider-wide cooldown.
    // Use Twelve Data here so this test measures log redaction, not cooldown reset behavior.
    const output = vi.spyOn(console, "info").mockImplementation(() => {});
    const upstreamError = "https://provider.example/private?token=upstream-secret AAPL $12,345";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ quote: "ok", upstreamPayload: "provider-private-payload" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: upstreamError }), {
        status: 503,
        headers: { "Content-Type": "application/json" }
      }));
    vi.stubGlobal("fetch", fetchMock);

    const fetchQuote = (symbol) => worker.fetch(new Request(
      "https://worker.test/?action=provider-quote&provider=twelvedata&symbol=" + symbol,
      { headers: { "X-App-Auth": "test-secret" } }
    ), { GATEWAY_SECRET: "test-secret", TWELVE_KEY: "private-provider-api-key" });

    const first = await fetchQuote("LOGTESTA");
    const cached = await fetchQuote("LOGTESTA");
    const failed = await fetchQuote("LOGTESTB");
    expect(first.status).toBe(200);
    expect(cached.status).toBe(200);
    expect(failed.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const events = output.mock.calls.map(([entry]) => JSON.parse(String(entry)));
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({ type: "provider_metric", metric: "provider_request", provider: "twelvedata", success: true });
    expect(events[0].durationMs).toEqual(expect.any(Number));
    expect(events[1]).toEqual({ type: "provider_metric", metric: "cache_hit", provider: "twelvedata" });
    expect(events[2]).toMatchObject({ type: "provider_metric", metric: "provider_failure", provider: "twelvedata" });
    expect(events[2].durationMs).toEqual(expect.any(Number));

    for (const event of events) {
      expect(Object.keys(event).every((key) => ["type", "metric", "provider", "durationMs", "success"].includes(key))).toBe(true);
      const serialized = JSON.stringify(event);
      for (const secret of ["LOGTESTA", "LOGTESTB", "private-provider-api-key", "provider.example", "upstream-secret", "provider-private-payload", "AAPL", "$12,345"]) {
        expect(serialized).not.toContain(secret);
      }
    }
  });

  it("keeps Worker and Durable Object failure call sites free of raw error serialization", () => {
    const workerSource = readFileSync(new URL("./worker.js", import.meta.url), "utf8");
    const freedomStreamTicketsSource = readFileSync(new URL("./worker/freedomStreamTickets.js", import.meta.url), "utf8");
    const stateStoreSource = readFileSync(new URL("./state-store.js", import.meta.url), "utf8");
    expect(workerSource).not.toContain('console.error("Persistent TradeNet quote socket failed", error)');
    expect(workerSource).not.toContain('console.error("Persistent TradeNet account socket failed", error)');
    expect(workerSource).not.toContain('console.error("Persistent TradeNet Market Depth socket failed", error)');
    expect(workerSource).not.toContain('console.error("Account Durable Object request failed", error)');
    expect(workerSource).not.toContain("...fields");
    expect(stateStoreSource).not.toContain('error instanceof Error ? error.message : "unknown error"');
    expect(freedomStreamTicketsSource).toContain('logServerDiagnostic("error", route.event, error)');
    for (const event of [
      "tradenet_quote_stream_failed",
      "tradenet_account_stream_failed",
      "tradenet_market_depth_stream_failed"
    ]) {
      expect(freedomStreamTicketsSource).toContain(`event: "${event}"`);
    }
    expect(stateStoreSource).toContain('logServerDiagnostic("warn", "session_cleanup_deferred", error)');
  });
});


describe('TradeNet Market Depth protocol recovery', () => {
  it('resubscribes for a replacement snapshot when a delta sequence is out of sync', () => {
    const upstream = { readyState: 1, send: vi.fn() };
    const session = {
      streamId: 'depth-test-stream',
      symbol: 'AAPL.US',
      upstream,
      book: createFreedomMarketDepthBook('AAPL.US'),
      resyncAttempts: 0,
      resyncing: false,
      lastActivityAt: 0,
      lastUpdatedAt: 0
    };
    session.book.apply({
      i: 'AAPL.US',
      n: 0,
      cnt: 2,
      ins: [
        { k: 0, p: 101, q: 1, s: 'S' },
        { k: 1, p: 100, q: 1, s: 'B' }
      ]
    });
    const instance = {
      sendFreedomMarketDepthError: vi.fn(),
      sendFreedomMarketDepthResyncing: vi.fn(),
      closeFreedomMarketDepthSession: vi.fn(),
      sendFreedomMarketDepthSnapshot: vi.fn()
    };

    BrokerStreamDO.prototype.processFreedomMarketDepthUpdate.call(instance, session, {
      i: 'AAPL.US',
      n: 2,
      cnt: 2,
      upd: [{ k: 1, p: 100, q: 2, s: 'B' }]
    });

    expect(upstream.send).toHaveBeenCalledWith(JSON.stringify(['orderBook', ['AAPL.US']]));
    expect(instance.sendFreedomMarketDepthResyncing).toHaveBeenCalledOnce();
    expect(session.resyncing).toBe(true);
    expect(session.resyncAttempts).toBe(1);
    expect(session.book.updateCount).toBe(0);
    expect(instance.sendFreedomMarketDepthError).not.toHaveBeenCalled();
    expect(instance.closeFreedomMarketDepthSession).not.toHaveBeenCalled();

    BrokerStreamDO.prototype.processFreedomMarketDepthUpdate.call(instance, session, {
      i: 'AAPL.US',
      n: 0,
      cnt: 2,
      ins: [
        { k: 0, p: 102, q: 3, s: 'S' },
        { k: 1, p: 101, q: 4, s: 'B' }
      ]
    });
    expect(session.book.snapshot()).toMatchObject({
      sequence: 0,
      providerLevelCount: 2,
      initialSequence: 0
    });
    expect(session.resyncing).toBe(false);
    expect(session.resyncAttempts).toBe(0);
    expect(instance.sendFreedomMarketDepthSnapshot).toHaveBeenCalledOnce();
  });

  it.each([
    ['resync exhaustion', 3, false, 'market_depth_out_of_sync'],
    ['resubscription failure', 0, true, 'market_depth_resubscription_failed']
  ])('maps Market Depth %s to a fixed tagged client error', (label, resyncAttempts, failResubscription, expectedCode) => {
    const upstream = {
      readyState: 1,
      send: vi.fn(() => {
        if (failResubscription) throw new Error('raw provider secret must never escape');
      })
    };
    const session = {
      streamId: 'depth-error-test',
      symbol: 'AAPL.US',
      upstream,
      resyncAttempts,
      resyncing: false,
      lastActivityAt: 0,
      lastUpdatedAt: 0,
      book: createFreedomMarketDepthBook('AAPL.US')
    };
    session.book.apply({
      i: 'AAPL.US',
      n: 0,
      cnt: 2,
      ins: [
        { k: 0, p: 101, q: 1, s: 'S' },
        { k: 1, p: 100, q: 1, s: 'B' }
      ]
    });
    const sendError = vi.fn();
    const closeSession = vi.fn();
    const instance = {
      sendFreedomMarketDepthError: sendError,
      sendFreedomMarketDepthResyncing: vi.fn(),
      closeFreedomMarketDepthSession: closeSession,
      sendFreedomMarketDepthSnapshot: vi.fn()
    };

    BrokerStreamDO.prototype.processFreedomMarketDepthUpdate.call(instance, session, {
      i: 'AAPL.US',
      n: 2,
      cnt: 2,
      upd: [{ k: 1, p: 100, q: 2, s: 'B' }]
    });

    expect(sendError).toHaveBeenCalledWith(
      session,
      expect.objectContaining({ code: expectedCode })
    );
    expect(closeSession).toHaveBeenCalledWith(
      session.streamId,
      expect.any(String)
    );
    expect(closeSession.mock.calls[0][1]).not.toContain('raw provider secret');
  });

  it('ignores stale incremental deltas while waiting for a replacement n=0 snapshot', async () => {
    const upstream = { readyState: 1 };
    const session = {
      streamId: 'depth-test-stream',
      symbol: 'AAPL.US',
      upstream,
      ready: true,
      resyncing: true,
      pendingUpdates: []
    };
    const instance = {
      freedomDepthStreams: new Map([[session.streamId, session]]),
      processFreedomMarketDepthUpdate: vi.fn(),
      sendFreedomMarketDepthError: vi.fn(),
      closeFreedomMarketDepthSession: vi.fn()
    };

    await BrokerStreamDO.prototype.handleFreedomMarketDepthUpstreamMessage.call(
      instance, session, upstream,
      JSON.stringify(['b', { i: 'AAPL.US', n: 1, cnt: 2, upd: [{ k: 1, p: 100, q: 2, s: 'B' }] }]),
      'test-sid'
    );
    await BrokerStreamDO.prototype.handleFreedomMarketDepthUpstreamMessage.call(
      instance, session, upstream,
      JSON.stringify(['b', { i: 'AAPL.US', n: null, cnt: 2, ins: [] }]),
      'test-sid'
    );
    await BrokerStreamDO.prototype.handleFreedomMarketDepthUpstreamMessage.call(
      instance, session, upstream,
      JSON.stringify(['b', { i: 'AAPL.US', n: 0, cnt: 0, ins: [] }]),
      'test-sid'
    );
    await BrokerStreamDO.prototype.handleFreedomMarketDepthUpstreamMessage.call(
      instance, session, upstream,
      JSON.stringify(['b', {
        i: 'AAPL.US', n: 0, ins: [], del: [], upd: []
      }]),
      'test-sid'
    );
    await BrokerStreamDO.prototype.handleFreedomMarketDepthUpstreamMessage.call(
      instance, session, upstream,
      JSON.stringify(['b', {
        i: 'AAPL.US', n: 0, cnt: -1, ins: [], del: [], upd: []
      }]),
      'test-sid'
    );
    expect(instance.processFreedomMarketDepthUpdate).not.toHaveBeenCalled();

    const snapshot = {
      i: 'AAPL.US',
      n: 0,
      cnt: 2,
      del: [],
      ins: [
        { k: 0, p: 102, q: 3, s: 'S' },
        { k: 1, p: 101, q: 4, s: 'B' }
      ],
      upd: []
    };
    await BrokerStreamDO.prototype.handleFreedomMarketDepthUpstreamMessage.call(
      instance, session, upstream, JSON.stringify(['b', snapshot]), 'test-sid'
    );
    expect(instance.processFreedomMarketDepthUpdate).toHaveBeenCalledWith(session, snapshot);
    expect(session.resyncing).toBe(false);
  });

  it('filters buffered stale deltas before accepting a replacement snapshot after production handshake', async () => {
    const socket = { readyState: 1 };
    const staleDelta = {
      i: 'AAPL.US', n: 1, cnt: 2,
      upd: [{ k: 1, p: 100, q: 5, s: 'B' }]
    };
    const replacement = {
      i: 'AAPL.US', n: 0, cnt: 2,
      del: [],
      ins: [
        { k: 0, p: 102, q: 3, s: 'S' },
        { k: 1, p: 101, q: 4, s: 'B' }
      ],
      upd: []
    };
    const session = {
      streamId: 'depth-buffered-resync',
      symbol: 'AAPL.US',
      upstream: socket,
      ready: false,
      resyncing: true,
      pendingUpdates: [staleDelta, { ...replacement, cnt: undefined }, replacement],
      waiter: { resolve: vi.fn(), reject: vi.fn() }
    };
    const instance = {
      env: { FREEDOM_LOGIN: 'broker-login' },
      freedomDepthStreams: new Map([[session.streamId, session]]),
      processFreedomMarketDepthUpdate: vi.fn(),
      invalidateFreedomTradeNetSession: vi.fn()
    };

    await BrokerStreamDO.prototype.handleFreedomMarketDepthUpstreamMessage.call(
      instance, session, socket,
      JSON.stringify(['userData', {
        isDemo: false, real: true, mode: 'prod', authLogin: 'broker-login'
      }]),
      'test-sid'
    );

    expect(session.ready).toBe(true);
    expect(session.resyncing).toBe(false);
    expect(session.waiter.resolve).toHaveBeenCalledOnce();
    expect(instance.processFreedomMarketDepthUpdate).toHaveBeenCalledOnce();
    expect(instance.processFreedomMarketDepthUpdate).toHaveBeenCalledWith(session, replacement);
  });

  it('closes rather than resubscribing forever when the bounded recovery budget is exhausted', () => {
    const upstream = { readyState: 1, send: vi.fn() };
    const session = {
      streamId: 'depth-test-stream',
      symbol: 'AAPL.US',
      upstream,
      book: createFreedomMarketDepthBook('AAPL.US'),
      resyncAttempts: 0,
      resyncing: false
    };
    const instance = {
      sendFreedomMarketDepthError: vi.fn(),
      sendFreedomMarketDepthResyncing: vi.fn(),
      closeFreedomMarketDepthSession: vi.fn(),
      sendFreedomMarketDepthSnapshot: vi.fn()
    };

    for (let attempt = 0; attempt < 4; attempt += 1) {
      session.book = createFreedomMarketDepthBook('AAPL.US');
      session.book.apply({
        i: 'AAPL.US',
        n: 0,
        cnt: 2,
        ins: [
          { k: 0, p: 101, q: 1, s: 'S' },
          { k: 1, p: 100, q: 1, s: 'B' }
        ]
      });
      session.resyncing = false;
      BrokerStreamDO.prototype.processFreedomMarketDepthUpdate.call(instance, session, {
        i: 'AAPL.US',
        n: 2,
        cnt: 2,
        upd: [{ k: 1, p: 100, q: 2, s: 'B' }]
      });
    }

    expect(upstream.send).toHaveBeenCalledTimes(3);
    expect(instance.sendFreedomMarketDepthError).toHaveBeenCalledOnce();
    expect(instance.closeFreedomMarketDepthSession).toHaveBeenCalledOnce();
  });
});


describe('TradeNet historical FX reference action', () => {
  afterEach(() => vi.unstubAllGlobals());

  function createWorkerHarness(role = 'guest') {
    const values = new Map();
    const storage = {
      get: async (key) => values.get(key),
      put: async (key, value) => values.set(key, value),
      delete: async (key) => values.delete(key),
      transaction: async (callback) => callback({
        get: async (key) => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async (key) => values.delete(key)
      })
    };
    const internalSecret = 'local-test-marker-' + 'x'.repeat(40);
    const store = new PortfolioStateDO({ storage }, { TENANT_INTERNAL_AUTH_SECRET: internalSecret });
    const stateStub = {
      fetch: async (request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'fx-market-data-user', role } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return store.fetch(request);
      }
    };
    const namespace = {
      idFromName: vi.fn((name) => name),
      get: vi.fn(() => stateStub)
    };
    return {
      env: {
        PORTFOLIO_STATE_DO: namespace,
        TENANT_INTERNAL_AUTH_SECRET: internalSecret,
        FREEDOM_PUBLIC_KEY: 'test-public-key',
        FREEDOM_PRIVATE_KEY: 'test-private-key'
      },
      namespace
    };
  }

  it('returns a sanitized date-only batch, serves cache hits, and enforces the shared 4/minute quota', async () => {
    const fetchMock = vi.fn(async (_url, init) => {
      const params = JSON.parse(init.body);
      const rates = {};
      const details = {};
      for (const currency of params.currencies) {
        const available = currency !== 'AMD';
        rates[currency] = available ? '0.92' : null;
        details[currency] = {
          rate: available ? 0.92 : null,
          date: params.date,
          sources: ['ECB'],
          sourceTitles: ['European Central Bank']
        };
      }
      return new Response(JSON.stringify({
        rates,
        details,
        accountId: 'must-not-be-returned',
        privateKey: 'must-not-be-returned'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const harness = createWorkerHarness('guest');

    const get = (date, currencies = 'EUR') => worker.fetch(new Request(
      'https://worker.test/?action=freedom-fx-rates&baseCurrency=USD' +
      '&currencies=' + encodeURIComponent(currencies) + '&date=' + date,
      { headers: { 'X-App-Auth': 'guest-session' } }
    ), harness.env);

    const firstResponse = await get('2026-12-03', 'EUR,AMD');
    expect(firstResponse.status).toBe(200);
    expect(firstResponse.headers.get('Cache-Control')).toBe('no-store');
    const first = await firstResponse.json();
    expect(first).toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      cached: false,
      data: {
        provider: 'TRADENET',
        baseCurrency: 'USD',
        requestedDate: '2026-12-03',
        quality: 'partial',
        rates: [
          {
            quoteCurrency: 'EUR',
            direction: 'BASE_TO_QUOTE',
            rate: 0.92,
            effectiveDate: '2026-12-03',
            sources: ['ECB'],
            quality: 'complete',
            freshness: 'same-date'
          },
          {
            quoteCurrency: 'AMD',
            rate: null,
            status: 'unavailable',
            quality: 'unavailable',
            freshness: 'unavailable'
          }
        ]
      }
    });
    expect(JSON.stringify(first)).not.toContain('must-not-be-returned');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://tradernet.com/api/getCrossRatesForDate');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      base_currency: 'USD',
      currencies: ['EUR', 'AMD'],
      date: '2026-12-03'
    });

    const cachedResponse = await get('2026-12-03', 'EUR,AMD');
    expect(cachedResponse.status).toBe(200);
    await expect(cachedResponse.json()).resolves.toMatchObject({ cached: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect((await get('2026-12-02')).status).toBe(200);
    expect((await get('2026-12-01')).status).toBe(200);
    expect((await get('2026-11-30')).status).toBe(200);
    const limited = await get('2026-11-29');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(harness.namespace.idFromName).toHaveBeenCalledWith('portfolio_state');
  });

  it('rejects malformed dates, repeated/base currencies and unsafe source selectors before provider access', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const harness = createWorkerHarness('admin');
    const get = (query) => worker.fetch(new Request(
      'https://worker.test/?action=freedom-fx-rates&' + query,
      { headers: { 'X-App-Auth': 'admin-session' } }
    ), harness.env);

    expect((await get('baseCurrency=USD&currencies=EUR&date=2026-02-30')).status).toBe(400);
    expect((await get('baseCurrency=USD&currencies=USD&date=2026-12-03')).status).toBe(400);
    expect((await get('baseCurrency=USD&currencies=EUR%2CEUR&date=2026-12-03')).status).toBe(400);
    expect((await get('baseCurrency=USD&currencies=EUR&date=2026-12-03&source=ECB%26DROP')).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed when the shared Durable Object quota/cache boundary is unavailable', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-fx-rates&baseCurrency=USD&currencies=EUR&date=2026-12-03',
      { headers: { 'X-App-Auth': 'session' } }
    ), {
      FREEDOM_PUBLIC_KEY: 'test-public-key',
      FREEDOM_PRIVATE_KEY: 'test-private-key',
      PORTFOLIO_STATE_DO: {
        idFromName: () => 'portfolio_state',
        get: () => ({
          fetch: async (request) => {
            if (new URL(request.url).pathname === '/api/auth/verify') {
              return new Response(JSON.stringify({ user: { id: 'fx-test-admin', role: 'admin' } }), {
                status: 200, headers: { 'Content-Type': 'application/json' }
              });
            }
            throw new Error('DO offline');
          }
        })
      }
    });
    expect(response.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('keeps unavailable historical FX in the transient cache without promoting it to the archive', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse('2026-12-03T08:00:00.000Z'));
      const fetchMock = vi.fn(async (_url, init) => {
        const params = JSON.parse(init.body);
        return new Response(JSON.stringify({
          rates: { EUR: null },
          details: { EUR: { rate: null, date: params.date } }
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      });
      vi.stubGlobal('fetch', fetchMock);
      const harness = createWorkerHarness('guest');
      const get = () => worker.fetch(new Request(
        'https://worker.test/?action=freedom-fx-rates&baseCurrency=USD&currencies=EUR&date=2026-12-03',
        { headers: { 'X-App-Auth': 'guest-session' } }
      ), harness.env);

      const firstResponse = await get();
      expect(firstResponse.status).toBe(200);
      await expect(firstResponse.json()).resolves.toMatchObject({
        cached: false,
        archived: false,
        data: { quality: 'unavailable', rates: [{ rate: null, quality: 'unavailable' }] }
      });

      const cachedResponse = await get();
      expect(cachedResponse.status).toBe(200);
      await expect(cachedResponse.json()).resolves.toMatchObject({
        cached: true,
        archived: false,
        data: { quality: 'unavailable', requestedDate: '2026-12-03' }
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('archives complete exact-date batches beyond the transient cache lifetime', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse('2026-12-03T08:00:00.000Z'));
      const fetchMock = vi.fn(async (_url, init) => {
        const params = JSON.parse(init.body);
        const rates = {};
        const details = {};
        for (const currency of params.currencies) {
          rates[currency] = 0.92;
          details[currency] = {
            rate: 0.92,
            date: params.date,
            sources: ['ECB'],
            sourceTitles: ['European Central Bank']
          };
        }
        return new Response(JSON.stringify({ rates, details }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      });
      vi.stubGlobal('fetch', fetchMock);
      const harness = createWorkerHarness('guest');
      const get = () => worker.fetch(new Request(
        'https://worker.test/?action=freedom-fx-rates&baseCurrency=USD&currencies=EUR&date=2026-12-03',
        { headers: { 'X-App-Auth': 'guest-session' } }
      ), harness.env);

      const firstResponse = await get();
      expect(firstResponse.status).toBe(200);
      await expect(firstResponse.json()).resolves.toMatchObject({
        cached: false,
        archived: true,
        data: {
          quality: 'complete',
          rates: [{
            quoteCurrency: 'EUR',
            effectiveDate: '2026-12-03',
            freshness: 'same-date',
            quality: 'complete'
          }]
        }
      });

      vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
      const archivedResponse = await get();
      expect(archivedResponse.status).toBe(200);
      await expect(archivedResponse.json()).resolves.toMatchObject({
        cached: true,
        archived: true,
        data: { requestedDate: '2026-12-03', quality: 'complete' }
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

});


describe("Durable Object WebSocket heartbeat routing and upstream backoff", () => {
  function createStreamStore() {
    const values = new Map();
    const storage = {
      get: vi.fn(async (key) => values.get(key)),
      put: vi.fn(async (key, value) => values.set(key, value)),
      delete: vi.fn(async (key) => values.delete(key)),
      transaction: vi.fn(async (callback) => callback({
        get: async (key) => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async (key) => values.delete(key)
      }))
    };
    const quoteClient = {
      readyState: 1,
      deserializeAttachment: () => ({ accountId: "guest-1", role: "guest", stream: "quotes", symbols: ["AAPL.US"] }),
      send: vi.fn()
    };
    const accountClient = {
      readyState: 1,
      deserializeAttachment: () => ({ accountId: "admin-1", role: "admin", stream: "account" }),
      send: vi.fn()
    };
    const ctx = {
      storage,
      getWebSockets: vi.fn((tag) => tag === "freedom-tradenet-quotes"
        ? [quoteClient]
        : tag === "freedom-tradenet-account" ? [accountClient] : [])
    };
    return { store: new BrokerStreamDO(ctx, {}), quoteClient, accountClient };
  }

  it("checks only the upstream belonging to the browser stream that sent a ping", async () => {
    const { store, quoteClient, accountClient } = createStreamStore();
    store.ensureFreedomQuoteUpstream = vi.fn(async () => {});
    store.ensureFreedomAccountUpstream = vi.fn(async () => {});
    store.broadcastFreedomAccountStatus = vi.fn();

    BrokerStreamDO.prototype.webSocketMessage.call(store, quoteClient, "ping");
    await Promise.resolve();
    expect(quoteClient.send).toHaveBeenCalledWith(expect.stringContaining('"type":"pong"'));
    expect(store.ensureFreedomQuoteUpstream).toHaveBeenCalledOnce();
    expect(store.ensureFreedomAccountUpstream).not.toHaveBeenCalled();

    BrokerStreamDO.prototype.webSocketMessage.call(store, accountClient, "ping");
    await Promise.resolve();
    expect(accountClient.send).toHaveBeenCalledWith(expect.stringContaining('"type":"pong"'));
    expect(store.ensureFreedomAccountUpstream).toHaveBeenCalledOnce();
    expect(store.ensureFreedomQuoteUpstream).toHaveBeenCalledOnce();
  });

  it("backs off failed quote and account recovery attempts independently", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T12:00:00.000Z"));
    try {
      const { store } = createStreamStore();
      store.connectFreedomQuoteUpstream = vi.fn().mockRejectedValue(new Error("temporary quote outage"));
      store.connectFreedomAccountUpstream = vi.fn().mockRejectedValue(new Error("temporary account outage"));

      await expect(store.ensureFreedomQuoteUpstream()).rejects.toThrow("temporary quote outage");
      await expect(store.ensureFreedomAccountUpstream()).rejects.toThrow("temporary account outage");
      expect(store.connectFreedomQuoteUpstream).toHaveBeenCalledOnce();
      expect(store.connectFreedomAccountUpstream).toHaveBeenCalledOnce();

      await expect(store.ensureFreedomQuoteUpstream()).resolves.toBeUndefined();
      await expect(store.ensureFreedomAccountUpstream()).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_999);
      await expect(store.ensureFreedomQuoteUpstream()).resolves.toBeUndefined();
      await expect(store.ensureFreedomAccountUpstream()).resolves.toBeUndefined();
      expect(store.connectFreedomQuoteUpstream).toHaveBeenCalledOnce();
      expect(store.connectFreedomAccountUpstream).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      await expect(store.ensureFreedomQuoteUpstream()).rejects.toThrow("temporary quote outage");
      await expect(store.ensureFreedomAccountUpstream()).rejects.toThrow("temporary account outage");
      expect(store.connectFreedomQuoteUpstream).toHaveBeenCalledTimes(2);
      expect(store.connectFreedomAccountUpstream).toHaveBeenCalledTimes(2);

      await expect(store.ensureFreedomQuoteUpstream(["AAPL.US"])).rejects.toMatchObject({
        status: 503,
        diagnostics: { retryAfterSeconds: 5 }
      });
      await expect(store.ensureFreedomAccountUpstream(true)).rejects.toMatchObject({
        status: 503,
        diagnostics: { retryAfterSeconds: 5 }
      });
      expect(store.connectFreedomQuoteUpstream).toHaveBeenCalledTimes(2);
      expect(store.connectFreedomAccountUpstream).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not replace provider lockout retry timing with the local reconnect backoff", async () => {
    const { store } = createStreamStore();
    const blocked = Object.assign(new Error("TradeNet login is blocked."), { status: 423 });
    store.connectFreedomAccountUpstream = vi.fn().mockRejectedValue(blocked);

    await expect(store.ensureFreedomAccountUpstream()).rejects.toMatchObject({ status: 423 });
    expect(store.freedomAccountUpstreamRetryAt).toBe(0);
    expect(store.freedomAccountUpstreamRetryAttempt).toBe(0);
  });
});


describe('administrator account socket ticket batching protocol', () => {
  it('forwards the opt-in protocol version through the authenticated ticket boundary', async () => {
    const stateStub = {
      fetch: vi.fn(async request => {
        const url = new URL(typeof request === 'string' ? request : request.url);
        if (url.pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'admin-9', role: 'admin' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.pathname === '/internal/freedom-tradenet-session') {
          return new Response(JSON.stringify({ ok: true, sid: 's'.repeat(48), expiresInSeconds: 1800 }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.pathname === '/internal/freedom-account-stream-ticket') {
          expect(await request.json()).toEqual({
            accountId: 'admin-9',
            role: 'admin',
            batchProtocolVersion: 1
          });
          return new Response(JSON.stringify({
            ok: true, ticket: 'a'.repeat(64), expiresAt: Date.now() + 60_000
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error('Unexpected Durable Object path: ' + url.pathname);
      })
    };
    const namespace = {
      idFromName: vi.fn(name => name),
      get: vi.fn(() => stateStub)
    };
    const response = await worker.fetch(new Request(
      'https://worker.test/?action=freedom-account-stream-ticket&batchProtocolVersion=1',
      { headers: { 'X-App-Auth': 'admin-session-token', Authorization: 'Bearer admin-session-token' } }
    ), createWorkerStreamBindings(namespace, stateStub));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      provider: 'Freedom TradeNet',
      ticket: 'a'.repeat(64),
      events: ['portfolio', 'orders']
    });
    expect(namespace.idFromName).toHaveBeenCalledWith('portfolio_state');
  });
});


describe('Freedom browser WebSocket data rate limiting', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces the latest per-key data into one frame per second across a socket', async () => {
    vi.useFakeTimers();
    const values = new Map();
    const storage = {
      get: vi.fn(async key => values.get(key)),
      put: vi.fn(async (key, value) => values.set(key, value)),
      delete: vi.fn(async key => values.delete(key)),
      transaction: vi.fn(async callback => callback({
        get: async key => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async key => values.delete(key)
      }))
    };
    const frames = [];
    const client = {
      readyState: 1,
      deserializeAttachment: () => ({ batchProtocolVersion: 1 }),
      send: vi.fn(raw => frames.push({ at: Date.now(), payload: JSON.parse(raw) }))
    };
    const store = new BrokerStreamDO({ storage }, {});

    store.queueFreedomSocketData(client, 'quote:GOOGL.US', {
      type: 'quote', symbol: 'GOOGL.US', data: { ltp: 280, vol: 123 }
    });
    store.queueFreedomSocketData(client, 'quote:GOOGL.US', {
      type: 'quote', symbol: 'GOOGL.US', data: { ltp: 281 }
    });
    store.queueFreedomSocketData(client, 'quote:AAPL.US', {
      type: 'quote', symbol: 'AAPL.US', data: { ltp: 250 }
    });
    store.queueFreedomSocketData(client, 'portfolio', {
      type: 'portfolio', data: { revision: 1 }
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toHaveLength(1);
    expect(frames[0].payload.type).toBe('batch');
    expect(frames[0].payload.messages).toHaveLength(3);
    expect(frames[0].payload.messages).toContainEqual({
      type: 'quote', symbol: 'GOOGL.US', data: { ltp: 281, vol: 123 }
    });

    store.queueFreedomSocketData(client, 'orders', {
      type: 'orders', data: { revision: 2 }
    });
    store.queueFreedomSocketData(client, 'portfolio', {
      type: 'portfolio', data: { revision: 3 }
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(frames).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(frames).toHaveLength(2);
    expect(frames[1].at - frames[0].at).toBeGreaterThanOrEqual(1_000);
    expect(frames[1].payload.type).toBe('batch');
    expect(frames[1].payload.messages).toEqual(expect.arrayContaining([
      { type: 'orders', data: { revision: 2 } },
      { type: 'portfolio', data: { revision: 3 } }
    ]));
    store.clearFreedomSocketData(client);
  });

  it('flushes a pending batch from the next client heartbeat', () => {
    const values = new Map();
    const storage = {
      get: vi.fn(async key => values.get(key)),
      put: vi.fn(async (key, value) => values.set(key, value)),
      delete: vi.fn(async key => values.delete(key)),
      transaction: vi.fn(async callback => callback({
        get: async key => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async key => values.delete(key)
      }))
    };
    const frames = [];
    const client = {
      readyState: 1,
      deserializeAttachment: () => ({ stream: 'account', batchProtocolVersion: 1 }),
      send: vi.fn(raw => frames.push(JSON.parse(raw)))
    };
    const store = new BrokerStreamDO({ storage }, {});
    store.ensureFreedomAccountUpstream = vi.fn(async () => {});
    store.queueFreedomSocketData(client, 'portfolio', {
      type: 'portfolio', data: { revision: 3 }
    });

    // Drive the WebSocket event before advancing the queued timer.
    store.webSocketMessage(client, 'ping');
    const sent = frames.flatMap(frame => frame.type === 'batch' ? frame.messages : [frame]);
    expect(sent).toContainEqual({ type: 'portfolio', data: { revision: 3 } });
    expect(sent.some(frame => frame.type === 'pong')).toBe(true);
    store.clearFreedomSocketData(client);
  });

  it('preserves the old message format for clients that have not opted into batching', () => {
    const values = new Map();
    const storage = {
      get: vi.fn(async key => values.get(key)),
      put: vi.fn(async (key, value) => values.set(key, value)),
      delete: vi.fn(async key => values.delete(key)),
      transaction: vi.fn(async callback => callback({
        get: async key => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async key => values.delete(key)
      }))
    };
    const frames = [];
    const client = {
      readyState: 1,
      deserializeAttachment: () => ({ batchProtocolVersion: 0 }),
      send: vi.fn(raw => frames.push(JSON.parse(raw)))
    };
    const store = new BrokerStreamDO({ storage }, {});
    store.queueFreedomSocketData(client, 'portfolio', { type: 'portfolio', data: { revision: 1 } });
    store.queueFreedomSocketData(client, 'orders', { type: 'orders', data: { revision: 1 } });
    expect(frames).toEqual([
      { type: 'portfolio', data: { revision: 1 } },
      { type: 'orders', data: { revision: 1 } }
    ]);
  });

  it('limits application-level pong replies to one per second for a socket', async () => {
    vi.useFakeTimers();
    const values = new Map();
    const storage = {
      get: vi.fn(async key => values.get(key)),
      put: vi.fn(async (key, value) => values.set(key, value)),
      delete: vi.fn(async key => values.delete(key)),
      transaction: vi.fn(async callback => callback({
        get: async key => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async key => values.delete(key)
      }))
    };
    const frames = [];
    const client = { send: vi.fn(raw => frames.push(JSON.parse(raw))) };
    const store = new BrokerStreamDO({ storage }, {});
    store.sendFreedomSocketPong(client);
    store.sendFreedomSocketPong(client);
    expect(frames).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    store.sendFreedomSocketPong(client);
    expect(frames).toHaveLength(2);
  });
});


describe('Freedom browser socket send failure cleanup', () => {
  it('closes the Market Depth session when a legacy client cannot receive its snapshot', () => {
    const values = new Map();
    const storage = {
      get: vi.fn(async key => values.get(key)),
      put: vi.fn(async (key, value) => values.set(key, value)),
      delete: vi.fn(async key => values.delete(key)),
      transaction: vi.fn(async callback => callback({
        get: async key => values.get(key),
        put: async (key, value) => values.set(key, value),
        delete: async key => values.delete(key)
      }))
    };
    const client = {
      readyState: 1,
      deserializeAttachment: () => ({ stream: 'market-depth', streamId: 'depth-session-1', batchProtocolVersion: 0 }),
      send: vi.fn(() => { throw new Error('socket closed'); }),
      close: vi.fn()
    };
    const store = new BrokerStreamDO({ storage }, {});
    const closeSession = vi.spyOn(store, 'closeFreedomMarketDepthSession').mockImplementation(() => {});

    store.queueFreedomSocketData(client, 'depth', { type: 'depth', symbol: 'AAPL.US', data: {} });

    expect(closeSession).toHaveBeenCalledWith('depth-session-1', 'Market Depth client disconnected');
  });
});


describe('Phase 2 Worker security and proxy hardening', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('adds security headers to Worker responses and omits ACAO when no Origin is present', async () => {
    const response = await worker.fetch(new Request('https://worker.test/health'), {
      ALLOWED_ORIGINS: 'https://portfolio.example.test'
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains');
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(response.headers.get('Content-Security-Policy')).toBe("frame-ancestors 'none'");
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');

    const localHttpResponse = await worker.fetch(new Request('http://localhost:8787/health'), {});
    expect(localHttpResponse.status).toBe(200);
    expect(localHttpResponse.headers.get('Strict-Transport-Security')).toBeNull();
    expect(localHttpResponse.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('blocks local Vite origins by default and trusts them only with the explicit non-production flag', async () => {
    const request = () => new Request('https://worker.test/health', {
      headers: { Origin: 'http://localhost:5173' }
    });
    const blocked = await worker.fetch(request(), {});
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const allowed = await worker.fetch(request(), {
      ENVIRONMENT: 'test',
      ALLOW_LOCAL_DEV_ORIGINS: 'true'
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');

    const productionFlagDoesNotTrustLocalOrigins = await worker.fetch(request(), {
      ENVIRONMENT: 'production',
      ALLOW_LOCAL_DEV_ORIGINS: 'true'
    });
    expect(productionFlagDoesNotTrustLocalOrigins.status).toBe(403);
  });

  it('sends Gemini credentials in x-goog-api-key and never in the URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'ok' }] } }]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=gemini', {
      method: 'POST',
      headers: { 'X-App-Auth': 'test-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Summarize this portfolio.', model: 'gemini-3.8-flash' })
    }), { GATEWAY_SECRET: 'test-secret', GEMINI_KEY: 'private-gemini-key' });

    expect(response.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).not.toContain('private-gemini-key');
    expect(new URL(String(url)).searchParams.has('key')).toBe(false);
    expect(new Headers(init.headers).get('x-goog-api-key')).toBe('private-gemini-key');
  });

  it('does not return raw Gemini upstream error payloads', async () => {
    const sentinel = 'provider-private-error https://provider.example/?key=gemini-secret';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: { message: sentinel, status: 'PERMISSION_DENIED' }
    }), { status: 403, headers: { 'Content-Type': 'application/json' } })));

    const response = await worker.fetch(new Request('https://worker.test/?action=gemini', {
      method: 'POST',
      headers: { 'X-App-Auth': 'test-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello', model: 'gemini-3.8-flash' })
    }), { GATEWAY_SECRET: 'test-secret', GEMINI_KEY: 'private-gemini-key' });

    expect(response.status).toBe(403);
    const payload = await response.json();
    expect(payload.error).toContain('Gemini provider failure (HTTP 403, PERMISSION_DENIED).');
    expect(JSON.stringify(payload)).not.toContain(sentinel);
    expect(JSON.stringify(payload)).not.toContain('private-gemini-key');
  });

  it('records only allowlisted Gemini attempt duration metrics', async () => {
    const output = vi.spyOn(console, 'info').mockImplementation(() => {});
    const providerSecret = 'private provider diagnostic sentinel';
    const promptSecret = 'private portfolio prompt sentinel';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { status: 'PERMISSION_DENIED', message: providerSecret }
      }), { status: 403, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'ok' }] } }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const requestGemini = () => worker.fetch(new Request('https://worker.test/?action=gemini', {
      method: 'POST',
      headers: { 'X-App-Auth': 'test-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: promptSecret, model: 'gemini-3.8-flash' })
    }), { GATEWAY_SECRET: 'test-secret', GEMINI_KEY: 'private-gemini-key' });

    const failed = await requestGemini();
    const succeeded = await requestGemini();
    expect(failed.status).toBe(403);
    expect(succeeded.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const events = output.mock.calls.map(([entry]) => JSON.parse(String(entry)));
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'provider_metric',
      metric: 'provider_failure',
      provider: 'gemini',
      durationMs: expect.any(Number),
      success: false
    });
    expect(events[1]).toMatchObject({
      type: 'provider_metric',
      metric: 'provider_request',
      provider: 'gemini',
      durationMs: expect.any(Number),
      success: true
    });
    for (const event of events) {
      expect(Object.keys(event).every((key) =>
        ['type', 'metric', 'provider', 'durationMs', 'success'].includes(key)
      )).toBe(true);
      const serialized = JSON.stringify(event);
      for (const secret of [
        providerSecret, promptSecret, 'private-gemini-key', 'PERMISSION_DENIED',
        'generativelanguage.googleapis.com'
      ]) {
        expect(serialized).not.toContain(secret);
      }
    }
  });

  it('sends Finnhub company-news credentials in X-Finnhub-Token and keeps them out of the URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('[]', {
      status: 200, headers: { 'Content-Type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?action=news&symbol=AAPL', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), { GATEWAY_SECRET: 'test-secret', FINNHUB_KEY: 'private-finnhub-key' });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([]);
    expect(response.headers.get("X-Provider-Cache-Metadata")).toMatch(/"provider":"finnhub_news"/);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).not.toContain('private-finnhub-key');
    expect(new URL(String(url)).searchParams.has('token')).toBe(false);
    expect(new Headers(init.headers).get('X-Finnhub-Token')).toBe('private-finnhub-key');
  });

  it('returns a generic per-ticker Yahoo quoteSummary error instead of an uncaught provider message', async () => {
    const sentinel = 'private yahoo exception https://query1.finance.yahoo.com/?crumb=secret';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', {
        status: 200, headers: { 'Set-Cookie': 'A1=test-cookie; Path=/' }
      }))
      .mockResolvedValueOnce(new Response('test-crumb', { status: 200 }))
      .mockRejectedValueOnce(new Error(sentinel));
    vi.stubGlobal('fetch', fetchMock);

    const response = await worker.fetch(new Request('https://worker.test/?symbol=AAPL', {
      headers: { 'X-App-Auth': 'test-secret' }
    }), { GATEWAY_SECRET: 'test-secret' });

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toEqual({
      symbol: 'AAPL',
      error: 'Yahoo quote details are temporarily unavailable.'
    });
    expect(JSON.stringify(payload)).not.toContain(sentinel);
  });

  it('keeps the outer Worker catch generic even when CORS configuration throws', async () => {
    const sentinel = 'untrusted CORS binding failure token=never-return';
    let reads = 0;
    const env = {
      get ALLOWED_ORIGINS() {
        reads += 1;
        if (reads === 1) throw new Error(sentinel);
        return '';
      }
    };
    const response = await worker.fetch(new Request('https://worker.test/health'), env);
    expect(response.status).toBe(500);
    const payload = await response.json();
    expect(payload).toEqual({ error: 'The request could not be completed. Please try again.' });
    expect(JSON.stringify(payload)).not.toContain(sentinel);
  });

  it('applies the guest-specific limiter to auth verify, session me, and cloud-key reads', async () => {
    const authEdgeLimiter = { limit: vi.fn(async () => ({ success: true })) };
    const guestLimiter = { limit: vi.fn(async () => ({ success: false })) };
    const stateStub = {
      fetch: vi.fn(async () => new Response(JSON.stringify({
        user: { id: 'guest-account-1', role: 'guest' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    };
    const env = {
      AUTH_EDGE_LIMITER_REQUIRED: 'true',
      AUTH_EDGE_RATE_LIMITER: authEdgeLimiter,
      PROXY_RATE_LIMITER_REQUIRED: 'true',
      GUEST_ACCOUNT_RATE_LIMITER: guestLimiter,
      PORTFOLIO_STATE_DO: {
        idFromName: vi.fn(() => 'portfolio_state'),
        get: vi.fn(() => stateStub)
      }
    };

    for (const path of ['/api/auth/verify', '/api/auth/me', '/api/auth/cloud-key']) {
      const response = await worker.fetch(new Request('https://worker.test' + path, {
        method: 'POST',
        headers: {
          'X-App-Auth': 'guest-session',
          'CF-Connecting-IP': '198.51.100.18',
          'Content-Type': 'application/json'
        },
        body: '{}'
      }), env);
      expect(response.status, path).toBe(429);
    }

    expect(guestLimiter.limit).toHaveBeenCalledTimes(3);
    expect(guestLimiter.limit.mock.calls.map(([argument]) => argument.key)).toEqual([
      'proxy:verify:guest-account-1:198.51.100.18',
      'proxy:me:guest-account-1:198.51.100.18',
      'proxy:cloud-key:guest-account-1:198.51.100.18'
    ]);
  });

  it('applies the stricter guest proxy limiter and a separate administrator limiter', async () => {
    const makeRequest = (role) => {
      const stateStub = {
        fetch: vi.fn(async request => {
          if (new URL(request.url).pathname === '/api/auth/verify') {
            return new Response(JSON.stringify({ user: { id: role + '-account', role } }), {
              status: 200, headers: { 'Content-Type': 'application/json' }
            });
          }
          throw new Error('Proxy must not run after a denied rate-limit decision.');
        })
      };
      const adminLimiter = { limit: vi.fn(async () => ({ success: false })) };
      const guestLimiter = { limit: vi.fn(async () => ({ success: false })) };
      const env = {
        GATEWAY_SECRET: 'different-bootstrap-secret',
        PROXY_RATE_LIMITER_REQUIRED: 'true',
        PROXY_RATE_LIMITER: adminLimiter,
        GUEST_ACCOUNT_RATE_LIMITER: guestLimiter,
        PORTFOLIO_STATE_DO: {
          idFromName: vi.fn(() => 'portfolio_state'),
          get: vi.fn(() => stateStub)
        }
      };
      return {
        response: worker.fetch(new Request('https://worker.test/?action=stocktwits&symbol=AAPL', {
          headers: { 'X-App-Auth': role + '-session', 'CF-Connecting-IP': '198.51.100.17' }
        }), env),
        adminLimiter,
        guestLimiter
      };
    };

    const guest = makeRequest('guest');
    const guestResponse = await guest.response;
    expect(guestResponse.status).toBe(429);
    expect(guest.guestLimiter.limit).toHaveBeenCalledWith({
      key: 'proxy:stocktwits:guest-account:198.51.100.17'
    });
    expect(guest.adminLimiter.limit).not.toHaveBeenCalled();

    const admin = makeRequest('admin');
    const adminResponse = await admin.response;
    expect(adminResponse.status).toBe(429);
    expect(admin.adminLimiter.limit).toHaveBeenCalledOnce();
    expect(admin.guestLimiter.limit).not.toHaveBeenCalled();
  });

  it('signs Worker-originated /internal calls with HMAC-SHA256 assertions', async () => {
    const secret = 'worker-to-state-do-internal-secret-with-at-least-32-bytes';
    const internalRequests = [];
    const stateStub = {
      fetch: vi.fn(async request => {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/api/auth/verify') {
          return new Response(JSON.stringify({ user: { id: 'signed-admin', role: 'admin' } }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error('Unexpected V1 state request: ' + pathname);
      })
    };
    const brokerStub = {
      fetch: vi.fn(async request => {
        const pathname = new URL(request.url).pathname;
        internalRequests.push(request);
        if (pathname === '/internal/freedom-tradenet-cooldown/migration' && request.method === 'GET') {
          return new Response(JSON.stringify({ ok: true, migrated: true }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (pathname === '/internal/freedom-tradenet-session') {
          return new Response(JSON.stringify({ ok: true, sid: 's'.repeat(48), expiresInSeconds: 1800 }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        if (pathname === '/internal/freedom-quote-stream-ticket') {
          return new Response(JSON.stringify({ ok: true, ticket: 'a'.repeat(64), expiresAt: Date.now() + 60_000 }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error('Unexpected signed broker request: ' + pathname);
      })
    };
    const response = await worker.fetch(new Request('https://worker.test/?action=freedom-quote-stream-ticket&symbols=AAPL.US', {
      headers: { 'X-App-Auth': 'admin-session' }
    }), {
      TENANT_INTERNAL_AUTH_SECRET: secret,
      PORTFOLIO_STATE_DO: {
        idFromName: vi.fn(() => 'portfolio_state'),
        get: vi.fn(() => stateStub)
      },
      BROKER_STREAM_DO: {
        idFromName: vi.fn(() => 'broker_stream'),
        get: vi.fn(() => brokerStub)
      }
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, ticket: 'a'.repeat(64) });
    expect(internalRequests).toHaveLength(2);
    expect(internalRequests.map(request => new URL(request.url).pathname)).toEqual([
      '/internal/freedom-tradenet-cooldown/migration',
      '/internal/freedom-quote-stream-ticket'
    ]);
    for (const request of internalRequests) {
      expect(request.headers.get('X-Portfolio-State-Timestamp')).toMatch(/^\d+$/);
      expect(request.headers.get('X-Portfolio-State-Nonce')).toMatch(/^[a-f0-9]{32}$/);
      expect(request.headers.get('X-Portfolio-State-Assertion')).toMatch(/^[a-f0-9]{64}$/);
    }
  });
});


describe('Worker request dispatcher helpers', () => {
  const corsHeaders = { 'Content-Type': 'application/json', 'Vary': 'Origin' };
  const tenantRoutePolicy = {
    isTenantPath: false,
    isTenantStateRoute: false,
    isAllowedTenantRoute: false,
    allowedMethods: []
  };

  it('returns preflight before health, WebSocket, or authentication dispatch', async () => {
    const dependencies = {
      resolveCorsHeaders: vi.fn(() => corsHeaders),
      classifyTenantRoute: vi.fn(() => tenantRoutePolicy),
      handleHealthRoute: vi.fn(() => null),
      handleFreedomWebSocketUpgradeRoute: vi.fn(async () => null),
      handleAuthRoute: vi.fn(async () => null),
      authRouteDependencies: {}
    };

    const response = await prepareWorkerRequest(
      new Request('https://worker.test/api/state', { method: 'OPTIONS' }),
      {},
      dependencies
    );

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(204);
    expect(dependencies.classifyTenantRoute).not.toHaveBeenCalled();
    expect(dependencies.handleHealthRoute).not.toHaveBeenCalled();
    expect(dependencies.handleFreedomWebSocketUpgradeRoute).not.toHaveBeenCalled();
    expect(dependencies.handleAuthRoute).not.toHaveBeenCalled();
  });

  it('rejects a missing authenticated session before downstream route dispatch', async () => {
    const dependencies = {
      getPortfolioStateStub: vi.fn(() => null),
      constantTimeSecretEquals: vi.fn(async () => false),
      validateTenantRoutePolicy: vi.fn(() => null),
      validSymbolList: vi.fn(() => true),
      enforceAccountRateLimit: vi.fn(async () => null),
      handleFreedomStreamTicketRoute: vi.fn(async () => null)
    };
    const request = new Request('https://worker.test/');

    const result = await authorizeWorkerRequest(request, {}, {
      corsHeaders,
      incomingUrl: new URL(request.url),
      tenantRoutePolicy
    }, dependencies);

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(401);
    expect(result.headers.get('Vary')).toBe('Origin');
    expect(dependencies.validateTenantRoutePolicy).not.toHaveBeenCalled();
    expect(dependencies.handleFreedomStreamTicketRoute).not.toHaveBeenCalled();
  });

  it('rejects an unsupported action after authenticating the bootstrap administrator', async () => {
    const dependencies = {
      getPortfolioStateStub: vi.fn(() => null),
      constantTimeSecretEquals: vi.fn(async () => true),
      validateTenantRoutePolicy: vi.fn(() => null),
      validSymbolList: vi.fn(() => true),
      enforceAccountRateLimit: vi.fn(async () => null),
      handleFreedomStreamTicketRoute: vi.fn(async () => null)
    };
    const request = new Request('https://worker.test/?action=unknown');

    const result = await authorizeWorkerRequest(request, { GATEWAY_SECRET: 'bootstrap' }, {
      corsHeaders,
      incomingUrl: new URL(request.url),
      tenantRoutePolicy
    }, dependencies);

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(400);
    await expect(result.json()).resolves.toEqual({ error: 'Unsupported action.' });
    expect(dependencies.handleFreedomStreamTicketRoute).not.toHaveBeenCalled();
  });

  it('preserves route precedence and stops after the first route owner responds', async () => {
    const visited = [];
    const routeResponse = new Response('tenant route', { status: 202 });
    const request = new Request('https://worker.test/api/tenants');
    const context = {
      corsHeaders,
      incomingUrl: new URL(request.url),
      tenantRoutePolicy,
      url: new URL(request.url),
      action: null,
      pathname: '/api/tenants',
      symbol: '',
      accountRole: 'admin',
      accountId: 'admin-1'
    };
    const dependencies = {
      freedomRouteHandlers: {
        handleFreedomRoute: vi.fn(async () => {
          visited.push('freedom');
          return null;
        })
      },
      handleTenantPortfolioStateRoute: vi.fn(async () => {
        visited.push('tenant');
        return routeResponse;
      }),
      handleStateAndDirectoryRoute: vi.fn(async () => {
        visited.push('shared-state');
        return null;
      }),
      handleMarketProxyRoute: vi.fn(async () => {
        visited.push('market-proxy');
        return null;
      }),
      handleMarketEventsRoute: vi.fn(async () => {
        visited.push('market-events');
        return null;
      }),
      handleYahooQuoteRoute: vi.fn(async () => {
        visited.push('yahoo-quote');
        return null;
      }),
      handleYahooDeepResearchRoute: vi.fn(async () => {
        visited.push('yahoo-deep');
        return new Response('fallback');
      })
    };

    const result = await dispatchAuthenticatedWorkerRequest(request, {}, context, dependencies);

    expect(result).toBe(routeResponse);
    expect(visited).toEqual(['freedom', 'tenant']);
    expect(dependencies.handleStateAndDirectoryRoute).not.toHaveBeenCalled();
    expect(dependencies.handleMarketProxyRoute).not.toHaveBeenCalled();
    expect(dependencies.handleYahooDeepResearchRoute).not.toHaveBeenCalled();
  });

  it('preserves the default response for an unknown path after known route owners decline', async () => {
    const visited = [];
    const request = new Request('https://worker.test/not-a-route');
    const context = {
      corsHeaders,
      incomingUrl: new URL(request.url),
      tenantRoutePolicy,
      url: new URL(request.url),
      action: null,
      pathname: '/not-a-route',
      symbol: '',
      accountRole: 'admin',
      accountId: 'admin-1'
    };
    const dependencies = {
      freedomRouteHandlers: { handleFreedomRoute: vi.fn(async () => { visited.push('freedom'); return null; }) },
      handleTenantPortfolioStateRoute: vi.fn(async () => { visited.push('tenant'); return null; }),
      handleStateAndDirectoryRoute: vi.fn(async () => { visited.push('shared-state'); return null; }),
      handleMarketProxyRoute: vi.fn(async () => { visited.push('market-proxy'); return null; }),
      handleMarketEventsRoute: vi.fn(async () => { visited.push('market-events'); return null; }),
      handleYahooQuoteRoute: vi.fn(async () => { visited.push('yahoo-quote'); return null; }),
      handleYahooDeepResearchRoute: vi.fn(async () => {
        visited.push('default-yahoo');
        return new Response(JSON.stringify({ error: "Missing required 'symbol' or 'action' parameter." }), {
          status: 400,
          headers: corsHeaders
        });
      })
    };

    const result = await dispatchAuthenticatedWorkerRequest(request, {}, context, dependencies);

    expect(result.status).toBe(400);
    await expect(result.json()).resolves.toEqual({
      error: "Missing required 'symbol' or 'action' parameter."
    });
    expect(visited).toEqual([
      'freedom', 'tenant', 'shared-state', 'market-proxy', 'market-events', 'yahoo-quote', 'default-yahoo'
    ]);
  });

  it('assigns the legacy admin identity when the account store is not configured', async () => {
    const dependencies = {
      getPortfolioStateStub: vi.fn(() => null),
      constantTimeSecretEquals: vi.fn(async () => true),
      validateTenantRoutePolicy: vi.fn(() => null),
      validSymbolList: vi.fn(() => true),
      enforceAccountRateLimit: vi.fn(async () => null),
      handleFreedomStreamTicketRoute: vi.fn(async () => null)
    };
    const request = new Request('https://worker.test/');

    const result = await authorizeWorkerRequest(request, { GATEWAY_SECRET: 'bootstrap' }, {
      corsHeaders,
      incomingUrl: new URL(request.url),
      tenantRoutePolicy
    }, dependencies);

    expect(result).not.toBeInstanceOf(Response);
    expect(result).toMatchObject({
      accountRole: 'admin',
      accountId: 'legacy-admin'
    });
  });


});
