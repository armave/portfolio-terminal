import { describe, expect, it, vi } from "vitest";
import { handleStateAndDirectoryRoute } from "./stateRoutes.js";

function request(method = "GET", body = undefined) {
  return new Request("https://worker.test/api/state", {
    method,
    ...(body === undefined ? {} : { body }),
    headers: body === undefined ? {} : { "Content-Type": "application/json" }
  });
}

describe("shared state and directory route", () => {
  it("leaves unrelated routes untouched", async () => {
    const getPortfolioStateStub = vi.fn();
    const req = request();
    await expect(handleStateAndDirectoryRoute(req, { PORTFOLIO_STATE_DO: {} }, "/api/other", null, {}, { getPortfolioStateStub })).resolves.toBeNull();
    expect(getPortfolioStateStub).not.toHaveBeenCalled();
  });

  it("fails closed when the state Durable Object binding is missing", async () => {
    const response = await handleStateAndDirectoryRoute(request(), {}, "/api/state", null, { "Access-Control-Allow-Origin": "https://app.test" }, { getPortfolioStateStub: vi.fn() });
    expect(response?.status).toBe(500);
    expect(await response?.json()).toEqual({ error: "PORTFOLIO_STATE_DO binding is missing." });
  });

  it("preserves unavailable-service status and disables caching", async () => {
    const response = await handleStateAndDirectoryRoute(request(), { PORTFOLIO_STATE_DO: {} }, "/api/state", null, {}, { getPortfolioStateStub: vi.fn(() => null) });
    expect(response?.status).toBe(503);
    expect(response?.headers.get("Cache-Control")).toBe("no-store");
  });

  it("forwards POST bodies and preserves revision headers while enforcing no-store", async () => {
    const stubFetch = vi.fn(async forwarded => {
      expect(forwarded.method).toBe("POST");
      expect(await forwarded.text()).toBe('{"snapshot":{"positions":[]}}');
      return new Response('{"ok":true}', { status: 200, headers: { ETag: '"rev-7"', "Cache-Control": "public, max-age=60" } });
    });
    const getPortfolioStateStub = vi.fn(() => ({ fetch: stubFetch }));
    const response = await handleStateAndDirectoryRoute(
      request("POST", '{"snapshot":{"positions":[]}}'),
      { PORTFOLIO_STATE_DO: { idFromName: vi.fn(), get: vi.fn() } },
      "/api/state",
      null,
      { "Access-Control-Allow-Origin": "https://app.test" },
      { getPortfolioStateStub }
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("ETag")).toBe('"rev-7"');
    expect(response?.headers.get("Cache-Control")).toBe("no-store");
    expect(response?.headers.get("Access-Control-Allow-Origin")).toBe("https://app.test");
    expect(await response?.json()).toEqual({ ok: true });
  });

  it("forwards tenant-directory and explicit history dispatches", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    const dependencies = { getPortfolioStateStub: vi.fn(() => ({ fetch })) };
    for (const [pathname, action] of [["/api/tenants/a1", null], ["/api/history", null], ["/unused", "state"]]) {
      const req = new Request("https://worker.test" + pathname);
      const response = await handleStateAndDirectoryRoute(req, { PORTFOLIO_STATE_DO: {} }, pathname, action, {}, dependencies);
      expect(response?.status).toBe(200);
    }
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("propagates Durable Object error responses without changing their status", async () => {
    const getPortfolioStateStub = vi.fn(() => ({ fetch: vi.fn(async () => new Response("denied", { status: 403 })) }));
    const response = await handleStateAndDirectoryRoute(request(), { PORTFOLIO_STATE_DO: {} }, "/api/state", null, {}, { getPortfolioStateStub });
    expect(response?.status).toBe(403);
    expect(response?.headers.get("Cache-Control")).toBe("no-store");
  });
});
