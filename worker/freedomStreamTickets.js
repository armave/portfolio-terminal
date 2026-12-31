// @ts-check

import { jsonError, validSymbolList } from "./httpSecurity.js";

/** @typedef {import("../src/types/workerContracts").FreedomRouteDependencies} FreedomRouteDependencies */
/** @typedef {import("../src/types/workerContracts").WorkerAccountRole} WorkerAccountRole */
/** @typedef {ReturnType<typeof import("./freedomStreamProxy.js").createFreedomStreamProxy>} FreedomStreamProxy */

/**
 * Issue account-scoped, one-use TradeNet stream tickets and bridge validated
 * browser WebSocket upgrades to the isolated BrokerStreamDO.
 * @param {FreedomRouteDependencies} dependencies
 * @param {FreedomStreamProxy} proxy
 */
export function createFreedomStreamTicketHandlers(dependencies, proxy) {
  const { getBrokerStreamStub, ensureBrokerStreamCooldownMigrated, logServerDiagnostic } = dependencies;
  const { ensureFreedomTradeNetSession, ensureFreedomTradeNetMarketDataAvailable } = proxy;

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
    /** @type {string} */
    let requestedSymbol = "";
    /** @type {string[]} */
    let symbols = [];

    if (action === "freedom-account-stream-ticket") {
      if (!accountId || accountRole !== "admin") {
        return jsonError("An administrator portfolio account is required for private account updates.", 403, corsHeaders);
      }
    } else if (action === "freedom-market-depth-stream-ticket") {
      if (!accountId || accountRole !== "admin") {
        return jsonError("An administrator account is required for Market Depth.", 403, corsHeaders);
      }
      const rawSymbol = url.searchParams.get("symbol") || "";
      const normalized = rawSymbol.trim().toUpperCase();
      requestedSymbol = normalized && !normalized.includes(".") ? `${normalized}.US` : normalized;
      if (!/^[A-Z0-9.^=-]{1,32}$/.test(requestedSymbol)) {
        return jsonError("Provide one valid ticker for Market Depth.", 400, corsHeaders);
      }
    } else {
      const rawSymbols = url.searchParams.get("symbols") || "";
      if (!validSymbolList(rawSymbols)) {
        return jsonError("Provide 1–10 valid ticker symbols for the quote stream.", 400, corsHeaders);
      }
      if (!accountId || !["admin", "guest"].includes(accountRole)) {
        return jsonError("An authenticated portfolio account is required for the quote stream.", 401, corsHeaders);
      }
      symbols = [...new Set(rawSymbols.split(",").map(value => {
        const normalized = value.trim().toUpperCase();
        return normalized && !normalized.includes(".") ? normalized + ".US" : normalized;
      }))];
    }

    const streamStub = getBrokerStreamStub(env);
    if (!streamStub) {
      return jsonError("BROKER_STREAM_DO binding is missing.", 500, corsHeaders);
    }
    // Only private portfolio/orders sockets require a SID. Public market-data
    // sockets authenticate with API-key HMAC first inside BrokerStreamDO; a SID
    // preflight here would incorrectly block them during a private-login
    // Cloudflare edge denial before their independent HMAC handshake can run.
    if (action === "freedom-account-stream-ticket") {
      const sessionUnavailable = await ensureFreedomTradeNetSession(env, corsHeaders);
      if (sessionUnavailable) return sessionUnavailable;
    } else {
      // Keep the legacy v1 cooldown handoff before a possible controlled SID
      // fallback, without initiating password login for public HMAC tickets.
      const migrationFailure = await ensureBrokerStreamCooldownMigrated(env, corsHeaders);
      if (migrationFailure) return migrationFailure;
      const marketDataUnavailable = await ensureFreedomTradeNetMarketDataAvailable(env, corsHeaders);
      if (marketDataUnavailable) return marketDataUnavailable;
    }

    if (action === "freedom-account-stream-ticket") {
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
      const validTicket = typeof ticketPayload?.ticket === "string" && /^[a-f0-9]{64}$/i.test(ticketPayload.ticket);
      if (!ticketResponse.ok || ticketPayload?.ok !== true || !validTicket) {
        const upstreamFailure = !ticketResponse.ok;
        return jsonError(
          upstreamFailure && typeof ticketPayload?.error === "string"
            ? ticketPayload.error
            : "Could not create an account stream ticket.",
          upstreamFailure ? ticketResponse.status || 502 : 502,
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
      const validTicket = typeof ticketPayload?.ticket === "string" && /^[a-f0-9]{64}$/i.test(ticketPayload.ticket);
      if (!ticketResponse.ok || ticketPayload?.ok !== true || !validTicket || ticketPayload.symbol !== requestedSymbol) {
        const upstreamFailure = !ticketResponse.ok;
        return jsonError(
          upstreamFailure && typeof ticketPayload?.error === "string"
            ? ticketPayload.error
            : "Could not create a Market Depth stream ticket.",
          upstreamFailure ? ticketResponse.status || 502 : 502,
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
    const validTicket = typeof ticketPayload?.ticket === "string" && /^[a-f0-9]{64}$/i.test(ticketPayload.ticket);
    if (!ticketResponse.ok || ticketPayload?.ok !== true || !validTicket) {
      const upstreamFailure = !ticketResponse.ok;
      return jsonError(
        upstreamFailure && typeof ticketPayload?.error === "string"
          ? ticketPayload.error
          : "Could not create a quote stream ticket.",
        upstreamFailure ? ticketResponse.status || 502 : 502,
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

  return { handleFreedomStreamTicketRoute, handleFreedomWebSocketUpgradeRoute };
}
