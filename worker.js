import { sanitizeFreedomMarketDepth } from "./src/services/freedomMarketDepth.js";
import { logServerDiagnostic } from "./safeServerDiagnostics.js";
import { MAX_TICKERS, applyWorkerSecurityHeaders, isValidDateOnly, jsonError, resolveCorsHeaders, validSymbolList } from "./worker/httpSecurity.js";
import { handleAuthRoute, handleHealthRoute } from "./worker/authRoutes.js";
import { handleMarketProxyRoute } from "./worker/marketProxyRoutes.js";
import { createTenantAuthorizationAssertion } from "./worker/auth.js";
import { decryptTenantRecord, encryptTenantRecord, TenantKeyServiceError } from "./tenant-key-service.js";
import { createFreedomRouteHandlers } from "./worker/freedomRoutes.js";
import { handleStateAndDirectoryRoute } from "./worker/stateRoutes.js";
import {
    classifyTenantRoute,
    handleTenantPortfolioStateRoute,
    validateTenantRoutePolicy
} from "./worker/tenantRoutes.js";
import { createProviderResponseCache, withProviderCacheMetadata } from "./worker/providerResponseCache.js";
import { AUTH_EDGE_RATE_LIMITED_PATHS, enforceAuthEdgeRateLimit, isTrustedCloudflareClientIp } from "./worker/rateLimit.js";
import { getLatestCompletedBrokerReportDate, listBrokerReportBusinessDates } from "./src/domain/brokerNetAssetsHistory.js";

// Production rollback keeps the December 3 Worker routes and Durable Object contract.
// Keep the live stream and one-shot diagnostic on the same global-position book model.
export { sanitizeFreedomMarketDepth };


async function constantTimeSecretEquals(candidate, expected) {
    if (typeof candidate !== "string" || typeof expected !== "string") return false;
    const encoder = new TextEncoder();
    const [candidateDigest, expectedDigest] = await Promise.all([
        crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
        crypto.subtle.digest("SHA-256", encoder.encode(expected))
    ]);
    const left = new Uint8Array(candidateDigest);
    const right = new Uint8Array(expectedDigest);
    let mismatch = candidate.length === expected.length ? 0 : 1;
    for (let index = 0; index < left.length; index += 1) {
        mismatch |= left[index] ^ right[index];
    }
    return mismatch === 0;
}

const MAX_REQUEST_BYTES = 20 * 1024 * 1024;
const PROVIDER_CACHE_TTL_MS = {
    yahoo_quote: 8_000,
    yahoo_deep: 6 * 60 * 60 * 1000,
    freedom_quote: 5_000,
    finnhub: 5_000,
    finnhub_news: 15 * 60 * 1000,
    stocktwits: 5 * 60 * 1000,
    twelvedata: 5_000,
    finnhub_history: 5 * 60 * 1000,
    finnhub_events: 3 * 60 * 60 * 1000,
    finnhub_calendar: 24 * 60 * 60 * 1000,
    finnhub_market_status: 15_000
};
const PROVIDER_COOLDOWN_MS = {
    yahoo_quote: 3_000,
    yahoo_deep: 15_000,
    freedom_quote: 10_000,
    finnhub: 5_000,
    finnhub_news: 15_000,
    stocktwits: 15_000,
    twelvedata: 5_000,
    finnhub_history: 15_000,
    finnhub_events: 15_000,
    finnhub_calendar: 30_000,
    finnhub_market_status: 5_000
};
const providerCooldowns = new Map();
const providerSymbolCooldowns = new Map();

const SAFE_PROVIDER_METRIC_NAMES = new Set(["cache_hit", "cache_failure", "provider_cooldown", "provider_request", "provider_failure"]);
const SAFE_PROVIDER_METRIC_PROVIDERS = new Set(["freedom_quote", "finnhub", "finnhub_news", "stocktwits", "twelvedata", "finnhub_history", "finnhub_calendar", "finnhub_market_status", "finnhub_events", "yahoo_quote", "yahoo_deep"]);

function providerMetric(metric, fields = {}) {
    // Metrics are intentionally non-identifying: never spread caller fields.
    const values = fields && typeof fields === "object" && !Array.isArray(fields) ? fields : {};
    const entry = {
        type: "provider_metric",
        metric: SAFE_PROVIDER_METRIC_NAMES.has(metric) ? metric : "unknown",
        provider: SAFE_PROVIDER_METRIC_PROVIDERS.has(values.provider) ? values.provider : "unknown"
    };
    if (Number.isFinite(values.durationMs) && values.durationMs >= 0) entry.durationMs = values.durationMs;
    if (typeof values.success === "boolean") entry.success = values.success;
    console.info(JSON.stringify(entry));
}

const providerResponseCache = createProviderResponseCache({
    onCacheError: (_operation, provider) => providerMetric("cache_failure", { provider })
});

/**
 * Reset isolate-local market-provider state between independent Worker tests.
 * This is not exposed through an HTTP route and does not affect production request handling.
 */
export function clearProviderResponseStateForTests() {
    providerResponseCache.clear();
    providerCooldowns.clear();
    providerSymbolCooldowns.clear();
}

function providerRetryAfterMs(error, fallbackMs) {
    const raw = error?.headers?.get?.("Retry-After");
    if (typeof raw === "string" && raw.trim()) {
        const seconds = Number(raw);
        const parsed = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now();
        if (Number.isFinite(parsed)) return Math.max(1000, Math.min(60_000, parsed));
    }
    const supplied = Number(error?.retryAfterMs);
    if (Number.isFinite(supplied) && supplied > 0) return Math.max(1000, Math.min(60_000, supplied));
    return Math.max(1000, Math.min(60_000, fallbackMs));
}

function isProviderWideFailure(error) {
    const status = Number(error?.status);
    return status === 401 || status === 403 || status === 408 || status === 425 ||
        status === 429 || status >= 500 || error instanceof TypeError;
}

function providerCooldownError(provider, retryAfterMs) {
    return Object.assign(
        new Error(`${provider} provider temporarily cooling down after an upstream failure.`),
        { status: 429, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) }
    );
}

