// @ts-check

import { jsonError } from "./httpSecurity.js";

/** @typedef {{
 * fetchWithTimeout: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
 * withProviderCache: (provider: string, key: string, fetcher: () => Promise<unknown>, options?: {
 *   persist?: boolean, ttlMs?: number, staleIfErrorMs?: number, includeCacheMetadata?: boolean
 * }) => Promise<unknown>,
 * logServerDiagnostic: (level: string, event: string, error: unknown) => void,
 * getYahooCredentials: () => Promise<{ cookie: string, crumb: string }>,
 * normalizeMarketState: (value: unknown) => string,
 * isValidDateOnly: (value: unknown) => boolean,
 * validSymbolList: (symbol: string) => boolean,
 * maxTickers: number,
 * userAgent: string
 * }} MarketDataDispatchDependencies
 */

/** @param {unknown} value @returns {Record<string, unknown> | null} */
function asRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? /** @type {Record<string, unknown>} */ (value)
        : null;
}

/** @param {Record<string, unknown> | null} source @param {string} key @returns {Record<string, unknown> | null} */
function childRecord(source, key) {
    return asRecord(source?.[key]);
}

/** @param {Record<string, unknown> | null} source @param {string} key @returns {unknown} */
function field(source, key) {
    return source?.[key];
}

/** @param {Record<string, unknown> | null} source @param {string} key @returns {unknown} */
function rawField(source, key) {
    return childRecord(source, key)?.raw ?? null;
}

/** @param {unknown} value @returns {string | null} */
function safeText(value) {
    return typeof value === "string" && value.length <= 64 ? value : null;
}

/** @param {unknown} value @returns {number | null} */
function safeNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Fetch and validate one Finnhub market-event feed.
 * @param {"earnings" | "dividends" | "splits"} feed
 * @param {string} ticker
 * @param {string} fromDate
 * @param {string} toDate
 * @param {string} key
 * @param {MarketDataDispatchDependencies} dependencies
 * @returns {Promise<unknown[]>}
 */
async function fetchMarketEventFeed(feed, ticker, fromDate, toDate, key, dependencies) {
    const cacheKey = [feed, ticker, fromDate, toDate].join(":");
    const result = await dependencies.withProviderCache("finnhub_events", cacheKey, async () => {
        const endpoint = new URL(
            feed === "earnings"
                ? "https://finnhub.io/api/v1/calendar/earnings"
                : feed === "dividends"
                    ? "https://finnhub.io/api/v1/stock/dividend"
                    : "https://finnhub.io/api/v1/stock/split"
        );
        endpoint.searchParams.set("symbol", ticker);
        endpoint.searchParams.set("from", fromDate);
        endpoint.searchParams.set("to", toDate);
        const response = await dependencies.fetchWithTimeout(endpoint.toString(), {
            headers: {
                "Accept": "application/json",
                "User-Agent": dependencies.userAgent,
                "X-Finnhub-Token": key
            }
        });
        if (!response.ok) {
            throw Object.assign(new Error("Finnhub event feed unavailable"), {
                status: response.status,
                headers: response.headers
            });
        }
        const raw = await response.json().catch(() => null);
        if (feed !== "earnings") {
            if (Array.isArray(raw)) return raw;
            throw Object.assign(new Error("Invalid " + feed + " response"), { status: 502 });
        }
        const calendar = field(asRecord(raw), "earningsCalendar");
        if (Array.isArray(calendar)) return calendar;
        throw Object.assign(new Error("Invalid earnings response"), { status: 502 });
    }, { persist: true, ttlMs: 3 * 60 * 60 * 1000 });
    return Array.isArray(result) ? result : [];
}

/**
 * Normalize one provider event list and require an exact provider symbol/date match.
 * @param {unknown[]} rows
 * @param {string} ticker
 * @param {MarketDataDispatchDependencies} dependencies
 * @param {(row: Record<string, unknown>, symbol: string, date: string) => unknown[]} normalize
 * @returns {unknown[]}
 */
function normalizeMarketEventRows(rows, ticker, dependencies, normalize) {
    return rows.slice(0, 200).flatMap((value) => {
        const row = asRecord(value);
        if (!row) return [];
        const rowSymbol = safeText(row.symbol)?.trim().toUpperCase();
        const date = safeText(row.date);
        if (rowSymbol !== ticker.toUpperCase() || !date || !dependencies.isValidDateOnly(date)) return [];
        return normalize(row, rowSymbol, date);
    });
}

