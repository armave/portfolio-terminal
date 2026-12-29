// @ts-check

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
import {
    authorizeWorkerRequest,
    dispatchAuthenticatedWorkerRequest,
    prepareWorkerRequest,
    readBoundedWorkerRequest
} from "./worker/requestDispatch.js";
import {
    handleMarketEventsRoute,
    handleYahooDeepResearchRoute,
    handleYahooQuoteRoute
} from "./worker/marketDataDispatch.js";

/**
 * @typedef {{ fetch: (request: Request, init?: RequestInit) => Promise<Response> }} WorkerDurableObjectStub
 * @typedef {{ ttlMs?: number, staleIfErrorMs?: number, persist?: boolean, kv?: KVNamespace, includeCacheMetadata?: boolean }} WorkerProviderCacheOptions
 * @typedef {{ provider: string, fetchedAt: number, freshUntil: number, staleUntil: number, freshness: "fresh" | "stale" }} ProviderCacheMetadata
 * @typedef {import("./src/types/workerContracts").BrokerStreamCooldown} BrokerStreamCooldown
 */

// Production rollback keeps the December 3 Worker routes and Durable Object contract.
// Keep the live stream and one-shot diagnostic on the same global-position book model.
export { sanitizeFreedomMarketDepth };

/**
 * @param {unknown} candidate
 * @param {unknown} expected
 * @returns {Promise<boolean>}
 */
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
/** @type {Record<string, number>} */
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
/** @type {Record<string, number>} */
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
/** @type {Map<string, number>} */
const providerCooldowns = new Map();
/** @type {Map<string, number>} */
const providerSymbolCooldowns = new Map();

const SAFE_PROVIDER_METRIC_NAMES = new Set(["cache_hit", "cache_failure", "provider_cooldown", "provider_request", "provider_failure"]);
const SAFE_PROVIDER_METRIC_PROVIDERS = new Set(["freedom_quote", "finnhub", "finnhub_news", "stocktwits", "twelvedata", "finnhub_history", "finnhub_calendar", "finnhub_market_status", "finnhub_events", "yahoo_quote", "yahoo_deep", "gemini"]);

/**
 * @param {string} metric
 * @param {Record<string, unknown>} [fields={}]
 * @returns {void}
 */
