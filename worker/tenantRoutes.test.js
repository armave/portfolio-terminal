import { describe, expect, it, vi } from "vitest";
import {
  classifyTenantRoute,
  handleTenantPortfolioStateRoute,
  validateTenantRoutePolicy
} from "./tenantRoutes.js";

const TENANT_ID = "tenant-123456";
const WORKSPACE_ID = "workspace-123456";
const PORTFOLIO_ID = "portfolio-123456";
const USER_ID = "owner-user-1";
const SECRET = "tenant-internal-auth-secret-that-is-at-least-32-characters";
const CORS_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "https://app.test"
};
const STATE_PATH = `/api/tenants/${TENANT_ID}/workspaces/${WORKSPACE_ID}/portfolios/${PORTFOLIO_ID}/state`;
const STATE_URL = `https://worker.test${STATE_PATH}`;
const KEY_RECORD_PATH = `/api/tenants/${TENANT_ID}/workspaces/${WORKSPACE_ID}/portfolios/${PORTFOLIO_ID}/key-record-internal`;

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", ...headers }
  });
}

function directoryPayload(overrides = {}) {
  return {
    version: 1,
    revision: 7,
    mode: "tenant-financial-data",
    financialDataEnabled: true,
    tenants: [{
      tenant: { id: TENANT_ID },
      membership: { role: "owner", status: "active", membershipVersion: 2 },
      portfolios: [{
        id: PORTFOLIO_ID,
        workspaceId: WORKSPACE_ID,
        capabilities: ["portfolio.read", "portfolio.update"]
      }]
    }],
    ...overrides
  };
}

function createHarness(options = {}) {
  const snapshot = options.snapshot ?? { positions: [{ symbol: "AAPL", quantity: 2 }] };
  const envelope = options.envelope ?? { version: 2, ciphertext: "opaque-ciphertext" };
  const identityStub = {
    fetch: vi.fn(async (request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/auth/verify") {
        return options.authResponse ?? jsonResponse({ user: { id: USER_ID, role: "admin" } });
      }
      if (pathname === "/api/tenants") {
        return options.directoryResponse ?? jsonResponse(options.directory ?? directoryPayload());
      }
      if (pathname === KEY_RECORD_PATH) {
        return options.keyResponse ?? jsonResponse({
          keyRecord: { id: "key-record-1", tenantId: options.keyTenantId ?? TENANT_ID }
        });
      }
      return jsonResponse({ error: "Unexpected identity route." }, 500);
    })
  };
  const tenantStub = {
    fetch: vi.fn(async (request) => {
      if (options.tenantResponse) return options.tenantResponse(request);
      return request.method === "GET"
        ? jsonResponse({ envelope })
        : jsonResponse({ updated: true }, 201);
    })
  };
  const identityBinding = {
    idFromName: vi.fn(() => "portfolio_state"),
    get: vi.fn(() => identityStub)
  };
  const tenantBinding = {
    idFromName: vi.fn((id) => id),
    get: vi.fn(() => tenantStub)
  };
  const env = {
    TENANT_INTERNAL_AUTH_SECRET: SECRET,
    PORTFOLIO_STATE_DO: options.missingStateBinding ? null : identityBinding,
    PORTFOLIO_TENANT_DO: options.missingTenantBinding ? null : tenantBinding
  };
  const plaintext = new TextEncoder().encode(JSON.stringify(snapshot));
  const dependencies = {
    getPortfolioStateStub: vi.fn(() => options.missingIdentityStub ? null : identityStub),
    maxRequestBytes: options.maxRequestBytes ?? 4096,
    createTenantAuthorizationAssertion: vi.fn(async () => (
      options.signedAssertion === undefined
        ? { assertion: "signed-tenant-assertion", timestamp: 123456, nonce: "0123456789abcdef0123456789abcdef" }
        : options.signedAssertion
    )),
    encryptTenantRecord: options.encryptTenantRecord ?? vi.fn(async ({ plaintext: serialized }) => ({
      version: 2,
      ciphertext: `encrypted:${serialized}`
    })),
    decryptTenantRecord: options.decryptTenantRecord ?? vi.fn(async () => plaintext),
    isTenantKeyServiceError: options.isTenantKeyServiceError ?? ((error) => (
      error instanceof Error && Number.isInteger(error.status)
    ))
  };
  return {
    env,
    dependencies,
    identityStub,
    tenantStub,
    identityBinding,
    tenantBinding,
    plaintext,
    snapshot,
    envelope
  };
}

