import { afterEach, describe, expect, it, vi } from "vitest";
import { createFreedomAccountRouteHandlers } from "./freedomAccountRoutes.js";
import { createTradeNetSafeError } from "./tradenetErrors.js";

vi.mock("../src/services/freedomTradeNet.js", () => ({ requestTradeNet: vi.fn() }));
vi.mock("./tradeNetHistory.js", () => ({ fetchAllTradeNetCashflows: vi.fn() }));

import { requestTradeNet } from "../src/services/freedomTradeNet.js";
import { fetchAllTradeNetCashflows } from "./tradeNetHistory.js";

const streamRoutes = {
  ensureFreedomTradeNetSession: vi.fn(async () => null),
  diagnoseFreedomEventStream: vi.fn(),
  invalidateFreedomDiagnosticSession: vi.fn(),
  createTradeNetRouteError: message => Object.assign(new Error(message), { status: 503 })
};
function createHarness(stub = null) {
  const dependencies = { getBrokerStreamStub: vi.fn(() => stub) };
  return { handlers: createFreedomAccountRouteHandlers(dependencies, streamRoutes), dependencies, stub };
}
function call(h, action, { method = "GET", role = "admin", accountId = "admin-1", query = "", env = {} } = {}) {
  const request = new Request("https://worker.test/?action=" + action + query, { method });
  return h.handlers.handleFreedomAccountRoute(request, env, new URL(request.url), action, "", role, accountId, {});
}

