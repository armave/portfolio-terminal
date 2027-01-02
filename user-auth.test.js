import { afterEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import worker from "./worker.js";
import { PortfolioStateDO } from "./state-store.js";
import { BrokerStreamDO } from "./worker/brokerStreamStore.js";
import {
  consumePortfolioStateInternalNonce,
  decodePortfolioStateAssertion,
  isPortfolioSessionIndexCurrent,
  resolvePortfolioSessionLifetime,
  verifyPortfolioStateInternalRequest
} from "./worker/portfolioStateAuth.js";

const INTERNAL_AUTH_SECRET = "durable-object-internal-test-secret-at-least-32-bytes";

async function signInternalRequest(request, secret = INTERNAL_AUTH_SECRET) {
  const url = new URL(request.url);
  const body = await request.clone().arrayBuffer();
  const digest = await webcrypto.subtle.digest("SHA-256", body);
  const bodyDigest = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
  const timestamp = Date.now();
  const nonce = webcrypto.randomUUID().replaceAll("-", "");
  const canonical = [
    request.method.toUpperCase(), url.pathname, url.search,
    bodyDigest, String(timestamp), nonce
  ].join("\n");
  const key = await webcrypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const assertion = Array.from(new Uint8Array(signature), value => value.toString(16).padStart(2, "0")).join("");
  const headers = new Headers(request.headers);
  headers.set("X-Portfolio-State-Timestamp", String(timestamp));
  headers.set("X-Portfolio-State-Nonce", nonce);
  headers.set("X-Portfolio-State-Assertion", assertion);
  return new Request(request, { headers });
}

class MemoryDurableStorage {
  constructor({ strictTransactions = false } = {}) {
    this.values = new Map();
    this.strictTransactions = strictTransactions;
    this.transactionActive = false;
    this.tail = Promise.resolve();
    this.failOnTransactionKey = null;
    this.failNextList = false;
    this.deleteBatchSizes = [];
    this.alarmAt = null;
  }
  async getAlarm() { return this.alarmAt; }
  async setAlarm(timestamp) { this.alarmAt = timestamp; }
  async deleteAlarm() { this.alarmAt = null; }
  assertOutsideTransaction() {
    if (this.strictTransactions && this.transactionActive) {
      throw new Error("Direct Durable Object storage access inside a transaction is forbidden.");
    }
  }
  async get(key) { this.assertOutsideTransaction(); return this.values.get(key); }
  async put(key, value) { this.assertOutsideTransaction(); this.values.set(key, value); }
  async delete(key) {
    this.assertOutsideTransaction();
    if (Array.isArray(key)) {
      this.deleteBatchSizes.push(key.length);
      let deleted = 0;
      for (const item of key) if (this.values.delete(item)) deleted += 1;
      return deleted;
    }
    return this.values.delete(key);
  }
  async list({ prefix = "", limit = Number.POSITIVE_INFINITY, startAfter, end, reverse = false } = {}) {
    this.assertOutsideTransaction();
    if (this.failNextList) {
      this.failNextList = false;
      throw new Error("Injected Durable Object list failure.");
    }
    const entries = [...this.values.entries()]
      .filter(([key]) =>
        key.startsWith(prefix) &&
        (typeof startAfter !== "string" || key > startAfter) &&
        (typeof end !== "string" || key < end)
      )
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    if (reverse) entries.reverse();
    return new Map(entries.slice(0, limit));
  }
  async transaction(callback) {
    const previous = this.tail;
    let release;
    this.tail = new Promise((resolve) => { release = resolve; });
    await previous;
    const working = new Map(this.values);
    this.transactionActive = true;
    const assertCanWrite = (key) => {
      if (this.failOnTransactionKey === key) {
        this.failOnTransactionKey = null;
        throw new Error("Injected Durable Object transaction failure.");
      }
    };
    try {
      const result = await callback({
        get: async (key) => working.get(key),
        put: async (key, value) => { assertCanWrite(key); working.set(key, value); },
        delete: async (key) => { assertCanWrite(key); working.delete(key); }
      });
      this.values = working;
      return result;
    } finally {
      this.transactionActive = false;
      release();
    }
  }
}

function createStore(env = {}, strictTransactions = false) {
  const storage = new MemoryDurableStorage({ strictTransactions });
  const storeEnv = { TENANT_INTERNAL_AUTH_SECRET: INTERNAL_AUTH_SECRET, ...env };
  return { store: new PortfolioStateDO({ storage }, storeEnv), storage };
}

function createBrokerStreamStore(env = {}, strictTransactions = false) {
  const { store: portfolioState, storage } = createStore(env, strictTransactions);
  return {
    store: new BrokerStreamDO(portfolioState.ctx, portfolioState.env),
    storage
  };
}

function request(store, path, body, token, headers = {}) {
  const requestHeaders = { "Content-Type": "application/json", ...headers };
  if (token) requestHeaders.Authorization = "Bearer " + token;
  return store.fetch(new Request("https://durable.test" + path, {
    method: "POST",
    headers: requestHeaders,
    body: JSON.stringify(body)
  }));
}

async function bootstrap(store) {
  const response = await request(store, "/api/auth/bootstrap", {
    name: "Primary Admin",
    password: "a-long-password-123"
  }, undefined, {
    "X-Bootstrap-Authorized": "true",
    "X-Workspace-Encryption-Key": "legacy-shared-cloud-key"
  });
  expect(response.status).toBe(201);
  return response.json();
}

async function sessionStorageKey(token) {
  const digest = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hex = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
  return "auth:session:" + hex;
}

describe("checked PortfolioStateDO authentication and session contracts", () => {
  const ttlPolicy = {
    adminSessionTtlMs: 30 * 24 * 60 * 60 * 1000,
    guestSessionTtlMs: 30 * 24 * 60 * 60 * 1000,
    adminPreviewSessionTtlMs: 30 * 60 * 1000,
    legacyGuestSessionTtlMs: 7 * 24 * 60 * 60 * 1000
  };

  it("accepts only a complete 32-byte hexadecimal internal assertion", () => {
    const decoded = decodePortfolioStateAssertion("A".repeat(64));
    expect(decoded).toBeInstanceOf(Uint8Array);
    expect(decoded).toHaveLength(32);
    expect(decoded.every((byte) => byte === 0xaa)).toBe(true);
    expect(decodePortfolioStateAssertion("a".repeat(63))).toBeNull();
    expect(decodePortfolioStateAssertion("a".repeat(64) + "00")).toBeNull();
    expect(decodePortfolioStateAssertion("g".repeat(64))).toBeNull();
    expect(decodePortfolioStateAssertion(null)).toBeNull();
  });

  it("fails closed on stale, missing, malformed and oversized session indexes", () => {
    const sessionKey = "auth:session:abc";
    const index = {
      version: 1,
      generation: 4,
      sessions: [{ key: sessionKey, issuedAt: 100, expiresAt: 200 }]
    };
    expect(isPortfolioSessionIndexCurrent(index, 4, sessionKey, 5)).toBe(true);
    expect(isPortfolioSessionIndexCurrent(index, 3, sessionKey, 5)).toBe(false);
    expect(isPortfolioSessionIndexCurrent(index, 4, "auth:session:missing", 5)).toBe(false);
    expect(isPortfolioSessionIndexCurrent({ ...index, sessions: Array(6).fill({ key: sessionKey }) }, 4, sessionKey, 5)).toBe(false);
    expect(isPortfolioSessionIndexCurrent({ ...index, generation: Number.NaN }, 4, sessionKey, 5)).toBe(false);
    expect(isPortfolioSessionIndexCurrent(null, undefined, sessionKey, 5)).toBe(true);
    expect(isPortfolioSessionIndexCurrent(undefined, 0, sessionKey, 5)).toBe(true);
    expect(isPortfolioSessionIndexCurrent(undefined, 1, sessionKey, 5)).toBe(false);
  });

  it("resolves the existing admin, guest-legacy and preview absolute-expiry policies", () => {
    const now = Date.now();
    const adminLifetime = resolvePortfolioSessionLifetime(
      { issuedAt: now - 1_000, expiresAt: null },
      "admin",
      false,
      now,
      ttlPolicy
    );
    expect(adminLifetime).toEqual({
      issuedAt: now - 1_000,
      expiresAt: now - 1_000 + ttlPolicy.adminSessionTtlMs
    });

    const legacyGuestExpiry = now - 1_000;
    const guestLifetime = resolvePortfolioSessionLifetime(
      { expiresAt: legacyGuestExpiry },
      "guest",
      false,
      now,
      ttlPolicy
    );
    expect(guestLifetime).toEqual({
      issuedAt: legacyGuestExpiry - ttlPolicy.legacyGuestSessionTtlMs,
      expiresAt: legacyGuestExpiry - ttlPolicy.legacyGuestSessionTtlMs + ttlPolicy.guestSessionTtlMs
    });

    expect(resolvePortfolioSessionLifetime(
      { issuedAt: now - 1_000, expiresAt: now + 10 * 60 * 1000 },
      "guest",
      true,
      now,
      ttlPolicy
    )).toEqual({
      issuedAt: now - 1_000,
      expiresAt: now + 10 * 60 * 1000
    });
    expect(resolvePortfolioSessionLifetime(
      { issuedAt: now - 1_000, expiresAt: null },
      "guest",
      true,
      now,
      ttlPolicy
    )).toBeNull();
    expect(resolvePortfolioSessionLifetime(
      { issuedAt: now - ttlPolicy.adminSessionTtlMs - 1, expiresAt: null },
      "admin",
      false,
      now,
      ttlPolicy
    )).toBeNull();
    expect(resolvePortfolioSessionLifetime(
      { issuedAt: "not-a-timestamp", expiresAt: null },
      "admin",
      false,
      now,
      ttlPolicy
    )).toBeNull();
  });

  it("atomically consumes internal assertion nonces and rejects replay or corrupt ledgers", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { storage } = createStore();
    const now = Date.now();
    const key = "portfolio-state:test-internal-nonces";
    const nonce = "a".repeat(32);

    await expect(consumePortfolioStateInternalNonce(
      storage, key, nonce, now + 60_000, 4_096, now
    )).resolves.toBe(true);
    await expect(consumePortfolioStateInternalNonce(
      storage, key, nonce, now + 60_000, 4_096, now
    )).resolves.toBe(false);
    expect(await storage.get(key)).toEqual([{ nonce, expiresAt: now + 60_000 }]);

    const metadataEntry = { nonce: "c".repeat(32), expiresAt: now + 30_000, source: "legacy-compatible-metadata" };
    await storage.put(key, [metadataEntry]);
    await expect(consumePortfolioStateInternalNonce(
      storage, key, "d".repeat(32), now + 60_000, 4_096, now
    )).resolves.toBe(true);
    expect(await storage.get(key)).toEqual([
      metadataEntry,
      { nonce: "d".repeat(32), expiresAt: now + 60_000 }
    ]);

    await storage.put(key, [{ nonce: "corrupt", expiresAt: "not-a-number" }]);
    await expect(consumePortfolioStateInternalNonce(
      storage, key, "b".repeat(32), now + 60_000, 4_096, now
    )).resolves.toBe(false);
    expect(await storage.get(key)).toEqual([{ nonce: "corrupt", expiresAt: "not-a-number" }]);
  });

  it("verifies signed internal requests before atomically consuming their nonce", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { storage } = createStore();
    const storageKey = "portfolio-state:test-verified-internal-nonces";
    const request = await signInternalRequest(new Request(
      "https://durable.test/internal/state-probe?scope=metadata",
      { method: "POST", body: JSON.stringify({ revision: 7 }) }
    ));
    const options = {
      request,
      secret: INTERNAL_AUTH_SECRET,
      assertionTtlMs: 60_000,
      maxBodyBytes: 1_024,
      storage,
      storageKey,
      maxNonceEntries: 4_096,
      now: Date.now()
    };

    await expect(verifyPortfolioStateInternalRequest(options)).resolves.toBe(true);
    await expect(verifyPortfolioStateInternalRequest({
      ...options,
      request: request.clone()
    })).resolves.toBe(false);
    expect(await storage.get(storageKey)).toEqual([{
      nonce: request.headers.get("X-Portfolio-State-Nonce"),
      expiresAt: expect.any(Number)
    }]);
  });

  it("rejects expired, non-internal, oversized and incorrectly signed requests without consuming nonces", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { storage } = createStore();
    const storageKey = "portfolio-state:test-rejected-internal-nonces";
    const common = {
      secret: INTERNAL_AUTH_SECRET,
      assertionTtlMs: 60_000,
      maxBodyBytes: 32,
      storage,
      storageKey,
      maxNonceEntries: 4_096,
      now: Date.now()
    };

    const validRequest = await signInternalRequest(new Request(
      "https://durable.test/internal/state-probe",
      { method: "POST", body: "{}" }
    ));
    await expect(verifyPortfolioStateInternalRequest({
      ...common,
      request: validRequest,
      now: Date.now() + 60_001
    })).resolves.toBe(false);
    await expect(verifyPortfolioStateInternalRequest({
      ...common,
      request: validRequest,
      secret: "a-different-test-secret-that-is-long-enough"
    })).resolves.toBe(false);

    const nonInternal = await signInternalRequest(new Request(
      "https://durable.test/api/state",
      { method: "POST", body: "{}" }
    ));
    await expect(verifyPortfolioStateInternalRequest({
      ...common,
      request: nonInternal
    })).resolves.toBe(false);

    const oversized = await signInternalRequest(new Request(
      "https://durable.test/internal/state-probe",
      { method: "POST", body: "x".repeat(33) }
    ));
    await expect(verifyPortfolioStateInternalRequest({
      ...common,
      request: oversized
    })).resolves.toBe(false);

    expect(await storage.get(storageKey)).toBeUndefined();
  });
});

