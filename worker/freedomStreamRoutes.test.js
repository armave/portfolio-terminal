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
});