async function withProviderCache(provider, key, fetcher, options = {}) {
    const cacheKey = `${provider}:${key}`;
    const now = Date.now();
    const ttlMs = Number.isSafeInteger(options.ttlMs) && options.ttlMs > 0
        ? options.ttlMs
        : (PROVIDER_CACHE_TTL_MS[provider] || 5_000);
    const staleIfErrorMs = Number.isSafeInteger(options.staleIfErrorMs) && options.staleIfErrorMs > 0
        ? options.staleIfErrorMs
        : 0;
    const cacheOptions = {
        ttlMs,
        staleIfErrorMs,
        persist: options.persist === true,
        ...(options.persist === true && options.kv ? { kv: options.kv } : {})
    };
    const cached = await providerResponseCache.get(provider, key, cacheOptions);
    const includeCacheMetadata = options.includeCacheMetadata === true;
    if (cached && cached.freshUntil > now) {
        providerMetric("cache_hit", { provider });
        return includeCacheMetadata
            ? withProviderCacheMetadata(cached, now, false)
            : cached.value;
    }

    const cacheKeyEntry = cached && cached.staleUntil > now ? cached : null;
    const providerCooldownUntil = providerCooldowns.get(provider) || 0;
    const symbolCooldownUntil = providerSymbolCooldowns.get(cacheKey) || 0;
    const cooldownUntil = Math.max(providerCooldownUntil, symbolCooldownUntil);
    if (cooldownUntil > now) {
        providerMetric("provider_cooldown", { provider });
        if (cacheKeyEntry && staleIfErrorMs > 0) {
            providerMetric("cache_hit", { provider });
            return includeCacheMetadata
                ? withProviderCacheMetadata(cacheKeyEntry, now, true)
                : cacheKeyEntry.value;
        }
        throw providerCooldownError(provider, cooldownUntil - now);
    }

    // Cloudflare ties asynchronous work to the incoming request. Never store
    // provider Promises in a module-global cache; only completed values and
    // cooldown timestamps are shared. KV is public-data storage, not a lock.
    const startedAt = now;
    try {
        const value = await fetcher();
        const stored = await providerResponseCache.set(provider, key, value, cacheOptions);
        providerCooldowns.delete(provider);
        providerSymbolCooldowns.delete(cacheKey);
        providerMetric("provider_request", { provider, durationMs: Date.now() - startedAt, success: true });
        return includeCacheMetadata && stored
            ? withProviderCacheMetadata(stored, Date.now(), false)
            : value;
    } catch (error) {
        const cooldownMs = providerRetryAfterMs(error, PROVIDER_COOLDOWN_MS[provider] || 5_000);
        const expiresAt = Date.now() + cooldownMs;
        if (isProviderWideFailure(error)) {
            providerCooldowns.set(provider, expiresAt);
        } else {
            providerSymbolCooldowns.set(cacheKey, expiresAt);
            if (providerSymbolCooldowns.size > 500) {
                providerSymbolCooldowns.delete(providerSymbolCooldowns.keys().next().value);
            }
        }
        if (error && typeof error === "object") {
            error.retryAfterSeconds = Math.max(1, Math.ceil(cooldownMs / 1000));
        }
        providerMetric("provider_failure", { provider, durationMs: Date.now() - startedAt });
        if (cacheKeyEntry && staleIfErrorMs > 0 && cacheKeyEntry.staleUntil > Date.now()) {
            providerMetric("cache_hit", { provider });
            return includeCacheMetadata
                ? withProviderCacheMetadata(cacheKeyEntry, Date.now(), true)
                : cacheKeyEntry.value;
        }
        throw error;
    }
}


const PORTFOLIO_STATE_INTERNAL_BODY_MAX_BYTES = 1024 * 1024;
const GUEST_ACCOUNT_RATE_LIMIT_PERIOD_SECONDS = 60;
const EXPENSIVE_PROXY_ACTIONS = new Set(["gemini", "news", "stocktwits", "freedom-net-assets-report", "freedom-net-assets-history"]);

function bytesToHex(bytes) {
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function signPortfolioStateInternalRequest(request, env) {
    const secret = typeof env?.TENANT_INTERNAL_AUTH_SECRET === "string"
        ? env.TENANT_INTERNAL_AUTH_SECRET
        : "";
    if (secret.length < 32) throw new Error("Portfolio State internal signing is not configured.");

    const url = new URL(request.url);
    if (!url.pathname.startsWith("/internal/")) return request;
    const body = await request.clone().arrayBuffer();
    if (body.byteLength > PORTFOLIO_STATE_INTERNAL_BODY_MAX_BYTES) {
        throw new Error("Portfolio State internal request exceeds its size limit.");
    }
    const bodyDigest = bytesToHex(await crypto.subtle.digest("SHA-256", body));
    const timestamp = Date.now();
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const canonical = [
        request.method.toUpperCase(), url.pathname, url.search,
        bodyDigest, String(timestamp), nonce
    ].join("\n");
    const key = await crypto.subtle.importKey(
        "raw", new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
    const headers = new Headers(request.headers);
    headers.set("X-Portfolio-State-Timestamp", String(timestamp));
    headers.set("X-Portfolio-State-Nonce", nonce);
    headers.set("X-Portfolio-State-Assertion", bytesToHex(signature));
    return new Request(request, { headers });
}

function getPortfolioStateStub(env) {
    const namespace = env?.PORTFOLIO_STATE_DO;
    if (!namespace || typeof namespace.idFromName !== "function" || typeof namespace.get !== "function") return null;
    const stub = namespace.get(namespace.idFromName("portfolio_state"));
    return {
        fetch: async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            if (new URL(request.url).pathname.startsWith("/internal/") &&
                typeof env?.TENANT_INTERNAL_AUTH_SECRET === "string" &&
                env.TENANT_INTERNAL_AUTH_SECRET.length >= 32) {
                return stub.fetch(await signPortfolioStateInternalRequest(request, env));
            }
            return stub.fetch(input, init);
        }
    };
}



function getBrokerStreamStub(env) {
    const namespace = env?.BROKER_STREAM_DO;
    if (!namespace || typeof namespace.idFromName !== "function" || typeof namespace.get !== "function") {
        return null;
    }
    const stub = namespace.get(namespace.idFromName("broker_stream"));
    return {
        fetch: async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            if (new URL(request.url).pathname.startsWith("/internal/")) {
                return stub.fetch(await signPortfolioStateInternalRequest(request, env));
            }
            return stub.fetch(input, init);
        }
    };
}

/**
 * Transfer a sanitized, persisted provider cooldown from the legacy v1 DO to
 * the new broker-stream DO before the latter can issue any TradeNet login.
 * The destination migration is transactional and idempotent.
 */
