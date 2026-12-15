import { requestTradeNet } from "./src/services/freedomTradeNet.js";
import { normalizeTradeNetHistoricalFxResponse } from "./src/services/tradeNetHistoricalFx.js";
import { sanitizeFreedomMarketDepth } from "./src/services/freedomMarketDepth.js";
import { logServerDiagnostic } from "./safeServerDiagnostics.js";
import { decryptTenantRecord, encryptTenantRecord, TenantKeyServiceError } from "./tenant-key-service.js";

// Production rollback keeps the December 3 Worker routes and Durable Object contract.
// Keep the live stream and one-shot diagnostic on the same global-position book model.
export { sanitizeFreedomMarketDepth };

async function createTenantAuthorizationAssertion(secret, {
    tenantId, workspaceId, portfolioId, action, method, userId,
    membershipVersion, directoryRevision, role, canRead, canWrite
}) {
    if (typeof secret !== "string" || secret.length < 32 ||
        !["GET", "PUT"].includes(method) || action !== (method === "PUT" ? "write" : "read") ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(userId || "") ||
        !Number.isSafeInteger(membershipVersion) || membershipVersion < 1 ||
        !Number.isSafeInteger(directoryRevision) || directoryRevision < 1 ||
        !["owner", "manager", "investor", "guest"].includes(role) ||
        typeof canRead !== "boolean" || typeof canWrite !== "boolean" ||
        (action === "read" && (!canRead || role === "guest")) ||
        (action === "write" && (role !== "owner" || !canWrite))) return null;
    const timestamp = Date.now();
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const canonical = [tenantId, workspaceId, portfolioId, action, method,
        userId, membershipVersion, directoryRevision, role,
        String(canRead), String(canWrite), timestamp, nonce].join(":");
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
    const assertion = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return { assertion, timestamp, nonce };
}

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
const MAX_PROMPT_LENGTH = 12_000;
const MAX_TICKERS = 10;
const PROVIDER_CACHE_TTL_MS = { yahoo_quote: 8_000, freedom_quote: 5_000, finnhub: 5_000, twelvedata: 5_000, finnhub_history: 5 * 60 * 1000, finnhub_events: 5 * 60 * 1000, finnhub_calendar: 6 * 60 * 60 * 1000, finnhub_market_status: 15_000 };
const PROVIDER_COOLDOWN_MS = { yahoo_quote: 3_000, freedom_quote: 10_000, finnhub: 5_000, twelvedata: 5_000, finnhub_history: 15_000, finnhub_events: 15_000, finnhub_calendar: 30_000, finnhub_market_status: 5_000 };
const providerResponseCache = new Map();
const providerCooldowns = new Map();
const providerSymbolCooldowns = new Map();

const SAFE_PROVIDER_METRIC_NAMES = new Set(["cache_hit", "provider_cooldown", "provider_request", "provider_failure"]);
const SAFE_PROVIDER_METRIC_PROVIDERS = new Set(["freedom_quote", "finnhub", "twelvedata", "finnhub_history", "finnhub_calendar", "finnhub_market_status", "finnhub_events", "yahoo_quote"]);
const QA_PUBLIC_MARKET_ACTIONS = new Set([
    "news",
    "provider-quote",
    "provider-history",
    "market-events",
    "market-calendar",
    "stocktwits",
    "freedom-quote",
    "freedom-news",
    "freedom-history",
    "freedom-quote-stream",
    "freedom-quote-stream-ticket",
    "freedom-market-status",
    "freedom-fx-rates",
    "quote"
]);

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

async function withProviderCache(provider, key, fetcher) {
    const cacheKey = `${provider}:${key}`;
    const now = Date.now();
    const cached = providerResponseCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
        providerMetric("cache_hit", { provider });
        return cached.value;
    }

    const providerCooldownUntil = providerCooldowns.get(provider) || 0;
    const symbolCooldownUntil = providerSymbolCooldowns.get(cacheKey) || 0;
    const cooldownUntil = Math.max(providerCooldownUntil, symbolCooldownUntil);
    if (cooldownUntil > now) {
        providerMetric("provider_cooldown", { provider });
        throw providerCooldownError(provider, cooldownUntil - now);
    }

    // Cloudflare ties asynchronous work to the incoming request. Keep provider
    // promises request-local; only completed results and cooldown timestamps
    // are shared. A symbol-specific failure must not block unrelated tickers.
    const startedAt = now;
    try {
        const value = await fetcher();
        providerResponseCache.set(cacheKey, {
            value,
            expiresAt: Date.now() + (PROVIDER_CACHE_TTL_MS[provider] || 5_000)
        });
        if (providerResponseCache.size > 500) {
            providerResponseCache.delete(providerResponseCache.keys().next().value);
        }
        providerCooldowns.delete(provider);
        providerSymbolCooldowns.delete(cacheKey);
        providerMetric("provider_request", { provider, durationMs: Date.now() - startedAt, success: true });
        return value;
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
        throw error;
    }
}

const ALLOWED_GEMINI_MODELS = new Set([
    "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite",
    "gemini-3.1-flash", "gemini-3.1-pro", "gemini-2.5-flash",
    "gemini-2.5-pro", "gemini-flash", "gemini-pro"
]);

function normalizeGeminiModel(model) {
    const normalized = typeof model === "string" ? model.replace(/^models\//, "") : model;
    // Google retired this model for new users; keep older clients working by
    // transparently upgrading their request to the supported replacement.
    return normalized === "gemini-2.5-flash-lite" ? "gemini-3.5-flash-lite" : normalized;
}

function jsonError(message, status, headers) {
    return new Response(JSON.stringify({ error: message }), { status, headers });
}

const AUTH_EDGE_RATE_LIMIT_PERIOD_SECONDS = 60;
const PORTFOLIO_STATE_INTERNAL_BODY_MAX_BYTES = 1024 * 1024;
const GUEST_ACCOUNT_RATE_LIMIT_PERIOD_SECONDS = 60;
const EXPENSIVE_PROXY_ACTIONS = new Set(["gemini", "news", "stocktwits"]);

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

function applyWorkerSecurityHeaders(response, request) {
    if (response.status === 101 || response.webSocket) return response;
    const headers = new Headers(response.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    if (new URL(request.url).protocol === "https:") {
        headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    } else {
        // HSTS on local HTTP development hosts can pin the browser to HTTPS.
        headers.delete("Strict-Transport-Security");
    }
    headers.set("X-Frame-Options", "DENY");
    headers.set("Content-Security-Policy", "frame-ancestors 'none'");
    headers.set("Referrer-Policy", "no-referrer");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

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


const AUTH_EDGE_RATE_LIMITED_PATHS = new Set([
    "/api/auth/login",
    "/api/auth/bootstrap",
    "/api/auth/users",
    "/api/auth/verify",
    "/api/auth/me",
    "/api/auth/cloud-key",
    "/api/auth/preview"
]);

function isTrustedCloudflareClientIp(value) {
    // CF-Connecting-IP is injected by Cloudflare for inbound requests. Do not
    // fall back to X-Forwarded-For or other caller-controlled proxy headers.
    return typeof value === "string" &&
        value.length > 0 &&
        value.length <= 64 &&
        /^[0-9a-fA-F:.]+$/.test(value);
}

async function enforceAuthEdgeRateLimit(request, env, pathname, corsHeaders) {
    const required = env.AUTH_EDGE_LIMITER_REQUIRED === "true";
    const limiter = env.AUTH_EDGE_RATE_LIMITER;

    if (!limiter || typeof limiter.limit !== "function") {
        if (!required) return null; // Local unit tests and unconfigured development.
        console.error("Required authentication edge rate-limit binding is unavailable.");
        return jsonError("Authentication protection is temporarily unavailable.", 503, {
            ...corsHeaders,
            "Cache-Control": "no-store"
        });
    }

    const clientIp = request.headers.get("CF-Connecting-IP")?.trim();
    if (!isTrustedCloudflareClientIp(clientIp)) {
        if (!required) return null;
        console.warn(JSON.stringify({ type: "auth_edge_rate_limit_missing_client_ip", route: pathname }));
        return jsonError("Authentication protection is temporarily unavailable.", 503, {
            ...corsHeaders,
            "Cache-Control": "no-store"
        });
    }

    try {
        // Login is unauthenticated, so the Cloudflare-generated client IP is
        // the only stable pre-authentication identity available here. Include
        // the route to keep login, bootstrap, and account mutations isolated.
        const { success } = await limiter.limit({ key: `auth:${pathname}:${clientIp}` });
        if (typeof success !== "boolean") {
            throw new Error("Rate limiter returned an invalid decision.");
        }
        if (success) return null;

        // Do not log the IP, username, password, session token, or request body.
        console.warn(JSON.stringify({ type: "auth_edge_rate_limited", route: pathname }));
        return jsonError("Too many authentication requests. Try again shortly.", 429, {
            ...corsHeaders,
            "Cache-Control": "no-store",
            "Retry-After": String(AUTH_EDGE_RATE_LIMIT_PERIOD_SECONDS)
        });
    } catch {
        console.error(JSON.stringify({ type: "auth_edge_rate_limit_error", route: pathname }));
        if (!required) return null;
        return jsonError("Authentication protection is temporarily unavailable.", 503, {
            ...corsHeaders,
            "Cache-Control": "no-store"
        });
    }
}

function validSymbolList(symbol) {
    const symbols = symbol.split(",").map(value => value.trim()).filter(Boolean);
    return symbols.length > 0 && symbols.length <= MAX_TICKERS &&
        symbols.every(value => /^[A-Z0-9.^=-]{1,20}$/.test(value));
}

function isValidDateOnly(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(value + "T00:00:00.000Z");
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const TRADE_NET_CASHFLOW_PAGE_SIZE = 1_000;
const MAX_TRADE_NET_CASHFLOW_ROWS = 50_000;

/**
 * Read every TradeNet cashflow page before returning history to the client.
 * The API defaults to 1,000 rows; treating its first page as a full snapshot
 * silently truncates long account histories.
 */
async function fetchAllTradeNetCashflows(env, fromDate) {
    const cashflowRows = [];
    let firstPage;
    let expectedTotal = null;
    let skip = 0;

    while (expectedTotal === null || skip < expectedTotal) {
        const params = {
            page: { take: TRADE_NET_CASHFLOW_PAGE_SIZE, skip },
            // Ascending order keeps newly posted latest-dated rows at the end
            // while pagination is in progress, reducing offset movement.
            sort: { field: "datetime", dir: "ASC" },
            ...(fromDate ? {
                filters: [{ field: "date", operator: "eqormore", value: fromDate }]
            } : {})
        };
        const page = await requestTradeNet(env, "getUserCashFlows", params);
        if (!page || typeof page !== "object" || Array.isArray(page)) {
            throw new Error("TradeNet returned an invalid cashflow page. Existing history was left unchanged.");
        }

        const pageRows = Array.isArray(page.cashflow)
            ? page.cashflow
            : Array.isArray(page.cashflows) ? page.cashflows : null;
        if (!Number.isSafeInteger(page.total) || page.total < 0 || !pageRows) {
            throw new Error("TradeNet cashflow pagination metadata is missing or invalid. Existing history was left unchanged.");
        }

        if (expectedTotal === null) {
            expectedTotal = page.total;
            firstPage = page;
            if (expectedTotal > MAX_TRADE_NET_CASHFLOW_ROWS) {
                throw new Error("TradeNet cashflow history exceeds the safe retrieval limit. Existing history was left unchanged.");
            }
        } else if (page.total !== expectedTotal) {
            throw new Error("TradeNet cashflow total changed during pagination. Existing history was left unchanged; retry the refresh.");
        }

        if (pageRows.length > TRADE_NET_CASHFLOW_PAGE_SIZE ||
            pageRows.length > expectedTotal - cashflowRows.length) {
            throw new Error("TradeNet returned an inconsistent cashflow page size. Existing history was left unchanged.");
        }
        if (pageRows.length === 0 && cashflowRows.length < expectedTotal) {
            throw new Error("TradeNet returned an empty cashflow page before history was complete. Existing history was left unchanged.");
        }

        cashflowRows.push(...pageRows);
        if (cashflowRows.length === expectedTotal) break;
        if (pageRows.length !== TRADE_NET_CASHFLOW_PAGE_SIZE) {
            throw new Error("TradeNet returned fewer cashflows than its total count. Existing history was left unchanged.");
        }
        skip += pageRows.length;
    }

    const collectionKey = firstPage && Array.isArray(firstPage.cashflow) ? "cashflow" : "cashflows";
    return { ...firstPage, [collectionKey]: cashflowRows, total: cashflowRows.length };
}

function formatTradeNetHistoryDate(timestamp) {
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) {
        throw new Error("Historical date range is invalid.");
    }
    const pad = value => String(value).padStart(2, "0");
    return pad(date.getUTCDate()) + "." +
        pad(date.getUTCMonth() + 1) + "." +
        date.getUTCFullYear() + " " +
        pad(date.getUTCHours()) + ":" +
        pad(date.getUTCMinutes());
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

function resolveCorsHeaders(request, env = {}) {
    const configuredOrigins = typeof env.ALLOWED_ORIGINS === "string" && env.ALLOWED_ORIGINS.trim()
        ? env.ALLOWED_ORIGINS.split(",").map(origin => origin.trim()).filter(Boolean)
        : [];
    const origin = request.headers.get("Origin");
    const localDevelopmentOrigins = new Set([
        "http://localhost:5173",
        "http://127.0.0.1:5173"
    ]);
    const nonProduction = ["development", "test", "local"].includes(env.ENVIRONMENT);
    const localOriginsEnabled = env.ALLOW_LOCAL_DEV_ORIGINS === "true" && nonProduction;
    const allowed = Boolean(origin && (configuredOrigins.includes(origin) || (localOriginsEnabled && localDevelopmentOrigins.has(origin))));
    if (origin && !allowed) return null;
    const headers = {
        "Content-Type": "application/json",
        "Vary": "Origin",
        "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-App-Auth, If-Match, Idempotency-Key",
        "Access-Control-Expose-Headers": "ETag, Idempotency-Replayed, Retry-After"
    };
    if (allowed) headers["Access-Control-Allow-Origin"] = origin;
    return headers;
}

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
export function sanitizeFreedomActiveOrders(response) {
    const candidates = [
        response,
        response?.data?.result?.orders,
        response?.result?.orders,
        response?.data?.orders,
        response?.orders,
        response?.data?.result,
        response?.result,
        response?.data
    ];
    const envelope = candidates.find(value => Array.isArray(value) ||
        (value && typeof value === "object"
            && (Array.isArray(value.order) || Array.isArray(value.orders) || Array.isArray(value.items))));
    const rows = Array.isArray(envelope) ? envelope
        : Array.isArray(envelope?.order) ? envelope.order
            : Array.isArray(envelope?.orders) ? envelope.orders
                : Array.isArray(envelope?.items) ? envelope.items
                    : [];
    const numberOrNull = value => {
        if (value === null || value === undefined || value === "") return null;
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    };
    const order = rows.map(row => ({
        order_id: String(row?.order_id ?? row?.id ?? ""),
        instr: String(row?.instr ?? row?.instr_nm ?? row?.i ?? row?.ticker ?? row?.symbol ?? row?.instrument ?? ""),
        oper: numberOrNull(row?.oper ?? row?.operation),
        type: numberOrNull(row?.type ?? row?.order_type),
        p: numberOrNull(row?.p ?? row?.price ?? row?.limit_price),
        q: numberOrNull(row?.q ?? row?.quantity),
        leaves_qty: numberOrNull(row?.leaves_qty ?? row?.remaining_qty ?? row?.remainingQuantity ?? row?.q ?? row?.quantity),
        stat: String(row?.stat ?? row?.status ?? "")
    })).filter(row => row.order_id && row.instr);

    // The documented orders event embeds actual executions in each order's
    // trade array. Forward only the execution contract consumed by
    // normalizeFreedomTrades; never expose owner/login/account/raw order fields.
    const sideForOrderOperation = value => {
        const operation = numberOrNull(value);
        if (operation === 1 || operation === 2) return "BUY";
        if (operation === 3) return "SELL";
        if (operation === 4) return "SELL_SHORT";
        return "Unknown";
    };
    const trade = rows.flatMap(row => {
        const executions = Array.isArray(row?.trade) ? row.trade : [];
        const instrument = String(row?.instr ?? row?.instr_nm ?? row?.i ?? row?.ticker ?? row?.symbol ?? row?.instrument ?? "").slice(0, 64);
        if (!instrument) return [];
        return executions.flatMap(execution => {
            if (!execution || typeof execution !== "object" || Array.isArray(execution)) return [];
            const normalized = {
                order_id: String(row?.order_id ?? row?.id ?? ""),
                instr: instrument,
                side: sideForOrderOperation(row?.oper ?? row?.operation),
                curr: String(row?.cur ?? row?.currency ?? ""),
                date: typeof execution.date === "string" ? execution.date.slice(0, 64) : "",
                p: numberOrNull(execution.p),
                q: numberOrNull(execution.q),
                v: numberOrNull(execution.v),
                profit: numberOrNull(execution.profit),
                acd: numberOrNull(execution.acd),
                fv: numberOrNull(execution.fv),
                go_sum: numberOrNull(execution.go_sum)
            };
            if (execution.id !== null && execution.id !== undefined && String(execution.id).trim() !== "") {
                normalized.id = String(execution.id);
            }
            return [normalized];
        });
    });
    return { orders: { order }, trades: { trade } };
}


/**
 * Return a bounded login error description without exposing identifiers or secrets.
 * TradeNet's documented authByLogin failure shape is { errMsg, code }.
 */
function sanitizeFreedomLoginError(value) {
    if (typeof value !== "string") return null;
    const sanitized = value
        .replace(/(password|passwd|pwd|login|username|email|sid|token|signature|secret)\s*[:=]\s*[^,\s;)]+/gi, "$1=[redacted]")
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email redacted]")
        .replace(/\+?\d[\d\s().-]{7,}\d/g, "[phone redacted]")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160);
    return sanitized || null;
}

function getFreedomLoginErrorCode(payload) {
    const value = payload?.errorCode ?? payload?.code;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && /^[A-Za-z0-9_.-]{1,32}$/.test(value)) return value;
    return null;
}

