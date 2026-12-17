import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTenantAuthorizationAssertion } from '../worker/auth.js';
import {
  classifyTradeNetLoginHttpFailure,
  classifyTradeNetLoginPayloadFailure,
  getTradeNetLoginProviderRetryAfterMilliseconds,
  isTradeNetLoginBlockedMessage
} from '../worker/tradenetLogin.js';
import {
  createTradeNetSafeError,
  createTradeNetUpstreamError,
  getTradeNetErrorResponse,
  sanitizeTradeNetDiagnostics
} from '../worker/tradenetErrors.js';
import { AUTH_EDGE_RATE_LIMITED_PATHS, enforceAuthEdgeRateLimit, isTrustedCloudflareClientIp } from '../worker/rateLimit.js';
import {
  createTradeNetWebSocketHandshakeError,
  getTradeNetWebSocketHandshakeStatus,
  openTradeNetWebSocket
} from '../worker/tradenetWs.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});


describe('shared TradeNet login classification', () => {
  it('detects blocked-account wording without retaining provider text', () => {
    const privateMessage = 'Your account login is blocked; token=provider-private-secret';
    expect(isTradeNetLoginBlockedMessage(privateMessage)).toBe(true);
    expect(isTradeNetLoginBlockedMessage('invalid credentials')).toBe(false);

    const error = classifyTradeNetLoginHttpFailure(401, { error: privateMessage });
    expect(error).toMatchObject({
      code: 'login_locked',
      status: 423,
      diagnostics: {
        phase: 'login_blocked',
        loginResponseReceived: true,
        loginHttpStatus: 401,
        payloadReceived: true
      }
    });
    expect(error.diagnostics).not.toHaveProperty('providerErrorMessage');
    expect(JSON.stringify(error.diagnostics)).not.toContain('provider-private-secret');
    expect(JSON.stringify(error.diagnostics)).not.toContain(privateMessage);
  });

  it('classifies HTTP upstream failures with fixed safe status and diagnostics', () => {
    const error = classifyTradeNetLoginHttpFailure(503, {
      message: 'upstream private text token=never-return-this'
    });
    expect(error).toMatchObject({
      code: 'upstream_unavailable',
      status: 502,
      diagnostics: {
        phase: 'login_http_response',
        loginHttpStatus: 503,
        payloadReceived: true
      }
    });
    expect(JSON.stringify(error.diagnostics)).not.toContain('never-return-this');
  });

  it('assembles payload checks and verification flags from allowlisted metadata only', () => {
    const privateMessage = 'Private provider details account=broker-login';
    const error = classifyTradeNetLoginPayloadFailure(200, {
      success: false,
      logged: false,
      SID: '',
      real: false,
      verificationRequired: true,
      captchaRequired: false,
      errMsg: privateMessage,
      errorCode: 'E_AUTH',
      secretPayload: 'must-not-escape'
    });

    expect(error).toMatchObject({
      code: 'access_forbidden',
      status: 403,
      diagnostics: {
        phase: 'login_response_validation',
        loginHttpStatus: 200,
        payloadReceived: true,
        success: false,
        logged: false,
        sidPresent: false,
        productionSession: false,
        verificationChallengeIndicated: true,
        providerErrorFieldPresent: true,
        providerErrorCode: 'E_AUTH',
        failedChecks: [
          'success_not_true',
          'logged_not_true',
          'sid_missing_or_invalid',
          'production_session_not_confirmed',
          'provider_returned_login_error'
        ]
      }
    });
    expect(error.diagnostics).not.toHaveProperty('providerErrorMessage');
    expect(JSON.stringify(error.diagnostics)).not.toContain(privateMessage);
    expect(JSON.stringify(error.diagnostics)).not.toContain('must-not-escape');
  });

  it('preserves the bounded login cooldown classification and retry-window provenance', () => {
    const error = classifyTradeNetLoginPayloadFailure(429, {
      success: false,
      logged: false,
      real: true,
      code: 429,
      error: 'Request limit exceeded'
    }, {
      responseOk: false,
      detectRateLimit: true,
      retryAfterMs: 120_000
    });

    expect(error).toMatchObject({
      code: 'rate_limited',
      status: 429,
      diagnostics: {
        phase: 'login_rate_limited',
        loginHttpStatus: 429,
        providerErrorCode: 429,
        retryAfterSeconds: 120,
        retryWindowSource: 'tradenet',
        failedChecks: expect.arrayContaining(['login_rate_limit_cooldown'])
      }
    });
  });

  it('reads Retry-After before parsing the bounded provider duration', () => {
    expect(getTradeNetLoginProviderRetryAfterMilliseconds(
      new Response(null, { headers: { 'Retry-After': '75' } }),
      { error: 'Please wait 3 hours' }
    )).toBe(75_000);
    expect(getTradeNetLoginProviderRetryAfterMilliseconds(
      new Response(null),
      { error: 'Please wait 2.5 minutes before trying again' }
    )).toBe(150_000);
    expect(getTradeNetLoginProviderRetryAfterMilliseconds(
      new Response(null),
      { error: 'No duration supplied' }
    )).toBeNull();
  });

  it('marks malformed payloads and non-production sessions without exposing raw data', () => {
    const missing = classifyTradeNetLoginPayloadFailure(200, null);
    expect(missing).toMatchObject({
      code: 'authentication_failed',
      status: 401,
      diagnostics: {
        payloadReceived: false,
        failedChecks: expect.arrayContaining(['login_payload_missing_or_invalid_json'])
      }
    });
    const nonProduction = classifyTradeNetLoginPayloadFailure(200, {
      success: true,
      logged: true,
      SID: 'valid-session-identifier',
      real: false
    });
    expect(nonProduction).toMatchObject({ code: 'access_forbidden', status: 403 });
    expect(nonProduction.diagnostics.verificationChallengeIndicated).toBe(false);
  });
});

