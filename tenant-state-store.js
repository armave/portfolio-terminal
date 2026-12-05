const STATE_PREFIX = "tenant-state:v1:";
const STATE_REVISION_PREFIX = "tenant-state-revision:v1:";
const MAX_ENVELOPE_BODY_BYTES = 20 * 1024 * 1024;
const MAX_CIPHERTEXT_BASE64_CHARS = MAX_ENVELOPE_BODY_BYTES;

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
    if (!secret) return false;
    const record = this.canonicalRecordKey(request);
    if (!record) return false;
    const action = request.headers.get("X-Tenant-Action");
    if (action !== "read" && action !== "write") return false;
    const timestamp = Number(request.headers.get("X-Tenant-Timestamp"));
    if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() - timestamp) > 60_000) return false;
    const nonce = request.headers.get("X-Tenant-Nonce");
    if (!nonce || !/^[-a-zA-Z0-9]{16,128}$/.test(nonce)) return false;
    const expected = await hmacSha256(
      secret,
      [record.tenantId, record.workspaceId, record.portfolioId, action, timestamp, nonce].join(":")
    );
    const supplied = request.headers.get("X-Tenant-Assertion");
    return typeof supplied === "string" && supplied.length === 64 && supplied === expected;
  }

  async fetch(request) {
    if (!(await this.authorize(request))) {
      return jsonResponse({ error: "Tenant data authorization assertion is invalid or expired." }, 401);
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

async function hmacSha256(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}