/**
 * Obtain a short-lived TradeNet account SID for a single diagnostic request.
 * Credentials and SID remain inside the Worker; neither is logged or returned.
 */
async function createFreedomDiagnosticSessionDirect(env) {
    if (!env.FREEDOM_LOGIN || !env.FREEDOM_PASSWORD) {
        const error = new Error("FREEDOM_LOGIN and FREEDOM_PASSWORD must be configured as Worker secrets.");
        error.status = 503;
        throw error;
    }
    const authRequest = {
        cmd: "authByLogin",
        params: {
            login: env.FREEDOM_LOGIN,
            password: env.FREEDOM_PASSWORD,
            rememberMe: 1,
            getAccounts: false
        }
    };
    const form = new URLSearchParams({ q: JSON.stringify(authRequest) });
    const response = await fetchWithTimeout("https://tradernet.am/api/", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString()
    }, 12000);
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
        const providerErrorValue = payload?.error ?? payload?.errMsg ?? payload?.message;
        const providerErrorMessage = sanitizeFreedomLoginError(providerErrorValue);
        const blocked = payload?.blocked === true || (typeof providerErrorMessage === "string" &&
            /(?:login|sign[\s-]?in|account).{0,80}(?:blocked|locked|disabled)|(?:blocked|locked|disabled).{0,80}(?:login|sign[\s-]?in|account)/i.test(providerErrorMessage));
        const error = new Error(blocked
            ? providerErrorMessage
                ? "TradeNet rejected the login request: " + providerErrorMessage
                : "TradeNet blocked the login attempt."
            : "TradeNet login endpoint returned HTTP " + response.status + ".");
        error.status = blocked ? 423 : response.status >= 500 ? 502 : 401;
        error.diagnostics = {
            phase: blocked ? "login_blocked" : "login_http_response",
            loginResponseReceived: true,
            loginHttpStatus: response.status,
            payloadReceived: Boolean(payload)
        };
        throw error;
    }
    if (!payload || payload.success !== true || payload.logged !== true ||
        typeof payload.SID !== "string" || payload.SID.length < 10 || payload.real !== true) {
        const hasFlag = (names) => names.some(name => payload &&
            Object.prototype.hasOwnProperty.call(payload, name) &&
            payload[name] !== false && payload[name] !== null && payload[name] !== "");
        const providerErrorValue = payload?.error ?? payload?.errMsg ?? payload?.message;
        const providerErrorMessage = sanitizeFreedomLoginError(providerErrorValue);
        const providerErrorCode = getFreedomLoginErrorCode(payload);
        const isLoginBlocked = payload?.blocked === true || (typeof providerErrorMessage === "string" &&
            /(?:login|sign[\s-]?in|account).{0,80}(?:blocked|locked|disabled)|(?:blocked|locked|disabled).{0,80}(?:login|sign[\s-]?in|account)/i.test(providerErrorMessage));
        const failedChecks = [];
        if (!payload) failedChecks.push("login_payload_missing_or_invalid_json");
        if (payload?.success !== true) failedChecks.push("success_not_true");
        if (payload?.logged !== true) failedChecks.push("logged_not_true");
        if (typeof payload?.SID !== "string" || payload.SID.length < 10) failedChecks.push("sid_missing_or_invalid");
        if (payload?.real !== true) failedChecks.push("production_session_not_confirmed");
        if (providerErrorMessage || providerErrorCode !== null) failedChecks.push("provider_returned_login_error");
        if (isLoginBlocked) failedChecks.push("login_blocked_cooldown");
        const error = new Error(payload?.real === false
            ? "TradeNet returned a demo or non-production account session."
            : providerErrorMessage
                ? "TradeNet rejected the login request: " + providerErrorMessage
                : "TradeNet login failed or requested additional verification.");
        error.status = isLoginBlocked ? 423 : payload?.real === false ? 403 : 401;
        error.diagnostics = {
            phase: isLoginBlocked ? "login_blocked" : "login_response_validation",
            loginResponseReceived: true,
            loginHttpStatus: response.status,
            payloadReceived: Boolean(payload),
            success: payload?.success === true,
            logged: payload?.logged === true,
            sidPresent: typeof payload?.SID === "string" && payload.SID.length >= 10,
            productionSession: payload?.real === true ? true : payload?.real === false ? false : null,
            verificationChallengeIndicated: hasFlag([
                "verificationRequired", "needVerification", "challengeRequired",
                "captchaRequired", "twoFactorRequired", "otpRequired", "smsRequired"
            ]),
            providerErrorFieldPresent: Boolean(payload && (
                Object.prototype.hasOwnProperty.call(payload, "errMsg") ||
                Object.prototype.hasOwnProperty.call(payload, "error") ||
                Object.prototype.hasOwnProperty.call(payload, "errorCode") ||
                Object.prototype.hasOwnProperty.call(payload, "code") ||
                Object.prototype.hasOwnProperty.call(payload, "message")
            )),
            providerErrorCode,
            providerErrorMessage,
            failedChecks
        };
        throw error;
    }
    return payload.SID;
}

async function ensureFreedomTradeNetSession(env, corsHeaders) {
    const namespace = env.PORTFOLIO_STATE_DO;
    if (!namespace || typeof namespace.idFromName !== "function" || typeof namespace.get !== "function") {
        return jsonError("TradeNet session service is unavailable.", 503, corsHeaders);
    }

    try {
        const stub = getPortfolioStateStub(env);
        const response = await stub.fetch("https://portfolio-state.internal/internal/freedom-tradenet-session", {
            method: "GET",
            headers: { "Cache-Control": "no-store" }
        });
        const payload = await response.json().catch(() => null);
        if (response.ok && payload?.ok === true && typeof payload.sid === "string" && payload.sid.length >= 10) {
            return null;
        }
        const status = response.status || 502;
        const headers = new Headers(corsHeaders);
        const retryAfter = response.headers.get("Retry-After");
        const retryAfterSeconds = Number(payload?.diagnostics?.retryAfterSeconds);
        if (retryAfter) headers.set("Retry-After", retryAfter);
        else if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
            headers.set("Retry-After", String(retryAfterSeconds));
        }
        const message = typeof payload?.error === "string"
            ? payload.error
            : "TradeNet session could not be established.";
        const diagnostics = payload?.diagnostics && typeof payload.diagnostics === "object"
            ? {
                phase: payload.diagnostics.phase || null,
                retryAfterSeconds: Number.isSafeInteger(retryAfterSeconds) ? retryAfterSeconds : null
            }
            : null;
        return new Response(JSON.stringify({
            ok: false,
            provider: "Freedom TradeNet",
            error: message,
            diagnostics
        }), { status, headers });
    } catch {
        return jsonError("TradeNet session service is unavailable.", 503, corsHeaders);
    }
}

async function createFreedomDiagnosticSession(env) {
    const namespace = env.PORTFOLIO_STATE_DO;
    if (!namespace || typeof namespace.idFromName !== "function" || typeof namespace.get !== "function") {
        // Local tests/development may omit the Durable Object binding. Production
        // Worker deployments always use the shared Durable Object session broker.
        return createFreedomDiagnosticSessionDirect(env);
    }
    const stub = getPortfolioStateStub(env);
    const response = await stub.fetch("https://portfolio-state.internal/internal/freedom-tradenet-session", {
        method: "GET",
        headers: { "Cache-Control": "no-store" }
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.ok !== true || typeof payload.sid !== "string" || payload.sid.length < 10) {
        const error = new Error(
            typeof payload?.error === "string" ? payload.error : "TradeNet session broker could not provide an authenticated session."
        );
        error.status = response.status || 502;
        error.diagnostics = payload?.diagnostics || null;
        throw error;
    }
    return payload.sid;
}

async function invalidateFreedomDiagnosticSession(env, sid) {
    const namespace = env.PORTFOLIO_STATE_DO;
    if (!sid || !namespace || typeof namespace.idFromName !== "function" || typeof namespace.get !== "function") return;
    try {
        const stub = getPortfolioStateStub(env);
        await stub.fetch("https://portfolio-state.internal/internal/freedom-tradenet-session/invalidate", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
            body: JSON.stringify({ sid })
        });
    } catch {
        // The next request can still recover after the in-memory cache expires.
    }
}

/**
 * Fetch one production active-orders snapshot over the authenticated TradeNet stream.
 * Only the normalized allowlisted order fields leave the Worker; the SID and raw
 * broker payload stay server-side. The socket is deliberately short-lived.
 */
async function diagnoseFreedomOrdersStream(env) {
    const sid = await createFreedomDiagnosticSession(env);
    const startedAt = Date.now();
    let sanitizedOrders = { order: [] };
    let sanitizedTrades = { trade: [] };
    const diagnostics = {
        endpoint: "wss.tradernet.com",
        phase: "connecting",
        handshakeResponseReceived: false,
        handshakeStatus: null,
        connectionOpened: false,
        ordersSubscriptionSent: false,
        userDataReceived: false,
        isDemo: null,
        sessionMode: null,
        ordersEventReceived: false,
        ordersPayloadType: null,
        ordersPayloadItemKeys: [],
        ordersPreviewCount: 0,
        ordersPreview: [],
        ordersTradeOrdersCount: 0,
        ordersTradeCount: 0,
        ordersTradeItemKeys: [],
        ordersTradePreview: [],
        messageCount: 0,
        parseErrorCount: 0,
        eventCounts: {},
        serverErrorCategory: null,
        socketErrorObserved: false,
        closeCode: null
    };
    const snapshot = () => ({
        ...diagnostics,
        eventCounts: { ...diagnostics.eventCounts },
        ordersSnapshot: sanitizedOrders,
        tradesSnapshot: sanitizedTrades,
        elapsedMs: Date.now() - startedAt
    });

    return await new Promise((resolve, reject) => {
        let socket = null;
        let settled = false;
        let timeoutId;
        const abortController = new AbortController();

        const finish = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            const result = snapshot();
            try { socket?.close(1000, "TradeNet diagnostic finished"); } catch { /* ignore close races */ }
            if (error) {
                if ([401, 403].includes(Number(error.status)) ||
                    diagnostics.phase === "demo_session" ||
                    diagnostics.serverErrorCategory === "auth_or_session_rejected") {
                    error.freedomDiagnosticSid = sid;
                }
                const { ordersSnapshot: _ordersSnapshot, ...safeDiagnostics } = result;
                error.diagnostics = safeDiagnostics;
                reject(error);
            } else {
                resolve(result);
            }
        };

        const timeoutMs = 8000;
        timeoutId = setTimeout(() => {
            diagnostics.phase = diagnostics.connectionOpened ? "event_timeout" : "handshake_timeout";
            if (!diagnostics.connectionOpened) abortController.abort();
            finish(null);
        }, timeoutMs);

        const url = new URL("https://wss.tradernet.com/");
        url.searchParams.set("SID", sid);

        fetch(url.toString(), {
            headers: { Upgrade: "websocket" },
            signal: abortController.signal
        }).then(response => {
            if (settled) {
                try { response.webSocket?.close(1000, "Diagnostic already finished"); } catch { /* ignore close races */ }
                return;
            }
            diagnostics.handshakeResponseReceived = true;
            diagnostics.handshakeStatus = Number.isFinite(Number(response.status)) ? Number(response.status) : null;
            socket = response.webSocket || null;
            if (!socket) {
                const status = diagnostics.handshakeStatus;
                const error = new Error(status
                    ? "TradeNet rejected the WebSocket upgrade (HTTP " + status + ")."
                    : "TradeNet did not accept the WebSocket upgrade.");
                error.status = status === 401 || status === 403 ? status : 502;
                diagnostics.phase = "handshake_rejected";
                finish(error);
                return;
            }

            try {
                socket.addEventListener("message", event => {
                    if (settled) return;
                    diagnostics.messageCount += 1;
                    let packet;
                    try {
                        packet = JSON.parse(String(event?.data || ""));
                    } catch {
                        diagnostics.parseErrorCount += 1;
                        return;
                    }
                    if (!Array.isArray(packet) || typeof packet[0] !== "string") return;
                    const eventName = packet[0];
                    if (/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(eventName)) {
                        diagnostics.eventCounts[eventName] = (diagnostics.eventCounts[eventName] || 0) + 1;
                    }
                    if (eventName === "userData") {
                        const payload = packet[1];
                        diagnostics.userDataReceived = true;
                        diagnostics.isDemo = typeof payload?.isDemo === "boolean" ? payload.isDemo : null;
                        const mode = String(payload?.mode || "").trim().toLowerCase();
                        diagnostics.sessionMode = ["prod", "demo", "test", "paper", "beta"].includes(mode) ? mode : "unknown";
                        if (diagnostics.isDemo === true || payload?.real === false ||
                            ["demo", "test", "paper", "beta"].includes(diagnostics.sessionMode)) {
                            diagnostics.phase = "demo_session";
                            const error = new Error("TradeNet authenticated a demo or non-production session.");
                            error.status = 403;
                            finish(error);
                            return;
                        }
                    } else if (eventName === "orders") {
                        diagnostics.ordersEventReceived = true;
                        const orderPayload = packet[1];
                        diagnostics.ordersPayloadType = Array.isArray(orderPayload)
                            ? "array"
                            : orderPayload && typeof orderPayload === "object" ? "object"
                                : orderPayload === null ? "null" : typeof orderPayload;
                        const firstOrder = Array.isArray(orderPayload) ? orderPayload[0]
                            : orderPayload && typeof orderPayload === "object" ? orderPayload.order?.[0] ?? orderPayload.orders?.[0] ?? null
                                : null;
                        if (firstOrder && typeof firstOrder === "object" && !Array.isArray(firstOrder)) {
                            const safeKeys = new Set([
                                "order_id", "id", "instr", "instr_nm", "i", "ticker", "symbol", "instrument",
                                "oper", "operation", "type", "order_type", "p", "price", "limit_price",
                                "q", "quantity", "leaves_qty", "remaining_qty", "remainingQuantity", "stat", "status", "trade"
                            ]);
                            diagnostics.ordersPayloadItemKeys = Object.keys(firstOrder).filter(key => safeKeys.has(key)).sort();
                        }
                        const orderRows = Array.isArray(orderPayload) ? orderPayload
                            : Array.isArray(orderPayload?.order) ? orderPayload.order
                                : Array.isArray(orderPayload?.orders) ? orderPayload.orders : [];
                        const tradeKeyAllowlist = new Set(["acd", "date", "fv", "go_sum", "id", "p", "profit", "q", "v"]);
                        const tradeValueFields = ["acd", "fv", "go_sum", "p", "profit", "q", "v"];
                        const tradeRows = [];
                        for (const order of orderRows) {
                            const executions = Array.isArray(order?.trade) ? order.trade : [];
                            if (executions.length) diagnostics.ordersTradeOrdersCount += 1;
                            for (const trade of executions) {
                                if (trade && typeof trade === "object" && !Array.isArray(trade)) {
                                    tradeRows.push({
                                        instrument: String(order?.instr ?? order?.instr_nm ?? order?.i ?? "").slice(0, 64),
                                        trade
                                    });
                                }
                            }
                        }
                        diagnostics.ordersTradeCount = tradeRows.length;
                        const firstTrade = tradeRows[0]?.trade;
                        diagnostics.ordersTradeItemKeys = firstTrade
                            ? Object.keys(firstTrade).filter(key => tradeKeyAllowlist.has(key)).sort()
                            : [];
                        diagnostics.ordersTradePreview = tradeRows.slice(0, 10).map(({ instrument, trade }) => {
                            const preview = {};
                            if (instrument) preview.instr = instrument;
                            if (typeof trade.date === "string") preview.date = trade.date.slice(0, 64);
                            for (const field of tradeValueFields) {
                                const value = trade[field];
                                const numeric = typeof value === "number" ? value
                                    : typeof value === "string" && value.trim() ? Number(value) : NaN;
                                if (Number.isFinite(numeric)) preview[field] = numeric;
                            }
                            return preview;
                        });
                        const sanitizedSnapshot = sanitizeFreedomActiveOrders(orderPayload);
                        sanitizedOrders = sanitizedSnapshot.orders;
                        sanitizedTrades = sanitizedSnapshot.trades;
                        const safeOrders = sanitizedOrders.order;
                        diagnostics.ordersPreviewCount = safeOrders.length;
                        diagnostics.ordersPreview = safeOrders.slice(0, 10).map(({ order_id, ...order }) => order);
                    } else if (eventName === "error") {
                        const payloadText = typeof packet[1] === "string" ? packet[1] : "";
                        diagnostics.serverErrorCategory = /sid|session|auth|login|unauthori[sz]ed|expired/i.test(payloadText)
                            ? "auth_or_session_rejected" : "upstream_error";
                        diagnostics.phase = "server_error";
                        const error = new Error(diagnostics.serverErrorCategory === "auth_or_session_rejected"
                            ? "TradeNet rejected the authenticated session."
                            : "TradeNet returned a WebSocket error.");
                        error.status = diagnostics.serverErrorCategory === "auth_or_session_rejected" ? 401 : 502;
                        finish(error);
                        return;
                    }
                    if (diagnostics.userDataReceived && diagnostics.ordersEventReceived) {
                        diagnostics.phase = "orders_event_received";
                        finish(null);
                    }
                });
                socket.addEventListener("error", () => {
                    diagnostics.socketErrorObserved = true;
                    if (!settled) diagnostics.phase = "websocket_error";
                });
                socket.addEventListener("close", event => {
                    if (settled) return;
                    diagnostics.closeCode = Number.isFinite(Number(event?.code)) ? Number(event.code) : null;
                    diagnostics.phase = "connection_closed";
                    finish(null);
                });
                socket.accept();
                diagnostics.connectionOpened = true;
                diagnostics.phase = "subscribing_orders";
                socket.send(JSON.stringify(["orders"]));
                diagnostics.ordersSubscriptionSent = true;
                diagnostics.phase = "awaiting_events";
            } catch {
                const error = new Error("TradeNet WebSocket opened, but the orders subscription could not be sent.");
                error.status = 502;
                diagnostics.phase = "subscription_send_failed";
                finish(error);
            }
        }).catch(() => {
            if (settled) return;
            diagnostics.phase = abortController.signal.aborted ? "handshake_timeout" : "websocket_handshake_failed";
            const error = new Error(abortController.signal.aborted
                ? "TradeNet WebSocket handshake timed out."
                : "TradeNet WebSocket handshake failed before a connection was opened.");
            error.status = abortController.signal.aborted ? 504 : 502;
            finish(error);
        });
    });
}

