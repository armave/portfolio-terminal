// @ts-check
import { jsonError } from "./httpSecurity.js";

/** @typedef {{fetch: (request: Request) => Promise<Response>}} AuthStub */
/** @typedef {{id: string, role?: string} | null} AuthPrincipal */

/**
 * @typedef {{
 *   authEdgeRateLimitedPaths: Set<string>,
 *   enforceAuthEdgeRateLimit: (request: Request, env: Env, pathname: string, corsHeaders: Record<string, string>) => Promise<Response | null>,
 *   getPortfolioStateStub: (env: Env) => AuthStub | null,
 *   resolveAuthPrincipal: (authStub: AuthStub, request: Request) => Promise<AuthPrincipal>,
 *   enforceAccountRateLimit: (request: Request, env: Env, action: string, role: string, accountId: string, corsHeaders: Record<string, string>) => Promise<Response | null>,
 *   constantTimeSecretEquals: (candidate: unknown, expected: string) => Promise<boolean>,
 *   logServerDiagnostic: (level: string, event: string, error: unknown) => void
 * }} AuthRouteDependencies
 */

/** @param {Request} request @param {Env} env @param {Record<string, string>} corsHeaders @returns {Response | null} */
export function handleHealthRoute(request, env, corsHeaders) {
    if (new URL(request.url).pathname !== "/health") return null;
    if (request.method !== "GET") return jsonError("Health endpoint only supports GET.", 405, corsHeaders);
    const deploymentSha = typeof env?.DEPLOYMENT_SHA === "string" &&
        /^[0-9a-f]{40}$/i.test(env.DEPLOYMENT_SHA) ? env.DEPLOYMENT_SHA : null;
    const headers = new Headers();
    for (const [name, value] of Object.entries(corsHeaders)) {
        if (typeof value === "string") headers.set(name, value);
    }
    headers.set("Content-Type", "application/json");
    headers.set("Cache-Control", "no-store");
    return new Response(JSON.stringify({ ok: true, service: "trading-proxy", deploymentSha }), {
        status: 200, headers
    });
}

/**
 * @param {Request} request
 * @param {Env} env
 * @param {Record<string, string>} corsHeaders
 * @param {AuthRouteDependencies} dependencies
 * @returns {Promise<Response | null>}
 */
