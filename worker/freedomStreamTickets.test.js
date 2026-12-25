import { describe, expect, it, vi } from "vitest";
import { createFreedomStreamTicketHandlers } from "./freedomStreamTickets.js";

function createHarness({ stub = { fetch: vi.fn() }, sessionFailure = null } = {}) {
  const dependencies = {
    getBrokerStreamStub: vi.fn(() => stub),
    logServerDiagnostic: vi.fn()
  };
  const proxy = { ensureFreedomTradeNetSession: vi.fn(async () => sessionFailure) };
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
    expect(h.stub.fetch).not.toHaveBeenCalled();
  });

  it("validates quote symbols before issuing a ticket", async () => {
    const h = createHarness();
    const request = new Request("https://worker.test/?action=freedom-quote-stream-ticket&symbols=AAPL,INVALID%20TICKER,MSFT");
    const response = await h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), "freedom-quote-stream-ticket", "guest", "g1", {});
    expect(response?.status).toBe(400);
    expect(h.stub.fetch).not.toHaveBeenCalled();
  });

  it("does not issue tickets when the TradeNet session preflight fails", async () => {
    const failure = new Response(JSON.stringify({ error: "session unavailable" }), { status: 503 });
    const h = createHarness({ sessionFailure: failure });
    const request = new Request("https://worker.test/?action=freedom-account-stream-ticket");
    const response = await h.handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), "freedom-account-stream-ticket", "admin", "a1", {});
    expect(response).toBe(failure);
    expect(h.stub.fetch).not.toHaveBeenCalled();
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
});
