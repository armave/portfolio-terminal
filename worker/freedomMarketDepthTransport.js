// @ts-check

import { TRADE_NET_USER_AGENT } from "./tradenetHttp.js";

const FREEDOM_TRADENET_SOCKET_CONNECT_TIMEOUT_MS = 12_000;

/**
 * Accept only a complete initial Market Depth snapshot for the requested
 * instrument. Incremental messages and unrelated symbols cannot end resync.
 *
 * @param {unknown} payload
 * @param {unknown} requestedSymbol
 * @returns {boolean}
 */
export function hasFreedomMarketDepthSnapshot(payload, requestedSymbol) {
  const symbol = String(requestedSymbol || "").trim().toUpperCase();
  let found = false;
  /** @param {unknown} value */
  const visit = (value) => {
    if (found || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const record = /** @type {Record<string, unknown>} */ (value);
    if (Array.isArray(record.dom)) {
      visit(record.dom);
      return;
    }
    const responseSymbol = typeof record.i === "string"
      ? record.i.trim().toUpperCase()
      : symbol;
    const rawSequence = record.m ?? record.n;
    if (rawSequence === undefined || rawSequence === null ||
        (typeof rawSequence !== "number" && typeof rawSequence !== "string") ||
        (typeof rawSequence === "string" && rawSequence.trim() === "")) return;
    const sequence = Number(rawSequence);
    const hasFullSnapshotRows = Array.isArray(record.ins) &&
      Array.isArray(record.del) && Array.isArray(record.upd);
    const rawDepth = record.cnt;
    const depth = typeof rawDepth === "number" || typeof rawDepth === "string"
      ? Number(rawDepth)
      : null;
    const hasReportedDepth = depth !== null && Number.isSafeInteger(depth) && depth >= 0 &&
      !(typeof rawDepth === "string" && rawDepth.trim() === "");
    if (responseSymbol === symbol && Number.isSafeInteger(sequence) &&
        sequence === 0 && hasFullSnapshotRows && hasReportedDepth) {
      found = true;
    }
  };
  visit(payload);
  return found;
}

/**
 * Open a bounded upstream TradeNet WebSocket upgrade. The injected fetch
 * parameter exists for deterministic transport tests; production uses the
 * Cloudflare Worker fetch implementation.
 *
 * @param {string} url
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<Response & { webSocket?: WebSocket | null }>}
 */
export async function fetchFreedomTradeNetWebSocket(url, fetchImpl = fetch) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FREEDOM_TRADENET_SOCKET_CONNECT_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      headers: { Upgrade: "websocket", "User-Agent": TRADE_NET_USER_AGENT },
      signal: controller.signal
    });
    return /** @type {Response & { webSocket?: WebSocket | null }} */ (response);
  } finally {
    clearTimeout(timeout);
  }
}