export async function handleAuthRoute(request, env, corsHeaders, dependencies) {
    const pathname = new URL(request.url).pathname;
    if (!pathname.startsWith("/api/auth/")) return null;

    if (request.method !== "OPTIONS" && dependencies.authEdgeRateLimitedPaths.has(pathname)) {
        const limited = await dependencies.enforceAuthEdgeRateLimit(request, env, pathname, corsHeaders);
        if (limited) return limited;
    }
    if (!env.PORTFOLIO_STATE_DO) return jsonError("PORTFOLIO_STATE_DO binding is missing.", 500, corsHeaders);
    const authStub = dependencies.getPortfolioStateStub(env);
    if (!authStub) return jsonError("Account service unavailable. Check the Cloudflare Worker logs.", 503, corsHeaders);

    if (["/api/auth/verify", "/api/auth/me", "/api/auth/cloud-key"].includes(pathname) &&
        (env.GUEST_ACCOUNT_RATE_LIMITER || env.PROXY_RATE_LIMITER_REQUIRED === "true")) {
        const principal = await dependencies.resolveAuthPrincipal(authStub, request);
        if (principal?.role === "guest") {
            const limited = await dependencies.enforceAccountRateLimit(
                request, env, pathname.slice("/api/auth/".length), "guest", principal.id, corsHeaders
            );
            if (limited) return limited;
        }
    }

    if (pathname === "/api/auth/startup-bundle" && request.method !== "GET" && request.method !== "OPTIONS") {
        return jsonError("Method not allowed.", 405, { ...corsHeaders, "Cache-Control": "no-store" });
    }

    let forwardedRequest = request;
    if (request.method === "POST") {
        if (request.headers.get("Content-Type")?.toLowerCase().includes("application/json") !== true) {
            return jsonError("Authentication requests must use application/json.", 415, corsHeaders);
        }
        const declaredLength = Number(request.headers.get("Content-Length") || 0);
        if (Number.isFinite(declaredLength) && declaredLength > 8192) {
            return jsonError("Authentication request exceeds the 8 KB limit.", 413, corsHeaders);
        }
        let rawBody = "";
        const reader = request.body?.getReader();
        if (reader) {
            const chunks = [];
            let receivedBytes = 0;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    receivedBytes += value.byteLength;
                    if (receivedBytes > 8192) {
                        await reader.cancel("Authentication request exceeds the configured limit.");
                        return jsonError("Authentication request exceeds the 8 KB limit.", 413, corsHeaders);
                    }
                    chunks.push(value);
                }
            } finally {
                reader.releaseLock();
            }
            const bytes = new Uint8Array(receivedBytes);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            }
            rawBody = new TextDecoder().decode(bytes);
        }
        let payload;
        try { payload = JSON.parse(rawBody); }
        catch { return jsonError("Invalid JSON request body.", 400, corsHeaders); }
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
            return jsonError("Invalid JSON request body.", 400, corsHeaders);
        }
        const headers = new Headers(request.headers);
        headers.delete("Content-Length");
        if (pathname === "/api/auth/bootstrap") {
            if (!env.GATEWAY_SECRET ||
                !(await dependencies.constantTimeSecretEquals(payload.bootstrapSecret, env.GATEWAY_SECRET))) {
                return jsonError("Initial setup requires the configured Gateway Secret.", 401, corsHeaders);
            }
            delete payload.bootstrapSecret;
            const workspaceKeyBytes = crypto.getRandomValues(new Uint8Array(32));
            const workspaceEncryptionKey = Array.from(
                workspaceKeyBytes, (byte) => byte.toString(16).padStart(2, "0")
            ).join("");
            headers.set("X-Bootstrap-Authorized", "true");
            headers.set("X-Workspace-Encryption-Key", workspaceEncryptionKey);
        }
        headers.set("Content-Type", "application/json");
        forwardedRequest = new Request(request.url, {
            method: "POST", headers, body: JSON.stringify(payload)
        });
    }

    let authResponse;
    try {
        authResponse = await authStub.fetch(forwardedRequest);
    } catch (error) {
        dependencies.logServerDiagnostic("error", "account_durable_object_request_failed", error);
        return jsonError("Account service unavailable. Check the Cloudflare Worker logs.", 503, corsHeaders);
    }
    // The startup bundle includes the already-validated principal. Apply the
    // same guest/account limiter after the single DO read, before any bundle bytes
    // are returned to the browser; the IP edge limiter still runs before the DO.
    if (request.method === "GET" && pathname === "/api/auth/startup-bundle" &&
        (env.GUEST_ACCOUNT_RATE_LIMITER || env.PROXY_RATE_LIMITER_REQUIRED === "true")) {
        const principalRole = authResponse.headers.get("X-Portfolio-Auth-Role");
        const principalId = authResponse.headers.get("X-Portfolio-Auth-Account");
        if (principalRole === "guest" && principalId) {
            const limited = await dependencies.enforceAccountRateLimit(
                request, env, "me", "guest", principalId, corsHeaders
            );
            if (limited) return limited;
        }
    }

    const authHeaders = new Headers(authResponse.headers);
    Object.entries(corsHeaders).forEach(([name, value]) => authHeaders.set(name, value));
    if (pathname === "/api/auth/startup-bundle") {
        authHeaders.delete("X-Portfolio-Auth-Role");
        authHeaders.delete("X-Portfolio-Auth-Account");
        authHeaders.set("Cache-Control", "no-store");
    }
    return new Response(authResponse.body, {
        status: authResponse.status, statusText: authResponse.statusText, headers: authHeaders
    });
}
