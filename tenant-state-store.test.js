import { describe, expect, it, vi } from "vitest";
import { PortfolioTenantDO } from "./tenant-state-store.js";

class MemoryTransaction {
  constructor(values) { this.values = values; }
  async get(key) { return this.values.get(key); }
  async put(key, value) { this.values.set(key, value); }
  async delete(key) { this.values.delete(key); }
}

class MemoryStorage {
  constructor() { this.values = new Map(); }
  async get(key) { return this.values.get(key); }
  async put(key, value) { this.values.set(key, value); }
  async transaction(callback) {
    return callback(new MemoryTransaction(this.values));
  }
}

async function assertion(secret, tenantId, workspaceId, portfolioId, action, timestamp, nonce) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode([tenantId, workspaceId, portfolioId, action, timestamp, nonce].join(":"))
  );
  return Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

function headers(secret, tenantId, workspaceId, portfolioId, action, timestamp, nonce) {
  return new Headers({
    "X-Tenant-Id": tenantId,
    "X-Tenant-Workspace-Id": workspaceId,
    "X-Tenant-Portfolio-Id": portfolioId,
    "X-Tenant-Action": action,
    "X-Tenant-Timestamp": String(timestamp),
    "X-Tenant-Nonce": nonce
  });
}

describe("PortfolioTenantDO", () => {
  it("rejects missing or expired internal assertions", async () => {
    const store = new PortfolioTenantDO({ storage: new MemoryStorage() }, {});
    const response = await store.fetch(new Request("https://tenant-state.internal/api/tenant-state", {
      headers: { "X-Tenant-Id": "tenant-123456", "X-Tenant-Workspace-Id": "workspace-123456", "X-Tenant-Portfolio-Id": "portfolio-123456" }
    }));
    expect(response.status).toBe(401);
  });

  it("writes and reads one canonical tenant portfolio snapshot with optimistic revision", async () => {
    vi.stubGlobal("crypto", globalThis.crypto);
    const secret = "tenant-internal-auth-secret-that-is-at-least-32-characters";
    const tenantId = "tenant-123456";
    const workspaceId = "workspace-123456";
    const portfolioId = "portfolio-123456";
    const timestamp = Date.now();
    const nonce = "1234567890abcdef";
    const assertionValue = await assertion(secret, tenantId, workspaceId, portfolioId, "write", timestamp, nonce);
    const store = new PortfolioTenantDO(
      { storage: new MemoryStorage() },
      { TENANT_INTERNAL_AUTH_SECRET: secret }
    );
    const writeHeaders = headers(secret, tenantId, workspaceId, portfolioId, "write", timestamp, nonce);
    writeHeaders.set("X-Tenant-Assertion", assertionValue);
    writeHeaders.set("If-Match", '"0"');
    writeHeaders.set("Content-Type", "application/json");

    const write = await store.fetch(new Request("https://tenant-state.internal/api/tenant-state", {
      method: "PUT",
      headers: writeHeaders,
      body: JSON.stringify({ snapshot: { positions: {}, balance: 100 } })
    }));
    expect(write.status).toBe(200);
    expect(await write.json()).toMatchObject({ success: true, revision: 1 });

    const readTimestamp = timestamp;
    const readNonce = "abcdef1234567890";
    const readAssertion = await assertion(secret, tenantId, workspaceId, portfolioId, "read", readTimestamp, readNonce);
    const readHeaders = headers(secret, tenantId, workspaceId, portfolioId, "read", readTimestamp, readNonce);
    readHeaders.set("X-Tenant-Assertion", readAssertion);
    const read = await store.fetch(new Request("https://tenant-state.internal/api/tenant-state", {
      method: "GET",
      headers: readHeaders
    }));
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ positions: {}, balance: 100 });
    expect(read.headers.get("ETag")).toBe('"1"');
  });

  it("rejects stale writes instead of replacing a newer snapshot", async () => {
    const secret = "tenant-internal-auth-secret-that-is-at-least-32-characters";
    const ids = ["tenant-123456", "workspace-123456", "portfolio-123456"];
    const timestamp = Date.now();
    const nonce = "fedcba9876543210";
    const writeAssertion = await assertion(secret, ...ids, "write", timestamp, nonce);
    const ctx = { storage: new MemoryStorage() };
    await ctx.storage.put("tenant-state-revision:v1:tenant-123456:workspace-123456:portfolio-123456", 4);
    const store = new PortfolioTenantDO(ctx, { TENANT_INTERNAL_AUTH_SECRET: secret });
    const writeHeaders = headers(secret, ...ids, "write", timestamp, nonce);
    writeHeaders.set("X-Tenant-Assertion", writeAssertion);
    writeHeaders.set("If-Match", '"3"');
    const response = await store.fetch(new Request("https://tenant-state.internal/api/tenant-state", {
      method: "PUT",
      headers: writeHeaders,
      body: JSON.stringify({ snapshot: { positions: {} } })
    }));
    expect(response.status).toBe(409);
  });
});
