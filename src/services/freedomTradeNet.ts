import { createTradeNetSafeError, createTradeNetUpstreamError } from "../../worker/tradenetErrors.js";
import { TRADE_NET_UPSTREAM_TIMEOUT_MS } from "./tradeNetTimeouts.js";
import { TRADE_NET_USER_AGENT } from "../../worker/tradenetHttp.js";

/**
 * Minimal read-only TradeNet API probe.
 * Secrets must be configured as Cloudflare Worker secrets.
 */
interface TradeNetWorkerEnv {
    FREEDOM_PUBLIC_KEY?: string;
    FREEDOM_PRIVATE_KEY?: string;
}

export type TradeNetReadCommand = "getPositionJson" | "getOPQ" | "getTradingLimits" | "getTradesHistory" | "getStockQuotesJson" | "getNews" | "getHloc" | "getUserCashFlows" | "getNotifyOrderJson" | "getCrossRatesForDate" | "getBrokerReport" | "getSidInfo";

type TradeNetResponseContentType = "json" | "html" | "text" | "other" | "missing";
type TradeNetResponseBodyFormat = "json" | "html" | "empty" | "invalid_json" | "non_json" | "truncated" | "unreadable";

/** Retain only bounded metadata from a failed upstream response; never forward its body. */
function getTradeNetUpstreamResponseDiagnostics(
    response: Response,
    responseBodyFormat: TradeNetResponseBodyFormat
): Record<string, string> {
    const rawContentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    const responseContentType: TradeNetResponseContentType = !rawContentType ? "missing"
        : rawContentType.includes("json") ? "json"
            : rawContentType.includes("html") ? "html"
                : rawContentType.startsWith("text/") ? "text" : "other";
    const rawServer = response.headers.get("server")?.toLowerCase() ?? "";
    const upstreamServer = rawServer.includes("cloudflare") ? "cloudflare"
        : rawServer ? "other" : "missing";
    const cloudflareRay = response.headers.get("cf-ray");
    const cloudflareMitigation = response.headers.get("cf-mitigated");

    return {
        responseContentType,
        responseBodyFormat,
        upstreamServer,
        ...(cloudflareRay && /^[a-f0-9]{8,32}(?:-[a-z]{2,4})?$/i.test(cloudflareRay)
            ? { cloudflareRay } : {}),
        ...(cloudflareMitigation
            ? { cloudflareMitigated: cloudflareMitigation.toLowerCase() === "challenge" ? "challenge" : "other" }
            : {})
    };
}


