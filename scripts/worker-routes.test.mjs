import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAuthRoute, handleHealthRoute } from "../worker/authRoutes.js";
import { handleMarketProxyRoute } from "../worker/marketProxyRoutes.js";

const cors = { "Content-Type": "application/json", "X-Test-Cors": "enabled" };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function authSetup(overrides = {}) {
  const stub = { fetch: vi.fn(async () => new Response('{"ok":true}', { status: 200 })) };
  return { stub, deps: {
    authEdgeRateLimitedPaths: new Set(["/api/auth/login", "/api/auth/bootstrap", "/api/auth/verify", "/api/auth/me"]),
    enforceAuthEdgeRateLimit: vi.fn(async () => null),
    getPortfolioStateStub: vi.fn(() => stub),
    resolveAuthPrincipal: vi.fn(async () => null),
    enforceAccountRateLimit: vi.fn(async () => null),
    constantTimeSecretEquals: vi.fn(async (candidate, expected) => candidate === expected),
    logServerDiagnostic: vi.fn(),
    ...overrides
  }};
}
function marketSetup(overrides = {}) {
  return {
    fetchWithTimeout: vi.fn(async () => new Response("[]")),
    fetch: vi.fn(async () => new Response('{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}')),
    withProviderCache: vi.fn(async (_provider, _key, fetcher) => fetcher()),
    logServerDiagnostic: vi.fn(),
    recordProviderMetric: vi.fn(),
    userAgent: "Worker route tests",
    ...overrides
  };
}