describe("Durable Object account authentication", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns an authenticated administrator startup bundle with the shared key and revisioned encrypted state", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    await store.ensureInitialized();
    const encryptedState = { encryptedPayload: "aesgcm:v2:encrypted-admin-state" };
    await storage.put("record", {
      payload: JSON.stringify(encryptedState),
      revision: 12
    });

    const response = await store.fetch(new Request("https://durable.test/api/auth/startup-bundle", {
      headers: { Authorization: "Bearer " + admin.token }
    }));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      user: expect.objectContaining({ id: admin.user.id, role: "admin" }),
      cloudKey: "legacy-shared-cloud-key",
      state: encryptedState,
      stateRevision: 12
    });
  });

  it("returns a metadata-only startup bundle when the authenticated cloud revision matches the client hint", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    await store.ensureInitialized();
    // No payload is present: a matching revision must be answered from the
    // record manifest and must not attempt chunk/payload reconstruction.
    await storage.put("record", { revision: 12 });

    const response = await store.fetch(new Request(
      "https://durable.test/api/auth/startup-bundle?stateRevision=12",
      { headers: { Authorization: "Bearer " + admin.token } }
    ));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      user: expect.objectContaining({ id: admin.user.id, role: "admin" }),
      cloudKey: "legacy-shared-cloud-key",
      state: null,
      stateRevision: 12,
      stateUnchanged: true,
      statePresent: true
    });
  });

  it("returns the complete encrypted state when the client revision hint is stale", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    await store.ensureInitialized();
    const encryptedState = { encryptedPayload: "aesgcm:v2:latest-state" };
    await storage.put("record", { payload: JSON.stringify(encryptedState), revision: 13 });

    const response = await store.fetch(new Request(
      "https://durable.test/api/auth/startup-bundle?stateRevision=12",
      { headers: { Authorization: "Bearer " + admin.token } }
    ));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      user: expect.objectContaining({ id: admin.user.id, role: "admin" }),
      cloudKey: "legacy-shared-cloud-key",
      state: encryptedState,
      stateRevision: 13
    });
  });

  it("returns only the authenticated guest projection and ledger in a guest startup bundle", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Startup Bundle Guest",
      password: "another-long-password-123",
      role: "guest"
    }, admin.token);
    expect(created.status).toBe(201);
    const guest = (await created.json()).user;
    const login = await request(store, "/api/auth/login", {
      name: guest.name,
      password: "another-long-password-123"
    });
    expect(login.status).toBe(200);
    const guestSession = await login.json();

    const snapshot = {
      updatedAt: 1_800_000_000_000,
      tranches: [{ id: "guest-tranche-1", ticker: "AAPL", quantity: 2 }]
    };
    const ledger = [{
      assignmentId: "guest-assignment-1",
      trancheId: "guest-tranche-1",
      ticker: "AAPL",
      status: "active",
      assignedQuantity: 2,
      openQuantity: 2
    }];
    await storage.put("guest-portfolio:" + guest.id, {
      encryptedSnapshot: await store.encryptGuestProjection(snapshot),
      encryptedLedger: await store.encryptGuestPayload({ updatedAt: 1_800_000_000_100, records: ledger }),
      revision: 4
    });

    const response = await store.fetch(new Request("https://durable.test/api/auth/startup-bundle", {
      headers: { Authorization: "Bearer " + guestSession.token }
    }));

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.user).toMatchObject({ id: guest.id, role: "guest" });
    expect(payload.guestPortfolio).toEqual({
      snapshot,
      ledger,
      ledgerUpdatedAt: 1_800_000_000_100,
      revision: 4
    });
    expect(payload).not.toHaveProperty("cloudKey");
    expect(payload).not.toHaveProperty("state");
    expect(payload).not.toHaveProperty("stateRevision");
  });

  it("rejects invalid or expired startup-bundle credentials with the existing /me 401 response", async () => {
    const { store } = createStore();
    const response = await store.fetch(new Request("https://durable.test/api/auth/startup-bundle", {
      headers: { Authorization: "Bearer expired-or-invalid-token" }
    }));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Authentication required." });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("uses the Durable Object transaction handle for every account mutation transaction", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore({}, true);
    const admin = await bootstrap(store);

    const language = await request(store, "/api/auth/me", { language: "ru" }, admin.token);
    expect(language.status).toBe(200);
    expect((await language.json()).user.language).toBe("ru");

    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Strict Transaction Guest",
      password: "another-long-password-123"
    }, admin.token);
    expect(created.status).toBe(201);

    const guest = (await created.json()).user;
    const guestLogin = await request(store, "/api/auth/login", {
      name: guest.name,
      password: "another-long-password-123"
    });
    expect(guestLogin.status).toBe(200);
    const guestSession = await guestLogin.json();

    const roleUpdated = await request(store, "/api/auth/users", {
      action: "update",
      id: guest.id,
      role: "admin"
    }, admin.token);
    expect(roleUpdated.status).toBe(200);
    expect((await request(store, "/api/auth/verify", {}, guestSession.token)).status).toBe(401);

    const updated = await request(store, "/api/auth/users", {
      action: "update",
      id: guest.id,
      language: "ru"
    }, admin.token);
    expect(updated.status).toBe(200);
    expect((await updated.json()).user.language).toBe("ru");

    // The read path triggers lazy shared-record initialization and its
    // conditional migration transaction.
    const initialized = await store.fetch(new Request("https://durable.test/api/state", {
      headers: { Authorization: "Bearer " + admin.token }
    }));
    expect(initialized.status).toBe(404);
  });

  it("rolls back user, guest projection and sessions together when account update fails", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Atomic Update Guest",
      password: "another-long-password-123"
    }, admin.token);
    const guest = (await created.json()).user;
    const login = await request(store, "/api/auth/login", {
      name: guest.name,
      password: "another-long-password-123"
    });
    const guestSession = await login.json();
    const projectionKey = "guest-portfolio:" + guest.id;
    await storage.put(projectionKey, { encryptedSnapshot: "preserve-me" });

    storage.failOnTransactionKey = projectionKey;
    await expect(request(store, "/api/auth/users", {
      action: "update",
      id: guest.id,
      role: "admin"
    }, admin.token)).rejects.toThrow("Injected Durable Object transaction failure.");

    const storedGuest = (await storage.get("auth:users")).find((user) => user.id === guest.id);
    expect(storedGuest.role).toBe("guest");
    expect(await storage.get(projectionKey)).toEqual({ encryptedSnapshot: "preserve-me" });
    expect((await request(store, "/api/auth/verify", {}, guestSession.token)).status).toBe(200);
  });

  it("creates one initial admin account and persists only a salted password hash", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const session = await bootstrap(store);
    expect(session.user).toMatchObject({ name: "Primary Admin", role: "admin" });
    expect(session.token).toMatch(/^[a-f0-9]{64}$/);
    const users = await storage.get("auth:users");
    expect(users[0]).not.toHaveProperty("password");
    expect(users[0].salt).toMatch(/^[a-f0-9]{32}$/);
    expect(users[0].passwordHash).toMatch(/^[a-f0-9]{64}$/);

    const duplicate = await request(store, "/api/auth/bootstrap", {
      name: "Second Admin",
      password: "another-long-password-123"
    }, undefined, {
      "X-Bootstrap-Authorized": "true",
      "X-Workspace-Encryption-Key": "legacy-shared-cloud-key"
    });
    expect(duplicate.status).toBe(409);
  });


  it("returns the stable shared encryption key only to an active account session", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const session = await bootstrap(store);
    expect(await storage.get("auth:cloud-encryption-key")).toBe("legacy-shared-cloud-key");

    const result = await store.fetch(new Request("https://durable.test/api/auth/cloud-key", {
      headers: { Authorization: "Bearer " + session.token }
    }));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ key: "legacy-shared-cloud-key" });

    const denied = await store.fetch(new Request("https://durable.test/api/auth/cloud-key"));
    expect(denied.status).toBe(401);
  });

  it("shares the bounded login throttle across different usernames from the same IP", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    await bootstrap(store);
    const ipAddress = "198.51.100.24";
    const digest = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(ipAddress));
    const ipHash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
    await storage.put("auth:login-rate-limit:v1", {
      version: 1,
      buckets: {
        [ipHash]: { count: 9, expiresAt: Date.now() + 15 * 60 * 1000, lastAttemptAt: Date.now() }
      }
    });

    const wrongName = await request(store, "/api/auth/login", {
      name: "random-user-1",
      password: "incorrect-password"
    }, undefined, { "CF-Connecting-IP": ipAddress });
    expect(wrongName.status).toBe(401);

    const validNameSameIp = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "a-long-password-123"
    }, undefined, { "CF-Connecting-IP": ipAddress });
    expect(validNameSameIp.status).toBe(429);
    expect(validNameSameIp.headers.get("Retry-After")).toBeTruthy();

    const stored = await storage.get("auth:login-rate-limit:v1");
    expect(Object.keys(stored.buckets)).toEqual([ipHash]);
    expect([...storage.values.keys()].filter((key) => key.startsWith("auth:login-failure:"))).toHaveLength(0);
  }, 15_000);

  it("admits a new IP by evicting only the least-recently-used throttle bucket", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    await bootstrap(store);
    const buckets = {};
    for (let index = 0; index < 1024; index++) {
      buckets["ip-" + index] = {
        count: 1,
        expiresAt: Date.now() + 15 * 60 * 1000,
        lastAttemptAt: Date.now() - index
      };
    }
    await storage.put("auth:login-rate-limit:v1", { version: 1, buckets });
    const ipAddress = "203.0.113.250";

    const response = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "a-long-password-123"
    }, undefined, { "CF-Connecting-IP": ipAddress });
    expect(response.status).toBe(200);
    const stored = await storage.get("auth:login-rate-limit:v1");
    expect(Object.keys(stored.buckets)).toHaveLength(1023);
    expect(stored.buckets).not.toHaveProperty("ip-1023");
    expect(stored.buckets).toHaveProperty("ip-0");
  });

  it("releases only the successful login attempt and preserves earlier failed attempts", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    await bootstrap(store);
    const ipAddress = "198.51.100.88";
    const digest = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(ipAddress));
    const ipHash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
    await storage.put("auth:login-rate-limit:v1", {
      version: 1,
      buckets: {
        [ipHash]: { count: 4, expiresAt: Date.now() + 15 * 60 * 1000, lastAttemptAt: Date.now() - 1_000 }
      }
    });

    const response = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "a-long-password-123"
    }, undefined, { "CF-Connecting-IP": ipAddress });

    expect(response.status).toBe(200);
    expect((await storage.get("auth:login-rate-limit:v1")).buckets[ipHash].count).toBe(4);
  });

  it("cleans old unbounded username/IP lockout keys in bounded batches", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    await bootstrap(store);
    await storage.put("auth:login-failure:old-1", { count: 10, expiresAt: Date.now() - 1 });
    await storage.put("auth:login-failure:old-2", { count: 2, expiresAt: Date.now() - 1 });

    const login = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "a-long-password-123"
    }, undefined, { "CF-Connecting-IP": "192.0.2.10" });
    expect(login.status).toBe(200);
    expect(await storage.get("auth:login-failure:old-1")).toBeUndefined();
    expect(await storage.get("auth:login-failure:old-2")).toBeUndefined();
    expect(await storage.get("migration:login-failure-records-cleaned-v1")).toBe(true);
    expect(await storage.get("auth:login-rate-limit:v1")).toBeUndefined();
  });

  it("rejects malformed account names and passwords before PBKDF2 verification", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    await bootstrap(store);
    const shortName = await request(store, "/api/auth/login", { name: "x", password: "wrong-password" });
    expect(shortName.status).toBe(400);
    const shortPassword = await request(store, "/api/auth/login", { name: "Primary Admin", password: "12345" });
    expect(shortPassword.status).toBe(400);
  });

  it("creates guest users by default and blocks guest account administration", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Viewer",
      password: "another-long-password-123"
    }, admin.token);
    expect(created.status).toBe(201);
    expect((await created.json()).user.role).toBe("guest");

    const login = await request(store, "/api/auth/login", {
      name: "viewer",
      password: "another-long-password-123"
    });
    expect(login.status).toBe(200);
    const guest = await login.json();
    const denied = await request(store, "/api/auth/users", {
      action: "create",
      name: "Not Allowed",
      password: "another-long-password-123",
      role: "admin"
    }, guest.token);
    expect(denied.status).toBe(403);
  });

  it("deletes guest accounts atomically, revokes tenant access and reports only completed cleanup", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Tenant Guest",
      password: "another-long-password-123"
    }, admin.token);
    expect(created.status).toBe(201);
    const guest = (await created.json()).user;

    const directoryResponse = await store.fetch(new Request("https://durable.test/api/tenants", {
      headers: { Authorization: "Bearer " + admin.token }
    }));
    expect(directoryResponse.status).toBe(200);
    const tenantResponse = await request(store, "/api/tenants", {
      name: "Guest Access Test"
    }, admin.token);
    expect(tenantResponse.status).toBe(201);
    const tenant = await tenantResponse.json();
    const granted = await request(store, "/api/tenants/" + tenant.tenant.id + "/memberships", {
      userId: guest.id,
      role: "guest",
      portfolioIds: [tenant.portfolio.id]
    }, admin.token);
    expect(granted.status).toBe(200);

    const guestLogin = await request(store, "/api/auth/login", {
      name: guest.name,
      password: "another-long-password-123"
    });
    expect(guestLogin.status).toBe(200);
    const guestSession = await guestLogin.json();
    await storage.put("guest-portfolio:" + guest.id, {
      encryptedSnapshot: "synthetic-snapshot",
      encryptedLedger: "synthetic-assignment-history"
    });

    const deleted = await request(store, "/api/auth/users", {
      action: "delete",
      id: guest.id
    }, admin.token);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({
      success: true,
      deletedSurfaces: ["account", "guest-projection"],
      revokedSurfaces: ["sessions", "tenant-memberships"]
    });

    expect((await storage.get("auth:users")).some((user) => user.id === guest.id)).toBe(false);
    expect(await storage.get("guest-portfolio:" + guest.id)).toBeUndefined();
    const directory = await storage.get("tenant:directory:v1");
    expect(directory.memberships.filter((membership) => membership.userId === guest.id)
      .every((membership) => membership.status === "revoked")).toBe(true);
    expect(directory.grants.filter((grant) => grant.userId === guest.id)
      .every((grant) => grant.status === "revoked")).toBe(true);
    expect(directory.revision).toBeGreaterThan(tenant.revision);

    const audit = [...storage.values.entries()]
      .filter(([key]) => key.startsWith("tenant:audit:v1:"))
      .map(([, value]) => value)
      .find((entry) => entry.type === "account_tenant_access_revoked" && entry.targetUserId === guest.id);
    expect(audit).toMatchObject({ revokedMemberships: 2, revokedGrants: 2, actorUserId: admin.user.id });

    const revokedSession = await request(store, "/api/auth/verify", {}, guestSession.token);
    expect(revokedSession.status).toBe(401);
  });

  it("blocks deleting the active owner of a non-legacy tenant", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Separate Tenant Owner",
      password: "another-long-password-123",
      role: "admin"
    }, admin.token);
    expect(created.status).toBe(201);
    const owner = (await created.json()).user;
    const ownerLogin = await request(store, "/api/auth/login", {
      name: owner.name,
      password: "another-long-password-123"
    });
    expect(ownerLogin.status).toBe(200);
    const ownerSession = await ownerLogin.json();

    const directoryResponse = await store.fetch(new Request("https://durable.test/api/tenants", {
      headers: { Authorization: "Bearer " + ownerSession.token }
    }));
    expect(directoryResponse.status).toBe(200);
    const tenantResponse = await request(store, "/api/tenants", {
      name: "Owned Tenant"
    }, ownerSession.token);
    expect(tenantResponse.status).toBe(201);

    const deleted = await request(store, "/api/auth/users", {
      action: "delete",
      id: owner.id
    }, admin.token);
    expect(deleted.status).toBe(409);
    expect(await deleted.json()).toMatchObject({
      error: "This account owns a separate tenant. Transfer or archive that tenant before deleting its owner account."
    });
    expect((await storage.get("auth:users")).some((user) => user.id === owner.id)).toBe(true);
    expect((await request(store, "/api/auth/verify", {}, ownerSession.token)).status).toBe(200);
  });

  it("fails closed when tenant access records are malformed and leaves the account and sessions intact", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Recovery Blocked Guest",
      password: "another-long-password-123"
    }, admin.token);
    const guest = (await created.json()).user;
    const guestLogin = await request(store, "/api/auth/login", {
      name: guest.name,
      password: "another-long-password-123"
    });
    const guestSession = await guestLogin.json();
    await storage.put("tenant:directory:v1", { version: 1, revision: "malformed" });

    const deleted = await request(store, "/api/auth/users", {
      action: "delete",
      id: guest.id
    }, admin.token);
    expect(deleted.status).toBe(503);
    expect((await storage.get("auth:users")).some((user) => user.id === guest.id)).toBe(true);
    expect((await request(store, "/api/auth/verify", {}, guestSession.token)).status).toBe(200);
  });

  it("issues a short-lived, read-only guest preview token bound to the active admin session", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Preview Guest",
      password: "another-long-password-123"
    }, admin.token);
    expect(created.status).toBe(201);
    const guest = (await created.json()).user;
    const guestLogin = await request(store, "/api/auth/login", {
      name: guest.name,
      password: "another-long-password-123"
    });
    const guestSession = await guestLogin.json();
    const guestIndexBefore = await storage.get("auth:user-sessions:" + guest.id);

    const started = await request(store, "/api/auth/preview", { userId: guest.id }, admin.token);
    expect(started.status).toBe(201);
    const preview = await started.json();
    expect(preview.user).toMatchObject({ id: guest.id, role: "guest" });
    expect(preview.token).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.expiresAt - Date.now()).toBeLessThanOrEqual(30 * 60 * 1000);
    const previewKey = await sessionStorageKey(preview.token);
    expect(await storage.get(previewKey)).toMatchObject({
      userId: guest.id,
      sessionType: "admin-preview",
      parentAdminUserId: admin.user.id
    });
    expect((await storage.get("auth:user-sessions:" + guest.id)).sessions)
      .toEqual(guestIndexBefore.sessions);

    const previewMe = await store.fetch(new Request("https://durable.test/api/auth/me", {
      headers: { Authorization: "Bearer " + preview.token }
    }));
    expect(await previewMe.json()).toMatchObject({
      user: {
        id: guest.id,
        role: "guest",
        isImpersonating: true,
        impersonatedById: admin.user.id,
        impersonatedByName: admin.user.name
      }
    });

    const deniedLanguageChange = await request(store, "/api/auth/me", { language: "ru" }, preview.token);
    expect(deniedLanguageChange.status).toBe(403);
    const deniedDirectoryRead = await store.fetch(new Request("https://durable.test/api/auth/users", {
      headers: { Authorization: "Bearer " + preview.token }
    }));
    expect(deniedDirectoryRead.status).toBe(403);

    const returned = await request(store, "/api/auth/preview/return", {}, preview.token);
    expect(returned.status).toBe(200);
    expect(await returned.json()).toEqual({ success: true });
    expect(await storage.get(previewKey)).toBeUndefined();
    const invalidPreview = await store.fetch(new Request("https://durable.test/api/auth/me", {
      headers: { Authorization: "Bearer " + preview.token }
    }));
    expect(invalidPreview.status).toBe(401);
    const adminStillValid = await store.fetch(new Request("https://durable.test/api/auth/me", {
      headers: { Authorization: "Bearer " + admin.token }
    }));
    expect(await adminStillValid.json()).toMatchObject({ user: { id: admin.user.id, role: "admin" } });
    expect(await storage.get("auth:user-sessions:" + guest.id)).toMatchObject(guestIndexBefore);
    expect(guestSession.token).toBeTruthy();
  });

  it("prevents guest/admin impersonation and revokes a preview when its parent admin session ends", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const admin = await bootstrap(store);
    const secondAdmin = await request(store, "/api/auth/users", {
      action: "create",
      name: "Second Admin",
      password: "another-long-password-123",
      role: "admin"
    }, admin.token);
    const secondAdminUser = (await secondAdmin.json()).user;
    const guestCreated = await request(store, "/api/auth/users", {
      action: "create",
      name: "Target Guest",
      password: "another-long-password-123"
    }, admin.token);
    const guest = (await guestCreated.json()).user;

    const adminTarget = await request(store, "/api/auth/preview", { userId: secondAdminUser.id }, admin.token);
    expect(adminTarget.status).toBe(400);
    const guestLogin = await request(store, "/api/auth/login", {
      name: guest.name,
      password: "another-long-password-123"
    });
    const guestSession = await guestLogin.json();
    const guestAttempt = await request(store, "/api/auth/preview", { userId: guest.id }, guestSession.token);
    expect(guestAttempt.status).toBe(403);

    const started = await request(store, "/api/auth/preview", { userId: guest.id }, admin.token);
    const preview = await started.json();
    const logout = await request(store, "/api/auth/logout", {}, admin.token);
    expect(logout.status).toBe(200);
    const previewMe = await store.fetch(new Request("https://durable.test/api/auth/me", {
      headers: { Authorization: "Bearer " + preview.token }
    }));
    expect(previewMe.status).toBe(401);
  });

  it("rejects incorrect passwords and does not allow the final admin to be demoted", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const admin = await bootstrap(store);
    const wrongPassword = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "incorrect-password"
    });
    expect(wrongPassword.status).toBe(401);

    const demote = await request(store, "/api/auth/users", {
      action: "update",
      id: admin.user.id,
      name: admin.user.name,
      role: "guest"
    }, admin.token);
    expect(demote.status).toBe(409);
  });

  it("issues administrator sessions with a finite 30-day absolute expiry", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const before = Date.now();
    const session = await bootstrap(store);
    const sessionKey = await sessionStorageKey(session.token);
    const stored = await storage.get(sessionKey);
    const thirtyDays = 30 * 24 * 60 * 60 * 1000;

    expect(session.expiresAt).toBeGreaterThanOrEqual(before + thirtyDays);
    expect(session.expiresAt).toBeLessThanOrEqual(Date.now() + thirtyDays);
    expect(stored).toMatchObject({
      userId: session.user.id,
      issuedAt: expect.any(Number),
      expiresAt: session.expiresAt,
      sessionVersion: 1
    });
    expect(session.expiresAt - stored.issuedAt).toBe(thirtyDays);

    const verify = await request(store, "/api/auth/verify", {}, session.token);
    expect(verify.status).toBe(200);
  });

  it("migrates legacy administrator expiry from issuedAt and rejects sessions without a trustworthy issue time", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const sessionKey = await sessionStorageKey(admin.token);
    const issuedAt = Date.now() - 5 * 24 * 60 * 60 * 1000;
    const legacy = await storage.get(sessionKey);
    await storage.put(sessionKey, { ...legacy, issuedAt, expiresAt: null });

    const migrated = await request(store, "/api/auth/verify", {}, admin.token);
    expect(migrated.status).toBe(200);
    expect(await storage.get(sessionKey)).toMatchObject({
      issuedAt,
      expiresAt: issuedAt + 30 * 24 * 60 * 60 * 1000,
      sessionVersion: 1
    });

    const secondLogin = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "a-long-password-123"
    });
    expect(secondLogin.status).toBe(200);
    const secondSession = await secondLogin.json();
    const secondKey = await sessionStorageKey(secondSession.token);
    const secondStored = await storage.get(secondKey);
    const { issuedAt: _discardedIssueTime, ...withoutIssueTime } = secondStored;
    await storage.put(secondKey, withoutIssueTime);

    const rejected = await request(store, "/api/auth/verify", {}, secondSession.token);
    expect(rejected.status).toBe(401);
    expect(await storage.get(secondKey)).toBeUndefined();
  });

  it("rejects administrator sessions after 30 days even when their stored expiry is null", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const sessionKey = await sessionStorageKey(admin.token);
    const stored = await storage.get(sessionKey);
    const issuedAt = Date.now() - 30 * 24 * 60 * 60 * 1000 - 1;
    await storage.put(sessionKey, { ...stored, issuedAt, expiresAt: null });

    const verify = await request(store, "/api/auth/verify", {}, admin.token);
    expect(verify.status).toBe(401);
    expect(await storage.get(sessionKey)).toBeUndefined();
  });

  it("keeps at most five active sessions per user and evicts the oldest session", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const first = await bootstrap(store);
    const sessions = [first];

    for (let index = 0; index < 5; index += 1) {
      const login = await request(store, "/api/auth/login", {
        name: "Primary Admin",
        password: "a-long-password-123"
      });
      expect(login.status).toBe(200);
      sessions.push(await login.json());
    }

    const indexRecord = await storage.get("auth:user-sessions:" + first.user.id);
    expect(indexRecord.sessions).toHaveLength(5);
    expect(indexRecord.sessions.map((entry) => entry.key)).not.toContain(await sessionStorageKey(first.token));

    const oldest = await request(store, "/api/auth/verify", {}, first.token);
    expect(oldest.status).toBe(401);
    for (const session of sessions.slice(1)) {
      const valid = await request(store, "/api/auth/verify", {}, session.token);
      expect(valid.status).toBe(200);
    }
  });

  it("cleans expired and orphaned session records in bounded resumable batches", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    for (let index = 0; index < 205; index += 1) {
      const key = "auth:session:" + String(index).padStart(4, "0");
      await storage.put(key, {
        userId: "deleted-user-" + index,
        issuedAt: Date.now() - 40 * 24 * 60 * 60 * 1000,
        expiresAt: Date.now() - 10 * 24 * 60 * 60 * 1000
      });
    }

    expect(await store.cleanupExpiredSessions({ force: true })).toBe(100);
    expect([...storage.values.keys()].filter((key) => key.startsWith("auth:session:"))).toHaveLength(105);
    expect(await storage.get("maintenance:auth-session-cleanup-cursor:v1")).toBe("auth:session:0099");

    expect(await store.cleanupExpiredSessions({ force: true })).toBe(100);
    expect([...storage.values.keys()].filter((key) => key.startsWith("auth:session:"))).toHaveLength(5);
    expect(await store.cleanupExpiredSessions({ force: true })).toBe(5);
    expect([...storage.values.keys()].filter((key) => key.startsWith("auth:session:"))).toHaveLength(0);
    expect(await storage.get("maintenance:auth-session-cleanup-cursor:v1")).toBeUndefined();
  });


  it("caches per-user session indexes and coalesces invalid session deletion by batch", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const first = await bootstrap(store);
    const secondResponse = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "a-long-password-123"
    });
    expect(secondResponse.status).toBe(200);
    const second = await secondResponse.json();
    const sessionKeys = await Promise.all([
      sessionStorageKey(first.token),
      sessionStorageKey(second.token)
    ]);
    const oldTimestamp = Date.now() - 40 * 24 * 60 * 60 * 1000;
    for (const key of sessionKeys) {
      const session = await storage.get(key);
      await storage.put(key, {
        ...session,
        issuedAt: oldTimestamp,
        expiresAt: oldTimestamp + 1
      });
    }

    const indexKey = "auth:user-sessions:" + first.user.id;
    const getSpy = vi.spyOn(storage, "get");
    const deleteSpy = vi.spyOn(storage, "delete");
    const indexWriteSpy = vi.fn();
    const originalTransaction = storage.transaction.bind(storage);
    vi.spyOn(storage, "transaction").mockImplementation((callback) =>
      originalTransaction((transaction) => callback({
        get: transaction.get,
        put: async (key, value) => {
          if (key === indexKey) indexWriteSpy();
          return transaction.put(key, value);
        },
        delete: transaction.delete
      }))
    );

    expect(await store.cleanupExpiredSessions({ force: true })).toBe(2);

    expect(getSpy.mock.calls.filter(([key]) => key === indexKey)).toHaveLength(1);
    const bulkDeletes = deleteSpy.mock.calls
      .map(([keys]) => keys)
      .filter(Array.isArray);
    expect(bulkDeletes).toHaveLength(1);
    expect([...bulkDeletes[0]].sort()).toEqual([...sessionKeys].sort());
    expect(indexWriteSpy).toHaveBeenCalledOnce();
    expect((await storage.get(indexKey)).sessions).toEqual([]);
  });

  it("clears an over-limit session index when removing a session", async () => {
    const { store, storage } = createStore();
    const userId = "over-limit-session-index";
    const indexKey = "auth:user-sessions:" + userId;
    await storage.put(indexKey, {
      generation: 1,
      sessions: Array.from({ length: 20 }, (_, index) => ({
        key: "auth:session:over-limit-" + index
      }))
    });

    await store.removeSessionFromIndex(userId, "auth:session:over-limit-0");

    expect((await storage.get(indexKey)).sessions).toEqual([]);
  });

  it("bulk-deletes legacy login failure records", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const keys = [
      "auth:login-failure:legacy-one",
      "auth:login-failure:legacy-two"
    ];
    for (const key of keys) await storage.put(key, { count: 1 });

    const deleteSpy = vi.spyOn(storage, "delete");
    await store.cleanupLegacyLoginFailureRecords();

    expect(deleteSpy.mock.calls.filter(([value]) => Array.isArray(value))).toEqual([[keys]]);
    for (const key of keys) expect(await storage.get(key)).toBeUndefined();
    expect(await storage.get("migration:login-failure-records-cleaned-v1")).toBe(true);
  });

  it("removes a logged-out token from the per-user session index", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const session = await bootstrap(store);
    const sessionKey = await sessionStorageKey(session.token);
    const indexKey = "auth:user-sessions:" + session.user.id;

    const logout = await request(store, "/api/auth/logout", {}, session.token);
    expect(logout.status).toBe(200);
    expect(await storage.get(sessionKey)).toBeUndefined();
    expect((await storage.get(indexKey)).sessions).toHaveLength(0);

    const verify = await request(store, "/api/auth/verify", {}, session.token);
    expect(verify.status).toBe(401);
  });

  it("throttles session cleanup while allowing an explicit bounded cleanup pass", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const listSpy = vi.spyOn(storage, "list");

    expect(await store.cleanupExpiredSessions()).toBe(0);
    expect(await store.cleanupExpiredSessions()).toBe(0);
    expect(listSpy).toHaveBeenCalledTimes(1);

    await store.cleanupExpiredSessions({ force: true });
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(await storage.get("maintenance:auth-session-cleanup-last-run:v1")).toEqual(expect.any(Number));
  });

  it("invalidates legacy unindexed sessions when the account enters the indexed-session generation", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const legacy = await bootstrap(store);
    const legacyKey = await sessionStorageKey(legacy.token);
    const stored = await storage.get(legacyKey);
    await storage.delete("auth:user-sessions:" + legacy.user.id);
    await storage.put(legacyKey, {
      ...stored,
      sessionVersion: 0,
      expiresAt: null
    });

    const beforeLogin = await request(store, "/api/auth/verify", {}, legacy.token);
    expect(beforeLogin.status).toBe(200);
    expect(Number.isFinite((await storage.get(legacyKey)).expiresAt)).toBe(true);

    const newLogin = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "a-long-password-123"
    });
    expect(newLogin.status).toBe(200);
    const migratedSession = await newLogin.json();

    const oldToken = await request(store, "/api/auth/verify", {}, legacy.token);
    expect(oldToken.status).toBe(401);
    const newToken = await request(store, "/api/auth/verify", {}, migratedSession.token);
    expect(newToken.status).toBe(200);
  });

  it("keeps the current session after password change and revokes other sessions", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const current = await bootstrap(store);
    const otherLogin = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "a-long-password-123"
    });
    const other = await otherLogin.json();

    const changed = await request(store, "/api/auth/users", {
      action: "update",
      id: current.user.id,
      password: "new-strong-password-456"
    }, current.token);
    expect(changed.status).toBe(200);

    const currentStillValid = await request(store, "/api/auth/verify", {}, current.token);
    const otherRevoked = await request(store, "/api/auth/verify", {}, other.token);
    expect(currentStillValid.status).toBe(200);
    expect(otherRevoked.status).toBe(401);

    const oldPassword = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "a-long-password-123"
    });
    const newPassword = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "new-strong-password-456"
    });
    expect(oldPassword.status).toBe(401);
    expect(newPassword.status).toBe(200);
  }, 15_000);

  it("revokes all target-user sessions when an administrator changes their role", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const administrator = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Second Admin",
      password: "another-long-password-123",
      role: "admin"
    }, administrator.token);
    expect(created.status).toBe(201);
    const secondUser = (await created.json()).user;
    const secondLogin = await request(store, "/api/auth/login", {
      name: "Second Admin",
      password: "another-long-password-123"
    });
    const secondSession = await secondLogin.json();

    const changed = await request(store, "/api/auth/users", {
      action: "update",
      id: secondUser.id,
      role: "guest"
    }, administrator.token);
    expect(changed.status).toBe(200);

    const revoked = await request(store, "/api/auth/verify", {}, secondSession.token);
    expect(revoked.status).toBe(401);
  });

  it("issues guest sessions for 30 days and upgrades legacy guest sessions", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Viewer",
      password: "another-long-password-123"
    }, admin.token);
    expect(created.status).toBe(201);
    const guestUser = (await created.json()).user;

    const login = await request(store, "/api/auth/login", {
      name: "Viewer",
      password: "another-long-password-123"
    });
    expect(login.status).toBe(200);
    const guestSession = await login.json();
    const thirtyDays = 30 * 24 * 60 * 60 * 1000;
    expect(guestSession.expiresAt - Date.now()).toBeGreaterThan(thirtyDays - 5000);
    expect(guestSession.expiresAt - Date.now()).toBeLessThanOrEqual(thirtyDays);

    // Legacy sessions only stored expiresAt = issuedAt + seven days.
    // They receive a full 30-day lifetime measured from their original issue time.
    const sessionKey = await sessionStorageKey(guestSession.token);
    const issuedAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const issuedSession = await storage.get(sessionKey);
    await storage.put(sessionKey, {
      ...issuedSession,
      expiresAt: issuedAt + 7 * 24 * 60 * 60 * 1000,
      issuedAt: undefined
    });
    const verify = await request(store, "/api/auth/verify", {}, guestSession.token);
    expect(verify.status).toBe(200);
    expect(await storage.get(sessionKey)).toEqual({
      ...issuedSession,
      issuedAt,
      expiresAt: issuedAt + thirtyDays,
      sessionVersion: 1
    });
  });

  it("rejects guest sessions more than 30 days after issuance", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Viewer",
      password: "another-long-password-123"
    }, admin.token);
    const guestUser = (await created.json()).user;
    const login = await request(store, "/api/auth/login", {
      name: "Viewer",
      password: "another-long-password-123"
    });
    const guestSession = await login.json();
    const sessionKey = await sessionStorageKey(guestSession.token);
    const issuedAt = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const issuedSession = await storage.get(sessionKey);
    await storage.put(sessionKey, {
      ...issuedSession,
      issuedAt,
      expiresAt: issuedAt + 30 * 24 * 60 * 60 * 1000
    });

    const verify = await request(store, "/api/auth/verify", {}, guestSession.token);
    expect(verify.status).toBe(401);
    expect(await storage.get(sessionKey)).toBeUndefined();
  });
});

