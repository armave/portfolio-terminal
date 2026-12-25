import { describe, expect, it, vi } from "vitest";
import { createFreedomStreamRouteHandlers } from "./freedomStreamRoutes.js";
const dependencies = () => ({ getBrokerStreamStub: vi.fn(() => null), ensureBrokerStreamCooldownMigrated: vi.fn(async () => null), fetchWithTimeout: vi.fn(async () => new Response("{}")), logServerDiagnostic: vi.fn() });
describe("Freedom stream routes", () => {
  it("returns null for actions outside its route families", async () => {
    const handlers = createFreedomStreamRouteHandlers(dependencies());
    const request = new Request("https://worker.test/?action=unknown");
    await expect(handlers.handleFreedomStreamRoute(request, {}, new URL(request.url), "unknown", "", "admin", "admin-1", {})).resolves.toBeNull();
    await expect(handlers.handleFreedomStreamTicketRoute(request, {}, new URL(request.url), "unknown", "admin", "admin-1", {})).resolves.toBeNull();
    await expect(handlers.handleFreedomWebSocketUpgradeRoute(request, new URL(request.url), {}, {})).resolves.toBeNull();
  });
  it("rejects non-GET orders-stream diagnostics before provider access", async () => {
    const deps = dependencies(), handlers = createFreedomStreamRouteHandlers(deps);
    const request = new Request("https://worker.test/?action=freedom-orders-stream", { method: "POST" });
    const response = await handlers.handleFreedomStreamRoute(request, {}, new URL(request.url), "freedom-orders-stream", "", "admin", "admin-1", {});
    expect(response.status).toBe(405);
    expect(deps.getBrokerStreamStub).not.toHaveBeenCalled();
  });
  it("validates event-stream subscriptions before opening a broker session", async () => {
    const deps = dependencies(), handlers = createFreedomStreamRouteHandlers(deps);
    const request = new Request("https://worker.test/?action=freedom-event-stream&event=raw");
    const response = await handlers.handleFreedomStreamRoute(request, {}, new URL(request.url), "freedom-event-stream", "", "admin", "admin-1", {});
    expect(response.status).toBe(400);
    expect(deps.getBrokerStreamStub).not.toHaveBeenCalled();
  });

  it("rejects invalid Market Depth and quote symbols before opening a session", async () => {
    const handlers = createFreedomStreamRouteHandlers(dependencies());
    const invalidDepth = new Request("https://worker.test/?action=freedom-market-depth&symbol=AAPL,MSFT");
    const depthResponse = await handlers.handleFreedomStreamRoute(invalidDepth, {}, new URL(invalidDepth.url), "freedom-market-depth", "", "admin", "admin-1", {});
    expect(depthResponse?.status).toBe(400);
    const invalidQuote = new Request("https://worker.test/?action=freedom-quote-stream");
    const quoteResponse = await handlers.handleFreedomStreamRoute(invalidQuote, {}, new URL(invalidQuote.url), "freedom-quote-stream", ",", "admin", "admin-1", {});
    expect(quoteResponse?.status).toBe(400);
  });

  it("keeps Market Depth administrator-only and validates a single ticker", async () => {
    const handlers = createFreedomStreamRouteHandlers(dependencies());
    const guestRequest = new Request("https://worker.test/?action=freedom-market-depth&symbol=AAPL");
    const guestResponse = await handlers.handleFreedomStreamRoute(guestRequest, {}, new URL(guestRequest.url), "freedom-market-depth", "", "guest", "guest-1", {});
    expect(guestResponse?.status).toBe(403);
    const invalidRequest = new Request("https://worker.test/?action=freedom-market-depth&symbol=bad%20ticker");
    const invalidResponse = await handlers.handleFreedomStreamRoute(invalidRequest, {}, new URL(invalidRequest.url), "freedom-market-depth", "", "admin", "admin-1", {});
    expect(invalidResponse?.status).toBe(400);
  });

  it("returns safe diagnostic responses when the upstream session is unavailable", async () => {
    const handlers = createFreedomStreamRouteHandlers(dependencies());
    const env = { ENVIRONMENT: "production" };
    const orders = new Request("https://worker.test/?action=freedom-orders-stream");
    const ordersResponse = await handlers.handleFreedomStreamRoute(orders, env, new URL(orders.url), "freedom-orders-stream", "", "admin", "admin-1", {});
    expect(ordersResponse?.status).toBe(200);
    expect((await ordersResponse?.json()).ok).toBe(false);

    const event = new Request("https://worker.test/?action=freedom-event-stream&event=portfolio");
    const eventResponse = await handlers.handleFreedomStreamRoute(event, env, new URL(event.url), "freedom-event-stream", "", "guest", "guest-1", {});
    expect(eventResponse?.status).toBe(200);
    expect((await eventResponse?.json()).ok).toBe(false);

    const quote = new Request("https://worker.test/?action=freedom-quote-stream");
    const quoteResponse = await handlers.handleFreedomStreamRoute(quote, env, new URL(quote.url), "freedom-quote-stream", "AAPL", "admin", "admin-1", {});
    expect(quoteResponse?.status).toBe(502);
  });

});
