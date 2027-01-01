// @ts-check

import { TRADE_NET_UPSTREAM_TIMEOUT_MS } from "../src/services/tradeNetTimeouts.js";
import { sanitizeFreedomActiveOrders } from "./freedomSanitizers.js";
import { createTradeNetSafeError, getTradeNetErrorResponse } from "./tradenetErrors.js";
import { jsonError } from "./httpSecurity.js";
import {
  classifyTradeNetLoginHttpFailure,
  classifyTradeNetLoginPayloadFailure,
  createTradeNetPasswordLoginRequest,
  readTradeNetLoginResponse
} from "./tradenetLogin.js";
import {
  createTradeNetWebSocketHandshakeError,
  getTradeNetWebSocketHandshakeStatus,
  isTradeNetCloudflareHtmlForbidden,
  isTradeNetProductionSession,
  isTradeNetProductionSessionForLogin,
  openTradeNetApiKeyWebSocket,
  openTradeNetWebSocket
} from "./tradenetWs.js";

/** @typedef {import("../src/types/workerContracts").FreedomRouteDependencies} FreedomRouteDependencies */
/** @typedef {import("../src/types/workerContracts").WorkerAccountRole} WorkerAccountRole */
/** @typedef {Error & {status?: number, diagnostics?: unknown, freedomDiagnosticSid?: string, retryAfterSeconds?: number}} TradeNetRouteError */
/** @typedef {Record<string, unknown> & {endpoint:string, phase:string, handshakeResponseReceived:boolean, handshakeStatus:number|null, connectionOpened:boolean, ordersSubscriptionSent:boolean, userDataReceived:boolean, isDemo:boolean|null, sessionMode:string|null, ordersEventReceived:boolean, ordersPayloadType:string|null, ordersPayloadItemKeys:string[], ordersPreviewCount:number, ordersPreview:Record<string, unknown>[], ordersTradeOrdersCount:number, ordersTradeCount:number, ordersTradeItemKeys:string[], ordersTradePreview:Record<string, unknown>[], messageCount:number, parseErrorCount:number, eventCounts:Record<string, number>, serverErrorCategory:"auth_or_session_rejected"|"upstream_error"|null, socketErrorObserved:boolean, closeCode:number|null}} FreedomOrdersDiagnostics */
/** @typedef {FreedomOrdersDiagnostics & {ordersSnapshot:ReturnType<typeof sanitizeFreedomActiveOrders>["orders"], tradesSnapshot:ReturnType<typeof sanitizeFreedomActiveOrders>["trades"], elapsedMs:number}} FreedomOrdersResult */
/** @typedef {Record<string, unknown> & {endpoint:string, requestedEvent:string, subscriptionEvent:string, responseEvent:string, phase:string, handshakeResponseReceived:boolean, handshakeStatus:number|null, connectionOpened:boolean, subscriptionSent:boolean, userDataReceived:boolean, isDemo:boolean|null, sessionMode:string|null, eventReceived:boolean, messageCount:number, parseErrorCount:number, eventCounts:Record<string, number>, serverErrorCategory:"auth_or_session_rejected"|"upstream_error"|null, socketErrorObserved:boolean, closeCode:number|null}} FreedomEventDiagnostics */
/** @typedef {FreedomEventDiagnostics & {eventSummary:Record<string, unknown>|null, eventPayload?:unknown, collectionDurationMs?:number, elapsedMs:number}} FreedomEventResult */
/** @typedef {(env:Env,eventName:string,includePayload?:boolean,subscriptionData?:unknown,onPayload?:((payload:unknown)=>boolean|void),collectWindowMs?:number,corsHeaders?:Record<string,string>)=>Promise<FreedomEventResult>} FreedomEventDiagnosticRunner */

/**
 * Create the authenticated TradeNet diagnostics, ticket, and WebSocket route handlers.
 * @param {FreedomRouteDependencies} dependencies
 */

/**
 * Own the TradeNet SID cache lifecycle and upstream WebSocket diagnostics. This module never returns broker credentials or session IDs.
 * @param {FreedomRouteDependencies} dependencies
 */
