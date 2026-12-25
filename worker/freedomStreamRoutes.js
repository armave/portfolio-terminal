// @ts-check

import { sanitizeFreedomMarketDepth } from "../src/services/freedomMarketDepth.js";
import { getTradeNetErrorResponse } from "./tradenetErrors.js";
import { jsonError } from "./httpSecurity.js";
import { createFreedomStreamProxy } from "./freedomStreamProxy.js";
import { createFreedomStreamTicketHandlers } from "./freedomStreamTickets.js";

/** @typedef {import("../src/types/workerContracts").FreedomRouteDependencies} FreedomRouteDependencies */
/** @typedef {import("../src/types/workerContracts").WorkerAccountRole} WorkerAccountRole */
/** @typedef {Error & {status?: number, diagnostics?: unknown, freedomDiagnosticSid?: string, retryAfterSeconds?: number}} TradeNetRouteError */
/** @typedef {Record<string, unknown> & {endpoint:string, phase:string, handshakeResponseReceived:boolean, handshakeStatus:number|null, connectionOpened:boolean, ordersSubscriptionSent:boolean, userDataReceived:boolean, isDemo:boolean|null, sessionMode:string|null, ordersEventReceived:boolean, ordersPayloadType:string|null, ordersPayloadItemKeys:string[], ordersPreviewCount:number, ordersPreview:Record<string, unknown>[], ordersTradeOrdersCount:number, ordersTradeCount:number, ordersTradeItemKeys:string[], ordersTradePreview:Record<string, unknown>[], messageCount:number, parseErrorCount:number, eventCounts:Record<string, number>, serverErrorCategory:"auth_or_session_rejected"|"upstream_error"|null, socketErrorObserved:boolean, closeCode:number|null}} FreedomOrdersDiagnostics */
/** @typedef {FreedomOrdersDiagnostics & {ordersSnapshot:ReturnType<typeof sanitizeFreedomActiveOrders>["orders"], tradesSnapshot:ReturnType<typeof sanitizeFreedomActiveOrders>["trades"], elapsedMs:number}} FreedomOrdersResult */
/** @typedef {Record<string, unknown> & {endpoint:string, requestedEvent:string, subscriptionEvent:string, responseEvent:string, phase:string, handshakeResponseReceived:boolean, handshakeStatus:number|null, connectionOpened:boolean, subscriptionSent:boolean, userDataReceived:boolean, isDemo:boolean|null, sessionMode:string|null, eventReceived:boolean, messageCount:number, parseErrorCount:number, eventCounts:Record<string, number>, serverErrorCategory:"auth_or_session_rejected"|"upstream_error"|null, socketErrorObserved:boolean, closeCode:number|null}} FreedomEventDiagnostics */
/** @typedef {FreedomEventDiagnostics & {eventSummary:Record<string, unknown>|null, eventPayload?:unknown, collectionDurationMs?:number, elapsedMs:number}} FreedomEventResult */

/**
 * Create the authenticated TradeNet diagnostics, ticket, and WebSocket route handlers.
 * @param {FreedomRouteDependencies} dependencies
 */

/**
 * Dispatch the public stream routes while keeping session/proxy and ticket
 * handling in separate, testable modules.
 * @param {FreedomRouteDependencies} dependencies
 */
