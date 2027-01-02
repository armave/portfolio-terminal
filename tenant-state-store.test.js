import { describe, expect, it, vi } from "vitest";
import { PortfolioTenantDO } from "./tenant-state-store.js";

const MAX_TEST_STORAGE_KEY_BYTES = 2 * 1024 * 1024;

function assertStorageKeySize(key, value) {
  const size = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if (size > MAX_TEST_STORAGE_KEY_BYTES) {
    throw new Error("Durable Object storage key exceeds 2 MiB: " + key);
  }
}

class MemoryTransaction {
  constructor(values) { this.values = values; }
  async get(key) { return this.values.get(key); }
  async put(key, value) { assertStorageKeySize(key, value); this.values.set(key, value); }
  async delete(key) { this.values.delete(key); }
}

class MemoryStorage {
  constructor() { this.values = new Map(); this.tail = Promise.resolve(); }
  async get(key) { return this.values.get(key); }
  async put(key, value) { assertStorageKeySize(key, value); this.values.set(key, value); }
  async delete(key) { this.values.delete(key); }
  async transaction(callback) {
    const previous = this.tail;
    let release;
    this.tail = new Promise((resolve) => { release = resolve; });
    await previous;
    const working = new Map(this.values);
    try {
      const result = await callback(new MemoryTransaction(working));
      this.values = working;
      return result;
    } finally { release(); }
  }
}

const SECRET = "tenant-internal-auth-secret-that-is-at-least-32-characters";
const IDS = ["tenant-123456", "workspace-123456", "portfolio-123456"];

