import { afterEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { BrokerStreamDO } from "./brokerStreamStore.js";
import {
  FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY,
  FREEDOM_TRADENET_API_KEY_EDGE_DENIAL_KEY
} from "./freedomSocketBroker.js";
import { TRADE_NET_UPSTREAM_TIMEOUT_MS } from "../src/services/tradeNetTimeouts.js";
import { TRADE_NET_USER_AGENT } from "./tradenetHttp.js";
import {
  isTradeNetProductionSessionForLogin,
  openTradeNetApiKeyWebSocket,
  openTradeNetWebSocket
} from "./tradenetWs.js";
import { fetchFreedomTradeNetWebSocket } from "./freedomMarketDepthTransport.js";

const INTERNAL_AUTH_SECRET = "broker-stream-internal-test-secret-at-least-32-bytes";

describe("TradeNet WebSocket request identity and userData validation", () => {
  it("sends the descriptive User-Agent on all three WebSocket upgrade helpers", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const upstream = { status: 101, webSocket: {} };
    const fetchMock = vi.fn(async () => upstream);
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;

    await openTradeNetWebSocket("sid-fixture", signal);
    await openTradeNetApiKeyWebSocket("fixture-public-key", "fixture-private-key", signal);
    await fetchFreedomTradeNetWebSocket("https://wss.tradernet.com/", fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const calls = fetchMock.mock.calls;
    for (const [requestUrl, requestInit] of calls) {
      const headers = new Headers(requestInit?.headers);
      expect(headers.get("Upgrade")).toBe("websocket");
      expect(headers.get("User-Agent")).toBe(TRADE_NET_USER_AGENT);
    }

    const sidUrl = new URL(calls[0][0]);
    expect(sidUrl.searchParams.get("SID")).toBe("sid-fixture");

    const apiKeyUrl = new URL(calls[1][0]);
    expect(apiKeyUrl.searchParams.get("X-NtApi-PublicKey")).toBe("fixture-public-key");
    expect(apiKeyUrl.searchParams.get("X-NtApi-Sig")).toMatch(/^[a-f0-9]{64}$/);
    expect(apiKeyUrl.searchParams.get("X-NtApi-Timestamp")).toMatch(/^\d+$/);
    expect(apiKeyUrl.searchParams.has("SID")).toBe(false);
    expect(apiKeyUrl.toString()).not.toContain("fixture-private-key");
    const apiKeyHeaders = new Headers(calls[1][1]?.headers);
    expect(apiKeyHeaders.has("X-NtApi-PublicKey")).toBe(false);
    expect(apiKeyHeaders.has("X-NtApi-Sig")).toBe(false);
    expect(apiKeyHeaders.has("X-NtApi-Timestamp")).toBe(false);

    expect(calls[2][0]).toBe("https://wss.tradernet.com/");
  });

  it("accepts omitted isDemo only for matching production login frames", () => {
    const base = { mode: "prod", real: true, authLogin: "Broker@Example.com" };
    expect(isTradeNetProductionSessionForLogin(
      { ...base, isDemo: false }, "broker@example.com"
    )).toBe(true);
    expect(isTradeNetProductionSessionForLogin(base, "broker@example.com")).toBe(true);
    expect(isTradeNetProductionSessionForLogin(
      { ...base, isDemo: true }, "broker@example.com"
    )).toBe(false);
    expect(isTradeNetProductionSessionForLogin(
      { ...base, isDemo: "false" }, "broker@example.com"
    )).toBe(false);
    expect(isTradeNetProductionSessionForLogin(
      { ...base, authLogin: "another@example.com" }, "broker@example.com"
    )).toBe(false);
    expect(isTradeNetProductionSessionForLogin(
      { ...base, mode: "demo" }, "broker@example.com"
    )).toBe(false);
    expect(isTradeNetProductionSessionForLogin(
      { ...base, real: false }, "broker@example.com"
    )).toBe(false);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

class MemoryStorage {
  values = new Map();

  async get(key) {
    return this.values.get(key);
  }

  async put(key, value) {
    this.values.set(key, value);
  }

  async delete(key) {
    return this.values.delete(key);
  }

  async transaction(callback) {
    const working = new Map(this.values);
    const result = await callback({
      get: async key => working.get(key),
      put: async (key, value) => { working.set(key, value); },
      delete: async key => working.delete(key)
    });
    this.values = working;
    return result;
  }
}

async function signRequest(request) {
  const url = new URL(request.url);
  const body = await request.clone().arrayBuffer();
  const digest = await webcrypto.subtle.digest("SHA-256", body);
  const hex = value => Array.from(
    new Uint8Array(value),
    byte => byte.toString(16).padStart(2, "0")
  ).join("");
  const timestamp = Date.now();
  const nonce = webcrypto.randomUUID().replaceAll("-", "");
  const canonical = [
    request.method.toUpperCase(),
    url.pathname,
    url.search,
    hex(digest),
    String(timestamp),
    nonce
  ].join("\n");
  const key = await webcrypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(INTERNAL_AUTH_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await webcrypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(canonical)
  );
  const headers = new Headers(request.headers);
  headers.set("X-Portfolio-State-Timestamp", String(timestamp));
  headers.set("X-Portfolio-State-Nonce", nonce);
  headers.set("X-Portfolio-State-Assertion", hex(signature));
  return new Request(request, { headers });
}

function createBrokerStreamDO() {
  const storage = new MemoryStorage();
  const ctx = {
    storage,
    getWebSockets: () => [],
    acceptWebSocket: vi.fn()
  };
  const env = { TENANT_INTERNAL_AUTH_SECRET: INTERNAL_AUTH_SECRET };
  return { storage, durableObject: new BrokerStreamDO(ctx, env) };
}

async function call(broker, path, body, method = body === undefined ? "GET" : "POST") {
  const request = new Request("https://broker-stream.internal" + path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return broker.fetch(await signRequest(request));
}

describe("BrokerStreamDO remembered TradeNet SID cache", () => {
  it("reuses rememberMe sessions in memory until the renewal safety window expires", async () => {
    vi.useFakeTimers();
    try {
      const { storage, durableObject } = createBrokerStreamDO();
      const login = vi.fn()
        .mockResolvedValueOnce("first-remembered-sid")
        .mockResolvedValueOnce("renewed-remembered-sid");
      durableObject.requestFreedomTradeNetSession = login;
      durableObject.requestFreedomTradeNetSidInfo = vi.fn(async () => ({ sid: null, userId: null }));

      await expect(durableObject.getFreedomTradeNetSession()).resolves.toBe("first-remembered-sid");
      await vi.advanceTimersByTimeAsync(13 * 24 * 60 * 60 * 1000 - 1);
      await expect(durableObject.getFreedomTradeNetSession()).resolves.toBe("first-remembered-sid");
      expect(login).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      await expect(durableObject.getFreedomTradeNetSession()).resolves.toBe("renewed-remembered-sid");
      expect(login).toHaveBeenCalledTimes(2);
      // Session identifiers remain in memory; they are not Durable Object records.
      expect(storage.values.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("only invalidates the SID that is still the current cached session", () => {
    const { durableObject } = createBrokerStreamDO();
    durableObject.freedomTradeNetSession = {
      sid: "current-remembered-sid",
      expiresAt: Date.now() + 60_000
    };

    expect(durableObject.invalidateFreedomTradeNetSession("stale-sid")).toBe(false);
    expect(durableObject.freedomTradeNetSession?.sid).toBe("current-remembered-sid");
    expect(durableObject.invalidateFreedomTradeNetSession("current-remembered-sid")).toBe(true);
    expect(durableObject.freedomTradeNetSession).toBeNull();
  });

  it("recovers an active SID through API-key HMAC before password login, even with an old login cooldown", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    storage.values.set(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY, {
      kind: "login_edge_denied",
      until: null
    });
    const sidInfo = vi.fn().mockResolvedValue({
      sid: "recovered-active-session-sid",
      userId: 123456
    });
    const passwordLogin = vi.fn();
    durableObject.requestFreedomTradeNetSidInfo = sidInfo;
    durableObject.requestFreedomTradeNetSession = passwordLogin;

    await expect(durableObject.getFreedomTradeNetSession()).resolves.toBe("recovered-active-session-sid");
    expect(sidInfo).toHaveBeenCalledOnce();
    expect(passwordLogin).not.toHaveBeenCalled();
    // Recovery must not clear password-login or ambiguous legacy cooldown state.
    expect(storage.values.get(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY)).toEqual({
      kind: "login_edge_denied",
      until: null
    });
    expect(durableObject.freedomTradeNetSession?.sid).toBe("recovered-active-session-sid");
  });

  it("creates a password session only after getSidInfo explicitly reports no active SID", async () => {
    const { durableObject } = createBrokerStreamDO();
    const sidInfo = vi.fn().mockResolvedValue({ sid: null, userId: null });
    const passwordLogin = vi.fn().mockResolvedValue("new-password-session-sid");
    durableObject.requestFreedomTradeNetSidInfo = sidInfo;
    durableObject.requestFreedomTradeNetSession = passwordLogin;

    await expect(durableObject.getFreedomTradeNetSession()).resolves.toBe("new-password-session-sid");
    expect(sidInfo).toHaveBeenCalledOnce();
    expect(passwordLogin).toHaveBeenCalledOnce();
  });

  it("does not fall back to password login when the API-key SID lookup fails", async () => {
    const { durableObject } = createBrokerStreamDO();
    const sidInfo = vi.fn().mockRejectedValue(Object.assign(new Error("HMAC lookup rejected"), {
      status: 403,
      code: "access_forbidden",
      diagnostics: { phase: "api_response", requestCommand: "getSidInfo" }
    }));
    const passwordLogin = vi.fn();
    durableObject.requestFreedomTradeNetSidInfo = sidInfo;
    durableObject.requestFreedomTradeNetSession = passwordLogin;

    await expect(durableObject.getFreedomTradeNetSession()).rejects.toMatchObject({
      status: 403,
      code: "access_forbidden"
    });
    expect(sidInfo).toHaveBeenCalledOnce();
    expect(passwordLogin).not.toHaveBeenCalled();
  });

  it("preserves the legacy password-only session path when no API-key pair is configured", async () => {
    const { durableObject } = createBrokerStreamDO();
    const passwordLogin = vi.fn().mockResolvedValue("legacy-password-session-sid");
    durableObject.requestFreedomTradeNetSession = passwordLogin;

    await expect(durableObject.getFreedomTradeNetSession()).resolves.toBe("legacy-password-session-sid");
    expect(passwordLogin).toHaveBeenCalledOnce();
  });

  it("fails closed on a partially configured API-key pair instead of password-login fallback", async () => {
    const { durableObject } = createBrokerStreamDO();
    durableObject.env.FREEDOM_PUBLIC_KEY = "configured-public-key";
    const passwordLogin = vi.fn();
    durableObject.requestFreedomTradeNetSession = passwordLogin;

    await expect(durableObject.getFreedomTradeNetSession()).rejects.toMatchObject({
      code: "api_secrets_missing",
      status: 503,
      diagnostics: { phase: "api_signing", reason: "credentials_missing", requestCommand: "getSidInfo" }
    });
    expect(passwordLogin).not.toHaveBeenCalled();
  });

  it("refreshes recovered SIDs after 15 minutes because getSidInfo exposes no expiry", async () => {
    vi.useFakeTimers();
    try {
      const { durableObject } = createBrokerStreamDO();
      const sidInfo = vi.fn()
        .mockResolvedValueOnce({ sid: "first-recovered-session-sid", userId: 123456 })
        .mockResolvedValueOnce({ sid: "second-recovered-session-sid", userId: 123456 });
      const passwordLogin = vi.fn();
      durableObject.requestFreedomTradeNetSidInfo = sidInfo;
      durableObject.requestFreedomTradeNetSession = passwordLogin;

      await expect(durableObject.getFreedomTradeNetSession()).resolves.toBe("first-recovered-session-sid");
      await vi.advanceTimersByTimeAsync(15 * 60 * 1_000 - 1);
      await expect(durableObject.getFreedomTradeNetSession()).resolves.toBe("first-recovered-session-sid");
      expect(sidInfo).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      await expect(durableObject.getFreedomTradeNetSession()).resolves.toBe("second-recovered-session-sid");
      expect(sidInfo).toHaveBeenCalledTimes(2);
      expect(passwordLogin).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

});

describe("BrokerStreamDO cooldown migration boundary", () => {
  it("rejects non-POST migration methods and missing or malformed payloads", async () => {
    const { durableObject } = createBrokerStreamDO();

    const unsupportedMethod = await call(
      durableObject,
      "/internal/freedom-tradenet-cooldown/migration",
      { cooldown: null },
      "PUT"
    );
    expect(unsupportedMethod.status).toBe(405);

    const missingCooldown = await call(
      durableObject,
      "/internal/freedom-tradenet-cooldown/migration",
      { unexpected: true }
    );
    expect(missingCooldown.status).toBe(400);

    const malformedJson = new Request(
      "https://broker-stream.internal/internal/freedom-tradenet-cooldown/migration",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" }
    );
    const malformedResponse = await durableObject.fetch(await signRequest(malformedJson));
    expect(malformedResponse.status).toBe(400);

    const nonObjectCooldown = await call(
      durableObject,
      "/internal/freedom-tradenet-cooldown/migration",
      { cooldown: [] }
    );
    expect(nonObjectCooldown.status).toBe(400);

    const invalidDeadline = await call(
      durableObject,
      "/internal/freedom-tradenet-cooldown/migration",
      { cooldown: { kind: "rate_limited", until: "later" } }
    );
    expect(invalidDeadline.status).toBe(400);
  });

  it("records a completed no-op when no legacy cooldown exists", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    const response = await call(
      durableObject,
      "/internal/freedom-tradenet-cooldown/migration",
      { cooldown: null }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      migrated: true,
      alreadyMigrated: false
    });
    expect(storage.values.has(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY)).toBe(false);
    expect([...storage.values.keys()].some((key) => key.startsWith("migration:broker-stream-cooldown"))).toBe(true);
  });

  it("imports an indefinite provider lockout and marks the migration complete", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    const response = await call(durableObject, "/internal/freedom-tradenet-cooldown/migration", {
      cooldown: { kind: "login_blocked", until: null }
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      migrated: true,
      alreadyMigrated: false
    });
    expect(storage.values.get(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY)).toEqual({
      kind: "login_blocked",
      until: null
    });

    const status = await call(durableObject, "/internal/freedom-tradenet-cooldown/migration");
    expect(await status.json()).toMatchObject({ ok: true, migrated: true });
  });

  it("does not overwrite a newer v3 cooldown or repeat an existing migration", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    const current = { kind: "rate_limited", until: 1_900_000_000_000 };
    storage.values.set(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY, current);

    const response = await call(durableObject, "/internal/freedom-tradenet-cooldown/migration", {
      cooldown: { kind: "login_blocked", until: null }
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ alreadyMigrated: false });
    expect(storage.values.get(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY)).toEqual(current);

    const retry = await call(durableObject, "/internal/freedom-tradenet-cooldown/migration", {
      cooldown: null
    });
    expect(await retry.json()).toMatchObject({ alreadyMigrated: true });
    expect(storage.values.get(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY)).toEqual(current);
  });

  it("rejects malformed cooldowns without writing the migration marker", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    const response = await call(durableObject, "/internal/freedom-tradenet-cooldown/migration", {
      cooldown: { kind: "unknown", until: null }
    });
    expect(response.status).toBe(400);
    expect(storage.values.has(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY)).toBe(false);
    expect([...storage.values.keys()].some((key) => key.startsWith("migration:broker-stream-cooldown"))).toBe(false);
    // The valid signed internal request still consumes its replay-protection nonce.
    expect(storage.values.has("portfolio-state:internal-assertion-nonces:v1")).toBe(true);
  });

  it("stores validated broker Net Assets observations idempotently by report date", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    const observation = {
      reportDate: "2026-12-23",
      timestamp: Date.parse("2026-12-23T00:00:00.000Z"),
      netAssets: 12_345.67,
      currency: "USD",
      source: "tradenet-broker-report",
      reportType: "account_at_end",
      timePeriod: "23:59:59",
      receivedAt: 1_800_000_000_000
    };
    const path = "/internal/freedom-net-assets-observations";
    const first = await call(durableObject, path, { observation });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, saved: true, observation });

    const duplicate = await call(durableObject, path, {
      observation: { ...observation, netAssets: 99_999, receivedAt: 1_800_000_000_001 }
    });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ ok: true, saved: false, observation });

    const earlierObservation = {
      ...observation,
      reportDate: "2026-12-22",
      timestamp: Date.parse("2026-12-22T00:00:00.000Z"),
      netAssets: 11_111.11,
      receivedAt: 1_799_999_999_999
    };
    const earlier = await call(durableObject, path, { observation: earlierObservation });
    expect(earlier.status).toBe(200);
    expect(await earlier.json()).toMatchObject({ ok: true, saved: true, observation: earlierObservation });

    const history = await call(durableObject, path);
    expect(history.status).toBe(200);
    expect(await history.json()).toEqual({ ok: true, observations: [earlierObservation, observation] });
    expect(storage.values.get("broker:net-assets-history:index:v2")).toEqual(["2026"]);
    expect(storage.values.get("broker:net-assets-history:year:v2:2026")).toEqual([earlierObservation, observation]);
    expect(storage.values.has("broker:net-assets-history:v1")).toBe(false);
  });

  it("atomically migrates the legacy single-key history into year partitions", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    const observations = [
      {
        reportDate: "2025-12-31",
        timestamp: Date.parse("2025-12-31T00:00:00.000Z"),
        netAssets: 10_000,
        currency: "USD",
        source: "tradenet-broker-report",
        reportType: "account_at_end",
        timePeriod: "23:59:59",
        receivedAt: 1_800_000_000_000
      },
      {
        reportDate: "2026-01-02",
        timestamp: Date.parse("2026-01-02T00:00:00.000Z"),
        netAssets: 11_000,
        currency: "USD",
        source: "tradenet-broker-report",
        reportType: "account_at_end",
        timePeriod: "23:59:59",
        receivedAt: 1_800_000_000_001
      }
    ];
    storage.values.set("broker:net-assets-history:v1", observations);

    const response = await call(durableObject, "/internal/freedom-net-assets-observations");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, observations });
    expect(storage.values.get("broker:net-assets-history:index:v2")).toEqual(["2025", "2026"]);
    expect(storage.values.get("broker:net-assets-history:year:v2:2025")).toEqual([observations[0]]);
    expect(storage.values.get("broker:net-assets-history:year:v2:2026")).toEqual([observations[1]]);
    expect(storage.values.has("broker:net-assets-history:v1")).toBe(false);
  });

  it("returns complete partitioned broker history beyond the legacy 1,095-date limit", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    const partitions = new Map();
    const expected = [];
    const dayMs = 86_400_000;
    for (let index = 0; index < 1_500; index += 1) {
      const reportDate = new Date(Date.UTC(2020, 0, 1) + index * dayMs).toISOString().slice(0, 10);
      const observation = {
        reportDate,
        timestamp: Date.parse(reportDate + "T00:00:00.000Z"),
        netAssets: index,
        currency: "USD",
        source: "tradenet-broker-report",
        reportType: "account_at_end",
        timePeriod: "23:59:59",
        receivedAt: index + 1
      };
      expected.push(observation);
      const year = reportDate.slice(0, 4);
      const yearRows = partitions.get(year) || [];
      yearRows.push(observation);
      partitions.set(year, yearRows);
    }
    const years = [...partitions.keys()].sort();
    storage.values.set("broker:net-assets-history:index:v2", years);
    for (const [year, observations] of partitions) {
      storage.values.set("broker:net-assets-history:year:v2:" + year, observations);
    }

    const response = await call(durableObject, "/internal/freedom-net-assets-observations");
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.observations).toHaveLength(1_500);
    expect(payload.observations).toEqual(expected);
    expect(payload.observations[0].reportDate).toBe("2020-01-01");
  });

  it("fails closed and preserves a malformed indexed partition", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    const malformedPartition = { unexpected: true };
    storage.values.set("broker:net-assets-history:index:v2", ["2026"]);
    storage.values.set("broker:net-assets-history:year:v2:2026", malformedPartition);

    const response = await call(durableObject, "/internal/freedom-net-assets-observations");
    expect(response.status).toBe(503);
    expect(storage.values.get("broker:net-assets-history:year:v2:2026")).toBe(malformedPartition);
    expect(storage.values.get("broker:net-assets-history:index:v2")).toEqual(["2026"]);
  });

  it("rejects non-USD, malformed and non-finite broker observations without persisting them", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    const valid = {
      reportDate: "2026-12-23",
      timestamp: Date.parse("2026-12-23T00:00:00.000Z"),
      netAssets: 12_345.67,
      currency: "USD",
      source: "tradenet-broker-report",
      reportType: "account_at_end",
      timePeriod: "23:59:59",
      receivedAt: 1_800_000_000_000
    };
    for (const observation of [
      { ...valid, currency: "EUR" },
      { ...valid, netAssets: Number.NaN },
      { ...valid, timestamp: valid.timestamp + 1 },
      { ...valid, timePeriod: "16:00:00" }
    ]) {
      const response = await call(
        durableObject,
        "/internal/freedom-net-assets-observations",
        { observation }
      );
      expect(response.status).toBe(400);
    }
    expect(storage.values.has("broker:net-assets-history:v1")).toBe(false);
    expect(storage.values.has("broker:net-assets-history:index:v2")).toBe(false);
    expect((await call(durableObject, "/internal/freedom-net-assets-observations", undefined, "PUT")).status).toBe(405);
  });

  it("routes only the broker stream internal surface to inherited socket handlers", async () => {
    const { durableObject } = createBrokerStreamDO();
    const quoteTicket = vi.fn(async () => new Response("quote-ticket"));
    const quoteSocket = vi.fn(async () => new Response("quote-socket"));
    const accountTicket = vi.fn(async () => new Response("account-ticket"));
    const accountSocket = vi.fn(async () => new Response("account-socket"));
    const depthTicket = vi.fn(async () => new Response("depth-ticket"));
    const depthSocket = vi.fn(async () => new Response("depth-socket"));
    const session = vi.fn(async () => new Response("session"));
    durableObject.handleFreedomQuoteStreamTicketRequest = quoteTicket;
    durableObject.handleFreedomQuoteStreamSocketRequest = quoteSocket;
    durableObject.handleFreedomAccountStreamTicketRequest = accountTicket;
    durableObject.handleFreedomAccountStreamSocketRequest = accountSocket;
    durableObject.handleFreedomMarketDepthStreamTicketRequest = depthTicket;
    durableObject.handleFreedomMarketDepthStreamSocketRequest = depthSocket;
    durableObject.handleFreedomTradeNetSessionRequest = session;

    const routes = [
      ["/internal/freedom-quote-stream-ticket", "POST", quoteTicket],
      ["/internal/freedom-quote-stream-socket", "GET", quoteSocket],
      ["/internal/freedom-account-stream-ticket", "POST", accountTicket],
      ["/internal/freedom-account-stream-socket", "GET", accountSocket],
      ["/internal/freedom-market-depth-stream-ticket", "POST", depthTicket],
      ["/internal/freedom-market-depth-stream-socket", "GET", depthSocket],
      ["/internal/freedom-tradenet-session", "GET", session],
      ["/internal/freedom-tradenet-session/invalidate", "POST", session]
    ];

    for (const [path, method, handler] of routes) {
      handler.mockClear();
      const response = await call(durableObject, path, undefined, method);
      expect(response.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it("handles signed preflight and keeps unsupported internal paths private", async () => {
    const { durableObject } = createBrokerStreamDO();
    const preflight = await call(
      durableObject,
      "/internal/freedom-quote-stream-ticket",
      undefined,
      "OPTIONS"
    );
    expect(preflight.status).toBe(204);
    const missing = await call(durableObject, "/internal/tenant/workspace");
    expect(missing.status).toBe(404);
    const external = await durableObject.fetch(
      new Request("https://broker-stream.internal/api/state")
    );
    expect(external.status).toBe(404);
  });

  it("fails closed for unsigned internal requests and unrelated routes", async () => {
    const { durableObject } = createBrokerStreamDO();
    const unsigned = await durableObject.fetch(new Request(
      "https://broker-stream.internal/internal/freedom-tradenet-cooldown/migration"
    ));
    expect(unsigned.status).toBe(401);

    const missing = await call(durableObject, "/internal/api/state");
    expect(missing.status).toBe(404);
  });
});


describe("BrokerStreamDO stream lifecycle ownership", () => {
  function createSocket() {
    const listeners = new Map();
    const socket = {
      readyState: 1,
      addEventListener: vi.fn((name, callback) => listeners.set(name, callback)),
      accept: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
      serializeAttachment: vi.fn(),
      deserializeAttachment: vi.fn(() => ({ batchProtocolVersion: 1 }))
    };
    return {
      socket,
      emit(name, event = {}) {
        const listener = listeners.get(name);
        if (listener) listener(event);
      }
    };
  }

  async function settleMicrotasks() {
    for (let index = 0; index < 6; index += 1) await Promise.resolve();
  }

  it("rejects a recovered SID whose private account stream identity differs from the configured broker login", async () => {
    const { durableObject } = createBrokerStreamDO();
    durableObject.env.FREEDOM_LOGIN = "broker-login";
    durableObject.getFreedomTradeNetSession = vi.fn(async () => "recovered-sid");
    const upstream = createSocket();
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 101, webSocket: upstream.socket })));
    try {
      const connecting = durableObject.connectFreedomAccountUpstream();
      await settleMicrotasks();
      upstream.emit("message", { data: JSON.stringify(["userData", {
        isDemo: false, real: true, mode: "prod", authLogin: "another-account"
      }]) });
      await expect(connecting).rejects.toThrow("TradeNet authenticated");
      expect(durableObject.freedomAccountUpstreamReady).toBe(false);
      expect(upstream.socket.close).toHaveBeenCalledWith(1008, "Production TradeNet session required");
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("normalizes quote symbols and rejects invalid symbol sets", () => {
    const { durableObject } = createBrokerStreamDO();
    expect(durableObject.normalizeFreedomQuoteSymbols([" aapl ", "AAPL.US", "msft"])).toEqual([
      "AAPL.US",
      "MSFT.US"
    ]);
    expect(() => durableObject.normalizeFreedomQuoteSymbols([])).toThrow();
    expect(() => durableObject.normalizeFreedomQuoteSymbols(["BAD SYMBOL"])).toThrow();
    expect(() => durableObject.normalizeFreedomQuoteSymbols(["AAPL", "MSFT", "NVDA", "AMZN", "GOOG", "META", "TSLA", "AMD", "INTC", "ORCL", "IBM"])).toThrow();
  });

  it("handles account socket upgrade method and one-use ticket validation", async () => {
    const { durableObject } = createBrokerStreamDO();
    const invalidMethod = await durableObject.handleFreedomAccountStreamSocketRequest(
      new Request("https://broker-stream.internal/internal/freedom-account-stream-socket", {
        method: "POST"
      })
    );
    expect(invalidMethod.status).toBe(426);

    const missingTicket = await durableObject.handleFreedomAccountStreamSocketRequest(
      new Request("https://broker-stream.internal/internal/freedom-account-stream-socket?ticket=invalid", {
        headers: { Upgrade: "websocket" }
      })
    );
    expect(missingTicket.status).toBe(401);
  });

  it("schedules and flushes a batched browser socket frame through the v3 owner", async () => {
    vi.useFakeTimers();
    try {
      const { durableObject } = createBrokerStreamDO();
      const client = {
        readyState: 1,
        send: vi.fn(),
        close: vi.fn(),
        deserializeAttachment: () => ({ batchProtocolVersion: 1 })
      };
      durableObject.freedomSocketPendingData.set(client, new Map([
        ["quote:AAPL.US", { type: "quote", symbol: "AAPL.US", price: 100 }]
      ]));
      durableObject.freedomSocketLastDataSentAt.set(client, Date.now() - 2_000);

      durableObject.scheduleFreedomSocketFlush(client);
      expect(durableObject.freedomSocketFlushTimers.has(client)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);

      expect(client.send).toHaveBeenCalledWith(JSON.stringify({
        type: "quote", symbol: "AAPL.US", price: 100
      }));
      expect(durableObject.freedomSocketPendingData.has(client)).toBe(false);
      expect(durableObject.freedomSocketFlushTimers.has(client)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends a Market Depth resync notice and returns only open depth clients", () => {
    const { durableObject } = createBrokerStreamDO();
    const client = { readyState: 1, send: vi.fn() };
    durableObject.sendFreedomMarketDepthResyncing({
      streamId: "depth-stream",
      symbol: "AAPL.US",
      resyncAttempts: 2,
      client
    });
    expect(client.send).toHaveBeenCalledWith(JSON.stringify({
      type: "resyncing",
      symbol: "AAPL.US",
      attempt: 2,
      maxAttempts: 3
    }));

    const closedClient = { readyState: 3 };
    durableObject.ctx.getWebSockets = vi.fn(() => [client, closedClient]);
    expect(durableObject.getFreedomMarketDepthClients()).toEqual([client]);
    expect(durableObject.ctx.getWebSockets).toHaveBeenCalledWith("freedom-tradenet-depth");
  });

  it("clears account upstream state and closes both upstreams when the final browser socket closes", () => {
    const { durableObject } = createBrokerStreamDO();
    const accountSocket = { close: vi.fn() };
    const quoteSocket = { close: vi.fn() };
    durableObject.freedomAccountUpstream = accountSocket;
    durableObject.freedomAccountUpstreamReady = true;
    durableObject.freedomAccountOrdersById.set("order-1", { order_id: "order-1", trade: [] });
    durableObject.freedomAccountOrdersSnapshotReceived = true;
    durableObject.freedomAccountLastByEvent.set("orders", { type: "orders" });
    durableObject.freedomAccountPendingEvents = [{ eventName: "orders", payload: {} }];
    durableObject.freedomAccountUpstreamRetryAt = Date.now() + 10_000;
    durableObject.freedomAccountUpstreamRetryAttempt = 3;
    durableObject.freedomQuoteUpstream = quoteSocket;
    durableObject.freedomQuoteUpstreamReady = true;
    durableObject.freedomQuoteSubscribedSymbols.add("AAPL.US");
    durableObject.freedomQuoteLastBySymbol.set("AAPL.US", { type: "quote" });
    durableObject.ctx.getWebSockets = vi.fn(() => []);

    durableObject.closeFreedomAccountUpstream("test cleanup");
    expect(accountSocket.close).toHaveBeenCalledWith(1000, "test cleanup");
    expect(durableObject.freedomAccountOrdersById.size).toBe(0);
    expect(durableObject.freedomAccountOrdersSnapshotReceived).toBe(false);
    expect(durableObject.freedomAccountLastByEvent.size).toBe(0);
    expect(durableObject.freedomAccountPendingEvents).toEqual([]);

    durableObject.webSocketClose({
      readyState: 3,
      deserializeAttachment: () => ({ stream: "account" })
    });
    expect(quoteSocket.close).toHaveBeenCalledWith(1000, "No quote stream clients remain");
    expect(durableObject.freedomQuoteUpstream).toBeNull();
    expect(durableObject.freedomQuoteUpstreamReady).toBe(false);
    expect(durableObject.freedomQuoteSubscribedSymbols.size).toBe(0);
    expect(durableObject.freedomQuoteLastBySymbol.size).toBe(0);
  });

  it("routes WebSocket error cleanup through the same ownership boundary", () => {
    const { durableObject } = createBrokerStreamDO();
    const accountSocket = { close: vi.fn() };
    durableObject.freedomAccountUpstream = accountSocket;
    durableObject.freedomAccountUpstreamReady = true;
    durableObject.ctx.getWebSockets = vi.fn(() => []);
    durableObject.webSocketError({
      readyState: 3,
      deserializeAttachment: () => ({ stream: "account" })
    });
    expect(accountSocket.close).toHaveBeenCalledWith(1000, "No account stream clients remain");
    expect(durableObject.freedomAccountUpstream).toBeNull();
    expect(durableObject.freedomAccountUpstreamReady).toBe(false);
  });

  it("runs account and quote upstream close/error callbacks on the v3 instance", async () => {
    const originalFetch = globalThis.fetch;
    const accountHarness = createBrokerStreamDO();
    const account = createSocket();
    accountHarness.durableObject.env.FREEDOM_LOGIN = "broker-login";
    accountHarness.durableObject.env.FREEDOM_PUBLIC_KEY = "api-public-key";
    accountHarness.durableObject.env.FREEDOM_PRIVATE_KEY = "api-private-key";
    accountHarness.durableObject.getFreedomTradeNetSession = vi.fn(async () => "account-sid");
    const accountFetch = vi.fn(async () => ({ status: 101, webSocket: account.socket }));
    vi.stubGlobal("fetch", accountFetch);
    try {
      const connecting = accountHarness.durableObject.connectFreedomAccountUpstream();
      await settleMicrotasks();
      expect(accountHarness.durableObject.freedomAccountUpstreamWaiter).not.toBeNull();
      account.emit("message", { data: JSON.stringify(["userData", {
        isDemo: false, real: true, mode: "prod", authLogin: "broker-login"
      }]) });
      await expect(connecting).resolves.toBeUndefined();
      expect(account.socket.accept).toHaveBeenCalledOnce();
      const accountRequestUrl = new URL(accountFetch.mock.calls[0][0]);
      expect(accountRequestUrl.searchParams.get("SID")).toBe("account-sid");
      expect(accountRequestUrl.searchParams.has("X-NtApi-PublicKey")).toBe(false);
      expect(account.socket.send).toHaveBeenNthCalledWith(1, JSON.stringify(["portfolio"]));
      expect(account.socket.send).toHaveBeenNthCalledWith(2, JSON.stringify(["orders"]));
      account.emit("close");
      expect(accountHarness.durableObject.freedomAccountUpstream).toBeNull();
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }

    const quoteHarness = createBrokerStreamDO();
    const quote = createSocket();
    quoteHarness.durableObject.getFreedomTradeNetSession = vi.fn(async () => "quote-sid");
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 101, webSocket: quote.socket })));
    try {
      const connecting = quoteHarness.durableObject.connectFreedomQuoteUpstream(["AAPL.US"]);
      await settleMicrotasks();
      expect(quoteHarness.durableObject.freedomQuoteUpstreamWaiter).not.toBeNull();
      quoteHarness.durableObject.freedomQuoteUpstreamWaiter.resolve();
      await expect(connecting).resolves.toBeUndefined();
      expect(quote.socket.accept).toHaveBeenCalledOnce();
      expect(quote.socket.send).toHaveBeenCalledWith(JSON.stringify(["quotes", ["AAPL.US"]]));
      quote.emit("error");
      expect(quoteHarness.durableObject.freedomQuoteUpstream).toBeNull();
      expect(quote.socket.close).toHaveBeenCalledWith(1011, "TradeNet quote socket error");
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("uses API-key HMAC for quote streams and rejects an unexpected account identity", async () => {
    const originalFetch = globalThis.fetch;
    const { durableObject } = createBrokerStreamDO();
    durableObject.env.FREEDOM_LOGIN = "broker-login";
    durableObject.env.FREEDOM_PUBLIC_KEY = "fixture-public-key";
    durableObject.env.FREEDOM_PRIVATE_KEY = "fixture-private-key";
    durableObject.getFreedomTradeNetSession = vi.fn(async () => {
      throw new Error("SID login must not be requested for API-key quote streams");
    });
    const quote = createSocket();
    vi.stubGlobal("crypto", webcrypto);
    const fetchMock = vi.fn(async () => ({ status: 101, webSocket: quote.socket }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const connection = await durableObject.connectFreedomTradeNetMarketDataWebSocket();
      expect(connection.sid).toBeNull();
      expect(connection.response.status).toBe(101);
      expect(connection.response.webSocket).toBe(quote.socket);

      const [requestUrl, requestInit] = fetchMock.mock.calls[0];
      const parsedUrl = new URL(requestUrl);
      expect(parsedUrl.searchParams.get("X-NtApi-PublicKey")).toBe("fixture-public-key");
      expect(parsedUrl.searchParams.get("X-NtApi-Sig")).toMatch(/^[a-f0-9]{64}$/);
      expect(parsedUrl.searchParams.get("X-NtApi-Timestamp")).toMatch(/^\d+$/);
      expect(parsedUrl.searchParams.has("SID")).toBe(false);
      expect(requestUrl).not.toContain("fixture-private-key");
      expect(requestInit.headers).toEqual({
        Upgrade: "websocket",
        "User-Agent": TRADE_NET_USER_AGENT
      });
      expect(durableObject.getFreedomTradeNetSession).not.toHaveBeenCalled();

      const resolve = vi.fn();
      const reject = vi.fn();
      durableObject.freedomQuoteUpstream = quote.socket;
      durableObject.freedomQuoteUpstreamWaiter = { socket: quote.socket, resolve, reject };
      await durableObject.handleFreedomQuoteUpstreamMessage(quote.socket, JSON.stringify(["userData", {
        isDemo: false, real: true, mode: "prod", authLogin: "broker-login"
      }]), null);
      expect(resolve).toHaveBeenCalledOnce();
      expect(reject).not.toHaveBeenCalled();
      expect(durableObject.freedomQuoteUpstreamReady).toBe(true);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }

    const mismatchHarness = createBrokerStreamDO();
    mismatchHarness.durableObject.env.FREEDOM_LOGIN = "broker-login";
    mismatchHarness.durableObject.env.FREEDOM_PUBLIC_KEY = "fixture-public-key";
    mismatchHarness.durableObject.env.FREEDOM_PRIVATE_KEY = "fixture-private-key";
    mismatchHarness.durableObject.getFreedomTradeNetSession = vi.fn();
    const mismatchSocket = createSocket();
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 101, webSocket: mismatchSocket.socket })));
    try {
      const connection = await mismatchHarness.durableObject.connectFreedomTradeNetMarketDataWebSocket();
      const resolve = vi.fn();
      const reject = vi.fn();
      mismatchHarness.durableObject.freedomQuoteUpstream = mismatchSocket.socket;
      mismatchHarness.durableObject.freedomQuoteUpstreamWaiter = {
        socket: mismatchSocket.socket, resolve, reject
      };
      await mismatchHarness.durableObject.handleFreedomQuoteUpstreamMessage(
        mismatchSocket.socket,
        JSON.stringify(["userData", {
          isDemo: false, real: true, mode: "prod", authLogin: "different-account"
        }]),
        connection.sid
      );
      expect(reject).toHaveBeenCalledOnce();
      expect(resolve).not.toHaveBeenCalled();
      expect(mismatchHarness.durableObject.freedomQuoteUpstreamReady).toBe(false);
      expect(mismatchHarness.durableObject.getFreedomTradeNetSession).not.toHaveBeenCalled();
      expect(mismatchSocket.socket.close).toHaveBeenCalledWith(1008, "Production TradeNet session required");
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("stores API-key Cloudflare denial separately and blocks further HMAC attempts", async () => {
    const originalFetch = globalThis.fetch;
    const { storage, durableObject } = createBrokerStreamDO();
    durableObject.env.FREEDOM_LOGIN = "broker-login";
    durableObject.env.FREEDOM_PUBLIC_KEY = "fixture-public-key";
    durableObject.env.FREEDOM_PRIVATE_KEY = "fixture-private-key";
    durableObject.getFreedomTradeNetSession = vi.fn();
    vi.stubGlobal("crypto", webcrypto);
    const fetchMock = vi.fn(async () => new Response("<html>blocked</html>", {
      status: 403,
      headers: {
        "Content-Type": "text/html",
        "Server": "cloudflare",
        "CF-Ray": "a720ffe5dce5c1c6-BUD"
      }
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(durableObject.ensureFreedomQuoteUpstream(["AAPL.US"]))
        .rejects.toMatchObject({
          status: 403,
          diagnostics: { phase: "api_key_websocket_edge_denied_cooldown" }
        });
      expect(durableObject.freedomQuoteUpstreamRetryAt).toBe(0);
      expect(durableObject.getFreedomTradeNetSession).not.toHaveBeenCalled();
      expect(storage.values.get(FREEDOM_TRADENET_API_KEY_EDGE_DENIAL_KEY)).toEqual({
        kind: "api_key_edge_denied",
        until: null
      });
      expect(storage.values.has(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY)).toBe(false);
      expect(fetchMock).toHaveBeenCalledOnce();

      await expect(durableObject.connectFreedomTradeNetMarketDataWebSocket())
        .rejects.toMatchObject({
          status: 403,
          diagnostics: { phase: "api_key_websocket_edge_denied_cooldown" }
        });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(durableObject.getFreedomTradeNetSession).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("keeps a pre-upgrade ambiguous edge denial fail-closed for HMAC without reclassifying it", async () => {
    const originalFetch = globalThis.fetch;
    const { storage, durableObject } = createBrokerStreamDO();
    durableObject.env.FREEDOM_LOGIN = "broker-login";
    durableObject.env.FREEDOM_PUBLIC_KEY = "fixture-public-key";
    durableObject.env.FREEDOM_PRIVATE_KEY = "fixture-private-key";
    storage.values.set(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY, {
      kind: "edge_denied",
      until: null
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(durableObject.connectFreedomTradeNetMarketDataWebSocket()).rejects.toMatchObject({
        status: 403,
        code: "access_forbidden",
        diagnostics: {
          phase: "legacy_edge_denied_cooldown",
          upstreamHttpStatus: 403,
          responseBodyFormat: "html",
          upstreamServer: "cloudflare"
        }
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(storage.values.get(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY)).toEqual({
        kind: "edge_denied",
        until: null
      });
      expect(storage.values.has(FREEDOM_TRADENET_API_KEY_EDGE_DENIAL_KEY)).toBe(false);

      const preflight = await call(
        durableObject,
        "/internal/freedom-tradenet-api-key-edge-denial"
      );
      expect(preflight.status).toBe(403);
      await expect(preflight.json()).resolves.toMatchObject({
        code: "access_forbidden",
        diagnostics: { phase: "legacy_edge_denied_cooldown" }
      });
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("exposes the API-key edge denial only through signed internal GET/POST/DELETE", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    const path = "/internal/freedom-tradenet-api-key-edge-denial";
    await expect((await call(durableObject, path)).json()).resolves.toEqual({ ok: true, blocked: false });

    const written = await call(durableObject, path, undefined, "POST");
    expect(written.status).toBe(200);
    await expect(written.json()).resolves.toEqual({ ok: true, blocked: true });
    expect(storage.values.get(FREEDOM_TRADENET_API_KEY_EDGE_DENIAL_KEY)).toEqual({
      kind: "api_key_edge_denied",
      until: null
    });

    const blocked = await call(durableObject, path);
    expect(blocked.status).toBe(403);
    await expect(blocked.json()).resolves.toMatchObject({
      ok: false,
      code: "access_forbidden",
      diagnostics: { phase: "api_key_websocket_edge_denied_cooldown", apiKeyHandshakeStatus: 403 }
    });

    const cleared = await call(durableObject, path, undefined, "DELETE");
    expect(cleared.status).toBe(200);
    await expect(cleared.json()).resolves.toEqual({ ok: true, blocked: false });
    expect(storage.values.has(FREEDOM_TRADENET_API_KEY_EDGE_DENIAL_KEY)).toBe(false);
  });

  it("runs Market Depth upstream close and error callbacks without leaking sessions", async () => {
    const originalFetch = globalThis.fetch;
    const closeHarness = createBrokerStreamDO();
    const closeSocket = createSocket();
    const createSession = (streamId) => ({
      streamId,
      accountId: "admin-1",
      role: "admin",
      symbol: "AAPL.US",
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      upstream: null,
      client: null,
      ready: false,
      waiter: null,
      pendingUpdates: [],
      book: { snapshot: () => ({ bids: [], asks: [] }), updateCount: 0 },
      resyncAttempts: 0,
      resyncing: false,
      lastUpdatedAt: 0
    });
    const closeSession = createSession("depth-close");
    closeHarness.durableObject.freedomDepthStreams.set(closeSession.streamId, closeSession);
    closeHarness.durableObject.getFreedomTradeNetSession = vi.fn(async () => "depth-sid");
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 101, webSocket: closeSocket.socket })));
    try {
      const connecting = closeHarness.durableObject.connectFreedomMarketDepthUpstream(closeSession);
      await settleMicrotasks();
      expect(closeSession.waiter).not.toBeNull();
      closeSession.waiter.resolve();
      await expect(connecting).resolves.toBeUndefined();
      expect(closeSocket.socket.send).toHaveBeenCalledWith(JSON.stringify(["orderBook", ["AAPL.US"]]));
      closeSocket.emit("close");
      expect(closeHarness.durableObject.freedomDepthStreams.has(closeSession.streamId)).toBe(false);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }

    const errorHarness = createBrokerStreamDO();
    const errorSocket = createSocket();
    const errorSession = createSession("depth-error");
    errorHarness.durableObject.freedomDepthStreams.set(errorSession.streamId, errorSession);
    errorHarness.durableObject.getFreedomTradeNetSession = vi.fn(async () => "depth-sid");
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 101, webSocket: errorSocket.socket })));
    try {
      const connecting = errorHarness.durableObject.connectFreedomMarketDepthUpstream(errorSession);
      await settleMicrotasks();
      expect(errorSession.waiter).not.toBeNull();
      errorSession.waiter.resolve();
      await expect(connecting).resolves.toBeUndefined();
      errorSocket.emit("error");
      expect(errorHarness.durableObject.freedomDepthStreams.has(errorSession.streamId)).toBe(false);
      expect(errorSocket.socket.close).toHaveBeenCalledWith(1011, "Market Depth socket error");
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });
});


describe("BrokerStreamDO ticket and socket request handlers", () => {
  function installWebSocketPair() {
    const NativeResponse = globalThis.Response;
    const NativeWebSocketPair = globalThis.WebSocketPair;
    const client = { readyState: 1, send: vi.fn(), close: vi.fn() };
    const server = {
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
      serializeAttachment: vi.fn(),
      deserializeAttachment: vi.fn(() => ({ batchProtocolVersion: 1 }))
    };
    class WebSocketResponse extends NativeResponse {
      constructor(body, init) {
        if (init?.status === 101) {
          super(null, { status: 200, headers: init.headers });
          Object.defineProperty(this, "status", { value: 101 });
          this.webSocket = init.webSocket;
        } else {
          super(body, init);
        }
      }
    }
    vi.stubGlobal("Response", WebSocketResponse);
    vi.stubGlobal("WebSocketPair", class {
      constructor() {
        return { client, server };
      }
    });
    return {
      client,
      server,
      restore() {
        vi.stubGlobal("Response", NativeResponse);
        vi.stubGlobal("WebSocketPair", NativeWebSocketPair);
      }
    };
  }

  it("mints, consumes and upgrades quote stream tickets on BrokerStreamDO", async () => {
    const { durableObject, storage } = createBrokerStreamDO();
    const sockets = installWebSocketPair();
    try {
      const ticketResponse = await durableObject.handleFreedomQuoteStreamTicketRequest(
        new Request("https://broker-stream.internal/internal/freedom-quote-stream-ticket", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountId: "admin-1", role: "admin", symbols: ["AAPL", "MSFT"] })
        })
      );
      expect(ticketResponse.status).toBe(200);
      const ticket = await ticketResponse.json();
      expect(ticket).toMatchObject({ ok: true });
      expect(storage.values.size).toBeGreaterThan(0);

      durableObject.ensureFreedomQuoteUpstream = vi.fn(async () => {});
      durableObject.freedomQuoteLastBySymbol.set("AAPL.US", {
        type: "quote", symbol: "AAPL.US", price: 101
      });
      const upgrade = await durableObject.handleFreedomQuoteStreamSocketRequest(
        new Request("https://broker-stream.internal/internal/freedom-quote-stream-socket?ticket=" + ticket.ticket, {
          headers: { Upgrade: "websocket" }
        })
      );
      expect(upgrade.status).toBe(101);
      expect(upgrade.webSocket).toBe(sockets.client);
      expect(sockets.server.serializeAttachment).toHaveBeenCalledWith(expect.objectContaining({
        accountId: "admin-1", role: "admin", stream: "quotes", symbols: ["AAPL.US", "MSFT.US"]
      }));
      expect(durableObject.ctx.acceptWebSocket).toHaveBeenCalledWith(
        sockets.server, ["freedom-tradenet-quotes"]
      );
      expect(sockets.server.send).toHaveBeenCalled();
      await expect(durableObject.consumeFreedomQuoteStreamTicket(ticket.ticket)).resolves.toBeNull();
    } finally {
      sockets.restore();
    }
  });

  it("mints and upgrades private account stream tickets with cached account events", async () => {
    const { durableObject, storage } = createBrokerStreamDO();
    const sockets = installWebSocketPair();
    try {
      const forbidden = await durableObject.handleFreedomAccountStreamTicketRequest(
        new Request("https://broker-stream.internal/internal/freedom-account-stream-ticket", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountId: "guest-1", role: "guest" })
        })
      );
      expect(forbidden.status).toBe(403);

      const ticketResponse = await durableObject.handleFreedomAccountStreamTicketRequest(
        new Request("https://broker-stream.internal/internal/freedom-account-stream-ticket", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountId: "admin-1", role: "admin", batchProtocolVersion: 1 })
        })
      );
      expect(ticketResponse.status).toBe(200);
      const ticket = await ticketResponse.json();
      expect(ticket).toMatchObject({ ok: true });
      expect(storage.values.size).toBeGreaterThan(0);
      durableObject.ensureFreedomAccountUpstream = vi.fn(async () => {});
      durableObject.freedomAccountLastByEvent.set("portfolio", {
        type: "portfolio", data: { loaded: true }
      });
      durableObject.freedomAccountLastByEvent.set("orders", {
        type: "orders", data: { order: [] }
      });

      const upgrade = await durableObject.handleFreedomAccountStreamSocketRequest(
        new Request("https://broker-stream.internal/internal/freedom-account-stream-socket?ticket=" + ticket.ticket, {
          headers: { Upgrade: "websocket" }
        })
      );
      expect(upgrade.status).toBe(101);
      expect(upgrade.webSocket).toBe(sockets.client);
      expect(sockets.server.serializeAttachment).toHaveBeenCalledWith(expect.objectContaining({
        accountId: "admin-1", role: "admin", stream: "account", batchProtocolVersion: 1
      }));
      expect(durableObject.ctx.acceptWebSocket).toHaveBeenCalledWith(
        sockets.server, ["freedom-tradenet-account"]
      );
      expect(sockets.server.send).toHaveBeenCalled();
      await expect(durableObject.consumeFreedomAccountStreamTicket(ticket.ticket)).resolves.toBeNull();
    } finally {
      sockets.restore();
    }
  });

  it("validates Market Depth tickets and completes the asynchronous browser upgrade", async () => {
    const { durableObject } = createBrokerStreamDO();
    const sockets = installWebSocketPair();
    const pendingTasks = [];
    durableObject.ctx.waitUntil = vi.fn(task => pendingTasks.push(task));
    try {
      const forbidden = await durableObject.handleFreedomMarketDepthStreamTicketRequest(
        new Request("https://broker-stream.internal/internal/freedom-market-depth-stream-ticket", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountId: "guest-1", role: "guest", symbol: "AAPL.US" })
        })
      );
      expect(forbidden.status).toBe(403);

      const ticketResponse = await durableObject.handleFreedomMarketDepthStreamTicketRequest(
        new Request("https://broker-stream.internal/internal/freedom-market-depth-stream-ticket", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountId: "admin-1", role: "admin", symbol: "AAPL" })
        })
      );
      expect(ticketResponse.status).toBe(200);
      const ticket = await ticketResponse.json();
      expect(ticket).toMatchObject({ ok: true });
      durableObject.connectFreedomMarketDepthUpstream = vi.fn(async session => {
        session.ready = true;
      });

      const upgrade = await durableObject.handleFreedomMarketDepthStreamSocketRequest(
        new Request("https://broker-stream.internal/internal/freedom-market-depth-stream-socket?ticket=" + ticket.ticket, {
          headers: { Upgrade: "websocket" }
        })
      );
      expect(upgrade.status).toBe(101);
      expect(upgrade.webSocket).toBe(sockets.client);
      expect(durableObject.ctx.acceptWebSocket).toHaveBeenCalledWith(
        sockets.server, ["freedom-tradenet-depth"]
      );
      await Promise.all(pendingTasks);
      expect(sockets.server.send).toHaveBeenCalledWith(expect.stringContaining('"type":"ready"'));
      expect(durableObject.freedomDepthStreams.size).toBe(1);
    } finally {
      sockets.restore();
    }
  });
});