export function createFreedomStreamRouteHandlers(dependencies) {
  const proxy = createFreedomStreamProxy(dependencies);
  const ticketHandlers = createFreedomStreamTicketHandlers(dependencies, proxy);
  const {
    createTradeNetRouteError,
    ensureFreedomTradeNetSession,
    invalidateFreedomDiagnosticSession,
    diagnoseFreedomOrdersStream,
    diagnoseFreedomEventStream,
    sanitizeFreedomStreamQuote
  } = proxy;
  const { handleFreedomStreamTicketRoute, handleFreedomWebSocketUpgradeRoute } = ticketHandlers;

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
  async function handleFreedomStreamRoute(request, env, incomingUrl, action, symbol, accountRole, accountId, corsHeaders) {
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
                    const routeError = /** @type {TradeNetRouteError} */ (error);
                    if (routeError.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, routeError.freedomDiagnosticSid);
                    }
                    const safeError = getTradeNetErrorResponse(routeError);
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
                    const routeError = /** @type {TradeNetRouteError} */ (error);
                    if (routeError.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, routeError.freedomDiagnosticSid);
                    }
                    const safeError = getTradeNetErrorResponse(routeError);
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
                            const depthPayload = /** @type {Record<string, unknown>} */ (payload);
                            const sourceRows = field => Array.isArray(depthPayload[field])
                                ? depthPayload[field]
                                : field === "del" && typeof depthPayload[field] === "number" && Number.isSafeInteger(depthPayload[field])
                                    ? [depthPayload[field]]
                                    : depthPayload[field] !== null && typeof depthPayload[field] === "object"
                                        ? [depthPayload[field]]
                                        : [];
                            const sanitizeDepthRow = row => {
                                if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
                                const depthRow = /** @type {Record<string, unknown>} */ (row);
                                return { k: depthRow.k, p: depthRow.p, q: depthRow.q, s: depthRow.s };
                            };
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
                                ...(typeof depthPayload.i === "string" ? { i: depthPayload.i } : {}),
                                ...(typeof depthPayload.n === "number" && Number.isSafeInteger(depthPayload.n) ? { n: depthPayload.n } : {}),
                                ...(typeof depthPayload.cnt === "number" && Number.isSafeInteger(depthPayload.cnt) ? { cnt: depthPayload.cnt } : {}),
                                ...(typeof depthPayload.min_step === "number" && Number.isFinite(depthPayload.min_step) ? { min_step: depthPayload.min_step } : {}),
                                ...(typeof depthPayload.step_price === "number" && Number.isFinite(depthPayload.step_price) ? { step_price: depthPayload.step_price } : {})
                            };
                            for (const field of ["ins", "upd", "del"]) {
                                const fieldRows = sourceRows(field);
                                if (fieldRows.length) {
                                    safeUpdate[field] = fieldRows.map(row =>
                                        field === "del" && Number.isSafeInteger(row) && row >= 0
                                            ? row
                                            : sanitizeDepthRow(row)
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
                    const routeError = /** @type {TradeNetRouteError} */ (error);
                    if (routeError.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, routeError.freedomDiagnosticSid);
                    }
                    const upstreamStatus = Number(routeError.status);
                    const status = [401, 403, 429, 503].includes(upstreamStatus) ? upstreamStatus : 502;
                    const safeError = getTradeNetErrorResponse(routeError, status);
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

            if (action === "freedom-quote-stream") {
                const quoteSymbol = symbol.trim().toUpperCase();
                if (!quoteSymbol || !/^[A-Z0-9.^=-]{1,32}$/.test(quoteSymbol)) {
                    return jsonError("Provide exactly one valid TradeNet ticker symbol.", 400, corsHeaders);
                }
                /** @type {Record<string, unknown>|null} */ let quoteStreamDiagnostics = null;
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
                    const routeError = /** @type {TradeNetRouteError} */ (error);
                    if (routeError.freedomDiagnosticSid) {
                        await invalidateFreedomDiagnosticSession(env, routeError.freedomDiagnosticSid);
                    }
                    const upstreamStatus = Number(routeError.status);
                    const status = [401, 403, 429, 503].includes(upstreamStatus) ? upstreamStatus : 502;
                    const safeError = getTradeNetErrorResponse(routeError, status);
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
    return null;
  }

  return {
    handleFreedomStreamRoute,
    handleFreedomStreamTicketRoute,
    handleFreedomWebSocketUpgradeRoute,
    ensureFreedomTradeNetSession,
    diagnoseFreedomOrdersStream,
    diagnoseFreedomEventStream,
    invalidateFreedomDiagnosticSession,
    createTradeNetRouteError
  };
}
