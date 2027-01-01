import { describe, expect, it, vi, afterEach } from "vitest";
import { createFreedomStreamProxy } from "./freedomStreamProxy.js";
import { TRADE_NET_UPSTREAM_TIMEOUT_MS } from "../src/services/tradeNetTimeouts.js";

vi.mock("./tradenetWs.js", () => ({
  createTradeNetWebSocketHandshakeError: status => Object.assign(new Error("handshake rejected"), { status }),
  getTradeNetWebSocketHandshakeStatus: status => status,
  isTradeNetCloudflareHtmlForbidden: response => response.status === 403 &&
    /^text\/html(?:\s*;|$)/i.test((response.headers?.get?.("Content-Type") || "").trim()) &&
    (response.headers?.get?.("Server")?.toLowerCase() === "cloudflare" || Boolean(response.headers?.get?.("CF-Ray"))),
  isTradeNetProductionSession: userData => Boolean(
    userData && userData.isDemo !== true &&
    String(userData.mode || "").trim().toLowerCase() === "prod" &&
    userData.real !== false
  ),
  isTradeNetProductionSessionForLogin: (userData, expectedLogin) => Boolean(
    userData && userData.isDemo === false && String(userData.mode || "").toLowerCase() === "prod" &&
    userData.real !== false &&
    typeof expectedLogin === "string" && expectedLogin.length > 0 &&
    [userData.authLogin, userData.clientLogin, userData.login]
      .some(value => typeof value === "string" && value.trim().toLowerCase() === expectedLogin.trim().toLowerCase())
  ),
  openTradeNetApiKeyWebSocket: vi.fn(),
  openTradeNetWebSocket: vi.fn()
}));
import { openTradeNetApiKeyWebSocket, openTradeNetWebSocket } from "./tradenetWs.js";

class FakeSocket {
  listeners = {};
  onSend = null;
  addEventListener(type, listener) { this.listeners[type] = listener; }
  accept() {}
  send(raw) {
    if (this.onSend) this.onSend(JSON.parse(raw), this);
  }
  close(code) { this.closeCode = code; }
  emit(type, event) { this.listeners[type]?.(event); }
}
function createHarness({ onSend = null, sessionPayload = { ok: true, sid: "broker-session-sentinel-123456" } } = {}) {
  const socket = new FakeSocket();
  socket.onSend = onSend;
  const stub = {
    fetch: vi.fn(async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url);
      if (url.pathname === "/internal/freedom-tradenet-api-key-edge-denial") {
        return Response.json({ ok: true, blocked: init?.method === "POST" });
      }
      return Response.json(sessionPayload);
    })
  };
  const dependencies = {
    getBrokerStreamStub: vi.fn(() => stub),
    ensureBrokerStreamCooldownMigrated: vi.fn(async () => null),
    fetchWithTimeout: vi.fn(),
    logServerDiagnostic: vi.fn()
  };
  const proxy = createFreedomStreamProxy(dependencies);
  vi.mocked(openTradeNetWebSocket).mockResolvedValue({ status: 101, webSocket: socket });
  return { proxy, dependencies, stub, socket };
}
const productionEnv = { ENVIRONMENT: "production", FREEDOM_LOGIN: "test-login" };
const userData = ["userData", { isDemo: false, real: true, mode: "prod", authLogin: "test-login" }];
const portfolioEvent = ["portfolio", { loaded: true, acc: [], pos: [] }];

