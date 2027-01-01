// @ts-check

const TRADE_NET_ERROR_CODES = Object.freeze({
  missing_secrets: { status: 503, message: "FREEDOM_LOGIN and FREEDOM_PASSWORD must be configured as Worker secrets." },
  api_secrets_missing: { status: 503, message: "Freedom API secrets are missing from this Worker environment." },
  api_signing_failed: { status: 502, message: "The TradeNet API request could not be signed in this Worker." },
  api_request_timeout: { status: 504, message: "TradeNet API request timed out. Retry the request later." },
  api_request_network_error: { status: 502, message: "The TradeNet API request could not reach the provider." },
  api_response_failed: { status: 502, message: "The TradeNet API response could not be read." },
  login_request_timeout: { status: 504, message: "TradeNet login request timed out. Retry after the broker is reachable." },
  login_request_network_error: { status: 502, message: "The Worker could not reach the TradeNet login service." },
  login_response_invalid: { status: 502, message: "TradeNet returned an invalid login response." },
  upstream_service_unavailable: { status: 503, message: "TradeNet is temporarily unavailable." },
  unsupported_command: { status: 400, message: "Unsupported TradeNet command." },
  upstream_rejected: { status: 400, message: "TradeNet rejected the request." },
  authentication_failed: { status: 401, message: "TradeNet login failed or requested additional verification." },
  access_forbidden: { status: 403, message: "TradeNet access is forbidden." },
  login_locked: { status: 423, message: "TradeNet login is blocked. Contact broker support before retrying." },
  rate_limited: { status: 429, message: "TradeNet is rate limited. Retry after the indicated interval." },
  recovery_window: { status: 503, message: "TradeNet login recovery is pending. Retry after the indicated interval." },
  invalid_symbol: { status: 400, message: "Invalid TradeNet symbol." },
  invalid_response: { status: 502, message: "TradeNet returned an invalid response." },
  portfolio_snapshot_incomplete: { status: 502, message: "TradeNet portfolio WebSocket snapshot is not fully loaded." },
  market_depth_snapshot_oversized: { status: 502, message: "TradeNet sent more Market Depth data than this snapshot can safely process." },
  market_depth_stream_closed: { status: 502, message: "TradeNet closed the live Market Depth stream." },
  market_depth_connection_failed: { status: 502, message: "TradeNet's live Market Depth connection failed." },
  market_depth_update_oversized: { status: 502, message: "TradeNet sent an oversized Market Depth update." },
  market_depth_non_production_session: { status: 502, message: "TradeNet authenticated a demo or non-production Market Depth session." },
  market_depth_subscription_rejected: { status: 502, message: "TradeNet rejected the Market Depth subscription." },
  market_depth_update_failed: { status: 502, message: "TradeNet Market Depth update could not be processed." },
  market_depth_resubscription_failed: { status: 502, message: "TradeNet Market Depth resubscription failed." },
  market_depth_out_of_sync: { status: 502, message: "TradeNet Market Depth could not recover synchronization after repeated resubscription attempts." },
  market_depth_max_duration: { status: 502, message: "This live Market Depth session reached its maximum duration. Close and reopen the modal to continue." },
  quote_stream_symbol_mismatch: { status: 502, message: "TradeNet quote stream did not return the requested symbol." },
  cashflow_pagination_changed: { status: 502, message: "TradeNet cashflow total changed during pagination. Existing history was left unchanged; retry the refresh." },
  cashflow_retrieval_limit: { status: 502, message: "TradeNet cashflow history exceeds the safe retrieval limit. Existing history was left unchanged." },
  upstream_unavailable: { status: 502, message: "TradeNet is temporarily unavailable." },
  broker_report_timeout: { status: 504, message: "TradeNet broker report request timed out. Retry this report later." },
  broker_report_network_error: { status: 502, message: "The TradeNet broker report request could not reach the provider." },
  broker_report_rejected: { status: 502, message: "TradeNet rejected the historical broker report request." },
  broker_report_invalid: { status: 502, message: "TradeNet returned an incomplete or invalid historical report. No value was stored." }
});

const TRADE_NET_STATUS_MESSAGES = Object.freeze({
  400: "TradeNet rejected the request.",
  401: "TradeNet authentication failed.",
  403: "TradeNet access is forbidden.",
  423: "TradeNet login is blocked. Contact broker support before retrying.",
  429: "TradeNet is rate limited. Retry after the indicated interval.",
  502: "TradeNet is temporarily unavailable.",
  503: "TradeNet is temporarily unavailable.",
  504: "TradeNet request timed out."
});

