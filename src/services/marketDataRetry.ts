export interface MarketDataRetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  shouldRetry?: (error: unknown) => boolean;
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

function errorStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null;
  const record = error as Record<string, unknown>;
  const value = record.status ?? record.statusCode ?? record.code;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

function retryAfterDelayMs(error: unknown, now: number): number | null {
  if (!error || typeof error !== 'object') return null;
  const record = error as Record<string, unknown>;
  if (typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs)) {
    return Math.max(0, Math.min(60_000, record.retryAfterMs));
  }
  const headers = record.headers as { get?: (name: string) => string | null } | undefined;
  const raw = headers?.get?.('Retry-After');
  if (!raw) return null;
  const seconds = Number(raw);
  const delay = Number.isFinite(seconds) && raw.trim() !== ''
    ? seconds * 1000
    : Date.parse(raw) - now;
  if (!Number.isFinite(delay)) return null;
  return Math.max(0, Math.min(60_000, delay));
}

/** Retry network/transient HTTP failures only; never retry validation or auth errors. */
export function isRetryableMarketDataError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  if (record.name === 'AbortError' || record.name === 'ValidationError') return false;

  const code = typeof record.code === 'string' ? record.code.toUpperCase() : '';
  if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH'].includes(code)) return true;
  const status = errorStatus(error);
  if (status !== null) {
    return status === 408 || status === 425 || status === 429 || status >= 500;
  }
  if (error instanceof TypeError) return true;
  const message = typeof record.message === 'string' ? record.message : '';
  return /failed to fetch|network error|network request failed|econnreset|socket hang up|timed out|timeout/i.test(message);
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, delayMs));
}

/**
 * Executes bounded exponential backoff with jitter. A provider Retry-After
 * response always takes precedence over local backoff and is capped at one
 * minute so a malformed response cannot stall the request indefinitely.
 */
export async function retryMarketDataRequest<T>(
  request: () => Promise<T>,
  options: MarketDataRetryOptions = {}
): Promise<T> {
  const requestedAttempts = options.attempts ?? 2;
  const requestedBaseDelayMs = options.baseDelayMs ?? 250;
  const requestedMaxDelayMs = options.maxDelayMs ?? 2_000;
  const attempts = Number.isFinite(requestedAttempts)
    ? Math.max(1, Math.min(4, Math.floor(requestedAttempts)))
    : 2;
  const baseDelayMs = Number.isFinite(requestedBaseDelayMs)
    ? Math.max(0, requestedBaseDelayMs)
    : 250;
  const maxDelayMs = Number.isFinite(requestedMaxDelayMs)
    ? Math.max(baseDelayMs, requestedMaxDelayMs)
    : Math.max(baseDelayMs, 2_000);
  const shouldRetry = options.shouldRetry ?? isRetryableMarketDataError;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      if (attempt >= attempts || !shouldRetry(error)) throw error;
      const exponentDelay = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
      const jitter = Math.max(0, Math.min(1, random()));
      const localDelay = Math.round(exponentDelay * (0.5 + jitter * 0.5));
      const serverDelay = retryAfterDelayMs(error, now());
      await sleep(serverDelay === null ? localDelay : Math.max(localDelay, serverDelay));
    }
  }
  throw new Error('Market data retry exhausted without a result.');
}