/**
 * Subscribe to one allowlisted TradeNet read-only account/market event and
 * return only schema metadata. Portfolio numbers, tickers, login names, IDs,
 * credentials, and the SID never leave the Worker in this diagnostic.
 */
function describeRedactedValueType(value, depth = 0) {
    if (value === null) return "null";
    if (Array.isArray(value)) {
        return {
            type: "array",
            length: value.length,
            item: value.length && depth < 2 ? describeRedactedValueType(value[0], depth + 1) : null
        };
    }
    if (typeof value !== "object") return typeof value;
    if (depth >= 2) return "object";
    const fields = {};
    for (const key of Object.keys(value)
        .filter(key => /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key) && !/^(?:id|_id|login|owner_login|account_id|acc_id)$/i.test(key))
        .sort()
        .slice(0, 64)) {
        fields[key] = describeRedactedValueType(value[key], depth + 1);
    }
    return { type: "object", fields };
}

/**
 * Resolve one compact US-equities status from the public markets event.
 * Prefer FIX (the combined NYSE/Nasdaq market); older payload variants may
 * expose the exchanges separately, in which case report MIXED when they differ.
 */
export function normalizeFreedomUsMarketPhase(value) {
    const code = String(value || "").trim().toUpperCase().replaceAll(" ", "").replaceAll("_", "").replaceAll("-", "");
    if (["PREV", "PRE", "PREPRE", "PREMARKET"].includes(code)) return "PREMARKET";
    if (["OPEN", "REGULAR", "MARKET", "TRADING"].includes(code)) return "MARKET";
    if (["POST", "POSTPOST", "POSTMARKET", "AFTER", "AFTERHOURS"].includes(code)) return "POSTMARKET";
    if (["CLOSE", "CLOSED"].includes(code)) return "CLOSED";
    return null;
}

/**
 * Resolve one compact US-equities phase from the public markets event.
 * Prefer FIX (the combined US market); if absent, compare Nasdaq and NYSE and
 * report MIXED when their normalized states disagree rather than choosing one.
 * Preserve only the documented schedule/time fields; provider payloads stay bounded.
 */
export function selectFreedomUsMarketStatus(eventSummary) {
    const rows = Array.isArray(eventSummary?.marketPreview) ? eventSummary.marketPreview : [];
    const normalizedCode = value => String(value || "").trim().toUpperCase();
    const safeValue = value => typeof value === "string"
        ? value.slice(0, 64)
        : typeof value === "number" && Number.isFinite(value) ? value : null;
    const toMarket = row => ({
        name: safeValue(row?.n),
        code: safeValue(row?.n2),
        providerStatus: safeValue(row?.s),
        openTime: safeValue(row?.o),
        closeTime: safeValue(row?.c),
        timezoneOffset: safeValue(row?.dt)
    });
    const providerTime = typeof eventSummary?.serverTime === "string"
        ? eventSummary.serverTime.slice(0, 40)
        : null;
    const fixRow = rows.find(row =>
        normalizedCode(row?.n2) === "FIX" || normalizedCode(row?.n) === "FIX"
    );
    const fixStatus = normalizeFreedomUsMarketPhase(fixRow?.s);
    if (fixStatus) {
        return {
            market: "US equities",
            code: "FIX",
            status: fixStatus,
            source: "FIX",
            ...toMarket(fixRow),
            providerTime
        };
    }

    const usRows = rows.filter(row => {
        const name = normalizedCode(row?.n);
        const code = normalizedCode(row?.n2);
        return name === "NASDAQ" || name === "NYSE" || code === "NASDAQ" || code === "NYSE";
    });
    const nasdaq = usRows.find(row => normalizedCode(row?.n2) === "NASDAQ" || normalizedCode(row?.n) === "NASDAQ");
    const nyse = usRows.find(row => normalizedCode(row?.n2) === "NYSE" || normalizedCode(row?.n) === "NYSE");
    const nasdaqStatus = normalizeFreedomUsMarketPhase(nasdaq?.s);
    const nyseStatus = normalizeFreedomUsMarketPhase(nyse?.s);
    if (nasdaqStatus && nyseStatus && nasdaqStatus !== nyseStatus) {
        return {
            market: "US equities",
            code: "US",
            status: "MIXED",
            source: "US_EXCHANGES",
            name: "NASDAQ / NYSE",
            providerStatus: "MIXED",
            openTime: null,
            closeTime: null,
            timezoneOffset: null,
            providerTime,
            exchanges: [toMarket(nasdaq), toMarket(nyse)]
        };
    }
    const selectedRow = nasdaqStatus ? nasdaq : nyseStatus ? nyse : null;
    const selectedStatus = nasdaqStatus || nyseStatus;
    if (!selectedRow || !selectedStatus) return null;
    return {
        market: "US equities",
        ...toMarket(selectedRow),
        code: "US",
        status: selectedStatus,
        source: "US_EXCHANGES",
        providerTime,
        exchanges: [nasdaq, nyse].filter(Boolean).map(toMarket)
    };
}

function summarizeFreedomStreamEvent(eventName, payload) {
    const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
    const payloadType = Array.isArray(payload) ? "array"
        : isRecord(payload) ? "object"
            : payload === null ? "null" : typeof payload;
    const keys = value => isRecord(value)
        ? Object.keys(value).filter(key => /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key)).sort().slice(0, 40)
        : [];
    if (eventName === "portfolio") {
        const root = isRecord(payload?.portfolio) ? payload.portfolio
            : isRecord(payload?.ps) ? payload.ps : payload;
        const accounts = Array.isArray(root?.acc) ? root.acc
            : Array.isArray(root?.accounts) ? root.accounts : [];
        const positions = Array.isArray(root?.pos) ? root.pos
            : Array.isArray(root?.positions) ? root.positions : [];
        const accountKeys = new Set([
            "curr", "currval", "forecast_in", "forecast_out", "k", "s",
            "sql_exec_tm", "t", "t2_in", "t2_out"
        ]);
        const positionKeys = new Set([
            "Yield", "acc_pos_id", "accruedint_a", "acd", "bal_price_a",
            "base_contract_code", "base_currency", "close_price", "curr", "currval",
            "face_val_a", "fv", "go", "i", "instr_id", "issue_nb", "k", "ltr",
            "market_value", "mkt_id", "mkt_price", "name", "name2", "open_bal",
            "profit_close", "q", "s", "t", "vm"
        ]);
        const accountSample = accounts[0];
        const positionSample = positions[0];
        const accountItemKeys = accountSample ? keys(accountSample).filter(key => accountKeys.has(key)) : [];
        const positionItemKeys = positionSample ? keys(positionSample).filter(key => positionKeys.has(key)) : [];
        return {
            event: eventName,
            payloadType,
            topLevelKeys: keys(payload),
            topLevelFieldTypes: Object.fromEntries(
                ["acc", "acc_srv_tm", "loaded", "m_id", "pos"].filter(key => Object.prototype.hasOwnProperty.call(root || {}, key))
                    .map(key => [key, describeRedactedValueType(root[key])])
            ),
            accountsCount: accounts.length,
            accountItemKeys,
            accountItemTypes: accountSample && isRecord(accountSample)
                ? Object.fromEntries(accountItemKeys.map(key => [key, describeRedactedValueType(accountSample[key])]))
                : {},
            positionsCount: positions.length,
            positionItemKeys,
            positionItemTypes: positionSample && isRecord(positionSample)
                ? Object.fromEntries(positionItemKeys.map(key => [key, describeRedactedValueType(positionSample[key])]))
                : {}
        };
    }
    if (eventName === "markets") {
        const rows = Array.isArray(payload) ? payload
            : Array.isArray(payload?.m) ? payload.m
                : Array.isArray(payload?.markets) ? payload.markets : [];
        const marketKeys = new Set(["c", "date", "dt", "ev", "mkt_id", "n", "n2", "o", "p", "post", "s", "tz"]);
        const marketSample = rows[0];
        const marketItemKeys = marketSample ? keys(marketSample).filter(key => marketKeys.has(key)) : [];
        // Market status and opening/closing times are exchange-level public data.
        // Return only the documented fields; do not forward arbitrary broker payload fields.
        const marketValueFields = ["n", "n2", "s", "o", "c", "dt"];
        const marketPreview = rows.filter(isRecord).slice(0, 50).map(row => {
            const market = {};
            for (const field of marketValueFields) {
                const value = row[field];
                if (typeof value === "string") market[field] = value.slice(0, 64);
                else if (typeof value === "number" && Number.isFinite(value)) market[field] = value;
            }
            return market;
        });
        return {
            event: eventName,
            payloadType,
            topLevelKeys: keys(payload),
            topLevelFieldTypes: Object.fromEntries(
                ["m", "t"].filter(key => Object.prototype.hasOwnProperty.call(payload || {}, key))
                    .map(key => [key, describeRedactedValueType(payload[key])])
            ),
            serverTime: typeof payload?.t === "string" ? payload.t.slice(0, 40) : null,
            marketsCount: rows.length,
            marketItemKeys,
            marketItemTypes: marketSample && isRecord(marketSample)
                ? Object.fromEntries(marketItemKeys.map(key => [key, describeRedactedValueType(marketSample[key])]))
                : {},
            marketPreview
        };
    }
    if (eventName === "quotes") {
        const containers = [
            ["payload.q", payload?.q],
            ["payload.quotes", payload?.quotes],
            ["payload.data.q", payload?.data?.q],
            ["payload.data.quotes", payload?.data?.quotes],
            ["payload.result.q", payload?.result?.q],
            ["payload.result.quotes", payload?.result?.quotes],
            ["payload.data.result.q", payload?.data?.result?.q],
            ["payload.data.result.quotes", payload?.data?.result?.quotes],
            ["payload", payload]
        ];
        let containerPath = "none";
        let container = null;
        for (const [path, value] of containers) {
            if (Array.isArray(value)) {
                containerPath = path;
                container = value;
                break;
            }
        }
        if (!container && isRecord(payload)) {
            const values = Object.values(payload);
            if (values.length && values.every(isRecord)) {
                containerPath = "payload.object_values";
                container = values;
            } else if (["c", "symbol", "ticker", "code", "i", "instr", "instrument"].some(key => payload[key] !== undefined)) {
                containerPath = "payload.single_quote_object";
                container = [payload];
            }
        }
        const rows = Array.isArray(container) ? container : [];
        const quoteKeys = new Set([
            "c", "symbol", "ticker", "code", "i", "instr", "instrument",
            "n", "mrg", "ltr", "kind", "type", "name", "name2", "last", "bid", "ask", "price", "bbp", "bbc",
            "bbs", "bbf", "bap", "bac", "bas", "baf", "pp", "op", "ltp", "lts",
            "ltt", "chg", "pcp", "ltc", "mintp", "maxtp", "vol", "vlt", "trades",
            "min_step", "step_price", "p5", "chg5", "p22", "chg22", "p110",
            "chg110", "p220", "chg220", "x_curr", "x_lot", "x_istrade",
            "ClosePrice", "TradingReferencePrice", "UTCOffset", "Volatility",
            "TradingSessionSubID", "acc_srv_tm", "acd", "base_contract_code",
            "base_currency", "base_ltr", "bat", "bbt", "codesub_nm", "cpn", "cpp",
            "delta", "dpb", "dps", "emitent_type", "fv", "gamma", "indap", "indbp"
        ]);
        const identifierKeys = ["c", "symbol", "ticker", "code", "i", "instr", "instrument"];
        const sample = rows[0];
        // Do not use keys(), which intentionally truncates general object summaries to 40 keys.
        // Quote diagnostics need to show later alphabetic fields such as ltp.
        const quoteItemKeys = sample && isRecord(sample)
            ? Object.keys(sample).filter(key => /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) && quoteKeys.has(key)).sort().slice(0, 80)
            : [];
        const returnedSymbols = rows.slice(0, 10).map(row => {
            if (!isRecord(row)) return null;
            const key = identifierKeys.find(candidate => typeof row[candidate] === "string");
            return key ? row[key].slice(0, 64) : null;
        }).filter(Boolean);
        const keyedSymbols = containerPath === "payload.object_values" ? keys(payload).slice(0, 10) : [];
        return {
            event: eventName,
            payloadType,
            topLevelKeys: keys(payload),
            quoteContainerPath: containerPath,
            quoteContainerType: container === null ? "unrecognized" : "array",
            quotesCount: rows.length,
            quoteItemKeys,
            quoteItemTypes: sample && isRecord(sample)
                ? Object.fromEntries(quoteItemKeys.map(key => [key, describeRedactedValueType(sample[key])]))
                : {},
            identifierFieldTypes: sample && isRecord(sample)
                ? Object.fromEntries(identifierKeys.filter(key => sample[key] !== undefined)
                    .map(key => [key, describeRedactedValueType(sample[key])]))
                : {},
            returnedSymbols,
            keyedSymbols
        };
    }
    if (eventName === "b") {
        const summarizeShape = (value, depth = 0) => {
            if (Array.isArray(value)) {
                const sample = value.find(item => item !== null && typeof item === "object");
                return {
                    type: "array",
                    length: value.length,
                    item: sample === undefined
                        ? value.length ? describeRedactedValueType(value[0]) : null
                        : summarizeShape(sample, depth + 1)
                };
            }
            if (!isRecord(value) || depth >= 3) return describeRedactedValueType(value);
            const fields = Object.keys(value)
                .filter(key => /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key))
                .sort()
                .slice(0, 40);
            return {
                type: "object",
                keys: fields,
                fieldTypes: Object.fromEntries(fields.map(key => [
                    key,
                    summarizeShape(value[key], depth + 1)
                ]))
            };
        };
        return {
            event: eventName,
            payloadType,
            shape: summarizeShape(payload)
        };
    }
    throw new Error("Unsupported TradeNet stream event.");
}