const SAFE_HTTP_STATUSES = new Set([400, 401, 403, 423, 429, 502, 503, 504]);
const SAFE_DIAGNOSTIC_PHASES = new Set([
  "login_blocked",
  "login_rate_limited",
  "login_response_validation",
  "login_http_response",
  "login_blocked_cooldown",
  "login_rate_limit_cooldown",
  "login_edge_denied_response",
  "login_edge_denied_cooldown",
  "legacy_edge_denied_cooldown",
  "api_key_websocket_edge_denied_cooldown",
  "login_request",
  "login_response",
  "api_signing",
  "api_request",
  "api_response",
  "broker_report_request",
  "broker_report_response",
  "broker_report_validation"
]);
const SAFE_FAILED_CHECKS = new Set([
  "login_payload_missing_or_invalid_json",
  "success_not_true",
  "logged_not_true",
  "sid_missing_or_invalid",
  "production_session_not_confirmed",
  "provider_returned_login_error",
  "login_blocked_cooldown",
  "login_rate_limit_cooldown"
]);
const SAFE_PROVIDER_ERROR_CATEGORIES = new Set([
  "login_blocked",
  "rate_limited",
  "device_verification_required",
  "verification_required",
  "credentials_rejected",
  "account_unavailable",
  "provider_rejected"
]);
const SAFE_RETRY_WINDOW_SOURCES = new Set(["tradenet", "not_provided"]);
const SAFE_LOGIN_RESPONSE_CONTENT_TYPES = new Set(["json", "html", "text", "other", "missing"]);
const SAFE_LOGIN_RESPONSE_BODY_FORMATS = new Set([
  "json", "html", "empty", "invalid_json", "non_json", "truncated", "unreadable"
]);
const SAFE_LOGIN_UPSTREAM_SERVERS = new Set(["cloudflare", "other", "missing"]);
const SAFE_CLOUDFLARE_MITIGATION_STATES = new Set(["challenge", "other"]);
const SAFE_BROKER_REPORT_REASONS = new Set([
  "timeout", "network_error", "provider_rejected", "upstream_http_error",
  "invalid_payload", "invalid_json", "response_body_error", "credentials_missing",
  "signing_failed", "missing_net_assets", "invalid_net_assets",
  "incomplete_account_snapshot", "currency_unavailable", "non_usd_currency"
]);
const SAFE_REQUEST_COMMANDS = new Set([
  "getPositionJson", "getOPQ", "getTradingLimits", "getTradesHistory",
  "getStockQuotesJson", "getNews", "getHloc", "getUserCashFlows",
  "getNotifyOrderJson", "getCrossRatesForDate", "getBrokerReport", "getSidInfo"
]);
const MAX_RETRY_AFTER_SECONDS = 7 * 24 * 60 * 60;

/**
 * @typedef {object} TradeNetSafeDiagnostics
 * @property {string=} phase
 * @property {number=} retryAfterSeconds
 * @property {boolean=} loginResponseReceived
 * @property {number=} loginHttpStatus
 * @property {boolean=} apiKeyHandshakeResponseReceived
 * @property {number=} apiKeyHandshakeStatus
 * @property {boolean=} payloadReceived
 * @property {boolean=} success
 * @property {boolean=} logged
 * @property {boolean=} sidPresent
 * @property {boolean|null=} productionSession
 * @property {boolean=} providerErrorFieldPresent
 * @property {number|string=} providerErrorCode
 * @property {"login_blocked"|"rate_limited"|"device_verification_required"|"verification_required"|"credentials_rejected"|"account_unavailable"|"provider_rejected"=} providerErrorCategory
 * @property {string=} reason
 * @property {string=} requestCommand
 * @property {number=} upstreamHttpStatus
 * @property {string=} retryWindowSource
 * @property {string[]=} failedChecks
 * @property {boolean=} verificationChallengeIndicated
 * @property {"json"|"html"|"text"|"other"|"missing"=} responseContentType
 * @property {"json"|"html"|"empty"|"invalid_json"|"non_json"|"truncated"|"unreadable"=} responseBodyFormat
 * @property {"challenge"|"other"=} cloudflareMitigated
 * @property {string=} cloudflareRay
 * @property {"cloudflare"|"other"|"missing"=} upstreamServer
 */

/**
 * An explicitly tagged TradeNet failure whose code maps to fixed client copy.
 * Never pass provider text as the Error message or attach it to diagnostics.
 */
class TradeNetSafeError extends Error {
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
            : status === 503 ? "upstream_service_unavailable"
              : status === 504 ? "api_request_timeout"
                : "upstream_unavailable";
  return new TradeNetSafeError(code, status, diagnostics);
}

/**
 * Retain only allowlisted scalar login diagnostics and fixed diagnostic enums.
 * Provider messages, raw payloads, SIDs, credentials and arbitrary fields never pass.
 * @param {unknown} value
 * @returns {TradeNetSafeDiagnostics | null}
 */