describe("Worker authentication and health routes", () => {
  it("returns public health metadata with no-store and CORS", async () => {
    const sha = "a".repeat(40);
    const response = handleHealthRoute(new Request("https://worker.test/health"), { DEPLOYMENT_SHA: sha }, cors);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Test-Cors")).toBe("enabled");
    await expect(response.json()).resolves.toEqual({ ok: true, service: "trading-proxy", deploymentSha: sha });
  });
  it("rejects non-GET health and ignores malformed deployment SHA", async () => {
    expect(handleHealthRoute(new Request("https://worker.test/health", { method: "POST" }), {}, cors).status).toBe(405);
    const response = handleHealthRoute(new Request("https://worker.test/health"), { DEPLOYMENT_SHA: "bad" }, cors);
    await expect(response.json()).resolves.toMatchObject({ deploymentSha: null });
  });
  it("passes through logout/session-style routes and merges response headers", async () => {
    const { stub, deps } = authSetup();
    stub.fetch.mockImplementation(async (request) => {
      expect(new URL(request.url).pathname).toBe("/api/auth/logout");
      return new Response('{"loggedOut":true}', { status: 202, headers: { "X-DO": "kept" } });
    });
    const request = new Request("https://worker.test/api/auth/logout", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"session":"opaque"}'
    });
    const response = await handleAuthRoute(request, { PORTFOLIO_STATE_DO: {} }, cors, deps);
    expect(response.status).toBe(202);
    expect(response.headers.get("X-DO")).toBe("kept");
    expect(response.headers.get("X-Test-Cors")).toBe("enabled");
  });
  it("returns a safe unavailable response when the auth Durable Object stub cannot be created", async () => {
    const { deps } = authSetup({ getPortfolioStateStub: vi.fn(() => null) });
    const response = await handleAuthRoute(
      new Request("https://worker.test/api/auth/login", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
      }),
      { PORTFOLIO_STATE_DO: {} },
      cors,
      deps
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: "Account service unavailable. Check the Cloudflare Worker logs."
    });
    expect(deps.resolveAuthPrincipal).not.toHaveBeenCalled();
  });

  it("verifies bootstrap credentials, removes them from JSON, and injects workspace encryption key", async () => {
    const { stub, deps } = authSetup();
    let forwarded;
    stub.fetch.mockImplementation(async (request) => { forwarded = request; return new Response("{}", { status: 201 }); });
    const env = { PORTFOLIO_STATE_DO: {}, GATEWAY_SECRET: "expected-secret" };
    const request = new Request("https://worker.test/api/auth/bootstrap", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "admin", password: "secret", bootstrapSecret: "expected-secret" })
    });
    const response = await handleAuthRoute(request, env, cors, deps);
    expect(response.status).toBe(201);
    expect(forwarded.headers.get("X-Bootstrap-Authorized")).toBe("true");
    expect(forwarded.headers.get("X-Workspace-Encryption-Key")).toMatch(/^[a-f0-9]{64}$/);
    await expect(forwarded.json()).resolves.toEqual({ name: "admin", password: "secret" });
  });
  it("rejects invalid bootstrap credentials and auth-edge/rate-limit denials before DO forwarding", async () => {
    const first = authSetup();
    const deniedBootstrap = await handleAuthRoute(new Request("https://worker.test/api/auth/bootstrap", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"bootstrapSecret":"bad"}'
    }), { PORTFOLIO_STATE_DO: {}, GATEWAY_SECRET: "good" }, cors, first.deps);
    expect(deniedBootstrap.status).toBe(401);
    expect(first.stub.fetch).not.toHaveBeenCalled();

    const throttled = new Response('{"error":"limited"}', {
      status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store" }
    });
    const second = authSetup({ enforceAuthEdgeRateLimit: vi.fn(async () => throttled) });
    const deniedLogin = await handleAuthRoute(new Request("https://worker.test/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
    }), { PORTFOLIO_STATE_DO: {} }, cors, second.deps);
    expect(deniedLogin).toBe(throttled);
    expect(second.stub.fetch).not.toHaveBeenCalled();
  });
  it("rate limits guest me/session lookups before forwarding", async () => {
    const throttled = new Response('{"error":"limited"}', { status: 429 });
    const { stub, deps } = authSetup({
      resolveAuthPrincipal: vi.fn(async () => ({ id: "guest-1", role: "guest" })),
      enforceAccountRateLimit: vi.fn(async () => throttled)
    });
    const env = { PORTFOLIO_STATE_DO: {}, GUEST_ACCOUNT_RATE_LIMITER: {} };
    const request = new Request("https://worker.test/api/auth/me", { headers: { "X-App-Auth": "session" } });
    expect(await handleAuthRoute(request, env, cors, deps)).toBe(throttled);
    expect(deps.enforceAccountRateLimit).toHaveBeenCalledWith(request, env, "me", "guest", "guest-1", cors);
    expect(stub.fetch).not.toHaveBeenCalled();
  });
  it("validates content type, malformed JSON and body size", async () => {
    const { stub, deps } = authSetup();
    const env = { PORTFOLIO_STATE_DO: {} };
    const unsupported = await handleAuthRoute(new Request("https://worker.test/api/auth/login", {
      method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}"
    }), env, cors, deps);
    const malformed = await handleAuthRoute(new Request("https://worker.test/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{"
    }), env, cors, deps);
    const oversized = await handleAuthRoute(new Request("https://worker.test/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json", "Content-Length": "8193" }, body: "{}"
    }), env, cors, deps);
    expect(unsupported.status).toBe(415);
    expect(malformed.status).toBe(400);
    expect(oversized.status).toBe(413);
    expect(stub.fetch).not.toHaveBeenCalled();
  });
  it("maps Durable Object errors to the existing fixed 503 response", async () => {
    const { deps } = authSetup({
      getPortfolioStateStub: vi.fn(() => ({ fetch: vi.fn(async () => { throw new Error("private-do-error"); }) }))
    });
    const response = await handleAuthRoute(new Request("https://worker.test/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}"
    }), { PORTFOLIO_STATE_DO: {} }, cors, deps);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: "Account service unavailable. Check the Cloudflare Worker logs."
    });
    expect(deps.logServerDiagnostic).toHaveBeenCalledWith("error", "account_durable_object_request_failed", expect.any(Error));
  });
});