async function diagnoseFreedomEventStream(
    env,
    eventName,
    includePayload = false,
    subscriptionData = undefined,
    onPayload = undefined,
    collectWindowMs = 0
) {
    const sid = await createFreedomDiagnosticSession(env);
    const startedAt = Date.now();
    const responseEventName = eventName === "quotes" ? "q" : eventName;
    const subscriptionEventName = eventName === "b" ? "orderBook" : eventName;
    let eventSummary = null;
    let eventPayload = null;
    let collectionStartedAt = null;
    const diagnostics = {
        endpoint: "wss.tradernet.com",
        requestedEvent: eventName,
        subscriptionEvent: subscriptionEventName,
        responseEvent: responseEventName,
        phase: "connecting",
        handshakeResponseReceived: false,
        handshakeStatus: null,
        connectionOpened: false,
        subscriptionSent: false,
        userDataReceived: false,
        isDemo: null,
        sessionMode: null,
        eventReceived: false,
        messageCount: 0,
        parseErrorCount: 0,
        eventCounts: {},
        serverErrorCategory: null,
        socketErrorObserved: false,
        closeCode: null
    };
    const snapshot = () => ({
        ...diagnostics,
        eventCounts: { ...diagnostics.eventCounts },
        eventSummary,
        ...(includePayload ? { eventPayload } : {}),
        ...(collectionStartedAt !== null
            ? { collectionDurationMs: Math.max(0, Date.now() - collectionStartedAt) }
            : {}),
        elapsedMs: Date.now() - startedAt
    });

    return await new Promise((resolve, reject) => {
        let socket = null;
        let settled = false;
        let timeoutId;
        const abortController = new AbortController();
        const finish = error => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            const result = snapshot();
            try { socket?.close(1000, "TradeNet event diagnostic finished"); } catch { /* ignore close races */ }
            if (error) {
                if ([401, 403].includes(Number(error.status)) ||
                    diagnostics.phase === "demo_session" ||
                    diagnostics.serverErrorCategory === "auth_or_session_rejected") {
                    error.freedomDiagnosticSid = sid;
                }
                error.diagnostics = result;
                reject(error);
            } else {
                resolve(result);
            }
        };
        timeoutId = setTimeout(() => {
            diagnostics.phase = diagnostics.connectionOpened
                ? collectWindowMs > 0 && diagnostics.eventReceived ? "collection_complete" : "event_timeout"
                : "handshake_timeout";
            if (!diagnostics.connectionOpened) abortController.abort();
            finish(null);
        }, 8000);

        const url = new URL("https://wss.tradernet.com/");
        url.searchParams.set("SID", sid);
        fetch(url.toString(), {
            headers: { Upgrade: "websocket" },
            signal: abortController.signal
        }).then(response => {
            if (settled) {
                try { response.webSocket?.close(1000, "Diagnostic already finished"); } catch { /* ignore close races */ }
                return;
            }
            diagnostics.handshakeResponseReceived = true;
            diagnostics.handshakeStatus = Number.isFinite(Number(response.status)) ? Number(response.status) : null;
            socket = response.webSocket || null;
            if (!socket) {
                const status = diagnostics.handshakeStatus;
                const error = new Error(status
                    ? "TradeNet rejected the WebSocket upgrade (HTTP " + status + ")."
                    : "TradeNet did not accept the WebSocket upgrade.");
                error.status = status === 401 || status === 403 ? status : 502;
                diagnostics.phase = "handshake_rejected";
                finish(error);
                return;
            }
            try {
                socket.addEventListener("message", event => {
                    if (settled) return;
                    diagnostics.messageCount += 1;
                    let packet;
                    try {
                        packet = JSON.parse(String(event?.data || ""));
                    } catch {
                        diagnostics.parseErrorCount += 1;
                        return;
                    }
                    if (!Array.isArray(packet) || typeof packet[0] !== "string") return;
                    const name = packet[0];
                    if (/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(name)) {
                        diagnostics.eventCounts[name] = (diagnostics.eventCounts[name] || 0) + 1;
                    }
                    if (name === "userData") {
                        const userData = packet[1];
                        diagnostics.userDataReceived = true;
                        diagnostics.isDemo = typeof userData?.isDemo === "boolean" ? userData.isDemo : null;
                        const mode = String(userData?.mode || "").trim().toLowerCase();
                        diagnostics.sessionMode = ["prod", "demo", "test", "paper", "beta"].includes(mode) ? mode : "unknown";
                        if (diagnostics.isDemo === true || userData?.real === false ||
                            ["demo", "test", "paper", "beta"].includes(diagnostics.sessionMode)) {
                            diagnostics.phase = "demo_session";
                            const error = new Error("TradeNet authenticated a demo or non-production session.");
                            error.status = 403;
                            finish(error);
                            return;
                        }
                    } else if (name === responseEventName) {
                        diagnostics.eventReceived = true;
                        eventPayload = includePayload ? packet[1] : null;
                        if (typeof onPayload !== "function") {
                            eventSummary = summarizeFreedomStreamEvent(eventName, packet[1]);
                        }
                        if (typeof onPayload === "function") {
                            try {
                                if (onPayload(packet[1]) === false) {
                                    throw new Error("TradeNet sent more Market Depth data than this snapshot can safely process.");
                                }
                            } catch (error) {
                                diagnostics.phase = "payload_processing_failed";
                                const payloadError = error instanceof Error
                                    ? error
                                    : new Error("TradeNet stream payload could not be processed.");
                                if (!Number.isFinite(Number(payloadError.status))) payloadError.status = 502;
                                finish(payloadError);
                                return;
                            }
                        }
                    } else if (name === "error") {
                        const text = typeof packet[1] === "string" ? packet[1] : "";
                        diagnostics.serverErrorCategory = /sid|session|auth|login|unauthori[sz]ed|expired/i.test(text)
                            ? "auth_or_session_rejected" : "upstream_error";
                        diagnostics.phase = "server_error";
                        const error = new Error(diagnostics.serverErrorCategory === "auth_or_session_rejected"
                            ? "TradeNet rejected the authenticated session."
                            : "TradeNet returned a WebSocket error.");
                        error.status = diagnostics.serverErrorCategory === "auth_or_session_rejected" ? 401 : 502;
                        finish(error);
                        return;
                    }
                    if (diagnostics.userDataReceived && diagnostics.eventReceived) {
                        diagnostics.phase = collectWindowMs > 0 ? "collecting_depth_updates" : "event_received";
                        if (collectWindowMs <= 0) finish(null);
                    }
                });
                socket.addEventListener("error", () => {
                    diagnostics.socketErrorObserved = true;
                    if (!settled) diagnostics.phase = "websocket_error";
                });
                socket.addEventListener("close", event => {
                    if (settled) return;
                    diagnostics.closeCode = Number.isFinite(Number(event?.code)) ? Number(event.code) : null;
                    diagnostics.phase = "connection_closed";
                    finish(null);
                });
                socket.accept();
                diagnostics.connectionOpened = true;
                diagnostics.phase = "subscribing_" + subscriptionEventName;
                socket.send(JSON.stringify(subscriptionData === undefined
                    ? [subscriptionEventName]
                    : [subscriptionEventName, subscriptionData]));
                diagnostics.subscriptionSent = true;
                diagnostics.phase = "awaiting_events";
                if (collectWindowMs > 0) {
                    clearTimeout(timeoutId);
                    collectionStartedAt = Date.now();
                    timeoutId = setTimeout(() => {
                        diagnostics.phase = diagnostics.eventReceived ? "collection_complete" : "event_timeout";
                        finish(null);
                    }, collectWindowMs);
                }
            } catch {
                const error = new Error("TradeNet WebSocket opened, but the " + eventName + " subscription could not be sent.");
                error.status = 502;
                diagnostics.phase = "subscription_send_failed";
                finish(error);
            }
        }).catch(() => {
            if (settled) return;
            diagnostics.phase = abortController.signal.aborted ? "handshake_timeout" : "websocket_handshake_failed";
            const error = new Error(abortController.signal.aborted
                ? "TradeNet WebSocket handshake timed out."
                : "TradeNet WebSocket handshake failed before a connection was opened.");
            error.status = abortController.signal.aborted ? 504 : 502;
            finish(error);
        });
    });
}

function sanitizeFreedomStreamQuote(payload, requestedSymbol) {
    const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
    const identifierKeys = ["c", "symbol", "ticker", "code", "i", "instr", "instrument"];
    let rows = Array.isArray(payload?.q) ? payload.q
        : Array.isArray(payload) ? payload : [];
    if (rows.length === 0 && isRecord(payload)) {
        // The production raw q event can be a single quote object rather
        // than the Socket.IO { q: [...] } wrapper used in older examples.
        if (identifierKeys.some(key => typeof payload[key] === "string")) {
            rows = [payload];
        } else {
            const values = Object.values(payload);
            if (values.length > 0 && values.every(isRecord)) rows = values;
        }
    }
    const target = String(requestedSymbol || "").trim().toUpperCase();
    const quote = rows.find(row => {
        const identifier = identifierKeys.find(key => typeof row?.[key] === "string");
        return identifier && String(row[identifier]).trim().toUpperCase() === target;
    });
    if (!quote) {
        throw new Error("TradeNet quote stream did not return the requested symbol.");
    }
    // UTCOffset and acc_srv_tm are public quote timing metadata; pass them through
    // only when present so clients can assess timestamps without guessing a zone.
    const allowedFields = new Set([
        "c", "n", "mrg", "ltr", "kind", "type", "name", "name2", "bbp", "bbc",
        "bbs", "bbf", "bap", "bac", "bas", "baf", "pp", "op", "ltp", "lts",
        "ltt", "chg", "pcp", "ltc", "mintp", "maxtp", "vol", "vlt", "trades",
        "min_step", "step_price", "p5", "chg5", "p22", "chg22", "p110",
        "chg110", "p220", "chg220", "x_curr", "x_lot", "x_istrade", "UTCOffset", "acc_srv_tm"
    ]);
    const sanitized = {};
    for (const [key, value] of Object.entries(quote)) {
        if (!allowedFields.has(key)) continue;
        if (typeof value === "string") sanitized[key] = value.slice(0, 160);
        else if (typeof value === "number" && Number.isFinite(value)) sanitized[key] = value;
        else if (typeof value === "boolean" || value === null) sanitized[key] = value;
    }
    if (typeof sanitized.ltp !== "number" && !(typeof sanitized.ltp === "string" && Number.isFinite(Number(sanitized.ltp)))) {
        throw new Error("TradeNet quote stream returned no valid last-trade price.");
    }
    return sanitized;
}