describe('production Worker tenant assertion helper', () => {
  const secret = 'test-secret-with-at-least-thirty-two-characters';
  const validContext = {
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    portfolioId: 'portfolio-a',
    action: 'read',
    method: 'GET',
    userId: 'user-a',
    membershipVersion: 2,
    directoryRevision: 3,
    role: 'investor',
    canRead: true,
    canWrite: false
  };

  it('signs role and capability claims into the canonical HMAC-SHA256 payload', async () => {
    const signed = await createTenantAuthorizationAssertion(secret, validContext);
    expect(signed).not.toBeNull();
    expect(signed.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(Number.isSafeInteger(signed.timestamp)).toBe(true);
    expect(signed.assertion).toMatch(/^[0-9a-f]{64}$/);

    const canonical = [
      validContext.tenantId, validContext.workspaceId, validContext.portfolioId,
      validContext.action, validContext.method, validContext.userId,
      validContext.membershipVersion, validContext.directoryRevision,
      validContext.role, String(validContext.canRead), String(validContext.canWrite),
      signed.timestamp, signed.nonce
    ].join(':');
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']
    );
    const signature = Uint8Array.from(signed.assertion.match(/../g), byte => Number.parseInt(byte, 16));
    await expect(crypto.subtle.verify('HMAC', key, signature, new TextEncoder().encode(canonical))).resolves.toBe(true);
  });

  it('retains production role and capability denials', async () => {
    await expect(createTenantAuthorizationAssertion(secret, {
      ...validContext, role: 'guest'
    })).resolves.toBeNull();
    await expect(createTenantAuthorizationAssertion(secret, {
      ...validContext, action: 'write', method: 'PUT', role: 'manager', canWrite: true
    })).resolves.toBeNull();
    await expect(createTenantAuthorizationAssertion(secret, {
      ...validContext, canRead: false
    })).resolves.toBeNull();
    await expect(createTenantAuthorizationAssertion(secret, {
      ...validContext, method: 'PUT'
    })).resolves.toBeNull();
    await expect(createTenantAuthorizationAssertion('short', validContext)).resolves.toBeNull();
  });
});

