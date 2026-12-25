import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../worker.js";

function harness({ existingDates = [], failDate = null } = {}) {
  const observations = existingDates.map(reportDate => ({ reportDate }));
  const reportDates = [];
  const internalPaths = [];
  const stub = {
    fetch: vi.fn(async request => {
      const url = new URL(request.url);
      internalPaths.push(url.pathname);
      const body = request.method === "POST" ? await request.clone().json() : null;
      if (url.pathname.endsWith("freedom-net-assets-observations") && request.method === "GET") return Response.json({ ok: true, observations });
      if (url.pathname.endsWith("freedom-net-assets-observations") && request.method === "POST") {
        const observation = body.observation;
        if (!observations.some(row => row.reportDate === observation.reportDate)) observations.push(observation);
        return Response.json({ ok: true, saved: true, observation });
      }
      if (url.pathname.endsWith("freedom-tradenet-cooldown/migration")) return Response.json({ ok: true, migrated: true });
      if (url.pathname.endsWith("freedom-tradenet-session")) return Response.json({ ok: true, sid: "broker-session-sentinel-123456" });
      throw new Error("Unexpected route: " + url.pathname);
    })
  };
  const env = {
    BROKER_STREAM_DO: { idFromName: vi.fn(() => "broker_stream"), get: vi.fn(() => stub) },
    TENANT_INTERNAL_AUTH_SECRET: "phase-five-worker-internal-auth-secret-at-least-32-bytes",
    FREEDOM_PUBLIC_KEY: "public-key", FREEDOM_PRIVATE_KEY: "private-key",
    FREEDOM_LOGIN: "broker-login", FREEDOM_PASSWORD: "broker-password"
  };
  const upstream = vi.fn(async (url, init) => {
    const params = JSON.parse(init.body);
    reportDates.push(params.date_end);
    if (params.date_end === failDate) return Response.json({ error: "upstream failure" }, { status: 503 });
    return Response.json({ result: { data: { report: { account: {
      net_assets: 12_345.67, net_assets_currency: "USD",
      positions_from_ts: { ps: { acc: [{ curr: "USD" }], pos: [] } }
    } } } } });
  });
  return { observations, reportDates, internalPaths, stub, env, upstream };
}
async function runCron(env) {
  const pending = [];
  worker.scheduled({ scheduledTime: Date.parse("2026-12-24T06:15:00.000Z") }, env, { waitUntil: promise => pending.push(promise) });
  await Promise.all(pending);
}
describe("scheduled broker Net Assets capture", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it("captures the latest completed New York report date using the broker report", async () => {
    const h = harness({ existingDates: ["2026-12-17", "2026-12-18", "2026-12-21", "2026-12-22"] }); vi.stubGlobal("fetch", h.upstream); await runCron(h.env);
    expect(h.reportDates).toEqual(["2026-12-23"]);
    expect(h.observations.find(row => row.reportDate === "2026-12-23")).toMatchObject({ reportDate: "2026-12-23", netAssets: 12_345.67, currency: "USD", source: "tradenet-broker-report", reportType: "account_at_end", timePeriod: "23:59:59" });
    expect(h.internalPaths).toContain("/internal/freedom-tradenet-cooldown/migration");
    expect(h.internalPaths).toContain("/internal/freedom-tradenet-session");
  });
  it("catches up missing trading dates newest-first and caps capture at three per run", async () => {
    const h = harness({ existingDates: ["2026-12-18"] }); vi.stubGlobal("fetch", h.upstream); await runCron(h.env);
    expect(h.reportDates).toEqual(["2026-12-23", "2026-12-22", "2026-12-21"]);
    expect(h.observations).toHaveLength(4);
  });
  it("skips dates already present while capturing the remaining lookback dates", async () => {
    const h = harness({ existingDates: ["2026-12-22", "2026-12-23"] }); vi.stubGlobal("fetch", h.upstream); await runCron(h.env);
    expect(h.reportDates).toEqual(["2026-12-21", "2026-12-18", "2026-12-17"]);
  });
  it("preserves successful observations and stops immediately after a later upstream failure", async () => {
    const h = harness({ existingDates: ["2026-12-18"], failDate: "2026-12-22" }); vi.stubGlobal("fetch", h.upstream); await runCron(h.env);
    expect(h.reportDates).toEqual(["2026-12-23", "2026-12-22"]);
    expect(h.observations.map(row => row.reportDate)).toContain("2026-12-23");
    expect(h.observations.map(row => row.reportDate)).not.toContain("2026-12-22");
  });
  it("skips the broker entirely when all five lookback trading dates are present", async () => {
    const h = harness({ existingDates: ["2026-12-17", "2026-12-18", "2026-12-21", "2026-12-22", "2026-12-23"] }); vi.stubGlobal("fetch", h.upstream); await runCron(h.env);
    expect(h.reportDates).toEqual([]);
    expect(h.stub.fetch).toHaveBeenCalledOnce();
  });
});