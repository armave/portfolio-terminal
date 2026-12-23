import { describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { BrokerStreamDO } from "../../worker/brokerStreamStore.js";
import { FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY } from "../../worker/freedomSocketBroker.js";

const INTERNAL_AUTH_SECRET = "broker-stream-internal-test-secret-at-least-32-bytes";

class MemoryStorage {
  values = new Map<string, unknown>();

  async get(key: string) { return this.values.get(key); }
  async put(key: string, value: unknown) { this.values.set(key, value); }
  async delete(key: string) { return this.values.delete(key); }
  async transaction<T>(callback: (storage: {
    get: (key: string) => Promise<unknown>;
    put: (key: string, value: unknown) => Promise<void>;
  }) => Promise<T>) {
    const working = new Map(this.values);
    const result = await callback({
      get: async (key) => working.get(key),
      put: async (key, value) => { working.set(key, value); }
    });
    this.values = working;
    return result;
  }
}

async function signRequest(request: Request) {
  const url = new URL(request.url);
  const body = await request.clone().arrayBuffer();
  const digest = await webcrypto.subtle.digest("SHA-256", body);
  const hex = (value: ArrayBuffer) => Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, "0")).join("");
  const timestamp = Date.now();
  const nonce = webcrypto.randomUUID().replaceAll("-", "");
  const canonical = [
    request.method.toUpperCase(), url.pathname, url.search, hex(digest), String(timestamp), nonce
  ].join("\n");
  const key = await webcrypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(INTERNAL_AUTH_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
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
  } as unknown as ConstructorParameters<typeof BrokerStreamDO>[0];
  const env = { TENANT_INTERNAL_AUTH_SECRET: INTERNAL_AUTH_SECRET } as unknown as ConstructorParameters<typeof BrokerStreamDO>[1];
  return { storage, durableObject: new BrokerStreamDO(ctx, env) };
}

async function call(broker: BrokerStreamDO, path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const request = new Request("https://broker-stream.internal" + path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return broker.fetch(await signRequest(request));
}

describe("BrokerStreamDO cooldown migration boundary", () => {
  it("imports an indefinite provider lockout and marks the migration complete", async () => {
    const { storage, durableObject } = createBrokerStreamDO();

    const response = await call(durableObject, "/internal/freedom-tradenet-cooldown/migration", {
      cooldown: { kind: "login_blocked", until: null }
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, migrated: true, alreadyMigrated: false });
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
    expect(storage.values.size).toBe(0);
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
    ] as const;

    for (const [path, method, handler] of routes) {
      handler.mockClear();
      const response = await call(durableObject, path, undefined, method);
      expect(response.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it("handles signed preflight and keeps unsupported internal paths private", async () => {
    const { durableObject } = createBrokerStreamDO();
    const preflight = await call(durableObject, "/internal/freedom-quote-stream-ticket", undefined, "OPTIONS");
    expect(preflight.status).toBe(204);
    const missing = await call(durableObject, "/internal/tenant/workspace");
    expect(missing.status).toBe(404);
    const external = await durableObject.fetch(new Request("https://broker-stream.internal/api/state"));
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
