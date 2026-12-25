// @ts-check
import { ALLOWED_GEMINI_MODELS, isValidDateOnly, jsonError, normalizeGeminiModel } from "./httpSecurity.js";
const MAX_PROMPT_LENGTH = 12_000;
const GEMINI_UPSTREAM_TIMEOUT_MS = 15_000;
const GEMINI_RETRY_DELAYS_MS = Object.freeze([1_000, 2_000]);
const RETRYABLE_GEMINI_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);
const GEMINI_PROVIDER_STATUS_CODES = new Set([
    "INVALID_ARGUMENT", "UNAUTHENTICATED", "PERMISSION_DENIED", "NOT_FOUND",
    "RESOURCE_EXHAUSTED", "DEADLINE_EXCEEDED", "INTERNAL", "UNAVAILABLE", "UNKNOWN"
]);
/** @type {Readonly<Record<number, string>>} */
const GEMINI_PROVIDER_STATUS_BY_HTTP = Object.freeze({
    400: "INVALID_ARGUMENT",
    401: "UNAUTHENTICATED",
    403: "PERMISSION_DENIED",
    404: "NOT_FOUND",
    408: "DEADLINE_EXCEEDED",
    429: "RESOURCE_EXHAUSTED",
    500: "INTERNAL",
    502: "UNKNOWN",
    503: "UNAVAILABLE",
    504: "DEADLINE_EXCEEDED"
});
/** @type {Readonly<Record<string, string>>} */
const GEMINI_FAILURE_GUIDANCE = Object.freeze({
    INVALID_ARGUMENT: "Google rejected the request format. Check the selected model and request configuration.",
    UNAUTHENTICATED: "Google rejected the configured API key. Verify the GEMINI_KEY Worker secret and the Google Cloud project that owns the key.",
    PERMISSION_DENIED: "The key lacks permission to use the Gemini API or selected model. Check API enablement, project restrictions and model access.",
    NOT_FOUND: "The requested model and configured fallback models were not found for this project. Check model availability for the API version and project.",
    RESOURCE_EXHAUSTED: "The project's Gemini quota or request-rate limit is exhausted. Check Google AI quota and billing, then retry after the quota window resets.",
    DEADLINE_EXCEEDED: "Google did not complete the request within the time limit. Retry later; check provider status if this keeps happening.",
    INTERNAL: "Google returned an internal service failure. Retry later; no portfolio data was changed.",
    UNAVAILABLE: "Google's Gemini service is temporarily unavailable. Retry later.",
    UNKNOWN: "Google could not process the request. Check Gemini API status and retry.",
    NETWORK_ERROR: "The Worker did not receive a response from Google. Check Worker outbound connectivity and retry.",
    INVALID_RESPONSE: "Google returned an empty or invalid response. Retry later; if it persists, check Worker diagnostics."
});

/**
 * Read only Google's stable RPC status enum. Never expose its free-form error
 * message or the rest of the provider payload to the browser.
 * @param {unknown} payload
 * @param {number} httpStatus
 * @returns {string}
 */
function getGeminiProviderStatus(payload, httpStatus) {
    const providerError = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
    const providerStatus = providerError?.status;
    if (typeof providerStatus === "string" && GEMINI_PROVIDER_STATUS_CODES.has(providerStatus)) {
        return providerStatus;
    }
    return GEMINI_PROVIDER_STATUS_BY_HTTP[httpStatus] || "UNKNOWN";
}

/**
 * @param {Response} response
 * @param {number} fallbackDelayMs
 * @returns {number | null}
 */
function getGeminiRetryDelayMs(response, fallbackDelayMs) {
    const header = response.headers.get("Retry-After");
    if (!header) return fallbackDelayMs;
    const value = header.trim();
    let retryAfterMs;
    if (/^\d+(?:\.\d+)?$/.test(value)) {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds <= 0) return fallbackDelayMs;
        retryAfterMs = seconds * 1_000;
    } else {
        const retryAt = Date.parse(value);
        if (!Number.isFinite(retryAt)) return fallbackDelayMs;
        retryAfterMs = Math.max(0, retryAt - Date.now());
    }
    // Keep the request within the browser's 40-second budget. Longer provider
    // delays are surfaced to the caller instead of being ignored or shortened.
    return retryAfterMs > 2_000 ? null : Math.max(fallbackDelayMs, retryAfterMs);
}

