// @ts-check

import { requestTradeNet } from "../src/services/freedomTradeNet.js";
import { normalizeTradeNetHistoricalFxResponse } from "../src/services/tradeNetHistoricalFx.js";
import { formatTradeNetHistoryDate } from "./tradeNetHistory.js";
import { createTradeNetSafeError, getTradeNetErrorResponse } from "./tradenetErrors.js";
import { isValidDateOnly, jsonError } from "./httpSecurity.js";
import { selectFreedomUsMarketStatus } from "./freedomSanitizers.js";

/** @typedef {import("../src/types/workerContracts").FreedomRouteDependencies} FreedomRouteDependencies */
/** @typedef {import("../src/types/workerContracts").WorkerAccountRole} WorkerAccountRole */
/** @typedef {Error & {status?:number, diagnostics?:unknown, freedomDiagnosticSid?:string, retryAfterSeconds?:number}} TradeNetRouteError */
/** @typedef {ReturnType<typeof import("./freedomStreamRoutes.js").createFreedomStreamRouteHandlers>} FreedomStreamRoutes */

function tradeNetFailureResponse(error, corsHeaders) {
  const safeError = getTradeNetErrorResponse(error, 502);
  const headers = new Headers(corsHeaders);
  headers.set("Cache-Control", "no-store");
  const retryAfterSeconds = safeError.diagnostics?.retryAfterSeconds;
  if (retryAfterSeconds) headers.set("Retry-After", String(retryAfterSeconds));
  return new Response(JSON.stringify({
    ok: false,
    error: safeError.message,
    ...(safeError.diagnostics ? { diagnostics: safeError.diagnostics } : {})
  }), { status: safeError.status, headers });
}

/**
 * @param {FreedomRouteDependencies} dependencies
 * @param {FreedomStreamRoutes} streamRoutes
 */