/** @param {Record<string, unknown>} row @param {string} symbol @param {string} date */
function normalizeEarningsEvent(row, symbol, date) {
    return [{
        symbol, date, hour: safeText(row.hour),
        epsActual: safeNumber(row.epsActual), epsEstimate: safeNumber(row.epsEstimate),
        revenueActual: safeNumber(row.revenueActual), revenueEstimate: safeNumber(row.revenueEstimate),
        quarter: safeNumber(row.quarter), year: safeNumber(row.year), currency: safeText(row.currency)
    }];
}

/** @param {Record<string, unknown>} row @param {string} symbol @param {string} date */
function normalizeDividendEvent(row, symbol, date) {
    return [{
        symbol, date, amount: safeNumber(row.amount), adjustedAmount: safeNumber(row.adjustedAmount),
        payDate: safeText(row.payDate), recordDate: safeText(row.recordDate),
        declarationDate: safeText(row.declarationDate), currency: safeText(row.currency),
        frequency: safeNumber(row.freq)
    }];
}

/** @param {Record<string, unknown>} row @param {string} symbol @param {string} date */
function normalizeSplitEvent(row, symbol, date) {
    const fromFactor = safeNumber(row.fromFactor);
    const toFactor = safeNumber(row.toFactor);
    if (fromFactor === null || fromFactor <= 0 || toFactor === null ||
        toFactor <= 0 || fromFactor === toFactor) return [];
    return [{ symbol, date, fromFactor, toFactor }];
}

/**
 * Validate the required symbol and date range for the Finnhub event route.
 * @param {URL} url
 * @param {string} symbol
 * @param {Record<string, string>} corsHeaders
 * @param {MarketDataDispatchDependencies} dependencies
 * @returns {{ ticker: string, fromDate: string, toDate: string } | Response}
 */
function validateMarketEventsQuery(url, symbol, corsHeaders, dependencies) {
    const ticker = symbol.trim();
    const fromDate = url.searchParams.get("from");
    const toDate = url.searchParams.get("to");
    if (!ticker || ticker.includes(",") || !/^[A-Z0-9.^=-]{1,20}$/.test(ticker)) {
        return jsonError("A single valid market-events symbol is required.", 400, corsHeaders);
    }
    if (fromDate === null || toDate === null ||
        !dependencies.isValidDateOnly(fromDate) || !dependencies.isValidDateOnly(toDate) ||
        toDate < fromDate ||
        Date.parse(toDate + "T00:00:00Z") - Date.parse(fromDate + "T00:00:00Z") > 366 * 86_400_000) {
        return jsonError("Market-event date range must be valid YYYY-MM-DD dates within one year.", 400, corsHeaders);
    }
    return { ticker, fromDate, toDate };
}

/**
 * Route for bounded, read-only Finnhub corporate-event data.
 * @param {Env} env
 * @param {URL} url
 * @param {string | null} action
 * @param {string} symbol
 * @param {Record<string, string>} corsHeaders
 * @param {MarketDataDispatchDependencies} dependencies
 * @returns {Promise<Response | null>}
 */
export async function handleMarketEventsRoute(env, url, action, symbol, corsHeaders, dependencies) {
    if (action !== "market-events") return null;
    const query = validateMarketEventsQuery(url, symbol, corsHeaders, dependencies);
    if (query instanceof Response) return query;
    const key = env.FINNHUB_KEY || env.FINNHUB_API_KEY;
    if (!key) return jsonError("Finnhub provider key is not configured.", 503, corsHeaders);

    const feedResults = await Promise.allSettled([
        fetchMarketEventFeed("earnings", query.ticker, query.fromDate, query.toDate, key, dependencies),
        fetchMarketEventFeed("dividends", query.ticker, query.fromDate, query.toDate, key, dependencies),
        fetchMarketEventFeed("splits", query.ticker, query.fromDate, query.toDate, key, dependencies)
    ]);
    const earningsAvailable = feedResults[0].status === "fulfilled";
    const dividendsAvailable = feedResults[1].status === "fulfilled";
    const corporateActionsAvailable = feedResults[2].status === "fulfilled";
    if (!earningsAvailable && !dividendsAvailable && !corporateActionsAvailable) {
        return jsonError("Finnhub market events are temporarily unavailable.", 502, corsHeaders);
    }

    const earningsRows = feedResults[0].status === "fulfilled" ? feedResults[0].value : [];
    const dividendRows = feedResults[1].status === "fulfilled" ? feedResults[1].value : [];
    const splitRows = feedResults[2].status === "fulfilled" ? feedResults[2].value : [];
    const earnings = normalizeMarketEventRows(earningsRows, query.ticker, dependencies, normalizeEarningsEvent);
    const dividends = normalizeMarketEventRows(dividendRows, query.ticker, dependencies, normalizeDividendEvent);
    const corporateActions = normalizeMarketEventRows(splitRows, query.ticker, dependencies, normalizeSplitEvent);

    return new Response(JSON.stringify({
        ok: true, provider: "Finnhub", symbol: query.ticker, from: query.fromDate, to: query.toDate,
        receivedAt: Date.now(), earnings, dividends, corporateActions,
        earningsAvailable, dividendsAvailable, corporateActionsAvailable
    }), { headers: corsHeaders });
}

