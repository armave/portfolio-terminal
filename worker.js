import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../worker.js";

describe("scheduled broker Net Assets capture", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("captures the latest completed New York trading day and persists the broker total", async () => {
    const observations = [];
    const internalCalls = [];
    const streamStub = {
      fetch: vi.fn(async request => {
        const url = new URL(request.url);
        const body = request.method === "POST" ? await request.clone().json() : null;
        internalCalls.push({ method: request.method, path: url.pathname, body });
        if (url.pathname === "/internal/freedom-net-assets-observations" && request.method === "GET") {
          return Response.json({ ok: true, observations });
        }
        if (url.pathname === "/internal/freedom-net-assets-observations" && request.method === "POST") {
          const { observation } = body;
          if (!observations.some(item => item.reportDate === observation.reportDate)) observations.push(observation);
          return Response.json({ ok: true, saved: observations.length > 0, observation });
        }
        if (url.pathname === "/internal/freedom-tradenet-cooldown/migration") {
          return Response.json({ ok: true, migrated: true });
        }
        if (url.pathname === "/internal/freedom-tradenet-session") {
          return Response.json({ ok: true, sid: "broker-session-sentinel-123456" });
        }
        throw new Error("Unexpected BrokerStreamDO route: " + url.pathname);
      })
    };
    const env = {
      BROKER_STREAM_DO: {
        idFromName: vi.fn(() => "broker_stream"),
        get: vi.fn(() => streamStub)
      },
      TENANT_INTERNAL_AUTH_SECRET: "phase-five-worker-internal-auth-secret-at-least-32-bytes",
      FREEDOM_PUBLIC_KEY: "public-key",
      FREEDOM_PRIVATE_KEY: "private-key",
      FREEDOM_LOGIN: "broker-login",
      FREEDOM_PASSWORD: "broker-password"
    };
    const upstreamFetch = vi.fn(async () => Response.json({
      result: {
        data: {
          report: {
            account: {
              net_assets: 12_345.67,
              net_assets_currency: "USD",
              positions_from_ts: { ps: { acc: [{ curr: "USD" }], pos: [] } }
            }
          }
        }
      }
    }));
    vi.stubGlobal("fetch", upstreamFetch);

    const pending = [];
    worker.scheduled(
      { scheduledTime: Date.parse("2026-12-24T06:15:00.000Z") },
      env,
      { waitUntil: promise => pending.push(promise) }
    );
    await Promise.all(pending);

    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      reportDate: "2026-12-23",
      netAssets: 12_345.67,
      currency: "USD",
      source: "tradenet-broker-report",
      reportType: "account_at_end",
      timePeriod: "23:59:59"
    });
    expect(upstreamFetch).toHaveBeenCalledOnce();
    const [upstreamUrl, upstreamInit] = upstreamFetch.mock.calls[0];
    expect(String(upstreamUrl)).toBe("https://tradernet.com/api/getBrokerReport");
    expect(JSON.parse(upstreamInit.body)).toEqual({
      date_start: "2026-12-22",
      date_end: "2026-12-23",
      time_period: "23:59:59",
      type: "account_at_end"
    });
    expect(internalCalls.some(call => call.path === "/internal/freedom-tradenet-cooldown/migration")).toBe(true);
    expect(internalCalls.some(call => call.path === "/internal/freedom-tradenet-session")).toBe(true);
    expect(internalCalls.some(call => call.method === "POST" && call.path === "/internal/freedom-net-assets-observations")).toBe(true);
  });

  it("skips an already persisted report date without attempting another broker session or API request", async () => {
    const observations = [{ reportDate: "2026-12-23" }];
    const streamStub = {
      fetch: vi.fn(async request => {
        expect(request.method).toBe("GET");
        return Response.json({ ok: true, observations });
      })
    };
    const upstreamFetch = vi.fn();
    vi.stubGlobal("fetch", upstreamFetch);
    const pending = [];
    worker.scheduled(
      { scheduledTime: Date.parse("2026-12-24T06:15:00.000Z") },
      {
        BROKER_STREAM_DO: {
          idFromName: vi.fn(() => "broker_stream"),
          get: vi.fn(() => streamStub)
        },
        TENANT_INTERNAL_AUTH_SECRET: "phase-five-worker-internal-auth-secret-at-least-32-bytes"
      },
      { waitUntil: promise => pending.push(promise) }
    );
    await Promise.all(pending);
    expect(streamStub.fetch).toHaveBeenCalledOnce();
    expect(upstreamFetch).not.toHaveBeenCalled();
  });
});async function runScheduledBrokerNetAssetsCapture(env, scheduledTime) {
    // The capture schedule requires the v3 persistence/session owner. Never store
    // daily broker history in the legacy v1 workspace Durable Object.
    if (!env?.BROKER_STREAM_DO) throw new Error("BROKER_STREAM_DO binding is required for scheduled broker history.");
    const brokerStub = getBrokerStreamStub(env);
    if (!brokerStub) throw new Error("Broker stream storage is unavailable.");

    const latestReportDate = getLatestCompletedBrokerReportDate(scheduledTime);
    const lookbackStart = new Date(Date.parse(latestReportDate + "T00:00:00.000Z") - 9 * 86_400_000)
        .toISOString().slice(0, 10);
    const candidateDates = listBrokerReportBusinessDates(lookbackStart, latestReportDate)
        .slice(-5)
        .reverse();
    const historyResponse = await brokerStub.fetch(new Request(
        "https://broker-stream.internal/internal/freedom-net-assets-observations"
    ));
    const historyPayload = await historyResponse.json().catch(() => null);
    if (!historyResponse.ok || historyPayload?.ok !== true || !Array.isArray(historyPayload.observations)) {
        throw new Error("Stored broker Net Assets history could not be read.");
    }

    const existingDates = new Set(historyPayload.observations
        .map(observation => observation?.reportDate)
        .filter(date => typeof date === "string"));
    const missingDates = candidateDates.filter(date => !existingDates.has(date));
    const results = [];
    for (const reportDate of missingDates.slice(0, 3)) {
        try {
            const observation = await freedomRouteHandlers.captureScheduledBrokerNetAssets(env, reportDate);
            const saveResponse = await brokerStub.fetch(new Request(
                "https://broker-stream.internal/internal/freedom-net-assets-observations",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ observation })
                }
            ));
            const savePayload = await saveResponse.json().catch(() => null);
            if (!saveResponse.ok || savePayload?.ok !== true ||
                (savePayload.saved !== true && savePayload.saved !== false)) {
                throw new Error("Broker Net Assets observation could not be persisted.");
            }
            results.push({ reportDate, saved: savePayload.saved === true, alreadyPresent: false });
        } catch (error) {
            logServerDiagnostic("error", "broker_net_assets_cron_partial_failure", error);
            break;
        }
        // Keep successive authenticated broker report requests separated to avoid
        // turning a recovery run into a burst of upstream TradeNet traffic.
        if (results.length < Math.min(3, missingDates.length)) {
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
    }
    return results.length === 1 ? results[0] : {
        reportDate: latestReportDate,
        saved: results.some(result => result.saved),
        alreadyPresent: missingDates.length === 0,
        capturedDates: results.map(result => result.reportDate)
    };
}mport { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../worker.js";

describe("scheduled broker Net Assets capture", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("captures the latest completed New York trading day and persists the broker total", async () => {
    const observations = [];
    const internalCalls = [];
    const streamStub = {
      fetch: vi.fn(async request => {
        const url = new URL(request.url);
        const body = request.method === "POST" ? await request.clone().json() : null;
        internalCalls.push({ method: request.method, path: url.pathname, body });
        if (url.pathname === "/internal/freedom-net-assets-observations" && request.method === "GET") {
          return Response.json({ ok: true, observations });
        }
        if (url.pathname === "/internal/freedom-net-assets-observations" && request.method === "POST") {
          const { observation } = body;
          if (!observations.some(item => item.reportDate === observation.reportDate)) observations.push(observation);
          return Response.json({ ok: true, saved: observations.length > 0, observation });
        }
        if (url.pathname === "/internal/freedom-tradenet-cooldown/migration") {
          return Response.json({ ok: true, migrated: true });
        }
        if (url.pathname === "/internal/freedom-tradenet-session") {
          return Response.json({ ok: true, sid: "broker-session-sentinel-123456" });
        }
        throw new Error("Unexpected BrokerStreamDO route: " + url.pathname);
      })
    };
    const env = {
      BROKER_STREAM_DO: {
        idFromName: vi.fn(() => "broker_stream"),
        get: vi.fn(() => streamStub)
      },
      TENANT_INTERNAL_AUTH_SECRET: "phase-five-worker-internal-auth-secret-at-least-32-bytes",
      FREEDOM_PUBLIC_KEY: "public-key",
      FREEDOM_PRIVATE_KEY: "private-key",
      FREEDOM_LOGIN: "broker-login",
      FREEDOM_PASSWORD: "broker-password"
    };
    const upstreamFetch = vi.fn(async () => Response.json({
      result: {
        data: {
          report: {
            account: {
              net_assets: 12_345.67,
              net_assets_currency: "USD",
              positions_from_ts: { ps: { acc: [{ curr: "USD" }], pos: [] } }
            }
          }
        }
      }
    }));
    vi.stubGlobal("fetch", upstreamFetch);

    const pending = [];
    worker.scheduled(
      { scheduledTime: Date.parse("2026-12-24T06:15:00.000Z") },
      env,
      { waitUntil: promise => pending.push(promise) }
    );
    await Promise.all(pending);

    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      reportDate: "2026-12-23",
      netAssets: 12_345.67,
      currency: "USD",
      source: "tradenet-broker-report",
      reportType: "account_at_end",
      timePeriod: "23:59:59"
    });
    expect(upstreamFetch).toHaveBeenCalledOnce();
    const [upstreamUrl, upstreamInit] = upstreamFetch.mock.calls[0];
    expect(String(upstreamUrl)).toBe("https://tradernet.com/api/getBrokerReport");
    expect(JSON.parse(upstreamInit.body)).toEqual({
      date_start: "2026-12-22",
      date_end: "2026-12-23",
      time_period: "23:59:59",
      type: "account_at_end"
    });
    expect(internalCalls.some(call => call.path === "/internal/freedom-tradenet-cooldown/migration")).toBe(true);
    expect(internalCalls.some(call => call.path === "/internal/freedom-tradenet-session")).toBe(true);
    expect(internalCalls.some(call => call.method === "POST" && call.path === "/internal/freedom-net-assets-observations")).toBe(true);
  });

  it("skips an already persisted report date without attempting another broker session or API request", async () => {
    const observations = [{ reportDate: "2026-12-23" }];
    const streamStub = {
      fetch: vi.fn(async request => {
        expect(request.method).toBe("GET");
        return Response.json({ ok: true, observations });
      })
    };
    const upstreamFetch = vi.fn();
    vi.stubGlobal("fetch", upstreamFetch);
    const pending = [];
    worker.scheduled(
      { scheduledTime: Date.parse("2026-12-24T06:15:00.000Z") },
      {
        BROKER_STREAM_DO: {
          idFromName: vi.fn(() => "broker_stream"),
          get: vi.fn(() => streamStub)
        },
        TENANT_INTERNAL_AUTH_SECRET: "phase-five-worker-internal-auth-secret-at-least-32-bytes"
      },
      { waitUntil: promise => pending.push(promise) }
    );
    await Promise.all(pending);
    expect(streamStub.fetch).toHaveBeenCalledOnce();
    expect(upstreamFetch).not.toHaveBeenCalled();
  });
});