describe("Worker session endpoints", () => {

  it("validates the bootstrap secret and forwards it only as an internal workspace key", async () => {
    const forwarded = [];
    const doStub = {
      fetch: vi.fn(async (request) => {
        forwarded.push(request);
        return new Response(JSON.stringify({ token: "admin-session" }), { status: 201 });
      })
    };
    const response = await worker.fetch(new Request("https://worker.test/api/auth/bootstrap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "First Admin",
        password: "a-long-password-123",
        bootstrapSecret: "expected-gateway-secret"
      })
    }), {
      GATEWAY_SECRET: "expected-gateway-secret",
      PORTFOLIO_STATE_DO: { idFromName: () => "portfolio_state", get: () => doStub }
    });
    expect(response.status).toBe(201);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].headers.get("X-Bootstrap-Authorized")).toBe("true");
    const workspaceKey = forwarded[0].headers.get("X-Workspace-Encryption-Key");
    expect(workspaceKey).toMatch(/^[a-f0-9]{64}$/);
    expect(workspaceKey).not.toBe("expected-gateway-secret");
    expect(await forwarded[0].json()).toEqual({
      name: "First Admin",
      password: "a-long-password-123"
    });
  });

  it("serves the existing shared encryption key to valid account sessions only", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const authStub = {
      fetch: vi.fn(async (request) => {
        if (new URL(request.url).pathname === "/api/auth/cloud-key") {
          const token = request.headers.get("Authorization");
          return token === "Bearer valid-session"
            ? new Response(JSON.stringify({ key: "legacy-shared-cloud-key" }), { status: 200, headers: { "Content-Type": "application/json" } })
            : new Response(JSON.stringify({ error: "expired" }), { status: 401 });
        }
        return new Response(JSON.stringify({ user: { id: "admin-id", name: "Admin", role: "admin" } }), { status: 200 });
      })
    };
    const response = await worker.fetch(new Request("https://worker.test/api/auth/cloud-key", {
      headers: { Authorization: "Bearer valid-session" }
    }), {
      PORTFOLIO_STATE_DO: { idFromName: () => "portfolio_state", get: () => authStub }
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ key: "legacy-shared-cloud-key" });

    const denied = await worker.fetch(new Request("https://worker.test/api/auth/cloud-key", {
      headers: { Authorization: "Bearer expired-session" }
    }), {
      PORTFOLIO_STATE_DO: { idFromName: () => "portfolio_state", get: () => authStub }
    });
    expect(denied.status).toBe(401);
  });

  it("bounds streamed authentication request bodies before buffering them", async () => {
    let chunksSent = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (chunksSent === 5) {
          controller.close();
          return;
        }
        chunksSent += 1;
        controller.enqueue(new Uint8Array(4096));
      }
    });
    const request = new Request("https://worker.test/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      duplex: "half"
    });
    const response = await worker.fetch(request, {
      PORTFOLIO_STATE_DO: { idFromName: () => "portfolio_state", get: () => ({ fetch: vi.fn() }) }
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "Authentication request exceeds the 8 KB limit." });
  });
});