describe("Worker market proxy routes", () => {
  it("returns bounded Finnhub news and keeps the key in a header", async () => {
    const items = Array.from({ length: 12 }, (_, index) => ({ id: index }));
    const deps = marketSetup({ fetchWithTimeout: vi.fn(async (endpoint, init) => {
      expect(new URL(endpoint).pathname).toBe("/api/v1/company-news");
      expect(init.headers["X-Finnhub-Token"]).toBe("news-key");
      return new Response(JSON.stringify(items));
    })});
    const url = new URL("https://worker.test/?action=news&symbol=MSFT");
    const response = await handleMarketProxyRoute(new Request(url), { FINNHUB_KEY: "news-key" },
      url, "news", "MSFT", cors, deps);
    await expect(response.json()).resolves.toEqual(items.slice(0, 10));
    expect(deps.withProviderCache).toHaveBeenCalledWith(
      "finnhub_news",
      expect.stringMatching(/^MSFT:/),
      expect.any(Function),
      { persist: true, ttlMs: 15 * 60 * 1000, includeCacheMetadata: true }
    );
  });
  it("returns fixed news and Stocktwits upstream error messages while preserving status", async () => {
    const newsUrl = new URL("https://worker.test/?action=news&symbol=MSFT");
    const news = await handleMarketProxyRoute(new Request(newsUrl), { FINNHUB_KEY: "key" }, newsUrl,
      "news", "MSFT", cors, marketSetup({
        fetchWithTimeout: vi.fn(async () => new Response('{"error":"secret"}', { status: 429 }))
      }));
    const twitsUrl = new URL("https://worker.test/?action=stocktwits&symbol=MSFT");
    const twits = await handleMarketProxyRoute(new Request(twitsUrl), {}, twitsUrl, "stocktwits", "MSFT", cors,
      marketSetup({ fetchWithTimeout: vi.fn(async () => new Response("{}", { status: 403 })) }));
    expect(news.status).toBe(429);
    await expect(news.json()).resolves.toEqual({ error: "Finnhub company news is rate limited; retry later." });
    expect(twits.status).toBe(403);
    await expect(twits.json()).resolves.toEqual({ error: "Stocktwits stream is unavailable for this request." });
  });
  it("filters Stocktwits replies and validates the requested symbol", async () => {
    const badUrl = new URL("https://worker.test/?action=stocktwits");
    const bad = await handleMarketProxyRoute(new Request(badUrl), {}, badUrl,
      "stocktwits", "MSFT,AAPL", cors, marketSetup());
    expect(bad.status).toBe(400);
    const url = new URL("https://worker.test/?action=stocktwits&symbol=MSFT");
    const deps = marketSetup({ fetchWithTimeout: vi.fn(async () => new Response(JSON.stringify({ messages: [
      { id: 1, conversation: { parent_message_id: null }, in_reply_to: null, reply_to: null },
      { id: 2, conversation: { parent_message_id: 1 }, in_reply_to: 1, reply_to: null }
    ] }))) });
    const response = await handleMarketProxyRoute(new Request(url), {}, url, "stocktwits", "MSFT", cors, deps);
    await expect(response.json()).resolves.toMatchObject({ messages: [{ id: 1 }] });
    expect(deps.withProviderCache).toHaveBeenCalledWith(
      "stocktwits",
      "MSFT",
      expect.any(Function),
      { persist: true, ttlMs: 5 * 60 * 1000, includeCacheMetadata: true }
    );
  });
  it("maps Stocktwits network failure to a fixed 502 response", async () => {
    const url = new URL("https://worker.test/?action=stocktwits&symbol=MSFT");
    const response = await handleMarketProxyRoute(new Request(url), {}, url, "stocktwits", "MSFT", cors,
      marketSetup({ fetchWithTimeout: vi.fn(async () => { throw new Error("upstream secret"); }) }));
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ error: "Stocktwits stream is temporarily unavailable." });
  });
  it("validates Gemini models, sends key in a header, and returns model output", async () => {
    const url = new URL("https://worker.test/?action=gemini");
    const request = new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "market summary", model: "gemini-3.8-flash" })
    });
    const deps = marketSetup();
    const response = await handleMarketProxyRoute(request, { GEMINI_KEY: "gemini-key" }, url,
      "gemini", "", cors, deps);
    expect(response.status).toBe(200);
    expect(deps.fetch.mock.calls[0][1].headers["x-goog-api-key"]).toBe("gemini-key");
    const badUrl = new URL("https://worker.test/?action=gemini");
    const badRequest = new Request(badUrl, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "hello", model: "gemini-unsupported" })
    });
    const bad = await handleMarketProxyRoute(badRequest, { GEMINI_KEY: "key" }, badUrl,
      "gemini", "", cors, marketSetup());
    expect(bad.status).toBe(400);
  });
  it("retries transient Gemini network failures before returning a successful response", async () => {
    vi.useFakeTimers();
    const url = new URL("https://worker.test/?action=gemini");
    const deps = marketSetup({ fetch: vi.fn()
      .mockRejectedValueOnce(new Error("private network detail"))
      .mockResolvedValueOnce(new Response('{"candidates":[{"content":{"parts":[{"text":"recovered"}]}}]}')) });
    const responsePromise = handleMarketProxyRoute(new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"prompt":"test"}'
    }), { GOOGLE_API_KEY: "key" }, url, "gemini", "", cors, deps);
    await vi.runAllTimersAsync();
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(deps.fetch).toHaveBeenCalledTimes(2);
    await expect(response.json()).resolves.toMatchObject({
      candidates: [{ content: { parts: [{ text: "recovered" }] } }]
    });
  });

  it("aborts each Gemini upstream attempt after 15 seconds and records safe attempt durations", async () => {
    vi.useFakeTimers();
    const url = new URL("https://worker.test/?action=gemini");
    /** @type {AbortSignal[]} */
    const requestSignals = [];
    /** @type {number[]} */
    const requestStartedAt = [];
    const deps = marketSetup({ fetch: vi.fn((_input, init) => new Promise((_resolve, reject) => {
      const signal = init.signal;
      requestSignals.push(signal);
      requestStartedAt.push(Date.now());
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })) });
    const responsePromise = handleMarketProxyRoute(new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"prompt":"test"}'
    }), { GEMINI_KEY: "key" }, url, "gemini", "", cors, deps);

    await vi.waitFor(() => expect(deps.fetch).toHaveBeenCalledOnce(), { timeout: 1_000 });
    const remainingAttemptBudget = 15_000 - (Date.now() - requestStartedAt[0]);
    expect(remainingAttemptBudget).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(remainingAttemptBudget - 1);
    expect(requestSignals[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(requestSignals[0].aborted).toBe(true);
    await vi.runAllTimersAsync();

    const response = await responsePromise;
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("Gemini provider failure (HTTP 502, DEADLINE_EXCEEDED).")
    });
    expect(deps.fetch).toHaveBeenCalledTimes(3);
    expect(requestSignals).toHaveLength(3);
    expect(requestSignals.every((signal) => signal.aborted)).toBe(true);
    expect(deps.recordProviderMetric).toHaveBeenCalledTimes(3);
    for (const [metric, fields] of deps.recordProviderMetric.mock.calls) {
      expect(metric).toBe("provider_failure");
      expect(fields).toEqual({
        provider: "gemini",
        durationMs: 15_000,
        success: false
      });
    }
  });

  it("retries transient Gemini failures with bounded backoff without leaking provider content", async () => {
    vi.useFakeTimers();
    const url = new URL("https://worker.test/?action=gemini");
    const deps = marketSetup({ fetch: vi.fn()
      .mockResolvedValueOnce(new Response('{"error":"provider secret"}', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"error":"provider secret"}', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"candidates":[{"content":{"parts":[{"text":"recovered"}]}}]}')) });
    const responsePromise = handleMarketProxyRoute(new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"prompt":"test"}'
    }), { GOOGLE_API_KEY: "key" }, url, "gemini", "", cors, deps);
    await vi.runAllTimersAsync();
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(deps.fetch).toHaveBeenCalledTimes(3);
    const requestedUrls = deps.fetch.mock.calls.map(([input]) => String(input));
    expect(requestedUrls).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent"
    ]);
    await expect(response.json()).resolves.toMatchObject({
      candidates: [{ content: { parts: [{ text: "recovered" }] } }]
    });
  });

  it("returns a sanitized Gemini error after transient retries are exhausted", async () => {
    vi.useFakeTimers();
    const url = new URL("https://worker.test/?action=gemini");
    const deps = marketSetup({ fetch: vi.fn(async () =>
      new Response('{"error":"provider secret sentinel"}', { status: 503 })) });
    const responsePromise = handleMarketProxyRoute(new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"prompt":"test"}'
    }), { GOOGLE_API_KEY: "key" }, url, "gemini", "", cors, deps);
    await vi.runAllTimersAsync();
    const response = await responsePromise;
    expect(response.status).toBe(503);
    expect(deps.fetch).toHaveBeenCalledTimes(3);
    const payload = await response.text();
    expect(payload).toContain("Gemini provider failure (HTTP 503, UNAVAILABLE).");
    expect(payload).toContain("Google's Gemini service is temporarily unavailable.");
    expect(payload).not.toContain("provider secret sentinel");
  });

  it("uses Google's stable error status but never exposes its free-form error message", async () => {
    const url = new URL("https://worker.test/?action=gemini");
    const deps = marketSetup({ fetch: vi.fn(async () => new Response(JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "private provider payload with account details"
      }
    }), { status: 429, headers: { "Retry-After": "30" } })) });
    const response = await handleMarketProxyRoute(new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"prompt":"test"}'
    }), { GOOGLE_API_KEY: "key" }, url, "gemini", "", cors, deps);
    const payload = await response.text();
    expect(payload).toContain("RESOURCE_EXHAUSTED");
    expect(payload).toContain("quota and billing");
    expect(payload).not.toContain("private provider payload");
    expect(payload).not.toContain("account details");
  });

  it("honors a longer Gemini Retry-After instead of retrying early", async () => {
    const url = new URL("https://worker.test/?action=gemini");
    const deps = marketSetup({ fetch: vi.fn(async () => new Response('{"error":"provider secret"}', {
      status: 429, headers: { "Retry-After": "30" }
    })) });
    const response = await handleMarketProxyRoute(new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"prompt":"test"}'
    }), { GOOGLE_API_KEY: "key" }, url, "gemini", "", cors, deps);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(deps.fetch).toHaveBeenCalledOnce();
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("Gemini provider failure (HTTP 429, RESOURCE_EXHAUSTED).")
    });
  });

  it("fails fast for Gemini authorization errors without trying model fallbacks", async () => {
    const url = new URL("https://worker.test/?action=gemini");
    const deps = marketSetup({ fetch: vi.fn(async () => new Response('{"error":"private auth detail"}', { status: 403 })) });
    const response = await handleMarketProxyRoute(new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"prompt":"test"}'
    }), { GOOGLE_API_KEY: "key" }, url, "gemini", "", cors, deps);
    expect(response.status).toBe(403);
    expect(deps.fetch).toHaveBeenCalledOnce();
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("Gemini provider failure (HTTP 403, PERMISSION_DENIED).")
    });
  });

  it("uses an allowlisted Gemini model fallback only when the requested model is unavailable", async () => {
    const url = new URL("https://worker.test/?action=gemini");
    const deps = marketSetup({ fetch: vi.fn()
      .mockResolvedValueOnce(new Response('{"error":"model not found"}', { status: 404 }))
      .mockResolvedValueOnce(new Response('{"candidates":[{"content":{"parts":[{"text":"fallback"}]}}]}')) });
    const response = await handleMarketProxyRoute(new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: '{"prompt":"test","model":"gemini-3.8-flash"}'
    }), { GOOGLE_API_KEY: "key" }, url, "gemini", "", cors, deps);
    expect(response.status).toBe(200);
    expect(deps.fetch).toHaveBeenCalledTimes(2);
    expect(String(deps.fetch.mock.calls[1][0])).toContain("/models/gemini-3.1-flash-lite:generateContent");
  });
  it("validates and caches Finnhub quote requests and preserves Retry-After", async () => {
    const noSymbol = new URL("https://worker.test/?action=provider-quote");
    const invalid = await handleMarketProxyRoute(new Request(noSymbol), {}, noSymbol,
      "provider-quote", "", cors, marketSetup());
    expect(invalid.status).toBe(400);
    const url = new URL("https://worker.test/?action=provider-quote&provider=finnhub&symbol=MSFT");
    const successDeps = marketSetup({
      fetchWithTimeout: vi.fn(async () => new Response('{"c":123.45}'))
    });
    const success = await handleMarketProxyRoute(new Request(url), { FINNHUB_KEY: "key" }, url,
      "provider-quote", "MSFT", cors, successDeps);
    expect(success.status).toBe(200);
    expect(successDeps.withProviderCache).toHaveBeenCalledWith("finnhub", "MSFT", expect.any(Function));
    const limited = await handleMarketProxyRoute(new Request(url), { FINNHUB_KEY: "key" }, url,
      "provider-quote", "MSFT", cors, marketSetup({
        withProviderCache: vi.fn(async () => { throw Object.assign(new Error("private"), { status: 429, retryAfterSeconds: 16 }); })
      }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("16");
  });
  it("validates and normalizes Finnhub historical candles", async () => {
    const invalidUrl = new URL("https://worker.test/?action=provider-history&from=0&to=10");
    const invalid = await handleMarketProxyRoute(new Request(invalidUrl), { FINNHUB_KEY: "key" }, invalidUrl,
      "provider-history", "MSFT", cors, marketSetup());
    expect(invalid.status).toBe(400);
    const url = new URL("https://worker.test/?action=provider-history&from=1&to=30");
    const deps = marketSetup({ fetchWithTimeout: vi.fn(async () => new Response(JSON.stringify({
      s: "ok", t: [20, 10], c: [12, 11], o: [11, 10], h: [13, 12], l: [10, 9], v: [100, 80]
    }))) });
    const response = await handleMarketProxyRoute(new Request(url), { FINNHUB_KEY: "key" }, url,
      "provider-history", "MSFT", cors, deps);
    const payload = await response.json();
    expect(payload.points.map((point) => point.timestamp)).toEqual([10_000, 20_000]);
    expect(Number.isSafeInteger(payload.receivedAt)).toBe(true);
    expect(deps.withProviderCache).toHaveBeenCalledWith(
      "finnhub_history",
      "MSFT:D:1:30",
      expect.any(Function),
      {
        ttlMs: 24 * 60 * 60 * 1000,
        persist: true,
        includeCacheMetadata: true
      }
    );

    const intradayUrl = new URL("https://worker.test/?action=provider-history&resolution=60&from=1&to=30");
    const intradayDeps = marketSetup({ fetchWithTimeout: vi.fn(async () => new Response(JSON.stringify({
      s: "ok", t: [20, 10], c: [12, 11], o: [11, 10], h: [13, 12], l: [10, 9], v: [100, 80]
    }))) });
    await handleMarketProxyRoute(new Request(intradayUrl), { FINNHUB_KEY: "key" }, intradayUrl,
      "provider-history", "MSFT", cors, intradayDeps);
    expect(intradayDeps.withProviderCache).toHaveBeenCalledWith(
      "finnhub_history",
      "MSFT:60:1:30",
      expect.any(Function),
      { ttlMs: 5 * 60 * 1000, includeCacheMetadata: true }
    );
  });
  it("validates market calendars and maps upstream throttling", async () => {
    const badUrl = new URL("https://worker.test/?action=market-calendar&exchange=unknown");
    const bad = await handleMarketProxyRoute(new Request(badUrl), { FINNHUB_KEY: "key" }, badUrl,
      "market-calendar", "", cors, marketSetup());
    expect(bad.status).toBe(400);
    const url = new URL("https://worker.test/?action=market-calendar&exchange=NASDAQ");
    const deps = marketSetup({ withProviderCache: vi.fn(async (provider) => provider === "finnhub_calendar"
      ? { exchange: "US", timezone: "America/New_York", data: [
        { atDate: "2027-01-01", eventName: "New Year", tradingHour: "" },
        { atDate: "2027-01-02", eventName: "Early close", tradingHour: "09:30-13:00" },
        { atDate: "2027-02-30", eventName: "bad", tradingHour: "" }
      ] }
      : { exchange: "US", timezone: "America/New_York", t: 1_800_000_000, isOpen: false }) });
    const calendar = await handleMarketProxyRoute(new Request(url), { FINNHUB_KEY: "key" }, url,
      "market-calendar", "", cors, deps);
    await expect(calendar.json()).resolves.toMatchObject({
      holidays: ["2027-01-01"], earlyCloses: { "2027-01-02": 780 }, providerExchange: "US"
    });
    expect(deps.withProviderCache).toHaveBeenCalledWith(
      "finnhub_calendar",
      "US",
      expect.any(Function),
      { persist: true, ttlMs: 24 * 60 * 60 * 1000, includeCacheMetadata: true }
    );
    const limited = await handleMarketProxyRoute(new Request(url), { FINNHUB_KEY: "key" }, url,
      "market-calendar", "", cors, marketSetup({
        withProviderCache: vi.fn(async () => { throw Object.assign(new Error("private"), { status: 429 }); })
      }));
    expect(limited.status).toBe(429);
  });
  it("does not claim actions outside the extraction boundary", async () => {
    const url = new URL("https://worker.test/?action=freedom-quote");
    expect(await handleMarketProxyRoute(new Request(url), {}, url, "freedom-quote", "", cors, marketSetup())).toBeNull();
  });
});