async function ensureBrokerStreamCooldownMigrated(env, corsHeaders) {
    const localOrTest = env?.ENVIRONMENT === undefined ||
        env.ENVIRONMENT === "test" || env.ENVIRONMENT === "development";
    if (!env?.BROKER_STREAM_DO && localOrTest) return null;
    const streamStub = getBrokerStreamStub(env);
    if (!streamStub) return jsonError("BROKER_STREAM_DO binding is missing.", 503, corsHeaders);

    try {
        const statusResponse = await streamStub.fetch(new Request(
            "https://broker-stream.internal/internal/freedom-tradenet-cooldown/migration"
        ));
        const status = await statusResponse.json().catch(() => null);
        if (!statusResponse.ok || !status || typeof status.migrated !== "boolean") {
            return jsonError("TradeNet cooldown migration is temporarily unavailable.", 503, corsHeaders);
        }
        if (status.migrated) return null;

        let cooldown = null;
        const legacyStub = getPortfolioStateStub(env);
        if (!legacyStub) {
            return jsonError("The existing TradeNet login cooldown could not be verified.", 503, corsHeaders);
        }
        const legacyResponse = await legacyStub.fetch(new Request(
            "https://portfolio-state.internal/internal/freedom-tradenet-cooldown/export"
        ));
        const legacy = await legacyResponse.json().catch(() => null);
        if (!legacyResponse.ok || !legacy || !Object.prototype.hasOwnProperty.call(legacy, "cooldown")) {
            return jsonError("The existing TradeNet login cooldown could not be verified.", 503, corsHeaders);
        }
        if (legacy.cooldown !== null) {
            const candidate = legacy.cooldown;
            if (!candidate || typeof candidate !== "object" ||
                !["login_blocked", "rate_limited"].includes(candidate.kind) ||
                !(candidate.until === null ||
                    (Number.isSafeInteger(candidate.until) && candidate.until >= 0))) {
                return jsonError("The existing TradeNet login cooldown is invalid.", 503, corsHeaders);
            }
            cooldown = { kind: candidate.kind, until: candidate.until };
        }

        const migrationResponse = await streamStub.fetch(new Request(
            "https://broker-stream.internal/internal/freedom-tradenet-cooldown/migration",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ cooldown })
            }
        ));
        const migration = await migrationResponse.json().catch(() => null);
        if (!migrationResponse.ok || migration?.ok !== true || migration?.migrated !== true) {
            return jsonError("TradeNet cooldown migration is temporarily unavailable.", 503, corsHeaders);
        }
        return null;
    } catch (error) {
        logServerDiagnostic("error", "tradenet_cooldown_migration_failed", error);
        return jsonError("TradeNet cooldown migration is temporarily unavailable.", 503, corsHeaders);
    }
}

const freedomRouteHandlers = createFreedomRouteHandlers({
    getPortfolioStateStub,
    getBrokerStreamStub,
    ensureBrokerStreamCooldownMigrated,
    withProviderCache,
    fetchWithTimeout,
    logServerDiagnostic
});

async function enforceAccountRateLimit(request, env, action, role, accountId, corsHeaders) {
    const required = env.PROXY_RATE_LIMITER_REQUIRED === "true";
    const limiter = role === "guest" ? env.GUEST_ACCOUNT_RATE_LIMITER : env.PROXY_RATE_LIMITER;
    if (!limiter || typeof limiter.limit !== "function") {
        if (!required) return null;
        return jsonError("Request protection is temporarily unavailable.", 503, { ...corsHeaders, "Cache-Control": "no-store" });
    }
    const clientIp = request.headers.get("CF-Connecting-IP")?.trim();
    if (!isTrustedCloudflareClientIp(clientIp)) {
        if (!required) return null;
        return jsonError("Request protection is temporarily unavailable.", 503, { ...corsHeaders, "Cache-Control": "no-store" });
    }
    try {
        const identity = role === "guest" ? String(accountId || "unknown") : "admin";
        const { success } = await limiter.limit({ key: `proxy:${action}:${identity}:${clientIp}` });
        if (typeof success !== "boolean") throw new Error("Invalid proxy rate-limit decision.");
        if (success) return null;
        return jsonError("Too many requests. Try again shortly.", 429, {
            ...corsHeaders, "Cache-Control": "no-store", "Retry-After": String(GUEST_ACCOUNT_RATE_LIMIT_PERIOD_SECONDS)
        });
    } catch {
        if (!required) return null;
        return jsonError("Request protection is temporarily unavailable.", 503, { ...corsHeaders, "Cache-Control": "no-store" });
    }
}

async function resolveAuthPrincipal(authStub, request) {
    const headers = new Headers({ "Content-Type": "application/json" });
    const appAuth = request.headers.get("X-App-Auth");
    const authorization = request.headers.get("Authorization");
    if (appAuth) headers.set("X-App-Auth", appAuth);
    if (authorization) headers.set("Authorization", authorization);
    if (!appAuth && !authorization) return null;
    try {
        const response = await authStub.fetch(new Request("https://auth.internal/api/auth/verify", {
            method: "POST", headers, body: "{}"
        }));
        if (!response.ok) return null;
        const payload = await response.json().catch(() => null);
        return payload?.user && typeof payload.user.id === "string"
            ? { id: payload.user.id, role: payload.user.role }
            : null;
    } catch {
        return null;
    }
}



export async function fetchWithTimeout(input, init = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const externalSignal = init.signal;
    const abortFromExternal = () => controller.abort(externalSignal?.reason);
    if (externalSignal?.aborted) {
        controller.abort(externalSignal.reason);
    } else {
        externalSignal?.addEventListener("abort", abortFromExternal, { once: true });
    }

    let cleanedUp = false;
    let timeoutId;
    const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        clearTimeout(timeoutId);
        externalSignal?.removeEventListener("abort", abortFromExternal);
    };
    timeoutId = setTimeout(() => controller.abort(new Error("Upstream request timed out")), timeoutMs);

    try {
        const response = await fetch(input, { ...init, signal: controller.signal });
        if (!response.body) {
            cleanup();
            return response;
        }

        // fetch() resolves when headers arrive, not when the body is consumed.
        // Keep the timeout and external abort wired until the caller finishes reading.
        const reader = response.body.getReader();
        const timedBody = new ReadableStream({
            async pull(streamController) {
                try {
                    const { done, value } = await reader.read();
                    if (done) {
                        streamController.close();
                        cleanup();
                    } else {
                        streamController.enqueue(value);
                    }
                } catch (error) {
                    cleanup();
                    streamController.error(error);
                }
            },
            async cancel(reason) {
                try {
                    await reader.cancel(reason);
                } finally {
                    cleanup();
                }
            }
        });
        return new Response(timedBody, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers
        });
    } catch (error) {
        cleanup();
        throw error;
    }
}

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";


export function normalizeMarketState(value) {
    const marketState = typeof value === "string" ? value : "CLOSED";
    if (marketState === "PREPRE") return "PRE";
    if (marketState === "POSTPOST") return "POST";
    return marketState;
}

/**
 * Obtains an ephemeral Yahoo session cookie and authorization crumb.
 */