describe("Worker role enforcement", () => {
  it("blocks guest write requests before invoking protected actions", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const doStub = {
      fetch: vi.fn(async () => new Response(JSON.stringify({
        user: { id: "guest-id", name: "Guest", role: "guest" }
      }), { status: 200, headers: { "Content-Type": "application/json" } }))
    };
    const response = await worker.fetch(new Request("https://worker.test/?action=gemini", {
      method: "POST",
      headers: { Authorization: "Bearer guest-session", "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "should never reach the provider" })
    }), {
      PORTFOLIO_STATE_DO: { idFromName: () => "portfolio_state", get: () => doStub }
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Guest accounts have read-only access." });
    expect(doStub.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("six-character account password minimum", () => {
  it("accepts a six-character password for initial admin bootstrap and login", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const bootstrapResponse = await request(store, "/api/auth/bootstrap", {
      name: "Primary Admin",
      password: "secret"
    }, undefined, {
      "X-Bootstrap-Authorized": "true",
      "X-Workspace-Encryption-Key": "shared-key"
    });
    expect(bootstrapResponse.status).toBe(201);

    const login = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "secret"
    });
    expect(login.status).toBe(200);
  });

  it("rejects passwords shorter than six characters at bootstrap and user creation", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const shortBootstrap = await request(store, "/api/auth/bootstrap", {
      name: "Primary Admin",
      password: "12345"
    }, undefined, {
      "X-Bootstrap-Authorized": "true",
      "X-Workspace-Encryption-Key": "shared-key"
    });
    expect(shortBootstrap.status).toBe(400);

    const admin = await bootstrap(store);
    const shortUser = await request(store, "/api/auth/users", {
      action: "create",
      name: "Viewer",
      password: "12345"
    }, admin.token);
    expect(shortUser.status).toBe(400);
  });

  it("accepts six-character new-user and password-reset values", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Viewer",
      password: "guest6!"
    }, admin.token);
    expect(created.status).toBe(201);
    const user = (await created.json()).user;

    const reset = await request(store, "/api/auth/users", {
      action: "update",
      id: user.id,
      password: "reset6!"
    }, admin.token);
    expect(reset.status).toBe(200);
  });
});