function makeRequest(method = "GET", body, headers = {}) {
  return new Request(STATE_URL, {
    method,
    headers: { "X-App-Auth": "client-session", ...headers },
    ...(body === undefined ? {} : { body })
  });
}

function callRoute(harness, request = makeRequest()) {
  return handleTenantPortfolioStateRoute(
    request,
    harness.env,
    CORS_HEADERS,
    harness.dependencies
  );
}

describe("tenant route classification and method policy", () => {
  it("classifies the directory, membership, key-provision and exact state routes", () => {
    expect(classifyTenantRoute("/api/tenants")).toMatchObject({
      isTenantPath: true,
      isTenantStateRoute: false,
      isAllowedTenantRoute: true,
      allowedMethods: ["GET", "POST"]
    });
    for (const pathname of [
      `/api/tenants/${TENANT_ID}/memberships`,
      `/api/tenants/${TENANT_ID}/memberships/revoke`,
      `/api/tenants/${TENANT_ID}/key/provision`
    ]) {
      expect(classifyTenantRoute(pathname).isAllowedTenantRoute).toBe(true);
    }
    expect(classifyTenantRoute(STATE_PATH)).toMatchObject({
      isTenantPath: true,
      isTenantStateRoute: true,
      isAllowedTenantRoute: true,
      allowedMethods: ["GET", "PUT"]
    });
  });

  it("keeps malformed identifiers and arbitrary tenant descendants outside the allowlist", () => {
    expect(classifyTenantRoute("/api/tenants/short/memberships").isAllowedTenantRoute).toBe(false);
    expect(classifyTenantRoute(`/api/tenants/${TENANT_ID}/unexpected`).isAllowedTenantRoute).toBe(false);
    expect(classifyTenantRoute("/api/tenant/tenant-123456").isTenantPath).toBe(false);
  });

  it("rejects unsupported tenant methods before rejecting unknown tenant paths", async () => {
    const methodPolicy = classifyTenantRoute(`/api/tenants/${TENANT_ID}/memberships`);
    const methodResponse = validateTenantRoutePolicy(methodPolicy, "DELETE", CORS_HEADERS);
    expect(methodResponse.status).toBe(405);
    expect(methodResponse.headers.get("Allow")).toBe("GET, POST");
    expect(methodResponse.headers.get("Cache-Control")).toBe("no-store");
    expect(await methodResponse.json()).toEqual({
      error: "Tenant directory route method is not supported."
    });

    const pathPolicy = classifyTenantRoute(`/api/tenants/${TENANT_ID}/unknown`);
    const pathResponse = validateTenantRoutePolicy(pathPolicy, "GET", CORS_HEADERS);
    expect(pathResponse.status).toBe(404);
    expect(await pathResponse.json()).toEqual({ error: "Not found." });
    expect(validateTenantRoutePolicy(classifyTenantRoute("/api/state"), "DELETE", CORS_HEADERS)).toBeNull();
    expect(validateTenantRoutePolicy(classifyTenantRoute(STATE_PATH), "PUT", CORS_HEADERS)).toBeNull();
  });
});

