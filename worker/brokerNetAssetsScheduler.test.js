import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../worker.js";

function createHarness({ existingDates = [], failingReportDate = null } = {}) {
  const observations = existingDates.map(reportDate => ({ reportDate }));
  const reportDatesRequested = [];
  const streamStub = {
    fetch: vi.fn(async request => {
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.clone().json() : null;
      if (url.pathname === "/internal/freedom-net-assets-observations" && request.method === "GET") {
        return Response.json({ ok: true, observations });
      }
      if (url.pathname === "/internal/freedom-net-assets-observations" && request.method === "POST") {
        const observation = body.observation;
        if (!observations.some(item => item.reportDate === observation.reportDate)) observations.push(observation);
        return Response.json({ ok: true, saved: true, observation });
      }
      if (url.pathname === "/internal/freedom-tradenet-cooldown/migration") return Response.json({ ok: true, migrated: true });
      if (url.pathname === "/internal/freedom-tradenet-session") return Response.json({ ok: true, sid: "broker-session-sentinel-123456" });
      throw new Error("Unexpected BrokerStreamDO route: " + url.pathname);
    })
  };
  const env = {
    BROKER_STREAM_DO: { idFromName: vi.fn(() => "broker_stream"), get: vi.fn(() => streamStub) },
    TENANT_INTERNAL_AUTH_SECRET: "phase-five-worker-internal-auth-secret-at-least-32-bytes",
    FREEDOM_PUBLIC_KEY: "public-key",
    FREEDOM_PRIVATE_KEY: "private-key",
    FREEDOM_LOGIN: "broker-login",
    FREEDOM_PASSWORD: "broker-password"
  };
  const upstreamFetch = vi.fn(async (url, init) => {
    const params = JSON.parse(init.body);
    const reportDate = params.date_end;
    reportDatesRequested.push(reportDate);
    if (reportDate === failingReportDate) return Response.json({ error: "upstream failure" }, { status: 503 });
    return Response.json({ result: { data: { report: { account: {
      net_assets: 12_345.67,
      net_assets_currency: "USD",
      positions_from_ts: { ps: { acc: [{ curr: "USD" }], pos: [] } }
    } } } } });
  });
  return { observations, reportDatesRequested, streamStub, env, upstreamFetch };
}

async function runCron(env, scheduledTime = Date.parse("2026-12-24T06:15:00.000Z")) {
  const pending = [];
  worker.scheduled({ scheduledTime }, env, { waitUntil: promise => pending.push(promise) });
  await Promise.all(pending);
}

describe("scheduled broker Net Assets capture", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("captures the latest completed report date from the New York trading calendar", async () => {
    const harness = createHarness();
    vi.stubGlobal("fetch", harness.upstreamFetch);
    await runCron(harness.env);
    expect(harness.observations).toHaveLength(1);
    expect(harness.observations[0]).toMatchObject({
      reportDate: "2026-12-23", netAssets: 12_345.67, currency: "USD",
      source: "tradenet-broker-report", reportType: "account_at_end", timePeriod: "23:59:59"
    });
    expect(harness.reportDatesRequested).toEqual(["2026-12-23"]);
  });

  it("catches up missing dates newest-first, up to three per cron run", async () => {
    const harness = createHarness({ existingDates: ["2026-12-18"] });
    vi.stubGlobal("fetch", harness.upstreamFetch);
    await runCron(harness.env);
    expect(harness.reportDatesRequested).toEqual(["2026-12-23", "2026-12-22", "2026-12-21"]);
    expect(harness.observations.map(item => item.reportDate)).toContain("2026-12-21");
    expect(harness.observations).toHaveLength(4);
  });

  it("skips dates already persisted and does not refetch them", async () => {
    const harness = createHarness({ existingDates: ["2026-12-22", "2026-12-23"] });
    vi.stubGlobal("fetch", harness.upstreamFetch);
    await runCron(harness.env);
    expect(harness.reportDatesRequested).toEqual(["2026-12-21", "2026-12-18"]);
  });

  it("keeps successful earlier observations and stops after a mid-run upstream failure", async () => {
    const harness = createHarness({ existingDates: ["2026-12-18"], failingReportDate: "2026-12-22" });
    vi.stubGlobal("fetch", harness.upstreamFetch);
    await runCron(harness.env);
    expect(harness.reportDatesRequested).toEqual(["2026-12-23", "2026-12-22"]);
    expect(harness.observations.map(item => item.reportDate)).toContain("2026-12-23");
    expect(harness.observations.map(item => item.reportDate)).not.toContain("2026-12-22");
  });

  it("does not start a broker session when the five-day lookback is already complete", async () => {
    const harness = createHarness({ existingDates: ["2026-12-17", "2026-12-18", "2026-12-21", "2026-12-22", "2026-12-23"] });
    vi.stubGlobal("fetch", harness.upstreamFetch);
    await runCron(harness.env);
    expect(harness.reportDatesRequested).toEqual([]);
    expect(harness.streamStub.fetch).toHaveBeenCalledOnce();
  });
});