async function assertion(secret, tenantId, workspaceId, portfolioId, action, method, timestamp, nonce, claims = {}) {
  const userId = "owner-user-1";
  const membershipVersion = 2;
  const directoryRevision = 7;
  const role = claims.role || "owner";
  const canRead = claims.canRead ?? true;
  const canWrite = claims.canWrite ?? true;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const canonical = [tenantId, workspaceId, portfolioId, action, method,
    userId, membershipVersion, directoryRevision, role,
    String(canRead), String(canWrite), timestamp, nonce].join(":");
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function headers(tenantId, workspaceId, portfolioId, action, method, timestamp, nonce, token, claims = {}) {
  const role = claims.role || "owner";
  const canRead = claims.canRead ?? true;
  const canWrite = claims.canWrite ?? true;
  return new Headers({
    "X-Tenant-Id": tenantId,
    "X-Tenant-Workspace-Id": workspaceId,
    "X-Tenant-Portfolio-Id": portfolioId,
    "X-Tenant-Action": action,
    "X-Tenant-User-Id": "owner-user-1",
    "X-Tenant-Membership-Version": "2",
    "X-Tenant-Directory-Revision": "7",
    "X-Tenant-Role": role,
    "X-Tenant-Can-Read": String(canRead),
    "X-Tenant-Can-Write": String(canWrite),
    "X-Tenant-Timestamp": String(timestamp),
    "X-Tenant-Nonce": nonce,
    "X-Tenant-Assertion": token
  });
}

function makeEnvelope() {
  return {
    envelopeVersion: 1,
    algorithm: "AES-256-GCM",
    keyId: "123e4567-e89b-42d3-a456-426614174000",
    keyVersion: 1,
    nonce: "AAAAAAAAAAAAAAAA",
    ciphertext: "AAAAAAAAAAAAAAAAAAAAAA=="
  };
}

let nonceSequence = 0;

async function signedRequest(store, {
  method = "GET",
  action = method === "PUT" ? "write" : "read",
  body,
  revision,
  nonce = (++nonceSequence).toString(16).padStart(32, "0"),
  contentType = "application/json",
  role = "owner",
  canRead = true,
  canWrite = true
} = {}) {
  const claims = { role, canRead, canWrite };
  const timestamp = Date.now();
  const token = await assertion(SECRET, ...IDS, action, method, timestamp, nonce, claims);
  const requestHeaders = headers(...IDS, action, method, timestamp, nonce, token, claims);
  if (revision !== undefined) requestHeaders.set("If-Match", `"${revision}"`);
  if (method === "PUT") requestHeaders.set("Content-Type", contentType);
  return store.fetch(new Request("https://tenant-state.internal/api/tenant-state", {
    method,
    headers: requestHeaders,
    body: method === "PUT" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined
  }));
}

describe("PortfolioTenantDO encrypted state boundary", () => {
  it("rejects missing or expired internal assertions", async () => {
    const store = new PortfolioTenantDO({ storage: new MemoryStorage() }, {});
    const response = await store.fetch(new Request("https://tenant-state.internal/api/tenant-state", {
      headers: {
        "X-Tenant-Id": IDS[0],
        "X-Tenant-Workspace-Id": IDS[1],
        "X-Tenant-Portfolio-Id": IDS[2]
      }
    }));
    expect(response.status).toBe(401);
  });

  it("rejects malformed tenant scopes and unsupported verbs before accepting an assertion", async () => {
    const store = new PortfolioTenantDO(
      { storage: new MemoryStorage() },
      { TENANT_INTERNAL_AUTH_SECRET: SECRET }
    );
    const malformedScope = await store.fetch(new Request(
      "https://tenant-state.internal/api/tenant-state",
      { headers: {
        "X-Tenant-Id": "bad",
        "X-Tenant-Workspace-Id": IDS[1],
        "X-Tenant-Portfolio-Id": IDS[2]
      } }
    ));
    const unsupportedMethod = await store.fetch(new Request(
      "https://tenant-state.internal/api/tenant-state",
      {
        method: "POST",
        headers: {
          "X-Tenant-Id": IDS[0],
          "X-Tenant-Workspace-Id": IDS[1],
          "X-Tenant-Portfolio-Id": IDS[2],
          "X-Tenant-Action": "read"
        }
      }
    ));

    expect(malformedScope.status).toBe(401);
    expect(unsupportedMethod.status).toBe(401);
  });

  it("enforces guest, manager and capability restrictions again at the tenant Durable Object", async () => {
    const store = new PortfolioTenantDO({ storage: new MemoryStorage() }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });
    const guestRead = await signedRequest(store, {
      role: "guest", canRead: true, canWrite: false,
      nonce: "d0000000000000000000000000000000"
    });
    expect(guestRead.status).toBe(403);

    const managerWrite = await signedRequest(store, {
      method: "PUT", role: "manager", canRead: true, canWrite: true,
      body: { envelope: makeEnvelope() }, revision: 0,
      nonce: "d1000000000000000000000000000000"
    });
    expect(managerWrite.status).toBe(403);
  });

  it("rejects role or capability headers changed after the Worker assertion is signed", async () => {
    const store = new PortfolioTenantDO({ storage: new MemoryStorage() }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });
    const timestamp = Date.now();
    const nonce = "d2000000000000000000000000000000";
    const claims = { role: "owner", canRead: true, canWrite: true };
    const token = await assertion(SECRET, ...IDS, "read", "GET", timestamp, nonce, claims);
    const requestHeaders = headers(...IDS, "read", "GET", timestamp, nonce, token, claims);
    requestHeaders.set("X-Tenant-Role", "manager");
    const response = await store.fetch(new Request("https://tenant-state.internal/api/tenant-state", {
      method: "GET", headers: requestHeaders
    }));
    expect(response.status).toBe(401);
  });

  it("rejects replayed assertions, including concurrent reuse", async () => {
    const storage = new MemoryStorage();
    const store = new PortfolioTenantDO({ storage }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });
    const timestamp = Date.now();
    const nonce = "deadbeef1234567890abcdef12345678";
    const token = await assertion(SECRET, ...IDS, "read", "GET", timestamp, nonce);
    const request = new Request("https://tenant-state.internal/api/tenant-state", {
      method: "GET", headers: headers(...IDS, "read", "GET", timestamp, nonce, token)
    });
    const [first, replay] = await Promise.all([store.fetch(request.clone()), store.fetch(request.clone())]);
    expect([first.status, replay.status].sort()).toEqual([401, 404]);
    expect(await storage.get("tenant-state:assertion-nonces:v1")).toHaveLength(1);
    expect((await store.fetch(request.clone())).status).toBe(401);
  });

  it("writes and reads only an opaque AES-GCM envelope with optimistic revision", async () => {
    vi.stubGlobal("crypto", globalThis.crypto);
    const storage = new MemoryStorage();
    const store = new PortfolioTenantDO({ storage }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });
    const envelope = makeEnvelope();

    const write = await signedRequest(store, {
      method: "PUT",
      body: { envelope },
      revision: 0
    });
    expect(write.status).toBe(200);
    expect(await write.json()).toMatchObject({ success: true, revision: 1 });

    expect(await storage.get("tenant-state:v1:tenant-123456:workspace-123456:portfolio-123456"))
      .toEqual(envelope);

    const read = await signedRequest(store, { nonce: "abcdef1234567890abcdef1234567890" });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ envelope });
    expect(read.headers.get("ETag")).toBe('"1"');
  });

  it("stores large encrypted tenant envelopes in bounded chunks and reconstructs them", async () => {
    const storage = new MemoryStorage();
    const store = new PortfolioTenantDO({ storage }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });
    const envelope = { ...makeEnvelope(), ciphertext: "A".repeat(3 * 1024 * 1024) };

    const write = await signedRequest(store, { method: "PUT", body: { envelope }, revision: 0 });
    expect(write.status).toBe(200);
    expect(await write.json()).toMatchObject({ success: true, revision: 1 });

    const recordKey = "tenant-state:v1:" + IDS.join(":");
    const manifest = await storage.get(recordKey);
    expect(manifest).toMatchObject({
      format: "tenant-state-encrypted-chunks-v1",
      revision: 1,
      ciphertextLength: envelope.ciphertext.length
    });
    expect(manifest).not.toHaveProperty("ciphertext");

    const storedChunks = [...storage.values.entries()].filter(([key]) => key.startsWith(recordKey + ":chunk:"));
    expect(storedChunks.length).toBe(manifest.chunkCount);
    for (const [key, value] of storage.values.entries()) {
      expect(new TextEncoder().encode(JSON.stringify(value)).byteLength, key)
        .toBeLessThanOrEqual(MAX_TEST_STORAGE_KEY_BYTES);
    }

    const read = await signedRequest(store, { nonce: "abcdef0123456789abcdef0123456789" });
    expect(read.status).toBe(200);
    expect((await read.json()).envelope).toEqual(envelope);

    const replacement = { ...makeEnvelope(), keyVersion: 2, ciphertext: "B".repeat(3 * 1024 * 1024) };
    const replaceResponse = await signedRequest(store, {
      method: "PUT",
      body: { envelope: replacement },
      revision: 1
    });
    expect(replaceResponse.status).toBe(200);
    expect(await replaceResponse.json()).toMatchObject({ revision: 2 });
    const remainingChunks = [...storage.values.keys()].filter((key) => key.startsWith(recordKey + ":chunk:"));
    expect(remainingChunks).toHaveLength(manifest.chunkCount);
    expect(remainingChunks.every((key) => key.includes(":chunk:2:"))).toBe(true);

    const replacedRead = await signedRequest(store, { nonce: "bcdef0123456789abcdef0123456789a" });
    expect(replacedRead.status).toBe(200);
    expect((await replacedRead.json()).envelope).toEqual(replacement);
  }, 15_000);

  it("serializes concurrent chunked writes with the same expected revision", async () => {
    const storage = new MemoryStorage();
    const store = new PortfolioTenantDO({ storage }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });
    const envelopes = [
      { ...makeEnvelope(), ciphertext: "E".repeat(300 * 1024) },
      { ...makeEnvelope(), keyVersion: 2, ciphertext: "F".repeat(300 * 1024) }
    ];

    const responses = await Promise.all(envelopes.map((envelope) => signedRequest(store, {
      method: "PUT",
      body: { envelope },
      revision: 0
    })));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);

    const conflict = responses.find((response) => response.status === 409);
    expect(await conflict.json()).toMatchObject({
      error: "Tenant state revision conflict.",
      currentRevision: 1
    });

    const recordKey = "tenant-state:v1:" + IDS.join(":");
    const manifest = await storage.get(recordKey);
    expect(manifest.revision).toBe(1);
    const chunks = [...storage.values.keys()].filter((key) => key.startsWith(recordKey + ":chunk:"));
    expect(chunks).toHaveLength(manifest.chunkCount);
    expect(chunks.every((key) => key.includes(":chunk:1:"))).toBe(true);

    const read = await signedRequest(store, { nonce: "e0000000000000000000000000000000" });
    expect(read.status).toBe(200);
    const stored = (await read.json()).envelope;
    expect(envelopes).toContainEqual(stored);
  });

  it("fails closed when a chunk is missing or its digest no longer matches", async () => {
    const missingStorage = new MemoryStorage();
    const missingStore = new PortfolioTenantDO(
      { storage: missingStorage }, { TENANT_INTERNAL_AUTH_SECRET: SECRET }
    );
    const envelope = { ...makeEnvelope(), ciphertext: "C".repeat(3 * 1024 * 1024) };
    const missingWrite = await signedRequest(missingStore, {
      method: "PUT", body: { envelope }, revision: 0
    });
    expect(missingWrite.status).toBe(200);

    const recordKey = "tenant-state:v1:" + IDS.join(":");
    const manifest = await missingStorage.get(recordKey);
    await missingStorage.delete(recordKey + ":chunk:" + manifest.revision + ":0");

    const missingRead = await signedRequest(missingStore, {
      nonce: "cdef0123456789abcdef0123456789ab"
    });
    expect(missingRead.status).toBe(503);
    expect(await missingRead.json()).not.toHaveProperty("envelope");

    const tamperedStorage = new MemoryStorage();
    const tamperedStore = new PortfolioTenantDO(
      { storage: tamperedStorage }, { TENANT_INTERNAL_AUTH_SECRET: SECRET }
    );
    const tamperedWrite = await signedRequest(tamperedStore, {
      method: "PUT", body: { envelope }, revision: 0
    });
    expect(tamperedWrite.status).toBe(200);

    const tamperedManifest = await tamperedStorage.get(recordKey);
    const firstChunkKey = recordKey + ":chunk:" + tamperedManifest.revision + ":0";
    const firstChunk = await tamperedStorage.get(firstChunkKey);
    await tamperedStorage.put(firstChunkKey, "D".repeat(firstChunk.length));

    const tamperedRead = await signedRequest(tamperedStore, {
      nonce: "def0123456789abcdef0123456789abc"
    });
    expect(tamperedRead.status).toBe(503);
    expect(await tamperedRead.json()).not.toHaveProperty("envelope");
  });

  it("rejects raw portfolio snapshots and malformed AES-GCM envelopes without writing", async () => {
    const storage = new MemoryStorage();
    const store = new PortfolioTenantDO({ storage }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });
    const invalidBodies = [
      { snapshot: { positions: {}, balance: 100 } },
      { envelope: { ...makeEnvelope(), keyVersion: 0 } },
      { envelope: { ...makeEnvelope(), nonce: "short" } },
      { envelope: { ...makeEnvelope(), algorithm: "AES-CBC" } },
      { envelope: { ...makeEnvelope(), extra: "not-allowed" } }
    ];

    for (const body of invalidBodies) {
      const response = await signedRequest(store, { method: "PUT", body, revision: 0 });
      expect(response.status).toBe(400);
    }
    expect(await storage.get("tenant-state:assertion-nonces:v1")).toHaveLength(invalidBodies.length);
    expect(storage.values.has("tenant-state:v1:tenant-123456:workspace-123456:portfolio-123456")).toBe(false);
    expect(storage.values.has("tenant-state-revision:v1:tenant-123456:workspace-123456:portfolio-123456")).toBe(false);
  });

  it("fails closed without exposing or overwriting a legacy plaintext snapshot", async () => {
    const storage = new MemoryStorage();
    const key = "tenant-state:v1:tenant-123456:workspace-123456:portfolio-123456";
    const revisionKey = "tenant-state-revision:v1:tenant-123456:workspace-123456:portfolio-123456";
    const legacyPlaintext = { snapshot: { positions: { AAPL: { shares: 10 } }, balance: 100 } };
    await storage.put(key, legacyPlaintext);
    await storage.put(revisionKey, 1);
    const store = new PortfolioTenantDO({ storage }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });

    const read = await signedRequest(store);
    expect(read.status).toBe(503);
    expect(await read.json()).not.toHaveProperty("snapshot");

    const write = await signedRequest(store, {
      method: "PUT",
      body: { envelope: makeEnvelope() },
      revision: 1
    });
    expect(write.status).toBe(503);
    expect(await storage.get(key)).toEqual(legacyPlaintext);
  });

  it("rejects stale writes instead of replacing a newer encrypted snapshot", async () => {
    const storage = new MemoryStorage();
    const key = "tenant-state:v1:tenant-123456:workspace-123456:portfolio-123456";
    const revisionKey = "tenant-state-revision:v1:tenant-123456:workspace-123456:portfolio-123456";
    await storage.put(key, makeEnvelope());
    await storage.put(revisionKey, 4);
    const store = new PortfolioTenantDO({ storage }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });

    const response = await signedRequest(store, {
      method: "PUT",
      body: { envelope: makeEnvelope() },
      revision: 3
    });
    expect(response.status).toBe(409);
    expect(await storage.get(key)).toEqual(makeEnvelope());
    expect(await storage.get(revisionKey)).toBe(4);
  });

  it("rejects a write that becomes stale before its storage transaction", async () => {
    const storage = new MemoryStorage();
    const key = "tenant-state:v1:tenant-123456:workspace-123456:portfolio-123456";
    const revisionKey = "tenant-state-revision:v1:tenant-123456:workspace-123456:portfolio-123456";
    const originalEnvelope = makeEnvelope();
    const concurrentEnvelope = { ...makeEnvelope(), keyVersion: 2 };
    await storage.put(key, originalEnvelope);
    await storage.put(revisionKey, 4);
    const store = new PortfolioTenantDO({ storage }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });
    const transaction = storage.transaction.bind(storage);
    storage.transaction = async (callback) => transaction(async (tx) => {
      await tx.put(key, concurrentEnvelope);
      await tx.put(revisionKey, 5);
      return callback(tx);
    });

    const response = await signedRequest(store, {
      method: "PUT",
      body: { envelope: makeEnvelope() },
      revision: 4
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ currentRevision: 5 });
    expect(await storage.get(key)).toEqual(concurrentEnvelope);
    expect(await storage.get(revisionKey)).toBe(5);
  });

  it("fails closed for orphaned or malformed revisions", async () => {
    const storage = new MemoryStorage();
    const revisionKey = "tenant-state-revision:v1:tenant-123456:workspace-123456:portfolio-123456";
    await storage.put(revisionKey, 3);
    const store = new PortfolioTenantDO({ storage }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });
    const read = await signedRequest(store);
    expect(read.status).toBe(503);
    const write = await signedRequest(store, {
      method: "PUT",
      body: { envelope: makeEnvelope() },
      revision: 3
    });
    expect(write.status).toBe(503);
  });

  it("rejects oversized and non-JSON writes before persistence", async () => {
    const store = new PortfolioTenantDO({ storage: new MemoryStorage() }, { TENANT_INTERNAL_AUTH_SECRET: SECRET });
    const oversized = await signedRequest(store, {
      method: "PUT",
      body: " ".repeat(28 * 1024 * 1024 + 1),
      revision: 0
    });
    expect(oversized.status).toBe(413);
    const wrongContentType = await signedRequest(store, {
      method: "PUT",
      body: { envelope: makeEnvelope() },
      revision: 0,
      contentType: "text/plain"
    });
    expect(wrongContentType.status).toBe(415);
  });
});
