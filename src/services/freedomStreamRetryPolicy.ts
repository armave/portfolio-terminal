export interface FreedomStreamLoginBlock {
  retryAfterMs: number;
  message: string;
}

const DEFAULT_LOGIN_BLOCK_RETRY_MS = 60 * 60 * 1000;
const DEFAULT_RATE_LIMIT_RETRY_MS = 60 * 1000;
export const FREEDOM_STREAM_MAX_RETRY_DELAY_MS = 2_000_000_000;

const LOGIN_BLOCKED_MESSAGE =
  'TradeNet login is blocked. Use broker password recovery or contact broker support; automatic socket retries are paused until the provider retry window ends. Backup REST refreshes continue where available.';
const LOGIN_RATE_LIMITED_MESSAGE =
  'TradeNet login is rate limited. Automatic socket retries are paused until the provider retry window ends. Backup REST refreshes continue where available.';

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
    message?: unknown;
    headers?: { get?: (name: string) => string | null } | null;
  };
  const status = Number(record.status);
  if (status !== 423 && status !== 429) return null;
  const message = typeof record.message === 'string' ? record.message : '';
  if (status === 429 && !/tradenet.*(?:login|session|rate)|(?:login|session|rate).{0,60}tradenet|request limit has been exceeded|too many requests|rate.?limit/i.test(message)) {
    return null;
  }

  const fallbackMs = status === 423
    ? DEFAULT_LOGIN_BLOCK_RETRY_MS
    : DEFAULT_RATE_LIMIT_RETRY_MS;
  const retryAfter = record.headers && typeof record.headers.get === 'function'
    ? record.headers.get('Retry-After')
    : null;
  let retryAfterMs = fallbackMs;

  if (typeof retryAfter === 'string' && retryAfter.trim()) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      retryAfterMs = seconds * 1000;
    } else {
      const date = Date.parse(retryAfter);
      if (Number.isFinite(date)) retryAfterMs = Math.max(1000, date - now);
    }
  }

  return {
    retryAfterMs: Math.max(1000, Math.ceil(retryAfterMs)),
    message: status === 423 ? LOGIN_BLOCKED_MESSAGE : LOGIN_RATE_LIMITED_MESSAGE
  };
}

/** Split very long provider cooldowns into safe timer chunks. */