describe('Worker authentication edge rate limiter', () => {
  it('accepts only Cloudflare-provided IP-shaped client identities', () => {
    expect(isTrustedCloudflareClientIp('203.0.113.4')).toBe(true);
    expect(isTrustedCloudflareClientIp('2001:db8::1')).toBe(true);
    expect(isTrustedCloudflareClientIp('')).toBe(false);
    expect(isTrustedCloudflareClientIp('not-an-ip')).toBe(false);
    expect(isTrustedCloudflareClientIp('198.51.100.8, 203.0.113.4')).toBe(false);
  });

  it('preserves every production protected auth route', () => {
    for (const path of [
      '/api/auth/login',
      '/api/auth/bootstrap',
      '/api/auth/users',
      '/api/auth/verify',
      '/api/auth/me',
      '/api/auth/cloud-key',
      '/api/auth/preview'
    ]) {
      expect(AUTH_EDGE_RATE_LIMITED_PATHS.has(path)).toBe(true);
    }
  });

  it('isolates rate-limit buckets by route and trusted Cloudflare client IP', async () => {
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

  it('retains local development behavior when the limiter binding is optional', async () => {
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

describe('TradeNet client error allowlist', () => {
  it('maps explicitly tagged error classes to fixed client-safe messages', () => {
    const sentinel = 'provider-private-error FREEDOM_PRIVATE_KEY=private-secret';
    const error = createTradeNetSafeError('rate_limited', 429, {
      phase: 'login_rate_limited',
      retryAfterSeconds: 120,
      providerErrorMessage: sentinel,
      providerErrorCode: sentinel,
      sid: sentinel
    });
    const response = getTradeNetErrorResponse(error);
    expect(response).toEqual({
      status: 429,
      message: 'TradeNet is rate limited. Retry after the indicated interval.',
      diagnostics: { phase: 'login_rate_limited', retryAfterSeconds: 120 }
    });
    expect(JSON.stringify(response)).not.toContain(sentinel);
  });

  it.each([
    ['missing_secrets', 503, 'FREEDOM_LOGIN and FREEDOM_PASSWORD must be configured as Worker secrets.'],
    ['api_secrets_missing', 503, 'Freedom API secrets are missing from this Worker environment.'],
    ['unsupported_command', 400, 'Unsupported TradeNet command.'],
    ['authentication_failed', 401, 'TradeNet login failed or requested additional verification.'],
    ['portfolio_snapshot_incomplete', 502, 'TradeNet portfolio WebSocket snapshot is not fully loaded.'],
    ['market_depth_snapshot_oversized', 502, 'TradeNet sent more Market Depth data than this snapshot can safely process.'],
    ['quote_stream_symbol_mismatch', 502, 'TradeNet quote stream did not return the requested symbol.'],
    ['cashflow_pagination_changed', 502, 'TradeNet cashflow total changed during pagination. Existing history was left unchanged; retry the refresh.'],
    ['cashflow_retrieval_limit', 502, 'TradeNet cashflow history exceeds the safe retrieval limit. Existing history was left unchanged.'],
    ['access_forbidden', 403, 'TradeNet access is forbidden.'],
    ['login_locked', 423, 'TradeNet login is blocked. Contact broker support before retrying.'],
    ['rate_limited', 429, 'TradeNet is rate limited. Retry after the indicated interval.'],
    ['recovery_window', 503, 'TradeNet login recovery is pending. Retry after the indicated interval.'],
    ['invalid_symbol', 400, 'Invalid TradeNet symbol.'],
    ['invalid_response', 502, 'TradeNet returned an invalid response.'],
    ['upstream_unavailable', 502, 'TradeNet is temporarily unavailable.'],
    ['market_depth_stream_closed', 502, 'TradeNet closed the live Market Depth stream.'],
    ['market_depth_connection_failed', 502, "TradeNet's live Market Depth connection failed."],
    ['market_depth_update_oversized', 502, 'TradeNet sent an oversized Market Depth update.'],
    ['market_depth_non_production_session', 502, 'TradeNet authenticated a demo or non-production Market Depth session.'],
    ['market_depth_subscription_rejected', 502, 'TradeNet rejected the Market Depth subscription.'],
    ['market_depth_update_failed', 502, 'TradeNet Market Depth update could not be processed.'],
    ['market_depth_resubscription_failed', 502, 'TradeNet Market Depth resubscription failed.'],
    ['market_depth_out_of_sync', 502, 'TradeNet Market Depth could not recover synchronization after repeated resubscription attempts.'],
    ['market_depth_max_duration', 502, 'This live Market Depth session reached its maximum duration. Close and reopen the modal to continue.']
  ])('keeps %s within its fixed status/message mapping', (code, status, message) => {
    expect(getTradeNetErrorResponse(createTradeNetSafeError(code, status))).toEqual({ status, message });
  });

  it('uses generic rejection copy for upstream HTTP 400 responses', () => {
    expect(getTradeNetErrorResponse(createTradeNetUpstreamError(400))).toEqual({
      status: 400,
      message: 'TradeNet rejected the request.'
    });
  });

  it('keeps an upstream HTTP 503 distinct from the explicit login-recovery state', () => {
    expect(getTradeNetErrorResponse(createTradeNetUpstreamError(503))).toEqual({
      status: 503,
      message: 'TradeNet is temporarily unavailable.'
    });
  });

  it('never forwards unexpected Error.message or unknown status values', () => {
    const sentinel = 'raw provider response token=never-return';
    expect(getTradeNetErrorResponse(Object.assign(new Error(sentinel), { status: 401 }))).toEqual({
      status: 401,
      message: 'TradeNet authentication failed.'
    });
    expect(getTradeNetErrorResponse(Object.assign(new Error(sentinel), { status: 599 }))).toEqual({
      status: 502,
      message: 'TradeNet is temporarily unavailable.'
    });
  });

  it('retains bounded top-level provider retry delays without forwarding the error message', () => {
    const response = getTradeNetErrorResponse(Object.assign(
      new Error('provider-private-error must-not-return'),
      { status: 429, retryAfterSeconds: 1_000_000 }
    ));
    expect(response).toEqual({
      status: 429,
      message: 'TradeNet is rate limited. Retry after the indicated interval.',
      diagnostics: { retryAfterSeconds: 604_800 }
    });
  });

  it('keeps bounded login diagnostics while excluding provider text and unknown values', () => {
    const providerMessage = 'private email person@example.com password=do-not-share';
    expect(sanitizeTradeNetDiagnostics({
      phase: 'login_response_validation',
      loginResponseReceived: true,
      loginHttpStatus: 200,
      payloadReceived: true,
      success: false,
      logged: false,
      sidPresent: false,
      productionSession: null,
      providerErrorFieldPresent: true,
      providerErrorCode: 'AUTH_DENIED',
      providerErrorMessage: providerMessage,
      retryWindowSource: 'tradenet',
      failedChecks: ['success_not_true', 'sid_missing_or_invalid', 'unknown-private-value'],
      verificationChallengeIndicated: true,
      sid: 'private-session-id'
    })).toEqual({
      phase: 'login_response_validation',
      loginResponseReceived: true,
      loginHttpStatus: 200,
      payloadReceived: true,
      success: false,
      logged: false,
      sidPresent: false,
      productionSession: null,
      providerErrorFieldPresent: true,
      providerErrorCode: 'AUTH_DENIED',
      retryWindowSource: 'tradenet',
      failedChecks: ['success_not_true', 'sid_missing_or_invalid'],
      verificationChallengeIndicated: true
    });
  });

  it('retains only recognized phases and bounded positive retry delays', () => {
    expect(sanitizeTradeNetDiagnostics({
      phase: 'login_blocked_cooldown',
      retryAfterSeconds: 1_000_000,
      providerErrorMessage: 'secret sentinel',
      providerPayload: { token: 'private' }
    })).toEqual({
      phase: 'login_blocked_cooldown',
      retryAfterSeconds: 604_800
    });
    expect(sanitizeTradeNetDiagnostics({
      phase: 'unknown-provider-phase',
      retryAfterSeconds: -1,
      sid: 'private'
    })).toBeNull();
  });
});
