import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../worker.js";

function harness({ existingDates = [], failDate = null } = {}) {
  const observations = existingDates.map(reportDate => ({ reportDate }));
  const dates = [];
  const stub = { fetch: vi.fn(async request => {
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.clone().json() : null;
    if (url.pathname.endsWith("freedom-net-assets-observations") && request.method === "GET") return Response.json({ ok: true, observations });
    if (url.pathname.endsWith("freedom-net-assets-observations") && request.method === "POST") {
      const row = body.observation;
      if (!observations.some(item => item.reportDate === row.reportDate)) observations.push(row);
      return Response.json({ ok: true, saved: true, observation: row });
    }
    if (url.pathname.endsWith("freedom-tradenet-cooldown/migration")) return Response.json({ ok: true, migrated: true });
    if (url.pathname.endsWith("freedom-tradenet-session")) return Response.json({ ok: true, sid: "broker-session-sentinel-123456" });
    throw new Error("Unexpected BrokerStreamDO route: " + url.pathname);
  }) };
  const env = {
    BROKER_STREAM_DO: { idFromName: vi.fn(() => "broker_stream"), get: vi.fn(() => stub) },
    TENANT_INTERNAL_AUTH_SECRET: "phase-five-worker-internal-auth-secret-at-least-32-bytes",
    FREEDOM_PUBLIC_KEY: "public-key", FREEDOM_PRIVATE_KEY: "private-key",
    FREEDOM_LOGIN: "broker-login", FREEDOM_PASSWORD: "broker-password"
  };
  const fetch = vi.fn(async (_url, init) => {
    const params = JSON.parse(init.body); dates.push(params.date_end);
    if (params.date_end === failDate) return Response.json({ error: "upstream failure" }, { status: 503 });
    return Response.json({ result: { data: { report: { account: { net_assets: 12345.67, net_assets_currency: "USD",
      positions_from_ts: { ps: { acc: [{ curr: "USD" }], pos: [] } } } } } } });
  });
  return { observations, dates, stub, env, fetch };
}
async function run(env) { const pending = []; worker.scheduled({ scheduledTime: Date.parse("2026-12-24T06:15:00.000Z") }, env, { waitUntil: p => pending.push(p) }); await Promise.all(pending); }

describe("scheduled broker Net Assets capture", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it("captures latest completed New York report date from broker", async () => {
    const h = harness(); vi.stubGlobal("fetch", h.fetch); await run(h.env);
    expect(h.dates).toEqual(["2026-12-23"]);
    expect(h.observations[0]).toMatchObject({ reportDate: "2026-12-23", netAssets: 12345.67, currency: "USD", source: "tradenet-broker-report", reportType: "account_at_end", timePeriod: "23:59:59" });
  });
  it("catches up in newest-first order and caps each run at three missing sessions", async () => {
    const h = harness({ existingDates: ["2026-12-18"] }); vi.stubGlobal("fetch", h.fetch); await run(h.env);
    expect(h.dates).toEqual(["2026-12-23", "2026-12-22", "2026-12-21"]);
    expect(h.observations).toHaveLength(4);
  });
  it("skips already persisted dates and only fetches missing candidates", async () => {
    const h = harness({ existingDates: ["2026-12-22", "2026-12-23"] }); vi.stubGlobal("fetch", h.fetch); await run(h.env);
    expect(h.dates).toEqual(["2026-12-21", "2026-12-18"]);
  });
  it("keeps earlier persisted dates and stops after mid-run upstream failure", async () => {
    const h = harness({ existingDates: ["2026-12-18"], failDate: "2026-12-22" }); vi.stubGlobal("fetch", h.fetch); await run(h.env);
    expect(h.dates).toEqual(["2026-12-23", "2026-12-22"]);
    expect(h.observations.map(row => row.reportDate)).toContain("2026-12-23");
    expect(h.observations.map(row => row.reportDate)).not.toContain("2026-12-22");
  });
  it("makes no broker calls when all candidate dates already exist", async () => {
    const h = harness({ existingDates: ["2026-12-17", "2026-12-18", "2026-12-21", "2026-12-22", "2026-12-23"] }); vi.stubGlobal("fetch", h.fetch); await run(h.env);
    expect(h.dates).toEqual([]); expect(h.stub.fetch).toHaveBeenCalledOnce();
  });
});
