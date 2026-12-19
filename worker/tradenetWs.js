// @ts-check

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
        headers: { Upgrade: "websocket" },
        signal
    });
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
