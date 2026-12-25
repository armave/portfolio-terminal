import { describe, expect, it, vi, afterEach } from "vitest";
import { createFreedomStreamProxy } from "./freedomStreamProxy.js";

vi.mock("./tradenetWs.js", () => ({
  createTradeNetWebSocketHandshakeError: status => Object.assign(new Error("handshake rejected"), { status }),
  getTradeNetWebSocketHandshakeStatus: status => status,
  openTradeNetWebSocket: vi.fn()
}));
import { openTradeNetWebSocket } from "./tradenetWs.js";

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
  const stub = { fetch: vi.fn(async () => Response.json(sessionPayload)) };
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
const productionEnv = { ENVIRONMENT: "production" };
const userData = ["userData", { isDemo: false, real: true, mode: "prod" }];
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
    expect(JSON.stringify(result.diagnostics)).not.toContain("must-not-escape");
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
    expect(dependencies.fetchWithTimeout.mock.calls[0][0]).toBe("https://tradernet.am/api/");
    expect(dependencies.fetchWithTimeout.mock.calls[0][1].method).toBe("POST");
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

});
