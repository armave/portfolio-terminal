// @ts-check

const TRADE_NET_ERROR_CODES = Object.freeze({
  missing_secrets: { status: 503, message: "TradeNet service is not configured." },
  unsupported_command: { status: 400, message: "Unsupported TradeNet command." },
  upstream_rejected: { status: 400, message: "TradeNet rejected the request." },
  authentication_failed: { status: 401, message: "TradeNet authentication failed." },
  access_forbidden: { status: 403, message: "TradeNet access is forbidden." },
  login_locked: { status: 423, message: "TradeNet login is blocked. Contact broker support before retrying." },
  rate_limited: { status: 429, message: "TradeNet is rate limited. Retry after the indicated interval." },
  recovery_window: { status: 503, message: "TradeNet login recovery is pending. Retry after the indicated interval." },
  invalid_symbol: { status: 400, message: "Invalid TradeNet symbol." },
  invalid_response: { status: 502, message: "TradeNet returned an invalid response." },
  upstream_unavailable: { status: 502, message: "TradeNet is temporarily unavailable." }
});

const TRADE_NET_STATUS_MESSAGES = Object.freeze({
  400: "TradeNet rejected the request.",
  401: "TradeNet authentication failed.",
  403: "TradeNet access is forbidden.",
  423: "TradeNet login is blocked. Contact broker support before retrying.",
  429: "TradeNet is rate limited. Retry after the indicated interval.",
  502: "TradeNet is temporarily unavailable.",
  503: "TradeNet service is temporarily unavailable."
});

const SAFE_HTTP_STATUSES = new Set([400, 401, 403, 423, 429, 502, 503]);
const SAFE_DIAGNOSTIC_PHASES = new Set([
  "login_blocked",
  "login_rate_limited",
  "login_response_validation",
  "login_http_response",
  "login_blocked_cooldown",
  "login_rate_limit_cooldown"
]);
const MAX_RETRY_AFTER_SECONDS = 7 * 24 * 60 * 60;

/**
 * An explicitly tagged TradeNet failure whose code maps to fixed client copy.
 * Never pass provider text as the Error message or attach it to diagnostics.
 */
export class TradeNetSafeError extends Error {
  /**
   * @param {keyof typeof TRADE_NET_ERROR_CODES} code
   * @param {number=} status
   * @param {unknown=} diagnostics
   */
  constructor(code, status, diagnostics) {
    const definition = TRADE_NET_ERROR_CODES[code] || TRADE_NET_ERROR_CODES.upstream_unavailable;
    super(definition.message);
    this.name = "TradeNetSafeError";
    this.code = Object.prototype.hasOwnProperty.call(TRADE_NET_ERROR_CODES, code)
      ? code
      : "upstream_unavailable";
    this.status = typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599
      ? status
      : definition.status;
    this.diagnostics = diagnostics;
  }
}

/**
 * @param {keyof typeof TRADE_NET_ERROR_CODES} code
 * @param {number=} status
 * @param {unknown=} diagnostics
 */
export function createTradeNetSafeError(code, status, diagnostics) {
  return new TradeNetSafeError(code, status, diagnostics);
}

/**
 * @param {number} status
 * @param {unknown=} diagnostics
 */
export function createTradeNetUpstreamError(status, diagnostics) {
  const code = status === 400 ? "upstream_rejected"
    : status === 401 ? "authentication_failed"
      : status === 403 ? "access_forbidden"
        : status === 423 ? "login_locked"
          : status === 429 ? "rate_limited"
            : "upstream_unavailable";
  return new TradeNetSafeError(code, status, diagnostics);
}

/**
 * Retain only allowlisted scalar diagnostics safe to return to clients.
 * @param {unknown} value
 * @returns {{phase?: string, retryAfterSeconds?: number} | null}
 */
export function sanitizeTradeNetDiagnostics(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = /** @type {Record<string, unknown>} */ (value);
  /** @type {{phase?: string, retryAfterSeconds?: number}} */
  const safe = {};
  if (typeof source.phase === "string" && SAFE_DIAGNOSTIC_PHASES.has(source.phase)) {
    safe.phase = source.phase;
  }
  const retryAfterSeconds = Number(source.retryAfterSeconds);
  if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
    safe.retryAfterSeconds = Math.min(retryAfterSeconds, MAX_RETRY_AFTER_SECONDS);
  }
  return Object.keys(safe).length > 0 ? safe : null;
}

/**
 * Unexpected errors never expose Error.message. Only supported status values are
 * retained; unknown statuses use the caller's fixed fallback (502 by default).
 * @param {unknown} error
 * @param {number=} fallbackStatus
 */
export function getTradeNetErrorResponse(error, fallbackStatus = 502) {
  const tagged = error instanceof TradeNetSafeError;
  const source = error && typeof error === "object"
    ? /** @type {Record<string, unknown>} */ (error)
    : {};
  const rawStatus = Number(source.status);
  const definition = tagged
    ? TRADE_NET_ERROR_CODES[/** @type {keyof typeof TRADE_NET_ERROR_CODES} */ (error.code)]
    : null;
  const fallback = SAFE_HTTP_STATUSES.has(fallbackStatus) ? fallbackStatus : 502;
  const status = SAFE_HTTP_STATUSES.has(rawStatus) ? rawStatus : definition?.status ?? fallback;
  const statusKey = /** @type {keyof typeof TRADE_NET_STATUS_MESSAGES} */ (status);
  const message = definition?.message ?? TRADE_NET_STATUS_MESSAGES[statusKey] ?? TRADE_NET_STATUS_MESSAGES[502];
  const diagnostics = sanitizeTradeNetDiagnostics(source.diagnostics);
  return { status, message, ...(diagnostics ? { diagnostics } : {}) };
}
