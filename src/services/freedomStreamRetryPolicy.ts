export interface FreedomStreamLoginBlock {
  /** Provider Retry-After window, or null when TradeNet supplied no usable retry time. */
  retryAfterMs: number | null;
  message: string;
}

const MIN_PROVIDER_RETRY_DELAY_MS = 1_000;
export const FREEDOM_STREAM_MAX_RETRY_DELAY_MS = 2_000_000_000;

const LOGIN_BLOCKED_MESSAGE =
  'TradeNet login is blocked. Use broker password recovery or contact broker support; automatic socket retries are paused until the provider retry window ends. Backup REST refreshes continue where available.';
const LOGIN_RATE_LIMITED_MESSAGE =
  'TradeNet login is rate limited. Automatic socket retries are paused until the provider retry window ends. Backup REST refreshes continue where available.';
const LOGIN_BLOCKED_NO_RETRY_MESSAGE =
  'TradeNet login is blocked. TradeNet did not provide a retry time. Automatic socket retries remain paused; contact broker support before trying again. Backup REST refreshes continue where available.';
const LOGIN_RATE_LIMITED_NO_RETRY_MESSAGE =
  'TradeNet login is rate limited. TradeNet did not provide a retry time. Automatic socket retries remain paused; contact broker support before trying again. Backup REST refreshes continue where available.';

/**
 * Identify only the Worker contract for an upstream TradeNet login lockout or
 * provider rate limit. Other HTTP 429 responses (for example, depth capacity)
 * retain their own error handling.
 */
export function getFreedomStreamLoginBlock(
  error: unknown,
  now: number = Date.now()
): FreedomStreamLoginBlock | null {
  if (!error || typeof error !== 'object') return null;
  const record = error as {
    status?: unknown;
    code?: unknown;
    diagnostics?: { phase?: unknown } | null;
    message?: unknown;
    headers?: { get?: (name: string) => string | null } | null;
  };
  const status = Number(record.status);
  const edgeDenialPhase = record.diagnostics?.phase;
  const edgeDenied = status === 403 &&
    record.code === 'access_forbidden' &&
    (edgeDenialPhase === 'login_edge_denied_response' ||
      edgeDenialPhase === 'login_edge_denied_cooldown' ||
      edgeDenialPhase === 'api_key_websocket_edge_denied_cooldown' ||
      edgeDenialPhase === 'legacy_edge_denied_cooldown');
  if (status !== 423 && status !== 429 && !edgeDenied) return null;
  if (edgeDenied) {
    const message = edgeDenialPhase === 'api_key_websocket_edge_denied_cooldown'
      ? 'TradeNet Cloudflare edge denied API-key WebSocket authentication. This does not indicate a password or private SID failure. Automatic quote and Market Depth WebSocket retries are paused until broker support confirms access is restored. Signed REST refreshes continue where available.'
      : edgeDenialPhase === 'legacy_edge_denied_cooldown'
        ? 'TradeNet Cloudflare edge denied an earlier authentication request, but the stored pre-upgrade state does not identify which authentication method. Automatic stream retries are paused until broker support confirms access is restored. Signed REST refreshes continue where available.'
        : 'TradeNet Cloudflare edge denied the password-login request. This is not evidence of an incorrect password. Automatic private portfolio and orders stream retries are paused until broker support confirms access is restored. Public API-key market-data streams and signed REST refreshes remain independent where available.';
    return { retryAfterMs: null, message };
  }
  const message = typeof record.message === 'string' ? record.message : '';
  if (status === 429 && !/tradenet.*(?:login|session|rate)|(?:login|session|rate).{0,60}tradenet|request limit has been exceeded|too many requests|rate.?limit/i.test(message)) {
    return null;
  }

  const retryAfter = record.headers && typeof record.headers.get === 'function'
    ? record.headers.get('Retry-After')
    : null;
  let retryAfterMs: number | null = null;

  if (typeof retryAfter === 'string' && retryAfter.trim()) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) {
      const providerDelayMs = Math.ceil(seconds * 1000);
      if (seconds >= 0 && Number.isSafeInteger(providerDelayMs)) {
        retryAfterMs = Math.max(MIN_PROVIDER_RETRY_DELAY_MS, providerDelayMs);
      }
    } else {
      const date = Date.parse(retryAfter);
      if (Number.isFinite(date)) {
        retryAfterMs = Math.max(MIN_PROVIDER_RETRY_DELAY_MS, date - now);
      }
    }
  }

  return {
    retryAfterMs,
    message: status === 423
      ? retryAfterMs === null ? LOGIN_BLOCKED_NO_RETRY_MESSAGE : LOGIN_BLOCKED_MESSAGE
      : retryAfterMs === null ? LOGIN_RATE_LIMITED_NO_RETRY_MESSAGE : LOGIN_RATE_LIMITED_MESSAGE
  };
}

/** Split very long provider cooldowns into safe timer chunks. */
