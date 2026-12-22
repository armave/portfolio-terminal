// @ts-check

const CACHE_SCHEMA_VERSION = 1;
const CACHE_KEY_PREFIX = "market-data:v1:";
const MAX_CACHE_ENTRY_BYTES = 1_000_000;

/**
 * @typedef {{
 *   schemaVersion: number,
 *   provider: string,
 *   fetchedAt: number,
 *   freshUntil: number,
 *   staleUntil: number,
 *   value: unknown
 * }} ProviderCacheEnvelope
 */

/**
 * Public provider cache only. Account data, credentials and session material
 * must never be written through this interface.
 * @typedef {{
 *   get: (key: string, type: "json") => Promise<unknown>,
 *   put: (key: string, value: string, options: { expirationTtl: number }) => Promise<void>,
 *   delete?: (key: string) => Promise<void>
 * }} PublicMarketDataKV
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string} provider
 * @param {number} now
 * @returns {ProviderCacheEnvelope | null}
 */
function normalizeEnvelope(value, provider, now) {
  if (!isRecord(value) ||
      value.schemaVersion !== CACHE_SCHEMA_VERSION ||
      value.provider !== provider ||
      typeof value.fetchedAt !== "number" || !Number.isSafeInteger(value.fetchedAt) ||
      typeof value.freshUntil !== "number" || !Number.isSafeInteger(value.freshUntil) ||
      typeof value.staleUntil !== "number" || !Number.isSafeInteger(value.staleUntil) ||
      value.fetchedAt <= 0 ||
      value.freshUntil <= value.fetchedAt ||
      value.staleUntil < value.freshUntil ||
      value.staleUntil <= now ||
      !Object.prototype.hasOwnProperty.call(value, "value") ||
      !isCacheableValue(value.value)) {
    return null;
  }
  return /** @type {ProviderCacheEnvelope} */ (value);
}

/**
 * A provider response must be a validated object or array. Empty arrays are
 * permitted for feeds where an empty response is a valid provider result.
 * @param {unknown} value
 * @returns {boolean}
 */
function isCacheableValue(value) {
  if (Array.isArray(value)) return true;
  return isRecord(value) &&
    Object.keys(value).length > 0 &&
    !Object.prototype.hasOwnProperty.call(value, "error") &&
    value.ok !== false;
}

/**
 * @param {ProviderCacheEnvelope} envelope
 * @param {number} now
 * @param {boolean} stale
 */
function attachCacheMetadata(envelope, now, stale) {
  const metadata = {
    provider: envelope.provider,
    fetchedAt: envelope.fetchedAt,
    freshUntil: envelope.freshUntil,
    staleUntil: envelope.staleUntil,
    freshness: stale || envelope.freshUntil <= now ? "stale" : "fresh"
  };
  if (!isRecord(envelope.value)) return envelope.value;
  return { ...envelope.value, cacheMetadata: metadata };
}

/**
 * Create a bounded, versioned cache for public market-data provider responses.
 * In-memory entries are an isolate-local optimization. KV provides shared
 * completed-response reuse but is eventually consistent and does not serialize
 * concurrent cold-cache misses. This module deliberately stores no Promises.
 *
 * @param {{
 *   now?: () => number,
 *   maxEntries?: number,
 *   onCacheError?: (operation: "read" | "write" | "delete", provider: string) => void
 * }} [options]
 */
