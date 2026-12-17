// @ts-check

import { createTradeNetSafeError } from "./tradenetErrors.js";

const VERIFICATION_FLAG_NAMES = Object.freeze([
  "verificationRequired",
  "needVerification",
  "challengeRequired",
  "captchaRequired",
  "twoFactorRequired",
  "otpRequired",
  "smsRequired"
]);

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function asLoginPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return /** @type {Record<string, unknown>} */ (value);
}

/**
 * Sanitize provider text for local classification only. It is never returned
 * in a diagnostic object or attached to a safe error.
 * @param {unknown} value
 * @returns {string | null}
 */
function sanitizeProviderLoginMessage(value) {
  if (typeof value !== "string") return null;
  const sanitized = value
    .replace(/(password|passwd|pwd|login|username|email|sid|token|signature|secret)\s*[:=]\s*[^,\s;)]+/gi, "$1=[redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email redacted]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[phone redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return sanitized || null;
}

/**
 * @param {Record<string, unknown> | null} payload
 * @returns {string | null}
 */
function providerLoginMessage(payload) {
  return sanitizeProviderLoginMessage(payload?.error ?? payload?.errMsg ?? payload?.message);
}

/**
 * @param {Record<string, unknown> | null} payload
 * @returns {number | string | null}
 */
function providerLoginCode(payload) {
  const value = payload?.errorCode ?? payload?.code;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^[A-Za-z0-9_.-]{1,32}$/.test(value)) return value;
  return null;
}

/**
 * Classify blocked-account wording without returning or preserving provider text.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTradeNetLoginBlockedMessage(value) {
  const message = sanitizeProviderLoginMessage(value);
  return typeof message === "string" &&
    /(?:login|sign[\s-]?in|account).{0,80}(?:blocked|locked|disabled)|(?:blocked|locked|disabled).{0,80}(?:login|sign[\s-]?in|account)/i.test(message);
}

/**
 * @param {Record<string, unknown> | null} payload
 * @returns {boolean}
 */
function hasVerificationChallengeFlag(payload) {
  return VERIFICATION_FLAG_NAMES.some((name) =>
    payload !== null &&
    Object.prototype.hasOwnProperty.call(payload, name) &&
    payload[name] !== false &&
    payload[name] !== null &&
    payload[name] !== ""
  );
}

/**
 * Read Retry-After first, then the provider's bounded duration wording.
 * The returned value is internal cooldown input and is not provider text.
 * @param {Response} response
 * @param {unknown} payload
 * @returns {number | null}
 */
export function getTradeNetLoginProviderRetryAfterMilliseconds(response, payload) {
  const value = response?.headers?.get?.("Retry-After");
  if (typeof value === "string" && value.trim()) {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  const message = providerLoginMessage(asLoginPayload(payload));
  if (typeof message !== "string" || !message.trim()) return null;
  const match = message.match(/\b(\d+(?:[.,]\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b/i);
  if (!match) return null;
  const amount = Number(match[1].replace(",", "."));
  if (!Number.isFinite(amount) || amount < 0) return null;
  const unit = match[2].toLowerCase();
  const multiplier = unit.startsWith("sec") ? 1000
    : unit.startsWith("min") ? 60 * 1000
      : unit.startsWith("hour") || unit.startsWith("hr") ? 60 * 60 * 1000
        : 24 * 60 * 60 * 1000;
  const duration = Math.ceil(amount * multiplier);
  return Number.isSafeInteger(duration) ? duration : null;
}

/**
 * @param {number} status
 * @param {unknown} payload
 * @returns {ReturnType<typeof createTradeNetSafeError>}
 */
export function classifyTradeNetLoginHttpFailure(status, payload) {
  const source = asLoginPayload(payload);
  const blocked = source?.blocked === true || isTradeNetLoginBlockedMessage(providerLoginMessage(source));
  const code = blocked ? "login_locked"
    : status >= 500 ? "upstream_unavailable" : "authentication_failed";
  const safeStatus = blocked ? 423 : status >= 500 ? 502 : 401;
  return createTradeNetSafeError(code, safeStatus, {
    phase: blocked ? "login_blocked" : "login_http_response",
    loginResponseReceived: true,
    loginHttpStatus: status,
    payloadReceived: Boolean(payload)
  });
}

/**
 * @param {number} status
 * @param {unknown} payload
 * @param {{responseOk?: boolean, detectRateLimit?: boolean, retryAfterMs?: number | null}=} [options]
 * @returns {ReturnType<typeof createTradeNetSafeError>}
 */
export function classifyTradeNetLoginPayloadFailure(status, payload, options = {}) {
  const source = asLoginPayload(payload);
  const message = providerLoginMessage(source);
  const errorCode = providerLoginCode(source);
  const blocked = source?.blocked === true || isTradeNetLoginBlockedMessage(message);
  const rateLimited = !blocked && options.detectRateLimit === true && (
    status === 429 ||
    Number(errorCode) === 429 ||
    /request limit has been exceeded|too many requests|rate.?limit/i.test(message || "")
  );
  const retryAfterMs = typeof options.retryAfterMs === "number" &&
    Number.isFinite(options.retryAfterMs) ? options.retryAfterMs : null;

  /** @type {string[]} */
  const failedChecks = [];
  if (!source) failedChecks.push("login_payload_missing_or_invalid_json");
  if (source?.success !== true) failedChecks.push("success_not_true");
  if (source?.logged !== true) failedChecks.push("logged_not_true");
  if (typeof source?.SID !== "string" || source.SID.length < 10) failedChecks.push("sid_missing_or_invalid");
  if (source?.real !== true) failedChecks.push("production_session_not_confirmed");
  if (message || errorCode !== null) failedChecks.push("provider_returned_login_error");
  if (blocked) failedChecks.push("login_blocked_cooldown");
  if (rateLimited) failedChecks.push("login_rate_limit_cooldown");

  const responseOk = options.responseOk !== false;
  /** @type {"login_locked" | "rate_limited" | "access_forbidden" | "upstream_unavailable" | "authentication_failed"} */
  const code = blocked ? "login_locked"
    : rateLimited ? "rate_limited"
      : source?.real === false ? "access_forbidden"
        : !responseOk && status >= 500 ? "upstream_unavailable"
          : "authentication_failed";
  const safeStatus = blocked ? 423
    : rateLimited ? 429
      : source?.real === false ? 403
        : !responseOk && status >= 500 ? 502
          : 401;
  const diagnostics = {
    phase: blocked ? "login_blocked" : rateLimited ? "login_rate_limited" : "login_response_validation",
    loginResponseReceived: true,
    loginHttpStatus: status,
    payloadReceived: Boolean(payload),
    success: source?.success === true,
    logged: source?.logged === true,
    sidPresent: typeof source?.SID === "string" && source.SID.length >= 10,
    productionSession: source?.real === true ? true : source?.real === false ? false : null,
    verificationChallengeIndicated: hasVerificationChallengeFlag(source),
    providerErrorFieldPresent: Boolean(source && [
      "errMsg", "error", "errorCode", "code", "message"
    ].some((key) => Object.prototype.hasOwnProperty.call(source, key))),
    ...(errorCode !== null ? { providerErrorCode: errorCode } : {}),
    ...(retryAfterMs !== null ? { retryAfterSeconds: Math.ceil(retryAfterMs / 1000) } : {}),
    ...(blocked || rateLimited
      ? { retryWindowSource: retryAfterMs !== null ? "tradenet" : "not_provided" }
      : {}),
    failedChecks
  };
  return createTradeNetSafeError(code, safeStatus, diagnostics);
}
