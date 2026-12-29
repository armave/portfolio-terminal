// @ts-check

/**
 * @typedef {"admin" | "guest"} PortfolioStateUserRole
 * @typedef {{ userId: string, issuedAt?: number, expiresAt?: number | null, sessionVersion?: number, sessionType?: "admin-preview", parentAdminSessionKey?: string, parentAdminUserId?: string }} StoredPortfolioStateSession
 * @typedef {{ key: string, issuedAt: number, expiresAt: number }} PortfolioSessionIndexEntry
 * @typedef {{ version: 1, generation: number, sessions: PortfolioSessionIndexEntry[] }} PortfolioUserSessionIndex
 * @typedef {{ nonce: string, expiresAt: number }} PortfolioStateInternalNonce
 * @typedef {{ get: (key: string) => Promise<unknown>, put: (key: string, value: unknown) => Promise<unknown> }} PortfolioStateTransaction
 * @typedef {{ transaction: (callback: (transaction: PortfolioStateTransaction) => Promise<boolean>) => Promise<boolean> }} PortfolioStateTransactionalStorage
 * @typedef {{ adminSessionTtlMs: number, guestSessionTtlMs: number, adminPreviewSessionTtlMs: number, legacyGuestSessionTtlMs: number }} PortfolioStateSessionTtlPolicy
 * @typedef {{ request: Request, secret: unknown, assertionTtlMs: number, maxBodyBytes: number, storage: PortfolioStateTransactionalStorage, storageKey: string, maxNonceEntries: number, now?: number }} PortfolioStateInternalAuthorizationOptions
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** @param {unknown} value @returns {value is number} */
function isFiniteTimestamp(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/** @param {unknown} value @returns {Uint8Array | null} */
export function decodePortfolioStateAssertion(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) return null;
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Keep the indexed-session generation and membership checks identical across
 * normal request authentication, administrator preview validation and cleanup.
 * A missing index is accepted only for legacy session versions (undefined/zero);
 * a present but malformed index always fails closed.
 *
 * @param {unknown} index
 * @param {unknown} sessionVersion
 * @param {string} sessionKey
 * @param {number} maxSessions
 * @returns {boolean}
 */
export function isPortfolioSessionIndexCurrent(index, sessionVersion, sessionKey, maxSessions) {
  if (!index) return sessionVersion === undefined || sessionVersion === 0;
  if (!isRecord(index) || !Number.isSafeInteger(maxSessions) || maxSessions < 1) return false;
  const sessions = index.sessions;
  const indexed = Array.isArray(sessions) &&
    sessions.length <= maxSessions &&
    sessions.some((entry) => isRecord(entry) && entry.key === sessionKey);
  return Number.isSafeInteger(index.generation) && sessionVersion === index.generation && indexed;
}

/**
 * Resolve the existing absolute-expiry policy for an administrator, guest or
 * short-lived administrator-preview session. No issue time is inferred for
 * administrator/preview sessions; only legacy guests may reconstruct it from
 * their historical seven-day expiry.
 *
 * @param {unknown} sessionValue
 * @param {PortfolioStateUserRole} role
 * @param {boolean} isPreview
 * @param {number} now
 * @param {PortfolioStateSessionTtlPolicy} policy
 * @returns {{ issuedAt: number, expiresAt: number } | null}
 */
export function resolvePortfolioSessionLifetime(sessionValue, role, isPreview, now, policy) {
  if (!isRecord(sessionValue) || !Number.isFinite(now) ||
      (role !== "admin" && role !== "guest") ||
      !Number.isFinite(policy.adminSessionTtlMs) || policy.adminSessionTtlMs <= 0 ||
      !Number.isFinite(policy.guestSessionTtlMs) || policy.guestSessionTtlMs <= 0 ||
      !Number.isFinite(policy.adminPreviewSessionTtlMs) || policy.adminPreviewSessionTtlMs <= 0 ||
      !Number.isFinite(policy.legacyGuestSessionTtlMs) || policy.legacyGuestSessionTtlMs <= 0) {
    return null;
  }

  /** @type {number} */
  let issuedAt;
  /** @type {number} */
  let expiresAt;
  if (isPreview) {
    if (role !== "guest") return null;
    issuedAt = isFiniteTimestamp(sessionValue.issuedAt) ? sessionValue.issuedAt : Number.NaN;
    const policyExpiry = issuedAt + policy.adminPreviewSessionTtlMs;
    expiresAt = isFiniteTimestamp(sessionValue.expiresAt)
      ? Math.min(sessionValue.expiresAt, policyExpiry)
      : Number.NaN;
  } else if (role === "guest") {
    issuedAt = isFiniteTimestamp(sessionValue.issuedAt)
      ? sessionValue.issuedAt
      : isFiniteTimestamp(sessionValue.expiresAt)
        ? sessionValue.expiresAt - policy.legacyGuestSessionTtlMs
        : Number.NaN;
    expiresAt = issuedAt + policy.guestSessionTtlMs;
  } else {
    issuedAt = isFiniteTimestamp(sessionValue.issuedAt) ? sessionValue.issuedAt : Number.NaN;
    const policyExpiry = issuedAt + policy.adminSessionTtlMs;
    expiresAt = isFiniteTimestamp(sessionValue.expiresAt)
      ? Math.min(sessionValue.expiresAt, policyExpiry)
      : policyExpiry;
  }

  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= now) return null;
  return { issuedAt, expiresAt };
}