async function getYahooCredentials() {
    // Step 1: Hit fc.yahoo.com to acquire the initial session cookie
    const initRes = await fetchWithTimeout("https://fc.yahoo.com", {
        headers: { "User-Agent": USER_AGENT }
    });

    const rawCookie = initRes.headers.get("set-cookie") || "";
    const cookieMatch = rawCookie.match(/(A[13]=[^;]+)/);
    const cookie = cookieMatch ? cookieMatch[1] : "";

    // Step 2: Use the cookie to request the session crumb
    const crumbRes = await fetchWithTimeout("https://query1.finance.yahoo.com/v1/test/getcrumb", {
        headers: {
            "User-Agent": USER_AGENT,
            "Cookie": cookie
        }
    });

    if (!crumbRes.ok) {
        throw new Error(`Failed to acquire Yahoo crumb (HTTP ${crumbRes.status})`);
    }

    const crumb = await crumbRes.text();
    return { cookie, crumb: crumb.trim() };
}

/**
 * Return only the USD account fields consumed by the app. Never forward the
 * broker's raw response (which includes account identifiers and unrelated data).
 * Preserve the response envelope expected by normalizeFreedomPortfolio().
 */
/** Return only fields required to identify open sell-limit orders. */


/**
 * Obtain a short-lived TradeNet account SID for a single diagnostic request.
 * Credentials and SID remain inside the Worker; neither is logged or returned.
 */








/**
 * Fetch one production active-orders snapshot over the authenticated TradeNet stream.
 * Only the normalized allowlisted order fields leave the Worker; the SID and raw
 * broker payload stay server-side. The socket is deliberately short-lived.
 */


/**
 * Subscribe to one allowlisted TradeNet read-only account/market event and
 * return only schema metadata. Portfolio numbers, tickers, login names, IDs,
 * credentials, and the SID never leave the Worker in this diagnostic.
 */


/**
 * Resolve one compact US-equities status from the public markets event.
 * Prefer FIX (the combined NYSE/Nasdaq market); older payload variants may
 * expose the exchanges separately, in which case report MIXED when they differ.
 */

/**
 * Resolve one compact US-equities phase from the public markets event.
 * Prefer FIX (the combined US market); if absent, compare Nasdaq and NYSE and
 * report MIXED when their normalized states disagree rather than choosing one.
 * Preserve only the documented schedule/time fields; provider payloads stay bounded.
 */








/**
 * Normalize only the authoritative total from a TradeNet account_at_end broker
 * report. Historical position quote fields are deliberately not used to
 * reconstruct the reported total.
 */