/** @typedef {Record<string, unknown> & {exchange: string, timezone: string, data: unknown[]}} FinnhubHolidayPayload */
/** @typedef {Record<string, unknown> & {exchange: string, timezone: string, t: number | string}} FinnhubMarketStatusPayload */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} error
 * @returns {number}
 */
function providerErrorStatus(error) {
    if (!isRecord(error)) return 502;
    const status = error.status;
    return typeof status === "number" && Number.isInteger(status) &&
        status >= 400 && status <= 599 ? status : 502;
}

/**
 * @param {unknown} error
 * @returns {number | null}
 */
function providerRetryAfterSeconds(error) {
    if (!isRecord(error)) return null;
    const retryAfterSeconds = Number(error.retryAfterSeconds);
    return Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? Math.min(60, Math.ceil(retryAfterSeconds))
        : null;
}

/**
 * @typedef {{
 *   fetchWithTimeout: (input: string | URL | Request, init?: RequestInit, timeoutMs?: number) => Promise<Response>,
 *   fetch: typeof fetch,
 *   withProviderCache: <T>(provider: string, key: string, fetcher: () => Promise<T>, options?: {
 *     persist?: boolean, ttlMs?: number, staleIfErrorMs?: number, includeCacheMetadata?: boolean
 *   }) => Promise<T & { cacheMetadata?: {
 *     provider: string, fetchedAt: number, freshUntil: number, staleUntil: number,
 *     freshness: "fresh" | "stale"
 *   }}>,
 *   logServerDiagnostic: (level: string, event: string, error: unknown) => void,
 *   recordProviderMetric?: (metric: "provider_request" | "provider_failure", fields: {
 *     provider: "gemini", durationMs: number, success: boolean
 *   }) => void,
 *   userAgent: string
 * }} MarketProxyDependencies
 */

/**
 * Authentication, authorization, action/method and symbol validation plus per-role
 * rate limiting intentionally remain in worker.js.
 * @param {Request} request
 * @param {Env} env
 * @param {URL} url
 * @param {string | null} action
 * @param {string} symbol
 * @param {Record<string, string>} corsHeaders
 * @param {MarketProxyDependencies} dependencies
 * @returns {Promise<Response | null>}
 */
