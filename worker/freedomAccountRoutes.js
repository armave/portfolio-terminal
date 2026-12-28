// @ts-check

import { requestTradeNet } from "../src/services/freedomTradeNet.js";
import { fetchAllTradeNetCashflows } from "./tradeNetHistory.js";
import { createTradeNetSafeError, getTradeNetErrorResponse } from "./tradenetErrors.js";
import { isValidDateOnly, jsonError } from "./httpSecurity.js";
import {
  sanitizeFreedomActiveOrders,
  sanitizeFreedomPositions,
  sanitizeFreedomBrokerReportNetAssets
} from "./freedomSanitizers.js";

/** @typedef {import("../src/types/workerContracts").FreedomRouteDependencies} FreedomRouteDependencies */
/** @typedef {import("../src/types/workerContracts").WorkerAccountRole} WorkerAccountRole */
/** @typedef {Error & {status?:number, code?:string, diagnostics?:unknown, freedomDiagnosticSid?:string, retryAfterSeconds?:number}} TradeNetRouteError */
/** @typedef {ReturnType<typeof import("./freedomStreamRoutes.js").createFreedomStreamRouteHandlers>} FreedomStreamRoutes */

/**
 * @param {FreedomRouteDependencies} dependencies
 * @param {FreedomStreamRoutes} streamRoutes
 */