describe("six-character account password minimum", () => {
  it("accepts a six-character password for initial admin bootstrap and login", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const bootstrapResponse = await request(store, "/api/auth/bootstrap", {
      name: "Primary Admin",
      password: "secret"
    }, undefined, {
      "X-Bootstrap-Authorized": "true",
      "X-Workspace-Encryption-Key": "shared-key"
    });
    expect(bootstrapResponse.status).toBe(201);
    const login = await request(store, "/api/auth/login", {
      name: "Primary Admin", password: "secret"
    });
    expect(login.status).toBe(200);
  });

  it("rejects passwords shorter than six characters at bootstrap and user creation", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const shortBootstrap = await request(store, "/api/auth/bootstrap", {
      name: "Primary Admin", password: "12345"
    }, undefined, {
      "X-Bootstrap-Authorized": "true",
      "X-Workspace-Encryption-Key": "shared-key"
    });
    expect(shortBootstrap.status).toBe(400);
    const admin = await bootstrap(store);
    const shortUser = await request(store, "/api/auth/users", {
      action: "create", name: "Viewer", password: "12345"
    }, admin.token);
    expect(shortUser.status).toBe(400);
  });

  it("accepts six-character new-user and password-reset values", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create", name: "Viewer", password: "guest6!"
    }, admin.token);
    expect(created.status).toBe(201);
    const user = (await created.json()).user;
    const reset = await request(store, "/api/auth/users", {
      action: "update", id: user.id, password: "reset6!"
    }, admin.token);
    expect(reset.status).toBe(200);
  });
});