function providerMetric(metric, fields = {}) {
    // Metrics are intentionally non-identifying: never spread caller fields.
    const values = fields && typeof fields === "object" && !Array.isArray(fields) ? fields : {};
    /** @type {{ type: "provider_metric", metric: string, provider: string, durationMs?: number, success?: boolean }} */
    const entry = {
        type: "provider_metric",
        metric: SAFE_PROVIDER_METRIC_NAMES.has(metric) ? metric : "unknown",
        provider: typeof values.provider === "string" && SAFE_PROVIDER_METRIC_PROVIDERS.has(values.provider) ? values.provider : "unknown"
    };
    if (typeof values.durationMs === "number" && Number.isFinite(values.durationMs) && values.durationMs >= 0) entry.durationMs = values.durationMs;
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

/**
 * Read only the bounded retry metadata needed for provider cooldowns.
 * @param {unknown} error
 * @param {number} fallbackMs
 * @returns {number}
 */
function providerRetryAfterMs(error, fallbackMs) {
    const errorRecord = error && typeof error === "object"
        ? /** @type {Record<string, unknown>} */ (error)
        : {};
    const headers = errorRecord.headers;
    const raw = headers && typeof headers === "object" && "get" in headers && typeof headers.get === "function"
        ? headers.get("Retry-After")
        : null;
    if (typeof raw === "string" && raw.trim()) {
        const seconds = Number(raw);
        const parsed = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now();
        if (Number.isFinite(parsed)) return Math.max(1000, Math.min(60_000, parsed));
    }
    const supplied = Number(errorRecord.retryAfterMs);
    if (Number.isFinite(supplied) && supplied > 0) return Math.max(1000, Math.min(60_000, supplied));
    return Math.max(1000, Math.min(60_000, fallbackMs));
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isProviderWideFailure(error) {
    const errorRecord = error && typeof error === "object"
        ? /** @type {Record<string, unknown>} */ (error)
        : {};
    const status = Number(errorRecord.status);
    return status === 401 || status === 403 || status === 408 || status === 425 ||
        status === 429 || status >= 500 || error instanceof TypeError;
}

/**
 * @param {string} provider
 * @param {number} retryAfterMs
 * @returns {Error & { status: number, retryAfterSeconds: number }}
 */
function providerCooldownError(provider, retryAfterMs) {
    return Object.assign(
        new Error(`${provider} provider temporarily cooling down after an upstream failure.`),
        { status: 429, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) }
    );
}

/**
 * @param {string} provider
 * @param {string} key
 * @template T
 * @param {() => Promise<T>} fetcher
 * @param {WorkerProviderCacheOptions} [options={}]
 * @returns {Promise<T & { cacheMetadata?: ProviderCacheMetadata }>}
 */
async function withProviderCache(provider, key, fetcher, options = {}) {
    const cacheKey = `${provider}:${key}`;
    const now = Date.now();
    const ttlMs = typeof options.ttlMs === "number" && Number.isSafeInteger(options.ttlMs) && options.ttlMs > 0
        ? options.ttlMs
        : (PROVIDER_CACHE_TTL_MS[provider] || 5_000);
    const staleIfErrorMs = typeof options.staleIfErrorMs === "number" && Number.isSafeInteger(options.staleIfErrorMs) && options.staleIfErrorMs > 0
        ? options.staleIfErrorMs
        : 0;
    const cacheKv = /** @type {KVNamespace | undefined} */ (options.kv);
    const cacheOptions = {
        ttlMs,
        staleIfErrorMs,
        persist: options.persist === true,
        ...(options.persist === true && cacheKv ? { kv: cacheKv } : {})
    };
    const cached = await providerResponseCache.get(provider, key, cacheOptions);
    const includeCacheMetadata = options.includeCacheMetadata === true;
    if (cached && cached.freshUntil > now) {
        providerMetric("cache_hit", { provider });
        return /** @type {T & { cacheMetadata?: ProviderCacheMetadata }} */ (
            includeCacheMetadata ? withProviderCacheMetadata(cached, now, false) : cached.value
        );
    }

    const cacheKeyEntry = cached && cached.staleUntil > now ? cached : null;
    const providerCooldownUntil = providerCooldowns.get(provider) || 0;
    const symbolCooldownUntil = providerSymbolCooldowns.get(cacheKey) || 0;
    const cooldownUntil = Math.max(providerCooldownUntil, symbolCooldownUntil);
    if (cooldownUntil > now) {
        providerMetric("provider_cooldown", { provider });
        if (cacheKeyEntry && staleIfErrorMs > 0) {
            providerMetric("cache_hit", { provider });
            return /** @type {T & { cacheMetadata?: ProviderCacheMetadata }} */ (
                includeCacheMetadata ? withProviderCacheMetadata(cacheKeyEntry, now, true) : cacheKeyEntry.value
            );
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
        return /** @type {T & { cacheMetadata?: ProviderCacheMetadata }} */ (
            includeCacheMetadata && stored ? withProviderCacheMetadata(stored, Date.now(), false) : value
        );
    } catch (error) {
        const cooldownMs = providerRetryAfterMs(error, PROVIDER_COOLDOWN_MS[provider] || 5_000);
        const expiresAt = Date.now() + cooldownMs;
        if (isProviderWideFailure(error)) {
            providerCooldowns.set(provider, expiresAt);
        } else {
            providerSymbolCooldowns.set(cacheKey, expiresAt);
            if (providerSymbolCooldowns.size > 500) {
                const oldestKey = providerSymbolCooldowns.keys().next().value;
                if (oldestKey !== undefined) providerSymbolCooldowns.delete(oldestKey);
            }
        }
        if (error && typeof error === "object") {
            Object.assign(error, { retryAfterSeconds: Math.max(1, Math.ceil(cooldownMs / 1000)) });
        }
        providerMetric("provider_failure", { provider, durationMs: Date.now() - startedAt });
        if (cacheKeyEntry && staleIfErrorMs > 0 && cacheKeyEntry.staleUntil > Date.now()) {
            providerMetric("cache_hit", { provider });
            return /** @type {T & { cacheMetadata?: ProviderCacheMetadata }} */ (
                includeCacheMetadata ? withProviderCacheMetadata(cacheKeyEntry, Date.now(), true) : cacheKeyEntry.value
            );
        }
        throw error;
    }
}

const PORTFOLIO_STATE_INTERNAL_BODY_MAX_BYTES = 1024 * 1024;
const GUEST_ACCOUNT_RATE_LIMIT_PERIOD_SECONDS = 60;

/** @param {ArrayBuffer} bytes @returns {string} */
function bytesToHex(bytes) {
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * @param {Request} request
 * @param {Env} env
 * @returns {Promise<Request>}
 */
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

/**
 * @param {unknown} env
 * @returns {WorkerDurableObjectStub | null}
 */
function getPortfolioStateStub(env) {
    const workerEnv = /** @type {Env} */ (env);
    const namespace = workerEnv?.PORTFOLIO_STATE_DO;
    if (!namespace || typeof namespace.idFromName !== "function" || typeof namespace.get !== "function") return null;
    const stub = namespace.get(namespace.idFromName("portfolio_state"));
    return {
        fetch: async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            if (new URL(request.url).pathname.startsWith("/internal/") &&
                typeof workerEnv?.TENANT_INTERNAL_AUTH_SECRET === "string" &&
                workerEnv.TENANT_INTERNAL_AUTH_SECRET.length >= 32) {
                return stub.fetch(await signPortfolioStateInternalRequest(request, workerEnv));
            }
            return stub.fetch(input, init);
        }
    };
}

/**
 * @param {unknown} env
 * @returns {WorkerDurableObjectStub | null}
 */
function getBrokerStreamStub(env) {
    const workerEnv = /** @type {Env} */ (env);
    const namespace = workerEnv?.BROKER_STREAM_DO;
    if (!namespace || typeof namespace.idFromName !== "function" || typeof namespace.get !== "function") {
        return null;
    }
    const stub = namespace.get(namespace.idFromName("broker_stream"));
    return {
        fetch: async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            if (new URL(request.url).pathname.startsWith("/internal/")) {
                return stub.fetch(await signPortfolioStateInternalRequest(request, workerEnv));
            }
            return stub.fetch(input, init);
        }
    };
}

/**
 * Transfer a sanitized, persisted provider cooldown from the legacy v1 DO to
 * the new broker-stream DO before the latter can issue any TradeNet login.
 * The destination migration is transactional and idempotent.
 * @param {unknown} env
 * @param {Record<string, string>} corsHeaders
 * @returns {Promise<Response | null>}
 */
async function ensureBrokerStreamCooldownMigrated(env, corsHeaders) {
    const workerEnv = /** @type {Env} */ (env);
    const environment = /** @type {unknown} */ (workerEnv?.ENVIRONMENT);
    const localOrTest = environment === undefined || environment === "test" || environment === "development";
    if (!workerEnv?.BROKER_STREAM_DO && localOrTest) return null;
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

        /** @type {BrokerStreamCooldown | null} */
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
        logServerDiagnostic("error", "tradenet_cooldown_migration_failed");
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

/**
 * @param {Request} request
 * @param {Env} env
 * @param {string} action
 * @param {string} role
 * @param {string} accountId
 * @param {Record<string, string>} corsHeaders
 * @returns {Promise<Response | null>}
 */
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

/**
 * The authenticated Durable Object response is the authority for the principal role.
 * @param {WorkerDurableObjectStub} authStub
 * @param {Request} request
 * @returns {Promise<{ id: string, role?: string } | null>}
 */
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

/**
 * @param {RequestInfo | URL} input
 * @param {RequestInit} [init={}]
 * @param {number} [timeoutMs=8000]
 * @returns {Promise<Response>}
 */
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
    /** @type {ReturnType<typeof setTimeout>} */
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

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeMarketState(value) {
    const marketState = typeof value === "string" ? value : "CLOSED";
    if (marketState === "PREPRE") return "PRE";
    if (marketState === "POSTPOST") return "POST";
    return marketState;
}

/**
 * Obtain an ephemeral Yahoo session cookie and authorization crumb for one provider request.
 * @returns {Promise<{ cookie: string, crumb: string }>}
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

/**
 * Adapt the CORS helper's partial environment input to the generated Worker bindings.
 * @param {Request} request
 * @param {Env} env
 * @returns {Record<string, string> | null}
 */
function resolveWorkerCorsHeaders(request, env) {
    return resolveCorsHeaders(request, /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (env)));
}

/**
 * Keep each public-provider cache bound to the incoming Worker environment.
 * @param {Env} env
 */
function createEnvironmentProviderCache(env) {
    /**
     * @template T
     * @param {string} provider
     * @param {string} key
     * @param {() => Promise<T>} fetcher
     * @param {WorkerProviderCacheOptions} [cacheOptions={}]
     * @returns {Promise<T & { cacheMetadata?: ProviderCacheMetadata }>}
     */
    return (provider, key, fetcher, cacheOptions = {}) => withProviderCache(
        provider, key, fetcher, {
            ...cacheOptions,
            ...(cacheOptions.persist === true && env.PORTFOLIO_KV
                ? { kv: env.PORTFOLIO_KV }
                : {})
        }
    );
}

/**
 * @param {Request} request
 * @param {Env} env
 * @returns {Promise<Response>}
 */
async function handleWorkerRequest(request, env) {
    const authRouteDependencies = {
        authEdgeRateLimitedPaths: AUTH_EDGE_RATE_LIMITED_PATHS,
        enforceAuthEdgeRateLimit,
        getPortfolioStateStub,
        resolveAuthPrincipal,
        enforceAccountRateLimit,
        constantTimeSecretEquals,
        logServerDiagnostic
    };
    const preparation = await prepareWorkerRequest(request, env, {
        resolveCorsHeaders: resolveWorkerCorsHeaders,
        classifyTenantRoute,
        handleHealthRoute,
        handleFreedomWebSocketUpgradeRoute: freedomRouteHandlers.handleFreedomWebSocketUpgradeRoute,
        handleAuthRoute,
        authRouteDependencies
    });
    if (preparation instanceof Response) return preparation;

    const authorization = await authorizeWorkerRequest(request, env, preparation, {
        getPortfolioStateStub,
        constantTimeSecretEquals,
        validateTenantRoutePolicy,
        validSymbolList,
        enforceAccountRateLimit,
        handleFreedomStreamTicketRoute: freedomRouteHandlers.handleFreedomStreamTicketRoute
    });
    if (authorization instanceof Response) return authorization;

    const boundedRequest = await readBoundedWorkerRequest(
        request, authorization.corsHeaders, MAX_REQUEST_BYTES
    );
    if (boundedRequest instanceof Response) return boundedRequest;

    const marketDataDependencies = {
        fetchWithTimeout,
        withProviderCache: createEnvironmentProviderCache(env),
        logServerDiagnostic,
        getYahooCredentials,
        normalizeMarketState,
        isValidDateOnly,
        validSymbolList,
        maxTickers: MAX_TICKERS,
        userAgent: USER_AGENT
    };

    try {
        return await dispatchAuthenticatedWorkerRequest(boundedRequest, env, authorization, {
            freedomRouteHandlers,
            handleTenantPortfolioStateRoute: (routeRequest, routeEnv, corsHeaders) =>
                handleTenantPortfolioStateRoute(routeRequest, routeEnv, corsHeaders, {
                    getPortfolioStateStub,
                    maxRequestBytes: MAX_REQUEST_BYTES,
                    createTenantAuthorizationAssertion,
                    decryptTenantRecord,
                    encryptTenantRecord,
                    isTenantKeyServiceError: (error) => error instanceof TenantKeyServiceError
                }),
            handleStateAndDirectoryRoute: (routeRequest, routeEnv, pathname, action, corsHeaders) =>
                handleStateAndDirectoryRoute(routeRequest, routeEnv, pathname, action, corsHeaders, {
                    getPortfolioStateStub
                }),
            handleMarketProxyRoute: (routeRequest, routeEnv, url, action, symbol, corsHeaders) =>
                handleMarketProxyRoute(routeRequest, routeEnv, url, action, symbol, corsHeaders, {
                    fetchWithTimeout,
                    fetch,
                    withProviderCache: createEnvironmentProviderCache(routeEnv),
                    logServerDiagnostic,
                    recordProviderMetric: providerMetric,
                    userAgent: USER_AGENT
                }),
            handleMarketEventsRoute: (routeEnv, url, action, symbol, corsHeaders) =>
                handleMarketEventsRoute(routeEnv, url, action, symbol, corsHeaders, marketDataDependencies),
            handleYahooQuoteRoute: (url, action, symbol, corsHeaders) =>
                handleYahooQuoteRoute(action, symbol, corsHeaders, marketDataDependencies),
            handleYahooDeepResearchRoute: (symbol, corsHeaders) =>
                handleYahooDeepResearchRoute(symbol, corsHeaders, marketDataDependencies)
        });
    } catch (error) {
        logServerDiagnostic("error", "worker_request_failed");
        return jsonError("The request could not be completed. Please try again.", 500, authorization.corsHeaders);
    }
}

/**
 * Capture only missing completed broker Net Assets report dates.
 * @param {Env} env
 * @param {number} scheduledTime
 * @returns {Promise<{ reportDate: string, saved: boolean, alreadyPresent: boolean, capturedDates: string[] }>}
 */
async function runScheduledBrokerNetAssetsCapture(env, scheduledTime) {
    if (!env?.BROKER_STREAM_DO) throw new Error("BROKER_STREAM_DO binding is required for scheduled broker history.");
    const brokerStub = getBrokerStreamStub(env);
    if (!brokerStub) throw new Error("Broker stream storage is unavailable.");

    const latestReportDate = getLatestCompletedBrokerReportDate(scheduledTime);
    const lookbackStart = new Date(Date.parse(latestReportDate + "T00:00:00.000Z") - 14 * 86_400_000)
        .toISOString().slice(0, 10);
    const candidateDates = listBrokerReportBusinessDates(lookbackStart, latestReportDate).slice(-5).reverse();
    const historyResponse = await brokerStub.fetch(new Request("https://broker-stream.internal/internal/freedom-net-assets-observations"));
    const historyPayload = await historyResponse.json().catch(() => null);
    if (!historyResponse.ok || historyPayload?.ok !== true || !Array.isArray(historyPayload.observations)) {
        throw new Error("Stored broker Net Assets history could not be read.");
    }
    const existingDates = new Set(historyPayload.observations.map(observation => observation?.reportDate).filter(date => typeof date === "string"));
    const missingDates = candidateDates.filter(date => !existingDates.has(date));
    const results = [];
    for (const reportDate of missingDates.slice(0, 3)) {
        try {
            const observation = await freedomRouteHandlers.captureScheduledBrokerNetAssets(env, reportDate);
            const saveResponse = await brokerStub.fetch(new Request("https://broker-stream.internal/internal/freedom-net-assets-observations", {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ observation })
            }));
            const savePayload = await saveResponse.json().catch(() => null);
            if (!saveResponse.ok || savePayload?.ok !== true || (savePayload.saved !== true && savePayload.saved !== false)) {
                throw new Error("Broker Net Assets observation could not be persisted.");
            }
            results.push({ reportDate, saved: savePayload.saved === true });
        } catch (error) {
            logServerDiagnostic("error", "broker_net_assets_cron_partial_failure");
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
                logServerDiagnostic("error", "broker_net_assets_cron_failed");
            }
        })());
    },
    async fetch(request, env) {
        try {
            return applyWorkerSecurityHeaders(await handleWorkerRequest(request, env), request);
        } catch (error) {
            logServerDiagnostic("error", "worker_request_failed");
            let corsHeaders = {};
            try {
                corsHeaders = resolveWorkerCorsHeaders(request, env) || {};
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
