import { describe, expect, it, vi } from "vitest";
import { createFreedomMarketDataRouteHandlers } from "./freedomMarketDataRoutes.js";
const dependencies = { getPortfolioStateStub: vi.fn(() => null), withProviderCache: vi.fn(async (_provider, _key, fetcher) => fetcher()), fetchWithTimeout: vi.fn(async () => new Response("{}")), logServerDiagnostic: vi.fn() };
const streamRoutes = { diagnoseFreedomEventStream: vi.fn(), invalidateFreedomDiagnosticSession: vi.fn(async () => {}) };
describe("Freedom market-data routes", () => {
  it("returns null for an action outside its route family", async () => {
    const handlers = createFreedomMarketDataRouteHandlers(dependencies, streamRoutes), request = new Request("https://worker.test/?action=unknown");
    await expect(handlers.handleFreedomMarketDataRoute(request, {}, new URL(request.url), "unknown", "", "admin", "admin-1", {})).resolves.toBeNull();
  });
  it("validates historical FX selectors before broker credential checks", async () => {
    const handlers = createFreedomMarketDataRouteHandlers(dependencies, streamRoutes), request = new Request("https://worker.test/?action=freedom-fx-rates");
    const response = await handlers.handleFreedomMarketDataRoute(request, {}, new URL(request.url), "freedom-fx-rates", "", "admin", "admin-1", {});
    expect(response.status).toBe(400);
  });
  it("accepts the additive freedom-hloc alias while validating its bounded range", async () => {
    const handlers = createFreedomMarketDataRouteHandlers(dependencies, streamRoutes);
    const url = new URL("https://worker.test/?action=freedom-hloc&startAt=bad&endAt=bad");
    const response = await handlers.handleFreedomMarketDataRoute(new Request(url), { FREEDOM_PUBLIC_KEY: "public", FREEDOM_PRIVATE_KEY: "private" }, url, "freedom-hloc", "AAPL.US", "admin", "admin-1", {});
    expect(response.status).toBe(400);
  });
});