export async function requestTradeNet(
    env: TradeNetWorkerEnv,
    command: TradeNetReadCommand = "getPositionJson",
    paramsOverride?: Record<string, unknown>,
    timeoutMs = TRADE_NET_UPSTREAM_TIMEOUT_MS
): Promise<Record<string, unknown>> {
    if (!env.FREEDOM_PUBLIC_KEY || !env.FREEDOM_PRIVATE_KEY) {
        throw createTradeNetSafeError("api_secrets_missing", 503, {
            phase: "api_signing", reason: "credentials_missing", requestCommand: command
        });
    }
    if (!["getPositionJson", "getOPQ", "getTradingLimits", "getTradesHistory", "getStockQuotesJson", "getNews", "getHloc", "getUserCashFlows", "getNotifyOrderJson", "getCrossRatesForDate", "getBrokerReport", "getSidInfo"].includes(command)) {
        throw createTradeNetSafeError("unsupported_command");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
        throw new RangeError("TradeNet request timeout must be a positive safe integer.");
    }

    // The API-key endpoint already identifies the command in the URL. POST only
    // command parameters as JSON (not the legacy { cmd, params } q-envelope). Match
    // TradeNet's public client exactly: an empty parameter set has a zero-byte body
    // and signs the timestamp alone; non-empty bodies sign their exact bytes + timestamp.
    // For trade history, sort=0 with no max asks TradeNet for the full history so FIFO
    // opening executions are not dropped by the API-key endpoint latest-100 default.
    const params: Record<string, unknown> = paramsOverride ?? (command === "getTradesHistory" ? { sort: 0 } : {});
    const body = Object.keys(params).length === 0 ? "" : JSON.stringify(params);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    let signature: string;
    try {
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
        signature = Array.from(new Uint8Array(bytes))
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("");
    } catch {
        throw createTradeNetSafeError("api_signing_failed", 502, {
            phase: "api_signing", reason: "signing_failed", requestCommand: command
        });
    }

    // /tradernet-api/get-cashflows is the documentation page, not the API transport URL.
    // The signed API-key endpoint uses the command name under tradernet.com/api/.
    // Keep the upstream host and command fixed server-side.
    let response: Response;
    try {
        response = await fetch(`https://tradernet.com/api/${command}`, {
            method: "POST",
            headers: {
                "Accept": "application/json",
                "Content-Type": "application/json",
                "User-Agent": TRADE_NET_USER_AGENT,
                "X-NtApi-PublicKey": env.FREEDOM_PUBLIC_KEY,
                "X-NtApi-Sig": signature,
                "X-NtApi-Timestamp": timestamp
            },
            body,
            signal: AbortSignal.timeout(timeoutMs)
        });
    } catch (error) {
        const timedOut = error instanceof Error &&
            (error.name === "TimeoutError" || error.name === "AbortError");
        if (command === "getBrokerReport") {
            throw createTradeNetSafeError(
                timedOut ? "broker_report_timeout" : "broker_report_network_error",
                timedOut ? 504 : 502,
                { phase: "broker_report_request", reason: timedOut ? "timeout" : "network_error" }
            );
        }
        throw createTradeNetSafeError(
            timedOut ? "api_request_timeout" : "api_request_network_error",
            timedOut ? 504 : 502,
            { phase: "api_request", reason: timedOut ? "timeout" : "network_error", requestCommand: command }
        );
    }

    let data: unknown = null;
    let responseBodyFormat: TradeNetResponseBodyFormat = "unreadable";
    try {
        data = await response.json();
        responseBodyFormat = "json";
    } catch (error) {
        // Broker reports retain their established specific timeout/validation contract.
        // Other commands distinguish invalid JSON from a failed response-body read.
        if (command === "getBrokerReport") {
            if (!(error instanceof SyntaxError)) {
                const timedOut = error instanceof Error &&
                    (error.name === "TimeoutError" || error.name === "AbortError");
                throw createTradeNetSafeError(
                    timedOut ? "broker_report_timeout" : "broker_report_network_error",
                    timedOut ? 504 : 502,
                    { phase: "broker_report_request", reason: timedOut ? "timeout" : "network_error" }
                );
            }
        } else if (!response.ok) {
            // Preserve upstream HTTP status even when the error page is not JSON.
            // Some supported provider fallbacks (for example, news HTTP 404) depend on it.
            data = null;
            const rawContentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
            responseBodyFormat = response.headers.get("content-length") === "0" ? "empty"
                : rawContentType.includes("html") ? "html"
                    : rawContentType.startsWith("text/") ? "non_json"
                        : error instanceof SyntaxError ? "invalid_json" : "unreadable";
        } else if (error instanceof SyntaxError) {
            throw createTradeNetSafeError("invalid_response", 502, {
                phase: "api_response", reason: "invalid_json", requestCommand: command
            });
        } else {
            const timedOut = error instanceof Error &&
                (error.name === "TimeoutError" || error.name === "AbortError");
            throw createTradeNetSafeError(
                timedOut ? "api_request_timeout" : "api_response_failed",
                timedOut ? 504 : 502,
                { phase: "api_response", reason: timedOut ? "timeout" : "response_body_error", requestCommand: command }
            );
        }
    }
    const upstreamResponseDiagnostics = !response.ok
        ? getTradeNetUpstreamResponseDiagnostics(response, responseBodyFormat)
        : {};
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        if (!response.ok) {
            throw createTradeNetUpstreamError(response.status, command === "getBrokerReport" ? {
                phase: "broker_report_response",
                reason: "upstream_http_error",
                upstreamHttpStatus: response.status
            } : {
                phase: "api_response",
                reason: "upstream_http_error",
                requestCommand: command,
                upstreamHttpStatus: response.status,
                ...upstreamResponseDiagnostics
            });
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
        } : {
            phase: "api_response",
            reason: "upstream_http_error",
            requestCommand: command,
            upstreamHttpStatus: response.status,
            ...upstreamResponseDiagnostics
        });
    }
    if (errorValue) {
        if (command === "getBrokerReport") {
            throw createTradeNetSafeError("broker_report_rejected", 502, {
                phase: "broker_report_response",
                reason: "provider_rejected",
                providerErrorFieldPresent: true
            });
        }
        const diagnostics = {
            phase: "api_response",
            reason: "provider_rejected",
            providerErrorFieldPresent: true,
            requestCommand: command
        };
        throw providerStatus !== null
            ? createTradeNetUpstreamError(providerStatus, diagnostics)
            : createTradeNetSafeError("upstream_unavailable", 502, diagnostics);
    }
    return dataRecord;
}

/**
 * Recover the broker account's latest active SID through the API-key HMAC
 * channel. TradeNet returns { SID: null, user_id: null } when no session exists.
 */
export interface TradeNetSessionInfo {
    sid: string | null;
    userId: number | null;
}

export async function requestTradeNetSessionInfo(
    env: TradeNetWorkerEnv
): Promise<TradeNetSessionInfo> {
    const response = await requestTradeNet(env, "getSidInfo");
    const sid = response.SID;
    const userId = response.user_id;

    if (sid === null && userId === null) {
        return { sid: null, userId: null };
    }
    if (typeof sid !== "string" || sid.length < 10 ||
        typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0) {
        throw createTradeNetSafeError("invalid_response", 502, {
            phase: "sid_recovery",
            reason: "invalid_payload",
            requestCommand: "getSidInfo"
        });
    }
    return { sid, userId };
}