export function sanitizeFreedomPositions(response) {
    // A portfolio snapshot is a single atomic account+positions envelope.
    // Missing one array is not an empty array: reject it so callers retain the
    // last known-good snapshot rather than accidentally clearing exposure.
    const candidates = [
        response?.data?.result?.ps,
        response?.result?.ps,
        response?.data?.ps,
        response?.ps,
        response?.data?.result,
        response?.result
    ];
    const ps = candidates.find(value => value && typeof value === "object"
        && Array.isArray(value.acc) && Array.isArray(value.pos));
    const loaded = ps?.loaded === true || ps?.loaded === 1 || ps?.loaded === "1" || ps?.loaded === "true";
    if (!ps || (ps.loaded !== undefined && ps.loaded !== null && !loaded)) {
        throw new Error("TradeNet returned an invalid or unloaded portfolio snapshot.");
    }

    const numberOrNull = value => {
        if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    };
    const usdRows = rows => rows.filter(row =>
        row && typeof row === "object" && !Array.isArray(row) &&
        String(row.curr ?? row.base_currency ?? "").toUpperCase() === "USD"
    );

    const acc = usdRows(ps.acc).map(row => {
        const amount = numberOrNull(row.s);
        if (amount === null) {
            throw new Error("TradeNet returned a USD account row without a valid balance amount.");
        }
        return {
            curr: "USD",
            s: amount,
            currval: numberOrNull(row.currval),
            forecast_in: numberOrNull(row.forecast_in),
            forecast_out: numberOrNull(row.forecast_out),
            t2_in: numberOrNull(row.t2_in),
            t2_out: numberOrNull(row.t2_out)
        };
    });

    const pos = usdRows(ps.pos).map(row => {
        const quantity = numberOrNull(row.q);
        if (quantity === null) {
            throw new Error("TradeNet returned a USD position without a valid signed quantity.");
        }
        const ticker = String(row.i ?? row.base_contract_code ?? "").trim();
        if (!ticker) {
            throw new Error("TradeNet returned a USD position without an instrument ticker.");
        }
        const instrumentId = row.instr_id === undefined || row.instr_id === null
            ? null
            : String(row.instr_id).slice(0, 120);
        const issueNumber = row.issue_nb === undefined || row.issue_nb === null
            ? null
            : String(row.issue_nb).slice(0, 120);
        const type = typeof row.t === "string" || typeof row.t === "number" ? row.t : null;
        const kind = typeof row.k === "string" || typeof row.k === "number" ? row.k : null;
        return {
            i: ticker.slice(0, 40),
            name: String(row.name ?? row.name2 ?? row.i ?? "Unknown instrument").slice(0, 160),
            q: quantity,
            curr: "USD",
            mkt_price: numberOrNull(row.mkt_price),
            market_value: numberOrNull(row.market_value),
            bal_price_a: numberOrNull(row.bal_price_a),
            profit_close: numberOrNull(row.profit_close),
            acc_pos_id: numberOrNull(row.acc_pos_id),
            instr_id: instrumentId,
            issue_nb: issueNumber,
            t: type,
            k: kind,
            go: numberOrNull(row.go),
            vm: numberOrNull(row.vm)
        };
    });

    return {
        data: {
            result: {
                ps: { loaded: true, acc, pos }
            }
        }
    };
}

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
        const tenantStatePathForMethod = /^\/api\/tenants\/[A-Za-z0-9_-]{8,80}\/workspaces\/[A-Za-z0-9_-]{8,80}\/portfolios\/[A-Za-z0-9_-]{8,80}\/state$/.test(incomingUrl.pathname);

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



        // Public, read-only deployment probe. It intentionally runs before
        // account authentication and exposes only service identity and the
        // commit SHA injected by the main-only deployment workflow.
        if (incomingUrl.pathname === "/health") {
            if (request.method !== "GET") {
                return jsonError("Health endpoint only supports GET.", 405, corsHeaders);
            }
            const deploymentSha = typeof env?.DEPLOYMENT_SHA === "string" &&
                /^[0-9a-f]{40}$/i.test(env.DEPLOYMENT_SHA)
                ? env.DEPLOYMENT_SHA
                : null;
            const headers = new Headers();
            for (const [name, value] of Object.entries(corsHeaders)) {
                if (typeof value === "string") headers.set(name, value);
            }
            headers.set("Content-Type", "application/json");
            headers.set("Cache-Control", "no-store");
            return new Response(JSON.stringify({
                ok: true,
                service: "trading-proxy",
                deploymentSha
            }), { status: 200, headers });
        }

        // Browser WebSocket constructors cannot set Authorization headers. The
        // one-use ticket was minted by an authenticated request and is consumed
        // by the Durable Object before it accepts this persistent socket.
        if (incomingUrl.searchParams.get("action") === "freedom-quote-socket") {
            if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
                return jsonError("A WebSocket upgrade is required.", 426, corsHeaders);
            }
            const ticket = incomingUrl.searchParams.get("ticket") || "";
            if (!/^[a-f0-9]{64}$/i.test(ticket)) {
                return jsonError("A valid one-use quote stream ticket is required.", 401, corsHeaders);
            }
            if (!env.PORTFOLIO_STATE_DO) return jsonError("PORTFOLIO_STATE_DO binding is missing.", 500, corsHeaders);
            try {
                const streamStub = getPortfolioStateStub(env);
                const socketUrl = new URL("https://portfolio-state.internal/internal/freedom-quote-stream-socket");
                socketUrl.searchParams.set("ticket", ticket);
                const response = await streamStub.fetch(new Request(socketUrl.toString(), {
                    method: "GET",
                    headers: { Upgrade: "websocket" }
                }));
                if (response.status === 101 && response.webSocket) return response;
                const responseHeaders = new Headers(response.headers);
                Object.entries(corsHeaders).forEach(([name, value]) => responseHeaders.set(name, value));
                return new Response(response.body, {
                    status: response.status,
                    statusText: response.statusText,
                    headers: responseHeaders
                });
            } catch (error) {
                logServerDiagnostic("error", "tradenet_quote_stream_failed", error);
                return jsonError("Could not establish the TradeNet quote socket.", 502, corsHeaders);
            }
        }


        if (incomingUrl.searchParams.get("action") === "freedom-account-socket") {
            if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
                return jsonError("A WebSocket upgrade is required.", 426, corsHeaders);
            }
            const ticket = incomingUrl.searchParams.get("ticket") || "";
            if (!/^[a-f0-9]{64}$/i.test(ticket)) {
                return jsonError("A valid one-use account stream ticket is required.", 401, corsHeaders);
            }
            if (!env.PORTFOLIO_STATE_DO) return jsonError("PORTFOLIO_STATE_DO binding is missing.", 500, corsHeaders);
            try {
                const streamStub = getPortfolioStateStub(env);
                const socketUrl = new URL("https://portfolio-state.internal/internal/freedom-account-stream-socket");
                socketUrl.searchParams.set("ticket", ticket);
                const response = await streamStub.fetch(new Request(socketUrl.toString(), {
                    method: "GET",
                    headers: { Upgrade: "websocket" }
                }));
                if (response.status === 101 && response.webSocket) return response;
                const responseHeaders = new Headers(response.headers);
                Object.entries(corsHeaders).forEach(([name, value]) => responseHeaders.set(name, value));
                return new Response(response.body, {
                    status: response.status,
                    statusText: response.statusText,
                    headers: responseHeaders
                });
            } catch (error) {
                logServerDiagnostic("error", "tradenet_account_stream_failed", error);
                return jsonError("Could not establish the TradeNet account socket.", 502, corsHeaders);
            }
        }

        if (incomingUrl.searchParams.get("action") === "freedom-market-depth-socket") {
            if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
                return jsonError("A WebSocket upgrade is required.", 426, corsHeaders);
            }
            const ticket = incomingUrl.searchParams.get("ticket") || "";
            if (!/^[a-f0-9]{64}$/i.test(ticket)) {
                return jsonError("A valid Market Depth stream ticket is required.", 401, corsHeaders);
            }
            if (!env.PORTFOLIO_STATE_DO) return jsonError("PORTFOLIO_STATE_DO binding is missing.", 500, corsHeaders);
            try {
                const streamStub = getPortfolioStateStub(env);
                const socketUrl = new URL("https://portfolio-state.internal/internal/freedom-market-depth-stream-socket");
                socketUrl.searchParams.set("ticket", ticket);
                const response = await streamStub.fetch(new Request(socketUrl.toString(), {
                    method: "GET",
                    headers: { Upgrade: "websocket" }
                }));
                if (response.status === 101 && response.webSocket) return response;
                const responseHeaders = new Headers(response.headers);
                Object.entries(corsHeaders).forEach(([name, value]) => responseHeaders.set(name, value));
                return new Response(response.body, {
                    status: response.status,
                    statusText: response.statusText,
                    headers: responseHeaders
                });
            } catch (error) {
                logServerDiagnostic("error", "tradenet_market_depth_stream_failed", error);
                return jsonError("Could not establish the TradeNet Market Depth socket.", 502, corsHeaders);
            }
        }


        if (incomingUrl.pathname.startsWith("/api/auth/")) {
            if (request.method !== "OPTIONS" && AUTH_EDGE_RATE_LIMITED_PATHS.has(incomingUrl.pathname)) {
                const rateLimitResponse = await enforceAuthEdgeRateLimit(
                    request,
                    env,
                    incomingUrl.pathname,
                    corsHeaders
                );
                if (rateLimitResponse) return rateLimitResponse;
            }

            if (!env.PORTFOLIO_STATE_DO) return jsonError("PORTFOLIO_STATE_DO binding is missing.", 500, corsHeaders);
            const authStub = getPortfolioStateStub(env);
            if (["/api/auth/verify", "/api/auth/me", "/api/auth/cloud-key"].includes(incomingUrl.pathname) && (env.GUEST_ACCOUNT_RATE_LIMITER || env.PROXY_RATE_LIMITER_REQUIRED === "true")) {
                const principal = await resolveAuthPrincipal(authStub, request);
                if (principal?.role === "guest") {
                    const guestLimit = await enforceAccountRateLimit(
                        request, env, incomingUrl.pathname.slice("/api/auth/".length), "guest", principal.id, corsHeaders
                    );
                    if (guestLimit) return guestLimit;
                }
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
                try { payload = JSON.parse(rawBody); } catch { return jsonError("Invalid JSON request body.", 400, corsHeaders); }
                if (!payload || typeof payload !== "object" || Array.isArray(payload)) return jsonError("Invalid JSON request body.", 400, corsHeaders);
                const headers = new Headers(request.headers);
                headers.delete("Content-Length");
                if (incomingUrl.pathname === "/api/auth/bootstrap") {
                    if (!env.GATEWAY_SECRET ||
                        !(await constantTimeSecretEquals(payload.bootstrapSecret, env.GATEWAY_SECRET))) {
                        return jsonError("Initial setup requires the configured Gateway Secret.", 401, corsHeaders);
                    }
                    delete payload.bootstrapSecret;
                    const workspaceKeyBytes = crypto.getRandomValues(new Uint8Array(32));
                    const workspaceEncryptionKey = Array.from(
                        workspaceKeyBytes,
                        (byte) => byte.toString(16).padStart(2, "0")
                    ).join("");
                    headers.set("X-Bootstrap-Authorized", "true");
                    headers.set("X-Workspace-Encryption-Key", workspaceEncryptionKey);
                }
                headers.set("Content-Type", "application/json");
                forwardedRequest = new Request(request.url, { method: "POST", headers, body: JSON.stringify(payload) });
            }
            let authResponse;
            try {
                authResponse = await authStub.fetch(forwardedRequest);
            } catch (error) {
                // Preserve CORS headers so the browser can display a useful
                // JSON failure instead of masking the Durable Object error.
                logServerDiagnostic("error", "account_durable_object_request_failed", error);
                return jsonError("Account service unavailable. Check the Cloudflare Worker logs.", 503, corsHeaders);
            }
            const authHeaders = new Headers(authResponse.headers);
            Object.entries(corsHeaders).forEach(([name, value]) => authHeaders.set(name, value));
            return new Response(authResponse.body, { status: authResponse.status, statusText: authResponse.statusText, headers: authHeaders });
        }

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

        // QA identities are intentionally not portfolio owners. Only explicitly
        // public, read-only market-data GET actions may cross the Worker boundary.
        // The browser client does not yet expose a QA workspace or sign-in flow.
        if (accountRole === "qa" && (
            request.method !== "GET" ||
            pathname !== "/" ||
            !QA_PUBLIC_MARKET_ACTIONS.has(action)
        )) {
            return jsonError("QA accounts are restricted to public, read-only market data.", 403, corsHeaders);
        }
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
        const tenantDirectoryPath = pathname === "/api/tenants" || pathname.startsWith("/api/tenants/");
        const tenantStateRoutePath = /^\/api\/tenants\/[A-Za-z0-9_-]{8,80}\/workspaces\/[A-Za-z0-9_-]{8,80}\/portfolios\/[A-Za-z0-9_-]{8,80}\/state$/.test(pathname);
        // Keep the tenant route allowlist exact; the Durable Object rechecks the same contract and fails closed.
        const tenantMembershipRoute = /^\/api\/tenants\/[A-Za-z0-9_-]{8,80}\/memberships(?:\/revoke)?$/.test(pathname);
        const tenantKeyProvisionRoute = /^\/api\/tenants\/[A-Za-z0-9_-]{8,80}\/key\/provision$/.test(pathname);
        const tenantDirectoryRoute = pathname === "/api/tenants" || tenantMembershipRoute || tenantKeyProvisionRoute || tenantStateRoutePath;
        const allowedTenantMethods = tenantStateRoutePath ? ["GET", "PUT"] : ["GET", "POST"];
        if (tenantDirectoryPath && !allowedTenantMethods.includes(request.method)) {
            return new Response(JSON.stringify({ error: "Tenant directory route method is not supported." }), {
                status: 405,
                headers: { ...corsHeaders, "Allow": allowedTenantMethods.join(", "), "Cache-Control": "no-store" }
            });
        }
        if (tenantDirectoryPath && !tenantDirectoryRoute) {
            return jsonError("Not found.", 404, corsHeaders);
        }
        if (request.method === "POST" && accountRole !== "admin" && !gatewayAdmin &&
            !tenantDirectoryRoute && !guestYahooDeepDataRead) {
            return jsonError("Guest accounts have read-only access.", 403, corsHeaders);
        }
        if (accountRole === "guest") {
            const sharedDataPath = ["/api/state", "/api/history", "/api/margin-digest", "/api/margin-digest-migration"].includes(pathname);
            const sharedDataAction = [
                "state", "history", "freedom-test", "freedom-positions", "freedom-trades",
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

        if (action && !["state", "history", "news", "gemini", "provider-quote", "provider-history", "market-events", "market-calendar", "stocktwits", "freedom-test", "freedom-positions", "freedom-trades", "freedom-quote", "freedom-news", "freedom-history", "freedom-cashflows", "freedom-orders", "freedom-orders-stream", "freedom-market-depth", "freedom-event-stream", "freedom-portfolio-snapshot", "freedom-quote-stream", "freedom-quote-stream-ticket", "freedom-account-stream-ticket", "freedom-market-depth-stream-ticket", "freedom-market-status", "freedom-fx-rates", "quote"].includes(action)) {
            return jsonError("Unsupported action.", 400, corsHeaders);
        }
        const getOnlyActions = new Set(["news", "provider-quote", "provider-history", "market-events", "market-calendar", "stocktwits", "freedom-test", "freedom-positions", "freedom-trades", "freedom-quote", "freedom-news", "freedom-history", "freedom-cashflows", "freedom-orders", "freedom-orders-stream", "freedom-market-depth", "freedom-event-stream", "freedom-portfolio-snapshot", "freedom-quote-stream", "freedom-quote-stream-ticket", "freedom-account-stream-ticket", "freedom-market-depth-stream-ticket", "freedom-market-status", "freedom-fx-rates", "quote"]);
        if (getOnlyActions.has(action) && request.method !== "GET") {
            return jsonError("This action only supports GET.", 405, corsHeaders);
        }
        if (action !== "gemini" && action !== "state" && pathname !== "/api/state" && pathname !== "/api/history" && symbol && !validSymbolList(symbol)) {
            return jsonError("Invalid symbol list. Use up to 10 ticker symbols with letters, numbers, dots, carets, equals signs, or hyphens.", 400, corsHeaders);
        }


        if (action === "freedom-account-stream-ticket") {
            if (!env.PORTFOLIO_STATE_DO || !accountId || accountRole !== "admin") {
                return jsonError("An administrator portfolio account is required for private account updates.", 403, corsHeaders);
            }
            const sessionUnavailable = await ensureFreedomTradeNetSession(env, corsHeaders);
            if (sessionUnavailable) return sessionUnavailable;
            const streamStub = getPortfolioStateStub(env);
            const ticketResponse = await streamStub.fetch(new Request(
                "https://portfolio-state.internal/internal/freedom-account-stream-ticket",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        accountId,
                        role: "admin",
                        ...(url.searchParams.get("batchProtocolVersion") === "1" ? { batchProtocolVersion: 1 } : {})
                    })
                }
            ));
            const ticketPayload = await ticketResponse.json().catch(() => null);
            if (!ticketResponse.ok || ticketPayload?.ok !== true || typeof ticketPayload.ticket !== "string") {
                return jsonError(ticketPayload?.error || "Could not create an account stream ticket.", ticketResponse.status || 502, corsHeaders);
            }
            return new Response(JSON.stringify({
                ok: true,
                provider: "Freedom TradeNet",
                ticket: ticketPayload.ticket,
                expiresAt: ticketPayload.expiresAt,
                events: ["portfolio", "orders"]
            }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
        }

        if (action === "freedom-market-depth-stream-ticket") {
            if (!env.PORTFOLIO_STATE_DO || !accountId || accountRole !== "admin") {
                return jsonError("An administrator account is required for Market Depth.", 403, corsHeaders);
            }
            const rawSymbol = url.searchParams.get("symbol") || "";
            const normalized = rawSymbol.trim().toUpperCase();
            const requestedSymbol = normalized && !normalized.includes(".") ? `${normalized}.US` : normalized;
            if (!/^[A-Z0-9.^=-]{1,32}$/.test(requestedSymbol)) {
                return jsonError("Provide one valid ticker for Market Depth.", 400, corsHeaders);
            }
            const sessionUnavailable = await ensureFreedomTradeNetSession(env, corsHeaders);
            if (sessionUnavailable) return sessionUnavailable;
            const streamStub = getPortfolioStateStub(env);
            const ticketResponse = await streamStub.fetch(new Request(
                "https://portfolio-state.internal/internal/freedom-market-depth-stream-ticket",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        accountId,
                        role: "admin",
                        symbol: requestedSymbol,
                        ...(url.searchParams.get("batchProtocolVersion") === "1" ? { batchProtocolVersion: 1 } : {})
                    })
                }
            ));
            const ticketPayload = await ticketResponse.json().catch(() => null);
            if (!ticketResponse.ok || ticketPayload?.ok !== true ||
                typeof ticketPayload.ticket !== "string" || typeof ticketPayload.symbol !== "string") {
                return jsonError(ticketPayload?.error || "Could not create a Market Depth stream ticket.", ticketResponse.status || 502, corsHeaders);
            }
            return new Response(JSON.stringify({
                ok: true,
                provider: "Freedom TradeNet",
                ticket: ticketPayload.ticket,
                expiresAt: ticketPayload.expiresAt,
                symbol: ticketPayload.symbol
            }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
        }

        if (action === "freedom-quote-stream-ticket") {
            const rawSymbols = url.searchParams.get("symbols") || "";
            if (!validSymbolList(rawSymbols)) {
                return jsonError("Provide 1–10 valid ticker symbols for the quote stream.", 400, corsHeaders);
            }
            if (!env.PORTFOLIO_STATE_DO || !accountId || !["admin", "guest", "qa"].includes(accountRole)) {
                return jsonError("An authenticated portfolio account is required for the quote stream.", 401, corsHeaders);
            }
            const symbols = [...new Set(rawSymbols.split(",").map(value => {
                const normalized = value.trim().toUpperCase();
                return normalized && !normalized.includes(".") ? normalized + ".US" : normalized;
            }))];
            const sessionUnavailable = await ensureFreedomTradeNetSession(env, corsHeaders);
            if (sessionUnavailable) return sessionUnavailable;
            const streamStub = getPortfolioStateStub(env);
            const ticketResponse = await streamStub.fetch(new Request(
                "https://portfolio-state.internal/internal/freedom-quote-stream-ticket",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        accountId,
                        role: accountRole,
                        symbols,
                        ...(url.searchParams.get("batchProtocolVersion") === "1" ? { batchProtocolVersion: 1 } : {})
                    })
                }
            ));
            const ticketPayload = await ticketResponse.json().catch(() => null);
            if (!ticketResponse.ok || ticketPayload?.ok !== true || typeof ticketPayload.ticket !== "string") {
                return jsonError(ticketPayload?.error || "Could not create a quote stream ticket.", ticketResponse.status || 502, corsHeaders);
            }
            return new Response(JSON.stringify({
                ok: true,
                provider: "Freedom TradeNet",
                ticket: ticketPayload.ticket,
                expiresAt: ticketPayload.expiresAt,
                symbols
            }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
        }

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
            if (action === "freedom-fx-rates") {
                const baseCurrency = (incomingUrl.searchParams.get("baseCurrency") || "").trim().toUpperCase();
                const currencies = (incomingUrl.searchParams.get("currencies") || "")
                    .split(",").map(value => value.trim().toUpperCase());
                const requestedDate = incomingUrl.searchParams.get("date") || "";
                const sourceParam = incomingUrl.searchParams.get("source");
                const requestedSource = sourceParam === null ? null : sourceParam.trim().toUpperCase();
                if (!/^[A-Z]{3}$/.test(baseCurrency) ||
                    currencies.length < 1 || currencies.length > 20 ||
                    currencies.some(currency => !/^[A-Z]{3}$/.test(currency) || currency === baseCurrency) ||
                    new Set(currencies).size !== currencies.length ||
                    !isValidDateOnly(requestedDate) ||
                    (requestedSource !== null && !/^[A-Z0-9_-]{1,24}$/.test(requestedSource))) {
                    return jsonError("Provide a valid base currency, 1–20 distinct quote currencies, an exact YYYY-MM-DD date, and a supported optional source code.", 400, corsHeaders);
                }
                if (!env.FREEDOM_PUBLIC_KEY || !env.FREEDOM_PRIVATE_KEY) {
                    return jsonError("Freedom market-data credentials are not configured in the Worker.", 503, corsHeaders);
                }
                if (!env.PORTFOLIO_STATE_DO) {
                    return jsonError("The shared historical FX rate limiter is unavailable.", 503, corsHeaders);
                }

                const requestContract = {
                    baseCurrency,
                    currencies,
                    requestedDate,
                    source: requestedSource
                };
                const requestDigest = await crypto.subtle.digest(
                    "SHA-256",
                    new TextEncoder().encode(JSON.stringify(requestContract))
                );
                const cacheKey = Array.from(new Uint8Array(requestDigest))
                    .map(byte => byte.toString(16).padStart(2, "0")).join("");
                const fxStub = getPortfolioStateStub(env);
                let prepareResponse;
                try {
                    prepareResponse = await fxStub.fetch(new Request(
                        "https://portfolio-state.internal/internal/historical-fx-cache",
                        {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ mode: "prepare", key: cacheKey })
                        }
                    ));
                } catch (error) {
                    logServerDiagnostic("error", "historical_fx_cache_reservation_failed", error);
                    return jsonError("Historical FX rate protection is temporarily unavailable.", 503, corsHeaders);
                }
                const prepared = await prepareResponse.json().catch(() => null);
                if (!prepareResponse.ok || !prepared || typeof prepared.status !== "string") {
                    return jsonError("Historical FX rate protection is temporarily unavailable.", 503, corsHeaders);
                }
                if (prepared.status === "cached" && prepared.value) {
                    return new Response(JSON.stringify({
                        ok: true, provider: "Freedom TradeNet", cached: true, data: prepared.value
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                }
                if (prepared.status === "limited") {
                    const retryAfter = Number.isSafeInteger(prepared.retryAfterSeconds)
                        ? Math.max(1, prepared.retryAfterSeconds)
                        : 60;
                    return jsonError("TradeNet's historical FX request limit has been reached. Retry after the indicated interval.", 429, {
                        ...corsHeaders,
                        "Cache-Control": "no-store",
                        "Retry-After": String(retryAfter)
                    });
                }
                if (prepared.status !== "reserved") {
                    return jsonError("Historical FX rate protection returned an invalid reservation.", 503, corsHeaders);
                }

                try {
                    const params = {
                        base_currency: baseCurrency,
                        currencies,
                        date: requestedDate,
                        ...(requestedSource ? { source: requestedSource } : {})
                    };
                    const upstream = await requestTradeNet(env, "getCrossRatesForDate", params);
                    const data = normalizeTradeNetHistoricalFxResponse(upstream, requestContract, Date.now());
                    if (!data) {
                        return jsonError("TradeNet returned an unsupported historical FX response.", 502, corsHeaders);
                    }
                    const ttlMs = data.quality === "complete" ? 3_600_000 : data.quality === "unavailable" ? 180_000 : 60_000;
                    try {
                        const cacheResponse = await fxStub.fetch(new Request(
                            "https://portfolio-state.internal/internal/historical-fx-cache",
                            {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ mode: "store", key: cacheKey, value: data, ttlMs })
                            }
                        ));
                        if (!cacheResponse.ok) {
                            logServerDiagnostic("warn", "historical_fx_cache_store_failed", new Error("Durable FX cache write failed."));
                        }
                    } catch (error) {
                        // Reservation already consumed the upstream quota; returning
                        // this validated response is safe even if caching failed.
                        logServerDiagnostic("warn", "historical_fx_cache_store_failed", error);
                    }
                    return new Response(JSON.stringify({
                        ok: true, provider: "Freedom TradeNet", cached: false, data
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                } catch (error) {
                    const status = Number(error?.status);
                    const safeStatus = status === 401 || status === 403 || status === 429 ? status : 502;
                    return jsonError(
                        error instanceof Error ? error.message : "TradeNet historical FX request failed.",
                        safeStatus,
                        { ...corsHeaders, "Cache-Control": "no-store" }
                    );
                }
            }

            // Read-only Freedom TradeNet connectivity probe. Never accepts a command from the client.
            if (action === "freedom-test") {
                if (request.method !== "GET") {
                    return jsonError("Freedom test only supports GET.", 405, corsHeaders);
                }
                await requestTradeNet(env);
                // Never expose account positions or balances in a connectivity probe.
                return new Response(JSON.stringify({
                    ok: true,
                    provider: "Freedom TradeNet",
                    message: "Authenticated read-only request succeeded."
                }), { headers: corsHeaders });
            }

            // Authenticated read-only TradeNet WebSocket orders snapshot.
            // The response includes sanitized normalized order rows plus preview metadata; the SID and raw payload never leave the Worker.
            if (action === "freedom-orders-stream") {
                if (request.method !== "GET") {
                    return jsonError("Freedom orders stream diagnostic only supports GET.", 405, corsHeaders);
                }
                try {
                    const result = await diagnoseFreedomOrdersStream(env);
                    const { ordersSnapshot, tradesSnapshot, ...diagnostics } = result;
                    const eventsConfirmed = diagnostics.connectionOpened &&
                        diagnostics.userDataReceived && diagnostics.ordersEventReceived;
                    return new Response(JSON.stringify({
                        ok: eventsConfirmed,
                        provider: "Freedom TradeNet",
                        message: eventsConfirmed
                            ? "Authenticated orders snapshot delivered by the TradeNet WebSocket."
                            : "WebSocket snapshot completed; inspect the event flags and phase.",
                        diagnostics,
                        ...(eventsConfirmed ? { data: { orders: ordersSnapshot, trades: tradesSnapshot } } : {})
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                } catch (error) {
                    if (error?.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, error.freedomDiagnosticSid);
                    }
                    const status = Number(error?.status);
                    return new Response(JSON.stringify({
                        ok: false,
                        error: error instanceof Error ? error.message : "TradeNet orders stream diagnostic failed.",
                        diagnostics: error?.diagnostics || null
                    }), {
                        status: 200,
                        headers: { ...corsHeaders, "Cache-Control": "no-store" }
                    });
                }
            }

            // Authenticated, read-only diagnostics for allowlisted TradeNet event subscriptions.
            if (action === "freedom-event-stream") {
                const eventName = incomingUrl.searchParams.get("event") || "";
                let subscriptionData;
                let requestedSymbol;
                if (eventName === "b") {
                    const rawSymbol = incomingUrl.searchParams.get("symbol") || "";
                    if (!rawSymbol || rawSymbol.includes(",")) {
                        return jsonError("Provide exactly one symbol to test TradeNet market depth.", 400, corsHeaders);
                    }
                    const normalized = rawSymbol.trim().toUpperCase();
                    requestedSymbol = normalized.includes(".") ? normalized : normalized + ".US";
                    if (!/^[A-Z0-9.^=-]{1,32}$/.test(requestedSymbol)) {
                        return jsonError("Provide one valid TradeNet ticker symbol for market depth.", 400, corsHeaders);
                    }
                    subscriptionData = [requestedSymbol];
                } else if (!["portfolio", "markets"].includes(eventName)) {
                    return jsonError("Unsupported TradeNet stream event. Allowed events: portfolio, markets, b.", 400, corsHeaders);
                }
                try {
                    const result = await diagnoseFreedomEventStream(env, eventName, false, subscriptionData);
                    const eventsConfirmed = result.connectionOpened &&
                        result.userDataReceived && result.eventReceived &&
                        result.isDemo !== true && result.sessionMode === "prod";
                    return new Response(JSON.stringify({
                        ok: eventsConfirmed,
                        provider: "Freedom TradeNet",
                        event: eventName,
                        ...(requestedSymbol ? { symbol: requestedSymbol } : {}),
                        message: eventsConfirmed
                            ? eventName === "markets"
                                ? "Authenticated market status and schedule received; public fields only."
                                : eventName === "b"
                                    ? "Authenticated market depth event received; field names and types only."
                                    : "Authenticated portfolio event received; schema summary only."
                            : "TradeNet event diagnostic completed; inspect the event flags and phase.",
                        data: result.eventSummary,
                        diagnostics: Object.fromEntries(Object.entries(result).filter(([key]) => key !== "eventSummary"))
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                } catch (error) {
                    if (error?.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, error.freedomDiagnosticSid);
                    }
                    return new Response(JSON.stringify({
                        ok: false,
                        event: eventName,
                        error: error instanceof Error ? error.message : "TradeNet event diagnostic failed.",
                        diagnostics: error?.diagnostics || null
                    }), { status: 200, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                }
            }

            if (action === "freedom-market-depth") {
                if (accountRole !== "admin") {
                    return jsonError("Market Depth is available to administrator accounts only.", 403, corsHeaders);
                }
                const rawSymbol = incomingUrl.searchParams.get("symbol") || "";
                if (!rawSymbol || rawSymbol.includes(",")) {
                    return jsonError("Provide exactly one symbol for Market Depth.", 400, corsHeaders);
                }
                const normalized = rawSymbol.trim().toUpperCase();
                const requestedSymbol = normalized.includes(".") ? normalized : normalized + ".US";
                if (!/^[A-Z0-9.^=-]{1,32}$/.test(requestedSymbol)) {
                    return jsonError("Provide one valid TradeNet ticker symbol for Market Depth.", 400, corsHeaders);
                }

                try {
                    const depthUpdates = [];
                    let depthUpdateRowCount = 0;
                    const result = await diagnoseFreedomEventStream(
                        env,
                        "b",
                        false,
                        [requestedSymbol],
                        payload => {
                            if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
                                depthUpdates.push(payload);
                                return depthUpdates.length <= 10000;
                            }
                            const sourceRows = field => Array.isArray(payload[field])
                                ? payload[field]
                                : field === "del" && Number.isSafeInteger(payload[field])
                                    ? [payload[field]]
                                    : payload[field] !== null && typeof payload[field] === "object"
                                        ? [payload[field]]
                                        : [];
                            const rowCount = ["ins", "upd", "del"].reduce(
                                (total, field) => total + sourceRows(field).length,
                                0
                            );
                            if (depthUpdates.length >= 10000 || rowCount > 1000 ||
                                depthUpdateRowCount + rowCount > 10000) {
                                return false;
                            }
                            depthUpdateRowCount += rowCount;
                            const safeUpdate = {
                                ...(typeof payload.i === "string" ? { i: payload.i } : {}),
                                ...(Number.isSafeInteger(payload.n) ? { n: payload.n } : {}),
                                ...(Number.isSafeInteger(payload.cnt) ? { cnt: payload.cnt } : {}),
                                ...(Number.isFinite(payload.min_step) ? { min_step: payload.min_step } : {}),
                                ...(Number.isFinite(payload.step_price) ? { step_price: payload.step_price } : {})
                            };
                            for (const field of ["ins", "upd", "del"]) {
                                const fieldRows = sourceRows(field);
                                if (fieldRows.length) {
                                    safeUpdate[field] = fieldRows.map(row =>
                                        field === "del" && Number.isSafeInteger(row) && row >= 0
                                            ? row
                                            : row !== null && typeof row === "object"
                                                ? { k: row.k, p: row.p, q: row.q, s: row.s }
                                                : null
                                    );
                                }
                            }
                            depthUpdates.push(safeUpdate);
                            return true;
                        },
                        8000
                    );
                    const eventsConfirmed = result.connectionOpened &&
                        result.userDataReceived && result.eventReceived &&
                        result.isDemo !== true && result.sessionMode === "prod";
                    if (!eventsConfirmed) {
                        return new Response(JSON.stringify({
                            ok: false,
                            provider: "Freedom TradeNet",
                            symbol: requestedSymbol,
                            error: "Authenticated TradeNet Market Depth snapshot was not received.",
                            diagnostics: Object.fromEntries(Object.entries(result)
                                .filter(([key]) => !["eventSummary", "eventPayload"].includes(key)))
                        }), { status: 502, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                    }

                    const depth = sanitizeFreedomMarketDepth(depthUpdates, requestedSymbol, result.collectionDurationMs);
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        source: "authenticated_websocket_snapshot",
                        symbol: requestedSymbol,
                        updatedAt: Date.now(),
                        data: depth
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                } catch (error) {
                    if (error?.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, error.freedomDiagnosticSid);
                    }
                    const upstreamStatus = Number(error?.status);
                    const status = [401, 403, 429, 503].includes(upstreamStatus) ? upstreamStatus : 502;
                    return new Response(JSON.stringify({
                        ok: false,
                        provider: "Freedom TradeNet",
                        symbol: requestedSymbol,
                        error: error instanceof Error ? error.message : "TradeNet Market Depth snapshot failed."
                    }), { status, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                }
            }

            // Compact public US-equities status for admin and guest workspaces.
            // Raw market rows, schedules, account data, and diagnostics stay server-side.
            if (action === "freedom-market-status") {
                try {
                    const result = await diagnoseFreedomEventStream(env, "markets");
                    const eventsConfirmed = result.connectionOpened &&
                        result.userDataReceived && result.eventReceived &&
                        result.isDemo !== true && result.sessionMode === "prod";
                    const marketStatus = eventsConfirmed
                        ? selectFreedomUsMarketStatus(result.eventSummary)
                        : null;
                    if (!marketStatus) {
                        return new Response(JSON.stringify({
                            ok: false,
                            error: "US equity market status is temporarily unavailable."
                        }), { status: 502, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                    }
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        marketStatus,
                        updatedAt: Date.now()
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                } catch (error) {
                    if (error?.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, error.freedomDiagnosticSid);
                    }
                    const upstreamStatus = Number(error?.status);
                    const status = [401, 403, 423, 429, 503].includes(upstreamStatus) ? upstreamStatus : 502;
                    const headers = new Headers(corsHeaders);
                    headers.set("Cache-Control", "no-store");
                    const retryAfterSeconds = Number(error?.diagnostics?.retryAfterSeconds);
                    if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
                        headers.set("Retry-After", String(retryAfterSeconds));
                    }
                    const upstreamMessage = error instanceof Error ? error.message : "";
                    const message = [401, 403, 423, 429, 503].includes(status) && upstreamMessage
                        ? upstreamMessage
                        : "US equity market status is temporarily unavailable.";
                    return new Response(JSON.stringify({
                        ok: false,
                        error: message,
                        ...(error?.diagnostics?.phase ? {
                            diagnostics: {
                                phase: error.diagnostics.phase,
                                ...(Number.isSafeInteger(retryAfterSeconds) ? { retryAfterSeconds } : {})
                            }
                        } : {})
                    }), { status, headers });
                }
            }

            // Admin-only sanitized, fully-loaded portfolio event snapshot for read-only REST reconciliation.
            if (action === "freedom-portfolio-snapshot") {
                try {
                    const result = await diagnoseFreedomEventStream(env, "portfolio", true);
                    const eventsConfirmed = result.connectionOpened &&
                        result.userDataReceived && result.eventReceived &&
                        result.isDemo !== true && result.sessionMode === "prod";
                    if (!eventsConfirmed) {
                        return new Response(JSON.stringify({
                            ok: false,
                            error: "TradeNet portfolio WebSocket snapshot was not confirmed.",
                            diagnostics: Object.fromEntries(Object.entries(result).filter(([key]) => !["eventSummary", "eventPayload"].includes(key)))
                        }), { status: 502, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                    }
                    const portfolioPayload = result.eventPayload?.portfolio ?? result.eventPayload?.ps ?? result.eventPayload;
                    if (!portfolioPayload || portfolioPayload.loaded !== true ||
                        !Array.isArray(portfolioPayload.acc) || !Array.isArray(portfolioPayload.pos)) {
                        throw new Error("TradeNet portfolio WebSocket snapshot is not fully loaded.");
                    }
                    const sanitized = sanitizeFreedomPositions({ data: { result: { ps: portfolioPayload } } });
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        source: "authenticated_websocket",
                        data: sanitized.data,
                        diagnostics: {
                            phase: result.phase,
                            handshakeStatus: result.handshakeStatus,
                            elapsedMs: result.elapsedMs,
                            accountsCount: sanitized.data.result.ps.acc.length,
                            positionsCount: sanitized.data.result.ps.pos.length
                        }
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                } catch (error) {
                    if (error?.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, error.freedomDiagnosticSid);
                    }
                    const upstreamStatus = Number(error?.status);
                    const status = [401, 403, 423, 429, 503].includes(upstreamStatus) ? upstreamStatus : 502;
                    const headers = new Headers(corsHeaders);
                    headers.set("Cache-Control", "no-store");
                    const retryAfterSeconds = Number(error?.diagnostics?.retryAfterSeconds);
                    if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
                        headers.set("Retry-After", String(retryAfterSeconds));
                    }
                    return new Response(JSON.stringify({
                        ok: false,
                        error: error instanceof Error ? error.message : "TradeNet portfolio snapshot failed.",
                        ...(error?.diagnostics?.phase ? {
                            diagnostics: {
                                phase: error.diagnostics.phase,
                                ...(Number.isSafeInteger(retryAfterSeconds) ? { retryAfterSeconds } : {})
                            }
                        } : {})
                    }), { status, headers });
                }
            }

            // Authenticated one-shot quote stream diagnostic. This does not replace REST quote retrieval.
            if (action === "freedom-quote-stream") {
                const quoteSymbol = symbol.trim().toUpperCase();
                if (!quoteSymbol || !/^[A-Z0-9.^=-]{1,32}$/.test(quoteSymbol)) {
                    return jsonError("Provide exactly one valid TradeNet ticker symbol.", 400, corsHeaders);
                }
                let quoteStreamDiagnostics = null;
                try {
                    const result = await diagnoseFreedomEventStream(env, "quotes", true, [quoteSymbol]);
                    quoteStreamDiagnostics = {
                        phase: result.phase,
                        requestedEvent: "quotes",
                        responseEvent: "q",
                        requestedSymbol: quoteSymbol,
                        handshakeStatus: result.handshakeStatus,
                        elapsedMs: result.elapsedMs,
                        connectionOpened: result.connectionOpened,
                        userDataReceived: result.userDataReceived,
                        sessionMode: result.sessionMode,
                        eventReceived: result.eventReceived,
                        eventCounts: result.eventCounts,
                        eventSummary: result.eventSummary
                    };
                    const eventsConfirmed = result.connectionOpened &&
                        result.userDataReceived && result.eventReceived &&
                        result.isDemo !== true && result.sessionMode === "prod";
                    if (!eventsConfirmed) {
                        return new Response(JSON.stringify({
                            ok: false,
                            provider: "Freedom TradeNet",
                            symbol: quoteSymbol,
                            error: "Authenticated TradeNet quote event was not confirmed.",
                            diagnostics: Object.fromEntries(Object.entries(result).filter(([key]) => !["eventSummary", "eventPayload"].includes(key)))
                        }), { status: 502, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                    }
                    const quote = sanitizeFreedomStreamQuote(result.eventPayload, quoteSymbol);
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        source: "authenticated_websocket",
                        symbol: quoteSymbol,
                        message: "Authenticated TradeNet quote event received.",
                        data: { q: [quote] },
                        diagnostics: {
                            phase: result.phase,
                            requestedEvent: "quotes",
                            responseEvent: "q",
                            requestedSymbol: quoteSymbol,
                            handshakeStatus: result.handshakeStatus,
                            elapsedMs: result.elapsedMs,
                            quoteFieldCount: Object.keys(quote).length
                        }
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                } catch (error) {
                    if (error?.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, error.freedomDiagnosticSid);
                    }
                    const upstreamStatus = Number(error?.status);
                    const status = [401, 403, 429, 503].includes(upstreamStatus) ? upstreamStatus : 502;
                    return new Response(JSON.stringify({
                        ok: false,
                        provider: "Freedom TradeNet",
                        symbol: quoteSymbol,
                        error: error instanceof Error ? error.message : "TradeNet quote stream failed.",
                        diagnostics: error?.diagnostics
                            ? Object.fromEntries(Object.entries(error.diagnostics).filter(([key]) => !["eventPayload"].includes(key)))
                            : quoteStreamDiagnostics
                    }), { status, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                }
            }

            // Read-only positions retrieval. The command is fixed server-side;
            // clients cannot pass arbitrary TradeNet commands or order operations.
            if (action === "freedom-positions") {
                if (request.method !== "GET") {
                    return jsonError("Freedom positions only supports GET.", 405, corsHeaders);
                }
                const rawData = await requestTradeNet(env, "getPositionJson");
                let data;
                try {
                    data = sanitizeFreedomPositions(rawData);
                } catch (error) {
                    return jsonError(error instanceof Error ? error.message : "Invalid TradeNet positions response.", 502, corsHeaders);
                }
                // Keep the gateway envelope shallow: the frontend normalizer expects
                // data.result.ps, not data.data.result.ps.
                return new Response(JSON.stringify({
                    ok: true,
                    provider: "Freedom TradeNet",
                    data: data.data
                }), { headers: corsHeaders });
            }

            // Standalone raw getOPQ and experimental getTradingLimits diagnostics are intentionally
            // not exposed as Worker actions. Account portfolio data remains available through the
            // validated WebSocket snapshot and bounded getPositionJson fallback.
            // Read-only market data. Commands are fixed server-side; callers cannot submit
            // arbitrary TradeNet commands or access trading operations.
            if (["freedom-quote", "freedom-news", "freedom-history"].includes(action)) {
                if (!symbol || symbol.includes(",")) {
                    return jsonError("A single valid symbol is required for Freedom market data.", 400, corsHeaders);
                }
                if (!env.FREEDOM_PUBLIC_KEY || !env.FREEDOM_PRIVATE_KEY) {
                    return jsonError("Freedom market-data credentials are not configured in the Worker.", 503, corsHeaders);
                }
                const command = action === "freedom-quote" ? "getStockQuotesJson" : action === "freedom-news" ? "getNews" : "getHloc";
                // requestTradeNet targets the API-key v2 route: the command is in the URL,
                // and the signed JSON body contains only these method parameters.
                let params;
                if (action === "freedom-quote") {
                    params = { tickers: [symbol] };
                } else if (action === "freedom-news") {
                    params = { ticker: symbol, limit: 10 };
                } else {
                    // TradeNet getHloc uses a ticker ID, a minute-based timeframe,
                    // and DD.MM.YYYY HH:mm date bounds. The previous {ticker, interval,
                    // limit} shape was rejected by the broker with HTTP 400.
                    const startAtParam = incomingUrl.searchParams.get("startAt");
                    const endAtParam = incomingUrl.searchParams.get("endAt");
                    const hasRange = startAtParam !== null || endAtParam !== null;
                    const endAt = hasRange ? Number(endAtParam) : Date.now();
                    const startAt = hasRange
                        ? Number(startAtParam)
                        : endAt - 90 * 24 * 60 * 60 * 1000;
                    const maxRangeMs = 366 * 24 * 60 * 60 * 1000;
                    if ((hasRange && (startAtParam === null || endAtParam === null)) ||
                        !Number.isSafeInteger(startAt) || !Number.isSafeInteger(endAt) ||
                        startAt <= 0 || endAt <= startAt || endAt - startAt > maxRangeMs) {
                        return jsonError("Freedom history date range is invalid or exceeds the one-year limit.", 400, corsHeaders);
                    }
                    params = {
                        id: symbol,
                        timeframe: 1440,
                        date_from: formatTradeNetHistoryDate(startAt),
                        date_to: formatTradeNetHistoryDate(endAt),
                        count: 0,
                        intervalMode: "ClosedRay"
                    };
                }
                try {
                    const data = action === "freedom-quote"
                        ? await withProviderCache("freedom_quote", symbol, () => requestTradeNet(env, command, params))
                        : await requestTradeNet(env, command, params);
                    return new Response(JSON.stringify({ ok: true, provider: "Freedom TradeNet", symbol, data }), { headers: corsHeaders });
                } catch (error) {
                    // TradeNet's getNews endpoint currently returns HTTP 404 on some
                    // deployments/accounts. Keep the news UI usable via the existing
                    // Finnhub provider, but do not mask quote/history errors.
                    const upstreamMessage = error instanceof Error ? error.message : "";
                    if (action === "freedom-quote") {
                        const status = Number(error?.status);
                        const safeStatus = [400, 401, 403, 408, 425, 429, 500, 502, 503, 504].includes(status) ? status : 502;
                        const headers = { ...corsHeaders };
                        if (Number.isFinite(Number(error?.retryAfterSeconds)) && Number(error.retryAfterSeconds) > 0) {
                            headers["Retry-After"] = String(Math.min(60, Math.ceil(Number(error.retryAfterSeconds))));
                        }
                        logServerDiagnostic("warn", "tradenet_quote_request_failed", error);
                        return jsonError("Freedom TradeNet quote is temporarily unavailable.", safeStatus, headers);
                    }
                    if (action !== "freedom-news" || !upstreamMessage.includes("HTTP 404")) throw error;
                    const finnhubKey = env.FINNHUB_KEY || env.FINNHUB_API_KEY;
                    if (!finnhubKey) {
                        return jsonError("TradeNet news is unavailable (HTTP 404), and the Finnhub fallback key is not configured.", 502, corsHeaders);
                    }
                    const newsSymbol = symbol.endsWith(".US") ? symbol.slice(0, -3) : symbol;
                    const toDate = new Date().toISOString().split("T")[0];
                    const fromDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
                    const fallbackUrl = new URL("https://finnhub.io/api/v1/company-news");
                    fallbackUrl.searchParams.set("symbol", newsSymbol);
                    fallbackUrl.searchParams.set("from", fromDate);
                    fallbackUrl.searchParams.set("to", toDate);
                    const fallbackResponse = await fetchWithTimeout(fallbackUrl.toString(), {
                        headers: { "X-Finnhub-Token": finnhubKey, "Accept": "application/json" }
                    });
                    const fallbackData = await fallbackResponse.json().catch(() => null);
                    if (!fallbackResponse.ok || !Array.isArray(fallbackData)) {
                        return jsonError("TradeNet news returned HTTP 404 and the Finnhub fallback failed.", 502, corsHeaders);
                    }
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Finnhub fallback (TradeNet news unavailable)",
                        symbol,
                        data: fallbackData.slice(0, 10)
                    }), { headers: corsHeaders });
                }
            }
            // Read-only executed trade history. The command is fixed server-side;
            // an optional date-only cursor is translated into a bounded broker query.
            if (action === "freedom-trades") {
                if (request.method !== "GET") {
                    return jsonError("Freedom trades only supports GET.", 405, corsHeaders);
                }
                const fromDate = incomingUrl.searchParams.get("fromDate");
                if (fromDate !== null && !isValidDateOnly(fromDate)) {
                    return jsonError("Trade history start date must use YYYY-MM-DD.", 400, corsHeaders);
                }
                const params = fromDate
                    ? {
                        beginDate: fromDate + "T00:00:00",
                        endDate: new Date().toISOString().slice(0, 19),
                        sort: 0
                    }
                    : { sort: 0 };
                const data = await requestTradeNet(env, "getTradesHistory", params);
                return new Response(JSON.stringify({
                    ok: true,
                    provider: "Freedom TradeNet",
                    data
                }), { headers: corsHeaders });
            }

            // Read-only current active orders. The command and active_only filter are fixed
            // server-side; clients cannot submit arbitrary broker commands or place orders.
            if (action === "freedom-orders") {
                if (request.method !== "GET") {
                    return jsonError("Freedom orders only supports GET.", 405, corsHeaders);
                }
                const rawData = await requestTradeNet(env, "getNotifyOrderJson", { active_only: 1 });
                let data;
                try {
                    data = sanitizeFreedomActiveOrders(rawData);
                } catch (error) {
                    return jsonError(error instanceof Error ? error.message : "Invalid TradeNet orders response.", 502, corsHeaders);
                }
                return new Response(JSON.stringify({
                    ok: true,
                    provider: "Freedom TradeNet",
                    data
                }), { headers: corsHeaders });
            }

            // Read-only Freedom cashflow history. The command and date filter shape
            // are fixed server-side; clients can only provide a validated start date.
            if (action === "freedom-cashflows") {
                if (request.method !== "GET") {
                    return jsonError("Freedom cashflows only supports GET.", 405, corsHeaders);
                }
                const fromDate = incomingUrl.searchParams.get("fromDate");
                if (fromDate !== null && !isValidDateOnly(fromDate)) {
                    return jsonError("Cashflow start date must use YYYY-MM-DD.", 400, corsHeaders);
                }
                // TradeNet's getUserCashFlows is paginated (1,000 rows by
                // default). Do not expose a partial first page as complete history.
                try {
                    const data = await fetchAllTradeNetCashflows(env, fromDate || undefined);
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        data
                    }), { headers: corsHeaders });
                } catch (error) {
                    return jsonError(
                        error instanceof Error ? error.message : "TradeNet cashflow history is incomplete.",
                        502,
                        corsHeaders
                    );
                }
            }

            // --- ACTION 0: Durable Object cloud portfolio state ---
            const tenantStateRoute = pathname.match(/^\/api\/tenants\/([A-Za-z0-9_-]{8,80})\/workspaces\/([A-Za-z0-9_-]{8,80})\/portfolios\/([A-Za-z0-9_-]{8,80})\/state$/);
            if (tenantStateRoute) {
                if (!env.PORTFOLIO_STATE_DO || !env.PORTFOLIO_TENANT_DO) return new Response(JSON.stringify({ error: "Tenant portfolio storage is not configured." }), { status: 404, headers: corsHeaders });
                const [_, tenantId, workspaceId, portfolioId] = tenantStateRoute;
                const identityStub = getPortfolioStateStub(env);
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
                    let envelope;
                    try { envelope = await encryptTenantRecord({ env, keyRecord, context: recordContext, plaintext: serializedSnapshot }); }
                    catch (error) {
                        const status = error instanceof TenantKeyServiceError ? error.status : 503;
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
                        const status = error instanceof TenantKeyServiceError ? error.status : 503;
                        return new Response(JSON.stringify({ error: "Stored tenant snapshot failed authentication or decryption." }), { status, headers: tenantHeaders });
                    }
                }
                return new Response(tenantResponse.body, { status: tenantResponse.status, statusText: tenantResponse.statusText, headers: tenantHeaders });
            }
            const tenantDirectoryPath = pathname === "/api/tenants" || pathname.startsWith("/api/tenants/");
            if (tenantDirectoryPath || pathname === "/api/state" || pathname === "/api/history" || pathname === "/api/margin-digest" || pathname === "/api/margin-digest-migration" || pathname === "/api/guest-portfolio" || action === "state" || action === "history") {
                if (!env.PORTFOLIO_STATE_DO) {
                    return new Response(JSON.stringify({ error: "PORTFOLIO_STATE_DO binding is missing." }), {
                        status: 500,
                        headers: corsHeaders
                    });
                }
                // Tenant directory metadata remains in the authenticated identity/legacy DO.
                // Financial tenant data is not routed here; do not derive any DO ID from
                // untrusted tenant/workspace/portfolio identifiers.
                // The legacy portfolio remains on its fixed canonical identity.
                const stub = getPortfolioStateStub(env);
                const stateResponse = await stub.fetch(new Request(request.url, {
                    method: request.method,
                    headers: request.headers,
                    body: request.method === "POST" ? await request.text() : undefined
                }));
                // Durable Object responses preserve ETag/revision headers while the
                // public Worker applies the request's validated CORS policy.
                const stateHeaders = new Headers(stateResponse.headers);
                Object.entries(corsHeaders).forEach(([name, value]) => stateHeaders.set(name, value));
                // Authenticated portfolio snapshots and their ETags must never be served from a browser or intermediary cache.
                stateHeaders.set("Cache-Control", "no-store");
                return new Response(stateResponse.body, {
                    status: stateResponse.status,
                    statusText: stateResponse.statusText,
                    headers: stateHeaders
                });
            }

            // --- ACTION 1: Finnhub Company News ---
            if (action === "news") {
                if (!symbol) throw new Error("Missing symbol for news.");
                const toDate = new Date().toISOString().split("T")[0];
                const fromDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
                const finnhubKey = env.FINNHUB_KEY || env.FINNHUB_API_KEY;

                if (!finnhubKey) {
                    return new Response(JSON.stringify({ error: "Finnhub provider key is not configured." }), {
                        status: 500,
                        headers: corsHeaders
                    });
                }

                let res;
                try {
                    const endpoint = new URL("https://finnhub.io/api/v1/company-news");
                    endpoint.searchParams.set("symbol", symbol);
                    endpoint.searchParams.set("from", fromDate);
                    endpoint.searchParams.set("to", toDate);
                    res = await fetchWithTimeout(endpoint.toString(), {
                        headers: { "X-Finnhub-Token": finnhubKey, "Accept": "application/json" }
                    });
                } catch {
                    return jsonError("Finnhub company news is temporarily unavailable.", 502, corsHeaders);
                }
                const data = await res.json().catch(() => null);
                if (!res.ok) {
                    const message = res.status === 429
                        ? "Finnhub company news is rate limited; retry later."
                        : res.status === 401 || res.status === 403
                            ? "Finnhub company news is unavailable for the configured key or plan."
                            : "Finnhub company news is temporarily unavailable.";
                    return jsonError(message, res.status, corsHeaders);
                }
                if (!Array.isArray(data)) {
                    return new Response(JSON.stringify({ error: "Finnhub returned an invalid news response." }), {
                        status: 502,
                        headers: corsHeaders
                    });
                }
                return new Response(JSON.stringify(data.slice(0, 10)), { headers: corsHeaders });
            }

            // --- ACTION 2: Stocktwits public symbol stream ---
            if (action === "stocktwits") {
                if (!symbol || symbol.includes(",")) {
                    return jsonError("A single valid symbol is required for Stocktwits.", 400, corsHeaders);
                }

                let res;
                try {
                    res = await fetchWithTimeout(
                        `https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol)}.json`,
                        { headers: { "Accept": "application/json", "User-Agent": USER_AGENT } }
                    );
                } catch {
                    return jsonError("Stocktwits stream is temporarily unavailable.", 502, corsHeaders);
                }
                const data = await res.json().catch(() => null);
                if (!res.ok) {
                    const message = res.status === 429
                        ? "Stocktwits is rate limited; retry later."
                        : res.status === 401 || res.status === 403
                            ? "Stocktwits stream is unavailable for this request."
                            : "Stocktwits stream is temporarily unavailable.";
                    return jsonError(message, res.status, corsHeaders);
                }
                if (!data || !Array.isArray(data.messages)) {
                    return jsonError("Stocktwits returned an invalid stream response.", 502, corsHeaders);
                }

                // Filter replies before applying the limit so they don't crowd out original posts.
                const standaloneMessages = data.messages.filter((message) =>
                    message &&
                    message.conversation?.parent_message_id == null &&
                    message.in_reply_to == null &&
                    message.reply_to == null
                );
                return new Response(JSON.stringify({
                    symbol,
                    messages: standaloneMessages.slice(0, 40),
                    streamUrl: `https://stocktwits.com/symbol/${encodeURIComponent(symbol)}`
                }), { headers: corsHeaders });
            }

            // --- ACTION 3: Gemini AI Chat / Intent Routing ---
            if (action === "gemini") {
                const geminiKey = env.GEMINI_KEY || env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
                if (!geminiKey) {
                    return new Response(JSON.stringify({
                        error: "Gemini key is missing from Worker environment variables. Set GEMINI_KEY in Cloudflare settings."
                    }), { status: 500, headers: corsHeaders });
                }

                const body = await request.json().catch(() => null);
                if (!body || typeof body !== "object" || Array.isArray(body)) {
                    return jsonError("Request body must be a JSON object.", 400, corsHeaders);
                }
                const prompt = body.prompt;

                if (typeof prompt !== "string" || !prompt.trim()) {
                    return new Response(JSON.stringify({ error: "Missing 'prompt' in request body." }), {
                        status: 400,
                        headers: corsHeaders
                    });
                }

                if (prompt.length > MAX_PROMPT_LENGTH) {
                    return jsonError("Prompt exceeds the 12,000-character limit.", 413, corsHeaders);
                }
                const requestedModel = body.model === undefined ? undefined : normalizeGeminiModel(body.model);
                if (requestedModel !== undefined && (typeof requestedModel !== "string" || !ALLOWED_GEMINI_MODELS.has(requestedModel))) {
                    return jsonError("Unsupported Gemini model.", 400, corsHeaders);
                }

                // Keep proxy model selection bounded to a known allowlist.
                const rawCandidates = [
                    requestedModel,
                    "gemini-3.8-flash",
                    "gemini-3.1-flash-lite",
                    "gemini-3.5-flash-lite",
                    "gemini-3.1-flash"
                ].filter(Boolean).map(model => model.replace(/^models\//, "")).filter(model => ALLOWED_GEMINI_MODELS.has(model));
                const candidateModels = Array.from(new Set(rawCandidates)).slice(0, 3);

                let lastResponse = null;

                for (const rawModel of candidateModels) {
                    const modelName = rawModel.startsWith("models/") ? rawModel : `models/${rawModel}`;

                    const controller = new AbortController();
                    let timeoutId;
                    try {
                        // Keep the timeout active until the response body has been consumed.
                        timeoutId = setTimeout(() => controller.abort(new Error('Gemini upstream request timed out after 10 seconds')), 10_000);
                        const res = await fetch(
                            `https://generativelanguage.googleapis.com/v1beta/${modelName}:generateContent`,
                            {
                                method: "POST",
                                headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey.trim() },
                                body: JSON.stringify({
                                    contents: [{ parts: [{ text: prompt }] }]
                                }),
                                signal: controller.signal
                            }
                        );

                        const data = await res.json().catch(() => null);

                        if (res.ok && data) {
                            return new Response(JSON.stringify(data), {
                                status: 200,
                                headers: corsHeaders
                            });
                        }

                        // Save error details and proceed to the next model for ANY failure
                        lastResponse = res;
                        logServerDiagnostic("warn", "gemini_provider_failed", new Error("Gemini upstream response was unsuccessful."));

                    } catch (err) {
                        logServerDiagnostic("error", "gemini_provider_failed", err);
                    } finally {
                        if (timeoutId !== undefined) clearTimeout(timeoutId);
                    }
                }

                return jsonError("Gemini provider is temporarily unavailable.",
                    lastResponse && Number.isInteger(lastResponse.status) && lastResponse.status >= 400 && lastResponse.status <= 599
                        ? lastResponse.status : 502, corsHeaders);
            }

            // --- ACTION 3: Fallback Provider Quote (Finnhub / TwelveData) ---
            if (action === "provider-quote") {
                const provider = url.searchParams.get("provider");
                if (!symbol) {
                    return new Response(JSON.stringify({ error: "Missing required 'symbol' parameter." }), {
                        status: 400,
                        headers: corsHeaders
                    });
                }

                let endpoint;
                let providerHeaders = { "Accept": "application/json", "User-Agent": USER_AGENT };
                let providerName;
                if (provider === "finnhub") {
                    const finnhubKey = env.FINNHUB_KEY || env.FINNHUB_API_KEY;
                    if (!finnhubKey) {
                        return new Response(JSON.stringify({ error: "Finnhub provider key is not configured." }), {
                            status: 500,
                            headers: corsHeaders
                        });
                    }
                    providerName = "Finnhub";
                    endpoint = `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}`;
                    providerHeaders["X-Finnhub-Token"] = finnhubKey;
                } else if (provider === "twelvedata") {
                    const tdKey = env.TWELVE_KEY || env.TWELVEDATA_KEY;
                    if (!tdKey) {
                        return new Response(JSON.stringify({ error: "Twelve Data provider key is not configured." }), {
                            status: 500,
                            headers: corsHeaders
                        });
                    }
                    providerName = "Twelve Data";
                    endpoint = `https://api.twelvedata.com/quote?symbol=${encodeURIComponent(symbol)}&apikey=${encodeURIComponent(tdKey)}`;
                } else {
                    return new Response(JSON.stringify({ error: "Unsupported quote provider." }), {
                        status: 400,
                        headers: corsHeaders
                    });
                }

                try {
                    const cacheProvider = provider === "finnhub" ? "finnhub" : "twelvedata";
                    const data = await withProviderCache(cacheProvider, symbol, async () => {
                        const res = await fetchWithTimeout(endpoint, { headers: providerHeaders });
                        const payload = await res.json().catch(() => null);
                        if (!res.ok) throw Object.assign(new Error(payload?.error || `${providerName} returned HTTP ${res.status}.`), {
                            status: res.status,
                            headers: res.headers
                        });
                        if (!payload || typeof payload !== "object") throw new Error(`${providerName} returned an invalid response.`);
                        return payload;
                    });
                    return new Response(JSON.stringify(data), { headers: corsHeaders });
                } catch (error) {
                    const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
                    const headers = { ...corsHeaders };
                    if (Number.isFinite(Number(error?.retryAfterSeconds)) && Number(error.retryAfterSeconds) > 0) {
                        headers["Retry-After"] = String(Math.min(60, Math.ceil(Number(error.retryAfterSeconds))));
                    }
                    logServerDiagnostic("warn", "provider_quote_failed", error);
                    const message = status === 429
                        ? `${providerName} quote is rate limited; retry later.`
                        : `${providerName} quote is temporarily unavailable.`;
                    return jsonError(message, status, headers);
                }
            }

            if (action === "provider-history") {
                const ticker = symbol.trim();
                const resolution = url.searchParams.get("resolution") || "D";
                const from = Number(url.searchParams.get("from"));
                const to = Number(url.searchParams.get("to"));
                const supported = new Set(["1", "5", "15", "30", "60", "D", "W", "M"]);
                const key = env.FINNHUB_KEY || env.FINNHUB_API_KEY;
                if (!ticker || ticker.includes(",") || !/^[A-Z0-9.^=-]{1,20}$/.test(ticker)) return jsonError("A single valid historical symbol is required.", 400, corsHeaders);
                if (!supported.has(resolution)) return jsonError("Unsupported Finnhub candle resolution.", 400, corsHeaders);
                if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from <= 0 || to <= from || to - from > 20 * 366 * 86400) return jsonError("Historical date range is invalid or exceeds the 20-year limit.", 400, corsHeaders);
                if (!key) return jsonError("Finnhub provider key is not configured.", 503, corsHeaders);
                try {
                    const data = await withProviderCache("finnhub_history", [ticker, resolution, from, to].join(":"), async () => {
                        const endpoint = new URL("https://finnhub.io/api/v1/stock/candle");
                        endpoint.searchParams.set("symbol", ticker);
                        endpoint.searchParams.set("resolution", resolution);
                        endpoint.searchParams.set("from", String(from));
                        endpoint.searchParams.set("to", String(to));
                        const response = await fetchWithTimeout(endpoint.toString(), { headers: { "Accept": "application/json", "User-Agent": USER_AGENT, "X-Finnhub-Token": key } });
                        const raw = await response.json().catch(() => null);
                        if (!response.ok) throw Object.assign(new Error("Finnhub historical data is temporarily unavailable."), { status: response.status });
                        if (!raw || raw.s !== "ok" || !Array.isArray(raw.t) || !Array.isArray(raw.c) || raw.t.length !== raw.c.length || raw.t.length > 20000) throw Object.assign(new Error("Finnhub returned invalid historical candles."), { status: 502 });
                        const points = [];
                        for (let i=0;i<raw.t.length;i++) {
                            const seconds=Number(raw.t[i]), close=Number(raw.c[i]);
                            if (!Number.isSafeInteger(seconds)||seconds<=0||!Number.isFinite(close)||close<=0) continue;
                            const point={timestamp:seconds*1000,price:close};
                            for (const [field,values] of [["open",raw.o],["high",raw.h],["low",raw.l],["volume",raw.v]]) {
                                const value=Array.isArray(values)?Number(values[i]):NaN;
                                if(Number.isFinite(value)&&(field==="volume"?value>=0:value>0)) point[field]=value;
                            }
                            points.push(point);
                        }
                        if(!points.length) throw Object.assign(new Error("Finnhub returned no valid historical prices."),{status:502});
                        points.sort((a,b)=>a.timestamp-b.timestamp);
                        return {ok:true,provider:"Finnhub",symbol:ticker,interval:resolution,observedAt:points[points.length-1].timestamp,points};
                    });
                    return new Response(JSON.stringify({...data,receivedAt:Date.now()}),{headers:corsHeaders});
                } catch(error) {
                    const status=Number.isInteger(error?.status)&&error.status>=400&&error.status<=599?error.status:502;
                    return jsonError(status===429?"Finnhub historical data is rate limited; retry later.":"Finnhub historical data is temporarily unavailable.",status,corsHeaders);
                }
            }

            if (action === "market-calendar") {
                const requestedExchange = (url.searchParams.get("exchange") || "").trim().toUpperCase();
                const exchangeCodes = {
                    US: "US", NASDAQ: "US", NYSE: "US",
                    LSE: "L", XETRA: "DE", TSX: "TO", TSE: "T", HKEX: "HK"
                };
                const providerExchange = exchangeCodes[requestedExchange];
                const key = env.FINNHUB_KEY || env.FINNHUB_API_KEY;
                if (!providerExchange) return jsonError("Unsupported market calendar exchange.", 400, corsHeaders);
                if (!key) return jsonError("Finnhub provider key is not configured.", 503, corsHeaders);
                try {
                    // Holiday/early-close definitions change infrequently; the
                    // current market-status snapshot must never inherit that long TTL.
                    const [holidayPayload, statusPayload] = await Promise.all([
                        withProviderCache("finnhub_calendar", providerExchange, async () => {
                            const endpoint = new URL("https://finnhub.io/api/v1/stock/market-holiday");
                            endpoint.searchParams.set("exchange", providerExchange);
                            const response = await fetchWithTimeout(endpoint.toString(), {
                                headers: { "Accept": "application/json", "User-Agent": USER_AGENT, "X-Finnhub-Token": key }
                            });
                            const raw = await response.json().catch(() => null);
                            if (!response.ok || !raw || raw.exchange !== providerExchange ||
                                typeof raw.timezone !== "string" || !Array.isArray(raw.data)) {
                                throw Object.assign(new Error("Finnhub exchange holiday calendar is temporarily unavailable."), {
                                    status: response.status === 429 ? 429 : 502
                                });
                            }
                            return raw;
                        }),
                        withProviderCache("finnhub_market_status", providerExchange, async () => {
                            const endpoint = new URL("https://finnhub.io/api/v1/stock/market-status");
                            endpoint.searchParams.set("exchange", providerExchange);
                            const response = await fetchWithTimeout(endpoint.toString(), {
                                headers: { "Accept": "application/json", "User-Agent": USER_AGENT, "X-Finnhub-Token": key }
                            });
                            const raw = await response.json().catch(() => null);
                            if (!response.ok || !raw || raw.exchange !== providerExchange ||
                                typeof raw.timezone !== "string" || !Number.isFinite(Number(raw.t))) {
                                throw Object.assign(new Error("Finnhub current market status is temporarily unavailable."), {
                                    status: response.status === 429 ? 429 : 502
                                });
                            }
                            return raw;
                        })
                    ]);
                    if (holidayPayload.timezone !== statusPayload.timezone) {
                        throw Object.assign(new Error("Finnhub exchange calendar timezone sources disagree."), { status: 502 });
                    }
                    const events = holidayPayload.data.slice(0, 300).flatMap(row => {
                        if (!row || typeof row !== "object" || Array.isArray(row) ||
                            typeof row.atDate !== "string" || !isValidDateOnly(row.atDate)) return [];
                        const eventName = typeof row.eventName === "string" && row.eventName.length <= 100
                            ? row.eventName : null;
                        const tradingHour = typeof row.tradingHour === "string" && row.tradingHour.length <= 32
                            ? row.tradingHour : "";
                        let earlyCloseMinute = null;
                        if (tradingHour) {
                            const match = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(tradingHour);
                            if (match) {
                                const openHour = Number(match[1]), openMinute = Number(match[2]);
                                const closeHour = Number(match[3]), closeMinute = Number(match[4]);
                                const valid = openHour < 24 && closeHour < 24 && openMinute < 60 && closeMinute < 60 &&
                                    closeHour * 60 + closeMinute > openHour * 60 + openMinute;
                                if (valid) earlyCloseMinute = closeHour * 60 + closeMinute;
                            }
                        }
                        return [{
                            date: row.atDate,
                            name: eventName,
                            tradingHour: tradingHour || null,
                            kind: earlyCloseMinute === null ? "CLOSED" : "EARLY_CLOSE",
                            earlyCloseMinute
                        }];
                    });
                    const holidays = events.filter(event => event.kind === "CLOSED").map(event => event.date);
                    const earlyCloses = Object.fromEntries(events
                        .filter(event => event.kind === "EARLY_CLOSE" && event.earlyCloseMinute !== null)
                        .map(event => [event.date, event.earlyCloseMinute]));
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Finnhub",
                        exchange: requestedExchange,
                        providerExchange,
                        timeZone: holidayPayload.timezone,
                        receivedAt: Date.now(),
                        events,
                        holidays,
                        earlyCloses,
                        marketStatus: {
                            isOpen: statusPayload.isOpen === true,
                            session: typeof statusPayload.session === "string" ? statusPayload.session : null,
                            holiday: typeof statusPayload.holiday === "string" ? statusPayload.holiday : null,
                            timeZone: statusPayload.timezone,
                            timestamp: Number(statusPayload.t) * 1000
                        }
                    }), { headers: corsHeaders });
                } catch (error) {
                    const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
                    return jsonError(status === 429
                        ? "Finnhub exchange calendar is rate limited; retry later."
                        : "Finnhub exchange calendar is temporarily unavailable.", status, corsHeaders);
                }
            }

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
                    if(!response.ok)throw new Error("Finnhub event feed unavailable");
                    const raw=await response.json().catch(()=>null);
                    if(feed==="earnings"){if(!Array.isArray(raw?.earningsCalendar))throw new Error("Invalid earnings response");return raw.earningsCalendar;}
                    if(!Array.isArray(raw))throw new Error("Invalid "+feed+" response");return raw;
                });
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
                            const change = Number.isFinite(previousClose) ? sessionPrice - previousClose : null;
                            return {
                                symbol: ticker,
                                price: {
                                    current: sessionPrice,
                                    previousClose,
                                    change,
                                    changePercent: Number.isFinite(previousClose) && previousClose !== 0 && change !== null ? change / previousClose * 100 : null,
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

            // Obtain session credentials once for the entire batch
            const { cookie, crumb } = await getYahooCredentials();

            // Create an array of fetch promises
            const fetchPromises = tickers.map(async (ticker) => {
                const yahooUrl = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(ticker)}?modules=price,summaryDetail,defaultKeyStatistics,financialData,recommendationTrend,upgradeDowngradeHistory,calendarEvents&crumb=${encodeURIComponent(crumb)}`;

                try {
                    const response = await fetchWithTimeout(yahooUrl, {
                        headers: {
                            "User-Agent": USER_AGENT,
                            "Cookie": cookie
                        }
                    });

                    if (!response.ok) {
                        logServerDiagnostic("warn", "yahoo_quote_summary_failed", new Error("Yahoo quoteSummary upstream response was unsuccessful."));
                        return { symbol: ticker, error: "Yahoo quote details are temporarily unavailable." };
                    }

                    const raw = await response.json();
                    const result = raw.quoteSummary?.result?.[0] || {};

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
                } catch (err) {
                    logServerDiagnostic("warn", "yahoo_quote_summary_failed", err);
                    return { symbol: ticker, error: "Yahoo quote details are temporarily unavailable." };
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

export default {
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

export { PortfolioStateDO } from "./state-store.js";
export { PortfolioTenantDO } from "./tenant-state-store.js";