/**
 * Decode Yahoo's chart response and return its meta and quote arrays.
 * @param {unknown} raw
 * @returns {{ meta: Record<string, unknown> | null, timestamps: unknown[], closes: unknown[] }}
 */
function readYahooChart(raw) {
    const chartRoot = childRecord(asRecord(raw), "chart");
    const chartResults = field(chartRoot, "result");
    const chart = Array.isArray(chartResults) ? asRecord(chartResults[0]) : null;
    if (!chart) {
        const chartError = childRecord(chartRoot, "error");
        throw new Error(String(field(chartError, "description") || "Yahoo returned no chart quote."));
    }
    const timestampsValue = field(chart, "timestamp");
    const quoteValues = field(childRecord(chart, "indicators"), "quote");
    const quote = Array.isArray(quoteValues) ? asRecord(quoteValues[0]) : null;
    const closesValue = field(quote, "close");
    return {
        meta: childRecord(chart, "meta"),
        timestamps: Array.isArray(timestampsValue) ? timestampsValue : [],
        closes: Array.isArray(closesValue) ? closesValue : []
    };
}

/**
 * Pick the latest finite positive close and its matching timestamp.
 * @param {unknown[]} closes
 * @param {unknown[]} timestamps
 * @returns {{ price: number | null, timestamp: unknown }}
 */
function lastValidYahooClose(closes, timestamps) {
    for (let index = closes.length - 1; index >= 0; index -= 1) {
        const close = closes[index];
        if (typeof close === "number" && Number.isFinite(close) && close > 0) {
            return { price: close, timestamp: timestamps[index] || null };
        }
    }
    return { price: null, timestamp: null };
}

/**
 * Select a session price, preserving pre/post/regular market precedence.
 * @param {Record<string, unknown> | null} meta
 * @param {string} marketState
 * @param {number | null} lastPrice
 */
function getYahooSessionPrice(meta, marketState, lastPrice) {
    const regularPrice = field(meta, "regularMarketPrice") ?? lastPrice;
    const preMarketPrice = field(meta, "preMarketPrice") ?? null;
    const postMarketPrice = field(meta, "postMarketPrice") ?? null;
    const sessionPrice = marketState === "PRE"
        ? (preMarketPrice ?? lastPrice ?? regularPrice)
        : marketState === "POST"
            ? (postMarketPrice ?? lastPrice ?? regularPrice)
            : (regularPrice ?? lastPrice);
    if (typeof sessionPrice !== "number" || !Number.isFinite(sessionPrice) || sessionPrice <= 0) {
        throw new Error("Yahoo returned no valid quote price.");
    }
    return { sessionPrice, preMarketPrice, postMarketPrice };
}

function getYahooSessionChange(meta, marketState, regularKey, preMarketKey, postMarketKey) {
    const rawValue = marketState === "PRE"
        ? field(meta, preMarketKey)
        : marketState === "POST" ? field(meta, postMarketKey) : field(meta, regularKey);
    return typeof rawValue === "number" && Number.isFinite(rawValue) ? rawValue : null;
}

/**
 * Convert a Yahoo chart price payload into the application quote shape.
 * @param {unknown} raw
 * @param {string} ticker
 * @param {MarketDataDispatchDependencies} dependencies
 */
function normalizeYahooChartQuote(raw, ticker, dependencies) {
    const chart = readYahooChart(raw);
    const meta = chart.meta;
    const last = lastValidYahooClose(chart.closes, chart.timestamps);
    const marketState = dependencies.normalizeMarketState(field(meta, "marketState"));
    const prices = getYahooSessionPrice(meta, marketState, last.price);
    const change = getYahooSessionChange(meta, marketState, "regularMarketChange", "preMarketChange", "postMarketChange");
    const changePercent = getYahooSessionChange(
        meta, marketState, "regularMarketChangePercent", "preMarketChangePercent", "postMarketChangePercent"
    );
    return {
        symbol: ticker,
        price: {
            current: prices.sessionPrice,
            previousClose: field(meta, "chartPreviousClose") ?? field(meta, "previousClose") ?? null,
            change,
            changePercent,
            preMarketPrice: prices.preMarketPrice,
            postMarketPrice: prices.postMarketPrice,
            regularMarketTime: field(meta, "regularMarketTime") ?? last.timestamp ?? null,
            preMarketTime: field(meta, "preMarketTime") ?? last.timestamp ?? null,
            postMarketTime: field(meta, "postMarketTime") ?? last.timestamp ?? null,
            marketState
        }
    };
}

