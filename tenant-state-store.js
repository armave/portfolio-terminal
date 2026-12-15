const STATE_PREFIX = "tenant-state:v1:";
const STATE_REVISION_PREFIX = "tenant-state-revision:v1:";
const MAX_ENVELOPE_BODY_BYTES = 28 * 1024 * 1024;
const MAX_CIPHERTEXT_BASE64_CHARS = 27 * 1024 * 1024;
const ASSERTION_NONCES_KEY = "tenant-state:assertion-nonces:v1";
const MAX_ACTIVE_ASSERTION_NONCES = 4_096;
const ASSERTION_TTL_MS = 60_000;

const ENVELOPE_KEYS = "algorithm,ciphertext,envelopeVersion,keyId,keyVersion,nonce";

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...headers
    }
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeCanonicalBase64(value) {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  try {
    const decoded = atob(value);
    if (btoa(decoded) !== value) return null;
    return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function isEncryptedTenantEnvelope(value) {
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== ENVELOPE_KEYS ||
      value.envelopeVersion !== 1 || value.algorithm !== "AES-256-GCM" ||
      typeof value.keyId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.keyId) ||
      !Number.isSafeInteger(value.keyVersion) || value.keyVersion < 1 ||
      typeof value.ciphertext !== "string" || value.ciphertext.length > MAX_CIPHERTEXT_BASE64_CHARS) {
    return false;
  }
  const nonce = decodeCanonicalBase64(value.nonce);
  const ciphertext = decodeCanonicalBase64(value.ciphertext);
  return nonce?.byteLength === 12 &&
    ciphertext !== null &&
    ciphertext.byteLength >= 16 &&
    ciphertext.byteLength <= MAX_ENVELOPE_BODY_BYTES;
}

function decodeSignatureHex(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) return null;
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function exactIfMatchRevision(value) {
  if (value === null || value === undefined) return 0;
  const normalized = value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
  if (!/^(?:0|[1-9]\d{0,15})$/.test(normalized)) return null;
  const revision = Number(normalized);
  return Number.isSafeInteger(revision) ? revision : null;
}

function stateKey(record) {
  return STATE_PREFIX + record.key;
}

function revisionKey(record) {
  return STATE_REVISION_PREFIX + record.key;
}

