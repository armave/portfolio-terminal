import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTenantAuthorizationAssertion } from '../worker/auth.js';
import { AUTH_EDGE_RATE_LIMITED_PATHS, enforceAuthEdgeRateLimit } from '../worker/rateLimit.js';
import {
  createTradeNetWebSocketHandshakeError,
  getTradeNetWebSocketHandshakeStatus,
  openTradeNetWebSocket
} from '../worker/tradenetWs.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Worker internal HMAC assertion helper', () => {
  it('signs the canonical tenant authorization payload with HMAC-SHA256', async () => {
    const secret = 'test-secret-with-at-least-thirty-two-characters';
    const context = {
      tenantId: 'tenant-a',
      workspaceId: 'workspace-a',
      portfolioId: 'portfolio-a',
      action: 'read',
      method: 'GET',
      userId: 'user-a',
      membershipVersion: 2,
      directoryRevision: 3
    };
    const signed = await createTenantAuthorizationAssertion(secret, context);
    expect(signed).not.toBeNull();
    expect(signed.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(Number.isSafeInteger(signed.timestamp)).toBe(true);
    expect(signed.assertion).toMatch(/^[0-9a-f]{64}$/);
    const canonical = [
      context.tenantId, context.workspaceId, context.portfolioId, context.action,
      context.method, context.userId, context.membershipVersion, context.directoryRevision,
      signed.timestamp, signed.nonce
    ].join(':');
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']
    );
    const signature = Uint8Array.from(signed.assertion.match(/../g), byte => Number.parseInt(byte, 16));
    await expect(crypto.subtle.verify('HMAC', key, signature, new TextEncoder().encode(canonical))).resolves.toBe(true);
  });

  it('rejects short secrets and mismatched tenant method/action combinations', async () => {
    const valid = {
      tenantId: 'tenant-a', workspaceId: 'workspace-a', portfolioId: 'portfolio-a',
      action: 'read', method: 'GET', userId: 'user-a', membershipVersion: 1, directoryRevision: 1
    };
    await expect(createTenantAuthorizationAssertion('short', valid)).resolves.toBeNull();
    await expect(createTenantAuthorizationAssertion(
      'test-secret-with-at-least-thirty-two-characters', { ...valid, method: 'PUT' }
    )).resolves.toBeNull();
  });
});

describe('Worker authentication edge rate limiter', () => {
  it('keeps the established allowlist and isolates buckets by route and trusted CF client IP', async () => {
    expect(AUTH_EDGE_RATE_LIMITED_PATHS.has('/api/auth/login')).toBe(true);
    expect(AUTH_EDGE_RATE_LIMITED_PATHS.has('/api/auth/bootstrap')).toBe(true);
    expect(AUTH_EDGE_RATE_LIMITED_PATHS.has('/api/auth/preview')).toBe(true);
    const limit = vi.fn(async () => ({ success: false }));
    const response = await enforceAuthEdgeRateLimit(
      new Request('https://worker.test/api/auth/login', {
        headers: { 'CF-Connecting-IP': '203.0.113.4', 'X-Forwarded-For': '198.51.100.8' }
      }),
      { AUTH_EDGE_LIMITER_REQUIRED: 'true', AUTH_EDGE_RATE_LIMITER: { limit } },
      '/api/auth/login',
      {}
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(limit).toHaveBeenCalledWith({ key: 'auth:/api/auth/login:203.0.113.4' });
  });

  it('fails closed without a trusted client IP when production limiting is required', async () => {
    const limit = vi.fn();
    const response = await enforceAuthEdgeRateLimit(
      new Request('https://worker.test/api/auth/login', {
        headers: { 'X-Forwarded-For': '203.0.113.5' }
      }),
      { AUTH_EDGE_LIMITER_REQUIRED: 'true', AUTH_EDGE_RATE_LIMITER: { limit } },
      '/api/auth/login',
      {}
    );
    expect(response.status).toBe(503);
    expect(limit).not.toHaveBeenCalled();
  });

  it('preserves local development behavior when the limiter binding is optional', async () => {
    await expect(enforceAuthEdgeRateLimit(
      new Request('https://worker.test/api/auth/login'),
      { AUTH_EDGE_LIMITER_REQUIRED: 'false' },
      '/api/auth/login',
      {}
    )).resolves.toBeNull();
  });
});

describe('TradeNet WebSocket shared upgrade helper', () => {
  it('sends the SID only in the upstream upgrade URL and forwards the abort signal', async () => {
    const response = { status: 101, webSocket: {} };
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    await expect(openTradeNetWebSocket('session-id-for-test', controller.signal)).resolves.toBe(response);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://wss.tradernet.com');
    expect(parsed.pathname).toBe('/');
    expect(parsed.searchParams.get('SID')).toBe('session-id-for-test');
    expect(init.headers).toEqual({ Upgrade: 'websocket' });
    expect(init.signal).toBe(controller.signal);
  });

  it('normalizes handshake status and preserves authentication status on rejection', () => {
    expect(getTradeNetWebSocketHandshakeStatus(401)).toBe(401);
    expect(getTradeNetWebSocketHandshakeStatus(Number.NaN)).toBeNull();
    expect(createTradeNetWebSocketHandshakeError(403).status).toBe(403);
    expect(createTradeNetWebSocketHandshakeError(429).status).toBe(502);
  });
});
