import { describe, expect, it, vi } from "vitest";
import { createFreedomAccountRouteHandlers } from "./freedomAccountRoutes.js";
const dependencies = { getBrokerStreamStub: vi.fn(() => null) };
const streamRoutes = { ensureFreedomTradeNetSession: vi.fn(async () => null), diagnoseFreedomEventStream: vi.fn(), createTradeNetRouteError: message => new Error(message) };
describe("Freedom account routes", () => {
  it("returns null for actions outside the account route family", async () => {
    const handlers = createFreedomAccountRouteHandlers(dependencies, streamRoutes), request = new Request("https://worker.test/?action=unknown");
    await expect(handlers.handleFreedomAccountRoute(request, {}, new URL(request.url), "unknown", "", "admin", "admin-1", {})).resolves.toBeNull();
  });
  it("rejects non-GET account probes and position reads", async () => {
    const handlers = createFreedomAccountRouteHandlers(dependencies, streamRoutes);
    for (const action of ["freedom-test", "freedom-positions"]) {
      const request = new Request("https://worker.test/?action=" + action, { method: "POST" });
      const response = await handlers.handleFreedomAccountRoute(request, {}, new URL(request.url), action, "", "admin", "admin-1", {});
      expect(response.status).toBe(405);
    }
  });
});
