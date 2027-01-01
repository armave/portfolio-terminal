import { afterEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { createTenantAuthorizationAssertion } from '../worker/auth.js';
import { TRADE_NET_USER_AGENT } from '../worker/tradenetHttp.js';
import {
  ALLOWED_GEMINI_MODELS,
  MAX_TICKERS,
  applyWorkerSecurityHeaders,
  isValidDateOnly,
  jsonError,
  normalizeGeminiModel,
  resolveCorsHeaders,
  validSymbolList
} from '../worker/httpSecurity.js';
import {
  classifyTradeNetLoginHttpFailure,
  classifyTradeNetLoginPayloadFailure,
  createTradeNetPasswordLoginRequest,
  getTradeNetLoginProviderRetryAfterMilliseconds,
  isTradeNetLoginBlockedMessage,
  readTradeNetLoginResponse
} from '../worker/tradenetLogin.js';
import {
  createTradeNetSafeError,
  createTradeNetUpstreamError,
  getTradeNetErrorResponse,
  sanitizeTradeNetDiagnostics
} from '../worker/tradenetErrors.js';
import { AUTH_EDGE_RATE_LIMITED_PATHS, enforceAuthEdgeRateLimit, isTrustedCloudflareClientIp } from '../worker/rateLimit.js';
import {
  createTradeNetApiKeyWebSocketUrl,
  createTradeNetWebSocketHandshakeError,
  getTradeNetWebSocketHandshakeStatus,
  isTradeNetCloudflareHtmlForbidden,
  isTradeNetProductionSession,
  isTradeNetProductionSessionForLogin,
  openTradeNetApiKeyWebSocket,
  openTradeNetWebSocket
} from '../worker/tradenetWs.js';
import { createProviderResponseCache, withProviderCacheMetadata } from '../worker/providerResponseCache.js';
import { fetchAllTradeNetCashflows, formatTradeNetHistoryDate } from '../worker/tradeNetHistory.js';
import { fetchFreedomTradeNetWebSocket, hasFreedomMarketDepthSnapshot } from '../worker/freedomMarketDepthTransport.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});


describe('shared TradeNet login classification', () => {
  it('builds the tenant-specific API V3 password-login request as direct JSON', () => {
    const request = createTradeNetPasswordLoginRequest('broker-login', 'broker-password');
    expect(request.url).toBe('https://tradernet.am/api/authByLogin');
    expect(request.init.method).toBe('POST');
    expect(request.init.headers).toEqual({
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'PortfolioNavigator/1.0.0 (+https://github.com/armave/portfolio-terminal)'
    });
    expect(JSON.parse(String(request.init.body))).toEqual({
      login: 'broker-login',
      password: 'broker-password',
      rememberMe: 1,
      getAccounts: false
    });
    expect(String(request.init.body)).not.toContain('"cmd"');
    expect(String(request.init.body)).not.toContain('"params"');
  });

  it('classifies upstream login response shape without retaining body text', async () => {
    const html = await readTradeNetLoginResponse(new Response(
      '<!doctype html><html><body>Access denied password=do-not-return</body></html>',
      {
        status: 403,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'CF-Mitigated': 'challenge',
          'CF-Ray': 'a71fac816c702af4-EVN',
          'Server': 'cloudflare'
        }
      }
    ));
    expect(html.payload).toBeNull();
    expect(html.diagnostics).toEqual({
      responseContentType: 'html',
      responseBodyFormat: 'html',
      cloudflareMitigated: 'challenge',
      cloudflareRay: 'a71fac816c702af4-EVN',
      upstreamServer: 'cloudflare'
    });
    const safeHtml = sanitizeTradeNetDiagnostics({
      phase: 'login_response_validation',
      loginHttpStatus: 403,
      payloadReceived: false,
      ...html.diagnostics,
      responseBody: 'password=must-not-escape'
    });
    expect(safeHtml).toMatchObject({
      responseContentType: 'html',
      responseBodyFormat: 'html',
      cloudflareMitigated: 'challenge',
      cloudflareRay: 'a71fac816c702af4-EVN',
      upstreamServer: 'cloudflare'
    });
    expect(JSON.stringify(safeHtml)).not.toContain('do-not-return');
    expect(JSON.stringify(safeHtml)).not.toContain('must-not-escape');

    const outerFailure = classifyTradeNetLoginPayloadFailure(403, html.payload, { responseOk: false });
    Object.assign(outerFailure.diagnostics, {
      upstreamHttpStatus: 403,
      ...html.diagnostics
    });
    const publicFailure = getTradeNetErrorResponse(outerFailure);
    expect(publicFailure.status).toBe(401);
    expect(publicFailure.diagnostics).toMatchObject({
      loginHttpStatus: 403,
      upstreamHttpStatus: 403,
      responseContentType: 'html',
      responseBodyFormat: 'html',
      cloudflareMitigated: 'challenge',
      cloudflareRay: 'a71fac816c702af4-EVN',
      upstreamServer: 'cloudflare'
    });

    const validJson = await readTradeNetLoginResponse(new Response(
      JSON.stringify({ success: true, logged: true, SID: 'synthetic-session-id', real: true }),
      { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
    ));
    expect(validJson.payload).toMatchObject({
      success: true,
      logged: true,
      SID: 'synthetic-session-id',
      real: true
    });
    expect(validJson.diagnostics.responseBodyFormat).toBe('json');
    expect(JSON.stringify(validJson.diagnostics)).not.toContain('synthetic-session-id');

    const empty = await readTradeNetLoginResponse(new Response(null, {
      status: 403,
      headers: { 'Content-Type': 'application/json' }
    }));
    expect(empty.payload).toBeNull();
    expect(empty.diagnostics).toMatchObject({
      responseContentType: 'json',
      responseBodyFormat: 'empty'
    });

    const malformed = await readTradeNetLoginResponse(new Response(
      '{"password":"never-return-this"',
      { status: 403, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
    ));
    expect(malformed.payload).toBeNull();
    expect(malformed.diagnostics).toMatchObject({
      responseContentType: 'json',
      responseBodyFormat: 'invalid_json'
    });
    expect(JSON.stringify(malformed.diagnostics)).not.toContain('never-return-this');

    const sniffedHtml = await readTradeNetLoginResponse(new Response(
      '<html><body>challenge page</body></html>',
      { status: 403, headers: { 'Content-Type': 'text/plain' } }
    ));
    expect(sniffedHtml.diagnostics.responseBodyFormat).toBe('html');

    const plainText = await readTradeNetLoginResponse(new Response(
      'Access denied token=never-return-this',
      { status: 403, headers: { 'Content-Type': 'text/plain' } }
    ));
    expect(plainText.payload).toBeNull();
    expect(plainText.diagnostics).toMatchObject({
      responseContentType: 'text',
      responseBodyFormat: 'non_json'
    });

    const oversized = await readTradeNetLoginResponse(new Response(
      '{"body":"' + 'x'.repeat(5_000) + '"}',
      { status: 403, headers: { 'Content-Type': 'application/json' } }
    ));
    expect(oversized.payload).toBeNull();
    expect(oversized.diagnostics).toMatchObject({
      responseContentType: 'json',
      responseBodyFormat: 'truncated'
    });
  });

  it('keeps bounded response classification when stream cancellation rejects', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"body":"' + 'x'.repeat(5_000) + '"}'));
      },
      cancel() {
        return Promise.reject(new Error('private cancellation detail'));
      }
    });
    const result = await readTradeNetLoginResponse(new Response(stream, {
      status: 403,
      headers: { 'Content-Type': 'application/json' }
    }));

    expect(result.payload).toBeNull();
    expect(result.diagnostics).toMatchObject({
      responseContentType: 'json',
      responseBodyFormat: 'truncated'
    });
  });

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

  it('classifies device approval and SMS verification without exposing provider text', () => {
    const device = classifyTradeNetLoginPayloadFailure(200, {
      success: false,
      logged: false,
      error: 'Please verify this new device in the mobile application.',
      code: 'DEVICE_VERIFICATION'
    });
    expect(device.diagnostics).toMatchObject({
      providerErrorCategory: 'device_verification_required',
      verificationChallengeIndicated: true
    });
    expect(JSON.stringify(device.diagnostics)).not.toContain('mobile application');

    const sms = classifyTradeNetLoginPayloadFailure(200, {
      success: false,
      logged: false,
      error: 'SMS verification code required',
      code: 'OTP_REQUIRED'
    });
    expect(sms.diagnostics).toMatchObject({
      providerErrorCategory: 'verification_required',
      verificationChallengeIndicated: true
    });

    const otp = classifyTradeNetLoginPayloadFailure(200, {
      success: false,
      logged: false,
      error: 'OTP code required'
    });
    expect(otp.diagnostics).toMatchObject({
      providerErrorCategory: 'verification_required',
      verificationChallengeIndicated: true
    });
  });

  it('classifies invalid credentials while keeping the provider message private', () => {
    const error = classifyTradeNetLoginPayloadFailure(200, {
      success: false,
      logged: false,
      error: 'Incorrect login or password for private.user@example.com',
      code: 'AUTH_DENIED'
    });
    expect(error.diagnostics).toMatchObject({
      providerErrorCategory: 'credentials_rejected',
      providerErrorCode: 'AUTH_DENIED'
    });
    expect(JSON.stringify(error.diagnostics)).not.toContain('private.user@example.com');
    expect(JSON.stringify(error.diagnostics)).not.toContain('Incorrect login');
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

describe('TradeNet SID-recovery diagnostic sanitization', () => {
  it('retains the getSidInfo command and safe upstream edge metadata only', () => {
    const diagnostics = sanitizeTradeNetDiagnostics({
      phase: 'api_response',
      reason: 'upstream_http_error',
      requestCommand: 'getSidInfo',
      upstreamHttpStatus: 403,
      responseContentType: 'html',
      responseBodyFormat: 'html',
      cloudflareMitigated: 'challenge',
      cloudflareRay: 'a71fac816c702af4-EVN',
      upstreamServer: 'cloudflare',
      responseBody: 'private broker response must not escape'
    });

    expect(diagnostics).toMatchObject({
      phase: 'api_response',
      reason: 'upstream_http_error',
      requestCommand: 'getSidInfo',
      upstreamHttpStatus: 403,
      responseContentType: 'html',
      responseBodyFormat: 'html',
      cloudflareMitigated: 'challenge',
      cloudflareRay: 'a71fac816c702af4-EVN',
      upstreamServer: 'cloudflare'
    });
    expect(diagnostics).not.toHaveProperty('responseBody');
    expect(JSON.stringify(diagnostics)).not.toContain('private broker response');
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
    expect(init.headers).toEqual({ Upgrade: 'websocket', 'User-Agent': TRADE_NET_USER_AGENT });
    expect(init.signal).toBe(controller.signal);
  });

  it('signs the API-key WebSocket URL using HMAC-SHA256 of Unix seconds only', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const publicKey = 'fixture-public-key';
    const privateKey = 'fixture-private-key';
    const timestamp = 1_800_000_000;
    const url = new URL(await createTradeNetApiKeyWebSocketUrl(publicKey, privateKey, timestamp));
    const key = await webcrypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(privateKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const signature = await webcrypto.subtle.sign(
      'HMAC',
      key,
      new TextEncoder().encode(String(timestamp))
    );
    const expected = Array.from(new Uint8Array(signature))
      .map(byte => byte.toString(16).padStart(2, '0'))
      .join('');

    expect(url.origin).toBe('https://wss.tradernet.com');
    expect(url.searchParams.get('X-NtApi-PublicKey')).toBe(publicKey);
    expect(url.searchParams.get('X-NtApi-Timestamp')).toBe(String(timestamp));
    expect(url.searchParams.get('X-NtApi-Sig')).toBe(expected);
    expect(url.searchParams.has('SID')).toBe(false);
    expect(url.toString()).not.toContain(privateKey);
    await expect(createTradeNetApiKeyWebSocketUrl('', privateKey, timestamp)).rejects.toThrow();
    await expect(createTradeNetApiKeyWebSocketUrl(publicKey, privateKey, 0)).rejects.toThrow();
  });

  it('opens an API-key authenticated WebSocket with only the public signature tuple', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const controller = new AbortController();
    const response = { status: 101, webSocket: { readyState: 1 } };
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal('fetch', fetchMock);

    await expect(openTradeNetApiKeyWebSocket(
      'fixture-public-key',
      'fixture-private-key',
      controller.signal
    )).resolves.toBe(response);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [requestUrl, requestInit] = fetchMock.mock.calls[0];
    const parsedUrl = new URL(requestUrl);
    expect(parsedUrl.origin).toBe('https://wss.tradernet.com');
    expect(parsedUrl.searchParams.get('X-NtApi-PublicKey')).toBe('fixture-public-key');
    expect(parsedUrl.searchParams.get('X-NtApi-Sig')).toMatch(/^[a-f0-9]{64}$/);
    expect(parsedUrl.searchParams.get('X-NtApi-Timestamp')).toMatch(/^\d+$/);
    expect(parsedUrl.searchParams.has('SID')).toBe(false);
    expect(requestUrl).not.toContain('fixture-private-key');
    expect(requestInit).toMatchObject({
      headers: { Upgrade: 'websocket', 'User-Agent': TRADE_NET_USER_AGENT },
      signal: controller.signal
    });
  });

  it('preserves the prior SID production-mode validation contract', () => {
    expect(isTradeNetProductionSession({
      isDemo: false, mode: 'prod', real: true
    })).toBe(true);
    expect(isTradeNetProductionSession(null)).toBe(false);
    expect(isTradeNetProductionSession([])).toBe(false);
    expect(isTradeNetProductionSession({
      isDemo: true, mode: 'prod', real: true
    })).toBe(false);
    expect(isTradeNetProductionSession({
      isDemo: false, mode: 'demo', real: true
    })).toBe(false);
    expect(isTradeNetProductionSession({
      isDemo: false, mode: 'prod', real: false
    })).toBe(false);
  });

  it('accepts only production WebSocket identities matching the configured login', () => {
    const identity = {
      isDemo: false,
      mode: 'prod',
      authLogin: 'broker@example.com',
      clientLogin: 'broker@example.com',
      login: 'broker-user'
    };
    expect(isTradeNetProductionSessionForLogin(identity, 'BROKER@example.com')).toBe(true);
    expect(isTradeNetProductionSessionForLogin({
      isDemo: false, mode: 'prod', clientLogin: 'broker@example.com'
    }, 'broker@example.com')).toBe(true);
    expect(isTradeNetProductionSessionForLogin({
      isDemo: false, mode: 'prod', login: 'broker@example.com'
    }, 'broker@example.com')).toBe(true);
    expect(isTradeNetProductionSessionForLogin({
      isDemo: false, mode: 'prod', real: false, authLogin: 'broker@example.com'
    }, 'broker@example.com')).toBe(false);
    expect(isTradeNetProductionSessionForLogin(identity, 'other@example.com')).toBe(false);
    expect(isTradeNetProductionSessionForLogin({ ...identity, isDemo: true }, 'broker@example.com')).toBe(false);
    expect(isTradeNetProductionSessionForLogin({ ...identity, mode: 'demo' }, 'broker@example.com')).toBe(false);
    expect(isTradeNetProductionSessionForLogin({ isDemo: false, mode: 'prod' }, 'broker@example.com')).toBe(false);
    expect(isTradeNetProductionSessionForLogin(identity, '')).toBe(false);
  });

  it('identifies Cloudflare HTML 403 responses without treating JSON errors as edge blocks', () => {
    expect(isTradeNetCloudflareHtmlForbidden(new Response('<html></html>', {
      status: 403,
      headers: { 'Content-Type': 'text/html', Server: 'cloudflare' }
    }))).toBe(true);
    expect(isTradeNetCloudflareHtmlForbidden(new Response('{"error":"forbidden"}', {
      status: 403,
      headers: { 'Content-Type': 'application/json', Server: 'cloudflare' }
    }))).toBe(false);
    expect(isTradeNetCloudflareHtmlForbidden(new Response('<html></html>', {
      status: 403,
      headers: { 'Content-Type': 'text/html', 'CF-Ray': 'aabbccdd-EVN' }
    }))).toBe(true);
    expect(isTradeNetCloudflareHtmlForbidden(new Response('<html></html>', {
      status: 401,
      headers: { 'Content-Type': 'text/html', Server: 'cloudflare' }
    }))).toBe(false);
    expect(isTradeNetCloudflareHtmlForbidden(new Response('<html></html>', {
      status: 403,
      headers: { 'Content-Type': 'text/html', 'CF-Mitigated': 'challenge' }
    }))).toBe(true);
    expect(isTradeNetCloudflareHtmlForbidden(new Response('<html></html>', {
      status: 403,
      headers: { 'Content-Type': 'text/html', Server: 'other' }
    }))).toBe(false);
    expect(isTradeNetCloudflareHtmlForbidden(new Response('<html></html>', {
      status: 403,
      headers: { Server: 'cloudflare' }
    }))).toBe(false);
  });

  it('normalizes handshake status and preserves authentication status on rejection', () => {
    expect(getTradeNetWebSocketHandshakeStatus(401)).toBe(401);
    expect(getTradeNetWebSocketHandshakeStatus(Number.NaN)).toBeNull();
    expect(createTradeNetWebSocketHandshakeError(403).status).toBe(403);
    expect(createTradeNetWebSocketHandshakeError(429).status).toBe(502);
    expect(createTradeNetWebSocketHandshakeError(null).status).toBe(502);
  });
});

describe('TradeNet client error allowlist', () => {
  it('retains only approved request stage, command and reason diagnostics', () => {
    expect(sanitizeTradeNetDiagnostics({
      phase: "api_request",
      reason: "network_error",
      requestCommand: "getTradesHistory",
      privateMessage: "must-not-escape",
      accountId: "private-account"
    })).toEqual({
      phase: "api_request",
      reason: "network_error",
      requestCommand: "getTradesHistory"
    });
    expect(sanitizeTradeNetDiagnostics({
      phase: "api_request",
      reason: "network_error",
      requestCommand: "deleteAccount"
    })).toEqual({ phase: "api_request", reason: "network_error" });
  });

  it('preserves upstream service and timeout statuses', () => {
    expect(createTradeNetUpstreamError(503)).toMatchObject({ code: "upstream_service_unavailable", status: 503 });
    expect(createTradeNetUpstreamError(504)).toMatchObject({ code: "api_request_timeout", status: 504 });
  });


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
    ['api_signing_failed', 502, 'The TradeNet API request could not be signed in this Worker.'],
    ['api_request_timeout', 504, 'TradeNet API request timed out. Retry the request later.'],
    ['api_request_network_error', 502, 'The TradeNet API request could not reach the provider.'],
    ['api_response_failed', 502, 'The TradeNet API response could not be read.'],
    ['login_request_timeout', 504, 'TradeNet login request timed out. Retry after the broker is reachable.'],
    ['login_request_network_error', 502, 'The Worker could not reach the TradeNet login service.'],
    ['login_response_invalid', 502, 'TradeNet returned an invalid login response.'],
    ['upstream_service_unavailable', 503, 'TradeNet is temporarily unavailable.'],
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


describe('Worker HTTP security boundary helpers', () => {
  const requestWithOrigin = (origin) => new Request('https://worker.test/api/quotes', {
    headers: origin === undefined ? {} : { Origin: origin }
  });

  describe('CORS origin resolution', () => {
    it('parses comma-separated ALLOWED_ORIGINS with trimming and empty-entry filtering', () => {
      const env = {
        ALLOWED_ORIGINS: ' https://app.example, ,https://admin.example  ',
        ENVIRONMENT: 'production'
      };
      expect(resolveCorsHeaders(requestWithOrigin('https://app.example'), env)?.['Access-Control-Allow-Origin'])
        .toBe('https://app.example');
      expect(resolveCorsHeaders(requestWithOrigin('https://admin.example'), env)?.['Access-Control-Allow-Origin'])
        .toBe('https://admin.example');
      expect(resolveCorsHeaders(requestWithOrigin('https://missing.example'), env)).toBeNull();
    });

    it('matches configured origins exactly and rejects malformed or disallowed origins', () => {
      expect(resolveCorsHeaders(requestWithOrigin('https://app.example/path'), {
        ALLOWED_ORIGINS: 'https://app.example'
      })).toBeNull();
      expect(resolveCorsHeaders(requestWithOrigin('https://APP.example'), {
        ALLOWED_ORIGINS: 'https://app.example'
      })).toBeNull();
      expect(resolveCorsHeaders(requestWithOrigin('https://app.example'), {
        ALLOWED_ORIGINS: '   '
      })).toBeNull();
      expect(resolveCorsHeaders(requestWithOrigin('https://evil.example'), {})).toBeNull();
    });

    it('allows configured origins in production independently of the local-development flag', () => {
      const headers = resolveCorsHeaders(requestWithOrigin('https://app.example'), {
        ALLOWED_ORIGINS: 'https://app.example',
        ALLOW_LOCAL_DEV_ORIGINS: 'false',
        ENVIRONMENT: 'production'
      });
      expect(headers?.['Access-Control-Allow-Origin']).toBe('https://app.example');
    });

    it.each(['development', 'test', 'local'])(
      'allows localhost origins only when explicitly enabled in %s',
      (environment) => {
        const env = { ALLOW_LOCAL_DEV_ORIGINS: 'true', ENVIRONMENT: environment };
        expect(resolveCorsHeaders(requestWithOrigin('http://localhost:5173'), env)?.['Access-Control-Allow-Origin'])
          .toBe('http://localhost:5173');
        expect(resolveCorsHeaders(requestWithOrigin('http://127.0.0.1:5173'), env)?.['Access-Control-Allow-Origin'])
          .toBe('http://127.0.0.1:5173');
      }
    );

    it.each([
      ['production', 'true'],
      ['staging', 'true'],
      ['development', 'false'],
      ['test', true],
      ['local', undefined]
    ])('does not enable local origins for ENVIRONMENT=%s and ALLOW_LOCAL_DEV_ORIGINS=%s', (environment, flag) => {
      expect(resolveCorsHeaders(requestWithOrigin('http://localhost:5173'), {
        ENVIRONMENT: environment,
        ALLOW_LOCAL_DEV_ORIGINS: flag
      })).toBeNull();
    });

    it('returns the base CORS headers without an allow-origin value when Origin is absent', () => {
      const headers = resolveCorsHeaders(requestWithOrigin(undefined), {});
      expect(headers).toMatchObject({
        'Content-Type': 'application/json',
        Vary: 'Origin',
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-App-Auth, If-Match, Idempotency-Key',
        'Access-Control-Expose-Headers': 'ETag, Idempotency-Replayed, Retry-After, X-Provider-Cache-Metadata'
      });
      expect(headers).not.toHaveProperty('Access-Control-Allow-Origin');
    });
  });

  describe('HTTP security headers', () => {
    it('sets the required browser headers and preserves Cache-Control: no-store and existing headers', async () => {
      const original = new Response('safe response', {
        headers: {
          'Cache-Control': 'no-store',
          'X-Existing-Header': 'preserved'
        }
      });
      const secured = applyWorkerSecurityHeaders(original, requestWithOrigin(undefined));
      expect(secured.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(secured.headers.get('X-Frame-Options')).toBe('DENY');
      expect(secured.headers.get('Content-Security-Policy')).toBe("frame-ancestors 'none'");
      expect(secured.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(secured.headers.get('Strict-Transport-Security'))
        .toBe('max-age=31536000; includeSubDomains');
      expect(secured.headers.get('Cache-Control')).toBe('no-store');
      expect(secured.headers.get('X-Existing-Header')).toBe('preserved');
      await expect(secured.text()).resolves.toBe('safe response');
    });

    it('removes HSTS on HTTP requests while retaining the remaining security headers', () => {
      const original = new Response(null, {
        headers: { 'Strict-Transport-Security': 'max-age=31536000', 'Cache-Control': 'no-store' }
      });
      const secured = applyWorkerSecurityHeaders(original, new Request('http://localhost:5173/'));
      expect(secured.headers.get('Strict-Transport-Security')).toBeNull();
      expect(secured.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(secured.headers.get('X-Frame-Options')).toBe('DENY');
      expect(secured.headers.get('Cache-Control')).toBe('no-store');
    });

    it('returns WebSocket upgrade responses unchanged', () => {
      const response = { status: 101, webSocket: {} };
      expect(applyWorkerSecurityHeaders(response, requestWithOrigin(undefined))).toBe(response);
    });
  });

  describe('input validation and response helpers', () => {
    it('validates the existing ticker grammar and ten-symbol limit', () => {
      expect(MAX_TICKERS).toBe(10);
      expect(validSymbolList('AAPL, MSFT, BRK.B, SPY=1, ABC^')).toBe(true);
      expect(validSymbolList('AAPL,,MSFT')).toBe(true);
      expect(validSymbolList(Array.from({ length: MAX_TICKERS }, (_, index) => 'SYM' + index).join(',')))
        .toBe(true);
      expect(validSymbolList(Array.from({ length: MAX_TICKERS + 1 }, (_, index) => 'SYM' + index).join(',')))
        .toBe(false);
      expect(validSymbolList('')).toBe(false);
      expect(validSymbolList(' , , ')).toBe(false);
      expect(validSymbolList('lowercase')).toBe(false);
      expect(validSymbolList('INVALID/CHAR')).toBe(false);
      expect(validSymbolList('A'.repeat(21))).toBe(false);
    });

    it('accepts only exact, real YYYY-MM-DD calendar dates', () => {
      expect(isValidDateOnly('2024-02-29')).toBe(true);
      expect(isValidDateOnly('2026-12-17')).toBe(true);
      expect(isValidDateOnly('2025-02-29')).toBe(false);
      expect(isValidDateOnly('2026-04-31')).toBe(false);
      expect(isValidDateOnly('2026-13-01')).toBe(false);
      expect(isValidDateOnly('2026-1-01')).toBe(false);
      expect(isValidDateOnly('2026-12-17T00:00:00Z')).toBe(false);
      expect(isValidDateOnly(null)).toBe(false);
    });

    it('normalizes legacy Gemini aliases without coercing non-string values', () => {
      expect(normalizeGeminiModel('models/gemini-2.5-flash-lite')).toBe('gemini-3.5-flash-lite');
      expect(normalizeGeminiModel('gemini-2.5-flash-lite')).toBe('gemini-3.5-flash-lite');
      expect(normalizeGeminiModel('models/gemini-3.8-flash')).toBe('gemini-3.8-flash');
      expect(normalizeGeminiModel('models/models/gemini-pro')).toBe('models/gemini-pro');
      expect(normalizeGeminiModel(null)).toBeNull();
      expect(ALLOWED_GEMINI_MODELS).toContain('gemini-3.8-flash');
      expect(ALLOWED_GEMINI_MODELS).not.toContain('gemini-unknown');
      expect(Object.isFrozen(ALLOWED_GEMINI_MODELS)).toBe(true);
    });

    it('creates JSON errors with the original status and supplied headers', async () => {
      const response = jsonError('Not allowed.', 403, {
        'Cache-Control': 'no-store',
        'X-Error-Class': 'request-rejected'
      });
      expect(response.status).toBe(403);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('X-Error-Class')).toBe('request-rejected');
      await expect(response.json()).resolves.toEqual({ error: 'Not allowed.' });
    });
  });
});


describe('shared public provider response cache', () => {
  function createKV() {
    const values = new Map();
    return {
      values,
      get: vi.fn(async (key, type) => {
        expect(type).toBe('json');
        const value = values.get(key);
        return value === undefined ? null : JSON.parse(value);
      }),
      put: vi.fn(async (key, value, options) => {
        expect(options.expirationTtl).toBeGreaterThanOrEqual(60);
        values.set(key, value);
      }),
      delete: vi.fn(async () => { throw new Error('private KV delete failure'); })
    };
  }

  it('reuses a six-hour research entry across independent Worker cache instances', async () => {
    const now = 1_000;
    const kv = createKV();
    const firstIsolate = createProviderResponseCache({ now: () => now });
    const secondIsolate = createProviderResponseCache({ now: () => now });
    const payload = { symbol: 'AAPL', analystTargets: { median: 215 } };

    const stored = await firstIsolate.set('yahoo_deep', 'AAPL', payload, {
      ttlMs: 6 * 60 * 60 * 1000,
      staleIfErrorMs: 18 * 60 * 60 * 1000,
      persist: true,
      kv
    });
    expect(stored).toMatchObject({
      provider: 'yahoo_deep',
      fetchedAt: now,
      freshUntil: now + 6 * 60 * 60 * 1000,
      staleUntil: now + 24 * 60 * 60 * 1000
    });

    const reused = await secondIsolate.get('yahoo_deep', 'AAPL', { persist: true, kv });
    expect(reused?.value).toEqual(payload);
    expect(reused?.fetchedAt).toBe(now);
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect([...kv.values.keys()][0]).toMatch(/^market-data:v1:yahoo_deep:[a-f0-9]{64}$/);
    expect([...kv.values.keys()][0]).not.toContain('AAPL');
  });

  it('retains the original provider fetch timestamp when stale data is reused', async () => {
    let now = 10_000;
    const kv = createKV();
    const cache = createProviderResponseCache({ now: () => now });
    await cache.set('yahoo_deep', 'MSFT', {
      symbol: 'MSFT',
      analystTargets: { median: 450 }
    }, {
      ttlMs: 6 * 60 * 60 * 1000,
      staleIfErrorMs: 18 * 60 * 60 * 1000,
      persist: true,
      kv
    });

    now += 6 * 60 * 60 * 1000 + 1;
    const stale = await createProviderResponseCache({ now: () => now }).get(
      'yahoo_deep', 'MSFT', { persist: true, kv }
    );
    expect(stale?.fetchedAt).toBe(10_000);
    expect(stale?.freshUntil).toBe(10_000 + 6 * 60 * 60 * 1000);
    expect(withProviderCacheMetadata(stale, now, true)).toMatchObject({
      cacheMetadata: {
        provider: 'yahoo_deep',
        fetchedAt: 10_000,
        freshness: 'stale'
      }
    });
  });

  it('rejects malformed envelopes and fails soft when KV reads or writes fail', async () => {
    let now = 2_000;
    const badKv = {
      get: vi.fn(async () => ({ schemaVersion: 999, provider: 'yahoo_deep', value: {} })),
      put: vi.fn(async () => { throw new Error('private KV write failure'); }),
      delete: vi.fn(async () => { throw new Error('private KV delete failure'); })
    };
    const cacheErrors = [];
    const observed = createProviderResponseCache({
      now: () => now,
      onCacheError: (operation, provider) => cacheErrors.push([operation, provider])
    });
    const recovered = await observed.get('yahoo_deep', 'NVDA', { persist: true, kv: badKv });
    expect(recovered).toBeNull();
    expect(badKv.delete).toHaveBeenCalledTimes(1);
    await observed.set('yahoo_deep', 'NVDA', { symbol: 'NVDA', analystTargets: { median: 150 } }, {
      ttlMs: 6 * 60 * 60 * 1000,
      staleIfErrorMs: 18 * 60 * 60 * 1000,
      persist: true,
      kv: badKv
    });
    expect(cacheErrors).toEqual([
      ['delete', 'yahoo_deep'],
      ['write', 'yahoo_deep']
    ]);

    // A failed persistence write does not remove the accepted in-isolate value.
    const localOnly = await observed.get('yahoo_deep', 'NVDA');
    expect(localOnly?.value).toMatchObject({ symbol: 'NVDA' });
  });

  it('does not cache provider errors, primitives or empty object snapshots', async () => {
    const cache = createProviderResponseCache();
    for (const value of [
      { error: 'provider unavailable' },
      { ok: false, error: 'provider unavailable' },
      {},
      null,
      'not-a-provider-payload'
    ]) {
      await expect(cache.set('yahoo_deep', 'AAPL', value, { ttlMs: 60_000 })).resolves.toBeNull();
    }
    await expect(cache.get('yahoo_deep', 'AAPL')).resolves.toBeNull();
  });
});


describe('Worker TradeNet cashflow history boundary', () => {
  it('reads every ascending page and preserves the first-page collection shape', async () => {
    const firstRows = Array.from({ length: 1_000 }, (_, index) => ({ id: String(index + 1) }));
    const requestTradeNet = vi.fn()
      .mockResolvedValueOnce({ total: 1_001, cashflow: firstRows, marker: 'first-page' })
      .mockResolvedValueOnce({ total: 1_001, cashflows: [{ id: '1001' }] });
    const env = { FREEDOM_PUBLIC_KEY: 'test-public', FREEDOM_PRIVATE_KEY: 'test-private' };

    const result = await fetchAllTradeNetCashflows(env, '2026-10-29', requestTradeNet);

    expect(result.total).toBe(1_001);
    expect(result.marker).toBe('first-page');
    expect(result.cashflow).toHaveLength(1_001);
    expect(result.cashflow[0].id).toBe('1');
    expect(result.cashflow.at(-1).id).toBe('1001');
    expect(result).not.toHaveProperty('cashflows');
    expect(requestTradeNet).toHaveBeenCalledTimes(2);
    expect(requestTradeNet.mock.calls).toEqual([
      [env, 'getUserCashFlows', {
        page: { take: 1_000, skip: 0 },
        sort: { field: 'datetime', dir: 'ASC' },
        filters: [{ field: 'date', operator: 'eqormore', value: '2026-10-29' }]
      }],
      [env, 'getUserCashFlows', {
        page: { take: 1_000, skip: 1_000 },
        sort: { field: 'datetime', dir: 'ASC' },
        filters: [{ field: 'date', operator: 'eqormore', value: '2026-10-29' }]
      }]
    ]);
  });

  it('rejects changed totals and over-limit histories with the existing safe error codes', async () => {
    const firstRows = Array.from({ length: 1_000 }, (_, index) => ({ id: String(index + 1) }));
    const changedTotal = vi.fn()
      .mockResolvedValueOnce({ total: 1_001, cashflow: firstRows })
      .mockResolvedValueOnce({ total: 1_002, cashflow: [{ id: '1001' }] });
    await expect(fetchAllTradeNetCashflows({}, undefined, changedTotal))
      .rejects.toMatchObject({ code: 'cashflow_pagination_changed' });

    const overLimit = vi.fn().mockResolvedValueOnce({ total: 50_001, cashflow: [] });
    await expect(fetchAllTradeNetCashflows({}, undefined, overLimit))
      .rejects.toMatchObject({ code: 'cashflow_retrieval_limit' });
    expect(overLimit).toHaveBeenCalledOnce();
  });

  it('formats provider history timestamps in UTC and rejects invalid values', () => {
    expect(formatTradeNetHistoryDate(Date.parse('2026-10-01T12:34:00.000Z')))
      .toBe('01.10.2026 12:34');
    expect(() => formatTradeNetHistoryDate(Number.NaN)).toThrow('Historical date range is invalid.');
  });
});

describe('Durable Object Market Depth transport boundary', () => {
  it('recognizes only a complete sequence-zero snapshot for the requested symbol', () => {
    const snapshot = {
      i: 'aapl.us',
      m: 0,
      cnt: '0',
      ins: [],
      del: [],
      upd: []
    };
    expect(hasFreedomMarketDepthSnapshot([{ dom: [snapshot] }], 'AAPL.US')).toBe(true);
    expect(hasFreedomMarketDepthSnapshot({ ...snapshot, i: 'MSFT.US' }, 'AAPL.US')).toBe(false);
    expect(hasFreedomMarketDepthSnapshot({ ...snapshot, m: 1 }, 'AAPL.US')).toBe(false);
    expect(hasFreedomMarketDepthSnapshot({ ...snapshot, upd: undefined }, 'AAPL.US')).toBe(false);
    expect(hasFreedomMarketDepthSnapshot({ ...snapshot, cnt: '' }, 'AAPL.US')).toBe(false);
    expect(hasFreedomMarketDepthSnapshot(null, 'AAPL.US')).toBe(false);
  });

  it('uses a WebSocket upgrade header and clears the connection timeout on success', async () => {
    const response = { status: 101, webSocket: {} };
    const fetchImpl = vi.fn(async () => response);

    await expect(fetchFreedomTradeNetWebSocket('https://wss.tradernet.com/', fetchImpl))
      .resolves.toBe(response);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://wss.tradernet.com/');
    expect(init.headers).toEqual({ Upgrade: 'websocket', 'User-Agent': TRADE_NET_USER_AGENT });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal.aborted).toBe(false);
  });

  it('aborts a TradeNet WebSocket handshake when its bounded timeout expires', async () => {
    vi.useFakeTimers();
    try {
      let observedSignal;
      const fetchImpl = vi.fn((_url, init) => new Promise((_resolve, reject) => {
        observedSignal = init.signal;
        init.signal.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        }, { once: true });
      }));
      const pending = fetchFreedomTradeNetWebSocket('https://wss.tradernet.com/', fetchImpl);
      // Attach the rejection handler before advancing the fake clock so Vitest
      // does not observe the expected AbortError as an unhandled rejection.
      const outcome = pending.then(
        () => ({ resolved: true }),
        error => ({ error })
      );
      await vi.advanceTimersByTimeAsync(12_000);
      await expect(outcome).resolves.toMatchObject({ error: { name: 'AbortError' } });
      expect(observedSignal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