export class PortfolioTenantDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  canonicalRecordKey(request) {
    const tenantId = request.headers.get("X-Tenant-Id");
    const workspaceId = request.headers.get("X-Tenant-Workspace-Id");
    const portfolioId = request.headers.get("X-Tenant-Portfolio-Id");
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(tenantId || "") ||
        !/^[A-Za-z0-9_-]{8,80}$/.test(workspaceId || "") ||
        !/^[A-Za-z0-9_-]{8,80}$/.test(portfolioId || "")) return null;
    return { tenantId, workspaceId, portfolioId, key: `${tenantId}:${workspaceId}:${portfolioId}` };
  }

  async authorize(request) {
    const secret = typeof this.env?.TENANT_INTERNAL_AUTH_SECRET === "string"
      ? this.env.TENANT_INTERNAL_AUTH_SECRET
      : "";
    if (secret.length < 32) return null;
    const record = this.canonicalRecordKey(request);
    if (!record) return null;

    const method = request.method;
    if (method !== "GET" && method !== "PUT") return null;
    const action = request.headers.get("X-Tenant-Action");
    if (action !== (method === "PUT" ? "write" : "read")) return null;

    const userId = request.headers.get("X-Tenant-User-Id") || "";
    const membershipVersion = Number(request.headers.get("X-Tenant-Membership-Version"));
    const directoryRevision = Number(request.headers.get("X-Tenant-Directory-Revision"));
    const role = request.headers.get("X-Tenant-Role") || "";
    const canReadHeader = request.headers.get("X-Tenant-Can-Read");
    const canWriteHeader = request.headers.get("X-Tenant-Can-Write");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(userId) ||
        !Number.isSafeInteger(membershipVersion) || membershipVersion < 1 ||
        !Number.isSafeInteger(directoryRevision) || directoryRevision < 1 ||
        !["owner", "manager", "investor", "guest"].includes(role) ||
        !["true", "false"].includes(canReadHeader) ||
        !["true", "false"].includes(canWriteHeader)) return null;
    const canRead = canReadHeader === "true";
    const canWrite = canWriteHeader === "true";

    const timestamp = Number(request.headers.get("X-Tenant-Timestamp"));
    const now = Date.now();
    if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > ASSERTION_TTL_MS) return null;
    const nonce = request.headers.get("X-Tenant-Nonce");
    if (!nonce || !/^[a-f0-9]{32}$/i.test(nonce)) return null;

    const canonical = [
      record.tenantId, record.workspaceId, record.portfolioId, action, method,
      userId, membershipVersion, directoryRevision, role,
      String(canRead), String(canWrite), timestamp, nonce
    ].join(":");
    const supplied = decodeSignatureHex(request.headers.get("X-Tenant-Assertion"));
    if (!supplied) return null;

    let key;
    try {
      key = await crypto.subtle.importKey(
        "raw", new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" }, false, ["verify"]
      );
    } catch { return null; }
    const valid = await crypto.subtle.verify("HMAC", key, supplied, new TextEncoder().encode(canonical));
    if (!valid) return null;
    const consumed = await this.consumeAssertionNonce(nonce, Math.max(now, timestamp) + ASSERTION_TTL_MS);
    return consumed ? { role, canRead, canWrite } : null;
  }

  async consumeAssertionNonce(nonce, expiresAt) {
    return this.ctx.storage.transaction(async (transaction) => {
      const stored = await transaction.get(ASSERTION_NONCES_KEY);
      if (stored !== undefined && (!Array.isArray(stored) || stored.length > MAX_ACTIVE_ASSERTION_NONCES)) return false;
      const now = Date.now();
      const active = [];
      for (const entry of stored || []) {
        if (!entry || typeof entry.nonce !== "string" ||
            !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt <= 0) return false;
        if (entry.expiresAt > now) active.push(entry);
      }
      if (active.some((entry) => entry.nonce === nonce) || active.length >= MAX_ACTIVE_ASSERTION_NONCES) return false;
      active.push({ nonce, expiresAt });
      await transaction.put(ASSERTION_NONCES_KEY, active);
      return true;
    });
  }

  async fetch(request) {
    const authorization = await this.authorize(request);
    if (!authorization) {
      return jsonResponse({ error: "Tenant data authorization assertion is invalid or expired." }, 401);
    }
    if (request.method === "GET" &&
        (!authorization.canRead || authorization.role === "guest")) {
      return jsonResponse({ error: "Tenant portfolio snapshot read access is denied." }, 403);
    }
    if (request.method === "PUT" &&
        (authorization.role !== "owner" || !authorization.canWrite)) {
      return jsonResponse({ error: "Tenant portfolio snapshot write access is denied." }, 403);
    }
    const record = this.canonicalRecordKey(request);
    const url = new URL(request.url);
    if (!record || url.pathname !== "/api/tenant-state") {
      return jsonResponse({ error: "Tenant state route or scope is invalid." }, 404);
    }

    if (request.method === "GET") {
      const envelope = await this.ctx.storage.get(stateKey(record));
      if (envelope === undefined) {
        const orphanRevision = await this.ctx.storage.get(revisionKey(record));
        if (orphanRevision !== undefined && orphanRevision !== 0) {
          return jsonResponse({ error: "Tenant state revision exists without an encrypted envelope; recovery is required." }, 503);
        }
        return jsonResponse({ error: "Tenant portfolio snapshot not found." }, 404);
      }
      const revision = await this.ctx.storage.get(revisionKey(record));
      if (!isEncryptedTenantEnvelope(envelope) || !Number.isSafeInteger(revision) || revision < 1) {
        // Never return a previous prototype/plaintext record. Preserve it for
        // deliberate recovery rather than translating corruption into an empty state.
        return jsonResponse({ error: "Tenant state is not a valid encrypted envelope; recovery is required." }, 503);
      }
      return jsonResponse({ envelope }, 200, { ETag: `"${revision}"` });
    }

    if (request.method === "PUT") {
      if (request.headers.get("X-Tenant-Action") !== "write") {
        return jsonResponse({ error: "Tenant state write is not authorized." }, 403);
      }
      if (request.headers.get("Content-Type")?.toLowerCase().split(";")[0] !== "application/json") {
        return jsonResponse({ error: "Tenant state writes must use application/json." }, 415);
      }
      const contentLength = Number(request.headers.get("Content-Length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_ENVELOPE_BODY_BYTES) {
        return jsonResponse({ error: "Encrypted tenant state exceeds the supported payload size." }, 413);
      }
      const rawBody = await request.text();
      if (new TextEncoder().encode(rawBody).byteLength > MAX_ENVELOPE_BODY_BYTES) {
        return jsonResponse({ error: "Encrypted tenant state exceeds the supported payload size." }, 413);
      }
      let body;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return jsonResponse({ error: "A valid JSON encrypted tenant envelope is required." }, 400);
      }
      if (!isRecord(body) || Object.keys(body).length !== 1 ||
          !isEncryptedTenantEnvelope(body.envelope)) {
        return jsonResponse({ error: "Tenant state must be an authenticated AES-256-GCM envelope." }, 400);
      }

      const expectedRevision = exactIfMatchRevision(request.headers.get("If-Match"));
      if (expectedRevision === null) {
        return jsonResponse({ error: "Tenant state If-Match revision is invalid." }, 400);
      }
      const result = await this.ctx.storage.transaction(async (transaction) => {
        const currentEnvelope = await transaction.get(stateKey(record));
        const storedRevision = await transaction.get(revisionKey(record));
        let currentRevision = 0;
        if (currentEnvelope === undefined) {
          if (storedRevision !== undefined && storedRevision !== 0) {
            return {
              status: 503,
              error: "Tenant state revision exists without an encrypted envelope; recovery is required."
            };
          }
        } else {
          if (!isEncryptedTenantEnvelope(currentEnvelope) ||
              !Number.isSafeInteger(storedRevision) || storedRevision < 1) {
            return {
              status: 503,
              error: "Existing tenant state is not a valid encrypted envelope; recovery is required."
            };
          }
          currentRevision = storedRevision;
        }

        if (expectedRevision !== currentRevision) {
          return {
            status: 409,
            error: "Tenant state revision conflict.",
            currentRevision
          };
        }
        if (currentRevision >= Number.MAX_SAFE_INTEGER) {
          return {
            status: 503,
            error: "Tenant state revision is exhausted; recovery is required."
          };
        }

        const nextRevision = currentRevision + 1;
        await transaction.put(stateKey(record), body.envelope);
        await transaction.put(revisionKey(record), nextRevision);
        return { status: 200, revision: nextRevision };
      });
      if (result.status !== 200) {
        const payload = result.currentRevision === undefined
          ? { error: result.error }
          : { error: result.error, currentRevision: result.currentRevision };
        const headers = result.status === 409
          ? { ETag: `"${result.currentRevision}"` }
          : {};
        return jsonResponse(payload, result.status, headers);
      }
      return jsonResponse({ success: true, revision: result.revision }, 200, {
        ETag: `"${result.revision}"`
      });
    }

    return jsonResponse({ error: "Tenant state routes support GET and PUT only." }, 405);
  }
}
