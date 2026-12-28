/**
 * Shared bounded deadline policy for the Freedom TradeNet transport.
 *
 * @remarks Keep the browser proxy deadline above the Worker/DO upstream deadline so
 * a server-side timeout can be returned as its typed, secret-safe response.
 */
export const TRADE_NET_UPSTREAM_TIMEOUT_MS = 30_000;
export const TRADE_NET_CLIENT_TIMEOUT_MS = 40_000;
export const TRADE_NET_QUOTE_SNAPSHOT_TIMEOUT_MS = 35_000;