describe("BrokerStreamDO malformed and rejected request paths", () => {
  function malformedJsonRequest(path, method = "POST") {
    return new Request("https://broker-stream.internal" + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: "{"
    });
  }

  it("fails closed on malformed, invalid and unsupported quote ticket payloads", async () => {
    const { durableObject } = createBrokerStreamDO();
    const quotePath = "/internal/freedom-quote-stream-ticket";
    expect((await durableObject.handleFreedomQuoteStreamTicketRequest(
      new Request("https://broker-stream.internal" + quotePath)
    )).status).toBe(405);
    expect((await durableObject.handleFreedomQuoteStreamTicketRequest(
      malformedJsonRequest(quotePath)
    )).status).toBe(400);

    for (const body of [
      { role: "owner", accountId: "admin-1", symbols: ["AAPL"] },
      { role: "admin", accountId: " ".repeat(1), symbols: ["AAPL"] },
      { role: "admin", accountId: "admin-1", batchProtocolVersion: 2, symbols: ["AAPL"] },
      { role: "admin", accountId: "admin-1", symbols: ["BAD SYMBOL"] }
    ]) {
      const response = await durableObject.handleFreedomQuoteStreamTicketRequest(
        new Request("https://broker-stream.internal" + quotePath, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        })
      );
      expect(response.status).toBe(400);
    }
  });

  it("fails closed on malformed and unsupported account ticket payloads", async () => {
    const { durableObject } = createBrokerStreamDO();
    const accountPath = "/internal/freedom-account-stream-ticket";
    expect((await durableObject.handleFreedomAccountStreamTicketRequest(
      new Request("https://broker-stream.internal" + accountPath)
    )).status).toBe(405);
    expect((await durableObject.handleFreedomAccountStreamTicketRequest(
      malformedJsonRequest(accountPath)
    )).status).toBe(403);
    const unsupported = await durableObject.handleFreedomAccountStreamTicketRequest(
      new Request("https://broker-stream.internal" + accountPath, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", accountId: "admin-1", batchProtocolVersion: 2 })
      })
    );
    expect(unsupported.status).toBe(400);
  });

  it("fails closed on malformed and unsupported Market Depth ticket payloads", async () => {
    const { durableObject } = createBrokerStreamDO();
    const depthPath = "/internal/freedom-market-depth-stream-ticket";
    expect((await durableObject.handleFreedomMarketDepthStreamTicketRequest(
      new Request("https://broker-stream.internal" + depthPath)
    )).status).toBe(405);
    expect((await durableObject.handleFreedomMarketDepthStreamTicketRequest(
      malformedJsonRequest(depthPath)
    )).status).toBe(403);

    for (const body of [
      { role: "admin", accountId: "admin-1", batchProtocolVersion: 2, symbol: "AAPL" },
      { role: "admin", accountId: "admin-1", symbol: "BAD SYMBOL" }
    ]) {
      const response = await durableObject.handleFreedomMarketDepthStreamTicketRequest(
        new Request("https://broker-stream.internal" + depthPath, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        })
      );
      expect(response.status).toBe(400);
    }
  });

  it("validates session invalidation method and malformed payloads", async () => {
    const { durableObject } = createBrokerStreamDO();
    const path = "/internal/freedom-tradenet-session/invalidate";
    expect((await durableObject.handleFreedomTradeNetSessionRequest(
      new Request("https://broker-stream.internal" + path)
    )).status).toBe(405);
    const malformed = await durableObject.handleFreedomTradeNetSessionRequest(
      malformedJsonRequest(path)
    );
    expect(malformed.status).toBe(200);
    await expect(malformed.json()).resolves.toMatchObject({ ok: true, invalidated: false });

    durableObject.freedomTradeNetSession = { sid: "session-sid", expiresAt: Date.now() + 10_000 };
    const invalidated = await durableObject.handleFreedomTradeNetSessionRequest(
      new Request("https://broker-stream.internal" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sid: "session-sid" })
      })
    );
    await expect(invalidated.json()).resolves.toMatchObject({ ok: true, invalidated: true });
    expect(durableObject.freedomTradeNetSession).toBeNull();
    await expect(durableObject.handleFreedomTradeNetSessionRequest(
      new Request("https://broker-stream.internal/internal/unknown")
    )).resolves.toBeNull();
  });

  it("returns bounded session errors and retry headers", async () => {
    const { durableObject } = createBrokerStreamDO();
    const url = "https://broker-stream.internal/internal/freedom-tradenet-session";
    durableObject.getFreedomTradeNetSession = vi.fn(async () => {
      const error = new Error("provider login lockout");
      error.status = 429;
      error.diagnostics = { phase: "login_rate_limit_cooldown", retryAfterSeconds: 17 };
      throw error;
    });
    const failure = await durableObject.handleFreedomTradeNetSessionRequest(new Request(url));
    expect(failure.status).toBe(429);
    expect(failure.headers.get("Retry-After")).toBe("17");
    await expect(failure.json()).resolves.toMatchObject({
      ok: false,
      code: "rate_limited",
      diagnostics: { phase: "login_rate_limit_cooldown", retryAfterSeconds: 17 }
    });

    durableObject.getFreedomTradeNetSession = vi.fn(async () => "valid-sid");
    const success = await durableObject.handleFreedomTradeNetSessionRequest(new Request(url));
    expect(success.status).toBe(200);
    await expect(success.json()).resolves.toMatchObject({ ok: true, sid: "valid-sid" });
  });

  it("rejects malformed broker-report history writes and unsupported methods", async () => {
    const { durableObject } = createBrokerStreamDO();
    const path = "/internal/freedom-net-assets-observations";
    const malformed = await durableObject.handleBrokerNetAssetsHistoryRequest(malformedJsonRequest(path));
    expect(malformed.status).toBe(400);
    expect((await durableObject.handleBrokerNetAssetsHistoryRequest(
      new Request("https://broker-stream.internal" + path, { method: "PUT" })
    )).status).toBe(405);
    const history = await durableObject.handleBrokerNetAssetsHistoryRequest(
      new Request("https://broker-stream.internal" + path)
    );
    await expect(history.json()).resolves.toMatchObject({ ok: true, observations: [] });
  });

  it("persists Cloudflare HTML 403 as an indefinite edge-denied login cooldown", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    durableObject.env.FREEDOM_LOGIN = "fixture-login";
    durableObject.env.FREEDOM_PASSWORD = "fixture-password";
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response("<html>Access denied</html>", {
      status: 403,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Server": "cloudflare",
        "CF-Ray": "a720ffe5dce5c1c6-BUD"
      }
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(durableObject.requestFreedomTradeNetSession()).rejects.toMatchObject({
        code: "access_forbidden",
        status: 403,
        diagnostics: {
          phase: "login_edge_denied_response",
          loginHttpStatus: 403,
          upstreamHttpStatus: 403,
          responseContentType: "html",
          responseBodyFormat: "html",
          upstreamServer: "cloudflare",
          cloudflareRay: "a720ffe5dce5c1c6-BUD"
        }
      });
      expect(storage.values.get(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY)).toEqual({
        kind: "login_edge_denied",
        until: null
      });
      expect(storage.values.has(FREEDOM_TRADENET_API_KEY_EDGE_DENIAL_KEY)).toBe(false);
      durableObject.requestFreedomTradeNetSidInfo = vi.fn(async () => ({ sid: null, userId: null }));

      await expect(durableObject.getFreedomTradeNetSession()).rejects.toMatchObject({
        code: "access_forbidden",
        status: 403,
        diagnostics: {
          phase: "login_edge_denied_cooldown",
          loginHttpStatus: 403,
          upstreamHttpStatus: 403
        }
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("labels a pre-upgrade ambiguous edge denial as legacy, not a confirmed login denial", async () => {
    const { storage, durableObject } = createBrokerStreamDO();
    storage.values.set(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY, { kind: "edge_denied", until: null });
    durableObject.requestFreedomTradeNetSidInfo = vi.fn(async () => ({ sid: null, userId: null }));
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(durableObject.getFreedomTradeNetSession()).rejects.toMatchObject({
        status: 403,
        code: "access_forbidden",
        diagnostics: {
          phase: "legacy_edge_denied_cooldown",
          upstreamHttpStatus: 403,
          responseBodyFormat: "html",
          upstreamServer: "cloudflare"
        }
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("handles malformed upstream auth JSON as a safe login failure", async () => {
    const { durableObject } = createBrokerStreamDO();
    durableObject.env.FREEDOM_LOGIN = "fixture-login";
    durableObject.env.FREEDOM_PASSWORD = "fixture-password";
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: vi.fn(async () => { throw new Error("invalid upstream JSON"); })
    })));
    try {
      await expect(durableObject.requestFreedomTradeNetSession()).rejects.toMatchObject({
        code: "login_response_invalid",
        status: 502,
        diagnostics: { phase: "login_response", reason: "response_body_error" }
      });
      expect(durableObject.freedomTradeNetSession).toBeNull();
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });
});


describe("BrokerStreamDO broker history and ticket edge cases", () => {
  it("validates and appends immutable broker Net Assets observations", async () => {
    const { durableObject } = createBrokerStreamDO();
    const path = "/internal/freedom-net-assets-observations";
    const reportDate = "2026-12-23";
    const observation = {
      reportDate,
      timestamp: Date.parse(reportDate + "T00:00:00.000Z"),
      netAssets: 12345.67,
      currency: "USD",
      source: "tradenet-broker-report",
      reportType: "account_at_end",
      timePeriod: "23:59:59",
      receivedAt: Date.now()
    };

    const first = await durableObject.handleBrokerNetAssetsHistoryRequest(
      new Request("https://broker-stream.internal" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ observation })
      })
    );
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({
      ok: true, saved: true, observation
    });

    const duplicate = await durableObject.handleBrokerNetAssetsHistoryRequest(
      new Request("https://broker-stream.internal" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ observation: { ...observation, netAssets: 99999 } })
      })
    );
    await expect(duplicate.json()).resolves.toMatchObject({
      ok: true, saved: false, observation
    });
  });

  it("classifies login network and timeout failures without leaking transport details", async () => {
    const { durableObject } = createBrokerStreamDO();
    durableObject.env.FREEDOM_LOGIN = "fixture-login";
    durableObject.env.FREEDOM_PASSWORD = "fixture-password";
    const originalFetch = globalThis.fetch;
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout")
      .mockImplementation(() => new AbortController().signal);
    try {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed private-sentinel")));
      await expect(durableObject.requestFreedomTradeNetSession()).rejects.toMatchObject({
        code: "login_request_network_error",
        status: 502,
        diagnostics: { phase: "login_request", reason: "network_error" }
      });
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("private timeout", "TimeoutError")));
      const timeout = await durableObject.requestFreedomTradeNetSession().catch(error => error);
      expect(timeout).toMatchObject({
        code: "login_request_timeout",
        status: 504,
        diagnostics: { phase: "login_request", reason: "timeout" }
      });
      expect(JSON.stringify(timeout)).not.toContain("private timeout");
      expect(timeoutSpy).toHaveBeenCalledWith(TRADE_NET_UPSTREAM_TIMEOUT_MS);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
      timeoutSpy.mockRestore();
    }
  });

  it("rejects unconfigured TradeNet login and skips storage cleanup without list support", async () => {
    const { durableObject } = createBrokerStreamDO();
    await expect(durableObject.requestFreedomTradeNetSession()).rejects.toMatchObject({
      code: "missing_secrets"
    });
    await expect(durableObject.cleanupExpiredFreedomStreamTickets()).resolves.toEqual({
      nextDeadline: null,
      more: false
    });
  });

  it("rejects malformed and expired quote tickets before returning claims", async () => {
    const { durableObject, storage } = createBrokerStreamDO();
    await expect(durableObject.consumeFreedomQuoteStreamTicket(null)).resolves.toBeNull();
    await expect(durableObject.consumeFreedomQuoteStreamTicket("short")).resolves.toBeNull();

    const ticketResponse = await durableObject.handleFreedomQuoteStreamTicketRequest(
      new Request("https://broker-stream.internal/internal/freedom-quote-stream-ticket", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", accountId: "admin-1", symbols: ["AAPL"] })
      })
    );
    const { ticket } = await ticketResponse.json();
    const key = [...storage.values.keys()].find(value => value.startsWith("freedom:quote-stream-ticket:"));
    expect(key).toBeDefined();
    const stored = storage.values.get(key);
    storage.values.set(key, { ...stored, expiresAt: Date.now() - 1 });
    await expect(durableObject.consumeFreedomQuoteStreamTicket(ticket)).resolves.toBeNull();
  });

  it("rejects corrupted ticket records after one-use consumption", async () => {
    const { durableObject, storage } = createBrokerStreamDO();
    const response = await durableObject.handleFreedomQuoteStreamTicketRequest(
      new Request("https://broker-stream.internal/internal/freedom-quote-stream-ticket", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", accountId: "admin-1", symbols: ["AAPL"] })
      })
    );
    const { ticket } = await response.json();
    const key = [...storage.values.keys()].find(value => value.startsWith("freedom:quote-stream-ticket:"));
    const stored = storage.values.get(key);
    storage.values.set(key, { ...stored, symbols: ["BAD SYMBOL"] });
    await expect(durableObject.consumeFreedomQuoteStreamTicket(ticket)).resolves.toBeNull();
    expect(storage.values.has(key)).toBe(false);
  });

  it("returns bounded account socket upstream failures with retry timing", async () => {
    const { durableObject } = createBrokerStreamDO();
    const ticketResponse = await durableObject.handleFreedomAccountStreamTicketRequest(
      new Request("https://broker-stream.internal/internal/freedom-account-stream-ticket", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", accountId: "admin-1" })
      })
    );
    const { ticket } = await ticketResponse.json();
    durableObject.ensureFreedomAccountUpstream = vi.fn(async () => {
      const error = new Error("upstream unavailable");
      error.status = 503;
      error.diagnostics = { retryAfterSeconds: 9 };
      throw error;
    });
    const response = await durableObject.handleFreedomAccountStreamSocketRequest(
      new Request("https://broker-stream.internal/internal/freedom-account-stream-socket?ticket=" + ticket, {
        headers: { Upgrade: "websocket" }
      })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("9");
    await expect(response.json()).resolves.toMatchObject({ error: expect.any(String) });
  });
});


