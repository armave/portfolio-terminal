// @ts-check

/**
 * @typedef {{
 *   isTenantPath: boolean,
 *   isTenantStateRoute: boolean,
 *   isAllowedTenantRoute: boolean,
 *   allowedMethods: string[]
 * }} TenantRoutePolicy
 */

/**
 * Classify tenant API paths once so method gating and route dispatch share the
 * same exact allowlist. Keep arbitrary nested paths fail-closed.
 *
 * @param {string} pathname
 * @returns {TenantRoutePolicy}
 */
export function classifyTenantRoute(pathname) {
  const isTenantPath = pathname === "/api/tenants" || pathname.startsWith("/api/tenants/");
  const isTenantStateRoute = /^\/api\/tenants\/[A-Za-z0-9_-]{8,80}\/workspaces\/[A-Za-z0-9_-]{8,80}\/portfolios\/[A-Za-z0-9_-]{8,80}\/state$/.test(pathname);
  const isTenantMembershipRoute = /^\/api\/tenants\/[A-Za-z0-9_-]{8,80}\/memberships(?:\/revoke)?$/.test(pathname);
  const isTenantKeyProvisionRoute = /^\/api\/tenants\/[A-Za-z0-9_-]{8,80}\/key\/provision$/.test(pathname);
  return {
    isTenantPath,
    isTenantStateRoute,
    isAllowedTenantRoute: pathname === "/api/tenants" ||
      isTenantMembershipRoute || isTenantKeyProvisionRoute || isTenantStateRoute,
    allowedMethods: isTenantStateRoute ? ["GET", "PUT"] : ["GET", "POST"]
  };
}

/**
 * Preserve the existing tenant-route method and path rejection semantics.
 *
 * @param {TenantRoutePolicy} policy
 * @param {string} method
 * @param {Record<string, string>} corsHeaders
 * @returns {Response | null}
 */
export function validateTenantRoutePolicy(policy, method, corsHeaders) {
  if (policy.isTenantPath && !policy.allowedMethods.includes(method)) {
    return new Response(JSON.stringify({ error: "Tenant directory route method is not supported." }), {
      status: 405,
      headers: { ...corsHeaders, "Allow": policy.allowedMethods.join(", "), "Cache-Control": "no-store" }
    });
  }
  if (policy.isTenantPath && !policy.isAllowedTenantRoute) {
    return new Response(JSON.stringify({ error: "Not found." }), {
      status: 404,
      headers: corsHeaders
    });
  }
  return null;
}

/** @typedef {import("../src/types/workerContracts").TenantStateRouteDependencies} TenantStateRouteDependencies */

/**
 * Owns the authenticated tenant financial-state adapter. Directory membership,
 * capabilities, KMS envelope context, and tenant DO assertions are rechecked
 * on every request; the v2 Durable Object remains the storage authority.
 *
 * @param {Request} request
 * @param {Env} env
 * @param {Record<string, string>} corsHeaders
 * @param {TenantStateRouteDependencies} dependencies
 * @returns {Promise<Response | null>}
 */
