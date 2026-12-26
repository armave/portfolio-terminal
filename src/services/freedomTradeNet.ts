import { createTradeNetSafeError, createTradeNetUpstreamError } from "../../worker/tradenetErrors.js";

/**
 * Minimal read-only TradeNet API probe.
 * Secrets must be configured as Cloudflare Worker secrets.
 */
interface TradeNetWorkerEnv {
    FREEDOM_PUBLIC_KEY?: string;
    FREEDOM_PRIVATE_KEY?: string;
}

export type TradeNetReadCommand = "getPositionJson" | "getOPQ" | "getTradingLimits" | "getTradesHistory" | "getStockQuotesJson" | "getNews" | "getHloc" | "getUserCashFlows" | "getNotifyOrderJson" | "getCrossRatesForDate" | "getBrokerReport";

export async function requestTradeNet(
    env: TradeNetWorkerEnv,
    command: TradeNetReadCommand = "getPositionJson",
    paramsOverride?: Record<string, unknown>,
    timeoutMs = 12_000
): Promise<Record<string, unknown>> {
    if (!env.FREEDOM_PUBLIC_KEY || !env.FREEDOM_PRIVATE_KEY) {
        throw createTradeNetSafeError("api_secrets_missing");
    }
    if (!["getPositionJson", "getOPQ", "getTradingLimits", "getTradesHistory", "getStockQuotesJson", "getNews", "getHloc", "getUserCashFlows", "getNotifyOrderJson", "getCrossRatesForDate", "getBrokerReport"].includes(command)) {
        throw createTradeNetSafeError("unsupported_command");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
        throw new RangeError("TradeNet request timeout must be a positive safe integer.");
    }

    // The API-key v2 endpoint already identifies the command in the URL. POST
    // only the command parameters as JSON (not the legacy { cmd, params } q-envelope),
    // then sign those exact body bytes concatenated with the Unix timestamp. For trade
    // history, sort=0 with no max asks TradeNet for the full history so FIFO opening
    // executions are not dropped by the API-key endpoint latest-100 default.
    const params: Record<string, unknown> = paramsOverride ?? (command === "getTradesHistory" ? { sort: 0 } : {});
    const body = JSON.stringify(params);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(env.FREEDOM_PRIVATE_KEY),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const bytes = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(body + timestamp)
    );
    const signature = Array.from(new Uint8Array(bytes))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");

    // /tradernet-api/get-cashflows is the documentation page, not the API transport URL.
    // The signed API-key endpoint uses the command name under tradernet.com/api/.
    // Keep the upstream host and command fixed server-side.
    let response: Response;
    try {
        response = await fetch(`https://tradernet.com/api/${command}`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-NtApi-PublicKey": env.FREEDOM_PUBLIC_KEY,
                "X-NtApi-Sig": signature,
                "X-NtApi-Timestamp": timestamp
            },
            body,
            signal: AbortSignal.timeout(timeoutMs)
        });
    } catch (error) {
        if (command !== "getBrokerReport") throw error;
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        throw createTradeNetSafeError(
            timedOut ? "broker_report_timeout" : "broker_report_network_error",
            timedOut ? 504 : 502,
            {
                phase: "broker_report_request",
                reason: timedOut ? "timeout" : "network_error"
            }
        );
    }

    let data: unknown = null;
    try {
        data = await response.json();
    } catch (error) {
        // A malformed JSON document is a deterministic invalid report response.
        // Stream/body failures and aborts remain transport failures and retry later.
        if (command === "getBrokerReport" && !(error instanceof SyntaxError)) {
            const timedOut = error instanceof Error && error.name === "TimeoutError";
            throw createTradeNetSafeError(
                timedOut ? "broker_report_timeout" : "broker_report_network_error",
                timedOut ? 504 : 502,
                {
                    phase: "broker_report_request",
                    reason: timedOut ? "timeout" : "network_error"
                }
            );
        }
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        if (!response.ok) {
            throw createTradeNetUpstreamError(response.status, command === "getBrokerReport" ? {
                phase: "broker_report_response",
                reason: "upstream_http_error",
                upstreamHttpStatus: response.status
            } : undefined);
        }
        if (command === "getBrokerReport") {
            throw createTradeNetSafeError("broker_report_invalid", 502, {
                phase: "broker_report_validation",
                reason: "invalid_payload"
            });
        }
        throw createTradeNetSafeError("invalid_response");
    }

    const dataRecord = data as Record<string, unknown>;
    const errorValue = dataRecord.errMsg ?? dataRecord.error ?? dataRecord.message;
    const providerCode = dataRecord.errorCode ?? dataRecord.code;
    const providerStatus = typeof providerCode === "number" && Number.isInteger(providerCode)
        ? providerCode
        : typeof providerCode === "string" && /^\d{3}$/.test(providerCode)
            ? Number(providerCode)
            : null;

    if (!response.ok) {
        throw createTradeNetUpstreamError(response.status, command === "getBrokerReport" ? {
            phase: "broker_report_response",
            reason: "upstream_http_error",
            upstreamHttpStatus: response.status
        } : undefined);
    }
    if (errorValue) {
        if (command === "getBrokerReport") {
            throw createTradeNetSafeError("broker_report_rejected", 502, {
                phase: "broker_report_response",
                reason: "provider_rejected",
                providerErrorFieldPresent: true
            });
        }
        throw providerStatus !== null
            ? createTradeNetUpstreamError(providerStatus)
            : createTradeNetSafeError("upstream_unavailable");
    }
    return dataRecord;
}