describe("BrokerStreamDO malformed stored ticket claims", () => {
  it("rejects invalid session methods and invalid persisted quote symbols", async () => {
    const { durableObject, storage } = createBrokerStreamDO();
    const methodFailure = await durableObject.handleFreedomTradeNetSessionRequest(
      new Request("https://broker-stream.internal/internal/freedom-tradenet-session", {
        method: "POST"
      })
    );
    expect(methodFailure.status).toBe(405);

    const ticketResponse = await durableObject.handleFreedomQuoteStreamTicketRequest(
      new Request("https://broker-stream.internal/internal/freedom-quote-stream-ticket", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", accountId: "admin-1", symbols: ["AAPL"] })
      })
    );
    const { ticket } = await ticketResponse.json();
    const key = [...storage.values.keys()].find(value => value.startsWith("freedom:quote-stream-ticket:"));
    storage.values.set(key, { ...storage.values.get(key), symbols: [42] });
    await expect(durableObject.consumeFreedomQuoteStreamTicket(ticket)).resolves.toBeNull();
  });

  it("rejects invalid persisted account and depth ticket records", async () => {
    const { durableObject, storage } = createBrokerStreamDO();
    const accountResponse = await durableObject.handleFreedomAccountStreamTicketRequest(
      new Request("https://broker-stream.internal/internal/freedom-account-stream-ticket", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", accountId: "admin-1" })
      })
    );
    const { ticket: accountTicket } = await accountResponse.json();
    const accountKey = [...storage.values.keys()].find(value => value.startsWith("freedom:account-stream-ticket:"));
    storage.values.set(accountKey, { ...storage.values.get(accountKey), expiresAt: Number.NaN });
    await expect(durableObject.consumeFreedomAccountStreamTicket(accountTicket)).resolves.toBeNull();

    const depthResponse = await durableObject.handleFreedomMarketDepthStreamTicketRequest(
      new Request("https://broker-stream.internal/internal/freedom-market-depth-stream-ticket", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin", accountId: "admin-1", symbol: "AAPL" })
      })
    );
    const { ticket: depthTicket } = await depthResponse.json();
    const depthKey = [...storage.values.keys()].find(value => value.startsWith("freedom:market-depth-stream-ticket:"));
    storage.values.set(depthKey, { ...storage.values.get(depthKey), symbol: "BAD SYMBOL" });
    await expect(durableObject.consumeFreedomMarketDepthStreamTicket(depthTicket)).resolves.toBeNull();
  });
});
