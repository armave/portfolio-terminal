import { describe, expect, it, vi } from "vitest";
import { createFreedomStreamTicketHandlers } from "./freedomStreamTickets.js";

function createHarness({ stub = { fetch: vi.fn() }, sessionFailure = null, marketDataFailure = null } = {}) {
  const dependencies = {
    getBrokerStreamStub: vi.fn(() => stub),
    ensureBrokerStreamCooldownMigrated: vi.fn(async () => null),
    logServerDiagnostic: vi.fn()
  };
  const proxy = {
    ensureFreedomTradeNetSession: vi.fn(async () => sessionFailure),
    ensureFreedomTradeNetMarketDataAvailable: vi.fn(async () =>
      typeof marketDataFailure === "function" ? marketDataFailure() : marketDataFailure)
  };
  return { handlers: createFreedomStreamTicketHandlers(dependencies, proxy), dependencies, proxy, stub };
}

describe("Freedom stream ticket routes", () => {
  it("ignores unrelated actions", async () => {
    const h = createHarness();
    const request = new Request("https://worker.test/?action=unknown");
    await expect(h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), "unknown", "admin", "a1", {})).resolves.toBeNull();
  });

  it("fails closed when the BrokerStreamDO binding is unavailable", async () => {
    const h = createHarness({ stub: null });
    const request = new Request("https://worker.test/?action=freedom-account-stream-ticket");
    const response = await h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), "freedom-account-stream-ticket", "admin", "a1", {});
    expect(response?.status).toBe(500);
    expect(h.proxy.ensureFreedomTradeNetSession).not.toHaveBeenCalled();
  });

  it("rejects guest access to private account and Market Depth tickets", async () => {
    const h = createHarness();
    for (const action of ["freedom-account-stream-ticket", "freedom-market-depth-stream-ticket"]) {
      const request = new Request("https://worker.test/?action=" + action + (action.includes("depth") ? "&symbol=AAPL" : ""));
      const response = await h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), action, "guest", "g1", {});
      expect(response?.status).toBe(403);
    }
    expect(h.proxy.ensureFreedomTradeNetSession).not.toHaveBeenCalled();
    expect(h.stub.fetch).not.toHaveBeenCalled();
  });

  it("validates quote symbols before issuing a ticket", async () => {
    const h = createHarness();
    const request = new Request("https://worker.test/?action=freedom-quote-stream-ticket&symbols=AAPL,INVALID%20TICKER,MSFT");
    const response = await h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), "freedom-quote-stream-ticket", "guest", "g1", {});
    expect(response?.status).toBe(400);
    expect(h.proxy.ensureFreedomTradeNetSession).not.toHaveBeenCalled();
    expect(h.stub.fetch).not.toHaveBeenCalled();
  });

  it("does not issue private account tickets when the TradeNet SID preflight fails", async () => {
    const failure = new Response(JSON.stringify({ error: "session unavailable" }), { status: 503 });
    const h = createHarness({ sessionFailure: failure });
    const request = new Request("https://worker.test/?action=freedom-account-stream-ticket");
    const response = await h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), "freedom-account-stream-ticket", "admin", "a1", {});
    expect(response).toBe(failure);
    expect(h.stub.fetch).not.toHaveBeenCalled();
  });

  it("blocks quote and Market Depth ticket minting after a confirmed HMAC edge denial", async () => {
    const marketDataFailure = () => Response.json({
      ok: false,
      provider: "Freedom TradeNet",
      code: "access_forbidden",
      error: "TradeNet API-key WebSocket access is blocked by its Cloudflare edge.",
      diagnostics: { phase: "api_key_websocket_edge_denied_cooldown" }
    }, { status: 403 });
    const h = createHarness({ marketDataFailure });
    const routes = [
      ["freedom-quote-stream-ticket", "symbols=AAPL,MSFT", "guest", "guest-1"],
      ["freedom-market-depth-stream-ticket", "symbol=AAPL", "admin", "admin-1"]
    ];
    for (const [action, query, role, account] of routes) {
      const request = new Request(`https://worker.test/?action=${action}&${query}`);
      const response = await h.handlers.handleFreedomStreamTicketRoute(
        request, {}, new URL(request.url), action, role, account, {}
      );
      expect(response?.status).toBe(403);
      await expect(response?.json()).resolves.toMatchObject({
        code: "access_forbidden",
        diagnostics: { phase: "api_key_websocket_edge_denied_cooldown" }
      });
    }
    expect(h.proxy.ensureFreedomTradeNetMarketDataAvailable).toHaveBeenCalledTimes(2);
    expect(h.dependencies.ensureBrokerStreamCooldownMigrated).toHaveBeenCalledTimes(2);
    expect(h.stub.fetch).not.toHaveBeenCalled();
    expect(h.proxy.ensureFreedomTradeNetSession).not.toHaveBeenCalled();
  });

  it("rejects non-upgrade and malformed-ticket socket requests before proxy access", async () => {
    const h = createHarness();
    const wrongMethod = new Request("https://worker.test/?action=freedom-quote-socket");
    const wrongMethodResponse = await h.handlers.handleFreedomWebSocketUpgradeRoute(wrongMethod, new URL(wrongMethod.url), {}, {});
    expect(wrongMethodResponse?.status).toBe(426);
    const malformed = new Request("https://worker.test/?action=freedom-quote-socket&ticket=not-a-ticket", { headers: { Upgrade: "websocket" } });
    const malformedResponse = await h.handlers.handleFreedomWebSocketUpgradeRoute(malformed, new URL(malformed.url), {}, {});
    expect(malformedResponse?.status).toBe(401);
    expect(h.stub.fetch).not.toHaveBeenCalled();
  });

  it("issues an administrator account ticket with the requested batch protocol and no-store headers", async () => {
    const responsePayload = { ok: true, ticket: "a".repeat(64), expiresAt: 12345 };
    const stub = { fetch: vi.fn(async () => Response.json(responsePayload)) };
    const h = createHarness({ stub });
    const request = new Request("https://worker.test/?action=freedom-account-stream-ticket&batchProtocolVersion=1");
    const response = await h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), "freedom-account-stream-ticket", "admin", "admin-7", {});
    expect(response?.status).toBe(200);
    expect(h.proxy.ensureFreedomTradeNetSession).toHaveBeenCalledOnce();
    expect(response?.headers.get("Cache-Control")).toBe("no-store");
    expect(await response?.json()).toMatchObject({ ok: true, ticket: responsePayload.ticket, events: ["portfolio", "orders"] });
    const forwarded = new URL(stub.fetch.mock.calls[0][0].url);
    expect(forwarded.pathname).toBe("/internal/freedom-account-stream-ticket");
    expect(await stub.fetch.mock.calls[0][0].clone().json()).toEqual({ accountId: "admin-7", role: "admin", batchProtocolVersion: 1 });
  });

  it("normalizes and scopes a Market Depth ticket to one administrator ticker", async () => {
    const stub = { fetch: vi.fn(async () => Response.json({ ok: true, ticket: "b".repeat(64), symbol: "AAPL.US", expiresAt: 123 })) };
    const edgeDenied = Response.json({
      ok: false,
      code: "access_forbidden",
      error: "TradeNet access is forbidden.",
      diagnostics: { phase: "login_edge_denied_cooldown" }
    }, { status: 403 });
    const h = createHarness({ stub, sessionFailure: edgeDenied });
    const request = new Request("https://worker.test/?action=freedom-market-depth-stream-ticket&symbol=aapl&batchProtocolVersion=1");
    const response = await h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), "freedom-market-depth-stream-ticket", "admin", "admin-8", {});
    expect(response?.status).toBe(200);
    expect(h.proxy.ensureFreedomTradeNetSession).not.toHaveBeenCalled();
    expect(h.dependencies.ensureBrokerStreamCooldownMigrated).toHaveBeenCalledOnce();
    expect(h.proxy.ensureFreedomTradeNetMarketDataAvailable).toHaveBeenCalledOnce();
    expect(await response?.json()).toMatchObject({ ok: true, symbol: "AAPL.US", ticket: "b".repeat(64) });
    expect(await stub.fetch.mock.calls[0][0].clone().json()).toEqual({
      accountId: "admin-8", role: "admin", symbol: "AAPL.US", batchProtocolVersion: 1
    });
  });

  it("issues public quote tickets for authenticated guests with normalized deduplicated symbols", async () => {
    const stub = { fetch: vi.fn(async () => Response.json({ ok: true, ticket: "c".repeat(64), expiresAt: 456 })) };
    const edgeDenied = Response.json({
      ok: false,
      code: "access_forbidden",
      error: "TradeNet access is forbidden.",
      diagnostics: { phase: "login_edge_denied_cooldown" }
    }, { status: 403 });
    const h = createHarness({ stub, sessionFailure: edgeDenied });
    const request = new Request("https://worker.test/?action=freedom-quote-stream-ticket&symbols=AAPL,MSFT,AAPL");
    const response = await h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), "freedom-quote-stream-ticket", "guest", "guest-12", {});
    expect(response?.status).toBe(200);
    expect(h.proxy.ensureFreedomTradeNetSession).not.toHaveBeenCalled();
    expect(h.dependencies.ensureBrokerStreamCooldownMigrated).toHaveBeenCalledOnce();
    expect(h.proxy.ensureFreedomTradeNetMarketDataAvailable).toHaveBeenCalledOnce();
    expect(await response?.json()).toMatchObject({ ok: true, symbols: ["AAPL.US", "MSFT.US"] });
    expect(await stub.fetch.mock.calls[0][0].clone().json()).toMatchObject({
      accountId: "guest-12", role: "guest", symbols: ["AAPL.US", "MSFT.US"]
    });
  });

  it("preserves broker ticket failure statuses without returning arbitrary broker errors", async () => {
    const stub = { fetch: vi.fn(async () => Response.json({ ok: false, error: "TradeNet is rate limited." }, { status: 429 })) };
    const h = createHarness({ stub });
    const request = new Request("https://worker.test/?action=freedom-quote-stream-ticket&symbols=AAPL");
    const response = await h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), "freedom-quote-stream-ticket", "guest", "guest-1", {});
    expect(response?.status).toBe(429);
    expect((await response?.json()).error).toBe("TradeNet is rate limited.");
  });

  it("logs and returns a safe error when the one-use socket ticket cannot be consumed upstream", async () => {
    const stub = { fetch: vi.fn(async () => { throw new Error("private upstream detail"); }) };
    const h = createHarness({ stub });
    const ticket = "d".repeat(64);
    const request = new Request("https://worker.test/?action=freedom-quote-socket&ticket=" + ticket, { headers: { Upgrade: "websocket" } });
    const response = await h.handlers.handleFreedomWebSocketUpgradeRoute(request, new URL(request.url), {}, { "Access-Control-Allow-Origin": "https://app.test" });
    expect(response?.status).toBe(502);
    expect(response?.headers.get("Access-Control-Allow-Origin")).toBe("https://app.test");
    expect(await response?.text()).not.toContain("private upstream detail");
    expect(h.dependencies.logServerDiagnostic).toHaveBeenCalledWith("error", "tradenet_quote_stream_failed", expect.any(Error));
  });

  it("forwards rejected socket responses with CORS headers and preserves their status", async () => {
    const stub = { fetch: vi.fn(async () => new Response("ticket rejected", { status: 401, headers: { "X-Stream": "rejected" } })) };
    const h = createHarness({ stub });
    const ticket = "e".repeat(64);
    const request = new Request("https://worker.test/?action=freedom-account-socket&ticket=" + ticket, { headers: { Upgrade: "websocket" } });
    const response = await h.handlers.handleFreedomWebSocketUpgradeRoute(request, new URL(request.url), {}, { "Access-Control-Allow-Origin": "https://app.test" });
    expect(response?.status).toBe(401);
    expect(response?.headers.get("X-Stream")).toBe("rejected");
    expect(response?.headers.get("Access-Control-Allow-Origin")).toBe("https://app.test");
  });


  it("rejects missing account identity and unknown roles before creating quote tickets", async () => {
    const stub = { fetch: vi.fn() };
    const h = createHarness({ stub });
    const missingAccount = new Request("https://worker.test/?action=freedom-quote-stream-ticket&symbols=AAPL");
    const missingResponse = await h.handlers.handleFreedomStreamTicketRoute(missingAccount, {}, new URL(missingAccount.url), "freedom-quote-stream-ticket", "guest", "", {});
    expect(missingResponse?.status).toBe(401);

    const invalidRole = new Request("https://worker.test/?action=freedom-quote-stream-ticket&symbols=AAPL");
    const invalidRoleResponse = await h.handlers.handleFreedomStreamTicketRoute(invalidRole, {}, new URL(invalidRole.url), "freedom-quote-stream-ticket", "member", "member-1", {});
    expect(invalidRoleResponse?.status).toBe(401);
    expect(h.proxy.ensureFreedomTradeNetSession).not.toHaveBeenCalled();
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it("rejects missing admin account ids for account and Market Depth tickets", async () => {
    const h = createHarness();
    for (const action of ["freedom-account-stream-ticket", "freedom-market-depth-stream-ticket"]) {
      const request = new Request("https://worker.test/?action=" + action + "&symbol=AAPL");
      const response = await h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), action, "admin", "", {});
      expect(response?.status).toBe(403);
    }
    expect(h.proxy.ensureFreedomTradeNetSession).not.toHaveBeenCalled();
    expect(h.stub.fetch).not.toHaveBeenCalled();
  });

  it("validates an explicitly suffixed Market Depth symbol and rejects an empty one", async () => {
    const stub = { fetch: vi.fn(async () => Response.json({ ok: true, ticket: "f".repeat(64), symbol: "AAPL.US" })) };
    const h = createHarness({ stub });
    const valid = new Request("https://worker.test/?action=freedom-market-depth-stream-ticket&symbol=AAPL.US");
    const response = await h.handlers.handleFreedomStreamTicketRoute(valid, {}, new URL(valid.url), "freedom-market-depth-stream-ticket", "admin", "admin-9", {});
    expect(response?.status).toBe(200);
    expect(await stub.fetch.mock.calls[0][0].clone().json()).toMatchObject({ symbol: "AAPL.US" });

    const empty = new Request("https://worker.test/?action=freedom-market-depth-stream-ticket");
    const emptyResponse = await h.handlers.handleFreedomStreamTicketRoute(empty, {}, new URL(empty.url), "freedom-market-depth-stream-ticket", "admin", "admin-9", {});
    expect(emptyResponse?.status).toBe(400);
  });

  it("maps malformed and incomplete account/depth ticket payloads to safe fallback errors", async () => {
    const malformedStub = { fetch: vi.fn(async () => new Response("{", { status: 502 })) };
    const malformed = createHarness({ stub: malformedStub });
    for (const action of ["freedom-account-stream-ticket", "freedom-market-depth-stream-ticket"]) {
      const request = new Request("https://worker.test/?action=" + action + "&symbol=AAPL");
      const response = await malformed.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), action, "admin", "admin-1", {});
      expect(response?.status).toBe(502);
    }

    const incompleteStub = { fetch: vi.fn(async () => Response.json({ ok: true, ticket: "a".repeat(64) })) };
    const incomplete = createHarness({ stub: incompleteStub });
    const depthRequest = new Request("https://worker.test/?action=freedom-market-depth-stream-ticket&symbol=AAPL");
    const depthResponse = await incomplete.handlers.handleFreedomStreamTicketRoute(depthRequest, {}, new URL(depthRequest.url), "freedom-market-depth-stream-ticket", "admin", "admin-1", {});
    expect(depthResponse?.status).toBe(502);
    expect((await depthResponse?.json()).error).toBe("Could not create a Market Depth stream ticket.");

    const missingTicketStub = { fetch: vi.fn(async () => Response.json({ ok: true })) };
    const missingTicket = createHarness({ stub: missingTicketStub });
    const accountRequest = new Request("https://worker.test/?action=freedom-account-stream-ticket");
    const accountResponse = await missingTicket.handlers.handleFreedomStreamTicketRoute(accountRequest, {}, new URL(accountRequest.url), "freedom-account-stream-ticket", "admin", "admin-1", {});
    expect(accountResponse?.status).toBe(502);
    expect((await accountResponse?.json()).error).toBe("Could not create an account stream ticket.");
  });

  it("returns the original successful WebSocket upgrade response without buffering it", async () => {
    const socket = { marker: "one-use-upstream-websocket" };
    const upgradeResponse = { status: 101, webSocket: socket };
    const stub = { fetch: vi.fn(async () => upgradeResponse) };
    const h = createHarness({ stub });
    const request = new Request("https://worker.test/?action=freedom-market-depth-socket&ticket=" + "f".repeat(64), {
      headers: { Upgrade: "websocket" }
    });
    const response = await h.handlers.handleFreedomWebSocketUpgradeRoute(request, new URL(request.url), {}, {});
    expect(response).toBe(upgradeResponse);
    expect(response.webSocket).toBe(socket);
  });

});