describe("Cloudflare PBKDF2 iteration compatibility", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps every PBKDF2 operation at or below the Worker iteration limit", async () => {
    const deriveIterations = [];
    vi.stubGlobal("crypto", {
      subtle: {
        importKey: (...args) => webcrypto.subtle.importKey(...args),
        digest: (...args) => webcrypto.subtle.digest(...args),
        deriveBits: (algorithm, key, length) => {
          deriveIterations.push(algorithm.iterations);
          return webcrypto.subtle.deriveBits(algorithm, key, length);
        }
      },
      getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
      randomUUID: webcrypto.randomUUID.bind(webcrypto)
    });

    const { store } = createStore();
    await bootstrap(store);
    const login = await request(store, "/api/auth/login", {
      name: "Primary Admin",
      password: "a-long-password-123"
    });
    expect(login.status).toBe(200);
    expect(deriveIterations).toEqual(Array(12).fill(100_000));
  });
});


describe("account language preferences", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("defaults new accounts to English and lets each user change their own language", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const admin = await bootstrap(store);
    expect(admin.user.language).toBe("en");

    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Viewer",
      password: "another-long-password-123"
    }, admin.token);
    expect(created.status).toBe(201);
    const createdUser = (await created.json()).user;
    expect(createdUser.language).toBe("en");

    const login = await request(store, "/api/auth/login", {
      name: "Viewer",
      password: "another-long-password-123"
    });
    const guest = await login.json();

    const changed = await request(store, "/api/auth/me", { language: "ru" }, guest.token);
    expect(changed.status).toBe(200);
    expect((await changed.json()).user).toMatchObject({ id: createdUser.id, language: "ru" });

    const current = await store.fetch(new Request("https://durable.test/api/auth/me", {
      headers: { Authorization: "Bearer " + guest.token }
    }));
    expect((await current.json()).user.language).toBe("ru");

    const invalid = await request(store, "/api/auth/me", { language: "fr" }, guest.token);
    expect(invalid.status).toBe(400);
  });

  it("lets administrators set another account's language and keeps legacy accounts in English", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Viewer",
      password: "another-long-password-123",
      language: "ru"
    }, admin.token);
    const createdPayload = await created.json();
    expect(createdPayload.user.language).toBe("ru");
    const user = createdPayload.user;

    const updated = await request(store, "/api/auth/users", {
      action: "update",
      id: user.id,
      language: "en"
    }, admin.token);
    expect((await updated.json()).user.language).toBe("en");

    const storedUsers = await storage.get("auth:users");
    const legacyUsers = storedUsers.map(({ language, ...legacyUser }) => legacyUser);
    await storage.put("auth:users", legacyUsers);
    const current = await store.fetch(new Request("https://durable.test/api/auth/me", {
      headers: { Authorization: "Bearer " + admin.token }
    }));
    expect((await current.json()).user.language).toBe("en");
  });

  it("rejects unsupported languages when creating or administratively updating accounts", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const admin = await bootstrap(store);
    const invalidCreate = await request(store, "/api/auth/users", {
      action: "create",
      name: "Bad Language",
      password: "another-long-password-123",
      language: "fr"
    }, admin.token);
    expect(invalidCreate.status).toBe(400);

    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "Viewer",
      password: "another-long-password-123"
    }, admin.token);
    const user = (await created.json()).user;
    const invalidUpdate = await request(store, "/api/auth/users", {
      action: "update",
      id: user.id,
      language: "fr"
    }, admin.token);
    expect(invalidUpdate.status).toBe(400);
  });
});


