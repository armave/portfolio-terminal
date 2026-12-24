import { requestTradeNet } from "../src/services/freedomTradeNet.js";
import { normalizeTradeNetHistoricalFxResponse } from "../src/services/tradeNetHistoricalFx.js";
import { sanitizeFreedomMarketDepth } from "../src/services/freedomMarketDepth.js";
import { createTradeNetSafeError, getTradeNetErrorResponse } from "./tradenetErrors.js";
import { isValidDateOnly, jsonError, validSymbolList } from "./httpSecurity.js";
import { classifyTradeNetLoginHttpFailure, classifyTradeNetLoginPayloadFailure } from "./tradenetLogin.js";
import {
  createTradeNetWebSocketHandshakeError,
  getTradeNetWebSocketHandshakeStatus,
  openTradeNetWebSocket
} from "./tradenetWs.js";
import { fetchAllTradeNetCashflows, formatTradeNetHistoryDate } from "./tradeNetHistory.js";

/** @typedef {import("../src/types/workerContracts").FreedomRouteDependencies} FreedomRouteDependencies */
/** @typedef {import("../src/types/workerContracts").WorkerAccountRole} WorkerAccountRole */
/**
 * Create the TradeNet route handlers with the signed Durable Object boundaries
 * supplied by the Worker composition root.
 *
 * @param {FreedomRouteDependencies} dependencies
 */
/** @typedef {Error & {status?: number, diagnostics?: unknown, freedomDiagnosticSid?: string}} TradeNetRouteError */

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

export function normalizeFreedomUsMarketPhase(value) {
    const code = String(value || "").trim().toUpperCase().replaceAll(" ", "").replaceAll("_", "").replaceAll("-", "");
    if (["PREV", "PRE", "PREPRE", "PREMARKET"].includes(code)) return "PREMARKET";
    if (["OPEN", "REGULAR", "MARKET", "TRADING"].includes(code)) return "MARKET";
    if (["POST", "POSTPOST", "POSTMARKET", "AFTER", "AFTERHOURS"].includes(code)) return "POSTMARKET";
    if (["CLOSE", "CLOSED"].includes(code)) return "CLOSED";
    return null;
}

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
            // TradeNet documents pos[].market_value and pos[].s as position market values.
            market_value: numberOrNull(row.market_value) ?? numberOrNull(row.s),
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

export function sanitizeFreedomBrokerReportNetAssets(response, reportDate, receivedAt = Date.now()) {
    const isDateOnly = value => {
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const timestamp = Date.parse(value + "T00:00:00.000Z");
        return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
    };
    if (!isDateOnly(reportDate)) throw new Error("TradeNet broker report date is invalid.");
    if (!Number.isSafeInteger(receivedAt) || receivedAt <= 0) throw new Error("TradeNet broker report receipt time is invalid.");

    const report = response?.result?.data?.report ??
        response?.data?.report ??
        response?.result?.report ??
        response?.report;
    const account = report?.account;
    const netAssetsValue = account?.net_assets;
    if (netAssetsValue === null || netAssetsValue === undefined ||
        (typeof netAssetsValue === "string" && netAssetsValue.trim() === "")) {
        throw new Error("TradeNet broker report is missing net_assets.");
    }

    let netAssets;
    if (typeof netAssetsValue === "number") {
        if (!Number.isFinite(netAssetsValue)) throw new Error("TradeNet broker report net_assets is invalid.");
        netAssets = netAssetsValue;
    } else if (typeof netAssetsValue === "string") {
        const normalizedNetAssets = netAssetsValue.trim();
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(normalizedNetAssets)) {
            throw new Error("TradeNet broker report net_assets is invalid.");
        }
        netAssets = Number(normalizedNetAssets);
        if (!Number.isFinite(netAssets)) throw new Error("TradeNet broker report net_assets is invalid.");
    } else {
        // JavaScript coerces [] and false to zero; only numeric values or numeric strings are valid.
        throw new Error("TradeNet broker report net_assets is invalid.");
    }

    const snapshot = account?.positions_from_ts?.ps;
    if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.acc) || !Array.isArray(snapshot.pos)) {
        throw new Error("TradeNet broker report account snapshot is incomplete.");
    }
    const currencyValue = account.net_assets_currency ?? account.currency ?? account.curr;
    const explicitCurrency = typeof currencyValue === "string" ? currencyValue.trim().toUpperCase() : "";
    const balanceCurrencies = [...new Set(snapshot.acc
        .filter(row => row && typeof row === "object" && !Array.isArray(row) && typeof row.curr === "string")
        .map(row => row.curr.trim().toUpperCase())
        .filter(value => /^[A-Z]{3}$/.test(value)))];
    const currency = explicitCurrency || (balanceCurrencies.length === 1 ? balanceCurrencies[0] : "");
    if (!/^[A-Z]{3}$/.test(currency) || currency !== "USD") {
        throw new Error("TradeNet broker report net_assets currency is unavailable or not USD.");
    }

    return {
        reportDate,
        timestamp: Date.parse(reportDate + "T00:00:00.000Z"),
        netAssets,
        currency: "USD",
        source: "tradenet-broker-report",
        reportType: "account_at_end",
        timePeriod: "23:59:59",
        receivedAt
    };
}