export function createFreedomMarketDataRouteHandlers(dependencies, streamRoutes) {
  const { getPortfolioStateStub, withProviderCache, fetchWithTimeout, logServerDiagnostic } = dependencies;
  const { diagnoseFreedomEventStream, invalidateFreedomDiagnosticSession } = streamRoutes;

  /**
   * @param {Request} request
   * @param {Env} env
   * @param {URL} incomingUrl
   * @param {string | null} action
   * @param {string} symbol
   * @param {WorkerAccountRole} accountRole
   * @param {string} accountId
   * @param {Record<string, string>} corsHeaders
   * @returns {Promise<Response | null>}
   */
  async function handleFreedomMarketDataRoute(request, env, incomingUrl, action, symbol, accountRole, accountId, corsHeaders) {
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
                if (!fxStub) {
                    return jsonError("Historical FX rate protection is temporarily unavailable.", 503, corsHeaders);
                }
                let archiveReadResponse;
                try {
                    archiveReadResponse = await fxStub.fetch(new Request(
                        "https://portfolio-state.internal/internal/historical-fx-cache",
                        {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ mode: "archive-read", key: cacheKey })
                        }
                    ));
                } catch {
                    logServerDiagnostic("error", "historical_fx_archive_read_failed");
                    return jsonError("Historical FX archive is temporarily unavailable.", 503, corsHeaders);
                }
                /** @type {{ status?: string, value?: unknown } | null} */
                let archived = null;
                try {
                    archived = await archiveReadResponse.json();
                } catch {
                    archived = null;
                }
                if (!archiveReadResponse.ok || !archived || typeof archived.status !== "string" || !["archived", "miss"].includes(archived.status)) {
                    return jsonError("Historical FX archive is temporarily unavailable.", 503, corsHeaders);
                }
                if (archived.status === "archived" && archived.value) {
                    return new Response(JSON.stringify({
                        ok: true, provider: "Freedom TradeNet", cached: true, archived: true, data: archived.value
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                }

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
                } catch {
                    logServerDiagnostic("error", "historical_fx_cache_reservation_failed");
                    return jsonError("Historical FX rate protection is temporarily unavailable.", 503, corsHeaders);
                }
                const prepared = await prepareResponse.json().catch(() => null);
                if (!prepareResponse.ok || !prepared || typeof prepared.status !== "string") {
                    return jsonError("Historical FX rate protection is temporarily unavailable.", 503, corsHeaders);
                }
                if (prepared.status === "cached" && prepared.value) {
                    // Promote complete transient entries into the immutable archive
                    // without consuming another upstream provider request.
                    let archiveStored = false;
                    try {
                        const archiveResponse = await fxStub.fetch(new Request(
                            "https://portfolio-state.internal/internal/historical-fx-cache",
                            {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ mode: "archive-store", key: cacheKey, value: prepared.value })
                            }
                        ));
                        /** @type {{ ok?: boolean } | null} */
                        let archiveResult = null;
                        try {
                            archiveResult = await archiveResponse.json();
                        } catch {
                            archiveResult = null;
                        }
                        archiveStored = archiveResponse.ok && archiveResult?.ok === true;
                    } catch {
                        logServerDiagnostic("warn", "historical_fx_archive_promotion_failed");
                    }
                    return new Response(JSON.stringify({
                        ok: true, provider: "Freedom TradeNet", cached: true, archived: archiveStored, data: prepared.value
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
                    const ttlMs = data.quality === "complete" ? 24 * 60 * 60 * 1000 : data.quality === "unavailable" ? 180_000 : 60_000;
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
                            logServerDiagnostic("warn", "historical_fx_cache_store_failed");
                        }
                    } catch {
                        // Reservation already consumed the upstream quota; returning
                        // this validated response is safe even if caching failed.
                        logServerDiagnostic("warn", "historical_fx_cache_store_failed");
                    }
                    const archiveEligible = data.quality === "complete" &&
                        data.rates.length > 0 &&
                        data.rates.every(rate =>
                            rate.quality === "complete" &&
                            rate.status === "available" &&
                            rate.freshness === "same-date" &&
                            rate.carriedForward === false &&
                            rate.effectiveDate === data.requestedDate &&
                            typeof rate.rate === "number" && Number.isFinite(rate.rate) && rate.rate > 0 &&
                            rate.sources.length > 0 &&
                            rate.sourceTitles.length === rate.sources.length &&
                            rate.sourceTitles.every(title => typeof title === "string" && title.trim().length > 0)
                        );
                    let archiveStored = false;
                    if (archiveEligible) {
                        try {
                            const archiveResponse = await fxStub.fetch(new Request(
                                "https://portfolio-state.internal/internal/historical-fx-cache",
                                {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({ mode: "archive-store", key: cacheKey, value: data })
                                }
                            ));
                            /** @type {{ ok?: boolean } | null} */
                            let archiveResult = null;
                            try {
                                archiveResult = await archiveResponse.json();
                            } catch {
                                archiveResult = null;
                            }
                            archiveStored = archiveResponse.ok && archiveResult?.ok === true;
                            if (!archiveStored) logServerDiagnostic("warn", "historical_fx_archive_store_failed");
                        } catch {
                            logServerDiagnostic("warn", "historical_fx_archive_store_failed");
                        }
                    }
                    return new Response(JSON.stringify({
                        ok: true, provider: "Freedom TradeNet", cached: false, archived: archiveStored, data
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                } catch (error) {
                    return tradeNetFailureResponse(error, corsHeaders);
                }
            }

            // Read-only Freedom TradeNet connectivity probe. Never accepts a command from the client.

            if (action === "freedom-market-status") {
                try {
                    const result = await diagnoseFreedomEventStream(env, "markets", false, undefined, undefined, 0, corsHeaders);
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
                    const routeError = /** @type {TradeNetRouteError} */ (error);
                    if (routeError.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, routeError.freedomDiagnosticSid);
                    }
                    const upstreamStatus = Number(routeError.status);
                    const status = [400, 401, 403, 423, 429, 502, 503, 504].includes(upstreamStatus) ? upstreamStatus : 502;
                    const headers = new Headers(corsHeaders);
                    headers.set("Cache-Control", "no-store");
                    const safeError = getTradeNetErrorResponse(routeError, status);
                    const retryAfterSeconds = safeError.diagnostics?.retryAfterSeconds;
                    if (retryAfterSeconds) headers.set("Retry-After", String(retryAfterSeconds));
                    return new Response(JSON.stringify({
                        ok: false,
                        error: safeError.message,
                        ...(safeError.diagnostics ? { diagnostics: safeError.diagnostics } : {})
                    }), { status: safeError.status, headers });
                }
            }

            // Admin-only sanitized, fully-loaded portfolio event snapshot for read-only REST reconciliation.

            if (["freedom-quote", "freedom-news", "freedom-history", "freedom-hloc"].includes(action ?? "")) {
                if (!symbol || symbol.includes(",")) {
                    return jsonError("A single valid symbol is required for Freedom market data.", 400, corsHeaders);
                }
                const command = action === "freedom-quote" ? "getStockQuotesJson" : action === "freedom-news" ? "getNews" : "getHloc";
                if (!env.FREEDOM_PUBLIC_KEY || !env.FREEDOM_PRIVATE_KEY) {
                    return tradeNetFailureResponse(createTradeNetSafeError("api_secrets_missing", 503, {
                        phase: "api_signing",
                        reason: "credentials_missing",
                        requestCommand: command
                    }), corsHeaders);
                }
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
                    const routeError = /** @type {TradeNetRouteError} */ (error);
                    // TradeNet's getNews endpoint currently returns HTTP 404 on some
                    // deployments/accounts. Keep the news UI usable via the existing
                    // Finnhub provider, but do not mask quote/history errors.
                    const upstreamStatus = Number(routeError.status);
                    if (action !== "freedom-news" || upstreamStatus !== 404) {
                        if (action === "freedom-quote") logServerDiagnostic("warn", "tradenet_quote_request_failed");
                        return tradeNetFailureResponse(error, corsHeaders);
                    }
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
    return null;
  }

  return { handleFreedomMarketDataRoute };
}