async function handleWorkerRequest(request, env) {

        const corsHeaders = resolveCorsHeaders(request, env);
        if (!corsHeaders) {
            return jsonError("Origin is not allowed.", 403, {
                "Content-Type": "application/json",
                "Vary": "Origin"
            });
        }

        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: corsHeaders });
        }

        const incomingUrl = new URL(request.url);
        const tenantRoutePolicy = classifyTenantRoute(incomingUrl.pathname);
        const tenantStatePathForMethod = tenantRoutePolicy.isTenantStateRoute;

        // PUT is allowed only for the exact tenant-state route. HEAD is
        // allowed only for authenticated metadata-only probes of the shared
        // portfolio state and history records; it never returns encrypted data.
        const cloudRecordMetadataRead = request.method === "HEAD" &&
            (incomingUrl.pathname === "/api/state" || incomingUrl.pathname === "/api/history");
        if (request.method !== "GET" && request.method !== "POST" &&
            !(request.method === "PUT" && tenantStatePathForMethod) &&
            !cloudRecordMetadataRead) {
            return jsonError("Method not allowed.", 405, corsHeaders);
        }



        const healthResponse = handleHealthRoute(request, env, corsHeaders);
        if (healthResponse) return healthResponse;

        // Browser WebSocket constructors cannot set Authorization headers. The
        // one-use ticket was minted by an authenticated request and is consumed
        // by the Durable Object before it accepts this persistent socket.
        const socketUpgradeResponse = await freedomRouteHandlers.handleFreedomWebSocketUpgradeRoute(
            request, incomingUrl, env, corsHeaders
        );
        if (socketUpgradeResponse) return socketUpgradeResponse;

        const authRouteResponse = await handleAuthRoute(request, env, corsHeaders, {
            authEdgeRateLimitedPaths: AUTH_EDGE_RATE_LIMITED_PATHS,
            enforceAuthEdgeRateLimit,
            getPortfolioStateStub,
            resolveAuthPrincipal,
            enforceAccountRateLimit,
            constantTimeSecretEquals,
            logServerDiagnostic
        });
        if (authRouteResponse) return authRouteResponse;

        // SECURITY CHECK: Validate an account session (the Gateway Secret is bootstrap-only).
        const authHeader = request.headers.get("Authorization") || "";
        const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
        const clientSecret = request.headers.get("X-App-Auth") || bearerToken;
        const isBootstrapCredential = Boolean(
            env.GATEWAY_SECRET && await constantTimeSecretEquals(clientSecret, env.GATEWAY_SECRET)
        );
        let legacyBootstrapAccess = false;
        let accountRole = "";
        let accountId = "";
        if (env.PORTFOLIO_STATE_DO && isBootstrapCredential) {
            const authStub = getPortfolioStateStub(env);
            const statusResponse = await authStub.fetch(new Request("https://auth.internal/api/auth/status"));
            const authStatus = statusResponse.ok ? await statusResponse.json().catch(() => null) : null;
            // Keep existing Gateway-Secret-only clients working until the first
            // admin account is created. Bootstrap closes this compatibility path.
            legacyBootstrapAccess = authStatus?.setupRequired === true;
        }
        if (env.PORTFOLIO_STATE_DO && clientSecret) {
            const authStub = getPortfolioStateStub(env);
            const verifyResponse = await authStub.fetch(new Request("https://auth.internal/api/auth/verify", {
                method: "POST",
                headers: { Authorization: "Bearer " + clientSecret, "Content-Type": "application/json" },
                body: "{}"
            }));
            if (verifyResponse.ok) {
                const principal = await verifyResponse.json().catch(() => null);
                accountRole = principal?.user?.role || "";
                accountId = typeof principal?.user?.id === "string" ? principal.user.id : "";
            }
        }
        // Retain the Gateway Secret path only for deployments without the account
        // store and during the one-time upgrade window before the first admin.
        const gatewayAdmin = !env.PORTFOLIO_STATE_DO && isBootstrapCredential || legacyBootstrapAccess;
        if (gatewayAdmin && !accountRole) accountRole = "admin";
        if (gatewayAdmin && !accountId) accountId = "legacy-admin";
        if (!gatewayAdmin && !accountRole) return jsonError("Unauthorized gateway access.", 401, corsHeaders);
        // Tenant-directory writes are separately authorized by the Durable Object
        // against the caller's stored tenant-owner membership. Do not treat the
        // current global admin/guest role as tenant authorization.
        const url = new URL(request.url);
        const action = url.searchParams.get("action");
        const pathname = url.pathname;
        // Parse and validate the request contract before reading any POST body.
        // Authenticated but invalid requests should not consume the body budget.
        const symbol = (url.searchParams.get("symbol") || url.searchParams.get("ticker") || "").toUpperCase();
        // The legacy Yahoo deep-data endpoint uses POST for a read-only lookup.
        // Keep this guest exception limited to the root route with no action and
        // a validated symbol; all other guest POST requests remain forbidden.
        const guestYahooDeepDataRead = request.method === "POST" &&
            accountRole === "guest" &&
            !gatewayAdmin &&
            pathname === "/" &&
            action === null &&
            Boolean(symbol) &&
            validSymbolList(symbol);
        const tenantRouteFailure = validateTenantRoutePolicy(tenantRoutePolicy, request.method, corsHeaders);
        if (tenantRouteFailure) return tenantRouteFailure;
        const tenantDirectoryRoute = tenantRoutePolicy.isAllowedTenantRoute;
        if (request.method === "POST" && accountRole !== "admin" && !gatewayAdmin &&
            !tenantDirectoryRoute && !guestYahooDeepDataRead) {
            return jsonError("Guest accounts have read-only access.", 403, corsHeaders);
        }
        if (accountRole === "guest") {
            const sharedDataPath = ["/api/state", "/api/history", "/api/margin-digest", "/api/margin-digest-migration"].includes(pathname);
            const sharedDataAction = [
                "state", "history", "freedom-test", "freedom-positions", "freedom-net-assets-report", "freedom-net-assets-history", "freedom-trades",
                "freedom-orders", "freedom-cashflows", "freedom-orders-stream", "freedom-market-depth", "freedom-portfolio-snapshot",
                "freedom-account-stream-ticket", "freedom-market-depth-stream-ticket"
            ].includes(action);
            // Market quotes and exchange schedules are public, read-only data.
            // Guests may use the same server-side authenticated q / markets
            // subscriptions, but never receive account-wide portfolio, order,
            // execution, cashflow, or portfolio-event payloads.
            const guestPublicMarketStream = action === "freedom-market-status" ||
                action === "freedom-quote-stream" ||
                action === "freedom-quote-stream-ticket";
            const restrictedEventStream = action === "freedom-event-stream" && !guestPublicMarketStream;
            if (sharedDataPath || sharedDataAction || restrictedEventStream) {
                return jsonError("This data is restricted to administrator accounts.", 403, corsHeaders);
            }
        }

        const expensiveProxyAction = EXPENSIVE_PROXY_ACTIONS.has(action)
            ? action
            : (!action && pathname === "/" && symbol ? "quoteSummary" : null);
        if (expensiveProxyAction) {
            const rateLimitResponse = await enforceAccountRateLimit(request, env, expensiveProxyAction, accountRole, accountId, corsHeaders);
            if (rateLimitResponse) return rateLimitResponse;
        }

        if (action && !["state", "history", "news", "gemini", "provider-quote", "provider-history", "market-events", "market-calendar", "stocktwits", "freedom-test", "freedom-positions", "freedom-net-assets-report", "freedom-net-assets-history", "freedom-trades", "freedom-quote", "freedom-news", "freedom-history", "freedom-cashflows", "freedom-orders", "freedom-orders-stream", "freedom-market-depth", "freedom-event-stream", "freedom-portfolio-snapshot", "freedom-quote-stream", "freedom-quote-stream-ticket", "freedom-account-stream-ticket", "freedom-market-depth-stream-ticket", "freedom-market-status", "freedom-fx-rates", "quote"].includes(action)) {
            return jsonError("Unsupported action.", 400, corsHeaders);
        }
        const getOnlyActions = new Set(["news", "provider-quote", "provider-history", "market-events", "market-calendar", "stocktwits", "freedom-test", "freedom-positions", "freedom-net-assets-report", "freedom-net-assets-history", "freedom-trades", "freedom-quote", "freedom-news", "freedom-history", "freedom-cashflows", "freedom-orders", "freedom-orders-stream", "freedom-market-depth", "freedom-event-stream", "freedom-portfolio-snapshot", "freedom-quote-stream", "freedom-quote-stream-ticket", "freedom-account-stream-ticket", "freedom-market-depth-stream-ticket", "freedom-market-status", "freedom-fx-rates", "quote"]);
        if (getOnlyActions.has(action) && request.method !== "GET") {
            return jsonError("This action only supports GET.", 405, corsHeaders);
        }
        if (action !== "gemini" && action !== "state" && pathname !== "/api/state" && pathname !== "/api/history" && symbol && !validSymbolList(symbol)) {
            return jsonError("Invalid symbol list. Use up to 10 ticker symbols with letters, numbers, dots, carets, equals signs, or hyphens.", 400, corsHeaders);
        }


        const streamTicketResponse = await freedomRouteHandlers.handleFreedomStreamTicketRoute(
            request, env, url, action, accountRole, accountId, corsHeaders
        );
        if (streamTicketResponse) return streamTicketResponse;

        const declaredLength = Number(request.headers.get("Content-Length") || 0);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
            return jsonError("Request body exceeds the 20 MB limit.", 413, corsHeaders);
        }
        if (request.method === "POST") {
            if (request.headers.get("Content-Type")?.toLowerCase().includes("application/json") !== true) {
                return jsonError("POST requests must use application/json.", 415, corsHeaders);
            }
            // Content-Length may be omitted or forged. Consume and count the actual
            // stream with a hard ceiling, then rebuild the bounded request body for the
            // action handler. Do not use Request.clone() here: its tee can buffer the
            // unread branch while an attacker streams an arbitrarily large body.
            const bodyReader = request.body?.getReader();
            if (bodyReader) {
                let receivedBytes = 0;
                const chunks = [];
                try {
                    while (true) {
                        const { done, value } = await bodyReader.read();
                        if (done) break;
                        receivedBytes += value.byteLength;
                        if (receivedBytes > MAX_REQUEST_BYTES) {
                            await bodyReader.cancel("Request body exceeds the configured limit.");
                            return jsonError("Request body exceeds the 20 MB limit.", 413, corsHeaders);
                        }
                        chunks.push(value);
                    }
                } finally {
                    bodyReader.releaseLock();
                }
                const boundedHeaders = new Headers(request.headers);
                boundedHeaders.delete("Content-Length");
                request = new Request(request.url, {
                    method: request.method,
                    headers: boundedHeaders,
                    body: new Blob(chunks)
                });
            }
        }

        try {
            // Read-only dated FX reference rates. The singleton Durable Object
            // caches completed responses and reserves the global upstream quota
            // before each call, so Worker isolates cannot exceed four calls/minute.
            const freedomResponse = await freedomRouteHandlers.handleFreedomRoute(
                request, env, incomingUrl, action, symbol, accountRole, accountId, corsHeaders
            );
            if (freedomResponse) return freedomResponse;

            const tenantPortfolioResponse = await handleTenantPortfolioStateRoute(
                request, env, corsHeaders, {
                    getPortfolioStateStub,
                    maxRequestBytes: MAX_REQUEST_BYTES,
                    createTenantAuthorizationAssertion,
                    decryptTenantRecord,
                    encryptTenantRecord,
                    isTenantKeyServiceError: (error) => error instanceof TenantKeyServiceError
                }
            );
            if (tenantPortfolioResponse) return tenantPortfolioResponse;

            const sharedStateResponse = await handleStateAndDirectoryRoute(
                request, env, pathname, action, corsHeaders, { getPortfolioStateStub }
            );
            if (sharedStateResponse) return sharedStateResponse;

            const marketProxyResponse = await handleMarketProxyRoute(
                request, env, url, action, symbol, corsHeaders,
                {
                    fetchWithTimeout,
                    fetch,
                    withProviderCache: (provider, key, fetcher, cacheOptions = {}) => withProviderCache(
                        provider, key, fetcher, {
                            ...cacheOptions,
                            ...(cacheOptions.persist === true && env.PORTFOLIO_KV
                                ? { kv: env.PORTFOLIO_KV }
                                : {})
                        }
                    ),
                    logServerDiagnostic,
                    userAgent: USER_AGENT
                }
            );
            if (marketProxyResponse) return marketProxyResponse;

            if (action === "market-events") {
                const ticker=symbol.trim(), fromDate=url.searchParams.get("from"), toDate=url.searchParams.get("to");
                const key=env.FINNHUB_KEY||env.FINNHUB_API_KEY;
                if(!ticker||ticker.includes(",")||!/^[A-Z0-9.^=-]{1,20}$/.test(ticker)) return jsonError("A single valid market-events symbol is required.",400,corsHeaders);
                if(!isValidDateOnly(fromDate)||!isValidDateOnly(toDate)||toDate<fromDate||Date.parse(toDate+"T00:00:00Z")-Date.parse(fromDate+"T00:00:00Z")>366*86400000) return jsonError("Market-event date range must be valid YYYY-MM-DD dates within one year.",400,corsHeaders);
                if(!key) return jsonError("Finnhub provider key is not configured.",503,corsHeaders);
                const safeText=v=>typeof v==="string"&&v.length<=64?v:null;
                const safeNumber=v=>{if(v===null||v===undefined||v==="")return null;const n=Number(v);return Number.isFinite(n)?n:null;};
                const fetchFeed=feed=>withProviderCache("finnhub_events",[feed,ticker,fromDate,toDate].join(":"),async()=>{
                    const endpoint=new URL(feed==="earnings"?"https://finnhub.io/api/v1/calendar/earnings":feed==="dividends"?"https://finnhub.io/api/v1/stock/dividend":"https://finnhub.io/api/v1/stock/split");
                    endpoint.searchParams.set("symbol",ticker);endpoint.searchParams.set("from",fromDate);endpoint.searchParams.set("to",toDate);
                    const response=await fetchWithTimeout(endpoint.toString(),{headers:{"Accept":"application/json","User-Agent":USER_AGENT,"X-Finnhub-Token":key}});
                    if(!response.ok)throw Object.assign(new Error("Finnhub event feed unavailable"),{status:response.status,headers:response.headers});
                    const raw=await response.json().catch(()=>null);
                    if(feed==="earnings"){if(!Array.isArray(raw?.earningsCalendar))throw Object.assign(new Error("Invalid earnings response"),{status:502});return raw.earningsCalendar;}
                    if(!Array.isArray(raw))throw Object.assign(new Error("Invalid "+feed+" response"),{status:502});return raw;
                },{persist:true,ttlMs:3*60*60*1000});
                const [earningsResult,dividendsResult,splitsResult]=await Promise.allSettled([
                    fetchFeed("earnings"),fetchFeed("dividends"),fetchFeed("splits")
                ]);
                const earningsAvailable=earningsResult.status==="fulfilled";
                const dividendsAvailable=dividendsResult.status==="fulfilled";
                const corporateActionsAvailable=splitsResult.status==="fulfilled";
                if(!earningsAvailable&&!dividendsAvailable&&!corporateActionsAvailable) return jsonError("Finnhub market events are temporarily unavailable.",502,corsHeaders);
                // Preserve provider instrument identity exactly; never fill a missing or mismatched symbol from the request.
                const earnings=(earningsAvailable?earningsResult.value:[]).slice(0,200).flatMap(row=>{
                    if(!row||typeof row!=="object"||Array.isArray(row))return[];
                    const rowSymbol=safeText(row.symbol)?.trim().toUpperCase(),date=safeText(row.date);
                    if(rowSymbol!==ticker.toUpperCase()||!date||!isValidDateOnly(date))return[];
                    return[{symbol:rowSymbol,date,hour:safeText(row.hour),epsActual:safeNumber(row.epsActual),epsEstimate:safeNumber(row.epsEstimate),revenueActual:safeNumber(row.revenueActual),revenueEstimate:safeNumber(row.revenueEstimate),quarter:safeNumber(row.quarter),year:safeNumber(row.year),currency:safeText(row.currency)}];
                });
                const dividends=(dividendsAvailable?dividendsResult.value:[]).slice(0,200).flatMap(row=>{
                    if(!row||typeof row!=="object"||Array.isArray(row))return[];
                    const rowSymbol=safeText(row.symbol)?.trim().toUpperCase(),date=safeText(row.date);
                    if(rowSymbol!==ticker.toUpperCase()||!date||!isValidDateOnly(date))return[];
                    return[{symbol:rowSymbol,date,amount:safeNumber(row.amount),adjustedAmount:safeNumber(row.adjustedAmount),payDate:safeText(row.payDate),recordDate:safeText(row.recordDate),declarationDate:safeText(row.declarationDate),currency:safeText(row.currency),frequency:safeNumber(row.freq)}];
                });
                const corporateActions=(corporateActionsAvailable?splitsResult.value:[]).slice(0,200).flatMap(row=>{
                    if(!row||typeof row!=="object"||Array.isArray(row))return[];
                    const rowSymbol=safeText(row.symbol)?.trim().toUpperCase(),date=safeText(row.date),fromFactor=safeNumber(row.fromFactor),toFactor=safeNumber(row.toFactor);
                    if(rowSymbol!==ticker.toUpperCase()||!date||!isValidDateOnly(date)||!Number.isFinite(fromFactor)||fromFactor<=0||!Number.isFinite(toFactor)||toFactor<=0||fromFactor===toFactor)return[];
                    return[{symbol:rowSymbol,date,fromFactor,toFactor}];
                });
                return new Response(JSON.stringify({ok:true,provider:"Finnhub",symbol:ticker,from:fromDate,to:toDate,receivedAt:Date.now(),earnings,dividends,corporateActions,earningsAvailable,dividendsAvailable,corporateActionsAvailable}),{headers:corsHeaders});
            }

            // Lightweight Yahoo quote path: chart metadata avoids quoteSummary's
            // fundamentals/analyst modules for the high-frequency live-price flow.
            if (action === "quote") {
                const tickers = symbol.split(",").map(value => value.trim()).filter(Boolean);
                if (!tickers.length || tickers.length > MAX_TICKERS || !validSymbolList(symbol)) {
                    return jsonError("No valid symbols provided.", 400, corsHeaders);
                }
                const results = await Promise.all(tickers.map(async ticker => {
                    try {
                        return await withProviderCache("yahoo_quote", ticker, async () => {
                            const yahooUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=1d&interval=1m&includePrePost=true`;
                            const response = await fetchWithTimeout(yahooUrl, { headers: { "User-Agent": USER_AGENT } });
                            if (!response.ok) throw new Error(`Yahoo quote returned HTTP ${response.status}`);
                            const raw = await response.json();
                            const chart = raw?.chart?.result?.[0];
                            if (!chart) throw new Error(raw?.chart?.error?.description || "Yahoo returned no chart quote.");
                            const meta = chart.meta || {};
                            const timestamps = chart.timestamp || [];
                            const closes = chart.indicators?.quote?.[0]?.close || [];
                            let lastPrice = null;
                            let lastTimestamp = null;
                            for (let i = closes.length - 1; i >= 0; i--) {
                                if (Number.isFinite(closes[i]) && closes[i] > 0) {
                                    lastPrice = closes[i];
                                    lastTimestamp = timestamps[i] || null;
                                    break;
                                }
                            }
                            const marketState = normalizeMarketState(meta.marketState);
                            const regularPrice = meta.regularMarketPrice ?? lastPrice;
                            const preMarketPrice = meta.preMarketPrice ?? null;
                            const postMarketPrice = meta.postMarketPrice ?? null;
                            const sessionPrice = marketState === "PRE"
                                ? (preMarketPrice ?? lastPrice ?? regularPrice)
                                : marketState === "POST"
                                    ? (postMarketPrice ?? lastPrice ?? regularPrice)
                                    : (regularPrice ?? lastPrice);
                            if (!Number.isFinite(sessionPrice) || sessionPrice <= 0) throw new Error("Yahoo returned no valid quote price.");
                            const previousClose = meta.chartPreviousClose ?? meta.previousClose ?? null;
                            const providerChange = marketState === "PRE"
                                ? meta.preMarketChange
                                : marketState === "POST"
                                    ? meta.postMarketChange
                                    : meta.regularMarketChange;
                            const providerChangePercent = marketState === "PRE"
                                ? meta.preMarketChangePercent
                                : marketState === "POST"
                                    ? meta.postMarketChangePercent
                                    : meta.regularMarketChangePercent;
                            const change = Number.isFinite(providerChange) ? providerChange : null;
                            const changePercent = Number.isFinite(providerChangePercent) ? providerChangePercent : null;
                            return {
                                symbol: ticker,
                                price: {
                                    current: sessionPrice,
                                    previousClose,
                                    change,
                                    changePercent,
                                    preMarketPrice,
                                    postMarketPrice,
                                    regularMarketTime: meta.regularMarketTime ?? lastTimestamp ?? null,
                                    preMarketTime: meta.preMarketTime ?? lastTimestamp ?? null,
                                    postMarketTime: meta.postMarketTime ?? lastTimestamp ?? null,
                                    marketState
                                }
                            };
                        });
                    } catch (error) {
                        logServerDiagnostic("warn", "yahoo_quote_failed", error);
                        return { symbol: ticker, error: "Yahoo quote is temporarily unavailable." };
                    }
                }));
                return new Response(JSON.stringify(tickers.length === 1 ? results[0] : results), { headers: corsHeaders });
            }

            // --- DEFAULT ACTION: Yahoo Deep Stock Data & Live Quotes (Group Fetch) ---
            if (!symbol) {
                return new Response(JSON.stringify({ error: "Missing required 'symbol' or 'action' parameter." }), {
                    status: 400,
                    headers: corsHeaders
                });
            }

            // Support both single "WDC" and grouped "WDC,GOOGL,META"
            const tickers = symbol.split(',').map(s => s.trim()).filter(s => s);

            if (tickers.length === 0 || tickers.length > MAX_TICKERS || !validSymbolList(symbol)) {
                return new Response(JSON.stringify({ error: "No valid symbols provided." }), {
                    status: 400,
                    headers: corsHeaders
                });
            }

            // Resolve Yahoo session credentials only on a cold research-cache miss. A
            // warm KV hit must not spend a cookie/crumb request before the cache is read.
            let yahooCredentialsPromise = null;

            // Cache quoteSummary per normalized ticker. This payload is supplemental
            // research; live quotes continue through the separate fast quote action.
            const fetchPromises = tickers.map(async (ticker) => {
                const normalizedTicker = ticker.trim().toUpperCase();
                try {
                    return await withProviderCache("yahoo_deep", normalizedTicker, async () => {
                        yahooCredentialsPromise ??= getYahooCredentials();
                        const { cookie, crumb } = await yahooCredentialsPromise;
                        const yahooUrl = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(normalizedTicker)}?modules=price,summaryDetail,defaultKeyStatistics,financialData,recommendationTrend,upgradeDowngradeHistory,calendarEvents&crumb=${encodeURIComponent(crumb)}`;
                        const response = await fetchWithTimeout(yahooUrl, {
                            headers: {
                                "User-Agent": USER_AGENT,
                                "Cookie": cookie
                            }
                        });

                        if (!response.ok) {
                            throw Object.assign(
                                new Error("Yahoo quoteSummary upstream response was unsuccessful."),
                                { status: response.status, headers: response.headers }
                            );
                        }

                        const raw = await response.json();
                        const result = raw?.quoteSummary?.result?.[0];
                        if (!result || typeof result !== "object" || Array.isArray(result) ||
                            Object.keys(result).length === 0) {
                            throw Object.assign(new Error("Yahoo returned an invalid quoteSummary response."), { status: 502 });
                        }

                    // Normalize Yahoo's alternate session labels without assignment-based conditionals.
                    const marketState = normalizeMarketState(result.price?.marketState);

                    return {
                        symbol: ticker,
                        price: {
                            // Regular session
                            current: result.price?.regularMarketPrice?.raw ?? null,
                            previousClose: result.price?.regularMarketPreviousClose?.raw ?? null,
                            change: result.price?.regularMarketChange?.raw ?? null,
                            changePercent: result.price?.regularMarketChangePercent?.raw ?? null,

                            // Premarket session (04:00 - 09:30 AM ET)
                            preMarketPrice: result.price?.preMarketPrice?.raw ?? null,
                            preMarketChange: result.price?.preMarketChange?.raw ?? null,
                            preMarketChangePercent: result.price?.preMarketChangePercent?.raw ?? null,

                            // Postmarket session (16:00 - 20:00 PM ET)
                            postMarketPrice: result.price?.postMarketPrice?.raw ?? null,
                            postMarketChange: result.price?.postMarketChange?.raw ?? null,
                            postMarketChangePercent: result.price?.postMarketChangePercent?.raw ?? null,
                            regularMarketTime: result.price?.regularMarketTime?.raw ?? null,
                            preMarketTime: result.price?.preMarketTime?.raw ?? null,
                            postMarketTime: result.price?.postMarketTime?.raw ?? null,

                            marketState
                        },
                        valuation: {
                            peTrailing: result.summaryDetail?.trailingPE?.raw ?? null,
                            peForward: result.summaryDetail?.forwardPE?.raw ?? null,
                            pegRatio: result.defaultKeyStatistics?.pegRatio?.raw ?? null,
                            shortPercentOfFloat: result.defaultKeyStatistics?.shortPercentOfFloat?.fmt ?? null,
                            priceToBook: result.defaultKeyStatistics?.priceToBook?.raw ?? null
                        },
                        financialHealth: {
                            profitMargin: result.financialData?.profitMargins?.fmt ?? null,
                            returnOnEquity: result.financialData?.returnOnEquity?.fmt ?? null,
                            totalDebt: result.financialData?.totalDebt?.raw ?? null
                        },
                        analystTargets: {
                            mean: result.financialData?.targetMeanPrice?.raw ?? null,
                            high: result.financialData?.targetHighPrice?.raw ?? null,
                            low: result.financialData?.targetLowPrice?.raw ?? null,
                            median: result.financialData?.targetMedianPrice?.raw ?? null,
                            numberOfAnalysts: result.financialData?.numberOfAnalystOpinions?.raw ?? null,
                            consensusRecommendation: result.financialData?.recommendationKey ?? null
                        },
                        calendar: {
                            earningsDate: result.calendarEvents?.earnings?.earningsDate?.[0]?.fmt ?? null
                        },
                        upgradesDowngrades: (result.upgradeDowngradeHistory?.history || []).slice(0, 5).map(item => ({
                            firm: item.firm,
                            toGrade: item.toGrade,
                            fromGrade: item.fromGrade,
                            action: item.action
                        }))
                    };
                    }, {
                        persist: true,
                        ttlMs: 6 * 60 * 60 * 1000,
                        staleIfErrorMs: 18 * 60 * 60 * 1000,
                        includeCacheMetadata: true,
                        ...(env.PORTFOLIO_KV ? { kv: env.PORTFOLIO_KV } : {})
                    });
                } catch (err) {
                    logServerDiagnostic("warn", "yahoo_quote_summary_failed", err);
                    return { symbol: normalizedTicker, error: "Yahoo quote details are temporarily unavailable." };
                }
            });

            // Execute all requests concurrently
            const resultsArray = await Promise.all(fetchPromises);

            // If a single ticker was requested, return a single object (backward compatibility)
            // If multiple were requested, return an array of objects
            const finalPayload = tickers.length === 1 ? resultsArray[0] : resultsArray;

            return new Response(JSON.stringify(finalPayload), { headers: corsHeaders });

        } catch (err) {
            logServerDiagnostic("error", "worker_request_failed", err);
            return jsonError("The request could not be completed. Please try again.", 500, corsHeaders);
        }
}


async function runScheduledBrokerNetAssetsCapture(env, scheduledTime) {
    if (!env?.BROKER_STREAM_DO) throw new Error("BROKER_STREAM_DO binding is required for scheduled broker history.");
    const brokerStub = getBrokerStreamStub(env);
    if (!brokerStub) throw new Error("Broker stream storage is unavailable.");

    const latestReportDate = getLatestCompletedBrokerReportDate(scheduledTime);
    const lookbackStart = new Date(Date.parse(latestReportDate + "T00:00:00.000Z") - 9 * 86_400_000)
        .toISOString().slice(0, 10);
    const candidateDates = listBrokerReportBusinessDates(lookbackStart, latestReportDate).slice(-5).reverse();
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
                { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ observation }) }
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
        if (results.length < Math.min(3, missingDates.length)) await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return {
        reportDate: latestReportDate,
        saved: results.some(result => result.saved),
        alreadyPresent: missingDates.length === 0,
        capturedDates: results.map(result => result.reportDate)
    };
}