export function createFreedomStreamProxy(dependencies) {
  /** @param {string} message @returns {TradeNetRouteError} */
  function createTradeNetRouteError(message) {
    return /** @type {TradeNetRouteError} */ (new Error(message));
  }

  const {
    getBrokerStreamStub,
    ensureBrokerStreamCooldownMigrated,
    fetchWithTimeout
  } = dependencies;

  async function ensureFreedomTradeNetMarketDataAvailable(env, corsHeaders) {
    if (!env?.FREEDOM_PUBLIC_KEY || !env?.FREEDOM_PRIVATE_KEY || !env?.FREEDOM_LOGIN) return null;
    const stub = getBrokerStreamStub(env);
    if (!stub) return jsonError("TradeNet market-data stream service is unavailable.", 503, corsHeaders);
    try {
      const response = await stub.fetch("https://broker-stream.internal/internal/freedom-tradenet-api-key-edge-denial", {
        method: "GET",
        headers: { "Cache-Control": "no-store" }
      });
      const payload = await response.json().catch(() => null);
      if (response.ok && payload?.ok === true && payload.blocked === false) return null;
      if (response.status === 403 && payload?.code === "access_forbidden" &&
          payload?.diagnostics?.phase === "api_key_websocket_edge_denied_cooldown") {
        return new Response(JSON.stringify({
          ok: false,
          provider: "Freedom TradeNet",
          code: "access_forbidden",
          error: "TradeNet API-key WebSocket access is blocked by its Cloudflare edge.",
          diagnostics: payload.diagnostics
        }), {
          status: 403,
          headers: { ...corsHeaders, "Cache-Control": "no-store" }
        });
      }
      return jsonError("TradeNet market-data access status is unavailable.", 503, corsHeaders);
    } catch {
      return jsonError("TradeNet market-data access status is unavailable.", 503, corsHeaders);
    }
  }

  async function recordFreedomTradeNetMarketDataEdgeDenial(env) {
    const stub = getBrokerStreamStub(env);
    if (!stub) throw createTradeNetSafeError("upstream_service_unavailable", 503);
    try {
      const response = await stub.fetch("https://broker-stream.internal/internal/freedom-tradenet-api-key-edge-denial", {
        method: "POST",
        headers: { "Cache-Control": "no-store" }
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || payload?.ok !== true || payload.blocked !== true) {
        throw createTradeNetSafeError("upstream_service_unavailable", 503);
      }
    } catch {
      throw createTradeNetSafeError("upstream_service_unavailable", 503);
    }
  }

async function createFreedomDiagnosticSessionDirect(env) {
    if (!env.FREEDOM_LOGIN || !env.FREEDOM_PASSWORD) {
        throw createTradeNetSafeError("missing_secrets");
    }
    const loginRequest = createTradeNetPasswordLoginRequest(
        env.FREEDOM_LOGIN,
        env.FREEDOM_PASSWORD
    );
    const response = await fetchWithTimeout(
        loginRequest.url,
        loginRequest.init,
        TRADE_NET_UPSTREAM_TIMEOUT_MS
    );
    const { payload, diagnostics: responseDiagnostics } = await readTradeNetLoginResponse(response);
    if (response.ok && responseDiagnostics.responseBodyFormat !== "json") {
        throw createTradeNetSafeError("login_response_invalid", 502, {
            phase: "login_response",
            loginHttpStatus: response.status,
            upstreamHttpStatus: response.status,
            ...responseDiagnostics
        });
    }
    if (!response.ok) {
        const error = classifyTradeNetLoginHttpFailure(response.status, payload);
        const existingDiagnostics = error.diagnostics && typeof error.diagnostics === "object" &&
            !Array.isArray(error.diagnostics) ? error.diagnostics : {};
        error.diagnostics = {
            ...existingDiagnostics,
            upstreamHttpStatus: response.status,
            ...responseDiagnostics
        };
        throw error;
    }
    if (!payload || payload.success !== true || payload.logged !== true ||
        typeof payload.SID !== "string" || payload.SID.length < 10 || payload.real !== true) {
        const error = classifyTradeNetLoginPayloadFailure(response.status, payload);
        const existingDiagnostics = error.diagnostics && typeof error.diagnostics === "object" &&
            !Array.isArray(error.diagnostics) ? error.diagnostics : {};
        error.diagnostics = {
            ...existingDiagnostics,
            upstreamHttpStatus: response.status,
            ...responseDiagnostics
        };
        throw error;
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
        const fallbackStatus = response.status || 502;
        const safeCode = typeof payload?.code === "string" ? payload.code
            : fallbackStatus === 423 ? "login_locked"
                : fallbackStatus === 429 ? "rate_limited"
                    : fallbackStatus === 503 ? "upstream_service_unavailable"
                        : fallbackStatus === 504 ? "api_request_timeout"
                            : fallbackStatus === 401 ? "authentication_failed"
                                : fallbackStatus === 403 ? "access_forbidden"
                                    : fallbackStatus === 400 ? "upstream_rejected"
                                        : "upstream_unavailable";
        const taggedError = createTradeNetSafeError(
            /** @type {Parameters<typeof createTradeNetSafeError>[0]} */ (safeCode),
            response.status || 502,
            payload?.diagnostics
        );
        const safeError = getTradeNetErrorResponse(taggedError, response.status || 502);
        const headers = new Headers(corsHeaders);
        const retryAfter = Number(response.headers.get("Retry-After"));
        const retryAfterSeconds = safeError.diagnostics?.retryAfterSeconds ??
            (Number.isSafeInteger(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 604800) : null);
        if (retryAfterSeconds !== null) headers.set("Retry-After", String(retryAfterSeconds));
        return new Response(JSON.stringify({
            ok: false,
            provider: "Freedom TradeNet",
            code: safeCode,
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
        const fallbackStatus = response.status || 502;
        const safeCode = typeof payload?.code === "string" ? payload.code
            : fallbackStatus === 423 ? "login_locked"
                : fallbackStatus === 429 ? "rate_limited"
                    : fallbackStatus === 503 ? "upstream_service_unavailable"
                        : fallbackStatus === 504 ? "api_request_timeout"
                            : fallbackStatus === 401 ? "authentication_failed"
                                : fallbackStatus === 403 ? "access_forbidden"
                                    : fallbackStatus === 400 ? "upstream_rejected"
                                        : "upstream_unavailable";
        throw createTradeNetSafeError(
            /** @type {Parameters<typeof createTradeNetSafeError>[0]} */ (safeCode),
            response.status || 502,
            payload?.diagnostics || null
        );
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

/**
 * Use API-key WebSocket authentication for non-portfolio subscriptions. The
 * portfolio event is SID-only in TradeNet's current API V3 contract. A
 * Cloudflare HTML 403 is terminal for this request and must not trigger password
 * login; only a structured API-key 401/403 may use the SID fallback.
 * @param {Env} env
 * @param {string} eventName
 * @param {AbortSignal} signal
 * @param {Record<string,string>} corsHeaders
 * @param {{ensure:(env:Env,corsHeaders:Record<string,string>)=>Promise<Response|null>,record:(env:Env)=>Promise<void>}=} [edgeGuard]
 * @returns {Promise<{response:Response & {webSocket?:WebSocket|null},sid:string|null}>}
 */
async function openTradeNetDiagnosticSocket(env, eventName, signal, corsHeaders, edgeGuard) {
    // TradeNet allows API-key WebSocket auth for quotes, orderBook and
    // market statuses. Portfolio and orders subscriptions require a SID.
    const supportsApiKey = ["quotes", "b", "markets"].includes(eventName);
    if (supportsApiKey && env.FREEDOM_PUBLIC_KEY && env.FREEDOM_PRIVATE_KEY && env.FREEDOM_LOGIN) {
        if (!edgeGuard) throw createTradeNetSafeError("upstream_service_unavailable", 503);
        const blocked = await edgeGuard.ensure(env, corsHeaders);
        if (blocked) {
            const payload = await blocked.clone().json().catch(() => null);
            throw createTradeNetSafeError("access_forbidden", blocked.status || 403, payload?.diagnostics);
        }
        const apiKeyResponse = await openTradeNetApiKeyWebSocket(
            env.FREEDOM_PUBLIC_KEY,
            env.FREEDOM_PRIVATE_KEY,
            signal
        );
        if (apiKeyResponse.status === 101 && apiKeyResponse.webSocket) {
            return { response: apiKeyResponse, sid: null };
        }
        if (isTradeNetCloudflareHtmlForbidden(apiKeyResponse)) {
            await edgeGuard.record(env);
            throw createTradeNetSafeError("access_forbidden", 403, {
                phase: "api_key_websocket_edge_denied_cooldown",
                apiKeyHandshakeResponseReceived: true,
                apiKeyHandshakeStatus: 403,
                upstreamHttpStatus: 403,
                responseContentType: "html",
                responseBodyFormat: "html",
                upstreamServer: "cloudflare"
            });
        }
        if (![401, 403].includes(apiKeyResponse.status)) {
            return { response: apiKeyResponse, sid: null };
        }
    }

    const sid = await createFreedomDiagnosticSession(env, corsHeaders);
    return {
        response: await openTradeNetWebSocket(sid, signal),
        sid
    };
}

/** @param {Env} env @param {Record<string,string>} corsHeaders @returns {Promise<FreedomOrdersResult>} */
async function diagnoseFreedomOrdersStream(env, corsHeaders) {
    /** @type {string|null} */ let sid = null;
    const startedAt = Date.now();
    /** @type {ReturnType<typeof sanitizeFreedomActiveOrders>["orders"]} */ let sanitizedOrders = { order: [] };
    /** @type {ReturnType<typeof sanitizeFreedomActiveOrders>["trades"]} */ let sanitizedTrades = { trade: [] };
    /** @type {FreedomOrdersDiagnostics} */ const diagnostics = {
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

    return await /** @type {Promise<FreedomOrdersResult>} */ (new Promise((resolve, reject) => {
        /** @type {WebSocket|null} */ let socket = null;
        let settled = false;
        /** @type {ReturnType<typeof setTimeout>} */ let timeoutId;
        const abortController = new AbortController();

        /** @param {TradeNetRouteError|null} error */
        const finish = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            const result = snapshot();
            try { socket?.close(1000, "TradeNet diagnostic finished"); } catch { /* ignore close races */ }
            if (error) {
                if (sid && ([401, 403].includes(Number(error.status)) ||
                    diagnostics.phase === "demo_session" ||
                    diagnostics.serverErrorCategory === "auth_or_session_rejected")) {
                    error.freedomDiagnosticSid = sid;
                }
                const { ordersSnapshot: _ordersSnapshot, ...safeDiagnostics } = result;
                const priorDiagnostics = error.diagnostics && typeof error.diagnostics === "object" &&
                    !Array.isArray(error.diagnostics) ? error.diagnostics : {};
                error.diagnostics = { ...safeDiagnostics, ...priorDiagnostics };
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

        openTradeNetDiagnosticSocket(env, "orders", abortController.signal, corsHeaders)
            .then(connection => {
            const { response: upstreamResponse, sid: sessionSid } = connection;
            sid = sessionSid;
            return upstreamResponse;
        }).then(response => {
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
                        const productionSession = isTradeNetProductionSession(payload);
                        const matchesConfiguredLogin = isTradeNetProductionSessionForLogin(
                            payload, env.FREEDOM_LOGIN || ""
                        );
                        if (!matchesConfiguredLogin) {
                            diagnostics.phase = productionSession ? "identity_mismatch" : "demo_session";
                            const error = createTradeNetRouteError(productionSession
                                ? "TradeNet authenticated an unexpected broker account identity."
                                : "TradeNet authenticated a demo or non-production session.");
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
                        /** @type {Array<{instrument:string, trade:Record<string, unknown>}>} */ const tradeRows = [];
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
        }).catch(caught => {
            if (settled) return;
            if (caught instanceof Error && Number.isFinite(Number(/** @type {TradeNetRouteError} */ (caught).status)) &&
                Number(/** @type {TradeNetRouteError} */ (caught).status) >= 400) {
                diagnostics.phase = "session_authentication_failed";
                finish(/** @type {TradeNetRouteError} */ (caught));
                return;
            }
            diagnostics.phase = abortController.signal.aborted ? "handshake_timeout" : "websocket_handshake_failed";
            const error = createTradeNetRouteError(abortController.signal.aborted
                ? "TradeNet WebSocket handshake timed out."
                : "TradeNet WebSocket handshake failed before a connection was opened.");
            error.status = abortController.signal.aborted ? 504 : 502;
            finish(error);
        });
    }));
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
        /** @type {unknown[]|null} */ let container = null;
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
            if (!row || typeof row !== "object" || Array.isArray(row)) return null;
            const quoteRow = /** @type {Record<string, unknown>} */ (row);
            const key = identifierKeys.find(candidate => typeof quoteRow[candidate] === "string");
            return key ? String(quoteRow[key]).slice(0, 64) : null;
        }).filter((value) => typeof value === "string");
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

/**
 * @param {Env} env
 * @param {string} eventName
 * @param {boolean} includePayload
 * @param {unknown} subscriptionData
 * @param {((payload: unknown) => boolean|void)|undefined} onPayload
 * @param {number} collectWindowMs
 * @param {Record<string,string>} corsHeaders
 * @param {{ensure:(env:Env,corsHeaders:Record<string,string>)=>Promise<Response|null>,record:(env:Env)=>Promise<void>}} edgeGuard
 * @returns {Promise<FreedomEventResult>}
 */
async function diagnoseFreedomEventStream(
    env,
    eventName,
    includePayload = false,
    subscriptionData = undefined,
    onPayload = undefined,
    collectWindowMs = 0,
    corsHeaders,
    edgeGuard
) {
    /** @type {string|null} */ let sid = null;
    const startedAt = Date.now();
    const responseEventName = eventName === "quotes" ? "q" : eventName;
    const subscriptionEventName = eventName === "b" ? "orderBook" : eventName;
    /** @type {Record<string, unknown>|null} */ let eventSummary = null;
    /** @type {unknown} */ let eventPayload = null;
    /** @type {number|null} */ let collectionStartedAt = null;
    /** @type {FreedomEventDiagnostics} */ const diagnostics = {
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

    return await /** @type {Promise<FreedomEventResult>} */ (new Promise((resolve, reject) => {
        /** @type {WebSocket|null} */ let socket = null;
        let settled = false;
        let timeoutId;
        const abortController = new AbortController();
        /** @param {TradeNetRouteError|null} error */
        const finish = error => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            const result = snapshot();
            try { socket?.close(1000, "TradeNet event diagnostic finished"); } catch { /* ignore close races */ }
            if (error) {
                if (sid && ([401, 403].includes(Number(error.status)) ||
                    diagnostics.phase === "demo_session" ||
                    diagnostics.phase === "identity_mismatch" ||
                    diagnostics.serverErrorCategory === "auth_or_session_rejected")) {
                    error.freedomDiagnosticSid = sid;
                }
                const priorDiagnostics = error.diagnostics && typeof error.diagnostics === "object" &&
                    !Array.isArray(error.diagnostics) ? error.diagnostics : {};
                error.diagnostics = { ...result, ...priorDiagnostics };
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

        openTradeNetDiagnosticSocket(env, eventName, abortController.signal, corsHeaders, edgeGuard)
            .then(connection => {
                const { response: upstreamResponse, sid: sessionSid } = connection;
                sid = sessionSid;
                return upstreamResponse;
            }).then(response => {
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
                        const productionSession = isTradeNetProductionSession(userData);
                        const validSession = eventName === "portfolio"
                            ? isTradeNetProductionSessionForLogin(userData, env.FREEDOM_LOGIN || "")
                            : sid ? productionSession
                                : isTradeNetProductionSessionForLogin(userData, env.FREEDOM_LOGIN || "");
                        if (!validSession) {
                            diagnostics.phase = productionSession ? "identity_mismatch" : "demo_session";
                            const error = createTradeNetRouteError(productionSession
                                ? "TradeNet authenticated an unexpected broker account identity."
                                : "TradeNet authenticated a demo or non-production session.");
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
                                    ? /** @type {TradeNetRouteError} */ (error)
                                    : /** @type {TradeNetRouteError} */ (new Error("TradeNet stream payload could not be processed."));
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
        }).catch(caught => {
            if (settled) return;
            if (caught instanceof Error && Number.isFinite(Number(/** @type {TradeNetRouteError} */ (caught).status)) &&
                Number(/** @type {TradeNetRouteError} */ (caught).status) >= 400) {
                diagnostics.phase = "session_authentication_failed";
                finish(/** @type {TradeNetRouteError} */ (caught));
                return;
            }
            diagnostics.phase = abortController.signal.aborted ? "handshake_timeout" : "websocket_handshake_failed";
            const error = createTradeNetRouteError(abortController.signal.aborted
                ? "TradeNet WebSocket handshake timed out."
                : "TradeNet WebSocket handshake failed before a connection was opened.");
            error.status = abortController.signal.aborted ? 504 : 502;
            finish(error);
        });
    }));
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

  /** @type {FreedomEventDiagnosticRunner} */
  const diagnoseFreedomEventStreamWithGuard = (
    env,
    eventName,
    includePayload = false,
    subscriptionData = undefined,
    onPayload = undefined,
    collectWindowMs = 0,
    corsHeaders = {}
  ) => diagnoseFreedomEventStream(env, eventName, includePayload, subscriptionData, onPayload, collectWindowMs, corsHeaders, {
    ensure: ensureFreedomTradeNetMarketDataAvailable,
    record: recordFreedomTradeNetMarketDataEdgeDenial
  });

  return {
    createTradeNetRouteError,
    ensureFreedomTradeNetSession,
    invalidateFreedomDiagnosticSession,
    diagnoseFreedomOrdersStream,
    diagnoseFreedomEventStream: diagnoseFreedomEventStreamWithGuard,
    ensureFreedomTradeNetMarketDataAvailable,
    sanitizeFreedomStreamQuote
  };
}