/**
 * Atomically consume a one-use internal assertion nonce. Malformed stored
 * ledgers fail closed; expired records are pruned in the same transaction
 * that reserves the new nonce.
 *
 * @param {PortfolioStateTransactionalStorage} storage
 * @param {string} storageKey
 * @param {string} nonce
 * @param {number} expiresAt
 * @param {number} maxEntries
 * @param {number} [now]
 * @returns {Promise<boolean>}
 */
export async function consumePortfolioStateInternalNonce(storage, storageKey, nonce, expiresAt, maxEntries, now) {
  if (typeof nonce !== "string" || !nonce ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= 0 ||
      !Number.isSafeInteger(maxEntries) || maxEntries < 1 ||
      (now !== undefined && !Number.isFinite(now))) return false;

  return storage.transaction(async (transaction) => {
    const currentTime = now === undefined ? Date.now() : now;
    const stored = await transaction.get(storageKey);
    if (stored !== undefined && (!Array.isArray(stored) || stored.length > maxEntries)) return false;

    /** @type {PortfolioStateInternalNonce[]} */
    const active = [];
    const records = Array.isArray(stored) ? stored : [];
    for (const entry of records) {
      if (!isRecord(entry) || typeof entry.nonce !== "string" ||
          !isFiniteTimestamp(entry.expiresAt) ||
          !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt <= 0) return false;
      if (entry.expiresAt > currentTime) {
        active.push({ ...entry, nonce: entry.nonce, expiresAt: entry.expiresAt });
      }
    }

    if (active.some((entry) => entry.nonce === nonce) || active.length >= maxEntries) return false;
    active.push({ nonce, expiresAt });
    await transaction.put(storageKey, active);
    return true;
  });
}

/**
 * Verify a signed v1 internal Durable Object request and atomically reserve
 * its one-use nonce. Request identity, query, body, timestamp and nonce are
 * covered by the HMAC; the nonce is consumed only after signature verification.
 *
 * @param {PortfolioStateInternalAuthorizationOptions} options
 * @returns {Promise<boolean>}
 */
export async function verifyPortfolioStateInternalRequest(options) {
  if (!options || typeof options !== "object") return false;
  const {
    request,
    secret: secretValue,
    assertionTtlMs,
    maxBodyBytes,
    storage,
    storageKey,
    maxNonceEntries
  } = options;
  const secret = typeof secretValue === "string" ? secretValue : "";
  const now = options.now === undefined ? Date.now() : options.now;
  if (!(request instanceof Request) || secret.length < 32 ||
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(assertionTtlMs) || assertionTtlMs < 1 ||
      !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0 ||
      !Number.isSafeInteger(maxNonceEntries) || maxNonceEntries < 1 ||
      typeof storageKey !== "string" || !storageKey ||
      !storage || typeof storage.transaction !== "function") return false;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (!url.pathname.startsWith("/internal/")) return false;

  const timestampHeader = request.headers.get("X-Portfolio-State-Timestamp");
  const nonce = request.headers.get("X-Portfolio-State-Nonce");
  const supplied = decodePortfolioStateAssertion(request.headers.get("X-Portfolio-State-Assertion"));
  const timestamp = timestampHeader === null ? Number.NaN : Number(timestampHeader);
  if (!Number.isSafeInteger(timestamp) ||
      Math.abs(now - timestamp) > assertionTtlMs ||
      typeof nonce !== "string" ||
      !/^[a-f0-9]{32}$/i.test(nonce) ||
      !supplied) return false;

  let valid = false;
  try {
    const body = await request.clone().arrayBuffer();
    if (body.byteLength > maxBodyBytes) return false;
    const digest = await crypto.subtle.digest("SHA-256", body);
    const bodyDigest = Array.from(new Uint8Array(digest), value =>
      value.toString(16).padStart(2, "0")
    ).join("");
    const canonical = [
      request.method.toUpperCase(), url.pathname, url.search,
      bodyDigest, String(timestamp), nonce
    ].join("\n");
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    /** @type {ArrayBuffer} */
    const signature = new Uint8Array(supplied).buffer;
    valid = await crypto.subtle.verify(
      "HMAC",
      key,
      signature,
      new TextEncoder().encode(canonical)
    );
  } catch {
    return false;
  }
  if (!valid) return false;

  const expiresAt = Math.max(now, timestamp) + assertionTtlMs;
  if (!Number.isSafeInteger(expiresAt)) return false;
  return consumePortfolioStateInternalNonce(
    storage,
    storageKey,
    nonce,
    expiresAt,
    maxNonceEntries
  );
}