export function sanitizeTradeNetDiagnostics(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = /** @type {Record<string, unknown>} */ (value);
  /** @type {TradeNetSafeDiagnostics} */
  const safe = {};
  if (typeof source.phase === "string" && SAFE_DIAGNOSTIC_PHASES.has(source.phase)) {
    safe.phase = source.phase;
  }
  const retryAfterSeconds = Number(source.retryAfterSeconds);
  if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
    safe.retryAfterSeconds = Math.min(retryAfterSeconds, MAX_RETRY_AFTER_SECONDS);
  }
  const safeRecord = /** @type {Record<string, unknown>} */ (safe);
  for (const key of [
    "loginResponseReceived",
    "apiKeyHandshakeResponseReceived",
    "payloadReceived",
    "success",
    "logged",
    "sidPresent",
    "providerErrorFieldPresent",
    "verificationChallengeIndicated"
  ]) {
    if (typeof source[key] === "boolean") {
      safeRecord[key] = source[key];
    }
  }
  if (source.productionSession === true || source.productionSession === false || source.productionSession === null) {
    safe.productionSession = source.productionSession;
  }
  const loginHttpStatus = Number(source.loginHttpStatus);
  if (Number.isInteger(loginHttpStatus) && loginHttpStatus >= 100 && loginHttpStatus <= 599) {
    safe.loginHttpStatus = loginHttpStatus;
  }
  const apiKeyHandshakeStatus = Number(source.apiKeyHandshakeStatus);
  if (Number.isInteger(apiKeyHandshakeStatus) && apiKeyHandshakeStatus >= 100 && apiKeyHandshakeStatus <= 599) {
    safe.apiKeyHandshakeStatus = apiKeyHandshakeStatus;
  }
  if (typeof source.providerErrorCode === "number" && Number.isSafeInteger(source.providerErrorCode)) {
    safe.providerErrorCode = source.providerErrorCode;
  } else if (typeof source.providerErrorCode === "string" && /^[A-Za-z0-9_.-]{1,32}$/.test(source.providerErrorCode)) {
    safe.providerErrorCode = source.providerErrorCode;
  }
  if (typeof source.providerErrorCategory === "string" &&
      SAFE_PROVIDER_ERROR_CATEGORIES.has(source.providerErrorCategory)) {
    safe.providerErrorCategory = /** @type {TradeNetSafeDiagnostics["providerErrorCategory"]} */ (source.providerErrorCategory);
  }
  if (typeof source.retryWindowSource === "string" && SAFE_RETRY_WINDOW_SOURCES.has(source.retryWindowSource)) {
    safe.retryWindowSource = source.retryWindowSource;
  }
  if (typeof source.responseContentType === "string" &&
      SAFE_LOGIN_RESPONSE_CONTENT_TYPES.has(source.responseContentType)) {
    safe.responseContentType = /** @type {TradeNetSafeDiagnostics["responseContentType"]} */ (source.responseContentType);
  }
  if (typeof source.responseBodyFormat === "string" &&
      SAFE_LOGIN_RESPONSE_BODY_FORMATS.has(source.responseBodyFormat)) {
    safe.responseBodyFormat = /** @type {TradeNetSafeDiagnostics["responseBodyFormat"]} */ (source.responseBodyFormat);
  }
  if (typeof source.cloudflareMitigated === "string" &&
      SAFE_CLOUDFLARE_MITIGATION_STATES.has(source.cloudflareMitigated)) {
    safe.cloudflareMitigated = /** @type {TradeNetSafeDiagnostics["cloudflareMitigated"]} */ (source.cloudflareMitigated);
  }
  if (typeof source.cloudflareRay === "string" && /^[a-f0-9]{8,32}(?:-[a-z]{2,4})?$/i.test(source.cloudflareRay)) {
    safe.cloudflareRay = source.cloudflareRay;
  }
  if (typeof source.upstreamServer === "string" && SAFE_LOGIN_UPSTREAM_SERVERS.has(source.upstreamServer)) {
    safe.upstreamServer = /** @type {TradeNetSafeDiagnostics["upstreamServer"]} */ (source.upstreamServer);
  }
  if (typeof source.reason === "string" && SAFE_BROKER_REPORT_REASONS.has(source.reason)) {
    safe.reason = source.reason;
  }
  if (typeof source.requestCommand === "string" && SAFE_REQUEST_COMMANDS.has(source.requestCommand)) {
    safe.requestCommand = source.requestCommand;
  }
  const upstreamHttpStatus = Number(source.upstreamHttpStatus);
  if (Number.isInteger(upstreamHttpStatus) && upstreamHttpStatus >= 100 && upstreamHttpStatus <= 599) {
    safe.upstreamHttpStatus = upstreamHttpStatus;
  }
  if (Array.isArray(source.failedChecks)) {
    const failedChecks = source.failedChecks
      .filter(item => typeof item === "string" && SAFE_FAILED_CHECKS.has(item));
    if (failedChecks.length > 0) safe.failedChecks = failedChecks;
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
  const diagnosticSource = {
    ...(source.diagnostics && typeof source.diagnostics === "object" && !Array.isArray(source.diagnostics)
      ? source.diagnostics
      : {}),
    ...(source.retryAfterSeconds !== undefined ? { retryAfterSeconds: source.retryAfterSeconds } : {})
  };
  const diagnostics = sanitizeTradeNetDiagnostics(diagnosticSource);
  return { status, message, ...(diagnostics ? { diagnostics } : {}) };
}