describe("Freedom stream upstream proxy", () => {
  afterEach(() => { vi.resetAllMocks(); });

  it("returns a safe unavailable response when the broker session binding is missing", async () => {
    const deps = {
      getBrokerStreamStub: vi.fn(() => null),
      ensureBrokerStreamCooldownMigrated: vi.fn(async () => null),
      fetchWithTimeout: vi.fn(),
      logServerDiagnostic: vi.fn()
    };
    const proxy = createFreedomStreamProxy(deps);
    const response = await proxy.ensureFreedomTradeNetSession(productionEnv, {});
    expect(response?.status).toBe(503);
  });

  it("requires a successful cooldown migration before reading a session", async () => {
    const failure = new Response(JSON.stringify({ error: "migration unavailable" }), { status: 503 });
    const stub = { fetch: vi.fn() };
    const proxy = createFreedomStreamProxy({
      getBrokerStreamStub: vi.fn(() => stub),
      ensureBrokerStreamCooldownMigrated: vi.fn(async () => failure),
      fetchWithTimeout: vi.fn(),
      logServerDiagnostic: vi.fn()
    });
    await expect(proxy.ensureFreedomTradeNetSession(productionEnv, {})).resolves.toBe(failure);
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it("preserves safe upstream response-shape diagnostics in the direct login fallback", async () => {
    const responseBody = "<!doctype html><html><body>private response content</body></html>";
    const fetchWithTimeout = vi.fn(async () => new Response(responseBody, {
      status: 403,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "CF-Mitigated": "challenge",
        "CF-Ray": "a71fac816c702af4-EVN",
        "Server": "cloudflare"
      }
    }));
    const proxy = createFreedomStreamProxy({
      getBrokerStreamStub: vi.fn(() => null),
      ensureBrokerStreamCooldownMigrated: vi.fn(async () => null),
      fetchWithTimeout,
      logServerDiagnostic: vi.fn()
    });
    let capturedError;
    try {
      await proxy.diagnoseFreedomEventStream({
        ENVIRONMENT: "test",
        FREEDOM_LOGIN: "synthetic-login",
        FREEDOM_PASSWORD: "synthetic-password"
      }, "portfolio", false, undefined, undefined, 0, {});
    } catch (error) {
      capturedError = error;
    }
    expect(capturedError).toMatchObject({
      status: 401,
      diagnostics: {
        loginHttpStatus: 403,
        upstreamHttpStatus: 403,
        responseContentType: "html",
        responseBodyFormat: "html",
        cloudflareMitigated: "challenge",
        cloudflareRay: "a71fac816c702af4-EVN",
        upstreamServer: "cloudflare"
      }
    });
    expect(JSON.stringify(capturedError?.diagnostics)).not.toContain(responseBody);
    expect(JSON.stringify(capturedError?.diagnostics)).not.toContain("synthetic-password");
  });

  it("preflights and reports the separate API-key WebSocket edge-denial state", async () => {
    const blockedPayload = {
      ok: false,
      code: "access_forbidden",
      error: "TradeNet access is forbidden.",
      diagnostics: { phase: "api_key_websocket_edge_denied_cooldown" }
    };
    const stub = {
      fetch: vi.fn(async () => new Response(JSON.stringify(blockedPayload), { status: 403 }))
    };
    const proxy = createFreedomStreamProxy({
      getBrokerStreamStub: vi.fn(() => stub),
      ensureBrokerStreamCooldownMigrated: vi.fn(async () => null),
      fetchWithTimeout: vi.fn(),
      logServerDiagnostic: vi.fn()
    });
    const response = await proxy.ensureFreedomTradeNetMarketDataAvailable({
      ...productionEnv,
      FREEDOM_PUBLIC_KEY: "public-key",
      FREEDOM_PRIVATE_KEY: "private-key"
    }, {});

    expect(response?.status).toBe(403);
    await expect(response?.json()).resolves.toMatchObject({
      code: "access_forbidden",
      diagnostics: { phase: "api_key_websocket_edge_denied_cooldown" }
    });
    expect(new URL(stub.fetch.mock.calls[0][0]).pathname)
      .toBe("/internal/freedom-tradenet-api-key-edge-denial");
    expect(stub.fetch.mock.calls[0][1].method).toBe("GET");
  });

  it("records an API-key Cloudflare handshake denial without attempting password fallback", async () => {
    const stub = {
      fetch: vi.fn(async (_input, init) => {
        if (init?.method === "POST") return Response.json({ ok: true, blocked: true });
        return Response.json({ ok: true, blocked: false });
      })
    };
    const proxy = createFreedomStreamProxy({
      getBrokerStreamStub: vi.fn(() => stub),
      ensureBrokerStreamCooldownMigrated: vi.fn(async () => null),
      fetchWithTimeout: vi.fn(),
      logServerDiagnostic: vi.fn()
    });
    const env = {
      ...productionEnv,
      FREEDOM_PUBLIC_KEY: "public-key",
      FREEDOM_PRIVATE_KEY: "private-key"
    };
    vi.mocked(openTradeNetApiKeyWebSocket).mockResolvedValueOnce(new Response("<html>blocked</html>", {
      status: 403,
      headers: { "Content-Type": "text/html", "Server": "cloudflare" }
    }));
    await expect(proxy.diagnoseFreedomEventStream(
      env, "quotes", false, ["AAPL.US"], undefined, 0, {}
    )).rejects.toMatchObject({
      status: 403,
      diagnostics: {
        phase: "api_key_websocket_edge_denied_cooldown",
        apiKeyHandshakeResponseReceived: true,
        apiKeyHandshakeStatus: 403
      }
    });
    expect(openTradeNetApiKeyWebSocket).toHaveBeenCalledOnce();
    expect(openTradeNetWebSocket).not.toHaveBeenCalled();
    expect(stub.fetch).toHaveBeenCalledTimes(2);
    expect(stub.fetch.mock.calls.map(call => call[1].method)).toEqual(["GET", "POST"]);
  });

  it("does not retry API-key WebSocket after the preflight reports an existing edge denial", async () => {
    const stub = {
      fetch: vi.fn(async () => new Response(JSON.stringify({
        ok: false,
        code: "access_forbidden",
        error: "TradeNet access is forbidden.",
        diagnostics: { phase: "api_key_websocket_edge_denied_cooldown" }
      }), { status: 403 }))
    };
    const proxy = createFreedomStreamProxy({
      getBrokerStreamStub: vi.fn(() => stub),
      ensureBrokerStreamCooldownMigrated: vi.fn(async () => null),
      fetchWithTimeout: vi.fn(),
      logServerDiagnostic: vi.fn()
    });
    await expect(proxy.diagnoseFreedomEventStream({
      ...productionEnv,
      FREEDOM_PUBLIC_KEY: "public-key",
      FREEDOM_PRIVATE_KEY: "private-key"
    }, "quotes", false, ["AAPL.US"], undefined, 0, {})).rejects.toMatchObject({
      status: 403,
      diagnostics: { phase: "api_key_websocket_edge_denied_cooldown" }
    });
    expect(openTradeNetApiKeyWebSocket).not.toHaveBeenCalled();
    expect(openTradeNetWebSocket).not.toHaveBeenCalled();
    expect(stub.fetch).toHaveBeenCalledOnce();
  });

  it("accepts only a valid server-side TradeNet session record", async () => {
    const h = createHarness();
    await expect(h.proxy.ensureFreedomTradeNetSession(productionEnv, {})).resolves.toBeNull();
    expect(h.stub.fetch).toHaveBeenCalledOnce();
  });

  it("maps invalid session payloads to safe upstream responses", async () => {
    const h = createHarness({ sessionPayload: { ok: false, error: "raw secret" } });
    const response = await h.proxy.ensureFreedomTradeNetSession(productionEnv, {});
    expect(response?.status).toBe(502);
    expect(await response?.text()).not.toContain("raw secret");
  });

  it("preserves typed safe errors returned by the broker session Durable Object", async () => {
    const stub = {
      fetch: vi.fn(async () => new Response(JSON.stringify({
        ok: false,
        code: "api_secrets_missing",
        error: "Freedom API secrets are missing from this Worker environment.",
        diagnostics: { phase: "api_signing", reason: "credentials_missing", requestCommand: "getPositionJson" }
      }), { status: 503 }))
    };
    const proxy = createFreedomStreamProxy({
      getBrokerStreamStub: vi.fn(() => stub),
      ensureBrokerStreamCooldownMigrated: vi.fn(async () => null),
      fetchWithTimeout: vi.fn(),
      logServerDiagnostic: vi.fn()
    });
    const response = await proxy.ensureFreedomTradeNetSession(productionEnv, {});
    expect(response?.status).toBe(503);
    expect(await response?.json()).toMatchObject({
      ok: false,
      provider: "Freedom TradeNet",
      error: "Freedom API secrets are missing from this Worker environment.",
      diagnostics: { phase: "api_signing", reason: "credentials_missing", requestCommand: "getPositionJson" }
    });
  });


  it("maps legacy broker-session HTTP statuses to their safe error codes", async () => {
    const cases = [
      [400, "upstream_rejected"],
      [401, "authentication_failed"],
      [403, "access_forbidden"],
      [423, "login_locked"],
      [429, "rate_limited"],
      [503, "upstream_service_unavailable"],
      [504, "api_request_timeout"],
      [502, "upstream_unavailable"]
    ];
    for (const [status, code] of cases) {
      const stub = {
        fetch: vi.fn(async () => new Response(JSON.stringify({
          ok: false,
          error: "provider-private-sentinel",
          diagnostics: { phase: "login_blocked_cooldown", retryAfterSeconds: 17 }
        }), { status }))
      };
      const proxy = createFreedomStreamProxy({
        getBrokerStreamStub: vi.fn(() => stub),
        ensureBrokerStreamCooldownMigrated: vi.fn(async () => null),
        fetchWithTimeout: vi.fn(),
        logServerDiagnostic: vi.fn()
      });
      const response = await proxy.ensureFreedomTradeNetSession(productionEnv, {});
      expect(response?.status).toBe(status);
      const payload = await response?.json();
      expect(payload).toMatchObject({ ok: false, code });
      expect(JSON.stringify(payload)).not.toContain("provider-private-sentinel");
    }
  });

  it("maps legacy one-shot session failures to their safe error codes", async () => {
    const cases = [
      [400, "upstream_rejected"],
      [401, "authentication_failed"],
      [403, "access_forbidden"],
      [423, "login_locked"],
      [429, "rate_limited"],
      [503, "upstream_service_unavailable"],
      [504, "api_request_timeout"],
      [502, "upstream_unavailable"]
    ];
    for (const [status, code] of cases) {
      const stub = {
        fetch: vi.fn(async () => new Response(JSON.stringify({
          ok: false,
          error: "provider-private-sentinel",
          diagnostics: { phase: "login_blocked_cooldown", retryAfterSeconds: 17 }
        }), { status }))
      };
      const proxy = createFreedomStreamProxy({
        getBrokerStreamStub: vi.fn(() => stub),
        ensureBrokerStreamCooldownMigrated: vi.fn(async () => null),
        fetchWithTimeout: vi.fn(),
        logServerDiagnostic: vi.fn()
      });
      await expect(proxy.diagnoseFreedomEventStream(
        productionEnv, "portfolio", false, undefined, undefined, 0, {}
      )).rejects.toMatchObject({ status, code });
    }
  });

  it("collects a confirmed authenticated portfolio event and closes the socket", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(portfolioEvent) }));
    } });
    const result = await h.proxy.diagnoseFreedomEventStream(productionEnv, "portfolio", true, undefined, undefined, 0, {});
    expect(result).toMatchObject({ connectionOpened: true, userDataReceived: true, eventReceived: true, sessionMode: "prod", eventPayload: portfolioEvent[1] });
    expect(h.socket.closeCode).toBe(1000);
  });

  it("rejects demo sessions and records the authenticated session for invalidation", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["userData", { isDemo: true, mode: "demo" }]) }));
    } });
    await expect(h.proxy.diagnoseFreedomEventStream(productionEnv, "portfolio", true, undefined, undefined, 0, {}))
      .rejects.toMatchObject({ status: 403, freedomDiagnosticSid: "broker-session-sentinel-123456" });
  });

  it("rejects a one-shot private portfolio snapshot when its SID belongs to another broker login", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", {
        data: JSON.stringify(["userData", {
          isDemo: false, real: true, mode: "prod", authLogin: "another-login"
        }])
      }));
    } });

    await expect(h.proxy.diagnoseFreedomEventStream(
      productionEnv, "portfolio", true, undefined, undefined, 0, {}
    )).rejects.toMatchObject({
      status: 403,
      freedomDiagnosticSid: "broker-session-sentinel-123456",
      diagnostics: { phase: "identity_mismatch" }
    });
    expect(h.stub.fetch).toHaveBeenCalledOnce();
    expect(openTradeNetWebSocket).toHaveBeenCalledOnce();
  });

  it("distinguishes upstream WebSocket errors from session rejection", async () => {
    const upstream = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["error", "provider unavailable"]) }));
    } });
    await expect(upstream.proxy.diagnoseFreedomEventStream(productionEnv, "portfolio", false, undefined, undefined, 0, {}))
      .rejects.toMatchObject({ status: 502 });

    const auth = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["error", "session expired"]) }));
    } });
    await expect(auth.proxy.diagnoseFreedomEventStream(productionEnv, "portfolio", false, undefined, undefined, 0, {}))
      .rejects.toMatchObject({ status: 401, freedomDiagnosticSid: "broker-session-sentinel-123456" });
  });

  it("records malformed socket frames and clean close events", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: "{broken" }));
      queueMicrotask(() => socket.emit("close", { code: 1006 }));
    } });
    const result = await h.proxy.diagnoseFreedomEventStream(productionEnv, "portfolio", false, undefined, undefined, 0, {});
    expect(result).toMatchObject({ parseErrorCount: 1, closeCode: 1006, phase: "connection_closed" });
  });

  it("uses API-key HMAC for market-status WebSockets without requesting a password SID", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["markets", { US: { status: "open" } }]) }));
    } });
    vi.mocked(openTradeNetApiKeyWebSocket).mockResolvedValueOnce({ status: 101, webSocket: h.socket });
    const result = await h.proxy.diagnoseFreedomEventStream({
      ...productionEnv,
      FREEDOM_PUBLIC_KEY: "fixture-public",
      FREEDOM_PRIVATE_KEY: "fixture-private"
    }, "markets", false, undefined, undefined, 0, {});
    expect(result).toMatchObject({ connectionOpened: true, userDataReceived: true, eventReceived: true });
    expect(openTradeNetApiKeyWebSocket).toHaveBeenCalledOnce();
    expect(openTradeNetApiKeyWebSocket.mock.calls[0][0]).toBe("fixture-public");
    expect(openTradeNetApiKeyWebSocket.mock.calls[0][1]).toBe("fixture-private");
    expect(h.stub.fetch).toHaveBeenCalledOnce();
    expect(new URL(h.stub.fetch.mock.calls[0][0]).pathname)
      .toBe("/internal/freedom-tradenet-api-key-edge-denial");
    expect(h.stub.fetch.mock.calls[0][1].method).toBe("GET");
    expect(openTradeNetWebSocket).not.toHaveBeenCalled();
  });

  it("keeps the private orders subscription on SID even when API keys are configured", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["orders", []]) }));
    } });
    const result = await h.proxy.diagnoseFreedomOrdersStream({
      ...productionEnv,
      FREEDOM_PUBLIC_KEY: "fixture-public",
      FREEDOM_PRIVATE_KEY: "fixture-private"
    }, {});
    expect(result).toMatchObject({ userDataReceived: true, ordersEventReceived: true });
    expect(h.stub.fetch).toHaveBeenCalledOnce();
    expect(openTradeNetWebSocket).toHaveBeenCalledOnce();
    expect(openTradeNetApiKeyWebSocket).not.toHaveBeenCalled();
  });

  it("rejects a one-shot private orders snapshot when its SID belongs to another broker login", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", {
        data: JSON.stringify(["userData", {
          isDemo: false, real: true, mode: "prod", authLogin: "another-login"
        }])
      }));
    } });

    await expect(h.proxy.diagnoseFreedomOrdersStream(productionEnv, {})).rejects.toMatchObject({
      status: 403,
      freedomDiagnosticSid: "broker-session-sentinel-123456",
      diagnostics: { phase: "identity_mismatch" }
    });
    expect(h.stub.fetch).toHaveBeenCalledOnce();
    expect(openTradeNetWebSocket).toHaveBeenCalledOnce();
  });

  it("fails closed when HMAC WebSocket userData identifies another account", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", {
        data: JSON.stringify(["userData", { isDemo: false, mode: "prod", authLogin: "other-login" }])
      }));
    } });
    vi.mocked(openTradeNetApiKeyWebSocket).mockResolvedValueOnce({ status: 101, webSocket: h.socket });
    await expect(h.proxy.diagnoseFreedomEventStream({
      ...productionEnv,
      FREEDOM_PUBLIC_KEY: "fixture-public",
      FREEDOM_PRIVATE_KEY: "fixture-private"
    }, "markets", false, undefined, undefined, 0, {})).rejects.toMatchObject({
      status: 403,
      diagnostics: { phase: "identity_mismatch" }
    });
    expect(h.stub.fetch).toHaveBeenCalledOnce();
    expect(h.stub.fetch.mock.calls[0][1].method).toBe("GET");
    expect(openTradeNetWebSocket).not.toHaveBeenCalled();
  });

  it("does not try password/SID fallback after a Cloudflare HTML 403", async () => {
    const h = createHarness();
    vi.mocked(openTradeNetApiKeyWebSocket).mockResolvedValueOnce({
      status: 403,
      headers: new Headers({ "Content-Type": "text/html", Server: "cloudflare", "CF-Ray": "aabbccdd-EVN" }),
      webSocket: null
    });
    await expect(h.proxy.diagnoseFreedomEventStream({
      ...productionEnv,
      FREEDOM_PUBLIC_KEY: "fixture-public",
      FREEDOM_PRIVATE_KEY: "fixture-private"
    }, "markets", false, undefined, undefined, 0, {})).rejects.toMatchObject({
      status: 403,
      diagnostics: { phase: "api_key_websocket_edge_denied_cooldown" }
    });
    expect(h.stub.fetch).toHaveBeenCalledTimes(2);
    expect(h.stub.fetch.mock.calls.map(call => call[1].method)).toEqual(["GET", "POST"]);
    expect(openTradeNetWebSocket).not.toHaveBeenCalled();
  });

  it("uses SID fallback after a structured API-key authentication rejection", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["markets", { US: { status: "open" } }]) }));
    } });
    vi.mocked(openTradeNetApiKeyWebSocket).mockResolvedValueOnce({
      status: 403,
      headers: new Headers({ "Content-Type": "application/json" }),
      webSocket: null
    });
    const result = await h.proxy.diagnoseFreedomEventStream({
      ...productionEnv,
      FREEDOM_PUBLIC_KEY: "fixture-public",
      FREEDOM_PRIVATE_KEY: "fixture-private"
    }, "markets", false, undefined, undefined, 0, {});
    expect(result).toMatchObject({ connectionOpened: true, userDataReceived: true, eventReceived: true });
    expect(h.stub.fetch).toHaveBeenCalledTimes(2);
    expect(h.stub.fetch.mock.calls.map(call => call[1].method)).toEqual(["GET", "GET"]);
    expect(openTradeNetWebSocket).toHaveBeenCalledOnce();
  });

  it("rejects an upstream handshake response without a WebSocket", async () => {
    const h = createHarness();
    vi.mocked(openTradeNetWebSocket).mockResolvedValueOnce({ status: 403, webSocket: null });
    await expect(h.proxy.diagnoseFreedomEventStream(productionEnv, "portfolio", false, undefined, undefined, 0, {}))
      .rejects.toMatchObject({ status: 403 });
  });

  it("sanitizes only the requested quote and rejects mismatched symbols", () => {
    const h = createHarness();
    expect(h.proxy.sanitizeFreedomStreamQuote({ q: [{ c: "AAPL", ltp: 100, secret: "x" }] }, "AAPL")).toEqual({ c: "AAPL", ltp: 100 });
    expect(() => h.proxy.sanitizeFreedomStreamQuote({ q: [{ c: "MSFT", ltp: 200 }] }, "AAPL")).toThrow();
    expect(h.proxy.sanitizeFreedomStreamQuote({
      AAPL: { c: "AAPL.US", ltp: 101, secret: "not-forwarded" },
      MSFT: { c: "MSFT.US", ltp: 202 }
    }, "AAPL.US")).toEqual({ c: "AAPL.US", ltp: 101 });
    expect(() => h.proxy.sanitizeFreedomStreamQuote({ AAPL: "malformed" }, "AAPL.US")).toThrow();
  });

  it("sanitizes order snapshots and trade diagnostics from the authenticated orders event", async () => {
    const orderPayload = [{
      id: "order-1", instr: "AAPL.US", oper: 1, price: "10.5", quantity: "2",
      status: "open", brokerSecret: "must-not-escape",
      trade: [{ id: "trade-1", date: "2026-12-24", p: "10.5", q: "2", v: "21", profit: "1.5", secret: "private" }]
    }];
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["orders", orderPayload]) }));
    } });
    const result = await h.proxy.diagnoseFreedomOrdersStream(productionEnv, {});
    expect(result).toMatchObject({
      connectionOpened: true,
      userDataReceived: true,
      ordersEventReceived: true,
      phase: "orders_event_received",
      ordersPayloadType: "array",
      ordersPreviewCount: 1,
      ordersTradeOrdersCount: 1,
      ordersTradeCount: 1
    });
    expect(result.ordersSnapshot.order[0]).toMatchObject({ order_id: "order-1", instr: "AAPL.US", p: 10.5, q: 2 });
    expect(result.tradesSnapshot.trade[0]).toMatchObject({ order_id: "order-1", instr: "AAPL.US", side: "BUY", p: 10.5, q: 2, v: 21 });
    expect(result.ordersPreview?.[0]).not.toHaveProperty("order_id");
    expect(JSON.stringify(result)).not.toContain("brokerSecret");
    expect(JSON.stringify(result)).not.toContain("must-not-escape");
    expect(h.socket.closeCode).toBe(1000);
  });

  it("handles object-wrapped and malformed orders payloads without leaking raw fields", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["orders", { orders: [{ id: "order-2", instr: "MSFT", secret: "private" }] }]) }));
    } });
    const objectResult = await h.proxy.diagnoseFreedomOrdersStream(productionEnv, {});
    expect(objectResult).toMatchObject({ ordersPayloadType: "object", ordersEventReceived: true, ordersPreviewCount: 1 });
    expect(JSON.stringify(objectResult)).not.toContain("private");

    const malformed = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["orders", "not-an-array"]) }));
    } });
    const malformedResult = await malformed.proxy.diagnoseFreedomOrdersStream(productionEnv, {});
    expect(malformedResult).toMatchObject({ ordersPayloadType: "string", ordersEventReceived: true, ordersPreviewCount: 0 });
  });

  it("reports an orders subscription send failure with a safe upstream status", async () => {
    const h = createHarness({ onSend: () => { throw new Error("private socket send detail"); } });
    await expect(h.proxy.diagnoseFreedomOrdersStream(productionEnv, {}))
      .rejects.toMatchObject({ status: 502, diagnostics: { phase: "subscription_send_failed" } });
    expect(h.socket.closeCode).toBe(1000);
  });

  it("records orders socket error and close events without waiting for the event timeout", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("error", {}));
      queueMicrotask(() => socket.emit("close", { code: 1006 }));
    } });
    const result = await h.proxy.diagnoseFreedomOrdersStream(productionEnv, {});
    expect(result).toMatchObject({ socketErrorObserved: true, closeCode: 1006, phase: "connection_closed" });
  });

  it("uses direct login only in test/development when the isolated session binding is absent", async () => {
    const socket = new FakeSocket();
    socket.onSend = (_packet, target) => {
      queueMicrotask(() => target.emit("message", { data: JSON.stringify(userData) }));
      queueMicrotask(() => target.emit("message", { data: JSON.stringify(portfolioEvent) }));
    };
    const dependencies = {
      getBrokerStreamStub: vi.fn(() => null),
      ensureBrokerStreamCooldownMigrated: vi.fn(),
      fetchWithTimeout: vi.fn(async () => Response.json({
        success: true, logged: true, SID: "direct-login-session-sentinel", real: true
      })),
      logServerDiagnostic: vi.fn()
    };
    vi.mocked(openTradeNetWebSocket).mockResolvedValueOnce({ status: 101, webSocket: socket });
    const proxy = createFreedomStreamProxy(dependencies);
    const result = await proxy.diagnoseFreedomEventStream({
      ENVIRONMENT: "test", FREEDOM_LOGIN: "test-login", FREEDOM_PASSWORD: "test-password"
    }, "portfolio", true, undefined, undefined, 0, {});
    expect(result.eventReceived).toBe(true);
    expect(dependencies.fetchWithTimeout).toHaveBeenCalledOnce();
    const [loginUrl, loginInit, timeoutMs] = dependencies.fetchWithTimeout.mock.calls[0];
    expect(loginUrl).toBe("https://tradernet.am/api/authByLogin");
    expect(loginInit.method).toBe("POST");
    expect(new Headers(loginInit.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(loginInit.body)).toEqual({
      login: "test-login",
      password: "test-password",
      rememberMe: 1,
      getAccounts: false
    });
    expect(timeoutMs).toBe(TRADE_NET_UPSTREAM_TIMEOUT_MS);
  });

  it("rejects direct login without test credentials and classifies malformed login responses", async () => {
    const dependencies = {
      getBrokerStreamStub: vi.fn(() => null),
      ensureBrokerStreamCooldownMigrated: vi.fn(),
      fetchWithTimeout: vi.fn(async () => Response.json({ success: false, logged: false })),
      logServerDiagnostic: vi.fn()
    };
    const proxy = createFreedomStreamProxy(dependencies);
    await expect(proxy.diagnoseFreedomEventStream({ ENVIRONMENT: "test" }, "portfolio", false, undefined, undefined, 0, {}))
      .rejects.toThrow();
    await expect(proxy.diagnoseFreedomEventStream({
      ENVIRONMENT: "test", FREEDOM_LOGIN: "test-login", FREEDOM_PASSWORD: "test-password"
    }, "portfolio", false, undefined, undefined, 0, {})).rejects.toThrow();
    expect(dependencies.fetchWithTimeout).toHaveBeenCalledOnce();
  });


  it("summarizes market rows, nested quote containers, keyed quotes and raw quote objects", async () => {
    const runEvent = async (eventName, payload, responseName = eventName, collectWindowMs = 0) => {
      const h = createHarness({ onSend: (_packet, socket) => {
        queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
        queueMicrotask(() => socket.emit("message", { data: JSON.stringify([responseName, payload]) }));
      } });
      return h.proxy.diagnoseFreedomEventStream(productionEnv, eventName, false, undefined, undefined, collectWindowMs, {});
    };

    const marketArray = await runEvent("markets", [{ n: "NASDAQ", s: "open", o: "09:30", c: "16:00", secret: "private" }, null]);
    expect(marketArray.eventSummary).toMatchObject({ event: "markets", marketsCount: 2, marketPreview: [{ n: "NASDAQ", s: "open", o: "09:30", c: "16:00" }] });
    expect(JSON.stringify(marketArray)).not.toContain("private");

    const marketObject = await runEvent("markets", { m: [{ n: "NYSE", s: "closed", dt: 123 }], t: "server-time" });
    expect(marketObject.eventSummary).toMatchObject({ marketsCount: 1, serverTime: "server-time" });

    const nestedQuotes = await runEvent("quotes", { data: { quotes: [{ symbol: "AAPL.US", ltp: 10 }] } }, "q");
    expect(nestedQuotes.eventSummary).toMatchObject({
      event: "quotes", quoteContainerPath: "payload.data.quotes",
      returnedSymbols: ["AAPL.US"], quotesCount: 1
    });

    const keyedQuotes = await runEvent("quotes", {
      AAPL: { symbol: "AAPL.US", ltp: 10 },
      MSFT: { ticker: "MSFT.US", ltp: 20 }
    }, "q");
    expect(keyedQuotes.eventSummary).toMatchObject({
      quoteContainerPath: "payload.object_values",
      keyedSymbols: ["AAPL", "MSFT"],
      returnedSymbols: ["AAPL.US", "MSFT.US"]
    });

    const singleQuote = await runEvent("quotes", { c: "AAPL.US", ltp: 10 }, "q");
    expect(singleQuote.eventSummary).toMatchObject({
      quoteContainerPath: "payload.single_quote_object",
      returnedSymbols: ["AAPL.US"]
    });
  });

  it("summarizes portfolio aliases and recursively describes market-depth payload shapes", async () => {
    const portfolio = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["portfolio", {
        ps: { accounts: [{ curr: "USD", account_id: "do-not-expose" }], positions: [{ i: "AAPL", q: 2 }] }
      }]) }));
    } });
    const portfolioResult = await portfolio.proxy.diagnoseFreedomEventStream(productionEnv, "portfolio", false, undefined, undefined, 0, {});
    expect(portfolioResult.eventSummary).toMatchObject({
      accountsCount: 1, accountItemKeys: ["curr"], positionsCount: 1, positionItemKeys: ["i", "q"]
    });
    expect(JSON.stringify(portfolioResult.eventSummary)).not.toContain("do-not-expose");

    const depth = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["b", {
        ins: [{ k: 1, p: 10, q: 2, nested: [{ deep: true }] }],
        upd: [null, "bad"],
        del: [1]
      }]) }));
    } });
    const depthResult = await depth.proxy.diagnoseFreedomEventStream(productionEnv, "b", true, ["AAPL.US"], undefined, 0, {});
    expect(depthResult).toMatchObject({ subscriptionEvent: "orderBook", responseEvent: "b", eventReceived: true });
    expect(depthResult.eventSummary).toMatchObject({ event: "b", shape: { type: "object" } });
  });

  it("completes a bounded event collection window after a valid event arrives", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["b", { ins: [{ k: 1 }] }]) }));
    } });
    const result = await h.proxy.diagnoseFreedomEventStream(productionEnv, "b", true, ["AAPL.US"], undefined, 5, {});
    expect(result).toMatchObject({ eventReceived: true, phase: "collection_complete", subscriptionSent: true });
    expect(result.collectionDurationMs).toBeGreaterThanOrEqual(0);
  });

  it("fails closed when a depth callback rejects or throws a non-Error payload", async () => {
    const makeProxy = callback => {
      const h = createHarness({ onSend: (_packet, socket) => {
        queueMicrotask(() => socket.emit("message", { data: JSON.stringify(userData) }));
        queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["b", { ins: [{ k: 1 }] }]) }));
      } });
      return h.proxy.diagnoseFreedomEventStream(productionEnv, "b", true, ["AAPL.US"], callback, 0, {});
    };
    await expect(makeProxy(() => false)).rejects.toMatchObject({
      status: 502,
      diagnostics: { phase: "payload_processing_failed" }
    });
    await expect(makeProxy(() => { throw "unsafe callback failure"; })).rejects.toMatchObject({
      status: 502,
      diagnostics: { phase: "payload_processing_failed" }
    });
  });

  it("maps direct login HTTP failures and upstream handshake promise failures to safe errors", async () => {
    const loginDependencies = {
      getBrokerStreamStub: vi.fn(() => null),
      ensureBrokerStreamCooldownMigrated: vi.fn(),
      fetchWithTimeout: vi.fn(async () => Response.json({ error: "provider locked" }, { status: 429 })),
      logServerDiagnostic: vi.fn()
    };
    const loginProxy = createFreedomStreamProxy(loginDependencies);
    await expect(loginProxy.diagnoseFreedomEventStream({
      ENVIRONMENT: "test", FREEDOM_LOGIN: "test-login", FREEDOM_PASSWORD: "test-password"
    }, "portfolio", false, undefined, undefined, 0, {})).rejects.toMatchObject({ status: 401 });

    const h = createHarness();
    vi.mocked(openTradeNetWebSocket).mockRejectedValueOnce(new Error("private handshake detail"));
    await expect(h.proxy.diagnoseFreedomEventStream(productionEnv, "portfolio", false, undefined, undefined, 0, {}))
      .rejects.toMatchObject({ status: 502, diagnostics: { phase: "websocket_handshake_failed" } });
  });


  it("covers orders error events and non-production userData session variants", async () => {
    const rejected = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["userData", { isDemo: "false", real: false, mode: "prod" }]) }));
    } });
    await expect(rejected.proxy.diagnoseFreedomOrdersStream(productionEnv, {}))
      .rejects.toMatchObject({ status: 403, freedomDiagnosticSid: "broker-session-sentinel-123456" });

    const authError = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["userData", { isDemo: false, real: true, mode: "prod", authLogin: "test-login" }]) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["error", "session expired"]) }));
    } });
    await expect(authError.proxy.diagnoseFreedomOrdersStream(productionEnv, {}))
      .rejects.toMatchObject({
        status: 401,
        freedomDiagnosticSid: "broker-session-sentinel-123456",
        diagnostics: { serverErrorCategory: "auth_or_session_rejected", phase: "server_error" }
      });

    const upstreamError = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["userData", { isDemo: false, real: true, mode: "prod", authLogin: "test-login" }]) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["error", { message: "provider unavailable" }]) }));
    } });
    await expect(upstreamError.proxy.diagnoseFreedomOrdersStream(productionEnv, {}))
      .rejects.toMatchObject({ status: 502, diagnostics: { serverErrorCategory: "upstream_error" } });
  });

  it("normalizes order-wrapped snapshots and numeric or malformed execution values", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["userData", { isDemo: false, real: true, mode: "prod", authLogin: "test-login" }]) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["orders", {
        order: [{
          id: "order-3", instr_nm: "MSFT", quantity: "3", status: "filled",
          trade: [
            { id: "trade-3", p: 12.5, q: "", v: "not-a-number", profit: 2, secret: "private" },
            "malformed execution"
          ]
        }]
      }]) }));
    } });
    const result = await h.proxy.diagnoseFreedomOrdersStream(productionEnv, {});
    expect(result).toMatchObject({
      ordersPayloadType: "object",
      ordersEventReceived: true,
      ordersPreviewCount: 1,
      ordersTradeOrdersCount: 1,
      ordersTradeCount: 1
    });
    expect(result.ordersSnapshot.order[0]).toMatchObject({ order_id: "order-3", instr: "MSFT" });
    expect(result.tradesSnapshot.trade[0]).toMatchObject({ p: 12.5, profit: 2 });
    expect(result.tradesSnapshot.trade[0]).not.toHaveProperty("secret");
  });

  it("ignores malformed and non-array event packets while retaining a valid orders snapshot", async () => {
    const h = createHarness({ onSend: (_packet, socket) => {
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify({ event: "ignored" }) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["bad event name with spaces", {}]) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["userData", { isDemo: false, real: true, mode: "prod", authLogin: "test-login" }]) }));
      queueMicrotask(() => socket.emit("message", { data: JSON.stringify(["orders", null]) }));
    } });
    const result = await h.proxy.diagnoseFreedomOrdersStream(productionEnv, {});
    expect(result).toMatchObject({
      userDataReceived: true,
      ordersEventReceived: true,
      ordersPayloadType: "null",
      ordersPreviewCount: 0
    });
    expect(result.eventCounts).not.toHaveProperty("bad event name with spaces");
  });

});