/** @type {ExportedHandler<Env>} */
const worker = {
    scheduled(controller, env, ctx) {
        const scheduledTime = Number.isSafeInteger(controller?.scheduledTime) && controller.scheduledTime > 0
            ? controller.scheduledTime
            : Date.now();
        ctx.waitUntil((async () => {
            try {
                const result = await runScheduledBrokerNetAssetsCapture(env, scheduledTime);
                console.info(JSON.stringify({
                    type: "broker_net_assets_scheduled_capture",
                    reportDate: result.reportDate,
                    saved: result.saved,
                    alreadyPresent: result.alreadyPresent
                }));
            } catch (error) {
                logServerDiagnostic("error", "broker_net_assets_cron_failed", error);
            }
        })());
    },
    async fetch(request, env) {
        try {
            return applyWorkerSecurityHeaders(await handleWorkerRequest(request, env), request);
        } catch (error) {
            logServerDiagnostic("error", "worker_request_failed", error);
            let corsHeaders = {};
            try {
                corsHeaders = resolveCorsHeaders(request, env) || {};
            } catch {
                // A broken origin configuration must not prevent a generic error response.
            }
            return applyWorkerSecurityHeaders(jsonError("The request could not be completed. Please try again.", 500, corsHeaders), request);
        }
    }
};

export default worker;

export {
    sanitizeFreedomActiveOrders,
    normalizeFreedomUsMarketPhase,
    selectFreedomUsMarketStatus,
    sanitizeFreedomPositions,
    sanitizeFreedomBrokerReportNetAssets
} from "./worker/freedomRoutes.js";
export { PortfolioStateDO } from "./state-store.js";
export { BrokerStreamDO } from "./worker/brokerStreamStore.js";
export { PortfolioTenantDO } from "./tenant-state-store.js";