export async function handleMarketProxyRoute(request, env, url, action, symbol, corsHeaders, dependencies) {
    if (action === "news") {
        if (!symbol) throw new Error("Missing symbol for news.");
        const normalizedSymbol = symbol.trim().toUpperCase();
        const toDate = new Date().toISOString().split("T")[0];
        const fromDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
        const key = env.FINNHUB_KEY || env.FINNHUB_API_KEY;
        if (!key) return new Response(JSON.stringify({ error: "Finnhub provider key is not configured." }), {
            status: 500, headers: corsHeaders
        });
        try {
            const data = await dependencies.withProviderCache(
                "finnhub_news",
                [normalizedSymbol, fromDate, toDate].join(":"),
                async () => {
                    const endpoint = new URL("https://finnhub.io/api/v1/company-news");
                    endpoint.searchParams.set("symbol", normalizedSymbol);
                    endpoint.searchParams.set("from", fromDate);
                    endpoint.searchParams.set("to", toDate);
                    const response = await dependencies.fetchWithTimeout(endpoint.toString(), {
                        headers: { "X-Finnhub-Token": key, "Accept": "application/json" }
                    });
                    const payload = await response.json().catch(() => null);
                    if (!response.ok) {
                        throw Object.assign(new Error("Finnhub company news is temporarily unavailable."), {
                            status: response.status,
                            headers: response.headers
                        });
                    }
                    if (!Array.isArray(payload)) {
                        throw Object.assign(new Error("Finnhub returned an invalid news response."), {
                            status: 502,
                            code: "INVALID_PROVIDER_RESPONSE"
                        });
                    }
                    return { items: payload.slice(0, 10) };
                },
                { persist: true, ttlMs: 15 * 60 * 1000, includeCacheMetadata: true }
            );
            const responseHeaders = { ...corsHeaders };
            if (data.cacheMetadata) {
                responseHeaders["X-Provider-Cache-Metadata"] = JSON.stringify(data.cacheMetadata);
            }
            return new Response(JSON.stringify(data.items), { headers: responseHeaders });
        } catch (error) {
            const status = providerErrorStatus(error);
            const responseHeaders = { ...corsHeaders };
            const retryAfterSeconds = providerRetryAfterSeconds(error);
            if (retryAfterSeconds !== null) responseHeaders["Retry-After"] = String(retryAfterSeconds);
            const message = isRecord(error) && error.code === "INVALID_PROVIDER_RESPONSE"
                ? "Finnhub returned an invalid news response."
                : status === 429
                ? "Finnhub company news is rate limited; retry later."
                : status === 401 || status === 403
                    ? "Finnhub company news is unavailable for the configured key or plan."
                    : "Finnhub company news is temporarily unavailable.";
            return jsonError(message, status, responseHeaders);
        }
    }

    if (action === "stocktwits") {
        if (!symbol || symbol.includes(",")) {
            return jsonError("A single valid symbol is required for Stocktwits.", 400, corsHeaders);
        }
        const normalizedSymbol = symbol.trim().toUpperCase();
        try {
            const data = await dependencies.withProviderCache(
                "stocktwits",
                normalizedSymbol,
                async () => {
                    const response = await dependencies.fetchWithTimeout(
                        "https://api.stocktwits.com/api/2/streams/symbol/" + encodeURIComponent(normalizedSymbol) + ".json",
                        { headers: { "Accept": "application/json", "User-Agent": dependencies.userAgent } }
                    );
                    const payload = await response.json().catch(() => null);
                    if (!response.ok) {
                        throw Object.assign(new Error("Stocktwits stream is temporarily unavailable."), {
                            status: response.status,
                            headers: response.headers
                        });
                    }
                    if (!payload || !Array.isArray(payload.messages)) {
                        throw Object.assign(new Error("Stocktwits returned an invalid stream response."), { status: 502 });
                    }
                    const standaloneMessages = payload.messages.filter((message) =>
                        message && message.conversation?.parent_message_id == null &&
                        message.in_reply_to == null && message.reply_to == null
                    );
                    return {
                        symbol: normalizedSymbol,
                        messages: standaloneMessages.slice(0, 40),
                        streamUrl: "https://stocktwits.com/symbol/" + encodeURIComponent(normalizedSymbol)
                    };
                },
                { persist: true, ttlMs: 5 * 60 * 1000, includeCacheMetadata: true }
            );
            return new Response(JSON.stringify(data), { headers: corsHeaders });
        } catch (error) {
            const status = providerErrorStatus(error);
            const responseHeaders = { ...corsHeaders };
            const retryAfterSeconds = providerRetryAfterSeconds(error);
            if (retryAfterSeconds !== null) responseHeaders["Retry-After"] = String(retryAfterSeconds);
            const message = status === 429
                ? "Stocktwits is rate limited; retry later."
                : status === 401 || status === 403
                    ? "Stocktwits stream is unavailable for this request."
                    : "Stocktwits stream is temporarily unavailable.";
            return jsonError(message, status, responseHeaders);
        }
    }

    if (action === "gemini") {
        const key = env.GEMINI_KEY || env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
        if (!key) return new Response(JSON.stringify({
            error: "Gemini key is missing from Worker environment variables. Set GEMINI_KEY in Cloudflare settings."
        }), { status: 500, headers: corsHeaders });
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
            return jsonError("Request body must be a JSON object.", 400, corsHeaders);
        }
        const prompt = body.prompt;
        if (typeof prompt !== "string" || !prompt.trim()) {
            return new Response(JSON.stringify({ error: "Missing 'prompt' in request body." }), {
                status: 400, headers: corsHeaders
            });
        }
        if (prompt.length > MAX_PROMPT_LENGTH) {
            return jsonError("Prompt exceeds the 12,000-character limit.", 413, corsHeaders);
        }
        const requestedModel = body.model === undefined ? undefined : normalizeGeminiModel(body.model);
        if (requestedModel !== undefined &&
            (typeof requestedModel !== "string" || !ALLOWED_GEMINI_MODELS.includes(requestedModel))) {
            return jsonError("Unsupported Gemini model.", 400, corsHeaders);
        }
        const models = /** @type {string[]} */ ([
            requestedModel, "gemini-3.8-flash", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-3.1-flash"
        ].filter((model) => typeof model === "string")
            .map((model) => model.replace(/^models\//, ""))
            .filter((model) => ALLOWED_GEMINI_MODELS.includes(model)));
        const candidates = Array.from(new Set(models)).slice(0, 3);
        /** @type {Response | null} */
        let lastResponse = null;
        /** @type {string | null} */
        let lastFailureCode = null;
        const createFailureResponse = () => {
            const status = lastResponse && Number.isInteger(lastResponse.status) &&
                lastResponse.status >= 400 && lastResponse.status <= 599
                ? lastResponse.status
                : 502;
            const responseHeaders = { ...corsHeaders };
            const retryAfter = lastResponse?.headers.get("Retry-After");
            if (retryAfter && retryAfter.length <= 128) {
                const value = retryAfter.trim();
                if (/^\d+(?:\.\d+)?$/.test(value)) {
                    const seconds = Number(value);
                    if (Number.isFinite(seconds) && seconds > 0) {
                        responseHeaders["Retry-After"] = String(Math.ceil(seconds));
                    }
                } else {
                    const retryAt = Date.parse(value);
                    if (Number.isFinite(retryAt)) {
                        responseHeaders["Retry-After"] = new Date(retryAt).toUTCString();
                    }
                }
            }
            const providerStatus = lastFailureCode || GEMINI_PROVIDER_STATUS_BY_HTTP[status] || "UNKNOWN";
            const guidance = GEMINI_FAILURE_GUIDANCE[providerStatus] || GEMINI_FAILURE_GUIDANCE.UNKNOWN;
            const message = `Gemini provider failure (HTTP ${status}, ${providerStatus}). ${guidance}`;
            return jsonError(message, status, responseHeaders);
        };

        for (const rawModel of candidates) {
            const model = rawModel.startsWith("models/") ? rawModel : "models/" + rawModel;
            let tryNextModel = false;
            for (let attempt = 0; attempt <= GEMINI_RETRY_DELAYS_MS.length; attempt += 1) {
                const attemptStartedAt = Date.now();
                let attemptSucceeded = false;
                const controller = new AbortController();
                let timeoutId;
                let didTimeout = false;
                /** @type {Response | null} */
                let upstream = null;
                try {
                    timeoutId = setTimeout(() => {
                        didTimeout = true;
                        controller.abort(new Error("Gemini upstream request timed out."));
                    }, GEMINI_UPSTREAM_TIMEOUT_MS);
                    upstream = await dependencies.fetch(
                        "https://generativelanguage.googleapis.com/v1beta/" + model + ":generateContent",
                        {
                            method: "POST",
                            headers: { "Content-Type": "application/json", "x-goog-api-key": key.trim() },
                            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
                            signal: controller.signal
                        }
                    );
                    // Let body-read aborts reach the timeout handler. Parsing invalid JSON
                    // remains a separate, sanitized INVALID_RESPONSE case.
                    const responseBody = await upstream.text();
                    let data = null;
                    try {
                        data = responseBody ? JSON.parse(responseBody) : null;
                    } catch {
                        // The response body was received but was not valid JSON.
                    }
                    if (upstream.ok && data) {
                        attemptSucceeded = true;
                        return new Response(JSON.stringify(data), { status: 200, headers: corsHeaders });
                    }
                    lastResponse = upstream;
                    lastFailureCode = upstream.ok
                        ? "INVALID_RESPONSE"
                        : getGeminiProviderStatus(data, upstream.status);
                    dependencies.logServerDiagnostic("warn", "gemini_provider_failed",
                        new Error("Gemini upstream response was unsuccessful."));
                } catch (error) {
                    lastResponse = null;
                    lastFailureCode = didTimeout ? "DEADLINE_EXCEEDED" : "NETWORK_ERROR";
                    dependencies.logServerDiagnostic("error", "gemini_provider_failed", error);
                } finally {
                    if (timeoutId !== undefined) clearTimeout(timeoutId);
                    try {
                        dependencies.recordProviderMetric?.(
                            attemptSucceeded ? "provider_request" : "provider_failure",
                            {
                                provider: "gemini",
                                durationMs: Math.max(0, Date.now() - attemptStartedAt),
                                success: attemptSucceeded
                            }
                        );
                    } catch {
                        // Observability must never change provider request outcomes.
                    }
                }

                const retryable = lastResponse === null ||
                    RETRYABLE_GEMINI_STATUS_CODES.has(lastResponse.status);
                if (retryable) {
                    if (attempt < GEMINI_RETRY_DELAYS_MS.length) {
                        const fallbackDelay = GEMINI_RETRY_DELAYS_MS[attempt];
                        const delayMs = lastResponse
                            ? getGeminiRetryDelayMs(lastResponse, fallbackDelay)
                            : fallbackDelay;
                        if (delayMs !== null) {
                            await new Promise((resolve) => setTimeout(resolve, delayMs));
                            continue;
                        }
                    }
                    // A transient provider outage is not a model-selection failure.
                    // Stop after bounded retries instead of immediately fanning out
                    // requests across alternative models on the same overloaded API.
                    return createFailureResponse();
                }
                if (lastResponse?.status === 404) {
                    // Only an unavailable model ID advances to the next allowlisted model.
                    tryNextModel = true;
                    break;
                }
                // Invalid credentials, rejected prompts and malformed success payloads
                // are permanent for this request and must not trigger more provider calls.
                return createFailureResponse();
            }
            if (!tryNextModel) break;
        }
        return createFailureResponse();
    }

    if (action === "provider-quote") {
        const provider = url.searchParams.get("provider");
        if (!symbol) return new Response(JSON.stringify({ error: "Missing required 'symbol' parameter." }), {
            status: 400, headers: corsHeaders
        });
        let endpoint;
        const headers = /** @type {Record<string, string>} */ ({
            "Accept": "application/json", "User-Agent": dependencies.userAgent
        });
        let providerName;
        if (provider === "finnhub") {
            const key = env.FINNHUB_KEY || env.FINNHUB_API_KEY;
            if (!key) return new Response(JSON.stringify({ error: "Finnhub provider key is not configured." }), {
                status: 500, headers: corsHeaders
            });
            providerName = "Finnhub";
            endpoint = "https://finnhub.io/api/v1/quote?symbol=" + encodeURIComponent(symbol);
            headers["X-Finnhub-Token"] = key;
        } else if (provider === "twelvedata") {
            const key = env.TWELVE_KEY || env.TWELVEDATA_KEY;
            if (!key) return new Response(JSON.stringify({ error: "Twelve Data provider key is not configured." }), {
                status: 500, headers: corsHeaders
            });
            providerName = "Twelve Data";
            endpoint = "https://api.twelvedata.com/quote?symbol=" + encodeURIComponent(symbol) +
                "&apikey=" + encodeURIComponent(key);
        } else {
            return new Response(JSON.stringify({ error: "Unsupported quote provider." }), { status: 400, headers: corsHeaders });
        }
        try {
            const cacheProvider = provider === "finnhub" ? "finnhub" : "twelvedata";
            const data = await dependencies.withProviderCache(cacheProvider, symbol, async () => {
                const upstream = await dependencies.fetchWithTimeout(endpoint, { headers });
                const payload = await upstream.json().catch(() => null);
                if (!upstream.ok) throw Object.assign(
                    new Error(payload?.error || providerName + " returned HTTP " + upstream.status + "."),
                    { status: upstream.status, headers: upstream.headers }
                );
                if (!payload || typeof payload !== "object") throw new Error(providerName + " returned an invalid response.");
                return payload;
            });
            return new Response(JSON.stringify(data), { headers: corsHeaders });
        } catch (error) {
            const status = providerErrorStatus(error);
            const responseHeaders = { ...corsHeaders };
            const retryAfterSeconds = providerRetryAfterSeconds(error);
            if (retryAfterSeconds !== null) responseHeaders["Retry-After"] = String(retryAfterSeconds);
            dependencies.logServerDiagnostic("warn", "provider_quote_failed", error);
            return jsonError(status === 429
                ? providerName + " quote is rate limited; retry later."
                : providerName + " quote is temporarily unavailable.", status, responseHeaders);
        }
    }

    if (action === "provider-history") {
        const ticker = symbol.trim();
        const resolution = url.searchParams.get("resolution") || "D";
        const from = Number(url.searchParams.get("from"));
        const to = Number(url.searchParams.get("to"));
        const supported = new Set(["1", "5", "15", "30", "60", "D", "W", "M"]);
        const key = env.FINNHUB_KEY || env.FINNHUB_API_KEY;
        if (!ticker || ticker.includes(",") || !/^[A-Z0-9.^=-]{1,20}$/.test(ticker)) {
            return jsonError("A single valid historical symbol is required.", 400, corsHeaders);
        }
        if (!supported.has(resolution)) return jsonError("Unsupported Finnhub candle resolution.", 400, corsHeaders);
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from <= 0 || to <= from ||
            to - from > 20 * 366 * 86400) {
            return jsonError("Historical date range is invalid or exceeds the 20-year limit.", 400, corsHeaders);
        }
        if (!key) return jsonError("Finnhub provider key is not configured.", 503, corsHeaders);
        try {
            const nowSeconds = Math.floor(Date.now() / 1000);
            const completedResolution = resolution === "D"
                ? to <= nowSeconds - 24 * 60 * 60
                : resolution === "W"
                    ? to <= nowSeconds - 8 * 24 * 60 * 60
                    : resolution === "M"
                        ? to <= nowSeconds - 32 * 24 * 60 * 60
                        : false;
            const data = await dependencies.withProviderCache("finnhub_history",
                [ticker.toUpperCase(), resolution, from, to].join(":"), async () => {
                    const endpoint = new URL("https://finnhub.io/api/v1/stock/candle");
                    endpoint.searchParams.set("symbol", ticker);
                    endpoint.searchParams.set("resolution", resolution);
                    endpoint.searchParams.set("from", String(from));
                    endpoint.searchParams.set("to", String(to));
                    const upstream = await dependencies.fetchWithTimeout(endpoint.toString(), {
                        headers: {
                            "Accept": "application/json", "User-Agent": dependencies.userAgent, "X-Finnhub-Token": key
                        }
                    });
                    const raw = await upstream.json().catch(() => null);
                    if (!upstream.ok) throw Object.assign(
                        new Error("Finnhub historical data is temporarily unavailable."), { status: upstream.status }
                    );
                    if (!raw || raw.s !== "ok" || !Array.isArray(raw.t) || !Array.isArray(raw.c) ||
                        raw.t.length !== raw.c.length || raw.t.length > 20_000) {
                        throw Object.assign(new Error("Finnhub returned invalid historical candles."), { status: 502 });
                    }
                    /** @type {Array<Record<string, number>>} */
                    const points = [];
                    for (let index = 0; index < raw.t.length; index += 1) {
                        const seconds = Number(raw.t[index]), close = Number(raw.c[index]);
                        if (!Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isFinite(close) || close <= 0) continue;
                        const point = { timestamp: seconds * 1000, price: close };
                        for (const [field, values] of [["open", raw.o], ["high", raw.h], ["low", raw.l], ["volume", raw.v]]) {
                            const value = Array.isArray(values) ? Number(values[index]) : NaN;
                            if (Number.isFinite(value) && (field === "volume" ? value >= 0 : value > 0)) point[field] = value;
                        }
                        points.push(point);
                    }
                    if (!points.length) throw Object.assign(
                        new Error("Finnhub returned no valid historical prices."), { status: 502 }
                    );
                    points.sort((left, right) => left.timestamp - right.timestamp);
                    return {
                        ok: true,
                        provider: "Finnhub",
                        symbol: ticker.toUpperCase(),
                        interval: resolution,
                        observedAt: points[points.length - 1].timestamp,
                        receivedAt: Date.now(),
                        points
                    };
                }, {
                    ttlMs: completedResolution ? 24 * 60 * 60 * 1000 : 5 * 60 * 1000,
                    ...(completedResolution ? { persist: true } : {}),
                    includeCacheMetadata: true
                });
            // Preserve the original provider receipt timestamp on a cache hit.
            return new Response(JSON.stringify(data), { headers: corsHeaders });
        } catch (error) {
            const status = providerErrorStatus(error);
            return jsonError(status === 429
                ? "Finnhub historical data is rate limited; retry later."
                : "Finnhub historical data is temporarily unavailable.", status, corsHeaders);
        }
    }

    if (action === "market-calendar") {
        const requestedExchange = (url.searchParams.get("exchange") || "").trim().toUpperCase();
        const exchangeCodes = /** @type {Record<string, string>} */ ({
            US: "US", NASDAQ: "US", NYSE: "US", LSE: "L", XETRA: "DE", TSX: "TO", TSE: "T", HKEX: "HK"
        });
        const providerExchange = exchangeCodes[requestedExchange];
        const key = env.FINNHUB_KEY || env.FINNHUB_API_KEY;
        if (!providerExchange) return jsonError("Unsupported market calendar exchange.", 400, corsHeaders);
        if (!key) return jsonError("Finnhub provider key is not configured.", 503, corsHeaders);
        try {
            const [holidayPayload, statusPayload] = await Promise.all([
                dependencies.withProviderCache("finnhub_calendar", providerExchange, async () => {
                    const endpoint = new URL("https://finnhub.io/api/v1/stock/market-holiday");
                    endpoint.searchParams.set("exchange", providerExchange);
                    const upstream = await dependencies.fetchWithTimeout(endpoint.toString(), {
                        headers: {
                            "Accept": "application/json", "User-Agent": dependencies.userAgent, "X-Finnhub-Token": key
                        }
                    });
                    const raw = /** @type {unknown} */ (await upstream.json().catch(() => null));
                    if (!upstream.ok || !isRecord(raw) || raw.exchange !== providerExchange ||
                        typeof raw.timezone !== "string" || !Array.isArray(raw.data)) {
                        throw Object.assign(new Error("Finnhub exchange holiday calendar is temporarily unavailable."),
                            { status: upstream.status === 429 ? 429 : 502 });
                    }
                    return /** @type {FinnhubHolidayPayload} */ (raw);
                }, { persist: true, ttlMs: 24 * 60 * 60 * 1000, includeCacheMetadata: true }),
                dependencies.withProviderCache("finnhub_market_status", providerExchange, async () => {
                    const endpoint = new URL("https://finnhub.io/api/v1/stock/market-status");
                    endpoint.searchParams.set("exchange", providerExchange);
                    const upstream = await dependencies.fetchWithTimeout(endpoint.toString(), {
                        headers: {
                            "Accept": "application/json", "User-Agent": dependencies.userAgent, "X-Finnhub-Token": key
                        }
                    });
                    const raw = /** @type {unknown} */ (await upstream.json().catch(() => null));
                    if (!upstream.ok || !isRecord(raw) || raw.exchange !== providerExchange ||
                        typeof raw.timezone !== "string" || !Number.isFinite(Number(raw.t))) {
                        throw Object.assign(new Error("Finnhub current market status is temporarily unavailable."),
                            { status: upstream.status === 429 ? 429 : 502 });
                    }
                    return /** @type {FinnhubMarketStatusPayload} */ (raw);
                })
            ]);
            if (holidayPayload.timezone !== statusPayload.timezone) {
                throw Object.assign(new Error("Finnhub exchange calendar timezone sources disagree."), { status: 502 });
            }
            const holidayRows = /** @type {FinnhubHolidayPayload} */ (holidayPayload).data;
            const events = holidayRows.slice(0, 300).flatMap((row) => {
                if (!isRecord(row) || typeof row.atDate !== "string" || !isValidDateOnly(row.atDate)) return [];
                const eventName = typeof row.eventName === "string" && row.eventName.length <= 100 ? row.eventName : null;
                const tradingHour = typeof row.tradingHour === "string" && row.tradingHour.length <= 32 ? row.tradingHour : "";
                let earlyCloseMinute = /** @type {number | null} */ (null);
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
                    date: row.atDate, name: eventName, tradingHour: tradingHour || null,
                    kind: earlyCloseMinute === null ? "CLOSED" : "EARLY_CLOSE", earlyCloseMinute
                }];
            });
            const holidays = events.filter((event) => event.kind === "CLOSED").map((event) => event.date);
            const earlyCloses = Object.fromEntries(events
                .filter((event) => event.kind === "EARLY_CLOSE" && event.earlyCloseMinute !== null)
                .map((event) => [event.date, event.earlyCloseMinute]));
            return new Response(JSON.stringify({
                ok: true, provider: "Finnhub", exchange: requestedExchange, providerExchange,
                timeZone: holidayPayload.timezone, receivedAt: Date.now(), events, holidays, earlyCloses,
                marketStatus: {
                    isOpen: statusPayload.isOpen === true,
                    session: typeof statusPayload.session === "string" ? statusPayload.session : null,
                    holiday: typeof statusPayload.holiday === "string" ? statusPayload.holiday : null,
                    timeZone: statusPayload.timezone,
                    timestamp: Number(statusPayload.t) * 1000
                }
            }), { headers: corsHeaders });
        } catch (error) {
            const status = providerErrorStatus(error);
            return jsonError(status === 429
                ? "Finnhub exchange calendar is rate limited; retry later."
                : "Finnhub exchange calendar is temporarily unavailable.", status, corsHeaders);
        }
    }
    return null;
}