describe("Freedom account routes", () => {
  afterEach(() => { vi.resetAllMocks(); });
  it("returns null for actions outside the account route family", async () => {
    const h = createHarness();
    const request = new Request("https://worker.test/?action=unknown");
    await expect(h.handlers.handleFreedomAccountRoute(request, {}, new URL(request.url), "unknown", "", "admin", "admin-1", {})).resolves.toBeNull();
  });

  it("rejects non-GET account probes and position reads", async () => {
    const h = createHarness();
    for (const action of ["freedom-test", "freedom-positions"]) {
      const response = await call(h, action, { method: "POST" });
      expect(response?.status).toBe(405);
    }
  });

  it("requires an administrator identity for stored broker Net Assets history", async () => {
    const stub = { fetch: vi.fn() };
    const h = createHarness(stub);
    expect((await call(h, "freedom-net-assets-history", { role: "guest" }))?.status).toBe(403);
    expect((await call(h, "freedom-net-assets-history", { accountId: "" }))?.status).toBe(403);
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it("fails closed when Net Assets history storage is missing or unavailable", async () => {
    const missingBinding = createHarness();
    expect((await call(missingBinding, "freedom-net-assets-history", { env: {} }))?.status).toBe(503);
    const unavailableStub = createHarness(null);
    expect((await call(unavailableStub, "freedom-net-assets-history", { env: { BROKER_STREAM_DO: {} } }))?.status).toBe(503);
  });

  it("returns stored broker observations only after a valid storage response", async () => {
    const observations = [{ reportDate: "2026-12-23", netAssets: 123 }];
    const stub = { fetch: vi.fn(async () => Response.json({ ok: true, observations })) };
    const h = createHarness(stub);
    const response = await call(h, "freedom-net-assets-history", { env: { BROKER_STREAM_DO: {} } });
    expect(response?.status).toBe(200);
    expect(response?.headers.get("Cache-Control")).toBe("no-store");
    expect(await response?.json()).toMatchObject({ ok: true, observations });
  });

  it("returns a sanitized 503 when the stored history payload is incomplete or the DO throws", async () => {
    const badPayload = createHarness({ fetch: vi.fn(async () => Response.json({ ok: false })) });
    expect((await call(badPayload, "freedom-net-assets-history", { env: { BROKER_STREAM_DO: {} } }))?.status).toBe(503);
    const thrown = createHarness({ fetch: vi.fn(async () => { throw new Error("internal detail"); }) });
    const response = await call(thrown, "freedom-net-assets-history", { env: { BROKER_STREAM_DO: {} } });
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: "Broker Net Assets history is temporarily unavailable." });
  });

  it("rejects malformed broker report dates and missing broker credentials", async () => {
    const h = createHarness();
    expect((await call(h, "freedom-net-assets-report", { query: "&date=2026-02-30", env: { FREEDOM_PUBLIC_KEY: "p", FREEDOM_PRIVATE_KEY: "s" } }))?.status).toBe(400);
    expect((await call(h, "freedom-net-assets-report", { query: "&date=2026-12-23", env: {} }))?.status).toBe(503);
    expect(requestTradeNet).not.toHaveBeenCalled();
  });

  it("rejects non-GET and malformed date filters on trade and cashflow history", async () => {
    const h = createHarness();
    expect((await call(h, "freedom-trades", { method: "POST" }))?.status).toBe(405);
    expect((await call(h, "freedom-trades", { query: "&fromDate=bad" }))?.status).toBe(400);
    expect((await call(h, "freedom-cashflows", { query: "&fromDate=bad" }))?.status).toBe(400);
    expect(fetchAllTradeNetCashflows).not.toHaveBeenCalled();
  });

  it("maps upstream failures from cashflow and portfolio snapshot paths to safe responses", async () => {
    vi.mocked(fetchAllTradeNetCashflows).mockRejectedValueOnce(new Error("raw broker error"));
    const h = createHarness();
    const cashflowResponse = await call(h, "freedom-cashflows");
    expect(cashflowResponse?.status).toBe(502);
    expect((await cashflowResponse?.json()).error).not.toContain("raw broker error");

    streamRoutes.diagnoseFreedomEventStream.mockRejectedValueOnce(Object.assign(new Error("session"), { status: 503 }));
    const snapshotResponse = await call(h, "freedom-portfolio-snapshot");
    expect(snapshotResponse?.status).toBe(503);
  });

  it("serves the authenticated connectivity probe without returning account data", async () => {
    vi.mocked(requestTradeNet).mockResolvedValueOnce({ private: "must not escape" });
    const h = createHarness();
    const response = await call(h, "freedom-test");
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({ ok: true, provider: "Freedom TradeNet" });
  });

  it("returns only sanitized USD positions and rejects invalid upstream snapshots", async () => {
    vi.mocked(requestTradeNet).mockResolvedValueOnce({ data: { result: { ps: { loaded: true, acc: [], pos: [] } } } });
    const h = createHarness();
    const response = await call(h, "freedom-positions");
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({ ok: true, data: { result: { ps: { loaded: true, acc: [], pos: [] } } } });

    vi.mocked(requestTradeNet).mockResolvedValueOnce({ invalid: true });
    expect((await call(h, "freedom-positions"))?.status).toBe(502);
  });

  it("persists validated broker reports and returns the canonical stored observation", async () => {
    vi.mocked(requestTradeNet).mockResolvedValueOnce({ result: { data: { report: { account: {
      net_assets: 12_345.67, net_assets_currency: "USD",
      positions_from_ts: { ps: { acc: [{ curr: "USD" }], pos: [] } }
    } } } } });
    const stub = {
      fetch: vi.fn(async request => {
        const body = await request.clone().json();
        return Response.json({
          ok: true,
          saved: false,
          observation: { ...body.observation, netAssets: 11_111.11 }
        });
      })
    };
    const h = createHarness(stub);
    const response = await call(h, "freedom-net-assets-report", {
      query: "&date=2026-12-23",
      env: { BROKER_STREAM_DO: {}, FREEDOM_PUBLIC_KEY: "public", FREEDOM_PRIVATE_KEY: "private" }
    });
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({
      ok: true,
      observation: {
        reportDate: "2026-12-23", netAssets: 11_111.11, currency: "USD",
        source: "tradenet-broker-report", reportType: "account_at_end", timePeriod: "23:59:59"
      }
    });
    expect(requestTradeNet).toHaveBeenCalledWith(expect.anything(), "getBrokerReport", {
      date_start: "2026-12-22", date_end: "2026-12-23", time_period: "23:59:59", type: "account_at_end"
    }, 30_000);
    expect(stub.fetch).toHaveBeenCalledTimes(1);
    const saveRequest = stub.fetch.mock.calls[0][0];
    expect(saveRequest.method).toBe("POST");
    expect(new URL(saveRequest.url).pathname).toBe("/internal/freedom-net-assets-observations");
    await expect(saveRequest.clone().json()).resolves.toMatchObject({
      observation: { reportDate: "2026-12-23", netAssets: 12_345.67, currency: "USD" }
    });
  });

  it("does not fetch reports when durable history storage is unavailable", async () => {
    const h = createHarness();
    const response = await call(h, "freedom-net-assets-report", {
      query: "&date=2026-12-23",
      env: { FREEDOM_PUBLIC_KEY: "public", FREEDOM_PRIVATE_KEY: "private" }
    });
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: "Broker Net Assets history storage is unavailable." });
    expect(requestTradeNet).not.toHaveBeenCalled();
  });

  it("withholds a broker report when durable persistence fails", async () => {
    vi.mocked(requestTradeNet).mockResolvedValueOnce({ result: { data: { report: { account: {
      net_assets: 12_345.67, net_assets_currency: "USD",
      positions_from_ts: { ps: { acc: [{ curr: "USD" }], pos: [] } }
    } } } } });
    const h = createHarness({
      fetch: vi.fn(async () => Response.json({ ok: false }, { status: 503 }))
    });
    const response = await call(h, "freedom-net-assets-report", {
      query: "&date=2026-12-23",
      env: { BROKER_STREAM_DO: {}, FREEDOM_PUBLIC_KEY: "public", FREEDOM_PRIVATE_KEY: "private" }
    });
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: "Broker Net Assets history is temporarily unavailable." });
  });

  it("fails closed when the durable store returns malformed JSON", async () => {
    vi.mocked(requestTradeNet).mockResolvedValueOnce({ result: { data: { report: { account: {
      net_assets: 12_345.67, net_assets_currency: "USD",
      positions_from_ts: { ps: { acc: [{ curr: "USD" }], pos: [] } }
    } } } } });
    const h = createHarness({
      fetch: vi.fn(async () => new Response("{", { status: 200 }))
    });
    const response = await call(h, "freedom-net-assets-report", {
      query: "&date=2026-12-23",
      env: { BROKER_STREAM_DO: {}, FREEDOM_PUBLIC_KEY: "public", FREEDOM_PRIVATE_KEY: "private" }
    });
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: "Broker Net Assets history is temporarily unavailable." });
  });

  it("returns safe typed status and diagnostics for failed trade, order and position reads", async () => {
    const h = createHarness();
    vi.mocked(requestTradeNet).mockRejectedValueOnce(createTradeNetSafeError(
      "api_secrets_missing", 503, {
        phase: "api_signing",
        reason: "credentials_missing",
        requestCommand: "getTradesHistory",
        privateSentinel: "must-not-escape"
      }
    ));
    const trades = await call(h, "freedom-trades", { query: "&fromDate=2026-12-01" });
    expect(trades?.status).toBe(503);
    const tradesPayload = await trades?.json();
    expect(tradesPayload).toMatchObject({
      ok: false,
      error: "Freedom API secrets are missing from this Worker environment.",
      diagnostics: {
        phase: "api_signing",
        reason: "credentials_missing",
        requestCommand: "getTradesHistory"
      }
    });
    expect(JSON.stringify(tradesPayload)).not.toContain("must-not-escape");
    expect(trades?.headers.get("Cache-Control")).toBe("no-store");

    vi.mocked(requestTradeNet).mockRejectedValueOnce(createTradeNetSafeError(
      "api_request_network_error", 502, {
        phase: "api_request",
        reason: "network_error",
        requestCommand: "getNotifyOrderJson"
      }
    ));
    const orders = await call(h, "freedom-orders");
    expect(orders?.status).toBe(502);
    expect(await orders?.json()).toMatchObject({
      ok: false,
      error: "The TradeNet API request could not reach the provider.",
      diagnostics: { phase: "api_request", reason: "network_error", requestCommand: "getNotifyOrderJson" }
    });

    vi.mocked(requestTradeNet).mockRejectedValueOnce(createTradeNetSafeError(
      "api_request_timeout", 504, {
        phase: "api_request",
        reason: "timeout",
        requestCommand: "getPositionJson"
      }
    ));
    const positions = await call(h, "freedom-positions");
    expect(positions?.status).toBe(504);
    expect(await positions?.json()).toMatchObject({
      error: "TradeNet API request timed out. Retry the request later.",
      diagnostics: { phase: "api_request", reason: "timeout", requestCommand: "getPositionJson" }
    });
  });

  it("returns sanitized read-only trade, order and cashflow responses", async () => {
    vi.mocked(requestTradeNet).mockResolvedValueOnce([{ id: "t1" }]);
    const h = createHarness();
    expect((await call(h, "freedom-trades", { query: "&fromDate=2026-12-01" }))?.status).toBe(200);

    vi.mocked(requestTradeNet).mockResolvedValueOnce([{ id: "o1", instr: "AAPL", quantity: 2 }]);
    expect((await call(h, "freedom-orders"))?.status).toBe(200);

    vi.mocked(fetchAllTradeNetCashflows).mockResolvedValueOnce([{ id: "c1" }]);
    expect((await call(h, "freedom-cashflows", { query: "&fromDate=2026-12-01" }))?.status).toBe(200);
  });

  it("returns a confirmed sanitized portfolio snapshot from the broker stream", async () => {
    streamRoutes.diagnoseFreedomEventStream.mockResolvedValueOnce({
      connectionOpened: true, userDataReceived: true, eventReceived: true,
      isDemo: false, sessionMode: "prod", phase: "event_received", handshakeStatus: 101,
      elapsedMs: 5, eventPayload: { loaded: true, acc: [], pos: [] }
    });
    const h = createHarness();
    const response = await call(h, "freedom-portfolio-snapshot");
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({ ok: true, source: "authenticated_websocket" });
  });


  it("validates scheduled broker capture inputs and session preflight", async () => {
    const h = createHarness();
    await expect(h.handlers.captureScheduledBrokerNetAssets({}, "2026-02-30")).rejects.toThrow("invalid");
    await expect(h.handlers.captureScheduledBrokerNetAssets({}, "2026-12-23")).rejects.toMatchObject({ status: 503 });

    streamRoutes.ensureFreedomTradeNetSession.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "session locked", diagnostics: { retryAfterSeconds: 90 } }), { status: 429 })
    );
    await expect(h.handlers.captureScheduledBrokerNetAssets({
      FREEDOM_PUBLIC_KEY: "public", FREEDOM_PRIVATE_KEY: "private"
    }, "2026-12-23")).rejects.toMatchObject({ status: 429, diagnostics: { retryAfterSeconds: 90 } });
    expect(requestTradeNet).not.toHaveBeenCalled();
  });

  it("captures only validated broker Net Assets and safely maps upstream failures", async () => {
    streamRoutes.ensureFreedomTradeNetSession.mockResolvedValueOnce(null);
    vi.mocked(requestTradeNet).mockResolvedValueOnce({ result: { data: { report: { account: {
      net_assets: 12_345.67, net_assets_currency: "USD",
      positions_from_ts: { ps: { acc: [{ curr: "USD" }], pos: [] } }
    } } } } });
    const h = createHarness();
    const env = { FREEDOM_PUBLIC_KEY: "public", FREEDOM_PRIVATE_KEY: "private" };
    const observation = await h.handlers.captureScheduledBrokerNetAssets(env, "2026-12-23");
    expect(observation).toMatchObject({
      reportDate: "2026-12-23", netAssets: 12_345.67, currency: "USD",
      source: "tradenet-broker-report", reportType: "account_at_end", timePeriod: "23:59:59"
    });
    expect(requestTradeNet).toHaveBeenCalledWith(env, "getBrokerReport", {
      date_start: "2026-12-22", date_end: "2026-12-23", time_period: "23:59:59", type: "account_at_end"
    }, 30_000);

    streamRoutes.ensureFreedomTradeNetSession.mockResolvedValueOnce(null);
    vi.mocked(requestTradeNet).mockRejectedValueOnce(Object.assign(new Error("raw provider detail"), { status: 429 }));
    await expect(h.handlers.captureScheduledBrokerNetAssets(env, "2026-12-23"))
      .rejects.toMatchObject({ status: 429 });
  });


  it("returns safe diagnostics for timed-out and invalid historical broker reports", async () => {
    const env = { BROKER_STREAM_DO: {}, FREEDOM_PUBLIC_KEY: "public", FREEDOM_PRIVATE_KEY: "private" };
    const h = createHarness({ fetch: vi.fn() });

    vi.mocked(requestTradeNet).mockRejectedValueOnce(createTradeNetSafeError(
      "broker_report_timeout", 504, {
        phase: "broker_report_request", reason: "timeout"
      }
    ));
    const timeoutResponse = await call(h, "freedom-net-assets-report", {
      query: "&date=2026-12-23", env
    });
    expect(timeoutResponse?.status).toBe(504);
    expect(await timeoutResponse?.json()).toMatchObject({
      error: "TradeNet broker report request timed out. Retry this report later.",
      diagnostics: { phase: "broker_report_request", reason: "timeout" }
    });

    vi.mocked(requestTradeNet).mockRejectedValueOnce(createTradeNetSafeError(
      "broker_report_invalid", 502, {
        phase: "broker_report_validation", reason: "non_usd_currency",
        privatePayload: "private-sentinel"
      }
    ));
    const invalidResponse = await call(h, "freedom-net-assets-report", {
      query: "&date=2026-12-23", env
    });
    expect(invalidResponse?.status).toBe(502);
    const payload = await invalidResponse?.json();
    expect(payload).toMatchObject({
      code: "broker_net_assets_report_unavailable",
      diagnostics: { phase: "broker_report_validation", reason: "non_usd_currency" }
    });
    expect(JSON.stringify(payload)).not.toContain("private-sentinel");
    expect(h.stub.fetch).not.toHaveBeenCalled();
  });

  it("covers the unconfirmed portfolio snapshot response without exposing its raw event", async () => {
    streamRoutes.diagnoseFreedomEventStream.mockResolvedValueOnce({
      connectionOpened: false, userDataReceived: false, eventReceived: false,
      isDemo: null, sessionMode: null, phase: "handshake_timeout",
      eventPayload: { accountSecret: "must-not-escape" }, elapsedMs: 10
    });
    const h = createHarness();
    const response = await call(h, "freedom-portfolio-snapshot");
    expect(response?.status).toBe(502);
    const payload = await response?.json();
    expect(payload.ok).toBe(false);
    expect(JSON.stringify(payload.diagnostics)).not.toContain("accountSecret");
  });

  it("maps malformed JSON from the broker history store to a safe unavailable response", async () => {
    const h = createHarness({ fetch: vi.fn(async () => new Response("{", { status: 200 })) });
    const response = await call(h, "freedom-net-assets-history", { env: { BROKER_STREAM_DO: {} } });
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: "Broker Net Assets history is temporarily unavailable." });
  });

  it("preserves a session preflight status when the response body is malformed", async () => {
    streamRoutes.ensureFreedomTradeNetSession.mockResolvedValueOnce(new Response("{", { status: 429 }));
    const h = createHarness();
    await expect(h.handlers.captureScheduledBrokerNetAssets({
      FREEDOM_PUBLIC_KEY: "public", FREEDOM_PRIVATE_KEY: "private"
    }, "2026-12-23")).rejects.toMatchObject({ status: 429, diagnostics: null });
    expect(requestTradeNet).not.toHaveBeenCalled();
  });

});