export function createProviderResponseCache(options = {}) {
  const now = options.now ?? (() => Date.now());
  const requestedMaxEntries = options.maxEntries;
  const maxEntries = typeof requestedMaxEntries === "number" &&
    Number.isSafeInteger(requestedMaxEntries) && requestedMaxEntries > 0
    ? requestedMaxEntries
    : 500;
  const onCacheError = options.onCacheError;
  /** @type {Map<string, ProviderCacheEnvelope>} */
  const memory = new Map();

  /** @param {string} key @param {ProviderCacheEnvelope} envelope */
  const remember = (key, envelope) => {
    memory.delete(key);
    memory.set(key, envelope);
    if (memory.size > maxEntries) {
      const oldestKey = memory.keys().next().value;
      if (oldestKey !== undefined) memory.delete(oldestKey);
    }
  };

  /** @param {string} provider @param {string} key */
  const createStorageKey = async (provider, key) => {
    if (!/^[a-z0-9_-]{1,40}$/.test(provider) ||
        typeof key !== "string" || !key.trim() || key.length > 256) {
      throw new Error("Invalid public market-data cache identity.");
    }
    const input = new TextEncoder().encode(
      CACHE_SCHEMA_VERSION + "\u0000" + provider + "\u0000" + key
    );
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
    const suffix = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
    return CACHE_KEY_PREFIX + provider + ":" + suffix;
  };

  /**
   * Returns the newest still-retained envelope from this isolate or shared KV.
   * A stale envelope is returned as a candidate only; callers decide whether
   * the resource permits stale-if-error.
   * @param {string} provider
   * @param {string} key
   * @param {{kv?: PublicMarketDataKV, persist?: boolean}} [cacheOptions]
   * @returns {Promise<ProviderCacheEnvelope | null>}
   */
  async function get(provider, key, cacheOptions = {}) {
    const memoryKey = provider + ":" + key;
    const timestamp = now();
    let best = memory.get(memoryKey) ?? null;
    if (best && best.staleUntil <= timestamp) {
      memory.delete(memoryKey);
      best = null;
    } else if (best && best.freshUntil > timestamp && !(cacheOptions.persist && cacheOptions.kv)) {
      remember(memoryKey, best);
      return best;
    }

    if (cacheOptions.persist && cacheOptions.kv) {
      try {
        const storageKey = await createStorageKey(provider, key);
        const raw = await cacheOptions.kv.get(storageKey, "json");
        const shared = normalizeEnvelope(raw, provider, timestamp);
        if (shared && (!best || shared.fetchedAt > best.fetchedAt)) {
          best = shared;
          remember(memoryKey, shared);
        } else if (raw !== null && !shared && cacheOptions.kv.delete) {
          try {
            await cacheOptions.kv.delete(storageKey);
          } catch {
            onCacheError?.("delete", provider);
          }
        }
      } catch {
        onCacheError?.("read", provider);
      }
    }

    if (best) remember(memoryKey, best);
    return best;
  }

  /**
   * Stores only validated completed values. A failed KV write never discards
   * the in-memory result or turns the provider response into a request failure.
   * @param {string} provider
   * @param {string} key
   * @param {unknown} value
   * @param {{
   *   ttlMs: number,
   *   staleIfErrorMs?: number,
   *   kv?: PublicMarketDataKV,
   *   persist?: boolean
   * }} cacheOptions
   * @returns {Promise<ProviderCacheEnvelope | null>}
   */
  async function set(provider, key, value, cacheOptions) {
    if (!isCacheableValue(value) ||
        !Number.isSafeInteger(cacheOptions.ttlMs) ||
        cacheOptions.ttlMs < 1) {
      return null;
    }
    const fetchedAt = now();
    const requestedStaleIfErrorMs = cacheOptions.staleIfErrorMs;
    const staleIfErrorMs = typeof requestedStaleIfErrorMs === "number" &&
      Number.isSafeInteger(requestedStaleIfErrorMs) && requestedStaleIfErrorMs > 0
      ? requestedStaleIfErrorMs
      : 0;
    const envelope = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      provider,
      fetchedAt,
      freshUntil: fetchedAt + cacheOptions.ttlMs,
      staleUntil: fetchedAt + cacheOptions.ttlMs + staleIfErrorMs,
      value
    };
    remember(provider + ":" + key, envelope);

    if (cacheOptions.persist && cacheOptions.kv) {
      try {
        const storageKey = await createStorageKey(provider, key);
        const serialized = JSON.stringify(envelope);
        if (serialized.length <= MAX_CACHE_ENTRY_BYTES) {
          const expirationTtl = Math.max(60, Math.ceil((envelope.staleUntil - now()) / 1000));
          await cacheOptions.kv.put(storageKey, serialized, { expirationTtl });
        }
      } catch {
        onCacheError?.("write", provider);
      }
    }
    return envelope;
  }

  function clear() {
    memory.clear();
  }

  return { get, set, clear };
}

/**
 * @param {ProviderCacheEnvelope} envelope
 * @param {number} timestamp
 * @param {boolean} [stale]
 */
export function withProviderCacheMetadata(envelope, timestamp, stale = false) {
  return attachCacheMetadata(envelope, timestamp, stale);
}