describe("tenant portfolio state route", () => {
  it("returns null for paths it does not own", async () => {
    const harness = createHarness();
    const response = await callRoute(harness, new Request("https://worker.test/api/tenants"));
    expect(response).toBeNull();
    expect(harness.dependencies.getPortfolioStateStub).not.toHaveBeenCalled();
  });

  it.each([
    ["state binding missing", { missingStateBinding: true }],
    ["tenant binding missing", { missingTenantBinding: true }]
  ])("fails closed when %s", async (_label, options) => {
    const response = await callRoute(createHarness(options));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Tenant portfolio storage is not configured." });
  });

  it("reports an unavailable portfolio identity stub", async () => {
    const response = await callRoute(createHarness({ missingIdentityStub: true }));
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("requires a verified user identity", async () => {
    const authFailure = await callRoute(createHarness({
      authResponse: jsonResponse({ error: "unauthorized" }, 401)
    }));
    expect(authFailure.status).toBe(401);

    const invalidIdentity = await callRoute(createHarness({
      authResponse: jsonResponse({ user: { id: 42 } })
    }));
    expect(invalidIdentity.status).toBe(401);
    expect(await invalidIdentity.json()).toEqual({ error: "Authenticated identity is invalid." });

    const malformedAuth = await callRoute(createHarness({
      authResponse: new Response("{", { status: 200 })
    }));
    expect(malformedAuth.status).toBe(401);
  });

  it("requires successful directory authorization and an enabled financial data plane", async () => {
    const deniedDirectory = await callRoute(createHarness({
      directoryResponse: jsonResponse({ error: "forbidden" }, 403)
    }));
    expect(deniedDirectory.status).toBe(403);

    const malformedDirectory = await callRoute(createHarness({
      directoryResponse: new Response("{", { status: 200 })
    }));
    expect(malformedDirectory.status).toBe(503);

    const metadataOnly = await callRoute(createHarness({
      directory: directoryPayload({ mode: "metadata-only", financialDataEnabled: false })
    }));
    expect(metadataOnly.status).toBe(503);
    expect(await metadataOnly.json()).toMatchObject({
      error: "Tenant financial storage is not enabled; activation and recovery gates remain open."
    });
  });

  it("requires an active matching portfolio membership", async () => {
    const missingTenant = await callRoute(createHarness({
      directory: directoryPayload({ tenants: [] })
    }));
    expect(missingTenant.status).toBe(404);

    const missingPortfolio = await callRoute(createHarness({
      directory: directoryPayload({ tenants: [{
        tenant: { id: TENANT_ID },
        membership: { role: "owner", status: "active", membershipVersion: 2 },
        portfolios: []
      }] })
    }));
    expect(missingPortfolio.status).toBe(404);

    const inactiveMembership = await callRoute(createHarness({
      directory: directoryPayload({ tenants: [{
        tenant: { id: TENANT_ID },
        membership: { role: "owner", status: "revoked", membershipVersion: 2 },
        portfolios: [{ id: PORTFOLIO_ID, workspaceId: WORKSPACE_ID, capabilities: ["portfolio.read"] }]
      }] })
    }));
    expect(inactiveMembership.status).toBe(404);
  });

  it("denies guest reads and writes without owner update capability", async () => {
    const guestRead = await callRoute(createHarness({
      directory: directoryPayload({ tenants: [{
        tenant: { id: TENANT_ID },
        membership: { role: "guest", status: "active", membershipVersion: 2 },
        portfolios: [{ id: PORTFOLIO_ID, workspaceId: WORKSPACE_ID, capabilities: ["portfolio.read"] }]
      }] })
    }));
    expect(guestRead.status).toBe(403);

    const missingReadCapability = await callRoute(createHarness({
      directory: directoryPayload({ tenants: [{
        tenant: { id: TENANT_ID },
        membership: { role: "investor", status: "active", membershipVersion: 2 },
        portfolios: [{ id: PORTFOLIO_ID, workspaceId: WORKSPACE_ID, capabilities: [] }]
      }] })
    }));
    expect(missingReadCapability.status).toBe(403);

    const managerWrite = await callRoute(createHarness({
      directory: directoryPayload({ tenants: [{
        tenant: { id: TENANT_ID },
        membership: { role: "manager", status: "active", membershipVersion: 2 },
        portfolios: [{ id: PORTFOLIO_ID, workspaceId: WORKSPACE_ID, capabilities: ["portfolio.read", "portfolio.update"] }]
      }] })
    }), makeRequest("PUT", JSON.stringify({ snapshot: { positions: [] } }), {
      "Content-Type": "application/json"
    }));
    expect(managerWrite.status).toBe(403);

    const ownerWithoutUpdate = await callRoute(createHarness({
      directory: directoryPayload({ tenants: [{
        tenant: { id: TENANT_ID },
        membership: { role: "owner", status: "active", membershipVersion: 2 },
        portfolios: [{ id: PORTFOLIO_ID, workspaceId: WORKSPACE_ID, capabilities: ["portfolio.read"] }]
      }] })
    }), makeRequest("PUT", JSON.stringify({ snapshot: { positions: [] } }), {
      "Content-Type": "application/json"
    }));
    expect(ownerWithoutUpdate.status).toBe(403);
  });

  it("validates PUT content type, declared and actual payload size, JSON and snapshot shape", async () => {
    const wrongContentType = await callRoute(createHarness(), makeRequest("PUT", "{}", {
      "Content-Type": "text/plain"
    }));
    expect(wrongContentType.status).toBe(415);

    const declaredTooLarge = await callRoute(createHarness({ maxRequestBytes: 16 }), makeRequest("PUT", "{}", {
      "Content-Type": "application/json",
      "Content-Length": "100"
    }));
    expect(declaredTooLarge.status).toBe(413);

    const actualTooLarge = await callRoute(createHarness({ maxRequestBytes: 16 }), makeRequest("PUT", JSON.stringify({
      snapshot: { positions: [{ symbol: "AAPL", quantity: 1 }] }
    }), { "Content-Type": "application/json" }));
    expect(actualTooLarge.status).toBe(413);

    const invalidJson = await callRoute(createHarness(), makeRequest("PUT", "{", {
      "Content-Type": "application/json"
    }));
    expect(invalidJson.status).toBe(400);

    for (const body of [
      JSON.stringify({ snapshot: [] }),
      JSON.stringify({ snapshot: { positions: [] }, unexpected: true }),
      JSON.stringify({ snapshot: null }),
      JSON.stringify([])
    ]) {
      const invalidShape = await callRoute(createHarness(), makeRequest("PUT", body, {
        "Content-Type": "application/json"
      }));
      expect(invalidShape.status).toBe(400);
    }
  });

  it("maps key-record lookup and tenant identity failures to safe responses", async () => {
    const missingKey = await callRoute(createHarness({
      keyResponse: jsonResponse({ error: "missing" }, 404)
    }));
    expect(missingKey.status).toBe(404);

    const keyServiceUnavailable = await callRoute(createHarness({
      keyResponse: jsonResponse({ error: "unavailable" }, 500)
    }));
    expect(keyServiceUnavailable.status).toBe(503);

    const malformedKey = await callRoute(createHarness({
      keyResponse: new Response("{", { status: 200 })
    }));
    expect(malformedKey.status).toBe(503);

    const wrongTenantKey = await callRoute(createHarness({ keyTenantId: "different-tenant" }));
    expect(wrongTenantKey.status).toBe(503);
  });

  it("fails closed when tenant assertion signing is unavailable", async () => {
    const response = await callRoute(createHarness({ signedAssertion: null }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Tenant state signing secret is unavailable." });
  });

  it("reads and decrypts the opaque snapshot using the full tenant context", async () => {
    const harness = createHarness();
    const response = await callRoute(harness);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ snapshot: harness.snapshot });
    expect(harness.dependencies.decryptTenantRecord).toHaveBeenCalledWith({
      env: harness.env,
      keyRecord: expect.objectContaining({ tenantId: TENANT_ID }),
      context: {
        tenantId: TENANT_ID,
        workspaceId: WORKSPACE_ID,
        portfolioId: PORTFOLIO_ID,
        recordType: "snapshot"
      },
      envelope: harness.envelope
    });
    expect(harness.plaintext.every((byte) => byte === 0)).toBe(true);
    const tenantRequest = harness.tenantStub.fetch.mock.calls[0][0];
    expect(tenantRequest.method).toBe("GET");
    expect(tenantRequest.headers.get("X-Tenant-Assertion")).toBe("signed-tenant-assertion");
    expect(tenantRequest.headers.get("X-App-Auth")).toBeNull();
    expect(tenantRequest.headers.get("Authorization")).toBeNull();
  });

  it("returns no-store errors when the stored envelope is absent or unreadable", async () => {
    const malformedStored = await callRoute(createHarness({
      tenantResponse: () => new Response("{", { status: 200 })
    }));
    expect(malformedStored.status).toBe(503);
    expect(malformedStored.headers.get("Cache-Control")).toBe("no-store");

    const missingEnvelope = await callRoute(createHarness({
      tenantResponse: () => jsonResponse({ notEnvelope: true })
    }));
    expect(missingEnvelope.status).toBe(503);
  });

  it("maps decryption failures and invalid plaintext to safe errors", async () => {
    const keyError = new Error("key unavailable");
    keyError.status = 422;
    const typedFailure = await callRoute(createHarness({
      decryptTenantRecord: vi.fn(async () => { throw keyError; })
    }));
    expect(typedFailure.status).toBe(422);

    const genericFailure = await callRoute(createHarness({
      decryptTenantRecord: vi.fn(async () => { throw new Error("secret provider detail"); })
    }));
    expect(genericFailure.status).toBe(503);
    expect(await genericFailure.json()).toEqual({
      error: "Stored tenant snapshot failed authentication or decryption."
    });

    const invalidPlaintext = await callRoute(createHarness({
      decryptTenantRecord: vi.fn(async () => new TextEncoder().encode("{"))
    }));
    expect(invalidPlaintext.status).toBe(503);
  });

  it("forwards downstream read failures without changing their status", async () => {
    const response = await callRoute(createHarness({
      tenantResponse: () => new Response("revision conflict", { status: 409, statusText: "Conflict" })
    }));
    expect(response.status).toBe(409);
    expect(await response.text()).toBe("revision conflict");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("encrypts owner writes and forwards the signed, credential-free tenant request", async () => {
    const harness = createHarness();
    const response = await callRoute(harness, makeRequest("PUT", JSON.stringify({
      snapshot: { positions: [{ symbol: "MSFT", quantity: 3 }] }
    }), { "Content-Type": "application/json", Authorization: "Bearer client-token" }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ updated: true });
    expect(harness.dependencies.createTenantAuthorizationAssertion).toHaveBeenCalledWith(
      SECRET,
      expect.objectContaining({
        tenantId: TENANT_ID,
        workspaceId: WORKSPACE_ID,
        portfolioId: PORTFOLIO_ID,
        action: "write",
        method: "PUT",
        userId: USER_ID,
        role: "owner",
        canRead: true,
        canWrite: true
      })
    );
    expect(harness.dependencies.encryptTenantRecord).toHaveBeenCalledWith(expect.objectContaining({
      env: harness.env,
      context: {
        tenantId: TENANT_ID,
        workspaceId: WORKSPACE_ID,
        portfolioId: PORTFOLIO_ID,
        recordType: "snapshot"
      },
      plaintext: JSON.stringify({ positions: [{ symbol: "MSFT", quantity: 3 }] })
    }));
    const tenantRequest = harness.tenantStub.fetch.mock.calls[0][0];
    expect(tenantRequest.method).toBe("PUT");
    expect(tenantRequest.headers.get("X-Tenant-Action")).toBe("write");
    expect(tenantRequest.headers.get("X-Tenant-Assertion")).toBe("signed-tenant-assertion");
    expect(tenantRequest.headers.get("X-App-Auth")).toBeNull();
    expect(tenantRequest.headers.get("Authorization")).toBeNull();
    expect(await tenantRequest.json()).toMatchObject({
      envelope: { version: 2, ciphertext: expect.stringContaining("MSFT") }
    });
  });

  it("maps encryption failures to safe responses", async () => {
    const typedError = new Error("key service unavailable");
    typedError.status = 429;
    const typedFailure = await callRoute(createHarness({
      encryptTenantRecord: vi.fn(async () => { throw typedError; })
    }), makeRequest("PUT", JSON.stringify({ snapshot: { positions: [] } }), {
      "Content-Type": "application/json"
    }));
    expect(typedFailure.status).toBe(429);

    const genericFailure = await callRoute(createHarness({
      encryptTenantRecord: vi.fn(async () => { throw new Error("secret encryption detail"); })
    }), makeRequest("PUT", JSON.stringify({ snapshot: { positions: [] } }), {
      "Content-Type": "application/json"
    }));
    expect(genericFailure.status).toBe(503);
    expect(await genericFailure.json()).toEqual({ error: "Tenant snapshot encryption is unavailable." });
  });
});