describe("PortfolioStateDO authorization and bounded maintenance", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("enforces admin RBAC inside the Durable Object for state, history, and margin digest", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/auth/users", {
      action: "create",
      name: "RBAC Guest",
      password: "another-long-password-123"
    }, admin.token);
    expect(created.status).toBe(201);
    const guestUser = (await created.json()).user;
    const login = await request(store, "/api/auth/login", {
      name: guestUser.name,
      password: "another-long-password-123"
    });
    expect(login.status).toBe(200);
    const guest = await login.json();

    for (const path of ["/api/state", "/api/history", "/api/margin-digest?key=portfolio"]) {
      const anonymous = await store.fetch(new Request("https://durable.test" + path));
      expect(anonymous.status, path + " anonymous").toBe(401);

      const guestRead = await store.fetch(new Request("https://durable.test" + path, {
        headers: { Authorization: "Bearer " + guest.token }
      }));
      expect(guestRead.status, path + " guest").toBe(403);

      const adminRead = await store.fetch(new Request("https://durable.test" + path, {
        headers: { Authorization: "Bearer " + admin.token }
      }));
      expect(adminRead.status, path + " admin").toBe(404);
    }
  });

  it("keeps V3 stream routes out of PortfolioStateDO and consumes signed broker assertions exactly once", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store: portfolioState } = createStore();
    const { store: brokerStream } = createBrokerStreamStore();
    const url = "https://durable.test/internal/freedom-account-stream-ticket";
    const createRequest = () => new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "admin-1", role: "admin" })
    });

    const unsigned = await brokerStream.fetch(createRequest());
    expect(unsigned.status).toBe(401);

    const v1Signed = await signInternalRequest(createRequest());
    const v1Response = await portfolioState.fetch(v1Signed);
    expect(v1Response.status).toBe(404);

    const signed = await signInternalRequest(createRequest());
    const first = await brokerStream.fetch(signed.clone());
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({ ok: true });

    const replay = await brokerStream.fetch(signed.clone());
    expect(replay.status).toBe(401);
  });

  it("fails closed when the internal signing secret is missing", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore({ TENANT_INTERNAL_AUTH_SECRET: "" });
    const unsignedRequest = new Request("https://durable.test/internal/freedom-account-stream-ticket", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "admin-1", role: "admin" })
    });
    const signed = await signInternalRequest(unsignedRequest);
    const response = await store.fetch(signed);
    expect(response.status).toBe(401);
  });

  it("rejects a signed internal assertion when the route or request body is changed", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store } = createStore();
    const signed = await signInternalRequest(new Request(
      "https://durable.test/internal/freedom-account-stream-ticket",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: "admin-1", role: "admin" })
      }
    ));
    const tampered = new Request("https://durable.test/internal/freedom-quote-stream-ticket", {
      method: "POST",
      headers: signed.headers,
      body: JSON.stringify({ accountId: "guest-1", role: "guest", symbols: ["AAPL.US"] })
    });
    const response = await store.fetch(tampered);
    expect(response.status).toBe(401);
  });

  it("preserves the earliest ticket expiry across paginated cleanup passes", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createBrokerStreamStore();
    const now = Date.now();
    const earliestExpiry = now + 5_000;
    for (let index = 0; index < 256; index += 1) {
      const suffix = String(index).padStart(4, "0");
      await storage.put("freedom:quote-stream-ticket:" + suffix, {
        expiresAt: index === 10 ? earliestExpiry : now + 60_000
      });
    }
    await storage.put("freedom:quote-stream-ticket:9999", { expiresAt: now + 90_000 });

    const firstPage = await store.cleanupExpiredFreedomStreamTickets(now);
    expect(firstPage.more).toBe(true);
    expect(firstPage.nextDeadline).toBe(earliestExpiry);

    const finalPage = await store.cleanupExpiredFreedomStreamTickets(now);
    expect(finalPage.more).toBe(false);
    expect(finalPage.nextDeadline).toBe(earliestExpiry);
    expect(await storage.get("maintenance:freedom-stream-ticket-cleanup:v1")).toBeUndefined();
  });

  it("bounds v1 tenant audit history and prunes the oldest keys in batches of at most 128", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const initialized = await store.fetch(new Request("https://durable.test/api/tenants", {
      headers: { Authorization: "Bearer " + admin.token }
    }));
    expect(initialized.status).toBe(200);

    const prefix = "tenant:audit:v1:";
    const start = Date.now() - 60_000;
    const seededKeys = [];
    for (let index = 0; index < 805; index += 1) {
      const key = prefix + String(start + index).padStart(13, "0") + ":fixture-" + String(index).padStart(4, "0");
      seededKeys.push(key);
      await storage.put(key, { version: 1, eventId: "fixture-" + index, recordedAt: start + index });
    }

    const created = await request(store, "/api/tenants", {
      name: "Bounded Audit Tenant"
    }, admin.token);
    expect(created.status).toBe(201);

    const audit = await storage.list({ prefix });
    expect(audit.size).toBe(500);
    expect(await storage.get(seededKeys[0])).toBeUndefined();
    expect(await storage.get(seededKeys[306])).toBeUndefined();
    expect(await storage.get(seededKeys[307])).toBeDefined();
    expect(await storage.get(seededKeys[804])).toBeDefined();
    expect([...audit.values()].some((entry) => entry.type === "tenant_created")).toBe(true);
    expect(storage.deleteBatchSizes).toEqual([128, 128, 51]);
    expect(storage.deleteBatchSizes.every((size) => size <= 128)).toBe(true);
  });

  it("does not fail a tenant audit write when retention listing is unavailable", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store, storage } = createStore();
    try {
      const admin = await bootstrap(store);
      const initialized = await store.fetch(new Request("https://durable.test/api/tenants", {
        headers: { Authorization: "Bearer " + admin.token }
      }));
      expect(initialized.status).toBe(200);

      const prefix = "tenant:audit:v1:";
      const start = Date.now() - 20_000;
      for (let index = 0; index < 501; index += 1) {
        const key = prefix + String(start + index).padStart(13, "0") + ":failure-" + String(index).padStart(4, "0");
        await storage.put(key, { version: 1, eventId: "failure-" + index, recordedAt: start + index });
      }
      storage.failNextList = true;

      const created = await request(store, "/api/tenants", {
        name: "Audit Write Survives Prune Failure"
      }, admin.token);
      expect(created.status).toBe(201);
      expect((await storage.list({ prefix })).size).toBe(503);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("durable_object_storage_cleanup_deferred"));
    } finally {
      warn.mockRestore();
    }
  });

  it("cleans expired stream tickets without truncating tenant audit history", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createBrokerStreamStore();
    const now = Date.now();
    for (let index = 0; index < 300; index += 1) {
      const suffix = String(index).padStart(4, "0");
      await storage.put("freedom:quote-stream-ticket:" + suffix, { expiresAt: now - 1 });
    }
    await storage.put("freedom:quote-stream-ticket:9999", { expiresAt: now + 60_000, accountId: "keep" });
    for (let index = 0; index < 1_105; index += 1) {
      const suffix = String(index).padStart(13, "0");
      await storage.put("tenant:audit:v1:" + suffix + ":event", {
        version: 1, eventId: "event-" + suffix, recordedAt: now
      });
    }

    await store.alarm();
    await store.alarm();

    const remainingTickets = await storage.list({ prefix: "freedom:quote-stream-ticket:" });
    expect(remainingTickets.size).toBe(1);
    expect(remainingTickets.get("freedom:quote-stream-ticket:9999")).toMatchObject({ accountId: "keep" });

    const audit = await storage.list({ prefix: "tenant:audit:v1:" });
    expect(audit.size).toBe(1_105);
    expect(audit.has("tenant:audit:v1:0000000000000:event")).toBe(true);
    expect(audit.has("tenant:audit:v1:0000000001104:event")).toBe(true);
  });
});

