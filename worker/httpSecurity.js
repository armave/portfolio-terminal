// @ts-check

/** Maximum number of symbols accepted by Worker market-data routes. */
export const MAX_TICKERS = 10;

/**
 * Gemini models accepted by the provider proxy.
 * A frozen array keeps the allowlist immutable while retaining Set-like membership checks.
 */
export const ALLOWED_GEMINI_MODELS = Object.freeze([
    "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite",
    "gemini-3.1-flash", "gemini-3.1-pro", "gemini-2.5-flash",
    "gemini-2.5-pro", "gemini-flash", "gemini-pro"
]);

const LOCAL_DEVELOPMENT_ORIGINS = Object.freeze([
    "http://localhost:5173",
    "http://127.0.0.1:5173"
]);

/**
 * Resolve the browser-facing CORS headers using exact origin matches.
 * CORS is a browser boundary only; callers must still authenticate and authorize requests.
 * @param {Request} request
 * @param {Record<string, unknown>} [env={}]
 * @returns {Record<string, string> | null}
 */
export function resolveCorsHeaders(request, env = {}) {
    const configuredOrigins = typeof env.ALLOWED_ORIGINS === "string" && env.ALLOWED_ORIGINS.trim()
        ? env.ALLOWED_ORIGINS.split(",").map(origin => origin.trim()).filter(Boolean)
        : [];
    const origin = request.headers.get("Origin");
    const nonProduction = env.ENVIRONMENT === "development" ||
        env.ENVIRONMENT === "test" ||
        env.ENVIRONMENT === "local";
    const localOriginsEnabled = env.ALLOW_LOCAL_DEV_ORIGINS === "true" && nonProduction;
    const allowed = Boolean(origin && (
        configuredOrigins.includes(origin) ||
        (localOriginsEnabled && origin !== null && LOCAL_DEVELOPMENT_ORIGINS.includes(origin))
    ));
    if (origin && !allowed) return null;
    /** @type {Record<string, string>} */
    const headers = {
        "Content-Type": "application/json",
        "Vary": "Origin",
        "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-App-Auth, If-Match, Idempotency-Key",
        "Access-Control-Expose-Headers": "ETag, Idempotency-Replayed, Retry-After, X-Provider-Cache-Metadata"
    };
    if (allowed && origin) headers["Access-Control-Allow-Origin"] = origin;
    return headers;
}

/**
 * Apply the common HTTP security headers without changing WebSocket upgrade responses.
 * Existing response headers, including Cache-Control, are retained.
 * @param {Response & { webSocket?: unknown }} response
 * @param {Request} request
 * @returns {Response}
 */
export function applyWorkerSecurityHeaders(response, request) {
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

/**
 * Validate a comma-separated ticker list using the Worker route's existing symbol grammar.
 * Empty segments are ignored, matching the existing route behavior.
 * @param {string} symbol
 * @returns {boolean}
 */
export function validSymbolList(symbol) {
    const symbols = symbol.split(",").map(value => value.trim()).filter(Boolean);
    return symbols.length > 0 && symbols.length <= MAX_TICKERS &&
        symbols.every(value => /^[A-Z0-9.^=-]{1,20}$/.test(value));
}

/**
 * Validate an exact calendar date in YYYY-MM-DD form without accepting rollover dates.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidDateOnly(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(value + "T00:00:00.000Z");
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Normalize legacy Gemini model identifiers while preserving non-string input values.
 * @param {unknown} model
 * @returns {unknown}
 */
export function normalizeGeminiModel(model) {
    const normalized = typeof model === "string" ? model.replace(/^models\//, "") : model;
    // Google retired this model for new users; keep older clients working by
    // transparently upgrading their request to the supported replacement.
    return normalized === "gemini-2.5-flash-lite" ? "gemini-3.5-flash-lite" : normalized;
}

/**
 * Create the Worker JSON error response using the supplied status and headers unchanged.
 * @param {string} message
 * @param {number} status
 * @param {HeadersInit=} headers
 * @returns {Response}
 */
export function jsonError(message, status, headers) {
    return new Response(JSON.stringify({ error: message }), { status, headers });
}
