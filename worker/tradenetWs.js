// @ts-check

import { TRADE_NET_USER_AGENT } from "./tradenetHttp.js";

/**
 * Open a short-lived SID-authenticated TradeNet WebSocket upgrade.
 * The caller owns timeout, message handling, session validation, and socket cleanup.
 * @param {string} sid
 * @param {AbortSignal} signal
 */
export function openTradeNetWebSocket(sid, signal) {
    const url = new URL("https://wss.tradernet.com/");
    url.searchParams.set("SID", sid);
    return fetch(url.toString(), {
        headers: { Upgrade: "websocket", "User-Agent": TRADE_NET_USER_AGENT },
        signal
    });
}


// TradeNet's API-key WebSocket signature is HMAC-SHA256(timestamp), unlike the
// HTTP POST API which signs the serialized body plus timestamp. The private key
// is used only as local HMAC key material and is never placed in the URL.

/**
 * Build the documented API-key WebSocket URL.
 * @param {string} publicKey
 * @param {string} privateKey
 * @param {number} [timestampSeconds]
 * @returns {Promise<string>}
 */
export async function createTradeNetApiKeyWebSocketUrl(
    publicKey,
    privateKey,
    timestampSeconds = Math.floor(Date.now() / 1000)
) {
    if (typeof publicKey !== "string" || !publicKey.trim() ||
        typeof privateKey !== "string" || !privateKey.trim()) {
        throw new TypeError("TradeNet API key credentials are required.");
    }
    if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds <= 0) {
        throw new RangeError("TradeNet WebSocket timestamp must be a positive Unix-second integer.");
    }

    const timestamp = String(timestampSeconds);
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(privateKey),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const signature = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(timestamp)
    );
    const signatureHex = Array.from(new Uint8Array(signature))
        .map(byte => byte.toString(16).padStart(2, "0"))
        .join("");
    const url = new URL("https://wss.tradernet.com/");
    url.searchParams.set("X-NtApi-PublicKey", publicKey.trim());
    url.searchParams.set("X-NtApi-Sig", signatureHex);
    url.searchParams.set("X-NtApi-Timestamp", timestamp);
    return url.toString();
}

/**
 * Preserve the existing SID-authenticated production-session contract.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTradeNetProductionSession(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const userData = /** @type {Record<string, unknown>} */ (value);
    return userData.isDemo !== true &&
        String(userData.mode || "").trim().toLowerCase() === "prod" &&
        userData.real !== false;
}

/**
 * Verify that the WebSocket identity belongs to the configured broker login.
 * TradeNet documents authLogin, login and clientLogin in userData. Never
 * forward or retain the identity value itself in diagnostics.
 * @param {unknown} value
 * @param {string} expectedLogin
 * @returns {boolean}
 */
export function isTradeNetProductionSessionForLogin(value, expectedLogin) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        typeof expectedLogin !== "string" || !expectedLogin.trim()) return false;
    const userData = /** @type {Record<string, unknown>} */ (value);
    if ((userData.isDemo !== undefined && typeof userData.isDemo !== "boolean") ||
        userData.isDemo === true ||
        String(userData.mode || "").trim().toLowerCase() !== "prod" ||
        userData.real === false) return false;
    const expected = expectedLogin.trim().toLowerCase();
    return ["authLogin", "clientLogin", "login"].some(key =>
        typeof userData[key] === "string" &&
        userData[key].trim().toLowerCase() === expected
    );
}

/**
 * A Cloudflare HTML 403 is an edge rejection, not a structured API-key
 * authentication error. Do not trigger password/SID fallback for this response.
 * @param {Response} response
 * @returns {boolean}
 */
export function isTradeNetCloudflareHtmlForbidden(response) {
    if (response.status !== 403) return false;
    const contentType = response.headers.get("Content-Type") || "";
    if (!/^text\/html(?:\s*;|$)/i.test(contentType.trim())) return false;
    return response.headers.get("Server")?.trim().toLowerCase() === "cloudflare" ||
        Boolean(response.headers.get("CF-Ray")) ||
        Boolean(response.headers.get("CF-Mitigated"));
}

/**
 * Open a bounded-by-caller API-key authenticated WebSocket upgrade.
 * @param {string} publicKey
 * @param {string} privateKey
 * @param {AbortSignal} signal
 * @returns {Promise<Response & { webSocket?: WebSocket | null }>}
 */
export async function openTradeNetApiKeyWebSocket(publicKey, privateKey, signal) {
    const url = await createTradeNetApiKeyWebSocketUrl(publicKey, privateKey);
    return /** @type {Response & { webSocket?: WebSocket | null }} */ (
        await fetch(url, {
            headers: { Upgrade: "websocket", "User-Agent": TRADE_NET_USER_AGENT },
            signal
        })
    );
}

/** @param {number} status @returns {number | null} */
export function getTradeNetWebSocketHandshakeStatus(status) {
    return Number.isFinite(Number(status)) ? Number(status) : null;
}

/** @param {number | null} status @returns {Error & {status: number}} */
export function createTradeNetWebSocketHandshakeError(status) {
    const message = status
        ? "TradeNet rejected the WebSocket upgrade (HTTP " + status + ")."
        : "TradeNet did not accept the WebSocket upgrade.";
    return Object.assign(new Error(message), {
        status: status === 401 || status === 403 ? status : 502
    });
}