describe("Durable Object TradeNet SID broker", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const sessionRequest = async (store, method = "GET", body = undefined) => {
    const request = new Request(
      "https://durable.test/internal/freedom-tradenet-session" + (method === "POST" ? "/invalidate" : ""),
      {
        method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      }
    );
    return store.fetch(await signInternalRequest(request));
  };

  it("coalesces concurrent logins and reuses the SID from memory without persisting it", async () => {
    const sid = "s".repeat(48);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      success: true, logged: true, SID: sid, real: true
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { store, storage } = createBrokerStreamStore({
      FREEDOM_LOGIN: "broker-login",
      FREEDOM_PASSWORD: "broker-password"
    });

    const [first, second] = await Promise.all([
      sessionRequest(store),
      sessionRequest(store)
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, sid, expiresInSeconds: 1_123_200 });
    expect(await second.json()).toMatchObject({ ok: true, sid });
    const reused = await sessionRequest(store);
    expect(await reused.json()).toMatchObject({ ok: true, sid });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://tradernet.am/api/authByLogin");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(new Headers(init.headers).get("Accept")).toBe("application/json");
    expect(new Headers(init.headers).get("User-Agent")).toBe(
      "PortfolioNavigator/1.0.0 (+https://github.com/armave/portfolio-terminal)"
    );
    expect(JSON.parse(init.body)).toEqual({
      login: "broker-login",
      password: "broker-password",
      rememberMe: 1,
      getAccounts: false
    });
    expect(JSON.stringify([...storage.values.entries()])).not.toContain(sid);
  });

  it("invalidates only the matching cached SID after TradeNet rejects a session", async () => {
    const firstSid = "a".repeat(48);
    const secondSid = "b".repeat(48);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: firstSid, real: true
      }), { status: 200, headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: secondSid, real: true
      }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { store } = createBrokerStreamStore({
      FREEDOM_LOGIN: "broker-login",
      FREEDOM_PASSWORD: "broker-password"
    });

    expect((await (await sessionRequest(store)).json()).sid).toBe(firstSid);
    const ignored = await sessionRequest(
      store, "POST", { sid: "not-the-cached-sid" }
    );
    expect(await ignored.json()).toMatchObject({ ok: true, invalidated: false });
    expect((await (await sessionRequest(store)).json()).sid).toBe(firstSid);

    const invalidated = await sessionRequest(store, "POST", { sid: firstSid });
    expect(await invalidated.json()).toMatchObject({ ok: true, invalidated: true });
    expect((await (await sessionRequest(store)).json()).sid).toBe(secondSid);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("pauses after the provider's 429 login response without inventing a retry window", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      errMsg: "Your request limit has been exceeded. Please try again later",
      code: 429
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { store, storage } = createBrokerStreamStore({
      FREEDOM_LOGIN: "broker-login",
      FREEDOM_PASSWORD: "broker-password"
    });

    const first = await sessionRequest(store);
    expect(first.status).toBe(429);
    expect(await first.json()).toMatchObject({
      ok: false,
      error: "TradeNet is rate limited. Retry after the indicated interval.",
      diagnostics: {
        phase: "login_rate_limited",
        providerErrorCode: 429,
        retryWindowSource: "not_provided",
        failedChecks: expect.arrayContaining(["login_rate_limit_cooldown"])
      }
    });

    expect(await storage.get("freedom:tradenet-login-cooldown:v1")).toEqual({
      kind: "rate_limited",
      until: null
    });

    const second = await sessionRequest(store);
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({
      ok: false,
      diagnostics: {
        phase: "login_rate_limit_cooldown",
        providerErrorCode: 429,
        retryWindowSource: "not_provided"
      }
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses only the provider Retry-After header for a TradeNet 429 retry window", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      error: "Your request limit has been exceeded.",
      code: 429
    }), {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": "47"
      }
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { store, storage } = createBrokerStreamStore({
      FREEDOM_LOGIN: "broker-login",
      FREEDOM_PASSWORD: "broker-password"
    });

    const first = await sessionRequest(store);
    expect(first.status).toBe(429);
    expect(await first.json()).toMatchObject({
      ok: false,
      diagnostics: {
        phase: "login_rate_limited",
        retryAfterSeconds: 47,
        retryWindowSource: "tradenet"
      }
    });

    const storedCooldown = await storage.get("freedom:tradenet-login-cooldown:v1");
    expect(storedCooldown.kind).toBe("rate_limited");
    expect(storedCooldown.until).toBeGreaterThanOrEqual(Date.now() + 46_000);
    expect(storedCooldown.until).toBeLessThanOrEqual(Date.now() + 47_000);

    const second = await sessionRequest(store);
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({
      ok: false,
      diagnostics: {
        phase: "login_rate_limit_cooldown",
        retryWindowSource: "tradenet"
      }
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("renews the in-memory SID one day before the documented 14-day rememberMe expiry", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: "a".repeat(48), real: true
      }), { status: 200, headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true, logged: true, SID: "b".repeat(48), real: true
      }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { store } = createBrokerStreamStore({
      FREEDOM_LOGIN: "broker-login",
      FREEDOM_PASSWORD: "broker-password"
    });

    expect((await (await sessionRequest(store)).json()).sid).toBe("a".repeat(48));
    await vi.advanceTimersByTimeAsync(13 * 24 * 60 * 60 * 1000 + 1);
    expect((await (await sessionRequest(store)).json()).sid).toBe("b".repeat(48));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("Managed tenant key provisioning", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("requires an active tenant owner and fails closed when KMS is not configured", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);

    const created = await request(store, "/api/tenants", {
      name: "Managed Key Test",
      workspaceName: "Main Workspace",
      portfolioName: "Main Portfolio"
    }, admin.token);
    expect(created.status).toBe(201);
    const tenant = (await created.json()).tenant;

    const unauthorizedUser = await request(store, "/api/auth/users", {
      action: "create",
      name: "Tenant Guest",
      password: "another-long-password-123",
      role: "guest"
    }, admin.token);
    expect(unauthorizedUser.status).toBe(201);
    const guestLogin = await request(store, "/api/auth/login", {
      name: "Tenant Guest",
      password: "another-long-password-123"
    });
    expect(guestLogin.status).toBe(200);
    const guest = await guestLogin.json();

    const denied = await request(
      store, "/api/tenants/" + tenant.id + "/key/provision", {}, guest.token
    );
    expect(denied.status).toBe(404);

    const unavailable = await request(
      store, "/api/tenants/" + tenant.id + "/key/provision", {}, admin.token
    );
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({
      error: "Managed tenant key custody is not configured."
    });

    expect(await storage.get("tenant:key-active:v1:" + tenant.id)).toBeUndefined();
    expect([...storage.values.keys()].filter((key) => key.startsWith("tenant:key:v1:"))).toHaveLength(0);
    expect([...storage.values.keys()].filter((key) => key.startsWith("tenant:key-provisioning:v1:"))).toHaveLength(0);
  });

  it("rejects extra provisioning fields and leaves tenant key state untouched", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const { store, storage } = createStore();
    const admin = await bootstrap(store);
    const created = await request(store, "/api/tenants", {
      name: "No Client Key Test"
    }, admin.token);
    expect(created.status).toBe(201);
    const tenant = (await created.json()).tenant;

    const response = await request(
      store,
      "/api/tenants/" + tenant.id + "/key/provision",
      { wrappedDek: "client-controlled", keyId: "attacker-key" },
      admin.token
    );
    expect(response.status).toBe(400);
    expect([...storage.values.keys()].filter((key) =>
      key.startsWith("tenant:key:")
    )).toHaveLength(0);
  });
});

describe("Worker tenant key route authorization boundary", () => {
  it("allows only the exact tenant key provisioning route through the Worker allowlist", async () => {
    const forwarded = [];
    const doStub = {
      fetch: vi.fn(async (request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/api/auth/verify") {
          return new Response(JSON.stringify({
            user: { id: "tenant-owner-01", role: "admin" }
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        forwarded.push(request);
        return new Response(JSON.stringify({ success: true }), { status: 201 });
      })
    };
    const env = {
      PORTFOLIO_STATE_DO: {
        idFromName: () => "portfolio_state",
        get: () => doStub
      }
    };

    const allowed = await worker.fetch(new Request(
      "https://worker.test/api/tenants/tenant-example-0001/key/provision",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer valid-owner-session"
        },
        body: "{}"
      }
    ), env);
    expect(allowed.status).toBe(201);
    expect(forwarded).toHaveLength(1);
    expect(new URL(forwarded[0].url).pathname)
      .toBe("/api/tenants/tenant-example-0001/key/provision");

    const rejected = await worker.fetch(new Request(
      "https://worker.test/api/tenants/tenant-example-0001/key/provision/extra",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer valid-owner-session"
        },
        body: "{}"
      }
    ), env);
    expect(rejected.status).toBe(404);
    expect(forwarded).toHaveLength(1);
  });
});



describe("Portfolio State TradeNet cooldown export", () => {
  it("exports only a sanitized active cooldown and never mutates the v1 record", async () => {
    vi.stubGlobal("crypto", webcrypto);
    try {
      const storage = new MemoryDurableStorage();
      const store = new PortfolioStateDO(
        { storage },
        { TENANT_INTERNAL_AUTH_SECRET: INTERNAL_AUTH_SECRET }
      );
      const key = "freedom:tradenet-login-cooldown:v1";
      const activeCooldown = { kind: "login_blocked", until: null };
      await storage.put(key, activeCooldown);

      const activeResponse = await store.fetch(await signInternalRequest(new Request(
        "https://state.test/internal/freedom-tradenet-cooldown/export"
      )));
      expect(activeResponse.status).toBe(200);
      await expect(activeResponse.json()).resolves.toEqual({
        ok: true,
        cooldown: activeCooldown
      });
      expect(await storage.get(key)).toEqual(activeCooldown);

      const expiredCooldown = { kind: "rate_limited", until: Date.now() - 1 };
      await storage.put(key, expiredCooldown);
      const expiredResponse = await store.fetch(await signInternalRequest(new Request(
        "https://state.test/internal/freedom-tradenet-cooldown/export"
      )));
      expect(expiredResponse.status).toBe(200);
      await expect(expiredResponse.json()).resolves.toEqual({ ok: true, cooldown: null });
      expect(await storage.get(key)).toEqual(expiredCooldown);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects unsigned cooldown export requests", async () => {
    const store = new PortfolioStateDO(
      { storage: new MemoryDurableStorage() },
      { TENANT_INTERNAL_AUTH_SECRET: INTERNAL_AUTH_SECRET }
    );
    const response = await store.fetch(new Request(
      "https://state.test/internal/freedom-tradenet-cooldown/export"
    ));
    expect(response.status).toBe(401);
  });
});