export async function handleTenantPortfolioStateRoute(request, env, corsHeaders, dependencies) {
  const {
    getPortfolioStateStub,
    maxRequestBytes,
    createTenantAuthorizationAssertion,
    decryptTenantRecord,
    encryptTenantRecord,
    isTenantKeyServiceError
  } = dependencies;
  const MAX_REQUEST_BYTES = maxRequestBytes;
  const pathname = new URL(request.url).pathname;
            // --- ACTION 0: Durable Object cloud portfolio state ---
            const tenantStateRoute = pathname.match(/^\/api\/tenants\/([A-Za-z0-9_-]{8,80})\/workspaces\/([A-Za-z0-9_-]{8,80})\/portfolios\/([A-Za-z0-9_-]{8,80})\/state$/);
            if (tenantStateRoute) {
                if (!env.PORTFOLIO_STATE_DO || !env.PORTFOLIO_TENANT_DO) return new Response(JSON.stringify({ error: "Tenant portfolio storage is not configured." }), { status: 404, headers: corsHeaders });
                const [_, tenantId, workspaceId, portfolioId] = tenantStateRoute;
                const identityStub = getPortfolioStateStub(env);
                if (!identityStub) {
                    return new Response(JSON.stringify({ error: "Portfolio identity service is unavailable." }), {
                        status: 503,
                        headers: { ...corsHeaders, "Cache-Control": "no-store" }
                    });
                }
                const authResponse = await identityStub.fetch(new Request(new URL("/api/auth/verify", request.url), { method: "POST", headers: request.headers, body: "{}" }));
                if (!authResponse.ok) return new Response(JSON.stringify({ error: "Authentication required." }), { status: 401, headers: corsHeaders });
                const authPayload = await authResponse.json().catch(() => null);
                const userId = authPayload?.user?.id;
                if (typeof userId !== "string") return new Response(JSON.stringify({ error: "Authenticated identity is invalid." }), { status: 401, headers: corsHeaders });
                const directoryResponse = await identityStub.fetch(new Request(new URL("/api/tenants", request.url), { method: "GET", headers: request.headers }));
                if (!directoryResponse.ok) return new Response(JSON.stringify({ error: "Tenant directory authorization failed." }), { status: 403, headers: corsHeaders });
                const directory = await directoryResponse.json().catch(() => null);
                if (directory?.mode !== "tenant-financial-data" || directory?.financialDataEnabled !== true) {
                    return new Response(JSON.stringify({ error: "Tenant financial storage is not enabled; activation and recovery gates remain open." }), { status: 503, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                }
                const tenantView = Array.isArray(directory?.tenants) ? directory.tenants.find((item) => item?.tenant?.id === tenantId) : null;
                const portfolio = Array.isArray(tenantView?.portfolios) ? tenantView.portfolios.find((item) => item?.id === portfolioId && item?.workspaceId === workspaceId) : null;
                const membership = tenantView?.membership;
                if (!tenantView || !portfolio || membership?.status !== "active") return new Response(JSON.stringify({ error: "Tenant portfolio access denied." }), { status: 404, headers: corsHeaders });
                const action = request.method === "PUT" ? "write" : "read";
                if (action === "read" && (membership.role === "guest" || !Array.isArray(portfolio.capabilities) || !portfolio.capabilities.includes("portfolio.read"))) {
                    return new Response(JSON.stringify({ error: "Tenant portfolio snapshot read access is denied." }), { status: 403, headers: corsHeaders });
                }
                if (action === "write" && (membership.role !== "owner" || !Array.isArray(portfolio.capabilities) || !portfolio.capabilities.includes("portfolio.update"))) {
                    return new Response(JSON.stringify({ error: "Tenant portfolio write access is denied." }), { status: 403, headers: corsHeaders });
                }

                /** @type {string | null} */
                let serializedSnapshot = null;
                if (request.method === "PUT") {
                    if (request.headers.get("Content-Type")?.toLowerCase().split(";")[0] !== "application/json") return new Response(JSON.stringify({ error: "Tenant state writes must use application/json." }), { status: 415, headers: corsHeaders });
                    const contentLength = Number(request.headers.get("Content-Length"));
                    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) return new Response(JSON.stringify({ error: "Tenant state exceeds the supported payload size." }), { status: 413, headers: corsHeaders });
                    const rawBody = await request.text();
                    if (new TextEncoder().encode(rawBody).byteLength > MAX_REQUEST_BYTES) return new Response(JSON.stringify({ error: "Tenant state exceeds the supported payload size." }), { status: 413, headers: corsHeaders });
                    let body;
                    try { body = JSON.parse(rawBody); } catch { return new Response(JSON.stringify({ error: "A valid tenant snapshot is required." }), { status: 400, headers: corsHeaders }); }
                    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !body.snapshot || typeof body.snapshot !== "object" || Array.isArray(body.snapshot)) {
                        return new Response(JSON.stringify({ error: "Tenant state writes accept one snapshot object." }), { status: 400, headers: corsHeaders });
                    }
                    serializedSnapshot = JSON.stringify(body.snapshot);
                    if (new TextEncoder().encode(serializedSnapshot).byteLength > MAX_REQUEST_BYTES) return new Response(JSON.stringify({ error: "Tenant state exceeds the supported payload size." }), { status: 413, headers: corsHeaders });
                }

                const keyRecordResponse = await identityStub.fetch(new Request(new URL(
                    `/api/tenants/${tenantId}/workspaces/${workspaceId}/portfolios/${portfolioId}/key-record-internal`, request.url
                ), { method: "GET", headers: request.headers }));
                if (!keyRecordResponse.ok) return new Response(JSON.stringify({ error: "Tenant encryption key is unavailable." }), {
                    status: keyRecordResponse.status === 404 ? 404 : 503, headers: { ...corsHeaders, "Cache-Control": "no-store" }
                });
                const keyPayload = await keyRecordResponse.json().catch(() => null);
                const keyRecord = keyPayload?.keyRecord;
                if (!keyRecord || keyRecord.tenantId !== tenantId) return new Response(JSON.stringify({ error: "Tenant encryption key is unavailable." }), { status: 503, headers: corsHeaders });

                const tenantCapabilities = Array.isArray(portfolio.capabilities) ? portfolio.capabilities : [];
                const canRead = tenantCapabilities.includes("portfolio.read");
                const canWrite = tenantCapabilities.includes("portfolio.update");
                const signed = await createTenantAuthorizationAssertion(env.TENANT_INTERNAL_AUTH_SECRET, {
                    tenantId, workspaceId, portfolioId, action, method: request.method, userId,
                    membershipVersion: membership.membershipVersion, directoryRevision: directory.revision,
                    role: membership.role, canRead, canWrite
                });
                if (!signed) return new Response(JSON.stringify({ error: "Tenant state signing secret is unavailable." }), { status: 503, headers: corsHeaders });
                const assertionHeaders = new Headers(request.headers);
                assertionHeaders.set("X-Tenant-Id", tenantId);
                assertionHeaders.set("X-Tenant-Workspace-Id", workspaceId);
                assertionHeaders.set("X-Tenant-Portfolio-Id", portfolioId);
                assertionHeaders.set("X-Tenant-Action", action);
                assertionHeaders.set("X-Tenant-User-Id", userId);
                assertionHeaders.set("X-Tenant-Membership-Version", String(membership.membershipVersion));
                assertionHeaders.set("X-Tenant-Directory-Revision", String(directory.revision));
                assertionHeaders.set("X-Tenant-Role", membership.role);
                assertionHeaders.set("X-Tenant-Can-Read", String(canRead));
                assertionHeaders.set("X-Tenant-Can-Write", String(canWrite));
                assertionHeaders.set("X-Tenant-Timestamp", String(signed.timestamp));
                assertionHeaders.set("X-Tenant-Nonce", signed.nonce);
                assertionHeaders.set("X-Tenant-Assertion", signed.assertion);
                assertionHeaders.delete("X-App-Auth");
                assertionHeaders.delete("Authorization");

                const recordContext = { tenantId, workspaceId, portfolioId, recordType: "snapshot" };
                let internalBody;
                if (request.method === "PUT") {
                    const snapshotToEncrypt = serializedSnapshot;
                    if (snapshotToEncrypt === null) {
                        return new Response(JSON.stringify({ error: "A tenant snapshot is required." }), {
                            status: 400,
                            headers: { ...corsHeaders, "Cache-Control": "no-store" }
                        });
                    }
                    let envelope;
                    try { envelope = await encryptTenantRecord({ env, keyRecord, context: recordContext, plaintext: snapshotToEncrypt }); }
                    catch (error) {
                        const status = isTenantKeyServiceError(error) ? error.status : 503;
                        return new Response(JSON.stringify({ error: "Tenant snapshot encryption is unavailable." }), { status, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                    }
                    internalBody = JSON.stringify({ envelope });
                }

                const tenantStub = env.PORTFOLIO_TENANT_DO.get(env.PORTFOLIO_TENANT_DO.idFromName(tenantId));
                const tenantResponse = await tenantStub.fetch(new Request("https://tenant-state.internal/api/tenant-state", { method: request.method, headers: assertionHeaders, body: internalBody }));
                const tenantHeaders = new Headers(tenantResponse.headers);
                Object.entries(corsHeaders).forEach(([name, value]) => tenantHeaders.set(name, value));
                tenantHeaders.set("Cache-Control", "no-store");
                if (request.method === "GET" && tenantResponse.ok) {
                    let stored;
                    try { stored = await tenantResponse.json(); } catch { return new Response(JSON.stringify({ error: "Stored tenant snapshot is unavailable." }), { status: 503, headers: tenantHeaders }); }
                    if (!stored?.envelope) return new Response(JSON.stringify({ error: "Stored tenant snapshot is unavailable." }), { status: 503, headers: tenantHeaders });
                    try {
                        const plaintext = await decryptTenantRecord({ env, keyRecord, context: recordContext, envelope: stored.envelope });
                        let snapshot;
                        try { snapshot = JSON.parse(new TextDecoder().decode(plaintext)); } finally { plaintext.fill(0); }
                        return new Response(JSON.stringify({ snapshot }), { status: 200, headers: tenantHeaders });
                    } catch (error) {
                        const status = isTenantKeyServiceError(error) ? error.status : 503;
                        return new Response(JSON.stringify({ error: "Stored tenant snapshot failed authentication or decryption." }), { status, headers: tenantHeaders });
                    }
                }
                return new Response(tenantResponse.body, { status: tenantResponse.status, statusText: tenantResponse.statusText, headers: tenantHeaders });
            }

  return null;
}