export function createFreedomAccountRouteHandlers(dependencies, streamRoutes) {
  const { getBrokerStreamStub } = dependencies;
  const tradeNetFailureResponse = (error, corsHeaders) => {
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
  };

  const { ensureFreedomTradeNetSession, diagnoseFreedomEventStream, invalidateFreedomDiagnosticSession, createTradeNetRouteError } = streamRoutes;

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
  async function handleFreedomAccountRoute(request, env, incomingUrl, action, symbol, accountRole, accountId, corsHeaders) {
            if (action === "freedom-test") {
                if (request.method !== "GET") {
                    return jsonError("Freedom test only supports GET.", 405, corsHeaders);
                }
                try {
                    await requestTradeNet(env);
                    // Never expose account positions or balances in a connectivity probe.
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        message: "Authenticated read-only request succeeded."
                    }), { headers: corsHeaders });
                } catch (error) {
                    return tradeNetFailureResponse(error, corsHeaders);
                }
            }

            // Authenticated read-only TradeNet WebSocket orders snapshot.
            // The response includes sanitized normalized order rows plus preview metadata; the SID and raw payload never leave the Worker.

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
                    const eventPayload = result.eventPayload !== null &&
                        typeof result.eventPayload === "object" && !Array.isArray(result.eventPayload)
                        ? /** @type {Record<string, unknown>} */ (result.eventPayload)
                        : {};
                    const portfolioCandidate = eventPayload.portfolio ?? eventPayload.ps ?? eventPayload;
                    if (!portfolioCandidate || typeof portfolioCandidate !== "object" || Array.isArray(portfolioCandidate)) {
                        throw createTradeNetSafeError("portfolio_snapshot_incomplete");
                    }
                    const portfolioPayload = /** @type {Record<string, unknown>} */ (portfolioCandidate);
                    if (portfolioPayload.loaded !== true ||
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

            // Authenticated one-shot quote stream diagnostic. This does not replace REST quote retrieval.

            if (action === "freedom-positions") {
                if (request.method !== "GET") {
                    return jsonError("Freedom positions only supports GET.", 405, corsHeaders);
                }
                try {
                    const rawData = await requestTradeNet(env, "getPositionJson");
                    const data = sanitizeFreedomPositions(rawData);
                    // Keep the gateway envelope shallow: the frontend normalizer expects
                    // data.result.ps, not data.data.result.ps.
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        data: data.data
                    }), { headers: corsHeaders });
                } catch (error) {
                    return tradeNetFailureResponse(error, corsHeaders);
                }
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
                    return tradeNetFailureResponse(createTradeNetSafeError("api_secrets_missing", 503, {
                        phase: "api_signing",
                        reason: "credentials_missing",
                        requestCommand: "getBrokerReport"
                    }), corsHeaders);
                }

                // Keep every browser backfill result in the same durable v3 history
                // used by authenticated startup. Fail closed rather than reporting a
                // successful fetch that would need to be repeated next session.
                const brokerStreamStub = getBrokerStreamStub(env);
                if (!brokerStreamStub) {
                    return jsonError("Broker Net Assets history storage is unavailable.", 503, {
                        ...corsHeaders, "Cache-Control": "no-store"
                    });
                }

                const endAt = Date.parse(reportDate + "T00:00:00.000Z");
                const dateStart = new Date(endAt - 86_400_000).toISOString().slice(0, 10);
                let observation;
                try {
                    const rawReport = await requestTradeNet(env, "getBrokerReport", {
                        date_start: dateStart,
                        date_end: reportDate,
                        time_period: "23:59:59",
                        type: "account_at_end"
                    }, 30_000);
                    observation = sanitizeFreedomBrokerReportNetAssets(rawReport, reportDate, Date.now());
                } catch (error) {
                    const routeError = /** @type {TradeNetRouteError} */ (error);
                    const safeError = getTradeNetErrorResponse(routeError, 502);
                    return new Response(JSON.stringify({
                        error: safeError.message,
                        ...(routeError.code === "broker_report_invalid"
                            ? { code: "broker_net_assets_report_unavailable" }
                            : {}),
                        ...(safeError.diagnostics ? { diagnostics: safeError.diagnostics } : {})
                    }), {
                        status: safeError.status,
                        headers: { ...corsHeaders, "Cache-Control": "no-store" }
                    });
                }

                try {
                    const saveResponse = await brokerStreamStub.fetch(new Request(
                        "https://broker-stream.internal/internal/freedom-net-assets-observations",
                        {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ observation })
                        }
                    ));
                    const saved = await saveResponse.json().catch(() => null);
                    if (!saveResponse.ok || saved?.ok !== true || !saved.observation) {
                        return jsonError("Broker Net Assets history is temporarily unavailable.", 503, {
                            ...corsHeaders, "Cache-Control": "no-store"
                        });
                    }

                    // The DO returns the first valid value already committed for this
                    // report date when another capture won the race. Always return that
                    // canonical stored observation, never an uncommitted candidate.
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        observation: saved.observation
                    }), { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
                } catch {
                    return jsonError("Broker Net Assets history is temporarily unavailable.", 503, {
                        ...corsHeaders, "Cache-Control": "no-store"
                    });
                }
            }

            // Standalone raw getOPQ and experimental getTradingLimits diagnostics are intentionally
            // not exposed as Worker actions. Account portfolio data remains available through the
            // validated WebSocket snapshot and bounded getPositionJson fallback.
            // Read-only market data. Commands are fixed server-side; callers cannot submit
            // arbitrary TradeNet commands or access trading operations.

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
                try {
                    const data = await requestTradeNet(env, "getTradesHistory", params);
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        data
                    }), { headers: corsHeaders });
                } catch (error) {
                    return tradeNetFailureResponse(error, corsHeaders);
                }
            }

            // Read-only current active orders. The command and active_only filter are fixed
            // server-side; clients cannot submit arbitrary broker commands or place orders.

            if (action === "freedom-orders") {
                if (request.method !== "GET") {
                    return jsonError("Freedom orders only supports GET.", 405, corsHeaders);
                }
                try {
                    const rawData = await requestTradeNet(env, "getNotifyOrderJson", { active_only: 1 });
                    const data = sanitizeFreedomActiveOrders(rawData);
                    return new Response(JSON.stringify({
                        ok: true,
                        provider: "Freedom TradeNet",
                        data
                    }), { headers: corsHeaders });
                } catch (error) {
                    return tradeNetFailureResponse(error, corsHeaders);
                }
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
                    return tradeNetFailureResponse(error, corsHeaders);
                }
            }


    return null;
  }

  /**
   * Capture the validated daily broker-reported Net Assets observation.
   * @param {Env} env
   * @param {string} reportDate
   * @returns {Promise<import("../src/types/portfolio").BrokerNetAssetsObservation>}
   */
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
      }, 30_000);
      return sanitizeFreedomBrokerReportNetAssets(rawReport, reportDate, Date.now());
    } catch (error) {
      const safeError = getTradeNetErrorResponse(error, 502);
      const normalized = createTradeNetRouteError(safeError.message);
      normalized.status = safeError.status;
      normalized.diagnostics = safeError.diagnostics;
      throw normalized;
    }
  }

  return { handleFreedomAccountRoute, captureScheduledBrokerNetAssets };
}
