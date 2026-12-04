const STATE_PREFIX = "tenant-state:v1:";
const STATE_REVISION_PREFIX = "tenant-state-revision:v1:";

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

function textEncoder() {
  return new TextEncoder();
}

async function hmacSha256(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, textEncoder().encode(value));
  return Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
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
      const state = await this.ctx.storage.get(STATE_PREFIX + record.key);
      if (!isRecord(state)) return jsonResponse({ error: "Tenant portfolio snapshot not found." }, 404);
      const revision = await this.ctx.storage.get(STATE_REVISION_PREFIX + record.key);
      return jsonResponse(state, 200, { ETag: `"${Number(revision) || 1}"` });
    }

    if (request.method === "PUT") {
      const action = request.headers.get("X-Tenant-Action");
      if (action !== "write") return jsonResponse({ error: "Tenant state write is not authorized." }, 403);
      const body = await request.json().catch(() => null);
      if (!isRecord(body) || !isRecord(body.snapshot)) {
        return jsonResponse({ error: "Tenant state snapshot is invalid." }, 400);
      }
      const expectedRevision = Number(request.headers.get("If-Match")?.replaceAll('"', "") || "0");
      const currentRevision = Number(await this.ctx.storage.get(STATE_REVISION_PREFIX + record.key)) || 0;
      if (expectedRevision !== currentRevision) {
        return jsonResponse({ error: "Tenant state revision conflict.", currentRevision }, 409, {
          ETag: `"${currentRevision}"`
        });
      }
      const nextRevision = currentRevision + 1;
      await this.ctx.storage.transaction(async (transaction) => {
        await transaction.put(STATE_PREFIX + record.key, body.snapshot);
        await transaction.put(STATE_REVISION_PREFIX + record.key, nextRevision);
      });
      return jsonResponse({ success: true, revision: nextRevision }, 200, {
        ETag: `"${nextRevision}"`
      });
    }

    return jsonResponse({ error: "Tenant state routes support GET and PUT only." }, 405);
  }
}