/**
 * Return the cached lightweight Yahoo quote for one ticker.
 * @param {string} ticker
 * @param {MarketDataDispatchDependencies} dependencies
 */
async function fetchCachedYahooQuote(ticker, dependencies) {
    return dependencies.withProviderCache("yahoo_quote", ticker, async () => {
        const yahooUrl = "https://query1.finance.yahoo.com/v8/finance/chart/" +
            encodeURIComponent(ticker) + "?range=1d&interval=1m&includePrePost=true";
        const response = await dependencies.fetchWithTimeout(yahooUrl, {
            headers: { "User-Agent": dependencies.userAgent }
        });
        if (!response.ok) throw new Error("Yahoo quote returned HTTP " + response.status);
        return normalizeYahooChartQuote(await response.json(), ticker, dependencies);
    });
}

/**
 * Route for lightweight Yahoo chart quotes used by the high-frequency market flow.
 * @param {string | null} action
 * @param {string} symbol
 * @param {Record<string, string>} corsHeaders
 * @param {MarketDataDispatchDependencies} dependencies
 * @returns {Promise<Response | null>}
 */
export async function handleYahooQuoteRoute(action, symbol, corsHeaders, dependencies) {
    if (action !== "quote") return null;
    const tickers = symbol.split(",").map(value => value.trim()).filter(Boolean);
    if (!tickers.length || tickers.length > dependencies.maxTickers || !dependencies.validSymbolList(symbol)) {
        return jsonError("No valid symbols provided.", 400, corsHeaders);
    }

    const results = await Promise.all(tickers.map(async (ticker) => {
        try {
            return await fetchCachedYahooQuote(ticker, dependencies);
        } catch (error) {
            dependencies.logServerDiagnostic("warn", "yahoo_quote_failed", error);
            return { symbol: ticker, error: "Yahoo quote is temporarily unavailable." };
        }
    }));
    return new Response(JSON.stringify(tickers.length === 1 ? results[0] : results), { headers: corsHeaders });
}

/**
 * Decode the Yahoo quoteSummary envelope into its stable, allowlisted research shape.
 * @param {unknown} raw
 * @param {string} ticker
 * @param {MarketDataDispatchDependencies} dependencies
 */
function normalizeYahooResearchPayload(raw, ticker, dependencies) {
    const quoteSummary = childRecord(asRecord(raw), "quoteSummary");
    const summaryResults = field(quoteSummary, "result");
    const result = Array.isArray(summaryResults) ? asRecord(summaryResults[0]) : null;
    if (!result || Object.keys(result).length === 0) {
        throw Object.assign(new Error("Yahoo returned an invalid quoteSummary response."), { status: 502 });
    }

    const price = childRecord(result, "price");
    const summaryDetail = childRecord(result, "summaryDetail");
    const keyStatistics = childRecord(result, "defaultKeyStatistics");
    const financialData = childRecord(result, "financialData");
    const calendarEvents = childRecord(result, "calendarEvents");
    const earnings = childRecord(calendarEvents, "earnings");
    const upgradeHistory = childRecord(result, "upgradeDowngradeHistory");
    const historyValue = field(upgradeHistory, "history");
    const history = Array.isArray(historyValue) ? historyValue : [];
    const upgradesDowngrades = history.slice(0, 5).map((item) => {
        const entry = asRecord(item);
        return {
            firm: field(entry, "firm"),
            toGrade: field(entry, "toGrade"),
            fromGrade: field(entry, "fromGrade"),
            action: field(entry, "action")
        };
    });
    const earningsDatesValue = field(earnings, "earningsDate");
    const earningsDates = Array.isArray(earningsDatesValue) ? earningsDatesValue : [];

    return {
        symbol: ticker,
        price: {
            current: rawField(price, "regularMarketPrice"),
            previousClose: rawField(price, "regularMarketPreviousClose"),
            change: rawField(price, "regularMarketChange"),
            changePercent: rawField(price, "regularMarketChangePercent"),
            preMarketPrice: rawField(price, "preMarketPrice"),
            preMarketChange: rawField(price, "preMarketChange"),
            preMarketChangePercent: rawField(price, "preMarketChangePercent"),
            postMarketPrice: rawField(price, "postMarketPrice"),
            postMarketChange: rawField(price, "postMarketChange"),
            postMarketChangePercent: rawField(price, "postMarketChangePercent"),
            regularMarketTime: rawField(price, "regularMarketTime"),
            preMarketTime: rawField(price, "preMarketTime"),
            postMarketTime: rawField(price, "postMarketTime"),
            marketState: dependencies.normalizeMarketState(field(price, "marketState"))
        },
        valuation: {
            peTrailing: rawField(summaryDetail, "trailingPE"),
            peForward: rawField(summaryDetail, "forwardPE"),
            pegRatio: rawField(keyStatistics, "pegRatio"),
            shortPercentOfFloat: field(childRecord(keyStatistics, "shortPercentOfFloat"), "fmt") ?? null,
            priceToBook: rawField(keyStatistics, "priceToBook")
        },
        financialHealth: {
            profitMargin: field(childRecord(financialData, "profitMargins"), "fmt") ?? null,
            returnOnEquity: field(childRecord(financialData, "returnOnEquity"), "fmt") ?? null,
            totalDebt: rawField(financialData, "totalDebt")
        },
        analystTargets: {
            mean: rawField(financialData, "targetMeanPrice"),
            high: rawField(financialData, "targetHighPrice"),
            low: rawField(financialData, "targetLowPrice"),
            median: rawField(financialData, "targetMedianPrice"),
            numberOfAnalysts: rawField(financialData, "numberOfAnalystOpinions"),
            consensusRecommendation: field(financialData, "recommendationKey") ?? null
        },
        calendar: {
            earningsDate: field(asRecord(earningsDates[0]), "fmt") ?? null
        },
        upgradesDowngrades
    };
}