export function createFreedomRouteHandlers(dependencies) {
  /**
   * @param {string} message
   * @returns {TradeNetRouteError}
   */
  function createTradeNetRouteError(message) {
    return /** @type {TradeNetRouteError} */ (new Error(message));
  }

  const {
    getPortfolioStateStub,
    getBrokerStreamStub,
    ensureBrokerStreamCooldownMigrated,
    withProviderCache,
    fetchWithTimeout,
    logServerDiagnostic
  } = dependencies;


async function createFreedomDiagnosticSessionDirect(env) {
    if (!env.FREEDOM_LOGIN || !env.FREEDOM_PASSWORD) {
        throw createTradeNetSafeError("missing_secrets");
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
        throw classifyTradeNetLoginHttpFailure(response.status, payload);
    }
    if (!payload || payload.success !== true || payload.logged !== true ||
        typeof payload.SID !== "string" || payload.SID.length < 10 || payload.real !== true) {
        throw classifyTradeNetLoginPayloadFailure(response.status, payload);
    }
    return payload.SID;
}

async function ensureFreedomTradeNetSession(env, corsHeaders) {
    const stub = getBrokerStreamStub(env);
    if (!stub) return jsonError("TradeNet stream service is unavailable.", 503, corsHeaders);

    try {
        const migrationFailure = await ensureBrokerStreamCooldownMigrated(env, corsHeaders);
        if (migrationFailure) return migrationFailure;
        const response = await stub.fetch("https://broker-stream.internal/internal/freedom-tradenet-session", {
            method: "GET",
            headers: { "Cache-Control": "no-store" }
        });
        const payload = await response.json().catch(() => null);
        if (response.ok && payload?.ok === true && typeof payload.sid === "string" && payload.sid.length >= 10) {
            return null;
        }
        const safeError = getTradeNetErrorResponse({ status: response.status || 502, diagnostics: payload?.diagnostics });
        const headers = new Headers(corsHeaders);
        const retryAfter = Number(response.headers.get("Retry-After"));
        const retryAfterSeconds = safeError.diagnostics?.retryAfterSeconds ??
            (Number.isSafeInteger(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 604800) : null);
        if (retryAfterSeconds !== null) headers.set("Retry-After", String(retryAfterSeconds));
        return new Response(JSON.stringify({
            ok: false,
            provider: "Freedom TradeNet",
            error: safeError.message,
            diagnostics: safeError.diagnostics
        }), { status: safeError.status, headers });
    } catch {
        return jsonError("TradeNet session service is unavailable.", 503, corsHeaders);
    }
}

async function createFreedomDiagnosticSession(env, corsHeaders) {
    const stub = getBrokerStreamStub(env);
    if (!stub) {
        const localOrTest = env?.ENVIRONMENT === undefined ||
            env.ENVIRONMENT === "test" || env.ENVIRONMENT === "development";
        if (localOrTest) {
            // Unit tests and local diagnostics may omit the isolated stream binding.
            return createFreedomDiagnosticSessionDirect(env);
        }
        throw createTradeNetRouteError("TradeNet stream service is unavailable.");
    }
    const migrationFailure = await ensureBrokerStreamCooldownMigrated(env, corsHeaders);
    if (migrationFailure) {
        const payload = /** @type {Record<string, unknown> | null} */ (
            await migrationFailure.clone().json().catch(() => null)
        );
        const error = createTradeNetRouteError(typeof payload?.error === "string" ? payload.error : "TradeNet cooldown migration failed.");
        error.status = migrationFailure.status;
        error.diagnostics = payload?.diagnostics ?? null;
        throw error;
    }
    const response = await stub.fetch("https://broker-stream.internal/internal/freedom-tradenet-session", {
        method: "GET",
        headers: { "Cache-Control": "no-store" }
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.ok !== true || typeof payload.sid !== "string" || payload.sid.length < 10) {
        const error = createTradeNetRouteError(
            typeof payload?.error === "string" ? payload.error : "TradeNet session broker could not provide an authenticated session."
        );
        error.status = response.status || 502;
        error.diagnostics = payload?.diagnostics || null;
        throw error;
    }
    return payload.sid;
}

async function invalidateFreedomDiagnosticSession(env, sid) {
    if (!sid) return;
    try {
        const stub = getBrokerStreamStub(env);
        if (!stub) return;
        await stub.fetch("https://broker-stream.internal/internal/freedom-tradenet-session/invalidate", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
            body: JSON.stringify({ sid })
        });
    } catch {
        // The next request can still recover after the in-memory cache expires.
    }
}

async function diagnoseFreedomOrdersStream(env, corsHeaders) {
    const sid = await createFreedomDiagnosticSession(env, corsHeaders);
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

        openTradeNetWebSocket(sid, abortController.signal).then(response => {
            if (settled) {
                try { response.webSocket?.close(1000, "Diagnostic already finished"); } catch { /* ignore close races */ }
                return;
            }
            diagnostics.handshakeResponseReceived = true;
            diagnostics.handshakeStatus = getTradeNetWebSocketHandshakeStatus(response.status);
            socket = response.webSocket || null;
            if (!socket) {
                const status = diagnostics.handshakeStatus;
                const error = /** @type {TradeNetRouteError} */ (createTradeNetWebSocketHandshakeError(status));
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
                            const error = createTradeNetRouteError("TradeNet authenticated a demo or non-production session.");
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
                        diagnostics.ordersPreview = safeOrders.slice(0, 10).map(({ order_id: _order_id, ...order }) => order);
                    } else if (eventName === "error") {
                        const payloadText = typeof packet[1] === "string" ? packet[1] : "";
                        diagnostics.serverErrorCategory = /sid|session|auth|login|unauthori[sz]ed|expired/i.test(payloadText)
                            ? "auth_or_session_rejected" : "upstream_error";
                        diagnostics.phase = "server_error";
                        const error = createTradeNetRouteError(diagnostics.serverErrorCategory === "auth_or_session_rejected"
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
                const error = createTradeNetRouteError("TradeNet WebSocket opened, but the orders subscription could not be sent.");
                error.status = 502;
                diagnostics.phase = "subscription_send_failed";
                finish(error);
            }
        }).catch(() => {
            if (settled) return;
            diagnostics.phase = abortController.signal.aborted ? "handshake_timeout" : "websocket_handshake_failed";
            const error = createTradeNetRouteError(abortController.signal.aborted
                ? "TradeNet WebSocket handshake timed out."
                : "TradeNet WebSocket handshake failed before a connection was opened.");
            error.status = abortController.signal.aborted ? 504 : 502;
            finish(error);
        });
    });
}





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
    collectWindowMs = 0,
    corsHeaders
) {
    const sid = await createFreedomDiagnosticSession(env, corsHeaders);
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

        openTradeNetWebSocket(sid, abortController.signal).then(response => {
            if (settled) {
                try { response.webSocket?.close(1000, "Diagnostic already finished"); } catch { /* ignore close races */ }
                return;
            }
            diagnostics.handshakeResponseReceived = true;
            diagnostics.handshakeStatus = getTradeNetWebSocketHandshakeStatus(response.status);
            socket = response.webSocket || null;
            if (!socket) {
                const status = diagnostics.handshakeStatus;
                const error = /** @type {TradeNetRouteError} */ (createTradeNetWebSocketHandshakeError(status));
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
                            const error = createTradeNetRouteError("TradeNet authenticated a demo or non-production session.");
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
                                    throw createTradeNetSafeError("market_depth_snapshot_oversized");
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
                        const error = createTradeNetRouteError(diagnostics.serverErrorCategory === "auth_or_session_rejected"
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
                const error = createTradeNetRouteError("TradeNet WebSocket opened, but the " + eventName + " subscription could not be sent.");
                error.status = 502;
                diagnostics.phase = "subscription_send_failed";
                finish(error);
            }
        }).catch(() => {
            if (settled) return;
            diagnostics.phase = abortController.signal.aborted ? "handshake_timeout" : "websocket_handshake_failed";
            const error = createTradeNetRouteError(abortController.signal.aborted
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
        throw createTradeNetSafeError("quote_stream_symbol_mismatch");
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





  /**
   * Issue one-use tickets only after the ordinary Worker authentication and
   * role checks have succeeded. The DO revalidates the signed internal request.
   *
   * @param {Request} request
   * @param {Env} env
   * @param {URL} url
   * @param {string | null} action
   * @param {WorkerAccountRole} accountRole
   * @param {string} accountId
   * @param {Record<string, string>} corsHeaders
   * @returns {Promise<Response | null>}
   */
  async function handleFreedomStreamTicketRoute(request, env, url, action, accountRole, accountId, corsHeaders) {
    if (!["freedom-account-stream-ticket", "freedom-market-depth-stream-ticket", "freedom-quote-stream-ticket"].includes(action || "")) {
      return null;
    }
    const streamStub = getBrokerStreamStub(env);
    if (!streamStub) {
      return jsonError("BROKER_STREAM_DO binding is missing.", 500, corsHeaders);
    }
    const sessionUnavailable = await ensureFreedomTradeNetSession(env, corsHeaders);
    if (sessionUnavailable) return sessionUnavailable;

    if (action === "freedom-account-stream-ticket") {
      if (!accountId || accountRole !== "admin") {
        return jsonError("An administrator portfolio account is required for private account updates.", 403, corsHeaders);
      }
      const ticketResponse = await streamStub.fetch(new Request(
        "https://broker-stream.internal/internal/freedom-account-stream-ticket",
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
      const ticketPayload = /** @type {Record<string, unknown> | null} */ (
        await ticketResponse.json().catch(() => null)
      );
      if (!ticketResponse.ok || ticketPayload?.ok !== true || typeof ticketPayload.ticket !== "string") {
        return jsonError(
          typeof ticketPayload?.error === "string" ? ticketPayload.error : "Could not create an account stream ticket.",
          ticketResponse.status || 502,
          corsHeaders
        );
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
      if (!accountId || accountRole !== "admin") {
        return jsonError("An administrator account is required for Market Depth.", 403, corsHeaders);
      }
      const rawSymbol = url.searchParams.get("symbol") || "";
      const normalized = rawSymbol.trim().toUpperCase();
      const requestedSymbol = normalized && !normalized.includes(".") ? `${normalized}.US` : normalized;
      if (!/^[A-Z0-9.^=-]{1,32}$/.test(requestedSymbol)) {
        return jsonError("Provide one valid ticker for Market Depth.", 400, corsHeaders);
      }
      const ticketResponse = await streamStub.fetch(new Request(
        "https://broker-stream.internal/internal/freedom-market-depth-stream-ticket",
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
      const ticketPayload = /** @type {Record<string, unknown> | null} */ (
        await ticketResponse.json().catch(() => null)
      );
      if (!ticketResponse.ok || ticketPayload?.ok !== true ||
          typeof ticketPayload.ticket !== "string" || typeof ticketPayload.symbol !== "string") {
        return jsonError(
          typeof ticketPayload?.error === "string" ? ticketPayload.error : "Could not create a Market Depth stream ticket.",
          ticketResponse.status || 502,
          corsHeaders
        );
      }
      return new Response(JSON.stringify({
        ok: true,
        provider: "Freedom TradeNet",
        ticket: ticketPayload.ticket,
        expiresAt: ticketPayload.expiresAt,
        symbol: ticketPayload.symbol
      }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
    }

    const rawSymbols = url.searchParams.get("symbols") || "";
    if (!validSymbolList(rawSymbols)) {
      return jsonError("Provide 1–10 valid ticker symbols for the quote stream.", 400, corsHeaders);
    }
    if (!accountId || !["admin", "guest"].includes(accountRole)) {
      return jsonError("An authenticated portfolio account is required for the quote stream.", 401, corsHeaders);
    }
    const symbols = [...new Set(rawSymbols.split(",").map(value => {
      const normalized = value.trim().toUpperCase();
      return normalized && !normalized.includes(".") ? normalized + ".US" : normalized;
    }))];
    const ticketResponse = await streamStub.fetch(new Request(
      "https://broker-stream.internal/internal/freedom-quote-stream-ticket",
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
    const ticketPayload = /** @type {Record<string, unknown> | null} */ (
      await ticketResponse.json().catch(() => null)
    );
    if (!ticketResponse.ok || ticketPayload?.ok !== true || typeof ticketPayload.ticket !== "string") {
      return jsonError(
        typeof ticketPayload?.error === "string" ? ticketPayload.error : "Could not create a quote stream ticket.",
        ticketResponse.status || 502,
        corsHeaders
      );
    }
    return new Response(JSON.stringify({
      ok: true,
      provider: "Freedom TradeNet",
      ticket: ticketPayload.ticket,
      expiresAt: ticketPayload.expiresAt,
      symbols
    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
  }

  /**
   * Route the browser upgrade to the isolated broker-stream namespace. The
   * one-use ticket was minted by an authenticated request and is consumed
   * before the Durable Object accepts the persistent socket.
   *
   * @param {Request} request
   * @param {URL} incomingUrl
   * @param {Env} env
   * @param {Record<string, string>} corsHeaders
   * @returns {Promise<Response | null>}
   */
  async function handleFreedomWebSocketUpgradeRoute(request, incomingUrl, env, corsHeaders) {
    const routes = {
      "freedom-quote-socket": {
        path: "/internal/freedom-quote-stream-socket",
        event: "tradenet_quote_stream_failed",
        failure: "Could not establish the TradeNet quote socket."
      },
      "freedom-account-socket": {
        path: "/internal/freedom-account-stream-socket",
        event: "tradenet_account_stream_failed",
        failure: "Could not establish the TradeNet account socket."
      },
      "freedom-market-depth-socket": {
        path: "/internal/freedom-market-depth-stream-socket",
        event: "tradenet_market_depth_stream_failed",
        failure: "Could not establish the TradeNet Market Depth socket."
      }
    };
    const route = routes[incomingUrl.searchParams.get("action") || ""];
    if (!route) return null;
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return jsonError("A WebSocket upgrade is required.", 426, corsHeaders);
    }
    const ticket = incomingUrl.searchParams.get("ticket") || "";
    if (!/^[a-f0-9]{64}$/i.test(ticket)) {
      return jsonError("A valid one-use stream ticket is required.", 401, corsHeaders);
    }
    const streamStub = getBrokerStreamStub(env);
    if (!streamStub) return jsonError("BROKER_STREAM_DO binding is missing.", 500, corsHeaders);

    try {
      const socketUrl = new URL("https://broker-stream.internal" + route.path);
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
      logServerDiagnostic("error", route.event, error);
      return jsonError(route.failure, 502, corsHeaders);
    }
  }

  /**
   * Read-only TradeNet REST and diagnostic action routes.
   *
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
  async function handleFreedomRoute(request, env, incomingUrl, action, symbol, accountRole, accountId, corsHeaders) {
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
                    const upstreamStatus = Number(error?.status);
                    const safeStatus = [401, 403, 429].includes(upstreamStatus) ? upstreamStatus : 502;
                    const safeError = getTradeNetErrorResponse({ status: safeStatus, diagnostics: error?.diagnostics });
                    return jsonError(
                        safeError.message,
                        safeError.status,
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
                    const result = await diagnoseFreedomOrdersStream(env, corsHeaders);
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
                    const safeError = getTradeNetErrorResponse(error);
                    return new Response(JSON.stringify({
                        ok: false,
                        error: safeError.message,
                        diagnostics: safeError.diagnostics || null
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
                    const result = await diagnoseFreedomEventStream(env, eventName, false, subscriptionData, undefined, 0, corsHeaders);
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
                    const safeError = getTradeNetErrorResponse(error);
                    return new Response(JSON.stringify({
                        ok: false,
                        event: eventName,
                        error: safeError.message,
                        diagnostics: safeError.diagnostics || null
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
                        8000,
                        corsHeaders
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
                    const safeError = getTradeNetErrorResponse(error, status);
                    return new Response(JSON.stringify({
                        ok: false,
                        provider: "Freedom TradeNet",
                        symbol: requestedSymbol,
                        error: safeError.message
                    }), { status: safeError.status, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                }
            }

            // Compact public US-equities status for admin and guest workspaces.
            // Raw market rows, schedules, account data, and diagnostics stay server-side.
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
                    if (error?.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, error.freedomDiagnosticSid);
                    }
                    const upstreamStatus = Number(error?.status);
                    const status = [401, 403, 423, 429, 503].includes(upstreamStatus) ? upstreamStatus : 502;
                    const headers = new Headers(corsHeaders);
                    headers.set("Cache-Control", "no-store");
                    const safeError = getTradeNetErrorResponse(error, status);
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
            if (action === "freedom-portfolio-snapshot") {
                try {
                    const result = await diagnoseFreedomEventStream(env, "portfolio", true, undefined, undefined, 0, corsHeaders);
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
                        throw createTradeNetSafeError("portfolio_snapshot_incomplete");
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
                    const safeError = getTradeNetErrorResponse(error, status);
                    const retryAfterSeconds = safeError.diagnostics?.retryAfterSeconds;
                    if (retryAfterSeconds) headers.set("Retry-After", String(retryAfterSeconds));
                    return new Response(JSON.stringify({
                        ok: false,
                        error: safeError.message,
                        ...(safeError.diagnostics ? { diagnostics: safeError.diagnostics } : {})
                    }), { status: safeError.status, headers });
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
                    const result = await diagnoseFreedomEventStream(env, "quotes", true, [quoteSymbol], undefined, 0, corsHeaders);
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
                    const safeError = getTradeNetErrorResponse(error, status);
                    return new Response(JSON.stringify({
                        ok: false,
                        provider: "Freedom TradeNet",
                        symbol: quoteSymbol,
                        error: safeError.message,
                        diagnostics: safeError.diagnostics || quoteStreamDiagnostics
                    }), { status: safeError.status, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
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
                    return jsonError(getTradeNetErrorResponse(error).message, 502, corsHeaders);
                }
                // Keep the gateway envelope shallow: the frontend normalizer expects
                // data.result.ps, not data.data.result.ps.
                return new Response(JSON.stringify({
                    ok: true,
                    provider: "Freedom TradeNet",
                    data: data.data
                }), { headers: corsHeaders });
            }

            // Stored broker-reported Net Assets history is available only to administrators.
            if (action === "freedom-net-assets-history") {
                if (request.method !== "GET") {
                    return jsonError("Broker Net Assets history only supports GET.", 405, {
                        ...corsHeaders, "Cache-Control": "no-store"
                    });
                }
                if (accountRole !== "admin" || !accountId) {
                    return jsonError("An administrator portfolio account is required for broker reports.", 403, {
                        ...corsHeaders, "Cache-Control": "no-store"
                    });
                }
                // Production history is owned by the v3 BrokerStreamDO. Do not fall back
                // to the v1 portfolio namespace for this new persistence contract.
                if (!env?.BROKER_STREAM_DO) {
                    return jsonError("Broker Net Assets history storage is unavailable.", 503, {
                        ...corsHeaders, "Cache-Control": "no-store"
                    });
                }
                try {
                    const stub = getBrokerStreamStub(env);
                    if (!stub) throw new Error("Broker stream storage is unavailable.");
                    const response = await stub.fetch(new Request(
                        "https://broker-stream.internal/internal/freedom-net-assets-observations"
                    ));
                    const payload = await response.json().catch(() => null);
                    if (!response.ok || payload?.ok !== true || !Array.isArray(payload.observations)) {
                        throw new Error("Broker Net Assets history is unavailable.");
                    }
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        observations: payload.observations
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                } catch {
                    return jsonError("Broker Net Assets history is temporarily unavailable.", 503, {
                        ...corsHeaders, "Cache-Control": "no-store"
                    });
                }
            }

            // Historical Net Assets comes directly from the broker's end-of-day report.
            // The command, report block, and time cut are fixed server-side.
            if (action === "freedom-net-assets-report") {
                if (request.method !== "GET") {
                    return jsonError("Historical Net Assets reports only support GET.", 405, corsHeaders);
                }
                if (accountRole !== "admin" || !accountId) {
                    return jsonError("An administrator portfolio account is required for broker reports.", 403, corsHeaders);
                }
                const reportDate = incomingUrl.searchParams.get("date") || "";
                if (!isValidDateOnly(reportDate)) {
                    return jsonError("Provide one valid report date in YYYY-MM-DD format.", 400, corsHeaders);
                }
                if (!env.FREEDOM_PUBLIC_KEY || !env.FREEDOM_PRIVATE_KEY) {
                    return jsonError("Freedom broker-report credentials are not configured in the Worker.", 503, corsHeaders);
                }
                const endAt = Date.parse(reportDate + "T00:00:00.000Z");
                const dateStart = new Date(endAt - 86_400_000).toISOString().slice(0, 10);
                try {
                    const rawReport = await requestTradeNet(env, "getBrokerReport", {
                        date_start: dateStart,
                        date_end: reportDate,
                        time_period: "23:59:59",
                        type: "account_at_end"
                    });
                    const observation = sanitizeFreedomBrokerReportNetAssets(rawReport, reportDate, Date.now());
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        observation
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                } catch (error) {
                    const safeError = getTradeNetErrorResponse(error, 502);
                    return jsonError(safeError.message, safeError.status, {
                        ...corsHeaders,
                        "Cache-Control": "no-store"
                    });
                }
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
                    const upstreamStatus = Number(error?.status);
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
                    if (action !== "freedom-news" || upstreamStatus !== 404) throw error;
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
                    return jsonError(getTradeNetErrorResponse(error).message, 502, corsHeaders);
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
                    return jsonError(getTradeNetErrorResponse(error).message, 502, corsHeaders);
                }
            }


    return null;
  }

  async function captureScheduledBrokerNetAssets(env, reportDate) {
    if (!isValidDateOnly(reportDate)) {
      throw createTradeNetRouteError("Scheduled broker report date is invalid.");
    }
    if (!env.FREEDOM_PUBLIC_KEY || !env.FREEDOM_PRIVATE_KEY) {
      const error = createTradeNetRouteError("Freedom broker-report credentials are not configured in the Worker.");
      error.status = 503;
      throw error;
    }

    // Reuse the canonical v3 session owner and its one-time v1 cooldown migration.
    // This preflight fails closed for provider lockouts and never invents retry timing.
    const sessionFailure = await ensureFreedomTradeNetSession(env, {});
    if (sessionFailure) {
      const payload = await sessionFailure.clone().json().catch(() => null);
      const error = createTradeNetRouteError(
        typeof payload?.error === "string" ? payload.error : "TradeNet session preflight failed."
      );
      error.status = sessionFailure.status;
      error.diagnostics = payload?.diagnostics ?? null;
      throw error;
    }

    const endAt = Date.parse(reportDate + "T00:00:00.000Z");
    const dateStart = new Date(endAt - 86_400_000).toISOString().slice(0, 10);
    try {
      const rawReport = await requestTradeNet(env, "getBrokerReport", {
        date_start: dateStart,
        date_end: reportDate,
        time_period: "23:59:59",
        type: "account_at_end"
      });
      return sanitizeFreedomBrokerReportNetAssets(rawReport, reportDate, Date.now());
    } catch (error) {
      const safeError = getTradeNetErrorResponse(error, 502);
      const normalized = createTradeNetRouteError(safeError.message);
      normalized.status = safeError.status;
      normalized.diagnostics = safeError.diagnostics;
      throw normalized;
    }
  }

  return {
    handleFreedomRoute,
    handleFreedomStreamTicketRoute,
    handleFreedomWebSocketUpgradeRoute,
    captureScheduledBrokerNetAssets
  };
}