/**
 * Fetch one cached Yahoo quoteSummary document with the existing freshness policy.
 * @param {string} ticker
 * @param {MarketDataDispatchDependencies} dependencies
 */
async function fetchCachedYahooResearch(ticker, dependencies, getCredentials) {
    return dependencies.withProviderCache("yahoo_deep", ticker, async () => {
        const credentials = await getCredentials();
        const yahooUrl = "https://query1.finance.yahoo.com/v10/finance/quoteSummary/" +
            encodeURIComponent(ticker) +
            "?modules=price,summaryDetail,defaultKeyStatistics,financialData,recommendationTrend,upgradeDowngradeHistory,calendarEvents&crumb=" +
            encodeURIComponent(credentials.crumb);
        const response = await dependencies.fetchWithTimeout(yahooUrl, {
            headers: { "User-Agent": dependencies.userAgent, "Cookie": credentials.cookie }
        });
        if (!response.ok) {
            throw Object.assign(new Error("Yahoo quoteSummary upstream response was unsuccessful."), {
                status: response.status, headers: response.headers
            });
        }
        return normalizeYahooResearchPayload(await response.json(), ticker, dependencies);
    }, {
        persist: true,
        ttlMs: 6 * 60 * 60 * 1000,
        staleIfErrorMs: 18 * 60 * 60 * 1000,
        includeCacheMetadata: true
    });
}

/**
 * Final default fallback for the legacy Yahoo quoteSummary research response.
 * @param {string} symbol
 * @param {Record<string, string>} corsHeaders
 * @param {MarketDataDispatchDependencies} dependencies
 * @returns {Promise<Response>}
 */
export async function handleYahooDeepResearchRoute(symbol, corsHeaders, dependencies) {
    if (!symbol) {
        return new Response(JSON.stringify({ error: "Missing required 'symbol' or 'action' parameter." }), {
            status: 400, headers: corsHeaders
        });
    }
    const tickers = symbol.split(",").map(value => value.trim()).filter(Boolean);
    if (!tickers.length || tickers.length > dependencies.maxTickers || !dependencies.validSymbolList(symbol)) {
        return new Response(JSON.stringify({ error: "No valid symbols provided." }), {
            status: 400, headers: corsHeaders
        });
    }

    /** @type {Promise<{ cookie: string, crumb: string }> | null} */
    let yahooCredentialsPromise = null;
    const getCredentials = () => yahooCredentialsPromise ??= dependencies.getYahooCredentials();
    const results = await Promise.all(tickers.map(async (ticker) => {
        const normalizedTicker = ticker.trim().toUpperCase();
        try {
            return await fetchCachedYahooResearch(normalizedTicker, dependencies, getCredentials);
        } catch (error) {
            dependencies.logServerDiagnostic("warn", "yahoo_quote_summary_failed", error);
            return { symbol: normalizedTicker, error: "Yahoo quote details are temporarily unavailable." };
        }
    }));
    return new Response(JSON.stringify(tickers.length === 1 ? results[0] : results), { headers: corsHeaders });
}
