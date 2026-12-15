// Shared with the Cloudflare Worker live Market Depth stream; keep this path in deploy-worker.yml.
import { createFreedomMarketDepthBook } from "./src/services/freedomMarketDepth.js";
import { logServerDiagnostic } from "./safeServerDiagnostics.js";
import { createTenantKeyRecord, isTenantKeyRecordValid, isTenantKmsConfigured } from "./tenant-key-service.js";

const CORS_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-App-Auth, If-Match, Idempotency-Key",
  "Access-Control-Expose-Headers": "ETag, Idempotency-Replayed",
  "Cache-Control": "no-store"
};

function jsonResponse(body, status = 200, revision = null) {
  const headers = { ...CORS_HEADERS };
  if (revision !== null) headers.ETag = `"${revision}"`;
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * Stores the administrator's encrypted workspace and server-owned guest projections.
 * Guest projection reads are bound to the authenticated guest session; guests cannot
 * read the shared workspace, closed history, or its encryption key.
 */

const FREEDOM_TRADENET_SESSION_TTL_MS = 30 * 60 * 1000;
const FREEDOM_UPSTREAM_RECONNECT_DELAYS_MS = [2_000, 5_000, 10_000, 30_000, 60_000];
const HISTORICAL_FX_CACHE_PREFIX = "market-data:historical-fx:cache:";
const HISTORICAL_FX_CACHE_INDEX_KEY = "market-data:historical-fx:cache-index:v1";
const HISTORICAL_FX_RATE_TIMES_KEY = "market-data:historical-fx:request-times:v1";
const HISTORICAL_FX_RATE_LIMIT_WINDOW_MS = 60_000;
const HISTORICAL_FX_RATE_LIMIT_MAX_REQUESTS = 4;
const HISTORICAL_FX_CACHE_MAX_ENTRIES = 100;
const FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY = "freedom:tradenet-login-cooldown:v1";
const FREEDOM_TRADENET_SOCKET_CONNECT_TIMEOUT_MS = 12_000;
const FREEDOM_DEPTH_STREAM_TICKET_TTL_MS = 60_000;
const FREEDOM_DEPTH_STREAM_MAX_LIFETIME_MS = 30 * 60 * 1000;
const FREEDOM_DEPTH_STREAM_IDLE_TIMEOUT_MS = 60_000;
const FREEDOM_DEPTH_STREAM_HANDSHAKE_TIMEOUT_MS = 10_000;
const FREEDOM_DEPTH_STREAM_MAX_SESSIONS = 4;
const FREEDOM_DEPTH_STREAM_MAX_MESSAGE_BYTES = 256 * 1024;
const FREEDOM_DEPTH_STREAM_MAX_PENDING_UPDATES = 20;
const FREEDOM_DEPTH_STREAM_MAX_RESYNC_ATTEMPTS = 3;
const FREEDOM_SOCKET_DATA_MIN_INTERVAL_MS = 1_000;
const PORTFOLIO_STATE_INTERNAL_ASSERTION_TTL_MS = 60_000;
const PORTFOLIO_STATE_INTERNAL_ASSERTION_NONCES_KEY = "portfolio-state:internal-assertion-nonces:v1";
const PORTFOLIO_STATE_INTERNAL_ASSERTION_MAX_NONCES = 4_096;
const PORTFOLIO_STATE_INTERNAL_BODY_MAX_BYTES = 1024 * 1024;
const FREEDOM_STREAM_TICKET_PREFIXES = [
  "freedom:quote-stream-ticket:",
  "freedom:account-stream-ticket:",
  "freedom:market-depth-stream-ticket:"
];
const FREEDOM_STREAM_TICKET_CLEANUP_BATCH_SIZE = 256;
const FREEDOM_STREAM_TICKET_CLEANUP_CURSOR_KEY = "maintenance:freedom-stream-ticket-cleanup:v1";
const TENANT_AUDIT_RETENTION_MAX_ENTRIES = 1_000;
const TENANT_AUDIT_PRUNE_BATCH_SIZE = 100;

function hasFreedomMarketDepthSnapshot(payload, requestedSymbol) {
  const symbol = String(requestedSymbol || "").trim().toUpperCase();
  let found = false;
  const visit = value => {
    if (found || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (Array.isArray(value.dom)) {
      visit(value.dom);
      return;
    }
    const responseSymbol = typeof value.i === "string"
      ? value.i.trim().toUpperCase()
      : symbol;
    const rawSequence = value.m ?? value.n;
    if (rawSequence === undefined || rawSequence === null ||
        (typeof rawSequence !== "number" && typeof rawSequence !== "string") ||
        (typeof rawSequence === "string" && rawSequence.trim() === "")) return;
    const sequence = Number(rawSequence);
    const hasFullSnapshotRows = Array.isArray(value.ins) &&
      Array.isArray(value.del) && Array.isArray(value.upd);
    const rawDepth = value.cnt;
    const depth = typeof rawDepth === "number" || typeof rawDepth === "string"
      ? Number(rawDepth)
      : null;
    const hasReportedDepth = depth !== null && Number.isSafeInteger(depth) && depth >= 0 &&
      !(typeof rawDepth === "string" && rawDepth.trim() === "");
    if (responseSymbol === symbol && Number.isSafeInteger(sequence) &&
        sequence === 0 && hasFullSnapshotRows && hasReportedDepth) {
      found = true;
    }
  };
  visit(payload);
  return found;
}
// SQLite-backed Durable Object rows are smaller than the Worker request limit.
// Keep each encrypted state/history chunk comfortably below the row ceiling.
const CLOUD_RECORD_MAX_BYTES = 20 * 1024 * 1024;
const CLOUD_RECORD_CHUNK_BYTES = 256 * 1024;
const CLOUD_RECORD_CHUNK_FORMAT = "cloud-record-chunks-v1";

async function fetchFreedomTradeNetWebSocket(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FREEDOM_TRADENET_SOCKET_CONNECT_TIMEOUT_MS);
  try {
    return await fetch(url, {
      headers: { Upgrade: "websocket" },
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
}

function sanitizeFreedomTradeNetLoginError(value) {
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

function freedomTradeNetLoginErrorCode(payload) {
  const value = payload?.errorCode ?? payload?.code;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^[A-Za-z0-9_.-]{1,32}$/.test(value)) return value;
  return null;
}

/**
 * TradeNet reports a blocked login with blocked=true and a wait duration in
 * its error field. Some deployments may supply the standard Retry-After
 * header instead. Never invent or cap a provider retry window.
 */
function freedomTradeNetProviderRetryAfterMilliseconds(response, message) {
  const value = response?.headers?.get?.("Retry-After");
  if (typeof value === "string" && value.trim()) {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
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

const AUTH_USERS_KEY = "auth:users";
const AUTH_CLOUD_KEY_KEY = "auth:cloud-encryption-key";
const LEGACY_FREEDOM_TRADE_NET_SESSION_KEY = "freedom:tradenet-session";
const MARKET_DEPTH_SESSION_CLEANUP_KEY = "migration:market-depth-session-cleanup";
const AUTH_SESSION_PREFIX = "auth:session:";
const AUTH_LOGIN_FAILURE_PREFIX = "auth:login-failure:";
const AUTH_LOGIN_FAILURE_CLEANUP_KEY = "migration:login-failure-records-cleaned-v1";
const AUTH_LOGIN_RATE_LIMIT_KEY = "auth:login-rate-limit:v1";
const AUTH_LOGIN_RATE_LIMIT_LIMIT = 10;
const AUTH_LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const AUTH_LOGIN_RATE_LIMIT_MAX_IPS = 1024;
const AUTH_LOGIN_FAILURE_CLEANUP_BATCH = 128;
const AUTH_GUEST_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUTH_ADMIN_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUTH_ADMIN_PREVIEW_SESSION_TTL_MS = 30 * 60 * 1000;
const AUTH_LEGACY_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AUTH_SESSION_MAX_PER_USER = 5;
const AUTH_SESSION_CLEANUP_BATCH_SIZE = 100;
const AUTH_SESSION_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const AUTH_SESSION_CLEANUP_CURSOR_KEY = "maintenance:auth-session-cleanup-cursor:v1";
const AUTH_SESSION_CLEANUP_LAST_RUN_KEY = "maintenance:auth-session-cleanup-last-run:v1";
const AUTH_USER_SESSION_INDEX_PREFIX = "auth:user-sessions:";

const TENANT_DIRECTORY_KEY = "tenant:directory:v1";
const TENANT_AUDIT_PREFIX = "tenant:audit:v1:";
const TENANT_KEY_RECORD_PREFIX = "tenant:key:v1:";
const TENANT_KEY_ACTIVE_PREFIX = "tenant:key-active:v1:";
const TENANT_KEY_PROVISIONING_PREFIX = "tenant:key-provisioning:v1:";
const TENANT_KEY_PROVISIONING_STALE_MS = 2 * 60 * 1000;
const LEGACY_TENANT_ID = "legacy-tenant-v1";
const LEGACY_WORKSPACE_ID = "legacy-workspace-v1";
const LEGACY_PORTFOLIO_ID = "legacy-portfolio-v1";
const TENANT_DIRECTORY_MAX_TENANTS = 100;
const TENANT_DIRECTORY_MAX_WORKSPACES = 250;
const TENANT_DIRECTORY_MAX_PORTFOLIOS = 1000;
const TENANT_DIRECTORY_MAX_MEMBERSHIPS = 5000;
const TENANT_DIRECTORY_MAX_GRANTS = 10000;
const TENANT_DIRECTORY_MAX_BODY_BYTES = 16 * 1024;

const TENANT_ROLE_CAPABILITIES = Object.freeze({
  owner: [
    "tenant.read", "tenant.update", "tenant.members.manage",
    "workspace.read", "workspace.create", "workspace.update",
    "portfolio.read", "portfolio.create", "portfolio.update",
    "portfolio.archive", "portfolio.delete", "portfolio.share.manage"
  ],
  manager: [
    "tenant.read", "workspace.read", "portfolio.read",
    "portfolio.positions.read", "portfolio.transactions.read",
    "portfolio.performance.read", "portfolio.risk.read", "portfolio.reports.read"
  ],
  investor: [
    "tenant.read", "workspace.read", "portfolio.read",
    "portfolio.positions.read", "portfolio.performance.read",
    "portfolio.risk.read", "portfolio.reports.read"
  ],
  guest: ["portfolio.projection.read"]
});

function isTenantDirectoryObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isTenantDirectoryId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(value);
}

function isTenantDirectoryActorId(value) {
  return value === null || (typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value));
}

function isTenantDirectoryTimestamp(value) {
  return typeof value === "string" && value.length <= 80 && Number.isFinite(Date.parse(value));
}

function hasTenantDirectoryCapabilities(value, expected) {
  return Array.isArray(value) &&
    value.length === expected.length &&
    value.every((capability) => typeof capability === "string") &&
    new Set(value).size === value.length &&
    expected.every((capability) => value.includes(capability));
}

function hasTenantDirectoryOptionalMetadata(value) {
  return isTenantDirectoryTimestamp(value.createdAt) &&
    isTenantDirectoryActorId(value.createdBy) &&
    (value.updatedAt === undefined || isTenantDirectoryTimestamp(value.updatedAt)) &&
    (value.legacy === undefined || typeof value.legacy === "boolean");
}

function isTenantDirectoryRecord(value) {
  if (!isTenantDirectoryObject(value) ||
      value.version !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 1 ||
      !Array.isArray(value.tenants) || !Array.isArray(value.workspaces) ||
      !Array.isArray(value.portfolios) || !Array.isArray(value.memberships) ||
      !Array.isArray(value.grants) ||
      value.tenants.length < 1 || value.tenants.length > TENANT_DIRECTORY_MAX_TENANTS ||
      value.workspaces.length > TENANT_DIRECTORY_MAX_WORKSPACES ||
      value.portfolios.length > TENANT_DIRECTORY_MAX_PORTFOLIOS ||
      value.memberships.length > TENANT_DIRECTORY_MAX_MEMBERSHIPS ||
      value.grants.length > TENANT_DIRECTORY_MAX_GRANTS ||
      (value.createdAt !== undefined && !isTenantDirectoryTimestamp(value.createdAt)) ||
      (value.updatedAt !== undefined && !isTenantDirectoryTimestamp(value.updatedAt))) {
    return false;
  }

  const tenants = new Map();
  for (const tenant of value.tenants) {
    if (!isTenantDirectoryObject(tenant) ||
        !isTenantDirectoryId(tenant.id) || tenants.has(tenant.id) ||
        normalizeTenantDisplayName(tenant.name) !== tenant.name ||
        !["active", "archived"].includes(tenant.status) ||
        !hasTenantDirectoryOptionalMetadata(tenant)) {
      return false;
    }
    tenants.set(tenant.id, tenant);
  }

  const workspaces = new Map();
  for (const workspace of value.workspaces) {
    if (!isTenantDirectoryObject(workspace) ||
        !isTenantDirectoryId(workspace.id) || workspaces.has(workspace.id) ||
        !tenants.has(workspace.tenantId) ||
        normalizeTenantDisplayName(workspace.name) !== workspace.name ||
        !["active", "archived"].includes(workspace.status) ||
        !hasTenantDirectoryOptionalMetadata(workspace)) {
      return false;
    }
    workspaces.set(workspace.id, workspace);
  }

  const portfolios = new Map();
  for (const portfolio of value.portfolios) {
    const workspace = isTenantDirectoryObject(portfolio)
      ? workspaces.get(portfolio.workspaceId)
      : null;
    if (!isTenantDirectoryObject(portfolio) ||
        !isTenantDirectoryId(portfolio.id) || portfolios.has(portfolio.id) ||
        !tenants.has(portfolio.tenantId) || !workspace ||
        workspace.tenantId !== portfolio.tenantId ||
        normalizeTenantDisplayName(portfolio.name) !== portfolio.name ||
        !["active", "archived"].includes(portfolio.status) ||
        !hasTenantDirectoryOptionalMetadata(portfolio)) {
      return false;
    }
    portfolios.set(portfolio.id, portfolio);
  }

  const memberships = new Map();
  for (const membership of value.memberships) {
    if (!isTenantDirectoryObject(membership) ||
        !tenants.has(membership.tenantId) ||
        typeof membership.userId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(membership.userId) ||
        !Object.prototype.hasOwnProperty.call(TENANT_ROLE_CAPABILITIES, membership.role) ||
        !["active", "revoked"].includes(membership.status) ||
        !Number.isSafeInteger(membership.membershipVersion) || membership.membershipVersion < 1 ||
        !hasTenantDirectoryCapabilities(membership.capabilities, TENANT_ROLE_CAPABILITIES[membership.role]) ||
        !hasTenantDirectoryOptionalMetadata(membership)) {
      return false;
    }
    const key = membership.tenantId + "\u0000" + membership.userId;
    if (memberships.has(key)) return false;
    memberships.set(key, membership);
  }

  const activeGrantKeys = new Set();
  const activeGrantsByMembership = new Map();
  const managerGrantCapabilities = TENANT_ROLE_CAPABILITIES.manager.filter((capability) =>
    capability.startsWith("portfolio.")
  );
  const investorGrantCapabilities = TENANT_ROLE_CAPABILITIES.investor.filter((capability) =>
    capability.startsWith("portfolio.")
  );
  const guestGrantCapabilities = ["portfolio.projection.read"];

  for (const grant of value.grants) {
    if (!isTenantDirectoryObject(grant) ||
        !tenants.has(grant.tenantId) ||
        typeof grant.userId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(grant.userId) ||
        !["active", "revoked"].includes(grant.status) ||
        !Number.isSafeInteger(grant.membershipVersion) || grant.membershipVersion < 1 ||
        !hasTenantDirectoryOptionalMetadata(grant) ||
        !portfolios.has(grant.portfolioId) ||
        portfolios.get(grant.portfolioId).tenantId !== grant.tenantId) {
      return false;
    }

    const membershipKey = grant.tenantId + "\u0000" + grant.userId;
    const membership = memberships.get(membershipKey);
    if (!membership) return false;

    const isProjectionGrant = grant.scope === "projection" &&
      hasTenantDirectoryCapabilities(grant.capabilities, guestGrantCapabilities);
    const isPortfolioGrant = grant.scope === "portfolio" &&
      (hasTenantDirectoryCapabilities(grant.capabilities, managerGrantCapabilities) ||
        hasTenantDirectoryCapabilities(grant.capabilities, investorGrantCapabilities));
    if (!isProjectionGrant && !isPortfolioGrant) return false;

    if (grant.status === "active") {
      if (membership.status !== "active" ||
          grant.membershipVersion !== membership.membershipVersion ||
          (membership.role === "guest" && !isProjectionGrant) ||
          (membership.role !== "guest" && membership.role !== "owner" && !isPortfolioGrant) ||
          membership.role === "owner" ||
          (membership.role === "manager" &&
            !hasTenantDirectoryCapabilities(grant.capabilities, managerGrantCapabilities)) ||
          (membership.role === "investor" &&
            !hasTenantDirectoryCapabilities(grant.capabilities, investorGrantCapabilities))) {
        return false;
      }
      const grantKey = membershipKey + "\u0000" + grant.portfolioId;
      if (activeGrantKeys.has(grantKey)) return false;
      activeGrantKeys.add(grantKey);
      activeGrantsByMembership.set(membershipKey, (activeGrantsByMembership.get(membershipKey) || 0) + 1);
    }
  }

  for (const [membershipKey, membership] of memberships) {
    const activeGrantCount = activeGrantsByMembership.get(membershipKey) || 0;
    if (membership.status !== "active" && activeGrantCount !== 0) return false;
    if (membership.status === "active" && membership.role === "owner" && activeGrantCount !== 0) return false;
    if (membership.status === "active" && membership.role === "guest" && activeGrantCount !== 1) return false;
    if (membership.status === "active" &&
        (membership.role === "manager" || membership.role === "investor") &&
        activeGrantCount < 1) {
      return false;
    }
  }

  return true;
}

function normalizeTenantDisplayName(value, fallback = "") {
  if (value === undefined && fallback) return fallback;
  if (typeof value !== "string") return null;
  const normalized = value.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (normalized.length < 2 || normalized.length > 80) return null;
  return normalized;
}

function tenantAuditKey() {
  return TENANT_AUDIT_PREFIX + String(Date.now()).padStart(13, "0") + ":" + crypto.randomUUID();
}


function userSessionIndexKey(userId) {
  return AUTH_USER_SESSION_INDEX_PREFIX + userId;
}
const PASSWORD_HASH_VERSION = 2;
const PASSWORD_ITERATIONS_PER_STAGE = 100_000;
const PASSWORD_HASH_STAGES = 6;
const authEncoder = new TextEncoder();

function authJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Cache-Control": "no-store" }
  });
}
function normalizeAccountName(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}
function toHex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function digestHex(value) {
  return toHex(await crypto.subtle.digest("SHA-256", authEncoder.encode(value)));
}

function decodePortfolioStateAssertion(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) return null;
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function cloudRecordChunkKey(recordKey, revision, index) {
  return `${recordKey}:chunk:${revision}:${index}`;
}

function isChunkedCloudRecord(record) {
  return Boolean(
    record && typeof record === "object" &&
    record.format === CLOUD_RECORD_CHUNK_FORMAT &&
    Number.isSafeInteger(record.revision) && record.revision > 0 &&
    Number.isSafeInteger(record.byteLength) && record.byteLength > CLOUD_RECORD_CHUNK_BYTES &&
    record.byteLength <= CLOUD_RECORD_MAX_BYTES &&
    Number.isSafeInteger(record.chunkCount) &&
    record.chunkCount === Math.ceil(record.byteLength / CLOUD_RECORD_CHUNK_BYTES) &&
    record.chunkCount <= Math.ceil(CLOUD_RECORD_MAX_BYTES / CLOUD_RECORD_CHUNK_BYTES) &&
    typeof record.sha256 === "string" && /^[a-f0-9]{64}$/.test(record.sha256)
  );
}

function encodeCloudRecordChunk(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += 32 * 1024) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 32 * 1024, bytes.byteLength)));
  }
  return btoa(binary);
}

function decodeCloudRecordChunk(value, expectedByteLength) {
  if (typeof value !== "string") return null;
  let binary;
  try {
    binary = atob(value);
  } catch {
    return null;
  }
  if (binary.length !== expectedByteLength) return null;
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function readChunkedCloudRecordPayload(storage, recordKey, record) {
  if (!isChunkedCloudRecord(record)) throw new Error("Stored cloud record manifest is invalid.");
  const chunks = await Promise.all(Array.from({ length: record.chunkCount }, (_, index) =>
    storage.get(cloudRecordChunkKey(recordKey, record.revision, index))
  ));
  const bytes = new Uint8Array(record.byteLength);
  let offset = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    const expectedLength = Math.min(CLOUD_RECORD_CHUNK_BYTES, record.byteLength - offset);
    const decoded = decodeCloudRecordChunk(chunks[index], expectedLength);
    if (!decoded) throw new Error("Stored cloud record chunk is missing or malformed.");
    bytes.set(decoded, offset);
    offset += decoded.byteLength;
  }
  if (offset !== record.byteLength) throw new Error("Stored cloud record length does not match its manifest.");
  const payload = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (await digestHex(payload) !== record.sha256) {
    throw new Error("Stored cloud record checksum does not match its manifest.");
  }
  return payload;
}
async function derivePasswordHash(password, salt) {
  // Cloudflare Workers rejects a single PBKDF2 deriveBits call above 100,000
  // iterations. Chain six independently salted PBKDF2 stages so each native
  // operation stays within that limit while preserving 600,000 total rounds
  // of PBKDF2-HMAC-SHA256 work for every password.
  let input = authEncoder.encode(password);
  for (let stage = 0; stage < PASSWORD_HASH_STAGES; stage += 1) {
    const material = await crypto.subtle.importKey("raw", input, "PBKDF2", false, ["deriveBits"]);
    const stageSalt = authEncoder.encode(
      `${salt}:portfolio-terminal:password:v${PASSWORD_HASH_VERSION}:stage:${stage}`
    );
    input = new Uint8Array(await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt: stageSalt, iterations: PASSWORD_ITERATIONS_PER_STAGE, hash: "SHA-256" },
      material, 256
    ));
  }
  return toHex(input);
}
function secureEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i += 1) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
}
function isSupportedLanguage(value) {
  return value === "en" || value === "ru";
}
function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    language: isSupportedLanguage(user.language) ? user.language : "en",
    createdAt: user.createdAt
  };
}
function validAccountInput(name, password) {
  return name.length >= 2 && name.length <= 60 &&
    typeof password === "string" && password.length >= 6 && password.length <= 128;
}

export class PortfolioStateDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // Broker SID stays in this Durable Object's memory only. Never persist it
    // to SQLite/KV or expose it through a client-facing route.
    this.freedomTradeNetSession = null;
    this.freedomTradeNetLoginPromise = null;
    this.freedomTradeNetLoginCooldown = null;
    this.freedomTradeNetLoginCooldownLoaded = false;
    // One authenticated upstream q socket is shared by all browser clients in
    // this account workspace. Browser sockets are hibernatable; TradeNet's SID
    // and upstream socket are never exposed to the browser.
    this.freedomQuoteUpstream = null;
    this.freedomQuoteUpstreamConnectPromise = null;
    this.freedomQuoteUpstreamRetryAt = 0;
    this.freedomQuoteUpstreamRetryAttempt = 0;
    this.freedomQuoteUpstreamReady = false;
    this.freedomQuoteUpstreamWaiter = null;
    this.freedomQuoteSubscribedSymbols = new Set();
    this.freedomQuoteLastBySymbol = new Map();
    // Private account updates use their own authenticated upstream socket and
    // a separate hibernatable browser-client group; guests never join this group.
    this.freedomAccountUpstream = null;
    this.freedomAccountUpstreamConnectPromise = null;
    this.freedomAccountUpstreamRetryAt = 0;
    this.freedomAccountUpstreamRetryAttempt = 0;
    this.freedomAccountUpstreamReady = false;
    this.freedomAccountUpstreamWaiter = null;
    this.freedomAccountLastByEvent = new Map();
    this.freedomAccountOrdersById = new Map();
    this.freedomAccountOrdersSnapshotReceived = false;
    this.freedomAccountPendingEvents = [];
    this.freedomDepthStreams = new Map();
    // Batch-capable browser clients receive at most one data frame per second.
    // Pending data is coalesced by logical key; legacy clients retain the
    // existing one-message-per-event wire format during rollout.
    this.freedomSocketPendingData = new Map();
    this.freedomSocketFlushTimers = new Map();
    this.freedomSocketLastDataSentAt = new Map();
    this.freedomSocketLastPongSentAt = new Map();
  }

  clearFreedomSocketData(client) {
    const timer = this.freedomSocketFlushTimers.get(client);
    if (timer !== undefined) clearTimeout(timer);
    this.freedomSocketFlushTimers.delete(client);
    this.freedomSocketPendingData.delete(client);
    this.freedomSocketLastDataSentAt.delete(client);
    this.freedomSocketLastPongSentAt.delete(client);
  }

  scheduleFreedomSocketFlush(client) {
    if (this.freedomSocketFlushTimers.has(client)) return;
    const now = Date.now();
    const lastSentAt = this.freedomSocketLastDataSentAt.get(client);
    const delay = Number.isFinite(lastSentAt)
      ? Math.max(0, lastSentAt + FREEDOM_SOCKET_DATA_MIN_INTERVAL_MS - now)
      : 0;
    const timer = setTimeout(() => {
      this.freedomSocketFlushTimers.delete(client);
      this.flushFreedomSocketData(client);
    }, delay);
    this.freedomSocketFlushTimers.set(client, timer);
  }

  flushFreedomSocketData(client) {
    const queued = this.freedomSocketPendingData.get(client);
    if (!queued || queued.size === 0) {
      this.freedomSocketPendingData.delete(client);
      return;
    }
    if (!client || client.readyState !== 1) {
      this.clearFreedomSocketData(client);
      return;
    }

    const lastSentAt = this.freedomSocketLastDataSentAt.get(client);
    const delay = Number.isFinite(lastSentAt)
      ? Math.max(0, lastSentAt + FREEDOM_SOCKET_DATA_MIN_INTERVAL_MS - Date.now())
      : 0;
    if (delay > 0) {
      this.scheduleFreedomSocketFlush(client);
      return;
    }

    const timer = this.freedomSocketFlushTimers.get(client);
    if (timer !== undefined) clearTimeout(timer);
    this.freedomSocketFlushTimers.delete(client);

    const messages = [...queued.values()];
    queued.clear();
    const frame = messages.length === 1
      ? messages[0]
      : { type: "batch", messages };
    try {
      client.send(JSON.stringify(frame));
      this.freedomSocketLastDataSentAt.set(client, Date.now());
      this.freedomSocketPendingData.delete(client);
    } catch {
      this.clearFreedomSocketData(client);
      const attachment = client.deserializeAttachment?.();
      if (attachment?.stream === "market-depth" && typeof attachment.streamId === "string") {
        this.closeFreedomMarketDepthSession(attachment.streamId, "Market Depth client disconnected");
      } else {
        try { client.close(1011, "WebSocket data delivery failed"); } catch { /* already closed */ }
      }
    }
  }

  queueFreedomSocketData(client, key, message) {
    if (!client || client.readyState !== 1) return;
    const attachment = client.deserializeAttachment?.();
    if (attachment?.batchProtocolVersion !== 1) {
      try {
        client.send(JSON.stringify(message));
      } catch {
        this.clearFreedomSocketData(client);
        if (attachment?.stream === "market-depth" && typeof attachment.streamId === "string") {
          this.closeFreedomMarketDepthSession(attachment.streamId, "Market Depth client disconnected");
        } else {
          try { client.close(1011, "WebSocket data delivery failed"); } catch { /* already closed */ }
        }
      }
      return;
    }

    let pending = this.freedomSocketPendingData.get(client);
    if (!pending) {
      pending = new Map();
      this.freedomSocketPendingData.set(client, pending);
    }
    const previous = pending.get(key);
    if (typeof key === "string" && key.startsWith("quote:") &&
        previous?.type === "quote" && message?.type === "quote" &&
        previous.data && typeof previous.data === "object" &&
        message.data && typeof message.data === "object") {
      // q rows may be partial. Retain fields observed earlier in this
      // one-second window while allowing the newest tick to win per field.
      pending.set(key, {
        ...previous,
        ...message,
        data: { ...previous.data, ...message.data }
      });
    } else {
      pending.set(key, message);
    }
    this.scheduleFreedomSocketFlush(client);
  }

  sendFreedomSocketPong(client) {
    const now = Date.now();
    const lastSentAt = this.freedomSocketLastPongSentAt.get(client);
    if (Number.isFinite(lastSentAt) && now - lastSentAt < FREEDOM_SOCKET_DATA_MIN_INTERVAL_MS) return;
    this.freedomSocketLastPongSentAt.set(client, now);
    try { client.send(JSON.stringify({ type: "pong", at: now })); } catch { /* disconnected client */ }
  }

  async readFreedomTradeNetLoginCooldown() {
    if (!this.freedomTradeNetLoginCooldownLoaded) {
      const stored = await this.ctx.storage.get(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY);
      this.freedomTradeNetLoginCooldown = stored &&
        (stored.until === null || Number.isFinite(stored.until)) &&
        ["login_blocked", "rate_limited"].includes(stored.kind)
        ? { kind: stored.kind, until: stored.until }
        : null;
      this.freedomTradeNetLoginCooldownLoaded = true;
    }

    const cooldown = this.freedomTradeNetLoginCooldown;
    if (!cooldown) return null;
    // Null means TradeNet supplied no usable retry window: stay blocked and
    // do not create more login attempts until support confirms recovery.
    if (cooldown.until === null || cooldown.until > Date.now()) return cooldown;

    this.freedomTradeNetLoginCooldown = null;
    await this.ctx.storage.delete(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY);
    return null;
  }

  async writeFreedomTradeNetLoginCooldown(kind, retryAfterMs) {
    const cooldown = {
      kind,
      until: Number.isFinite(retryAfterMs)
        ? Date.now() + Math.max(0, Math.ceil(retryAfterMs))
        : null
    };
    this.freedomTradeNetLoginCooldown = cooldown;
    this.freedomTradeNetLoginCooldownLoaded = true;
    await this.ctx.storage.put(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY, cooldown);
    return cooldown;
  }

  async clearFreedomTradeNetLoginCooldown() {
    this.freedomTradeNetLoginCooldown = null;
    this.freedomTradeNetLoginCooldownLoaded = true;
    await this.ctx.storage.delete(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY);
  }

  async requestFreedomTradeNetSession() {
    if (!this.env.FREEDOM_LOGIN || !this.env.FREEDOM_PASSWORD) {
      const error = new Error("FREEDOM_LOGIN and FREEDOM_PASSWORD must be configured as Worker secrets.");
      error.status = 503;
      throw error;
    }

    const authRequest = {
      cmd: "authByLogin",
      params: {
        login: this.env.FREEDOM_LOGIN,
        password: this.env.FREEDOM_PASSWORD,
        rememberMe: 1,
        getAccounts: false
      }
    };
    const form = new URLSearchParams({ q: JSON.stringify(authRequest) });
    const response = await fetch("https://tradernet.am/api/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(12000)
    });
    const payload = await response.json().catch(() => null);

    const providerErrorMessage = sanitizeFreedomTradeNetLoginError(
      payload?.error ?? payload?.errMsg ?? payload?.message
    );
    const providerErrorCode = freedomTradeNetLoginErrorCode(payload);
    const failed = !response.ok || !payload || payload.success !== true ||
      payload.logged !== true || typeof payload.SID !== "string" ||
      payload.SID.length < 10 || payload.real !== true;

    if (failed) {
      const providerBlocked = payload?.blocked === true;
      const retryAfterMs = freedomTradeNetProviderRetryAfterMilliseconds(response, providerErrorMessage);
      const isLoginBlocked = providerBlocked ||
        (typeof providerErrorMessage === "string" &&
          /(?:login|sign[\s-]?in|account).{0,80}(?:blocked|locked|disabled)|(?:blocked|locked|disabled).{0,80}(?:login|sign[\s-]?in|account)/i.test(providerErrorMessage));
      const isRateLimited = !isLoginBlocked && (
        response.status === 429 ||
        Number(providerErrorCode) === 429 ||
        /request limit has been exceeded|too many requests|rate.?limit/i.test(providerErrorMessage || "")
      );
      const retryAfterSeconds = Number.isFinite(retryAfterMs)
        ? Math.ceil(retryAfterMs / 1000)
        : null;
      if (isLoginBlocked) {
        await this.writeFreedomTradeNetLoginCooldown("login_blocked", retryAfterMs);
      } else if (isRateLimited) {
        await this.writeFreedomTradeNetLoginCooldown("rate_limited", retryAfterMs);
      }

      const failedChecks = [];
      if (!payload) failedChecks.push("login_payload_missing_or_invalid_json");
      if (payload?.success !== true) failedChecks.push("success_not_true");
      if (payload?.logged !== true) failedChecks.push("logged_not_true");
      if (typeof payload?.SID !== "string" || payload.SID.length < 10) failedChecks.push("sid_missing_or_invalid");
      if (payload?.real !== true) failedChecks.push("production_session_not_confirmed");
      if (providerErrorMessage || providerErrorCode !== null) failedChecks.push("provider_returned_login_error");
      if (isLoginBlocked) failedChecks.push("login_blocked_cooldown");
      if (isRateLimited) failedChecks.push("login_rate_limit_cooldown");

      const error = new Error(payload?.real === false
        ? "TradeNet returned a demo or non-production account session."
        : isLoginBlocked
          ? providerErrorMessage
            ? "TradeNet rejected the login request: " + providerErrorMessage
            : "TradeNet blocked the login attempt."
          : isRateLimited
            ? providerErrorMessage || "TradeNet login request was rate limited. Please retry after the cooldown."
            : providerErrorMessage
              ? "TradeNet rejected the login request: " + providerErrorMessage
              : !response.ok
                ? "TradeNet login endpoint returned HTTP " + response.status + "."
                : "TradeNet login failed or requested additional verification.");
      error.status = isLoginBlocked ? 423 : isRateLimited ? 429 : payload?.real === false ? 403 : response.ok ? 401 : response.status >= 500 ? 502 : 401;
      error.diagnostics = {
        phase: isLoginBlocked ? "login_blocked" : isRateLimited ? "login_rate_limited" : "login_response_validation",
        loginResponseReceived: true,
        loginHttpStatus: response.status,
        payloadReceived: Boolean(payload),
        success: payload?.success === true,
        logged: payload?.logged === true,
        sidPresent: typeof payload?.SID === "string" && payload.SID.length >= 10,
        productionSession: payload?.real === true ? true : payload?.real === false ? false : null,
        providerErrorFieldPresent: Boolean(payload && (
          Object.prototype.hasOwnProperty.call(payload, "errMsg") ||
          Object.prototype.hasOwnProperty.call(payload, "error") ||
          Object.prototype.hasOwnProperty.call(payload, "errorCode") ||
          Object.prototype.hasOwnProperty.call(payload, "code") ||
          Object.prototype.hasOwnProperty.call(payload, "message")
        )),
        providerErrorCode,
        providerErrorMessage,
        ...(retryAfterSeconds !== null ? { retryAfterSeconds } : {}),
        ...(isLoginBlocked || isRateLimited
          ? { retryWindowSource: Number.isFinite(retryAfterMs) ? "tradenet" : "not_provided" }
          : {}),
        failedChecks
      };
      throw error;
    }

    await this.clearFreedomTradeNetLoginCooldown();
    return payload.SID;
  }

  async getFreedomTradeNetSession() {
    const now = Date.now();
    if (this.freedomTradeNetSession && this.freedomTradeNetSession.expiresAt > now) {
      return this.freedomTradeNetSession.sid;
    }
    if (this.freedomTradeNetSession) this.freedomTradeNetSession = null;

    const cooldown = await this.readFreedomTradeNetLoginCooldown();
    if (cooldown) {
      const loginBlocked = cooldown.kind === "login_blocked";
      const retryAfterSeconds = Number.isFinite(cooldown.until)
        ? Math.max(1, Math.ceil((cooldown.until - now) / 1000))
        : null;
      const error = new Error(loginBlocked
        ? "TradeNet login is blocked by the provider. Use password recovery or contact broker support before retrying."
        : "TradeNet login is rate limited. Automatic retries are paused until TradeNet supplies a retry window or support confirms access is restored.");
      error.status = loginBlocked ? 423 : 429;
      error.diagnostics = {
        phase: loginBlocked ? "login_blocked_cooldown" : "login_rate_limit_cooldown",
        ...(loginBlocked ? {} : {
          providerErrorCode: 429,
          providerErrorMessage: "TradeNet login request was rate limited."
        }),
        ...(retryAfterSeconds !== null
          ? { retryAfterSeconds, retryWindowSource: "tradenet" }
          : { retryWindowSource: "not_provided" }),
        cachedSessionAvailable: false
      };
      throw error;
    }

    if (!this.freedomTradeNetLoginPromise) {
      const loginPromise = this.requestFreedomTradeNetSession();
      this.freedomTradeNetLoginPromise = loginPromise;
    }
    const pending = this.freedomTradeNetLoginPromise;
    try {
      const sid = await pending;
      if (this.freedomTradeNetLoginPromise === pending) {
        this.freedomTradeNetSession = {
          sid,
          expiresAt: Date.now() + FREEDOM_TRADENET_SESSION_TTL_MS
        };
      }
      return sid;
    } finally {
      if (this.freedomTradeNetLoginPromise === pending) {
        this.freedomTradeNetLoginPromise = null;
      }
    }
  }

  async authorizeInternalRequest(request) {
    const secret = typeof this.env?.TENANT_INTERNAL_AUTH_SECRET === "string" ? this.env.TENANT_INTERNAL_AUTH_SECRET : "";
    if (secret.length < 32) return false;
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/internal/")) return false;
    const timestamp = Number(request.headers.get("X-Portfolio-State-Timestamp"));
    const nonce = request.headers.get("X-Portfolio-State-Nonce");
    const supplied = decodePortfolioStateAssertion(request.headers.get("X-Portfolio-State-Assertion"));
    const now = Date.now();
    if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > PORTFOLIO_STATE_INTERNAL_ASSERTION_TTL_MS ||
        !/^[a-f0-9]{32}$/i.test(nonce || "") || !supplied) return false;
    let body;
    try { body = await request.clone().arrayBuffer(); } catch { return false; }
    if (body.byteLength > PORTFOLIO_STATE_INTERNAL_BODY_MAX_BYTES) return false;
    const bodyDigest = toHex(await crypto.subtle.digest("SHA-256", body));
    const canonical = [
      request.method.toUpperCase(), url.pathname, url.search,
      bodyDigest, String(timestamp), nonce
    ].join("\n");
    let key;
    try {
      key = await crypto.subtle.importKey("raw", authEncoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    } catch { return false; }
    let valid = false;
    try { valid = await crypto.subtle.verify("HMAC", key, supplied, authEncoder.encode(canonical)); }
    catch { return false; }
    if (!valid) return false;
    return this.consumePortfolioStateInternalNonce(nonce, Math.max(now, timestamp) + PORTFOLIO_STATE_INTERNAL_ASSERTION_TTL_MS);
  }

  async consumePortfolioStateInternalNonce(nonce, expiresAt) {
    return this.ctx.storage.transaction(async (transaction) => {
      const stored = await transaction.get(PORTFOLIO_STATE_INTERNAL_ASSERTION_NONCES_KEY);
      if (stored !== undefined &&
          (!Array.isArray(stored) || stored.length > PORTFOLIO_STATE_INTERNAL_ASSERTION_MAX_NONCES)) return false;
      const now = Date.now();
      const active = [];
      for (const entry of stored || []) {
        if (!entry || typeof entry.nonce !== "string" ||
            !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt <= 0) return false;
        if (entry.expiresAt > now) active.push(entry);
      }
      if (active.some((entry) => entry.nonce === nonce) ||
          active.length >= PORTFOLIO_STATE_INTERNAL_ASSERTION_MAX_NONCES) return false;
      active.push({ nonce, expiresAt });
      await transaction.put(PORTFOLIO_STATE_INTERNAL_ASSERTION_NONCES_KEY, active);
      return true;
    });
  }

  async scheduleStorageMaintenance(deadline = Date.now() + 60_000) {
    const storage = this.ctx.storage;
    if (typeof storage?.setAlarm !== "function") return;
    try {
      const target = Math.max(Date.now() + 1_000, Number(deadline) || Date.now() + 60_000);
      const current = typeof storage.getAlarm === "function" ? await storage.getAlarm() : null;
      if (Number.isFinite(current) && current <= target) return;
      await storage.setAlarm(target);
    } catch (error) {
      logServerDiagnostic("warn", "durable_object_storage_cleanup_deferred", error);
    }
  }

  async cleanupExpiredFreedomStreamTickets(now = Date.now()) {
    const storage = this.ctx.storage;
    if (typeof storage?.list !== "function") return { nextDeadline: null, more: false };
    const saved = await storage.get(FREEDOM_STREAM_TICKET_CLEANUP_CURSOR_KEY);
    const cursors = saved && typeof saved === "object" && !Array.isArray(saved) &&
      saved.cursors && typeof saved.cursors === "object" && !Array.isArray(saved.cursors)
      ? { ...saved.cursors }
      : {};
    let nextDeadline = Number.isSafeInteger(saved?.nextDeadline) && saved.nextDeadline > now
      ? saved.nextDeadline
      : null;
    let more = false;

    for (const prefix of FREEDOM_STREAM_TICKET_PREFIXES) {
      const startAfter = typeof cursors[prefix] === "string" ? cursors[prefix] : undefined;
      const entries = await storage.list({
        prefix,
        limit: FREEDOM_STREAM_TICKET_CLEANUP_BATCH_SIZE,
        ...(startAfter ? { startAfter } : {})
      });
      let lastKey = null;
      for (const [key, value] of entries) {
        lastKey = key;
        const expiresAt = Number(value?.expiresAt);
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
          await storage.delete(key);
        } else if (nextDeadline === null || expiresAt < nextDeadline) {
          nextDeadline = expiresAt;
        }
      }
      if (entries.size >= FREEDOM_STREAM_TICKET_CLEANUP_BATCH_SIZE && lastKey) {
        cursors[prefix] = lastKey;
        more = true;
      } else {
        delete cursors[prefix];
      }
    }

    if (more) {
      await storage.put(FREEDOM_STREAM_TICKET_CLEANUP_CURSOR_KEY, { cursors, nextDeadline });
    } else {
      await storage.delete(FREEDOM_STREAM_TICKET_CLEANUP_CURSOR_KEY);
    }
    return { nextDeadline, more };
  }

  async pruneTenantAuditEntries() {
    const storage = this.ctx.storage;
    if (typeof storage?.list !== "function") return false;
    const limit = TENANT_AUDIT_RETENTION_MAX_ENTRIES + TENANT_AUDIT_PRUNE_BATCH_SIZE;
    const entries = await storage.list({ prefix: TENANT_AUDIT_PREFIX, limit });
    const excess = Math.max(0, entries.size - TENANT_AUDIT_RETENTION_MAX_ENTRIES);
    let deleted = 0;
    for (const key of entries.keys()) {
      if (deleted >= excess) break;
      await storage.delete(key);
      deleted += 1;
    }
    return entries.size >= limit;
  }

  invalidateFreedomTradeNetSession(sid) {
    if (!sid || this.freedomTradeNetSession?.sid !== sid) return false;
    this.freedomTradeNetSession = null;
    return true;
  }

  async handleFreedomTradeNetSessionRequest(request) {
    const url = new URL(request.url);
    if (url.pathname === "/internal/freedom-tradenet-session") {
      if (request.method !== "GET") return authJson({ error: "Method not allowed." }, 405);
      try {
        const sid = await this.getFreedomTradeNetSession();
        return authJson({ ok: true, sid, expiresInSeconds: Math.floor(FREEDOM_TRADENET_SESSION_TTL_MS / 1000) });
      } catch (error) {
        const status = Number(error?.status) || 502;
        const headers = new Headers(CORS_HEADERS);
        const retryAfterSeconds = Number(error?.diagnostics?.retryAfterSeconds);
        if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
          headers.set("Retry-After", String(retryAfterSeconds));
        }
        return new Response(JSON.stringify({
          ok: false,
          error: error instanceof Error ? error.message : "TradeNet session could not be created.",
          diagnostics: error?.diagnostics || null
        }), { status, headers });
      }
    }

    if (url.pathname === "/internal/freedom-tradenet-session/invalidate") {
      if (request.method !== "POST") return authJson({ error: "Method not allowed." }, 405);
      const body = await request.json().catch(() => null);
      const invalidated = this.invalidateFreedomTradeNetSession(body?.sid);
      return authJson({ ok: true, invalidated });
    }
    return null;
  }


  normalizeFreedomQuoteSymbols(input) {
    const values = Array.isArray(input) ? input : [];
    const symbols = [...new Set(values.map((value) => {
      const normalized = String(value || "").trim().toUpperCase();
      return normalized && !normalized.includes(".") ? normalized + ".US" : normalized;
    }))];
    if (symbols.length < 1 || symbols.length > 10 ||
        symbols.some((symbol) => !/^[A-Z0-9.^=-]{1,32}$/.test(symbol))) {
      throw new Error("Quote stream requires 1–10 valid ticker symbols.");
    }
    return symbols;
  }

  async handleFreedomQuoteStreamTicketRequest(request) {
    if (request.method !== "POST") return authJson({ error: "Method not allowed." }, 405);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        !["admin", "guest"].includes(body.role) ||
        typeof body.accountId !== "string" || !body.accountId.trim() || body.accountId.length > 128 ||
        (body.batchProtocolVersion !== undefined && body.batchProtocolVersion !== 1)) {
      return authJson({ error: "Invalid quote stream ticket request." }, 400);
    }
    let symbols;
    try {
      symbols = this.normalizeFreedomQuoteSymbols(body.symbols);
    } catch (error) {
      return authJson({ error: error instanceof Error ? error.message : "Invalid quote stream symbols." }, 400);
    }
    const ticket = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const ticketKey = "freedom:quote-stream-ticket:" + await digestHex(ticket);
    const expiresAt = Date.now() + 60_000;
    await this.ctx.storage.put(ticketKey, {
      accountId: body.accountId,
      role: body.role,
      symbols,
      ...(body.batchProtocolVersion === 1 ? { batchProtocolVersion: 1 } : {}),
      expiresAt
    });
    await this.scheduleStorageMaintenance(expiresAt);
    return authJson({ ok: true, ticket, expiresAt });
  }

  async consumeFreedomQuoteStreamTicket(ticket) {
    if (typeof ticket !== "string" || !/^[a-f0-9]{64}$/i.test(ticket)) return null;
    const ticketKey = "freedom:quote-stream-ticket:" + await digestHex(ticket);
    return this.ctx.storage.transaction(async (transaction) => {
      const stored = await transaction.get(ticketKey);
      if (!stored) return null;
      await transaction.delete(ticketKey);
      if (!Number.isFinite(stored.expiresAt) || stored.expiresAt <= Date.now()) return null;
      if (!["admin", "guest"].includes(stored.role) ||
          typeof stored.accountId !== "string" || !Array.isArray(stored.symbols)) return null;
      try {
        return {
          accountId: stored.accountId,
          role: stored.role,
          symbols: this.normalizeFreedomQuoteSymbols(stored.symbols),
          ...(stored.batchProtocolVersion === 1 ? { batchProtocolVersion: 1 } : {})
        };
      } catch {
        return null;
      }
    });
  }

  async handleFreedomQuoteStreamSocketRequest(request) {
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return authJson({ error: "A WebSocket upgrade is required." }, 426);
    }
    const url = new URL(request.url);
    const claims = await this.consumeFreedomQuoteStreamTicket(url.searchParams.get("ticket"));
    if (!claims) return authJson({ error: "Quote stream ticket is invalid, expired, or already used." }, 401);

    try {
      await this.ensureFreedomQuoteUpstream(claims.symbols);
    } catch (error) {
      const message = error instanceof Error ? error.message : "TradeNet quote stream could not be established.";
      const upstreamStatus = Number(error?.status);
      const status = [401, 403, 423, 429, 503].includes(upstreamStatus) ? upstreamStatus : 502;
      const headers = new Headers(CORS_HEADERS);
      const retryAfterSeconds = Number(error?.diagnostics?.retryAfterSeconds);
      if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
        headers.set("Retry-After", String(retryAfterSeconds));
      }
      return new Response(JSON.stringify({ error: message }), { status, headers });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({
      accountId: claims.accountId,
      role: claims.role,
      stream: "quotes",
      symbols: claims.symbols,
      batchProtocolVersion: claims.batchProtocolVersion === 1 ? 1 : 0
    });
    this.ctx.acceptWebSocket(server, ["freedom-tradenet-quotes"]);
    server.send(JSON.stringify({
      type: "ready",
      provider: "Freedom TradeNet",
      transport: "websocket",
      symbols: claims.symbols
    }));
    for (const symbol of claims.symbols) {
      const cached = this.freedomQuoteLastBySymbol.get(symbol);
      if (cached) this.queueFreedomSocketData(server, "quote:" + symbol, cached);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async handleFreedomAccountStreamTicketRequest(request) {
    if (request.method !== "POST") return authJson({ error: "Method not allowed." }, 405);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        body.role !== "admin" ||
        typeof body.accountId !== "string" || !body.accountId.trim() || body.accountId.length > 128) {
      return authJson({ error: "An administrator account is required for the private TradeNet stream." }, 403);
    }
    if (body.batchProtocolVersion !== undefined && body.batchProtocolVersion !== 1) {
      return authJson({ error: "Unsupported account stream protocol version." }, 400);
    }
    const ticket = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const ticketKey = "freedom:account-stream-ticket:" + await digestHex(ticket);
    const expiresAt = Date.now() + 60_000;
    await this.ctx.storage.put(ticketKey, {
      accountId: body.accountId,
      role: "admin",
      ...(body.batchProtocolVersion === 1 ? { batchProtocolVersion: 1 } : {}),
      expiresAt
    });
    await this.scheduleStorageMaintenance(expiresAt);
    return authJson({ ok: true, ticket, expiresAt });
  }

  async consumeFreedomAccountStreamTicket(ticket) {
    if (typeof ticket !== "string" || !/^[a-f0-9]{64}$/i.test(ticket)) return null;
    const ticketKey = "freedom:account-stream-ticket:" + await digestHex(ticket);
    return this.ctx.storage.transaction(async (transaction) => {
      const stored = await transaction.get(ticketKey);
      if (!stored) return null;
      await transaction.delete(ticketKey);
      if (!Number.isFinite(stored.expiresAt) || stored.expiresAt <= Date.now() ||
          stored.role !== "admin" || typeof stored.accountId !== "string" || !stored.accountId.trim()) return null;
      return {
        accountId: stored.accountId,
        role: "admin",
        ...(stored.batchProtocolVersion === 1 ? { batchProtocolVersion: 1 } : {})
      };
    });
  }

  async handleFreedomAccountStreamSocketRequest(request) {
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return authJson({ error: "A WebSocket upgrade is required." }, 426);
    }
    const url = new URL(request.url);
    const claims = await this.consumeFreedomAccountStreamTicket(url.searchParams.get("ticket"));
    if (!claims) return authJson({ error: "Account stream ticket is invalid, expired, or already used." }, 401);

    try {
      await this.ensureFreedomAccountUpstream(true);
    } catch (error) {
      const message = error instanceof Error ? error.message : "TradeNet account stream could not be established.";
      const upstreamStatus = Number(error?.status);
      const status = [401, 403, 423, 429, 503].includes(upstreamStatus) ? upstreamStatus : 502;
      const headers = new Headers(CORS_HEADERS);
      const retryAfterSeconds = Number(error?.diagnostics?.retryAfterSeconds);
      if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
        headers.set("Retry-After", String(retryAfterSeconds));
      }
      return new Response(JSON.stringify({ error: message }), { status, headers });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({
      ...claims,
      stream: "account",
      batchProtocolVersion: claims.batchProtocolVersion === 1 ? 1 : 0
    });
    this.ctx.acceptWebSocket(server, ["freedom-tradenet-account"]);
    server.send(JSON.stringify({
      type: "ready",
      provider: "Freedom TradeNet",
      transport: "websocket",
      events: ["portfolio", "orders"]
    }));
    for (const eventName of ["portfolio", "orders"]) {
      const cached = this.freedomAccountLastByEvent.get(eventName);
      if (cached) {
        this.queueFreedomSocketData(server, eventName, cached);
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async handleFreedomMarketDepthStreamTicketRequest(request) {
    if (request.method !== "POST") return authJson({ error: "Method not allowed." }, 405);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        body.role !== "admin" ||
        typeof body.accountId !== "string" || !body.accountId.trim() || body.accountId.length > 128) {
      return authJson({ error: "An administrator account is required for Market Depth." }, 403);
    }
    if (body.batchProtocolVersion !== undefined && body.batchProtocolVersion !== 1) {
      return authJson({ error: "Unsupported Market Depth stream protocol version." }, 400);
    }
    const rawSymbol = typeof body.symbol === "string" ? body.symbol.trim().toUpperCase() : "";
    const symbol = rawSymbol && !rawSymbol.includes(".") ? `${rawSymbol}.US` : rawSymbol;
    if (!/^[A-Z0-9.^=-]{1,32}$/.test(symbol)) {
      return authJson({ error: "Provide one valid ticker for Market Depth." }, 400);
    }

    const ticket = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const ticketKey = `freedom:market-depth-stream-ticket:${await digestHex(ticket)}`;
    const expiresAt = Date.now() + FREEDOM_DEPTH_STREAM_TICKET_TTL_MS;
    await this.ctx.storage.put(ticketKey, {
      accountId: body.accountId,
      role: "admin",
      symbol,
      ...(body.batchProtocolVersion === 1 ? { batchProtocolVersion: 1 } : {}),
      expiresAt
    });
    await this.scheduleStorageMaintenance(expiresAt);
    return authJson({ ok: true, ticket, expiresAt, symbol });
  }

  async consumeFreedomMarketDepthStreamTicket(ticket) {
    if (typeof ticket !== "string" || !/^[a-f0-9]{64}$/i.test(ticket)) return null;
    const ticketKey = `freedom:market-depth-stream-ticket:${await digestHex(ticket)}`;
    return this.ctx.storage.transaction(async (transaction) => {
      const stored = await transaction.get(ticketKey);
      if (!stored) return null;
      await transaction.delete(ticketKey);
      if (!Number.isFinite(stored.expiresAt) || stored.expiresAt <= Date.now() ||
          stored.role !== "admin" || typeof stored.accountId !== "string" || !stored.accountId.trim() ||
          typeof stored.symbol !== "string" || !/^[A-Z0-9.^=-]{1,32}$/.test(stored.symbol)) return null;
      return {
        accountId: stored.accountId,
        role: "admin",
        symbol: stored.symbol,
        ...(stored.batchProtocolVersion === 1 ? { batchProtocolVersion: 1 } : {})
      };
    });
  }

  async handleFreedomMarketDepthStreamSocketRequest(request) {
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return authJson({ error: "A WebSocket upgrade is required." }, 426);
    }
    const url = new URL(request.url);
    const claims = await this.consumeFreedomMarketDepthStreamTicket(url.searchParams.get("ticket"));
    if (!claims) return authJson({ error: "Market Depth ticket is invalid, expired, or already used." }, 401);
    if (this.freedomDepthStreams.size >= FREEDOM_DEPTH_STREAM_MAX_SESSIONS) {
      return authJson({ error: "The maximum number of live Market Depth sessions is already open." }, 429);
    }

    const streamId = toHex(crypto.getRandomValues(new Uint8Array(16)));
    const session = {
      streamId,
      ...claims,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      upstream: null,
      client: null,
      ready: false,
      waiter: null,
      pendingUpdates: [],
      book: createFreedomMarketDepthBook(claims.symbol),
      resyncAttempts: 0,
      resyncing: false,
      lastUpdatedAt: 0
    };
    this.freedomDepthStreams.set(streamId, session);

    try {
      await this.connectFreedomMarketDepthUpstream(session);
    } catch (error) {
      this.closeFreedomMarketDepthSession(streamId, "Market Depth connection failed", false);
      const message = error instanceof Error ? error.message : "TradeNet Market Depth stream could not be established.";
      const upstreamStatus = Number(error?.status);
      const status = [401, 403, 423, 429, 503].includes(upstreamStatus) ? upstreamStatus : 502;
      const headers = new Headers(CORS_HEADERS);
      const retryAfterSeconds = Number(error?.diagnostics?.retryAfterSeconds);
      if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
        headers.set("Retry-After", String(retryAfterSeconds));
      }
      return new Response(JSON.stringify({ error: message }), { status, headers });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    session.client = server;
    server.serializeAttachment({
      accountId: claims.accountId,
      role: claims.role,
      symbol: claims.symbol,
      streamId,
      stream: "market-depth",
      batchProtocolVersion: claims.batchProtocolVersion === 1 ? 1 : 0
    });
    this.ctx.acceptWebSocket(server, ["freedom-tradenet-depth"]);
    server.send(JSON.stringify({
      type: "ready",
      provider: "Freedom TradeNet",
      transport: "websocket",
      symbol: claims.symbol
    }));
    if (session.book.updateCount > 0) this.sendFreedomMarketDepthSnapshot(session);
    void this.scheduleFreedomMarketDepthAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async connectFreedomMarketDepthUpstream(session) {
    const sid = await this.getFreedomTradeNetSession();
    if (this.freedomDepthStreams.get(session.streamId) !== session) {
      throw new Error("Market Depth session was closed before TradeNet connected.");
    }
    const url = new URL("https://wss.tradernet.com/");
    url.searchParams.set("SID", sid);
    const response = await fetchFreedomTradeNetWebSocket(url.toString());
    const socket = response.webSocket;
    if (response.status !== 101 || !socket) {
      if (response.status === 401 || response.status === 403) this.invalidateFreedomTradeNetSession(sid);
      const error = new Error("TradeNet rejected the Market Depth WebSocket connection.");
      error.status = response.status === 401 || response.status === 403 ? response.status : 502;
      throw error;
    }

    session.upstream = socket;
    const handshake = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (session.waiter?.socket === socket) session.waiter = null;
        reject(new Error("TradeNet did not confirm the production Market Depth stream."));
        try { socket.close(1011, "Market Depth handshake timeout"); } catch { /* ignore */ }
      }, FREEDOM_DEPTH_STREAM_HANDSHAKE_TIMEOUT_MS);
      session.waiter = {
        socket,
        resolve: () => {
          clearTimeout(timeout);
          session.waiter = null;
          resolve();
        },
        reject: error => {
          clearTimeout(timeout);
          session.waiter = null;
          reject(error);
        }
      };
    });

    socket.addEventListener("message", event => {
      void this.handleFreedomMarketDepthUpstreamMessage(session, socket, event?.data, sid);
    });
    socket.addEventListener("close", event => {
      if (this.freedomDepthStreams.get(session.streamId) !== session || session.upstream !== socket) return;
      session.upstream = null;
      session.ready = false;
      const closeCode = Number.isFinite(Number(event?.code)) ? Number(event.code) : null;
      const closeReason = typeof event?.reason === "string" ? event.reason.trim().slice(0, 160) : "";
      const message = closeReason
        ? `TradeNet closed the live Market Depth stream (code ${closeCode ?? "unknown"}): ${closeReason}`
        : closeCode !== null
          ? `TradeNet closed the live Market Depth stream (WebSocket close code ${closeCode}).`
          : "TradeNet closed the live Market Depth stream without a close code or reason.";
      session.waiter?.reject(new Error(message));
      this.sendFreedomMarketDepthError(session, message);
      this.closeFreedomMarketDepthSession(session.streamId, message.slice(0, 120));
    });
    socket.addEventListener("error", () => {
      if (this.freedomDepthStreams.get(session.streamId) !== session || session.upstream !== socket) return;
      session.upstream = null;
      session.ready = false;
      session.waiter?.reject(new Error("TradeNet Market Depth stream failed."));
      this.sendFreedomMarketDepthError(session, "TradeNet's live Market Depth connection failed.");
      this.closeFreedomMarketDepthSession(session.streamId, "TradeNet Market Depth connection failed");
      try { socket.close(1011, "Market Depth socket error"); } catch { /* ignore */ }
    });

    try {
      socket.accept();
      socket.send(JSON.stringify(["orderBook", [session.symbol]]));
      await handshake;
    } catch (error) {
      session.waiter?.reject(error);
      try { socket.close(1011, "Market Depth subscription failed"); } catch { /* ignore */ }
      throw error;
    }
  }

  async handleFreedomMarketDepthUpstreamMessage(session, socket, rawMessage, sid) {
    if (this.freedomDepthStreams.get(session.streamId) !== session || session.upstream !== socket) return;
    const text = typeof rawMessage === "string" ? rawMessage : String(rawMessage || "");
    if (new TextEncoder().encode(text).byteLength > FREEDOM_DEPTH_STREAM_MAX_MESSAGE_BYTES) {
      this.sendFreedomMarketDepthError(session, "TradeNet sent an oversized Market Depth update.");
      this.closeFreedomMarketDepthSession(session.streamId, "Oversized Market Depth update");
      return;
    }
    let packet;
    try { packet = JSON.parse(text); } catch { return; }
    if (!Array.isArray(packet) || typeof packet[0] !== "string") return;
    const eventName = packet[0];
    if (eventName === "userData") {
      const userData = packet[1];
      const mode = String(userData?.mode || "").trim().toLowerCase();
      if (userData?.isDemo === true || userData?.real === false || mode !== "prod") {
        this.invalidateFreedomTradeNetSession(sid);
        const error = new Error("TradeNet authenticated a demo or non-production Market Depth session.");
        session.waiter?.reject(error);
        this.sendFreedomMarketDepthError(session, error.message);
        this.closeFreedomMarketDepthSession(session.streamId, "Production session required");
        return;
      }
      session.ready = true;
      session.waiter?.resolve();
      const pendingUpdates = session.pendingUpdates.splice(0);
      for (const payload of pendingUpdates) {
        if (session.resyncing && !hasFreedomMarketDepthSnapshot(payload, session.symbol)) continue;
        if (session.resyncing) session.resyncing = false;
        this.processFreedomMarketDepthUpdate(session, payload);
      }
      return;
    }
    if (eventName === "error") {
      const error = new Error("TradeNet rejected the Market Depth subscription.");
      session.waiter?.reject(error);
      this.sendFreedomMarketDepthError(session, error.message);
      this.closeFreedomMarketDepthSession(session.streamId, "TradeNet subscription rejected");
      return;
    }
    if (eventName !== "b") return;
    if (!session.ready) {
      if (session.pendingUpdates.length < FREEDOM_DEPTH_STREAM_MAX_PENDING_UPDATES) {
        session.pendingUpdates.push(packet[1]);
      }
      return;
    }
    // During recovery, ignore trailing deltas from the old local book. TradeNet documents
    // that a repeat orderBook subscription produces a replacement n=0 snapshot.
    if (session.resyncing && !hasFreedomMarketDepthSnapshot(packet[1], session.symbol)) return;
    if (session.resyncing) session.resyncing = false;
    this.processFreedomMarketDepthUpdate(session, packet[1]);
  }

  processFreedomMarketDepthUpdate(session, payload) {
    try {
      const applied = session.book.apply(payload);
      if (applied === 0) return;
      const snapshot = session.book.snapshot();
      if (snapshot.initialSequence === 0) {
        session.resyncAttempts = 0;
        session.resyncing = false;
      }
      session.lastActivityAt = Date.now();
      session.lastUpdatedAt = session.lastActivityAt;
      this.sendFreedomMarketDepthSnapshot(session);
    } catch (error) {
      let message = error instanceof Error
        ? error.message
        : "TradeNet Market Depth update could not be processed.";

      if (error?.code === "BOOK_OUT_OF_SYNC" && session.upstream?.readyState === 1) {
        session.resyncAttempts = (session.resyncAttempts || 0) + 1;
        if (session.resyncAttempts <= FREEDOM_DEPTH_STREAM_MAX_RESYNC_ATTEMPTS) {
          session.book = createFreedomMarketDepthBook(session.symbol);
          session.resyncing = true;
          session.lastActivityAt = Date.now();
          this.sendFreedomMarketDepthResyncing(session);
          try {
            session.upstream.send(JSON.stringify(["orderBook", [session.symbol]]));
            return;
          } catch {
            message = "TradeNet Market Depth resubscription failed.";
          }
        } else {
          message = `TradeNet Market Depth remained out of sync after ${FREEDOM_DEPTH_STREAM_MAX_RESYNC_ATTEMPTS} resubscription attempts: ${message}`;
        }
      }

      this.sendFreedomMarketDepthError(session, message);
      // Preserve the actionable reason in the browser close event as well;
      // otherwise the generic close reason masks the provider/validation error.
      this.closeFreedomMarketDepthSession(session.streamId, message.slice(0, 120));
    }
  }

  sendFreedomMarketDepthResyncing(session) {
    if (!session.client || session.client.readyState !== 1) return;
    try {
      session.client.send(JSON.stringify({
        type: "resyncing",
        symbol: session.symbol,
        attempt: session.resyncAttempts,
        maxAttempts: FREEDOM_DEPTH_STREAM_MAX_RESYNC_ATTEMPTS
      }));
    } catch {
      this.closeFreedomMarketDepthSession(session.streamId, "Market Depth client disconnected");
    }
  }

  sendFreedomMarketDepthSnapshot(session) {
    if (!session.client || session.client.readyState !== 1) return;
    const snapshot = session.book.snapshot();
    this.queueFreedomSocketData(session.client, "depth", {
      type: "depth",
      symbol: session.symbol,
      updatedAt: session.lastUpdatedAt || Date.now(),
      data: snapshot
    });
  }

  sendFreedomMarketDepthError(session, message) {
    if (!session.client || session.client.readyState !== 1) return;
    try { session.client.send(JSON.stringify({ type: "error", message })); } catch { /* socket is closing */ }
  }

  closeFreedomMarketDepthSession(streamId, reason = "Market Depth session closed", closeClient = true) {
    const session = this.freedomDepthStreams.get(streamId);
    if (!session) return;
    this.freedomDepthStreams.delete(streamId);
    session.waiter?.reject(new Error(reason));
    session.waiter = null;
    session.pendingUpdates = [];
    const upstream = session.upstream;
    session.upstream = null;
    if (upstream) {
      try { upstream.close(1000, reason.slice(0, 120)); } catch { /* ignore */ }
    }
    const client = session.client;
    session.client = null;
    if (closeClient && client?.readyState === 1) {
      try { client.close(1000, reason.slice(0, 120)); } catch { /* ignore */ }
    }
    void this.scheduleFreedomMarketDepthAlarm();
  }

  getFreedomMarketDepthClients() {
    if (typeof this.ctx.getWebSockets !== "function") return [];
    return this.ctx.getWebSockets("freedom-tradenet-depth").filter(socket => socket.readyState === 1);
  }

  async scheduleFreedomMarketDepthAlarm() {
    if (typeof this.ctx.storage?.setAlarm !== "function") return;
    const now = Date.now();
    const deadlines = [...this.freedomDepthStreams.values()].map(session =>
      Math.min(
        session.createdAt + FREEDOM_DEPTH_STREAM_MAX_LIFETIME_MS,
        session.lastActivityAt + FREEDOM_DEPTH_STREAM_IDLE_TIMEOUT_MS
      )
    );
    const currentAlarm = typeof this.ctx.storage.getAlarm === "function"
      ? await this.ctx.storage.getAlarm()
      : null;
    if (Number.isFinite(currentAlarm) && currentAlarm > now) deadlines.push(currentAlarm);
    if (deadlines.length === 0) {
      if (typeof this.ctx.storage.deleteAlarm === "function") await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Math.max(now + 1_000, Math.min(...deadlines)));
  }

  async alarm() {
    const now = Date.now();
    for (const session of [...this.freedomDepthStreams.values()]) {
      if (now - session.createdAt >= FREEDOM_DEPTH_STREAM_MAX_LIFETIME_MS) {
        this.sendFreedomMarketDepthError(session, "This live Market Depth session reached its maximum duration. Close and reopen the modal to continue.");
        this.closeFreedomMarketDepthSession(session.streamId, "Maximum Market Depth session duration reached");
      } else if (now - session.lastActivityAt >= FREEDOM_DEPTH_STREAM_IDLE_TIMEOUT_MS) {
        this.closeFreedomMarketDepthSession(session.streamId, "Market Depth session idle timeout");
      }
    }
    let maintenanceDeadline = null;
    try {
      const tickets = await this.cleanupExpiredFreedomStreamTickets(now);
      const auditMore = await this.pruneTenantAuditEntries();
      if (tickets.more || auditMore) maintenanceDeadline = now + 1_000;
      else if (tickets.nextDeadline !== null) maintenanceDeadline = tickets.nextDeadline;
    } catch (error) {
      logServerDiagnostic("warn", "durable_object_storage_cleanup_deferred", error);
      maintenanceDeadline = now + 60_000;
    }
    if (maintenanceDeadline !== null) await this.scheduleStorageMaintenance(maintenanceDeadline);
    await this.scheduleFreedomMarketDepthAlarm();
  }

  getFreedomUpstreamRetryError(stream) {
    const prefix = stream === "quotes" ? "freedomQuote" : "freedomAccount";
    const retryAt = Number(this[`${prefix}UpstreamRetryAt`]) || 0;
    const retryAfterSeconds = Math.max(1, Math.ceil(Math.max(0, retryAt - Date.now()) / 1000));
    const error = new Error(`The TradeNet ${stream} stream is waiting for its bounded recovery window.`);
    error.status = 503;
    error.diagnostics = { retryAfterSeconds };
    return error;
  }

  recordFreedomUpstreamFailure(stream, error = null) {
    // Provider lockouts/throttles own their Retry-After policy; do not replace it
    // with an application-generated recovery window.
    if (error && [423, 429].includes(Number(error.status))) return;
    const prefix = stream === "quotes" ? "freedomQuote" : "freedomAccount";
    const retryAtKey = `${prefix}UpstreamRetryAt`;
    const attemptKey = `${prefix}UpstreamRetryAttempt`;
    const now = Date.now();
    if ((Number(this[retryAtKey]) || 0) > now) return;
    const attempt = Math.max(0, Number(this[attemptKey]) || 0);
    const delay = FREEDOM_UPSTREAM_RECONNECT_DELAYS_MS[
      Math.min(attempt, FREEDOM_UPSTREAM_RECONNECT_DELAYS_MS.length - 1)
    ];
    this[attemptKey] = Math.min(attempt + 1, FREEDOM_UPSTREAM_RECONNECT_DELAYS_MS.length - 1);
    this[retryAtKey] = now + delay;
  }

  clearFreedomUpstreamRetry(stream) {
    const prefix = stream === "quotes" ? "freedomQuote" : "freedomAccount";
    this[`${prefix}UpstreamRetryAt`] = 0;
    this[`${prefix}UpstreamRetryAttempt`] = 0;
  }

  getFreedomAccountClients() {
    if (typeof this.ctx.getWebSockets !== "function") return [];
    return this.ctx.getWebSockets("freedom-tradenet-account")
      .filter((socket) => socket.readyState === 1);
  }

  async ensureFreedomAccountUpstream(force = false) {
    if (!force && this.getFreedomAccountClients().length === 0) return;
    if (this.freedomAccountUpstream && this.freedomAccountUpstream.readyState === 1 &&
        this.freedomAccountUpstreamReady) return;
    if (this.freedomAccountUpstreamConnectPromise) {
      await this.freedomAccountUpstreamConnectPromise;
      return;
    }
    if (this.freedomAccountUpstreamRetryAt > Date.now()) {
      if (force) throw this.getFreedomUpstreamRetryError("account");
      return;
    }
    const pending = this.connectFreedomAccountUpstream();
    this.freedomAccountUpstreamConnectPromise = pending;
    try {
      await pending;
    } catch (error) {
      this.recordFreedomUpstreamFailure("account", error);
      throw error;
    } finally {
      if (this.freedomAccountUpstreamConnectPromise === pending) {
        this.freedomAccountUpstreamConnectPromise = null;
      }
    }
  }

  async connectFreedomAccountUpstream() {
    const sid = await this.getFreedomTradeNetSession();
    const url = new URL("https://wss.tradernet.com/");
    url.searchParams.set("SID", sid);
    const response = await fetchFreedomTradeNetWebSocket(url.toString());
    const socket = response.webSocket;
    if (response.status !== 101 || !socket) {
      if (response.status === 401 || response.status === 403) this.invalidateFreedomTradeNetSession(sid);
      const error = new Error("TradeNet rejected the persistent portfolio/orders WebSocket connection.");
      error.status = response.status === 401 || response.status === 403 ? response.status : 502;
      throw error;
    }

    this.freedomAccountUpstream = socket;
    this.freedomAccountUpstreamReady = false;
    this.freedomAccountOrdersById.clear();
    this.freedomAccountOrdersSnapshotReceived = false;
    // Old cached events remain available to already-connected clients' stores,
    // but must not be replayed as current data to a new client after reconnect.
    this.freedomAccountLastByEvent.clear();
    this.freedomAccountPendingEvents = [];

    const handshake = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.freedomAccountUpstreamWaiter?.socket === socket) {
          this.freedomAccountUpstreamWaiter = null;
        }
        reject(new Error("TradeNet did not confirm the production portfolio/orders stream."));
        try { socket.close(1011, "Account stream handshake timeout"); } catch { /* ignore */ }
      }, 10_000);
      this.freedomAccountUpstreamWaiter = {
        socket,
        resolve: () => {
          clearTimeout(timeout);
          this.freedomAccountUpstreamWaiter = null;
          resolve();
        },
        reject: (error) => {
          clearTimeout(timeout);
          this.freedomAccountUpstreamWaiter = null;
          reject(error);
        }
      };
    });

    socket.addEventListener("message", (event) => {
      void this.handleFreedomAccountUpstreamMessage(socket, event?.data, sid);
    });
    socket.addEventListener("close", () => {
      if (this.freedomAccountUpstream !== socket) return;
      this.recordFreedomUpstreamFailure("account");
      this.freedomAccountUpstream = null;
      this.freedomAccountUpstreamReady = false;
      if (this.freedomAccountUpstreamWaiter?.socket === socket) {
        this.freedomAccountUpstreamWaiter.reject(new Error("TradeNet closed the account socket during authentication."));
      }
      this.broadcastFreedomAccountStatus("reconnecting");
    });
    socket.addEventListener("error", () => {
      if (this.freedomAccountUpstream !== socket) return;
      this.recordFreedomUpstreamFailure("account");
      this.freedomAccountUpstream = null;
      this.freedomAccountUpstreamReady = false;
      if (this.freedomAccountUpstreamWaiter?.socket === socket) {
        this.freedomAccountUpstreamWaiter.reject(new Error("TradeNet account socket failed during authentication."));
      }
      this.broadcastFreedomAccountStatus("reconnecting");
      try { socket.close(1011, "TradeNet account socket error"); } catch { /* ignore */ }
    });

    try {
      socket.accept();
      socket.send(JSON.stringify(["portfolio"]));
      socket.send(JSON.stringify(["orders"]));
      await handshake;
    } catch (error) {
      if (this.freedomAccountUpstream === socket) this.freedomAccountUpstream = null;
      this.freedomAccountUpstreamReady = false;
      try { socket.close(1011, "Account stream handshake failed"); } catch { /* ignore */ }
      throw error;
    }
  }

  broadcastFreedomAccountStatus(status, message) {
    const payload = JSON.stringify({ type: "status", status, ...(message ? { message } : {}) });
    for (const client of this.getFreedomAccountClients()) {
      try { client.send(payload); } catch { /* disconnected client */ }
    }
  }

  sanitizeFreedomPortfolioStreamPayload(payload) {
    const source = payload?.portfolio ?? payload?.ps ?? payload?.data?.result?.ps ?? payload?.data?.ps ?? payload;
    const loaded = source?.loaded === true || source?.loaded === 1 ||
      source?.loaded === "1" || source?.loaded === "true";
    // A TradeNet portfolio snapshot is atomic: absent arrays are not empty arrays.
    if (!source || typeof source !== "object" || !loaded ||
        !Array.isArray(source.acc) || !Array.isArray(source.pos)) return null;
    const numberOrNull = (value) => {
      if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    };
    const usdRows = (rows) => rows.flatMap((row) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return [{ curr: "" }];
      const currency = String(row.curr ?? row.base_currency ?? "").trim().toUpperCase();
      // Keep an empty-currency marker so the client adapter can classify the
      // snapshot as partial instead of treating an unknown-currency row as absent.
      if (!currency) return [{ curr: "" }];
      return currency === "USD" ? [row] : [];
    });
    const acc = usdRows(source.acc).map((row) => {
      if (String(row.curr ?? row.base_currency ?? "").trim().toUpperCase() !== "USD") {
        return { curr: "" };
      }
      const amount = numberOrNull(row.s);
      if (amount === null) throw new Error("TradeNet account stream contains a USD balance without a valid amount.");
      return {
        curr: "USD",
        s: amount,
        currval: numberOrNull(row.currval),
        forecast_in: numberOrNull(row.forecast_in),
        forecast_out: numberOrNull(row.forecast_out),
        t2_in: numberOrNull(row.t2_in),
        t2_out: numberOrNull(row.t2_out)
      };
    });
    const pos = usdRows(source.pos).map((row) => {
      if (String(row.curr ?? row.base_currency ?? "").trim().toUpperCase() !== "USD") {
        return { curr: "" };
      }
      const quantity = numberOrNull(row.q);
      if (quantity === null) throw new Error("TradeNet account stream contains a USD position without a valid signed quantity.");
      const ticker = String(row.i ?? row.base_contract_code ?? "").trim();
      if (!ticker) throw new Error("TradeNet account stream contains a USD position without an instrument ticker.");
      return {
        i: ticker.slice(0, 40),
        name: String(row.name ?? row.name2 ?? row.i ?? "Unknown instrument").slice(0, 160),
        q: quantity,
        curr: "USD",
        mkt_price: numberOrNull(row.mkt_price),
        market_value: numberOrNull(row.market_value),
        bal_price_a: numberOrNull(row.bal_price_a),
        profit_close: numberOrNull(row.profit_close),
        acc_pos_id: numberOrNull(row.acc_pos_id),
        instr_id: row.instr_id === undefined || row.instr_id === null ? null : String(row.instr_id).slice(0, 120),
        issue_nb: row.issue_nb === undefined || row.issue_nb === null ? null : String(row.issue_nb).slice(0, 120),
        t: typeof row.t === "string" || typeof row.t === "number" ? row.t : null,
        k: typeof row.k === "string" || typeof row.k === "number" ? row.k : null,
        go: numberOrNull(row.go),
        vm: numberOrNull(row.vm)
      };
    });
    return { data: { result: { ps: { loaded: true, acc, pos } } } };
  }

  sanitizeFreedomOrderStreamPayload(payload) {
    const rows = Array.isArray(payload) ? payload
      : Array.isArray(payload?.orders?.order) ? payload.orders.order
        : Array.isArray(payload?.orders) ? payload.orders
          : Array.isArray(payload?.order) ? payload.order
            : null;
    // Never truncate a broker snapshot and then mark it complete. The upstream
    // row cap is a validation boundary, not permission to silently discard rows.
    if (!rows || rows.length > 500) return null;
    if (rows.length === 0) {
      this.freedomAccountOrdersById.clear();
      this.freedomAccountOrdersSnapshotReceived = true;
      return { data: { orders: { order: [] }, trades: { trade: [] } } };
    }
    const numberOrNull = (value) => {
      if (value === null || value === undefined || value === "") return null;
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    };

    // Validate and normalize the complete incoming event before mutating the
    // retained order map. A malformed row must not become an apparently empty
    // or partially complete snapshot, nor erase previously accepted rows.
    const normalizedOrders = [];
    for (const source of rows) {
      if (!source || typeof source !== "object" || Array.isArray(source)) return null;
      const orderId = source.order_id ?? source.id ?? source.orderId;
      const instrumentValue = source.instr ?? source.instr_nm ?? source.i ?? source.ticker ?? source.symbol;
      const id = orderId === undefined || orderId === null ? "" : String(orderId).trim();
      const instrument = instrumentValue === undefined || instrumentValue === null
        ? "" : String(instrumentValue).trim();
      if (!id || !instrument || id.length > 80 || instrument.length > 64) return null;
      if (source.trade !== undefined && source.trade !== null && !Array.isArray(source.trade)) return null;
      const sourceTrades = Array.isArray(source.trade) ? source.trade : [];
      if (sourceTrades.length > 500) return null;
      const side = Number(source.oper ?? source.operation);
      const trades = [];
      for (const trade of sourceTrades) {
        if (!trade || typeof trade !== "object" || Array.isArray(trade)) return null;
        const tradeIdValue = trade.id ?? trade.trade_id ?? trade.tradeId;
        const tradeId = tradeIdValue === undefined || tradeIdValue === null
          ? "" : String(tradeIdValue).trim();
        if (!tradeId || tradeId.length > 80) return null;
        trades.push({
          id: tradeId,
          order_id: id,
          instr: instrument,
          side: side === 1 || side === 2 ? "BUY" : side === 3 ? "SELL" : side === 4 ? "SELL_SHORT" : "Unknown",
          curr: String(source.cur ?? source.curr ?? source.currency ?? "").slice(0, 12),
          date: typeof trade.date === "string" ? trade.date.slice(0, 80) : "",
          p: numberOrNull(trade.p),
          q: numberOrNull(trade.q),
          v: numberOrNull(trade.v),
          profit: numberOrNull(trade.profit),
          acd: numberOrNull(trade.acd),
          fv: numberOrNull(trade.fv),
          go_sum: numberOrNull(trade.go_sum)
        });
      }
      normalizedOrders.push({
        order_id: id,
        instr: instrument,
        oper: Number.isFinite(side) ? side : null,
        type: numberOrNull(source.type),
        p: numberOrNull(source.p),
        q: numberOrNull(source.q),
        leaves_qty: numberOrNull(source.leaves_qty ?? source.remaining_qty),
        stat: source.stat === undefined || source.stat === null ? "" : String(source.stat).slice(0, 32),
        date: typeof source.date === "string" ? source.date.slice(0, 80) : "",
        trade: trades
      });
    }

    const nextOrdersById = new Map(this.freedomAccountOrdersById);
    for (const order of normalizedOrders) {
      const id = order.order_id;
      const previous = nextOrdersById.get(id);
      const mergedTrades = new Map();
      for (const trade of [...(previous?.trade || []), ...order.trade]) mergedTrades.set(trade.id, trade);
      // A retained-order/fill cap must not silently turn a partial result into
      // a complete snapshot. Reject the update before touching last-known-good.
      if (mergedTrades.size > 1000) return null;
      nextOrdersById.set(id, {
        ...previous,
        ...order,
        trade: [...mergedTrades.values()]
      });
    }
    if (nextOrdersById.size > 1000) return null;
    const orders = [...nextOrdersById.values()];
    const trades = new Map();
    for (const order of orders) {
      for (const trade of order.trade || []) trades.set(trade.id, trade);
    }
    if (trades.size > 5000) return null;

    this.freedomAccountOrdersById.clear();
    for (const [id, order] of nextOrdersById) this.freedomAccountOrdersById.set(id, order);
    this.freedomAccountOrdersSnapshotReceived = true;
    return {
      data: {
        orders: { order: orders },
        trades: { trade: [...trades.values()] }
      }
    };
  }

  async handleFreedomAccountUpstreamMessage(socket, rawMessage, sid) {
    if (this.freedomAccountUpstream !== socket) return;
    let packet;
    try {
      packet = JSON.parse(typeof rawMessage === "string" ? rawMessage : String(rawMessage || ""));
    } catch {
      return;
    }
    if (!Array.isArray(packet) || typeof packet[0] !== "string") return;
    const eventName = packet[0];
    if (eventName === "userData") {
      const userData = packet[1];
      const mode = String(userData?.mode || "").trim().toLowerCase();
      if (userData?.isDemo === true || userData?.real === false || mode !== "prod") {
        this.invalidateFreedomTradeNetSession(sid);
        const error = new Error("TradeNet authenticated a demo or non-production account stream.");
        this.freedomAccountUpstreamWaiter?.reject(error);
        this.freedomAccountUpstreamReady = false;
        try { socket.close(1008, "Production TradeNet session required"); } catch { /* ignore */ }
        return;
      }
      this.clearFreedomUpstreamRetry("account");
      this.freedomAccountUpstreamReady = true;
      this.freedomAccountUpstreamWaiter?.resolve();
      this.broadcastFreedomAccountStatus("connected");
      const pendingEvents = this.freedomAccountPendingEvents.splice(0);
      for (const pending of pendingEvents) {
        this.processFreedomAccountEvent(pending.eventName, pending.payload);
      }
      return;
    }
    if (eventName === "error") {
      const error = new Error("TradeNet rejected the portfolio/orders subscription.");
      this.freedomAccountUpstreamWaiter?.reject(error);
      this.freedomAccountUpstreamReady = false;
      this.broadcastFreedomAccountStatus("reconnecting", error.message);
      try { socket.close(1011, "TradeNet account subscription rejected"); } catch { /* ignore */ }
      return;
    }
    if (eventName !== "portfolio" && eventName !== "orders") return;
    if (!this.freedomAccountUpstreamReady) {
      if (this.freedomAccountPendingEvents.length < 4) {
        this.freedomAccountPendingEvents.push({ eventName, payload: packet[1] });
      }
      return;
    }
    this.processFreedomAccountEvent(eventName, packet[1]);
  }

  processFreedomAccountEvent(eventName, payload) {
    const receivedAt = Date.now();
    try {
      if (eventName === "portfolio") {
        const data = this.sanitizeFreedomPortfolioStreamPayload(payload);
        if (!data) throw new Error("TradeNet sent an incomplete portfolio snapshot.");
        const message = { type: "portfolio", data, receivedAt };
        this.freedomAccountLastByEvent.set("portfolio", message);
        for (const client of this.getFreedomAccountClients()) {
          this.queueFreedomSocketData(client, "portfolio", message);
        }
        return;
      }
      if (eventName === "orders") {
        const data = this.sanitizeFreedomOrderStreamPayload(payload);
        if (!data) throw new Error("TradeNet sent an incomplete orders snapshot.");
        const message = { type: "orders", data, receivedAt };
        this.freedomAccountLastByEvent.set("orders", message);
        for (const client of this.getFreedomAccountClients()) {
          this.queueFreedomSocketData(client, "orders", message);
        }
      }
    } catch {
      // A malformed financial snapshot must not escape as an unhandled message
      // task, replace last-known-good data, or leave the client marked current.
      logServerDiagnostic("warn", "tradenet_account_stream_failed");
      this.broadcastFreedomAccountStatus("reconnecting");
      // Keep the last validated portfolio/orders snapshots available while a
      // fresh upstream production session is established.
      this.recordFreedomUpstreamFailure("account");
      const socket = this.freedomAccountUpstream;
      this.freedomAccountUpstream = null;
      this.freedomAccountUpstreamReady = false;
      this.freedomAccountPendingEvents = [];
      if (socket) {
        try { socket.close(1000, "Invalid TradeNet account snapshot"); } catch { /* ignore */ }
      }
    }
  }

  closeFreedomAccountUpstream(reason = "No account stream clients remain") {
    const socket = this.freedomAccountUpstream;
    this.freedomAccountUpstream = null;
    this.freedomAccountUpstreamReady = false;
    this.clearFreedomUpstreamRetry("account");
    this.freedomAccountOrdersById.clear();
    this.freedomAccountOrdersSnapshotReceived = false;
    this.freedomAccountLastByEvent.clear();
    this.freedomAccountPendingEvents = [];
    if (socket) {
      try { socket.close(1000, reason); } catch { /* ignore */ }
    }
  }

  getFreedomQuoteClients() {
    if (typeof this.ctx.getWebSockets !== "function") return [];
    return this.ctx.getWebSockets("freedom-tradenet-quotes")
      .filter((socket) => socket.readyState === 1);
  }

  getConnectedFreedomQuoteSymbols() {
    const symbols = new Set();
    for (const socket of this.getFreedomQuoteClients()) {
      const attachment = socket.deserializeAttachment?.();
      for (const symbol of Array.isArray(attachment?.symbols) ? attachment.symbols : []) {
        if (typeof symbol === "string") symbols.add(symbol);
      }
    }
    return [...symbols].sort();
  }

  async ensureFreedomQuoteUpstream(requiredSymbols = []) {
    const symbols = [...new Set([
      ...this.getConnectedFreedomQuoteSymbols(),
      ...(Array.isArray(requiredSymbols) ? requiredSymbols : [])
    ])].sort();
    if (!symbols.length) return;

    if (this.freedomQuoteUpstream && this.freedomQuoteUpstream.readyState === 1 &&
        this.freedomQuoteUpstreamReady) {
      const desired = new Set(symbols);
      const hasObsoleteSubscriptions = [...this.freedomQuoteSubscribedSymbols]
        .some((symbol) => !desired.has(symbol));
      if (hasObsoleteSubscriptions) {
        // TradeNet's quote subscription has no verified unsubscribe contract.
        // Rebuild the shared upstream only when active browser clients have
        // dropped a symbol, so old tickers stop consuming provider bandwidth.
        const previous = this.freedomQuoteUpstream;
        this.freedomQuoteUpstream = null;
        this.freedomQuoteUpstreamReady = false;
        this.freedomQuoteSubscribedSymbols.clear();
        for (const symbol of this.freedomQuoteLastBySymbol.keys()) {
          if (!desired.has(symbol)) this.freedomQuoteLastBySymbol.delete(symbol);
        }
        for (const client of this.getFreedomQuoteClients()) {
          try { client.send(JSON.stringify({ type: "status", status: "reconnecting" })); } catch { /* disconnected client */ }
        }
        try { previous.close(1000, "Quote subscription set changed"); } catch { /* ignore close races */ }
      } else {
        const missing = symbols.filter((symbol) => !this.freedomQuoteSubscribedSymbols.has(symbol));
        if (missing.length) {
          this.freedomQuoteUpstream.send(JSON.stringify(["quotes", missing]));
          missing.forEach((symbol) => this.freedomQuoteSubscribedSymbols.add(symbol));
        }
        return;
      }
    }

    if (this.freedomQuoteUpstreamConnectPromise) {
      await this.freedomQuoteUpstreamConnectPromise;
      return this.ensureFreedomQuoteUpstream(symbols);
    }
    if (this.freedomQuoteUpstreamRetryAt > Date.now()) {
      if (requiredSymbols.length > 0) throw this.getFreedomUpstreamRetryError("quotes");
      return;
    }

    const pending = this.connectFreedomQuoteUpstream(symbols);
    this.freedomQuoteUpstreamConnectPromise = pending;
    try {
      await pending;
    } catch (error) {
      this.recordFreedomUpstreamFailure("quotes", error);
      throw error;
    } finally {
      if (this.freedomQuoteUpstreamConnectPromise === pending) {
        this.freedomQuoteUpstreamConnectPromise = null;
      }
    }
  }

  async connectFreedomQuoteUpstream(symbols) {
    const sid = await this.getFreedomTradeNetSession();
    const url = new URL("https://wss.tradernet.com/");
    url.searchParams.set("SID", sid);
    const response = await fetchFreedomTradeNetWebSocket(url.toString());
    const socket = response.webSocket;
    if (response.status !== 101 || !socket) {
      if (response.status === 401 || response.status === 403) this.invalidateFreedomTradeNetSession(sid);
      const error = new Error("TradeNet rejected the persistent quote WebSocket connection.");
      error.status = response.status === 401 || response.status === 403 ? response.status : 502;
      throw error;
    }

    this.freedomQuoteUpstream = socket;
    this.freedomQuoteUpstreamReady = false;
    this.freedomQuoteSubscribedSymbols = new Set(symbols);

    const handshake = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.freedomQuoteUpstreamWaiter?.socket === socket) {
          this.freedomQuoteUpstreamWaiter = null;
        }
        reject(new Error("TradeNet did not confirm the production quote stream."));
        try { socket.close(1011, "Quote stream handshake timeout"); } catch { /* ignore */ }
      }, 10_000);
      this.freedomQuoteUpstreamWaiter = {
        socket,
        resolve: () => {
          clearTimeout(timeout);
          this.freedomQuoteUpstreamWaiter = null;
          resolve();
        },
        reject: (error) => {
          clearTimeout(timeout);
          this.freedomQuoteUpstreamWaiter = null;
          reject(error);
        }
      };
    });

    socket.addEventListener("message", (event) => {
      void this.handleFreedomQuoteUpstreamMessage(socket, event?.data, sid);
    });
    socket.addEventListener("close", () => {
      if (this.freedomQuoteUpstream !== socket) return;
      this.recordFreedomUpstreamFailure("quotes");
      this.freedomQuoteUpstream = null;
      this.freedomQuoteUpstreamReady = false;
      this.freedomQuoteSubscribedSymbols.clear();
      if (this.freedomQuoteUpstreamWaiter?.socket === socket) {
        this.freedomQuoteUpstreamWaiter.reject(new Error("TradeNet closed the quote socket during authentication."));
      }
      for (const client of this.getFreedomQuoteClients()) {
        try { client.send(JSON.stringify({ type: "status", status: "reconnecting" })); } catch { /* ignore */ }
      }
    });
    socket.addEventListener("error", () => {
      if (this.freedomQuoteUpstream !== socket) return;
      this.recordFreedomUpstreamFailure("quotes");
      this.freedomQuoteUpstream = null;
      this.freedomQuoteUpstreamReady = false;
      this.freedomQuoteSubscribedSymbols.clear();
      if (this.freedomQuoteUpstreamWaiter?.socket === socket) {
        this.freedomQuoteUpstreamWaiter.reject(new Error("TradeNet quote socket failed during authentication."));
      }
      for (const client of this.getFreedomQuoteClients()) {
        try { client.send(JSON.stringify({ type: "status", status: "reconnecting" })); } catch { /* ignore */ }
      }
      try { socket.close(1011, "TradeNet quote socket error"); } catch { /* ignore */ }
    });

    try {
      socket.accept();
      socket.send(JSON.stringify(["quotes", symbols]));
      await handshake;
    } catch (error) {
      if (this.freedomQuoteUpstream === socket) this.freedomQuoteUpstream = null;
      this.freedomQuoteUpstreamReady = false;
      this.freedomQuoteSubscribedSymbols.clear();
      try { socket.close(1011, "Quote stream handshake failed"); } catch { /* ignore */ }
      throw error;
    }
  }

  async handleFreedomQuoteUpstreamMessage(socket, rawMessage, sid) {
    if (this.freedomQuoteUpstream !== socket) return;
    let packet;
    try {
      packet = JSON.parse(typeof rawMessage === "string" ? rawMessage : String(rawMessage || ""));
    } catch {
      return;
    }
    if (!Array.isArray(packet) || typeof packet[0] !== "string") return;
    const eventName = packet[0];
    if (eventName === "userData") {
      const userData = packet[1];
      const mode = String(userData?.mode || "").trim().toLowerCase();
      if (userData?.isDemo === true || userData?.real === false || mode !== "prod") {
        this.invalidateFreedomTradeNetSession(sid);
        const error = new Error("TradeNet authenticated a demo or non-production quote session.");
        this.freedomQuoteUpstreamWaiter?.reject(error);
        this.freedomQuoteUpstreamReady = false;
        try { socket.close(1008, "Production TradeNet session required"); } catch { /* ignore */ }
        return;
      }
      this.clearFreedomUpstreamRetry("quotes");
      this.freedomQuoteUpstreamReady = true;
      this.freedomQuoteUpstreamWaiter?.resolve();
      for (const client of this.getFreedomQuoteClients()) {
        try { client.send(JSON.stringify({ type: "status", status: "connected" })); } catch { /* ignore */ }
      }
      return;
    }
    if (eventName === "error") {
      const error = new Error("TradeNet rejected the persistent quote subscription.");
      this.freedomQuoteUpstreamWaiter?.reject(error);
      this.freedomQuoteUpstreamReady = false;
      try { socket.close(1011, "TradeNet quote subscription rejected"); } catch { /* ignore */ }
      return;
    }
    if (eventName !== "q" || !this.freedomQuoteUpstreamReady) return;

    const payload = packet[1];
    const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    const identifierKeys = ["c", "symbol", "ticker", "code", "i", "instr", "instrument"];
    let rows = Array.isArray(payload?.q) ? payload.q
      : Array.isArray(payload) ? payload : [];
    if (rows.length === 0 && isRecord(payload)) {
      if (identifierKeys.some((key) => typeof payload[key] === "string")) rows = [payload];
      else {
        const values = Object.values(payload);
        if (values.length && values.every(isRecord)) rows = values;
      }
    }
    const allowedFields = new Set([
      "c", "n", "mrg", "ltr", "kind", "type", "name", "name2", "bbp", "bbc",
      "bbs", "bbf", "bap", "bac", "bas", "baf", "pp", "op", "ltp", "lts",
      "ltt", "chg", "pcp", "ltc", "mintp", "maxtp", "vol", "vlt", "trades",
      "min_step", "step_price", "p5", "chg5", "p22", "chg22", "p110",
      "chg110", "p220", "chg220", "x_curr", "x_lot", "x_istrade", "UTCOffset", "acc_srv_tm"
    ]);
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const identifier = identifierKeys.find((key) => typeof row[key] === "string");
      if (!identifier) continue;
      const symbol = String(row[identifier]).trim().toUpperCase();
      if (!this.freedomQuoteSubscribedSymbols.has(symbol)) continue;
      const data = {};
      for (const [key, value] of Object.entries(row)) {
        if (!allowedFields.has(key)) continue;
        if (typeof value === "string") data[key] = value.slice(0, 160);
        else if (typeof value === "number" && Number.isFinite(value)) data[key] = value;
        else if (typeof value === "boolean" || value === null) data[key] = value;
      }
      const price = Number(data.ltp);
      if (!Number.isFinite(price) || price <= 0) continue;
      const message = {
        type: "quote",
        symbol,
        data,
        receivedAt: Date.now()
      };
      this.freedomQuoteLastBySymbol.set(symbol, message);
      for (const client of this.getFreedomQuoteClients()) {
        const attachment = client.deserializeAttachment?.();
        if (!attachment?.symbols?.includes(symbol)) continue;
        this.queueFreedomSocketData(client, "quote:" + symbol, message);
      }
    }
  }

  webSocketMessage(webSocket, message) {
    const attachment = webSocket.deserializeAttachment?.();
    if (attachment?.stream === "market-depth") {
      const session = this.freedomDepthStreams.get(attachment.streamId);
      if (!session || session.accountId !== attachment.accountId || session.symbol !== attachment.symbol) {
        try { webSocket.close(1011, "Market Depth session is no longer active"); } catch { /* ignore */ }
        return;
      }
      session.lastActivityAt = Date.now();
      const text = typeof message === "string" ? message : String(message || "");
      if (text === "ping") {
        this.sendFreedomSocketPong(webSocket);
      } else {
        try { webSocket.close(1008, "Unexpected Market Depth client message"); } catch { /* ignore */ }
      }
      void this.scheduleFreedomMarketDepthAlarm();
      return;
    }
    const text = typeof message === "string" ? message : String(message || "");
    if (text === "ping") {
      // A one-second client heartbeat is also a recovery nudge for any pending
      // batch whose best-effort timer was interrupted by Durable Object hibernation.
      this.flushFreedomSocketData(webSocket);
      this.sendFreedomSocketPong(webSocket);
      // Quote clients created before the stream tag was introduced are identified
      // by their immutable symbol attachment; do not probe the unrelated stream.
      const stream = attachment?.stream ||
        (Array.isArray(attachment?.symbols) ? "quotes" : null);
      if (stream === "quotes") {
        void this.ensureFreedomQuoteUpstream().catch(() => {
          try { webSocket.send(JSON.stringify({ type: "status", status: "reconnecting" })); } catch { /* ignore */ }
        });
      } else if (stream === "account") {
        void this.ensureFreedomAccountUpstream().catch(() => {
          this.broadcastFreedomAccountStatus("reconnecting");
        });
      }
    }
  }

  webSocketClose(webSocket) {
    this.clearFreedomSocketData(webSocket);
    const attachment = webSocket?.deserializeAttachment?.();
    if (attachment?.stream === "market-depth" && typeof attachment.streamId === "string") {
      this.closeFreedomMarketDepthSession(attachment.streamId, "Market Depth client disconnected", false);
      return;
    }
    if (this.getFreedomAccountClients().length === 0) {
      this.closeFreedomAccountUpstream();
    }
    if (this.getFreedomQuoteClients().length > 0) return;
    const socket = this.freedomQuoteUpstream;
    this.freedomQuoteUpstream = null;
    this.freedomQuoteUpstreamReady = false;
    this.clearFreedomUpstreamRetry("quotes");
    this.freedomQuoteSubscribedSymbols.clear();
    this.freedomQuoteLastBySymbol.clear();
    if (socket) {
      try { socket.close(1000, "No quote stream clients remain"); } catch { /* ignore */ }
    }
  }

  webSocketError(webSocket) {
    this.webSocketClose(webSocket);
  }

  async clearRetiredTradeNetSession() {
    if (await this.ctx.storage.get(MARKET_DEPTH_SESSION_CLEANUP_KEY)) return;
    await this.ctx.storage.delete(LEGACY_FREEDOM_TRADE_NET_SESSION_KEY);
    await this.ctx.storage.put(MARKET_DEPTH_SESSION_CLEANUP_KEY, true);
  }

  async ensureInitialized() {
    const existing = await this.ctx.storage.get("record");
    if (existing) return;

    const legacyPayload = this.env.PORTFOLIO_KV
      ? await this.env.PORTFOLIO_KV.get("portfolio_state")
      : null;

    await this.ctx.storage.transaction(async (transaction) => {
      const current = await transaction.get("record");
      if (!current && legacyPayload) {
        await transaction.put("record", { payload: legacyPayload, revision: 1 });
      }
    });
  }


  async getAuthUsers() {
    const users = await this.ctx.storage.get(AUTH_USERS_KEY);
    return Array.isArray(users) ? users : [];
  }

  async cleanupLegacyLoginFailureRecords() {
    if (await this.ctx.storage.get(AUTH_LOGIN_FAILURE_CLEANUP_KEY) === true) return;
    const legacy = await this.ctx.storage.list({ prefix: AUTH_LOGIN_FAILURE_PREFIX, limit: AUTH_LOGIN_FAILURE_CLEANUP_BATCH });
    for (const key of legacy.keys()) await this.ctx.storage.delete(key);
    if (legacy.size < AUTH_LOGIN_FAILURE_CLEANUP_BATCH) {
      await this.ctx.storage.put(AUTH_LOGIN_FAILURE_CLEANUP_KEY, true);
    }
  }

  async consumeLoginRateLimit(ipAddress) {
    const ipHash = await digestHex(ipAddress);
    const now = Date.now();
    return this.ctx.storage.transaction(async (transaction) => {
      const stored = await transaction.get(AUTH_LOGIN_RATE_LIMIT_KEY);
      const source = stored && typeof stored === "object" && stored.buckets &&
        typeof stored.buckets === "object" && !Array.isArray(stored.buckets) ? stored.buckets : {};
      const activeEntries = Object.entries(source).filter(([, bucket]) =>
        bucket && Number.isSafeInteger(bucket.count) && bucket.count > 0 &&
        Number.isFinite(bucket.expiresAt) && bucket.expiresAt > now
      );
      activeEntries.sort((left, right) =>
        (Number(right[1].lastAttemptAt) || 0) - (Number(left[1].lastAttemptAt) || 0)
      );
      const retainedEntries = activeEntries.slice(0, AUTH_LOGIN_RATE_LIMIT_MAX_IPS);
      const retainedIps = new Set(retainedEntries.map(([key]) => key));
      if (!retainedIps.has(ipHash) && retainedEntries.length >= AUTH_LOGIN_RATE_LIMIT_MAX_IPS) {
        // The map is a bounded LRU cache, not a global admission gate. Evict
        // only the least-recently-used IP when a new address arrives.
        retainedEntries.pop();
      }
      const buckets = Object.fromEntries(retainedEntries);
      const current = buckets[ipHash];
      if (current && current.count >= AUTH_LOGIN_RATE_LIMIT_LIMIT) {
        await transaction.put(AUTH_LOGIN_RATE_LIMIT_KEY, { version: 1, buckets });
        return { limited: true, ipHash, retryAfter: Math.max(1, Math.ceil((current.expiresAt - now) / 1000)) };
      }
      buckets[ipHash] = {
        count: (current?.count || 0) + 1,
        expiresAt: current?.expiresAt || now + AUTH_LOGIN_RATE_LIMIT_WINDOW_MS,
        lastAttemptAt: now
      };
      await transaction.put(AUTH_LOGIN_RATE_LIMIT_KEY, { version: 1, buckets });
      return { limited: false, ipHash };
    });
  }

  async releaseLoginRateLimitAttempt(ipHash) {
    await this.ctx.storage.transaction(async (transaction) => {
      const stored = await transaction.get(AUTH_LOGIN_RATE_LIMIT_KEY);
      if (!stored || typeof stored !== "object" || !stored.buckets ||
          typeof stored.buckets !== "object" || Array.isArray(stored.buckets)) return;
      const current = stored.buckets[ipHash];
      if (!current || !Number.isSafeInteger(current.count) || current.count < 1) return;
      const buckets = { ...stored.buckets };
      if (current.count === 1) delete buckets[ipHash];
      else buckets[ipHash] = { ...current, count: current.count - 1 };
      if (Object.keys(buckets).length) await transaction.put(AUTH_LOGIN_RATE_LIMIT_KEY, { version: 1, buckets });
      else await transaction.delete(AUTH_LOGIN_RATE_LIMIT_KEY);
    });
  }

  async removeSessionFromIndex(userId, sessionKey) {
    if (!userId || !sessionKey) return;
    await this.ctx.storage.transaction(async (transaction) => {
      const key = userSessionIndexKey(userId);
      const index = await transaction.get(key);
      if (!index || !Array.isArray(index.sessions)) return;
      const source = index.sessions.length <= AUTH_SESSION_MAX_PER_USER
        ? index.sessions : [];
      const sessions = source.filter((entry) => entry?.key !== sessionKey);
      await transaction.put(key, { ...index, sessions });
    });
  }

  async isActiveAdminSessionRecord(sessionKey, adminUserId, users, now = Date.now()) {
    if (typeof sessionKey !== "string" ||
        !sessionKey.startsWith(AUTH_SESSION_PREFIX) ||
        typeof adminUserId !== "string") return false;
    const session = await this.ctx.storage.get(sessionKey);
    const admin = users.find((user) => user.id === adminUserId);
    if (!session || session.userId !== adminUserId || !admin || admin.role !== "admin" ||
        session.sessionType === "admin-preview") return false;

    const index = await this.ctx.storage.get(userSessionIndexKey(adminUserId));
    if (index) {
      const indexed = Array.isArray(index.sessions) &&
        index.sessions.length <= AUTH_SESSION_MAX_PER_USER &&
        index.sessions.some((entry) => entry?.key === sessionKey);
      if (!Number.isSafeInteger(index.generation) ||
          session.sessionVersion !== index.generation || !indexed) return false;
    } else if (session.sessionVersion !== undefined && session.sessionVersion !== 0) {
      return false;
    }

    const issuedAt = Number.isFinite(session.issuedAt) ? session.issuedAt : NaN;
    const policyExpiry = issuedAt + AUTH_ADMIN_SESSION_TTL_MS;
    const expiresAt = Number.isFinite(session.expiresAt)
      ? Math.min(session.expiresAt, policyExpiry)
      : policyExpiry;
    return Number.isFinite(issuedAt) && Number.isFinite(expiresAt) && expiresAt > now;
  }

  async issueAdminPreviewSession(guest, adminSession) {
    const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const issuedAt = Date.now();
    const expiresAt = issuedAt + AUTH_ADMIN_PREVIEW_SESSION_TTL_MS;
    const sessionKey = AUTH_SESSION_PREFIX + await digestHex(token);
    await this.ctx.storage.put(sessionKey, {
      userId: guest.id,
      issuedAt,
      expiresAt,
      sessionVersion: 0,
      sessionType: "admin-preview",
      parentAdminSessionKey: adminSession.sessionKey,
      parentAdminUserId: adminSession.user.id
    });
    return { token, user: publicUser(guest), expiresAt };
  }

  async cleanupExpiredSessions({ force = false } = {}) {
    const now = Date.now();
    if (!force) {
      const claimed = await this.ctx.storage.transaction(async (transaction) => {
        const lastRun = await transaction.get(AUTH_SESSION_CLEANUP_LAST_RUN_KEY);
        if (Number.isFinite(lastRun) && now - lastRun < AUTH_SESSION_CLEANUP_INTERVAL_MS) return false;
        await transaction.put(AUTH_SESSION_CLEANUP_LAST_RUN_KEY, now);
        return true;
      });
      if (!claimed) return 0;
    } else {
      await this.ctx.storage.put(AUTH_SESSION_CLEANUP_LAST_RUN_KEY, now);
    }

    const cursor = await this.ctx.storage.get(AUTH_SESSION_CLEANUP_CURSOR_KEY);
    const options = {
      prefix: AUTH_SESSION_PREFIX,
      limit: AUTH_SESSION_CLEANUP_BATCH_SIZE
    };
    if (typeof cursor === "string" && cursor.startsWith(AUTH_SESSION_PREFIX)) {
      options.startAfter = cursor;
    }

    let batch;
    try {
      batch = await this.ctx.storage.list(options);
    } catch (error) {
      await this.ctx.storage.delete(AUTH_SESSION_CLEANUP_LAST_RUN_KEY);
      throw error;
    }
    if (batch.size === 0) {
      if (cursor !== undefined) await this.ctx.storage.delete(AUTH_SESSION_CLEANUP_CURSOR_KEY);
      return 0;
    }

    const users = await this.getAuthUsers();
    const usersById = new Map(users.map((user) => [user.id, user]));

    for (const [key, session] of batch.entries()) {
      const user = session && usersById.get(session.userId);
      let invalid = !user;
      let index = null;
      const isPreviewSession = session?.sessionType === "admin-preview";
      if (user && !isPreviewSession) {
        index = await this.ctx.storage.get(userSessionIndexKey(user.id));
        if (index) {
          const indexed = Array.isArray(index.sessions) &&
            index.sessions.length <= AUTH_SESSION_MAX_PER_USER &&
            index.sessions.some((entry) => entry?.key === key);
          if (!Number.isSafeInteger(index.generation) ||
              session.sessionVersion !== index.generation || !indexed) {
            invalid = true;
          }
        } else if (session.sessionVersion !== undefined && session.sessionVersion !== 0) {
          invalid = true;
        }
      }
      if (isPreviewSession && (
        !user || user.role !== "guest" ||
        !(await this.isActiveAdminSessionRecord(
          session.parentAdminSessionKey,
          session.parentAdminUserId,
          users,
          now
        ))
      )) invalid = true;

      if (!invalid) {
        const issuedAt = Number.isFinite(session.issuedAt)
          ? session.issuedAt
          : !isPreviewSession && user.role === "guest" && Number.isFinite(session.expiresAt)
            ? session.expiresAt - AUTH_LEGACY_SESSION_TTL_MS
            : NaN;
        const ttl = isPreviewSession
          ? AUTH_ADMIN_PREVIEW_SESSION_TTL_MS
          : user.role === "guest" ? AUTH_GUEST_SESSION_TTL_MS : AUTH_ADMIN_SESSION_TTL_MS;
        const policyExpiry = issuedAt + ttl;
        const expiresAt = isPreviewSession
          ? Number.isFinite(session.expiresAt) ? Math.min(session.expiresAt, policyExpiry) : NaN
          : user.role === "guest"
            ? policyExpiry
            : Number.isFinite(session.expiresAt)
              ? Math.min(session.expiresAt, policyExpiry)
              : policyExpiry;

        if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= now) {
          invalid = true;
        } else if (session.issuedAt !== issuedAt || session.expiresAt !== expiresAt ||
            session.sessionVersion === undefined) {
          await this.ctx.storage.put(key, {
            ...session,
            issuedAt,
            expiresAt,
            sessionVersion: session.sessionVersion ?? 0
          });
        }
      }

      if (invalid) {
        await this.ctx.storage.delete(key);
        if (user) await this.removeSessionFromIndex(user.id, key);
      }
    }

    const batchKeys = Array.from(batch.keys());
    const lastKey = batchKeys[batchKeys.length - 1];
    if (batch.size < AUTH_SESSION_CLEANUP_BATCH_SIZE) {
      await this.ctx.storage.delete(AUTH_SESSION_CLEANUP_CURSOR_KEY);
    } else {
      await this.ctx.storage.put(AUTH_SESSION_CLEANUP_CURSOR_KEY, lastKey);
    }
    return batch.size;
  }

  async resolveSession(request) {
    // Session cleanup is deliberately bounded and best-effort. A storage-list
    // hiccup must not make an otherwise valid account session unavailable.
    try {
      await this.cleanupExpiredSessions();
    } catch (error) {
      logServerDiagnostic("warn", "session_cleanup_deferred", error);
    }

    const authorization = request.headers.get("Authorization") || "";
    const token = request.headers.get("X-App-Auth") ||
      (authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : authorization.trim());
    if (!token || token.length > 256) return null;
    const sessionKey = AUTH_SESSION_PREFIX + await digestHex(token);
    const session = await this.ctx.storage.get(sessionKey);
    if (!session) return null;

    const user = (await this.getAuthUsers()).find((item) => item.id === session.userId);
    if (!user) {
      await this.ctx.storage.delete(sessionKey);
      return null;
    }

    const isPreviewSession = session.sessionType === "admin-preview";
    if (isPreviewSession) {
      const parentActive = user.role === "guest" &&
        await this.isActiveAdminSessionRecord(
          session.parentAdminSessionKey,
          session.parentAdminUserId,
          await this.getAuthUsers()
        );
      if (!parentActive || session.sessionVersion !== 0) {
        await this.ctx.storage.delete(sessionKey);
        return null;
      }
    } else {
      const index = await this.ctx.storage.get(userSessionIndexKey(user.id));
      if (index) {
        const indexed = Array.isArray(index.sessions) &&
          index.sessions.length <= AUTH_SESSION_MAX_PER_USER &&
          index.sessions.some((entry) => entry?.key === sessionKey);
        if (!Number.isSafeInteger(index.generation) ||
            session.sessionVersion !== index.generation || !indexed) {
          await this.ctx.storage.delete(sessionKey);
          await this.removeSessionFromIndex(user.id, sessionKey);
          return null;
        }
      } else if (session.sessionVersion !== undefined && session.sessionVersion !== 0) {
        // A session issued under an index cannot remain valid if its index is lost.
        await this.ctx.storage.delete(sessionKey);
        return null;
      }
    }

    let issuedAt;
    let expiresAt;
    if (isPreviewSession) {
      issuedAt = Number.isFinite(session.issuedAt) ? session.issuedAt : NaN;
      const policyExpiry = issuedAt + AUTH_ADMIN_PREVIEW_SESSION_TTL_MS;
      expiresAt = Number.isFinite(session.expiresAt)
        ? Math.min(session.expiresAt, policyExpiry)
        : NaN;
    } else if (user.role === "guest") {
      // Existing guest sessions stored a seven-day expiry. Reconstruct their
      // original issue time and preserve the existing 30-day lifetime policy.
      issuedAt = Number.isFinite(session.issuedAt)
        ? session.issuedAt
        : Number.isFinite(session.expiresAt)
          ? session.expiresAt - AUTH_LEGACY_SESSION_TTL_MS
          : NaN;
      expiresAt = issuedAt + AUTH_GUEST_SESSION_TTL_MS;
    } else {
      // Legacy administrator records always stored issuedAt, even though their
      // expiresAt was null. Missing/untrustworthy issue times fail closed.
      issuedAt = Number.isFinite(session.issuedAt) ? session.issuedAt : NaN;
      const policyExpiry = issuedAt + AUTH_ADMIN_SESSION_TTL_MS;
      expiresAt = Number.isFinite(session.expiresAt)
        ? Math.min(session.expiresAt, policyExpiry)
        : policyExpiry;
    }

    if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      await this.ctx.storage.delete(sessionKey);
      await this.removeSessionFromIndex(user.id, sessionKey);
      return null;
    }

    const sessionVersion = session.sessionVersion ?? 0;
    if (session.issuedAt !== issuedAt || session.expiresAt !== expiresAt ||
        session.sessionVersion !== sessionVersion) {
      await this.ctx.storage.put(sessionKey, {
        ...session,
        issuedAt,
        expiresAt,
        sessionVersion
      });
    }

    return {
      user,
      sessionKey,
      ...(isPreviewSession ? {
        sessionType: "admin-preview",
        impersonatedBy: (await this.getAuthUsers()).find((candidate) => candidate.id === session.parentAdminUserId) || null
      } : {})
    };
  }

  async issueSession(user) {
    try {
      await this.cleanupExpiredSessions();
    } catch (error) {
      logServerDiagnostic("warn", "session_cleanup_deferred_during_issuance", error);
    }

    const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const issuedAt = Date.now();
    const expiresAt = issuedAt + (user.role === "guest"
      ? AUTH_GUEST_SESSION_TTL_MS
      : AUTH_ADMIN_SESSION_TTL_MS);
    const sessionKey = AUTH_SESSION_PREFIX + await digestHex(token);
    const indexKey = userSessionIndexKey(user.id);

    await this.ctx.storage.transaction(async (transaction) => {
      const storedIndex = await transaction.get(indexKey);
      // Creating the index moves this account to the indexed-session generation.
      // Legacy unindexed tokens remain usable until this first new login, after
      // which the account must use the newly issued token on each device.
      const generation = Number.isSafeInteger(storedIndex?.generation) &&
        storedIndex.generation > 0 ? storedIndex.generation : 1;
      const indexedSessions = Array.isArray(storedIndex?.sessions)
        ? storedIndex.sessions.slice(-AUTH_SESSION_MAX_PER_USER) : [];
      const activeSessions = [];

      for (const entry of indexedSessions) {
        if (!entry || typeof entry.key !== "string" || entry.key === sessionKey) continue;
        const existing = await transaction.get(entry.key);
        if (!existing || existing.userId !== user.id ||
            existing.sessionVersion !== generation ||
            !Number.isFinite(existing.issuedAt) ||
            !Number.isFinite(existing.expiresAt) || existing.expiresAt <= issuedAt) {
          if (existing?.userId === user.id) await transaction.delete(entry.key);
          continue;
        }
        activeSessions.push({
          key: entry.key,
          issuedAt: existing.issuedAt,
          expiresAt: existing.expiresAt
        });
      }

      activeSessions.push({ key: sessionKey, issuedAt, expiresAt });
      activeSessions.sort((left, right) => left.issuedAt - right.issuedAt);
      while (activeSessions.length > AUTH_SESSION_MAX_PER_USER) {
        const evicted = activeSessions.shift();
        await transaction.delete(evicted.key);
      }

      await transaction.put(sessionKey, {
        userId: user.id,
        issuedAt,
        expiresAt,
        sessionVersion: generation
      });
      await transaction.put(indexKey, {
        version: 1,
        generation,
        sessions: activeSessions
      });
    });

    return { token, user: publicUser(user), expiresAt };
  }

  async revokeUserSessionsInTransaction(transaction, userId, exceptSessionKey = "") {
    const indexKey = userSessionIndexKey(userId);
    const storedIndex = await transaction.get(indexKey);
    const generation = Number.isSafeInteger(storedIndex?.generation) &&
      storedIndex.generation > 0 && storedIndex.generation < Number.MAX_SAFE_INTEGER
      ? storedIndex.generation + 1 : 1;
    const retainedSessions = [];

    if (exceptSessionKey) {
      const current = await transaction.get(exceptSessionKey);
      if (current?.userId === userId && Number.isFinite(current.expiresAt) &&
          current.expiresAt > Date.now()) {
        const updated = { ...current, sessionVersion: generation };
        await transaction.put(exceptSessionKey, updated);
        retainedSessions.push({
          key: exceptSessionKey,
          issuedAt: updated.issuedAt,
          expiresAt: updated.expiresAt
        });
      }
    }

    const indexedSessions = Array.isArray(storedIndex?.sessions)
      ? storedIndex.sessions.slice(-AUTH_SESSION_MAX_PER_USER) : [];
    for (const entry of indexedSessions) {
      if (entry?.key && entry.key !== exceptSessionKey) {
        await transaction.delete(entry.key);
      }
    }

    // Incrementing the generation also invalidates all legacy unindexed
    // tokens without requiring an unbounded scan of every session record.
    await transaction.put(indexKey, {
      version: 1,
      generation,
      sessions: retainedSessions
    });
  }

  async revokeUserSessions(userId, exceptSessionKey = "") {
    await this.ctx.storage.transaction((transaction) =>
      this.revokeUserSessionsInTransaction(transaction, userId, exceptSessionKey)
    );
  }

  async handleAuth(request) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (request.method === "GET" && pathname === "/api/auth/status") {
      const users = await this.getAuthUsers();
      return authJson({ setupRequired: users.length === 0, userCount: users.length });
    }

    const body = request.method === "POST" ? await request.json().catch(() => null) : null;
    if (request.method === "POST" && (!body || typeof body !== "object" || Array.isArray(body))) {
      return authJson({ error: "A valid JSON request body is required." }, 400);
    }

    if (request.method === "POST" && pathname === "/api/auth/bootstrap") {
      if (request.headers.get("X-Bootstrap-Authorized") !== "true") return authJson({ error: "Initial setup requires the Gateway Secret." }, 401);
      const workspaceEncryptionKey = request.headers.get("X-Workspace-Encryption-Key") || "";
      if (!workspaceEncryptionKey) return authJson({ error: "Initial workspace encryption key is not configured." }, 500);
      const name = normalizeAccountName(body.name);
      if (!validAccountInput(name, body.password)) return authJson({ error: "Use a name of 2–60 characters and a password of 6–128 characters." }, 400);
      const salt = toHex(crypto.getRandomValues(new Uint8Array(16)));
      const passwordHash = await derivePasswordHash(body.password, salt);
      const user = {
        id: crypto.randomUUID(), name, normalizedName: name.toLocaleLowerCase("en-US"),
        role: "admin", language: "en", salt, passwordHash, passwordHashVersion: PASSWORD_HASH_VERSION, createdAt: new Date().toISOString()
      };
      const created = await this.ctx.storage.transaction(async (transaction) => {
        const users = await transaction.get(AUTH_USERS_KEY) || [];
        if (users.length) return false;
        await transaction.put(AUTH_USERS_KEY, [user]);
        await transaction.put(AUTH_CLOUD_KEY_KEY, workspaceEncryptionKey);
        return true;
      });
      if (!created) return authJson({ error: "Initial admin account has already been created." }, 409);
      return authJson(await this.issueSession(user), 201);
    }

    if (request.method === "POST" && pathname === "/api/auth/preview") {
      const adminSession = await this.resolveSession(request);
      if (!adminSession) return authJson({ error: "Authentication required." }, 401);
      if (adminSession.user.role !== "admin" || adminSession.sessionType === "admin-preview") {
        return authJson({ error: "Administrator access required." }, 403);
      }
      const guestUserId = typeof body.userId === "string" ? body.userId.trim() : "";
      if (!guestUserId || guestUserId.length > 128) {
        return authJson({ error: "A valid guest account is required." }, 400);
      }
      const guest = (await this.getAuthUsers()).find((user) => user.id === guestUserId);
      if (!guest) return authJson({ error: "User not found." }, 404);
      if (guest.role !== "guest") {
        return authJson({ error: "Only guest accounts have a separate dashboard to preview." }, 400);
      }
      return authJson(await this.issueAdminPreviewSession(guest, adminSession), 201);
    }

    if (request.method === "POST" && pathname === "/api/auth/login") {
      // Throttle before account lookup and PBKDF2 work. Every attempt from the
      // same network address shares one bucket, regardless of submitted name.
      await this.cleanupLegacyLoginFailureRecords();
      const ipHeader = request.headers.get("CF-Connecting-IP") || "unknown";
      const ipAddress = String(ipHeader).trim().slice(0, 128) || "unknown";
      const rateLimit = await this.consumeLoginRateLimit(ipAddress);
      if (rateLimit.limited) {
        return new Response(JSON.stringify({ error: "Too many sign-in attempts. Try again later." }), {
          status: 429,
          headers: {
            ...CORS_HEADERS,
            "Cache-Control": "no-store",
            "Retry-After": String(rateLimit.retryAfter || 900)
          }
        });
      }

      const name = normalizeAccountName(body.name);
      if (!name || name.length < 2 || name.length > 60 ||
          typeof body.password !== "string" || body.password.length < 6 || body.password.length > 128) {
        return authJson({ error: "Invalid name or password." }, 400);
      }

      const user = (await this.getAuthUsers()).find((item) => item.normalizedName === name.toLocaleLowerCase("en-US"));
      const salt = user?.salt || "portfolio-terminal-login-validation";
      const expected = user?.passwordHash || await derivePasswordHash("invalid-password", salt);
      const actual = await derivePasswordHash(body.password, salt);
      if (!user || !secureEqual(actual, expected)) {
        return authJson({ error: "Invalid name or password." }, 401);
      }

      await this.releaseLoginRateLimitAttempt(rateLimit.ipHash);
      return authJson(await this.issueSession(user));
    }

    if (request.method === "GET" && pathname === "/api/auth/cloud-key") {
      const session = await this.resolveSession(request);
      if (!session) return authJson({ error: "Authentication required." }, 401);
      if (session.user.role !== "admin") return authJson({ error: "Administrator access required." }, 403);
      const key = await this.ctx.storage.get(AUTH_CLOUD_KEY_KEY);
      if (typeof key !== "string" || !key) return authJson({ error: "Shared cloud encryption key is not initialized." }, 500);
      return authJson({ key });
    }

    if (request.method === "POST" && pathname === "/api/auth/verify") {
      const session = await this.resolveSession(request);
      if (!session) return authJson({ error: "Session is invalid or expired." }, 401);
      return authJson({ user: publicUser(session.user) });
    }

    const session = await this.resolveSession(request);
    if (!session) return authJson({ error: "Authentication required." }, 401);
    if (session.sessionType === "admin-preview" &&
        !(request.method === "POST" && pathname === "/api/auth/preview/return") &&
        request.method !== "GET") {
      return authJson({ error: "Administrator preview sessions are read-only." }, 403);
    }
    if (request.method === "POST" && pathname === "/api/auth/preview/return") {
      if (session.sessionType !== "admin-preview") {
        return authJson({ error: "No administrator preview is active." }, 400);
      }
      await this.ctx.storage.delete(session.sessionKey);
      return authJson({ success: true });
    }
    if (request.method === "GET" && pathname === "/api/auth/me") {
      return authJson({
        user: {
          ...publicUser(session.user),
          ...(session.sessionType === "admin-preview" && session.impersonatedBy ? {
            isImpersonating: true,
            impersonatedById: session.impersonatedBy.id,
            impersonatedByName: session.impersonatedBy.name
          } : {})
        }
      });
    }
    if (request.method === "POST" && pathname === "/api/auth/me") {
      if (!isSupportedLanguage(body.language)) {
        return authJson({ error: "Language must be either en or ru." }, 400);
      }
      const updated = await this.ctx.storage.transaction(async (transaction) => {
        const users = await transaction.get(AUTH_USERS_KEY) || [];
        const index = users.findIndex((item) => item.id === session.user.id);
        if (index < 0) return null;
        const next = { ...users[index], language: body.language };
        const nextUsers = [...users];
        nextUsers[index] = next;
        await transaction.put(AUTH_USERS_KEY, nextUsers);
        return next;
      });
      if (!updated) return authJson({ error: "User not found." }, 404);
      return authJson({ user: publicUser(updated) });
    }
    if (request.method === "POST" && pathname === "/api/auth/logout") {
      await this.ctx.storage.delete(session.sessionKey);
      await this.removeSessionFromIndex(session.user.id, session.sessionKey);
      return authJson({ success: true });
    }

    if (pathname === "/api/auth/users" && request.method === "GET") {
      if (session.user.role !== "admin") return authJson({ error: "Admin role required." }, 403);
      return authJson({ users: (await this.getAuthUsers()).map(publicUser) });
    }

    if (pathname === "/api/auth/users" && request.method === "POST") {
      if (session.user.role !== "admin") return authJson({ error: "Admin role required." }, 403);

      if (body.action === "create") {
        const name = normalizeAccountName(body.name);
        if (body.role !== undefined && body.role !== "admin" && body.role !== "guest") return authJson({ error: "Role must be either admin or guest." }, 400);
        if (body.language !== undefined && !isSupportedLanguage(body.language)) return authJson({ error: "Language must be either en or ru." }, 400);
        const role = body.role === "admin" ? "admin" : "guest";
        const language = body.language === "ru" ? "ru" : "en";
        if (!validAccountInput(name, body.password)) return authJson({ error: "Use a name of 2–60 characters and a password of 6–128 characters." }, 400);
        const salt = toHex(crypto.getRandomValues(new Uint8Array(16)));
        const passwordHash = await derivePasswordHash(body.password, salt);
        const user = {
          id: crypto.randomUUID(), name, normalizedName: name.toLocaleLowerCase("en-US"),
          role, language, salt, passwordHash, passwordHashVersion: PASSWORD_HASH_VERSION, createdAt: new Date().toISOString()
        };
        const created = await this.ctx.storage.transaction(async (transaction) => {
          const users = await transaction.get(AUTH_USERS_KEY) || [];
          if (users.some((item) => item.normalizedName === user.normalizedName)) return false;
          await transaction.put(AUTH_USERS_KEY, [...users, user]);
          return true;
        });
        if (!created) return authJson({ error: "A user with this name already exists." }, 409);
        return authJson({ user: publicUser(user) }, 201);
      }

      if (body.action === "update") {
        const id = typeof body.id === "string" ? body.id : "";
        const name = body.name === undefined ? undefined : normalizeAccountName(body.name);
        const role = body.role === undefined ? undefined : (body.role === "admin" || body.role === "guest" ? body.role : null);
        const language = body.language === undefined ? undefined : (isSupportedLanguage(body.language) ? body.language : null);
        const password = body.password;
        if (!id || (name !== undefined && (name.length < 2 || name.length > 60)) || role === null || language === null ||
            (password !== undefined && password !== "" && (typeof password !== "string" || password.length < 6 || password.length > 128))) {
          return authJson({ error: "Invalid update. Passwords must be 6–128 characters when changing them." }, 400);
        }
        const passwordSalt = typeof password === "string" && password
          ? toHex(crypto.getRandomValues(new Uint8Array(16))) : undefined;
        const passwordHash = passwordSalt ? await derivePasswordHash(password, passwordSalt) : undefined;
        const updated = await this.ctx.storage.transaction(async (transaction) => {
          const users = await transaction.get(AUTH_USERS_KEY) || [];
          const index = users.findIndex((item) => item.id === id);
          if (index < 0) return { error: "User not found.", status: 404 };
          const current = users[index];
          const nextRole = role || current.role;
          if (name && users.some((item) => item.id !== id && item.normalizedName === name.toLocaleLowerCase("en-US"))) return { error: "A user with this name already exists.", status: 409 };
          if (current.role === "admin" && nextRole !== "admin" && users.filter((item) => item.role === "admin").length <= 1) return { error: "At least one admin account must remain.", status: 409 };
          const next = {
            ...current,
            ...(name ? { name, normalizedName: name.toLocaleLowerCase("en-US") } : {}),
            ...(role ? { role } : {}),
            ...(language ? { language } : {}),
            ...(passwordSalt && passwordHash ? { salt: passwordSalt, passwordHash, passwordHashVersion: PASSWORD_HASH_VERSION } : {})
          };
          const passwordChanged = Boolean(passwordSalt);
          const roleChanged = nextRole !== current.role;
          const identityChanged = Boolean(name && name !== current.name);
          const nextUsers = [...users];
          nextUsers[index] = next;
          await transaction.put(AUTH_USERS_KEY, nextUsers);

          // Account identity, projection invalidation and session revocation are
          // one atomic operation. A failed revocation must not leave a changed
          // role/password paired with the previous sessions or guest projection.
          if (roleChanged || passwordChanged || identityChanged) {
            await transaction.delete("guest-portfolio:" + id);
          }
          if (roleChanged) {
            await this.revokeUserSessionsInTransaction(transaction, id);
          } else if (passwordChanged) {
            await this.revokeUserSessionsInTransaction(transaction, id, session.sessionKey);
          }
          return { user: next, passwordChanged, roleChanged };
        });
        if (updated.error) return authJson({ error: updated.error }, updated.status);
        return authJson({ user: publicUser(updated.user) });
      }

      if (body.action === "delete") {
        const id = typeof body.id === "string" ? body.id : "";
        if (!id || id === session.user.id) return authJson({ error: "You cannot delete the currently signed-in account." }, 400);
        const removed = await this.ctx.storage.transaction(async (transaction) => {
          const users = await transaction.get(AUTH_USERS_KEY);
          if (!Array.isArray(users)) return { error: "The account directory is unavailable; no changes were made.", status: 503 };
          const target = users.find((item) => item.id === id);
          if (!target) return { error: "User not found.", status: 404 };
          if (target.role === "admin" && users.filter((item) => item.role === "admin").length <= 1) {
            return { error: "At least one admin account must remain.", status: 409 };
          }

          const directory = await transaction.get(TENANT_DIRECTORY_KEY);
          if (directory !== undefined && !isTenantDirectoryRecord(directory)) {
            return { error: "Tenant access records are unavailable or require recovery; no account data was deleted.", status: 503 };
          }
          const activeOwnedTenant = directory?.memberships.find((membership) =>
            membership.userId === id &&
            membership.status === "active" &&
            membership.role === "owner" &&
            membership.tenantId !== LEGACY_TENANT_ID
          );
          if (activeOwnedTenant) {
            return {
              error: "This account owns a separate tenant. Transfer or archive that tenant before deleting its owner account.",
              status: 409
            };
          }

          const now = new Date().toISOString();
          let revokedMemberships = 0;
          let revokedGrants = 0;
          if (directory) {
            const ownedMemberships = directory.memberships.filter((membership) =>
              membership.userId === id && membership.status === "active"
            );
            if (ownedMemberships.some((membership) => membership.membershipVersion >= Number.MAX_SAFE_INTEGER) ||
                directory.revision >= Number.MAX_SAFE_INTEGER) {
              return { error: "Tenant access revision is exhausted; no account data was deleted.", status: 503 };
            }
            for (const membership of ownedMemberships) {
              membership.status = "revoked";
              membership.membershipVersion += 1;
              membership.updatedAt = now;
              revokedMemberships += 1;
            }
            for (const grant of directory.grants) {
              if (grant.userId === id && grant.status === "active") {
                grant.status = "revoked";
                grant.updatedAt = now;
                revokedGrants += 1;
              }
            }
            if (revokedMemberships > 0 || revokedGrants > 0) {
              directory.revision += 1;
              directory.updatedAt = now;
              await transaction.put(TENANT_DIRECTORY_KEY, directory);
              await transaction.put(tenantAuditKey(), {
                version: 1,
                eventId: crypto.randomUUID(),
                type: "account_tenant_access_revoked",
                targetUserId: id,
                actorUserId: session.user.id,
                revokedMemberships,
                revokedGrants,
                recordedAt: now
              });
            }
          }

          const projectionKey = "guest-portfolio:" + id;
          const hadGuestProjection = await transaction.get(projectionKey) !== undefined;
          if (hadGuestProjection) await transaction.delete(projectionKey);

          await transaction.put(AUTH_USERS_KEY, users.filter((item) => item.id !== id));
          await this.revokeUserSessionsInTransaction(transaction, id);
          return {
            success: true,
            deletedSurfaces: [
              "account",
              ...(hadGuestProjection ? ["guest-projection"] : [])
            ],
            revokedSurfaces: [
              "sessions",
              ...(revokedMemberships > 0 || revokedGrants > 0 ? ["tenant-memberships"] : [])
            ]
          };
        });
        if (removed.error) return authJson({ error: removed.error }, removed.status);
        await this.scheduleStorageMaintenance(Date.now() + 1_000);
        return authJson(removed);
      }
    }
    return authJson({ error: "Unsupported authentication endpoint." }, 404);
  }

  async encryptGuestPayload(payload) {
    const workspaceKey = await this.ctx.storage.get(AUTH_CLOUD_KEY_KEY);
    if (typeof workspaceKey !== "string" || !workspaceKey) {
      throw new Error("Workspace encryption key is not initialized.");
    }
    const digest = await crypto.subtle.digest("SHA-256", authEncoder.encode(workspaceKey));
    const key = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt"]);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, tagLength: 128 },
      key,
      authEncoder.encode(JSON.stringify(payload))
    );
    const toBase64 = (bytes) => {
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary);
    };
    return "aesgcm:v1:" + toBase64(nonce) + ":" + toBase64(new Uint8Array(ciphertext));
  }

  async decryptGuestPayload(envelope) {
    if (typeof envelope !== "string" || !envelope.startsWith("aesgcm:v1:")) {
      throw new Error("Invalid guest portfolio envelope.");
    }
    const workspaceKey = await this.ctx.storage.get(AUTH_CLOUD_KEY_KEY);
    if (typeof workspaceKey !== "string" || !workspaceKey) {
      throw new Error("Workspace encryption key is not initialized.");
    }
    const parts = envelope.slice("aesgcm:v1:".length).split(":");
    if (parts.length !== 2) throw new Error("Invalid guest portfolio envelope.");
    const fromBase64 = (value) => {
      const binary = atob(value);
      return Uint8Array.from(binary, (character) => character.charCodeAt(0));
    };
    const nonce = fromBase64(parts[0]);
    const ciphertext = fromBase64(parts[1]);
    if (nonce.byteLength !== 12 || ciphertext.byteLength < 16) {
      throw new Error("Invalid guest portfolio envelope.");
    }
    const digest = await crypto.subtle.digest("SHA-256", authEncoder.encode(workspaceKey));
    const key = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["decrypt"]);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, tagLength: 128 },
      key,
      ciphertext
    );
    const parsed = JSON.parse(new TextDecoder().decode(plaintext));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid guest portfolio payload.");
    }
    return parsed;
  }

  async encryptGuestProjection(snapshot) {
    return this.encryptGuestPayload(snapshot);
  }

  async decryptGuestProjection(envelope) {
    const parsed = await this.decryptGuestPayload(envelope);
    if (!Array.isArray(parsed.tranches)) throw new Error("Invalid guest portfolio snapshot.");
    return parsed;
  }

  normalizeGuestPortfolioSnapshot(source) {
    if (!source || typeof source !== "object" || Array.isArray(source) ||
        !Number.isFinite(Number(source.updatedAt)) || !Array.isArray(source.tranches) ||
        source.tranches.length > 500) {
      return { error: "Invalid guest portfolio snapshot." };
    }

    const seenIds = new Set();
    const tranches = [];
    for (const item of source.tranches) {
      const id = typeof item?.id === "string" ? item.id.trim() : "";
      const ticker = typeof item?.ticker === "string" ? item.ticker.trim().toUpperCase() : "";
      const name = typeof item?.name === "string" ? item.name.trim().slice(0, 120) : ticker;
      const quantity = Number(item?.quantity);
      if (!id || id.length > 200 || seenIds.has(id) || !/^[A-Z0-9.^=-]{1,20}$/.test(ticker) ||
          !Number.isFinite(quantity) || quantity <= 0 || quantity > 1e9) {
        return { error: "Guest portfolio contains an invalid tranche." };
      }
      seenIds.add(id);
      const positiveOrNull = (value) => {
        const parsed = Number(value);
        return value !== null && value !== undefined && value !== "" && Number.isFinite(parsed) && parsed > 0
          ? parsed : null;
      };
      const purchasedAt = Number(item?.purchasedAt);
      const averagePrice = positiveOrNull(item?.averagePrice);
      const marketPrice = positiveOrNull(item?.marketPrice);
      tranches.push({
        id, ticker, name, quantity,
        averagePrice,
        marketPrice,
        marketValue: marketPrice === null ? null : marketPrice * quantity,
        purchasedAt: Number.isFinite(purchasedAt) && purchasedAt > 0 ? purchasedAt : null
      });
    }

    return { snapshot: { updatedAt: Number(source.updatedAt), tranches } };
  }

  normalizeGuestTrancheLedgerRecord(source) {
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      return { error: "Invalid guest tranche ledger record." };
    }
    const assignmentId = typeof source.assignmentId === "string" ? source.assignmentId.trim() : "";
    const trancheId = typeof source.trancheId === "string" ? source.trancheId.trim() : "";
    const ticker = typeof source.ticker === "string" ? source.ticker.trim().toUpperCase() : "";
    const name = typeof source.name === "string" ? source.name.trim().slice(0, 120) : ticker;
    const assignedQuantity = Number(source.assignedQuantity);
    const openQuantity = Number(source.openQuantity);
    const assignedAt = Number(source.assignedAt);
    const updatedAt = Number(source.updatedAt);
    const status = source.status;
    if (!assignmentId || assignmentId.length > 240 || !trancheId || trancheId.length > 200 ||
        !/^[A-Z0-9.^=-]{1,20}$/.test(ticker) ||
        !Number.isFinite(assignedQuantity) || assignedQuantity <= 0 || assignedQuantity > 1e9 ||
        !Number.isFinite(openQuantity) || openQuantity < 0 || openQuantity > 1e9 ||
        !Number.isFinite(assignedAt) || assignedAt <= 0 ||
        !Number.isFinite(updatedAt) || updatedAt <= 0 ||
        !["active", "closed", "unassigned"].includes(status) ||
        (status === "active" && openQuantity <= 0) ||
        (status !== "active" && openQuantity !== 0)) {
      return { error: "Guest tranche ledger contains an invalid record." };
    }
    const positiveOrNull = (value) => {
      const parsed = Number(value);
      return value !== null && value !== undefined && value !== "" && Number.isFinite(parsed) && parsed > 0
        ? parsed : null;
    };
    const purchasedAt = Number(source.purchasedAt);
    const operationAt = Number(source.operationAt);
    const endedAt = Number(source.endedAt);
    const averagePrice = positiveOrNull(source.averagePrice);
    const marketPrice = positiveOrNull(source.marketPrice);
    const netProfit = source.netProfit === null || source.netProfit === undefined
      ? null : Number(source.netProfit);
    const value = source.value === null || source.value === undefined
      ? null : Number(source.value);
    if ((netProfit !== null && !Number.isFinite(netProfit)) ||
        (value !== null && (!Number.isFinite(value) || value < 0))) {
      return { error: "Guest tranche ledger contains an invalid financial value." };
    }
    return {
      record: {
        assignmentId,
        trancheId,
        ticker,
        name: name || ticker,
        assignedQuantity,
        openQuantity,
        averagePrice,
        netProfit,
        marketPrice,
        marketValue: marketPrice === null || openQuantity <= 0 ? null : marketPrice * openQuantity,
        operationAt: Number.isFinite(operationAt) && operationAt > 0 ? operationAt : null,
        value,
        purchasedAt: Number.isFinite(purchasedAt) && purchasedAt > 0 ? purchasedAt : null,
        assignedAt,
        updatedAt,
        endedAt: status === "active" ? null : (Number.isFinite(endedAt) && endedAt > 0 ? endedAt : updatedAt),
        status
      }
    };
  }

  mergeGuestTrancheLedger(existing, upserts, retainedAssignmentIds, updatedAt) {
    const records = new Map();
    for (const item of Array.isArray(existing?.records) ? existing.records : []) {
      if (item && typeof item.assignmentId === "string") records.set(item.assignmentId, item);
    }
    for (const item of upserts) {
      const previous = records.get(item.assignmentId);
      records.set(item.assignmentId, {
        ...previous,
        ...item,
        // Keep the first assignment timestamp. Active tranche records preserve
        // the largest observed quantity as buys are grouped; closed-trade edits
        // replace their manually assigned cash quantity exactly.
        assignedAt: previous?.assignedAt || item.assignedAt,
        assignedQuantity: String(item.trancheId || "").startsWith("closed-trade:")
          ? item.assignedQuantity
          : Math.max(Number(previous?.assignedQuantity) || 0, item.assignedQuantity),
        purchasedAt: previous?.purchasedAt ?? item.purchasedAt,
        updatedAt: Math.max(Number(previous?.updatedAt) || 0, item.updatedAt),
        ...(item.status === "active" ? { endedAt: null } : {})
      });
    }

    if (retainedAssignmentIds !== null) {
      const retained = new Set(retainedAssignmentIds);
      const active = new Set(upserts.filter((item) => item.status === "active").map((item) => item.assignmentId));
      for (const [assignmentId, item] of records.entries()) {
        if (item.status !== "active") continue;
        if (!retained.has(assignmentId)) {
          records.set(assignmentId, {
            ...item, status: "unassigned", openQuantity: 0, marketValue: null, value: null,
            endedAt: updatedAt, updatedAt
          });
        } else if (!active.has(assignmentId)) {
          records.set(assignmentId, {
            ...item, status: "closed", openQuantity: 0, marketValue: null, value: null,
            endedAt: updatedAt, updatedAt
          });
        }
      }
    }

    return {
      updatedAt,
      records: Array.from(records.values())
        .sort((a, b) => a.assignedAt - b.assignedAt || a.assignmentId.localeCompare(b.assignmentId))
    };
  }


  async ensureTenantDirectory() {
    return this.ctx.storage.transaction(async (transaction) => {
      const users = await transaction.get(AUTH_USERS_KEY);
      const accountUsers = Array.isArray(users) ? users.filter((user) =>
        user && typeof user.id === "string" && (user.role === "admin" || user.role === "guest")
      ) : [];
      let directory = await transaction.get(TENANT_DIRECTORY_KEY);
      const now = new Date().toISOString();
      let created = false;
      let changedUsers = 0;

      if (directory !== undefined && !isTenantDirectoryRecord(directory)) {
        // Never replace or silently reset a malformed ownership directory.
        return null;
      }

      if (directory === undefined) {
        directory = {
          version: 1,
          revision: 1,
          createdAt: now,
          migration: "legacy-admin-guest-v1",
          tenants: [{
            id: LEGACY_TENANT_ID,
            name: "Legacy shared workspace",
            status: "active",
            createdAt: now,
            createdBy: null,
            legacy: true
          }],
          workspaces: [{
            id: LEGACY_WORKSPACE_ID,
            tenantId: LEGACY_TENANT_ID,
            name: "Legacy workspace",
            status: "active",
            createdAt: now,
            createdBy: null,
            legacy: true
          }],
          portfolios: [{
            id: LEGACY_PORTFOLIO_ID,
            tenantId: LEGACY_TENANT_ID,
            workspaceId: LEGACY_WORKSPACE_ID,
            name: "Legacy shared portfolio",
            status: "active",
            createdAt: now,
            createdBy: null,
            legacy: true
          }],
          memberships: [],
          grants: []
        };
        created = true;
      }

      const legacyTenant = directory.tenants.find((item) => item.id === LEGACY_TENANT_ID);
      if (!legacyTenant) {
        // A directory created by a newer schema must not be silently rewritten.
        return null;
      }

      const knownUserIds = new Set(accountUsers.map((user) => user.id));
      for (const user of accountUsers) {
        let membership = directory.memberships.find((item) =>
          item.tenantId === LEGACY_TENANT_ID && item.userId === user.id
        );
        const expectedRole = user.role === "admin" ? "owner" : "guest";
        if (!membership) {
          membership = {
            tenantId: LEGACY_TENANT_ID,
            userId: user.id,
            role: expectedRole,
            status: "active",
            membershipVersion: 1,
            capabilities: [...TENANT_ROLE_CAPABILITIES[expectedRole]],
            createdAt: user.createdAt || now,
            createdBy: null,
            legacy: true
          };
          directory.memberships.push(membership);
          changedUsers += 1;
        } else if (membership.status !== "active" || membership.role !== expectedRole) {
          membership.role = expectedRole;
          membership.status = "active";
          membership.membershipVersion = Math.max(1, Number(membership.membershipVersion) || 0) + 1;
          membership.capabilities = [...TENANT_ROLE_CAPABILITIES[expectedRole]];
          membership.updatedAt = now;
          changedUsers += 1;
        }

        if (expectedRole === "guest") {
          let grant = directory.grants.find((item) =>
            item.tenantId === LEGACY_TENANT_ID &&
            item.portfolioId === LEGACY_PORTFOLIO_ID &&
            item.userId === user.id
          );
          if (!grant) {
            directory.grants.push({
              tenantId: LEGACY_TENANT_ID,
              portfolioId: LEGACY_PORTFOLIO_ID,
              userId: user.id,
              scope: "projection",
              capabilities: ["portfolio.projection.read"],
              status: "active",
              membershipVersion: membership.membershipVersion,
              createdAt: user.createdAt || now,
              createdBy: null,
              legacy: true
            });
            changedUsers += 1;
          } else if (grant.status !== "active" ||
              !Array.isArray(grant.capabilities) || grant.capabilities.length !== 1 ||
              grant.capabilities[0] !== "portfolio.projection.read") {
            grant.status = "active";
            grant.scope = "projection";
            grant.capabilities = ["portfolio.projection.read"];
            grant.membershipVersion = membership.membershipVersion;
            grant.updatedAt = now;
            changedUsers += 1;
          }
        } else {
          for (const grant of directory.grants) {
            if (grant.tenantId === LEGACY_TENANT_ID && grant.userId === user.id && grant.status === "active") {
              grant.status = "revoked";
              grant.updatedAt = now;
              changedUsers += 1;
            }
          }
        }
      }

      for (const membership of directory.memberships) {
        if (membership.tenantId === LEGACY_TENANT_ID &&
            membership.status === "active" && !knownUserIds.has(membership.userId)) {
          membership.status = "revoked";
          membership.membershipVersion = Math.max(1, Number(membership.membershipVersion) || 0) + 1;
          membership.updatedAt = now;
          changedUsers += 1;
          for (const grant of directory.grants) {
            if (grant.tenantId === LEGACY_TENANT_ID && grant.userId === membership.userId && grant.status === "active") {
              grant.status = "revoked";
              grant.updatedAt = now;
            }
          }
        }
      }

      if (created || changedUsers > 0) {
        if (!created) directory.revision += 1;
        directory.updatedAt = now;
        await transaction.put(TENANT_DIRECTORY_KEY, directory);
        await transaction.put(tenantAuditKey(), {
          version: 1,
          eventId: crypto.randomUUID(),
          type: created ? "legacy_directory_initialized" : "legacy_memberships_reconciled",
          tenantId: LEGACY_TENANT_ID,
          actorUserId: null,
          recordedAt: now,
          details: { changedAccountMemberships: changedUsers }
        });
      }
      return directory;
    });
  }

  buildTenantDirectoryView(directory, userId) {
    const memberships = directory.memberships.filter((item) =>
      item.userId === userId && item.status === "active"
    );
    const tenants = [];
    for (const membership of memberships) {
      const tenant = directory.tenants.find((item) =>
        item.id === membership.tenantId && item.status === "active"
      );
      if (!tenant) continue;
      const grants = directory.grants.filter((item) =>
        item.tenantId === tenant.id && item.userId === userId && item.status === "active"
      );
      const isOwner = membership.role === "owner";
      const visiblePortfolios = directory.portfolios.filter((portfolio) =>
        portfolio.tenantId === tenant.id && portfolio.status === "active" &&
        (isOwner || grants.some((grant) => grant.portfolioId === portfolio.id))
      );
      const visibleWorkspaceIds = new Set(visiblePortfolios.map((portfolio) => portfolio.workspaceId));
      const visibleWorkspaces = directory.workspaces.filter((workspace) =>
        workspace.tenantId === tenant.id && workspace.status === "active" &&
        (isOwner || visibleWorkspaceIds.has(workspace.id))
      );

      tenants.push({
        tenant: {
          id: tenant.id,
          name: tenant.name,
          status: tenant.status,
          createdAt: tenant.createdAt
        },
        membership: {
          role: membership.role,
          status: membership.status,
          membershipVersion: membership.membershipVersion,
          capabilities: [...(membership.capabilities || TENANT_ROLE_CAPABILITIES[membership.role] || [])]
        },
        workspaces: visibleWorkspaces.map((workspace) => ({
          id: workspace.id,
          name: workspace.name,
          status: workspace.status
        })),
        portfolios: visiblePortfolios.map((portfolio) => {
          const grant = grants.find((item) => item.portfolioId === portfolio.id);
          return {
            id: portfolio.id,
            workspaceId: portfolio.workspaceId,
            name: portfolio.name,
            status: portfolio.status,
            access: isOwner ? "owner" : grant?.scope || "portfolio",
            capabilities: isOwner
              ? [...TENANT_ROLE_CAPABILITIES.owner]
              : [...(grant?.capabilities || [])]
          };
        }),
        // Only tenant owners receive the roster, and it contains directory
        // metadata only. Financial history, credentials and session tokens
        // remain outside this response.
        memberships: isOwner ? directory.memberships
          .filter((item) => item.tenantId === tenant.id)
          .map((item) => ({
            userId: item.userId,
            role: item.role,
            status: item.status,
            membershipVersion: item.membershipVersion,
            createdAt: item.createdAt,
            portfolioIds: directory.grants
              .filter((grant) => grant.tenantId === tenant.id &&
                grant.userId === item.userId && grant.status === "active")
              .map((grant) => grant.portfolioId)
          })) : undefined
      });
    }

    return {
      version: 1,
      revision: directory.revision,
      mode: "directory-metadata-only",
      financialDataEnabled: false,
      tenants
    };
  }


  /**
   * Inventory and migrate legacy Margin Intelligence digests without returning
   * their contents to the browser. Each record is rewritten with a revision
   * compare-and-swap so a concurrent client update always wins.
   */
  async handleMarginDigestMigration(request) {
    const session = await this.resolveSession(request);
    if (!session) return jsonResponse({ error: "Authentication required." }, 401);
    if (session.user.role !== "admin") return jsonResponse({ error: "Administrator access is required." }, 403);
    if (typeof this.ctx.storage.list !== "function") {
      return jsonResponse({ error: "Digest inventory is unavailable in this storage runtime." }, 503);
    }

    const respond = (body, status = 200) => {
      const response = jsonResponse(body, status);
      response.headers.set("Cache-Control", "no-store");
      return response;
    };
    const prefix = "marginDigestRecord:";
    const validDigestKey = (value) => typeof value === "string" &&
      /^(portfolio|position:[A-Z0-9.^=-]{1,20})$/.test(value);
    const readAesGcmV2Envelope = (payload) => {
      if (typeof payload !== "string" || payload.length > 128 * 1024 ||
          !payload.startsWith("aesgcm:v2:")) return null;
      const parts = payload.slice("aesgcm:v2:".length).split(":");
      if (parts.length !== 2) return null;
      const decodeBase64 = (encoded) => {
        if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
        try {
          const decoded = atob(encoded);
          if (btoa(decoded) !== encoded) return null;
          return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
        } catch {
          return null;
        }
      };
      const nonce = decodeBase64(parts[0]);
      const ciphertext = decodeBase64(parts[1]);
      if (!nonce || nonce.byteLength !== 12 || !ciphertext || ciphertext.byteLength < 16) return null;
      return { nonce, ciphertext };
    };
    const inspect = (record, storageKey) => {
      if (!record || typeof record.payload !== "string") return "unreadable";
      let value;
      try { value = JSON.parse(record.payload); } catch { return "unreadable"; }
      if (!value || typeof value !== "object" || Array.isArray(value) ||
          !validDigestKey(value.key) || storageKey !== prefix + value.key) return "unreadable";
      if (typeof value.encryptedPayload === "string") {
        const keys = Object.keys(value).sort();
        const exactEnvelope = keys.length === 2 && keys[0] === "encryptedPayload" && keys[1] === "key";
        if (exactEnvelope && readAesGcmV2Envelope(value.encryptedPayload)) return "encryptedV2Candidate";
        if (exactEnvelope && !value.encryptedPayload.startsWith("aesgcm:v2:")) return "legacyEncrypted";
        return "unreadable";
      }
      if (typeof value.analysis === "string" && value.analysis.trim() &&
          Array.isArray(value.articles) && value.articles.length <= 20 &&
          typeof value.syncedAt === "string" && Number.isFinite(Date.parse(value.syncedAt))) {
        return "plaintext";
      }
      return "unreadable";
    };
    // Inventory only treats a v2 envelope as migrated after authenticating its GCM tag and digest identity.
    const isAuthenticatedEncryptedRecord = async (record, storageKey, encryptionKey) => {
      if (!encryptionKey || inspect(record, storageKey) !== "encryptedV2Candidate") return false;
      try {
        const envelopeRecord = JSON.parse(record.payload);
        const envelope = readAesGcmV2Envelope(envelopeRecord.encryptedPayload);
        if (!envelope) return false;
        const plaintext = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: envelope.nonce, tagLength: 128 },
          encryptionKey,
          envelope.ciphertext
        );
        const digest = JSON.parse(new TextDecoder().decode(plaintext));
        return Boolean(
          digest && typeof digest === "object" && !Array.isArray(digest) &&
          digest.key === envelopeRecord.key && validDigestKey(digest.key) &&
          typeof digest.analysis === "string" && digest.analysis.trim() &&
          Array.isArray(digest.articles) && digest.articles.length <= 20 &&
          typeof digest.syncedAt === "string" && Number.isFinite(Date.parse(digest.syncedAt))
        );
      } catch {
        // A well-formed envelope with a bad GCM tag or invalid plaintext is unreadable.
        return false;
      }
    };

    if (request.method === "GET") {
      const counts = { totalRecords: 0, plaintextRecords: 0, encryptedV2Records: 0,
        legacyEncryptedRecords: 0, unreadableRecords: 0 };
      const keyMaterial = await this.ctx.storage.get(AUTH_CLOUD_KEY_KEY);
      let decryptionKey = null;
      if (typeof keyMaterial === "string" && keyMaterial) {
        const keyDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keyMaterial));
        decryptionKey = await crypto.subtle.importKey(
          "raw", keyDigest, { name: "AES-GCM" }, false, ["decrypt"]
        );
      }
      let cursor = null;
      do {
        const page = await this.ctx.storage.list({
          prefix,
          limit: 100,
          ...(cursor ? { startAfter: cursor } : {})
        });
        if (!page || typeof page.entries !== "function" || typeof page.size !== "number") {
          return respond({ error: "Digest inventory could not be read." }, 503);
        }
        for (const [storageKey, record] of page.entries()) {
          counts.totalRecords += 1;
          const category = inspect(record, storageKey);
          if (category === "plaintext") counts.plaintextRecords += 1;
          else if (category === "encryptedV2Candidate") {
            if (await isAuthenticatedEncryptedRecord(record, storageKey, decryptionKey)) counts.encryptedV2Records += 1;
            else counts.unreadableRecords += 1;
          } else if (category === "legacyEncrypted") counts.legacyEncryptedRecords += 1;
          else counts.unreadableRecords += 1;
        }
        cursor = page.size === 100 ? [...page.keys()].at(-1) || null : null;
      } while (cursor);

      return respond({
        ...counts,
        scannedAt: new Date().toISOString(),
        migrationReady: counts.plaintextRecords === 0 &&
          counts.legacyEncryptedRecords === 0 && counts.unreadableRecords === 0
      });
    }

    if (request.method !== "POST") return respond({ error: "Method not allowed." }, 405);
    if (request.headers.get("Content-Type")?.toLowerCase().includes("application/json") !== true) {
      return respond({ error: "Digest migration requests must use application/json." }, 415);
    }
    const rawBody = await request.text();
    if (new TextEncoder().encode(rawBody).byteLength > 4096) {
      return respond({ error: "Digest migration request exceeds the 4 KB limit." }, 413);
    }
    let body;
    try { body = rawBody ? JSON.parse(rawBody) : {}; }
    catch { return respond({ error: "Invalid digest migration request." }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "limit" && key !== "cursor")) {
      return respond({ error: "Invalid digest migration request." }, 400);
    }
    const limit = body.limit === undefined ? 25 : Number(body.limit);
    const cursor = body.cursor === undefined || body.cursor === null ? null : body.cursor;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
        (cursor !== null && (typeof cursor !== "string" || !cursor.startsWith(prefix) || cursor.length > 100))) {
      return respond({ error: "Digest migration limit or cursor is invalid." }, 400);
    }

    // Read one extra key so an exactly-full final page can report completion
    // without requiring an empty follow-up request from the client.
    const page = await this.ctx.storage.list({
      prefix,
      limit: limit + 1,
      ...(cursor ? { startAfter: cursor } : {})
    });
    if (!page || typeof page.entries !== "function" || typeof page.size !== "number") {
      return respond({ error: "Digest migration batch could not be read." }, 503);
    }
    const listedEntries = [...page.entries()];
    const batchEntries = listedEntries.slice(0, limit);
    const hasMore = listedEntries.length > limit;

    const keyMaterial = await this.ctx.storage.get(AUTH_CLOUD_KEY_KEY);
    if (typeof keyMaterial !== "string" || !keyMaterial) {
      return respond({ error: "The workspace encryption key is unavailable; no digest records were changed." }, 503);
    }
    const keyDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keyMaterial));
    const encryptionKey = await crypto.subtle.importKey(
      "raw", keyDigest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]
    );
    const toBase64 = (bytes) => {
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary);
    };

    const result = { scanned: 0, migrated: 0, alreadyEncrypted: 0, unreadable: 0, conflicts: 0 };
    let lastKey = null;
    for (const [storageKey, listedRecord] of batchEntries) {
      lastKey = storageKey;
      result.scanned += 1;
      const category = inspect(listedRecord, storageKey);
      if (category === "encryptedV2Candidate") {
        if (await isAuthenticatedEncryptedRecord(listedRecord, storageKey, encryptionKey)) {
          result.alreadyEncrypted += 1;
        } else {
          result.unreadable += 1;
        }
        continue;
      }
      if (category !== "plaintext") {
        result.unreadable += 1;
        continue;
      }

      const digest = JSON.parse(listedRecord.payload);
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce, tagLength: 128 },
        encryptionKey,
        new TextEncoder().encode(listedRecord.payload)
      );
      const envelope = {
        key: digest.key,
        encryptedPayload: "aesgcm:v2:" + toBase64(nonce) + ":" +
          toBase64(new Uint8Array(ciphertext))
      };
      const migrated = await this.ctx.storage.transaction(async (transaction) => {
        const current = await transaction.get(storageKey);
        if (!current || current.revision !== listedRecord.revision ||
            current.payload !== listedRecord.payload) return "conflict";
        if (inspect(current, storageKey) !== "plaintext") return "encrypted";
        await transaction.put(storageKey, {
          payload: JSON.stringify(envelope),
          revision: current.revision + 1
        });
        return "migrated";
      });
      if (migrated === "migrated") result.migrated += 1;
      else if (migrated === "encrypted") result.alreadyEncrypted += 1;
      else result.conflicts += 1;
    }

    return respond({
      ...result,
      nextCursor: hasMore ? lastKey : null,
      done: !hasMore
    });
  }

  async handleTenantKeyProvision(session, tenantId) {
    const pointerKey = TENANT_KEY_ACTIVE_PREFIX + tenantId;
    const recordKey = TENANT_KEY_RECORD_PREFIX + tenantId + ":1";
    const pendingKey = TENANT_KEY_PROVISIONING_PREFIX + tenantId;
    const reservation = await this.ctx.storage.transaction(async (transaction) => {
      const directory = await transaction.get(TENANT_DIRECTORY_KEY);
      if (!isTenantDirectoryRecord(directory)) {
        return { error: "Tenant directory is unavailable or requires recovery.", status: 503 };
      }
      const tenant = directory.tenants.find((item) => item.id === tenantId && item.status === "active");
      const owner = directory.memberships.find((item) =>
        item.tenantId === tenantId && item.userId === session.user.id &&
        item.status === "active" && item.role === "owner" &&
        item.capabilities?.includes("tenant.members.manage")
      );
      if (!tenant || !owner) {
        return { error: "Tenant not found or key administration is not permitted.", status: 404 };
      }
      const pointer = await transaction.get(pointerKey);
      if (pointer !== undefined) {
        const record = await transaction.get(
          TENANT_KEY_RECORD_PREFIX + tenantId + ":" + pointer?.keyVersion
        );
        if (!pointer || pointer.version !== 1 || pointer.status !== "active" ||
            pointer.tenantId !== tenantId || !/^[0-9a-f-]{36}$/i.test(pointer.keyId || "") ||
            !Number.isSafeInteger(pointer.keyVersion) || pointer.keyVersion < 1 ||
            !isTenantKeyRecordValid(record, tenantId) ||
            record.keyId !== pointer.keyId || record.keyVersion !== pointer.keyVersion ||
            pointer.kmsKeyArn !== record.kmsKeyArn) {
          return { error: "Tenant key metadata requires recovery; no changes were made.", status: 503 };
        }
        return { existing: pointer };
      }
      const pending = await transaction.get(pendingKey);
      if (pending !== undefined) {
        if (!pending || pending.version !== 1 ||
            typeof pending.operationId !== "string" || !Number.isFinite(pending.createdAt)) {
          return { error: "Tenant key provisioning state requires recovery.", status: 503 };
        }
        if (Date.now() - pending.createdAt < TENANT_KEY_PROVISIONING_STALE_MS) {
          return { error: "Tenant key provisioning is already in progress.", status: 409 };
        }
      }
      const operationId = crypto.randomUUID();
      await transaction.put(pendingKey, { version: 1, operationId, createdAt: Date.now() });
      return { operationId };
    });
    if (reservation.error) return jsonResponse({ error: reservation.error }, reservation.status);
    if (reservation.existing) {
      return jsonResponse({
        success: true,
        key: {
          provider: "aws-kms", custody: "managed", encryptionMode: "server-mediated",
          status: "active", keyId: reservation.existing.keyId,
          keyVersion: reservation.existing.keyVersion
        },
        financialDataEnabled: false,
        alreadyProvisioned: true
      });
    }

    let configured = false;
    try {
      configured = isTenantKmsConfigured(this.env);
    } catch {
      await this.ctx.storage.transaction(async (transaction) => {
        const pending = await transaction.get(pendingKey);
        if (pending?.operationId === reservation.operationId) await transaction.delete(pendingKey);
      });
      return jsonResponse({ error: "Managed tenant key custody is not configured correctly." }, 503);
    }
    if (!configured) {
      await this.ctx.storage.transaction(async (transaction) => {
        const pending = await transaction.get(pendingKey);
        if (pending?.operationId === reservation.operationId) await transaction.delete(pendingKey);
      });
      return jsonResponse({ error: "Managed tenant key custody is not configured." }, 503);
    }

    let keyRecord;
    try {
      keyRecord = await createTenantKeyRecord(this.env, tenantId);
    } catch {
      await this.ctx.storage.transaction(async (transaction) => {
        const pending = await transaction.get(pendingKey);
        if (pending?.operationId === reservation.operationId) await transaction.delete(pendingKey);
      });
      return jsonResponse({ error: "Tenant key provisioning failed; existing data was not changed." }, 503);
    }

    const committed = await this.ctx.storage.transaction(async (transaction) => {
      const directory = await transaction.get(TENANT_DIRECTORY_KEY);
      const pending = await transaction.get(pendingKey);
      if (!isTenantDirectoryRecord(directory)) {
        if (pending?.operationId === reservation.operationId) await transaction.delete(pendingKey);
        return { error: "Tenant directory is unavailable or requires recovery.", status: 503 };
      }
      const tenant = directory.tenants.find((item) => item.id === tenantId && item.status === "active");
      const owner = directory.memberships.find((item) =>
        item.tenantId === tenantId && item.userId === session.user.id &&
        item.status === "active" && item.role === "owner" &&
        item.capabilities?.includes("tenant.members.manage")
      );
      if (!tenant || !owner) {
        if (pending?.operationId === reservation.operationId) await transaction.delete(pendingKey);
        return { error: "Tenant not found or key administration is not permitted.", status: 404 };
      }
      if (pending?.operationId !== reservation.operationId) {
        return { error: "Tenant key provisioning changed; refresh and retry.", status: 409 };
      }
      const pointer = await transaction.get(pointerKey);
      if (pointer !== undefined) {
        if (!pointer || pointer.version !== 1 || pointer.status !== "active" ||
            pointer.tenantId !== tenantId || !/^[0-9a-f-]{36}$/i.test(pointer.keyId || "") ||
            !Number.isSafeInteger(pointer.keyVersion) || pointer.keyVersion < 1) {
          return { error: "Tenant key metadata requires recovery; no changes were made.", status: 503 };
        }
        await transaction.delete(pendingKey);
        return { pointer, alreadyProvisioned: true };
      }
      if (await transaction.get(recordKey) !== undefined) {
        return { error: "Tenant key metadata exists without an active pointer; recovery is required.", status: 503 };
      }
      await transaction.put(recordKey, keyRecord);
      const activePointer = {
        version: 1, tenantId, keyId: keyRecord.keyId, keyVersion: keyRecord.keyVersion,
        kmsKeyArn: keyRecord.kmsKeyArn, status: "active", updatedAt: keyRecord.createdAt
      };
      await transaction.put(pointerKey, activePointer);
      await transaction.delete(pendingKey);
      await transaction.put(tenantAuditKey(), {
        version: 1, eventId: crypto.randomUUID(), type: "tenant_key_provisioned",
        provider: "aws-kms", tenantId, keyId: keyRecord.keyId,
        keyVersion: keyRecord.keyVersion, actorUserId: session.user.id,
        recordedAt: keyRecord.createdAt
      });
      return { pointer: activePointer, alreadyProvisioned: false };
    });
    if (committed.error) {
      await this.ctx.storage.transaction(async (transaction) => {
        const pending = await transaction.get(pendingKey);
        if (pending?.operationId === reservation.operationId) await transaction.delete(pendingKey);
      });
      return jsonResponse({ error: committed.error }, committed.status);
    }
    if (!committed.alreadyProvisioned) await this.scheduleStorageMaintenance(Date.now() + 1_000);
    return jsonResponse({
      success: true,
      key: {
        provider: "aws-kms", custody: "managed", encryptionMode: "server-mediated",
        status: "active", keyId: committed.pointer.keyId,
        keyVersion: committed.pointer.keyVersion
      },
      financialDataEnabled: false,
      alreadyProvisioned: Boolean(committed.alreadyProvisioned)
    }, committed.alreadyProvisioned ? 200 : 201);
  }

  async handleTenantKeyRecord(session, tenantId, workspaceId, portfolioId, directory) {
    const directoryView = this.buildTenantDirectoryView(directory, session.user.id);
    const tenantView = directoryView?.tenants?.find((item) => item?.tenant?.id === tenantId);
    const portfolio = tenantView?.portfolios?.find((item) => item?.id === portfolioId && item?.workspaceId === workspaceId);
    if (!portfolio || !Array.isArray(portfolio.capabilities) || !portfolio.capabilities.includes("portfolio.read")) {
      return jsonResponse({ error: "Tenant portfolio access denied." }, 404);
    }
    const pointer = await this.ctx.storage.get(TENANT_KEY_ACTIVE_PREFIX + tenantId);
    if (!pointer || pointer.version !== 1 || pointer.status !== "active" || pointer.tenantId !== tenantId ||
        !/^[0-9a-f-]{36}$/i.test(pointer.keyId || "") || !Number.isSafeInteger(pointer.keyVersion) || pointer.keyVersion < 1) {
      return jsonResponse({ error: "Tenant encryption key is unavailable or requires recovery." }, 503);
    }
    const keyRecord = await this.ctx.storage.get(TENANT_KEY_RECORD_PREFIX + tenantId + ":" + pointer.keyVersion);
    if (!isTenantKeyRecordValid(keyRecord, tenantId) || keyRecord.keyId !== pointer.keyId ||
        keyRecord.keyVersion !== pointer.keyVersion || keyRecord.kmsKeyArn !== pointer.kmsKeyArn) {
      return jsonResponse({ error: "Tenant encryption key is unavailable or requires recovery." }, 503);
    }
    return jsonResponse({ keyRecord });
  }

  async handleTenantDirectory(request) {
    const session = await this.resolveSession(request);
    if (!session) return jsonResponse({ error: "Authentication required." }, 401);

    if (!["GET", "POST"].includes(request.method)) {
      return new Response(JSON.stringify({ error: "Tenant directory routes only support GET and POST." }), {
        status: 405,
        headers: { ...CORS_HEADERS, "Allow": "GET, POST", "Cache-Control": "no-store" }
      });
    }

    const directory = await this.ensureTenantDirectory();
    if (!directory) return jsonResponse({ error: "Tenant directory is unavailable or requires recovery." }, 503);

    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === "GET") {
      const keyRecordRoute = pathname.match(/^\/api\/tenants\/([A-Za-z0-9_-]{8,80})\/workspaces\/([A-Za-z0-9_-]{8,80})\/portfolios\/([A-Za-z0-9_-]{8,80})\/key-record-internal$/);
      if (keyRecordRoute) return this.handleTenantKeyRecord(session, keyRecordRoute[1], keyRecordRoute[2], keyRecordRoute[3], directory);
      if (pathname !== "/api/tenants") return jsonResponse({ error: "Not found." }, 404);
      return new Response(JSON.stringify(this.buildTenantDirectoryView(directory, session.user.id)), {
        status: 200,
        headers: { ...CORS_HEADERS, "Cache-Control": "no-store" }
      });
    }

    if (request.headers.get("Content-Type")?.toLowerCase().includes("application/json") !== true) {
      return jsonResponse({ error: "Tenant directory writes must use application/json." }, 415);
    }
    const rawBody = await request.text();
    if (new TextEncoder().encode(rawBody).byteLength > TENANT_DIRECTORY_MAX_BODY_BYTES) {
      return jsonResponse({ error: "Tenant directory request exceeds the 16 KB limit." }, 413);
    }
    let body;
    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      return jsonResponse({ error: "A valid JSON request body is required." }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "A valid JSON request body is required." }, 400);
    }

    const keyProvisionRoute = pathname.match(/^\/api\/tenants\/([A-Za-z0-9_-]{8,80})\/key\/provision$/);
    if (keyProvisionRoute) {
      if (Object.keys(body).length !== 0) {
        return jsonResponse({ error: "Key provisioning does not accept request fields." }, 400);
      }
      return this.handleTenantKeyProvision(session, keyProvisionRoute[1]);
    }

    if (pathname === "/api/tenants") {
      if (session.user.role !== "admin") {
        return jsonResponse({ error: "Administrator access is required to provision a tenant." }, 403);
      }
      const allowedKeys = new Set(["name", "workspaceName", "portfolioName"]);
      if (Object.keys(body).some((key) => !allowedKeys.has(key))) {
        return jsonResponse({ error: "Tenant creation accepts only name, workspaceName, and portfolioName." }, 400);
      }
      const name = normalizeTenantDisplayName(body.name);
      const workspaceName = normalizeTenantDisplayName(body.workspaceName, "Main workspace");
      const portfolioName = normalizeTenantDisplayName(body.portfolioName, "Main portfolio");
      if (!name || !workspaceName || !portfolioName) {
        return jsonResponse({ error: "Tenant, workspace, and portfolio names must contain 2–80 characters." }, 400);
      }

      const tenantId = crypto.randomUUID();
      const workspaceId = crypto.randomUUID();
      const portfolioId = crypto.randomUUID();
      const now = new Date().toISOString();
      const result = await this.ctx.storage.transaction(async (transaction) => {
        const current = await transaction.get(TENANT_DIRECTORY_KEY);
        if (!isTenantDirectoryRecord(current)) return { error: "Tenant directory is unavailable.", status: 503 };
        if (current.revision !== directory.revision) return { error: "Tenant directory changed. Refresh and retry.", status: 409 };
        if (current.tenants.length >= TENANT_DIRECTORY_MAX_TENANTS ||
            current.workspaces.length >= TENANT_DIRECTORY_MAX_WORKSPACES ||
            current.portfolios.length >= TENANT_DIRECTORY_MAX_PORTFOLIOS ||
            current.memberships.length >= TENANT_DIRECTORY_MAX_MEMBERSHIPS) {
          return { error: "Tenant directory capacity has been reached.", status: 409 };
        }
        const tenant = {
          id: tenantId, name, status: "active", createdAt: now,
          createdBy: session.user.id, legacy: false
        };
        const workspace = {
          id: workspaceId, tenantId, name: workspaceName, status: "active",
          createdAt: now, createdBy: session.user.id, legacy: false
        };
        const portfolio = {
          id: portfolioId, tenantId, workspaceId, name: portfolioName, status: "active",
          createdAt: now, createdBy: session.user.id, legacy: false
        };
        const membership = {
          tenantId, userId: session.user.id, role: "owner", status: "active",
          membershipVersion: 1, capabilities: [...TENANT_ROLE_CAPABILITIES.owner],
          createdAt: now, createdBy: session.user.id
        };
        current.tenants.push(tenant);
        current.workspaces.push(workspace);
        current.portfolios.push(portfolio);
        current.memberships.push(membership);
        current.revision += 1;
        current.updatedAt = now;
        await transaction.put(TENANT_DIRECTORY_KEY, current);
        await transaction.put(tenantAuditKey(), {
          version: 1, eventId: crypto.randomUUID(), type: "tenant_created",
          tenantId, workspaceId, portfolioId, actorUserId: session.user.id,
          recordedAt: now
        });
        return { tenant, workspace, portfolio, revision: current.revision };
      });
      if (result.error) return jsonResponse({ error: result.error }, result.status);
      await this.scheduleStorageMaintenance(Date.now() + 1_000);
      return jsonResponse({
        success: true,
        revision: result.revision,
        financialDataEnabled: false,
        tenant: result.tenant,
        workspace: result.workspace,
        portfolio: result.portfolio,
        membership: { role: "owner", capabilities: [...TENANT_ROLE_CAPABILITIES.owner] }
      }, 201);
    }

    const route = pathname.match(/^\/api\/tenants\/([A-Za-z0-9_-]{8,80})\/memberships(?:\/(revoke))?$/);
    if (!route) return jsonResponse({ error: "Not found." }, 404);
    const tenantId = route[1];
    const isRevoke = route[2] === "revoke";
    const allowedKeys = isRevoke
      ? new Set(["userId"])
      : new Set(["userId", "role", "portfolioIds"]);
    if (Object.keys(body).some((key) => !allowedKeys.has(key))) {
      return jsonResponse({ error: "Membership requests contain unsupported fields." }, 400);
    }

    const actorMembership = directory.memberships.find((item) =>
      item.tenantId === tenantId && item.userId === session.user.id &&
      item.status === "active" && item.role === "owner" &&
      item.capabilities?.includes("tenant.members.manage")
    );
    if (!actorMembership) return jsonResponse({ error: "Tenant not found or membership management is not permitted." }, 404);

    if (typeof body.userId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.userId) ||
        body.userId === session.user.id) {
      return jsonResponse({ error: "A different valid userId is required." }, 400);
    }

    const now = new Date().toISOString();
    const result = await this.ctx.storage.transaction(async (transaction) => {
      const current = await transaction.get(TENANT_DIRECTORY_KEY);
      if (!isTenantDirectoryRecord(current)) return { error: "Tenant directory is unavailable.", status: 503 };
      if (current.revision !== directory.revision) return { error: "Tenant directory changed. Refresh and retry.", status: 409 };
      const existing = current.memberships.find((item) =>
        item.tenantId === tenantId && item.userId === body.userId
      );

      if (isRevoke) {
        if (!existing || existing.status !== "active") return { error: "Membership not found.", status: 404 };
        if (existing.role === "owner") return { error: "Owner transfer is a separate, gated operation.", status: 409 };
        existing.status = "revoked";
        existing.membershipVersion = Math.max(1, Number(existing.membershipVersion) || 0) + 1;
        existing.updatedAt = now;
        for (const grant of current.grants) {
          if (grant.tenantId === tenantId && grant.userId === body.userId && grant.status === "active") {
            grant.status = "revoked";
            grant.updatedAt = now;
          }
        }
        current.revision += 1;
        current.updatedAt = now;
        await transaction.put(TENANT_DIRECTORY_KEY, current);
        await transaction.put(tenantAuditKey(), {
          version: 1, eventId: crypto.randomUUID(), type: "tenant_membership_revoked",
          tenantId, targetUserId: body.userId, actorUserId: session.user.id,
          recordedAt: now, membershipVersion: existing.membershipVersion
        });
        return { success: true, revision: current.revision, membershipVersion: existing.membershipVersion };
      }

      if (!["manager", "investor", "guest"].includes(body.role)) {
        return { error: "Membership role must be manager, investor, or guest. Owner assignment is not supported here.", status: 400 };
      }
      if (!Array.isArray(body.portfolioIds) || body.portfolioIds.length < 1 ||
          body.portfolioIds.length > 50 ||
          body.portfolioIds.some((id) => typeof id !== "string") ||
          new Set(body.portfolioIds).size !== body.portfolioIds.length) {
        return { error: "Provide 1–50 unique portfolioIds.", status: 400 };
      }
      if (body.role === "guest" && body.portfolioIds.length !== 1) {
        return { error: "Guest membership must be scoped to exactly one portfolio projection.", status: 400 };
      }
      const users = await transaction.get(AUTH_USERS_KEY) || [];
      if (!Array.isArray(users) || !users.some((user) => user.id === body.userId)) {
        return { error: "Target user not found.", status: 404 };
      }
      const tenant = current.tenants.find((item) => item.id === tenantId && item.status === "active");
      if (!tenant) return { error: "Tenant not found.", status: 404 };
      const portfolios = body.portfolioIds.map((id) => current.portfolios.find((portfolio) =>
        portfolio.id === id && portfolio.tenantId === tenantId && portfolio.status === "active"
      ));
      if (portfolios.some((portfolio) => !portfolio)) {
        return { error: "One or more portfolios are outside this tenant or unavailable.", status: 404 };
      }
      if (existing?.status === "active" && existing.role === "owner") {
        return { error: "An owner cannot be replaced by a scoped membership.", status: 409 };
      }

      const membershipVersion = Math.max(0, Number(existing?.membershipVersion) || 0) + 1;
      const capabilities = [...TENANT_ROLE_CAPABILITIES[body.role]];
      const membership = {
        tenantId, userId: body.userId, role: body.role, status: "active",
        membershipVersion, capabilities,
        createdAt: existing?.createdAt || now, createdBy: existing?.createdBy || session.user.id,
        updatedAt: now
      };
      if (existing) Object.assign(existing, membership);
      else current.memberships.push(membership);

      for (const grant of current.grants) {
        if (grant.tenantId === tenantId && grant.userId === body.userId && grant.status === "active") {
          grant.status = "revoked";
          grant.updatedAt = now;
        }
      }
      for (const portfolio of portfolios) {
        current.grants.push({
          tenantId, portfolioId: portfolio.id, userId: body.userId,
          scope: body.role === "guest" ? "projection" : "portfolio",
          capabilities: body.role === "guest" ? ["portfolio.projection.read"] : capabilities.filter((capability) => capability.startsWith("portfolio.")),
          status: "active", membershipVersion,
          createdAt: now, createdBy: session.user.id
        });
      }
      if (current.grants.length > TENANT_DIRECTORY_MAX_GRANTS ||
          current.memberships.length > TENANT_DIRECTORY_MAX_MEMBERSHIPS) {
        return { error: "Tenant directory capacity has been reached.", status: 409 };
      }
      current.revision += 1;
      current.updatedAt = now;
      await transaction.put(TENANT_DIRECTORY_KEY, current);
      await transaction.put(tenantAuditKey(), {
        version: 1, eventId: crypto.randomUUID(), type: "tenant_membership_granted",
        tenantId, targetUserId: body.userId, role: body.role,
        portfolioIds: [...body.portfolioIds], actorUserId: session.user.id,
        recordedAt: now, membershipVersion
      });
      return {
        success: true, revision: current.revision,
        membership: { userId: body.userId, role: body.role, status: "active", membershipVersion, capabilities }
      };
    });
    if (result.error) return jsonResponse({ error: result.error }, result.status);
    await this.scheduleStorageMaintenance(Date.now() + 1_000);
    return jsonResponse(result);
  }

  async handleGuestPortfolio(request) {
    const session = await this.resolveSession(request);
    if (!session) return authJson({ error: "Authentication required." }, 401);

    if (request.method === "GET") {
      if (session.user.role !== "guest") return authJson({ error: "Guest account required." }, 403);
      const record = await this.ctx.storage.get("guest-portfolio:" + session.user.id);
      const revision = Number.isSafeInteger(record?.revision) ? record.revision : 0;
      let snapshot = { updatedAt: 0, tranches: [] };
      let ledger = { updatedAt: 0, records: [] };
      try {
        if (record?.encryptedSnapshot) snapshot = await this.decryptGuestProjection(record.encryptedSnapshot);
        if (record?.encryptedLedger) {
          const decryptedLedger = await this.decryptGuestPayload(record.encryptedLedger);
          if (!Array.isArray(decryptedLedger.records)) throw new Error("Invalid guest tranche ledger.");
          ledger = { updatedAt: Number(decryptedLedger.updatedAt) || 0, records: decryptedLedger.records };
        }
      } catch {
        return authJson({ error: "Guest portfolio data could not be decrypted." }, 500);
      }
      return new Response(JSON.stringify({
        snapshot,
        ledger: ledger.records,
        ledgerUpdatedAt: ledger.updatedAt,
        revision
      }), {
        status: 200,
        headers: { ...CORS_HEADERS, "Cache-Control": "no-store", ETag: `"${revision}"` }
      });
    }

    if (request.method !== "POST" || session.user.role !== "admin") {
      return authJson({ error: "Administrator role required." }, 403);
    }

    const rawBody = await request.text();
    if (new TextEncoder().encode(rawBody).byteLength > 512 * 1024) {
      return authJson({ error: "Guest portfolio update exceeds the 512 KB limit." }, 413);
    }
    let body;
    try { body = JSON.parse(rawBody); } catch { return authJson({ error: "Invalid guest portfolio JSON." }, 400); }

    const items = Array.isArray(body?.snapshots)
      ? body.snapshots
      : (body?.guestId && body?.snapshot ? [{ ...body, snapshots: undefined }] : null);
    if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
      return authJson({ error: "A guest portfolio batch must contain between 1 and 100 snapshots." }, 400);
    }

    const existingGuests = new Set(
      (await this.getAuthUsers()).filter((user) => user.role === "guest").map((user) => user.id)
    );
    const seenGuestIds = new Set();
    const prepared = [];
    for (const item of items) {
      const guestId = typeof item?.guestId === "string" ? item.guestId.trim() : "";
      if (!guestId || seenGuestIds.has(guestId)) {
        return authJson({ error: "Guest portfolio batch contains a missing or duplicate guest ID." }, 400);
      }
      if (!existingGuests.has(guestId)) {
        return authJson({ error: "Target guest account does not exist." }, 404);
      }
      seenGuestIds.add(guestId);

      const normalizedSnapshot = this.normalizeGuestPortfolioSnapshot(item.snapshot);
      if (normalizedSnapshot.error) return authJson({ error: normalizedSnapshot.error }, 400);

      const hasLedgerUpserts = item.ledgerUpserts !== undefined;
      const hasRetainedIds = item.retainedAssignmentIds !== undefined;
      if (hasLedgerUpserts && !Array.isArray(item.ledgerUpserts)) {
        return authJson({ error: "Guest tranche ledger updates must be an array." }, 400);
      }
      if (hasRetainedIds && !Array.isArray(item.retainedAssignmentIds)) {
        return authJson({ error: "Retained guest assignment IDs must be an array." }, 400);
      }
      const rawUpserts = hasLedgerUpserts ? item.ledgerUpserts : [];
      const rawRetainedIds = hasRetainedIds ? item.retainedAssignmentIds : [];
      if (rawUpserts.length > 500 || rawRetainedIds.length > 5000) {
        return authJson({ error: "Guest tranche ledger update exceeds its record limit." }, 413);
      }

      const ledgerUpserts = [];
      const seenAssignmentIds = new Set();
      for (const rawRecord of rawUpserts) {
        const normalized = this.normalizeGuestTrancheLedgerRecord(rawRecord);
        if (normalized.error) return authJson({ error: normalized.error }, 400);
        const assignmentId = normalized.record.assignmentId;
        if (seenAssignmentIds.has(assignmentId)) {
          return authJson({ error: "Guest tranche ledger contains a duplicate assignment ID." }, 400);
        }
        seenAssignmentIds.add(assignmentId);
        ledgerUpserts.push(normalized.record);
      }

      const retainedAssignmentIds = hasRetainedIds ? [] : null;
      if (hasRetainedIds) {
        const seenRetainedIds = new Set();
        for (const value of rawRetainedIds) {
          const id = typeof value === "string" ? value.trim() : "";
          if (!id || id.length > 240 || seenRetainedIds.has(id)) {
            return authJson({ error: "Retained guest assignment IDs must be unique non-empty strings." }, 400);
          }
          seenRetainedIds.add(id);
          retainedAssignmentIds.push(id);
        }
      }

      const key = "guest-portfolio:" + guestId;
      const previous = await this.ctx.storage.get(key);
      const previousRevision = Number.isSafeInteger(previous?.revision) ? previous.revision : 0;
      let encryptedLedger;
      if (hasLedgerUpserts || hasRetainedIds) {
        let existingLedger = { updatedAt: 0, records: [] };
        if (previous?.encryptedLedger) {
          try {
            existingLedger = await this.decryptGuestPayload(previous.encryptedLedger);
            if (!Array.isArray(existingLedger.records)) throw new Error("Invalid guest tranche ledger.");
          } catch {
            return authJson({ error: "Existing guest tranche ledger could not be decrypted." }, 500);
          }
        }
        const updatedAt = Number(normalizedSnapshot.snapshot.updatedAt) || Date.now();
        const mergedLedger = this.mergeGuestTrancheLedger(
          existingLedger, ledgerUpserts, retainedAssignmentIds, updatedAt
        );
        if (mergedLedger.records.length > 5000) {
          return authJson({ error: "Guest tranche history exceeds the 5,000-record limit." }, 413);
        }
        try {
          encryptedLedger = await this.encryptGuestPayload(mergedLedger);
        } catch {
          return authJson({ error: "Guest tranche ledger could not be encrypted." }, 500);
        }
      }

      let encryptedSnapshot;
      try {
        encryptedSnapshot = await this.encryptGuestProjection(normalizedSnapshot.snapshot);
      } catch {
        return authJson({ error: "Guest portfolio snapshot could not be encrypted." }, 500);
      }
      prepared.push({
        guestId, key, previousRevision, encryptedSnapshot,
        ...(encryptedLedger ? { encryptedLedger } : {})
      });
    }

    // Re-check roles and revisions in the same transaction as the writes. A user
    // who was deleted/changed, or a concurrent publisher, cannot silently win.
    const result = await this.ctx.storage.transaction(async (transaction) => {
      const users = await transaction.get(AUTH_USERS_KEY) || [];
      const stillGuests = new Set(users.filter((user) => user.role === "guest").map((user) => user.id));
      if (prepared.some((item) => !stillGuests.has(item.guestId))) {
        return { error: "A target guest account changed while the update was being prepared.", status: 409 };
      }
      const currentRecords = [];
      for (const item of prepared) {
        const current = await transaction.get(item.key);
        const revision = Number.isSafeInteger(current?.revision) ? current.revision : 0;
        if (revision !== item.previousRevision) {
          return { error: "Guest portfolio changed while the update was being prepared. Refresh and retry.", status: 409 };
        }
        currentRecords.push({ item, current, revision });
      }
      const revisions = {};
      for (const { item, current, revision } of currentRecords) {
        const nextRevision = revision + 1;
        await transaction.put(item.key, {
          encryptedSnapshot: item.encryptedSnapshot,
          ...(item.encryptedLedger ? { encryptedLedger: item.encryptedLedger } :
            current?.encryptedLedger ? { encryptedLedger: current.encryptedLedger } : {}),
          revision: nextRevision
        });
        revisions[item.guestId] = nextRevision;
      }
      return { revisions };
    });
    if (result.error) return authJson({ error: result.error }, result.status || 409);
    const responseHeaders = { ...CORS_HEADERS, "Cache-Control": "no-store" };
    if (prepared.length === 1) {
      responseHeaders.ETag = `"${result.revisions[prepared[0].guestId]}"`;
    }
    return new Response(JSON.stringify({ success: true, revisions: result.revisions }), {
      status: 200,
      headers: responseHeaders
    });
  }


  async handleHistoricalFxCacheRequest(request) {
    if (request.method !== "POST") return authJson({ error: "Method not allowed." }, 405);
    if (request.headers.get("Content-Type")?.toLowerCase().includes("application/json") !== true) {
      return authJson({ error: "Historical FX cache requests must use application/json." }, 415);
    }
    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (Number.isFinite(contentLength) && contentLength > 64 * 1024) {
      return authJson({ error: "Historical FX cache request is too large." }, 413);
    }
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        !/^[a-f0-9]{64}$/.test(body.key || "")) {
      return authJson({ error: "Invalid historical FX cache request." }, 400);
    }

    const cacheStorageKey = HISTORICAL_FX_CACHE_PREFIX + body.key;
    if (body.mode === "prepare") {
      const result = await this.ctx.storage.transaction(async (transaction) => {
        const now = Date.now();
        const cached = await transaction.get(cacheStorageKey);
        if (cached && Number.isSafeInteger(cached.expiresAt) && cached.expiresAt > now &&
            cached.value && typeof cached.value === "object" && !Array.isArray(cached.value)) {
          return { status: "cached", value: cached.value };
        }
        if (cached) await transaction.delete(cacheStorageKey);

        const storedTimes = await transaction.get(HISTORICAL_FX_RATE_TIMES_KEY);
        const requestTimes = Array.isArray(storedTimes)
          ? storedTimes.filter((value) =>
              Number.isSafeInteger(value) && value > now - HISTORICAL_FX_RATE_LIMIT_WINDOW_MS && value <= now
            )
          : [];
        if (requestTimes.length >= HISTORICAL_FX_RATE_LIMIT_MAX_REQUESTS) {
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((requestTimes[0] + HISTORICAL_FX_RATE_LIMIT_WINDOW_MS - now) / 1000)
          );
          await transaction.put(HISTORICAL_FX_RATE_TIMES_KEY, requestTimes);
          return { status: "limited", retryAfterSeconds };
        }

        requestTimes.push(now);
        await transaction.put(HISTORICAL_FX_RATE_TIMES_KEY, requestTimes);
        return { status: "reserved" };
      });
      return authJson(result);
    }

    if (body.mode === "store") {
      if (!body.value || typeof body.value !== "object" || Array.isArray(body.value)) {
        return authJson({ error: "Invalid historical FX cache value." }, 400);
      }
      const serialized = JSON.stringify(body.value);
      if (serialized.length > 32 * 1024 || body.value.provider !== "TRADENET" ||
          !Number.isSafeInteger(body.value.receivedAt) || !Array.isArray(body.value.rates) ||
          body.value.rates.length > 20) {
        return authJson({ error: "Historical FX cache value exceeds its schema or size limit." }, 400);
      }
      const ttlMs = body.ttlMs;
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 60_000 || ttlMs > 3_600_000) {
        return authJson({ error: "Invalid historical FX cache lifetime." }, 400);
      }
      await this.ctx.storage.transaction(async (transaction) => {
        const now = Date.now();
        const expiresAt = now + ttlMs;
        await transaction.put(cacheStorageKey, { value: body.value, expiresAt });
        const storedIndex = await transaction.get(HISTORICAL_FX_CACHE_INDEX_KEY);
        const activeIndex = [];
        if (Array.isArray(storedIndex)) {
          for (const entry of storedIndex) {
            if (!entry || typeof entry.key !== "string" ||
                !Number.isSafeInteger(entry.expiresAt)) continue;
            if (entry.expiresAt <= now || entry.key === body.key) {
              await transaction.delete(HISTORICAL_FX_CACHE_PREFIX + entry.key);
            } else {
              activeIndex.push(entry);
            }
          }
        }
        while (activeIndex.length >= HISTORICAL_FX_CACHE_MAX_ENTRIES) {
          const removed = activeIndex.shift();
          if (removed?.key) await transaction.delete(HISTORICAL_FX_CACHE_PREFIX + removed.key);
        }
        activeIndex.push({ key: body.key, expiresAt });
        await transaction.put(HISTORICAL_FX_CACHE_INDEX_KEY, activeIndex);
      });
      return authJson({ ok: true });
    }

    return authJson({ error: "Unsupported historical FX cache operation." }, 400);
  }

  async fetch(request) {
    const requestUrl = new URL(request.url);
    if (requestUrl.pathname.startsWith("/internal/")) {
      const authorized = await this.authorizeInternalRequest(request);
      if (!authorized) return jsonResponse({ error: "Internal request authorization is invalid or expired." }, 401);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const adminProtectedPaths = new Set(["/api/state", "/api/history", "/api/margin-digest"]);
    if (adminProtectedPaths.has(requestUrl.pathname)) {
      const session = await this.resolveSession(request);
      if (!session) return jsonResponse({ error: "Authentication required." }, 401);
      if (session.user.role !== "admin") return jsonResponse({ error: "Administrator access is required." }, 403);
    }

    const cloudRecordMetadataRead = request.method === "HEAD" &&
      (requestUrl.pathname === "/api/state" || requestUrl.pathname === "/api/history");
    if (request.method !== "GET" && request.method !== "POST" && !cloudRecordMetadataRead) {
      return jsonResponse({ error: "Method not allowed." }, 405);
    }
    if (requestUrl.pathname === "/internal/historical-fx-cache") {
      return this.handleHistoricalFxCacheRequest(request);
    }
    if (requestUrl.pathname === "/internal/freedom-quote-stream-ticket") {
      return this.handleFreedomQuoteStreamTicketRequest(request);
    }
    if (requestUrl.pathname === "/internal/freedom-quote-stream-socket") {
      return this.handleFreedomQuoteStreamSocketRequest(request);
    }
    if (requestUrl.pathname === "/internal/freedom-account-stream-ticket") {
      return this.handleFreedomAccountStreamTicketRequest(request);
    }
    if (requestUrl.pathname === "/internal/freedom-account-stream-socket") {
      return this.handleFreedomAccountStreamSocketRequest(request);
    }
    if (requestUrl.pathname === "/internal/freedom-market-depth-stream-ticket") {
      return this.handleFreedomMarketDepthStreamTicketRequest(request);
    }
    if (requestUrl.pathname === "/internal/freedom-market-depth-stream-socket") {
      return this.handleFreedomMarketDepthStreamSocketRequest(request);
    }
    if (requestUrl.pathname.startsWith("/internal/freedom-tradenet-session")) {
      const sessionResponse = await this.handleFreedomTradeNetSessionRequest(request);
      if (sessionResponse) return sessionResponse;
      return authJson({ error: "Not found." }, 404);
    }
    await this.clearRetiredTradeNetSession();
    if (requestUrl.pathname.startsWith("/api/auth/")) return this.handleAuth(request);
    if (requestUrl.pathname === "/api/tenants" || requestUrl.pathname.startsWith("/api/tenants/")) return this.handleTenantDirectory(request);
    if (requestUrl.pathname === "/api/margin-digest-migration") return this.handleMarginDigestMigration(request);
    if (requestUrl.pathname === "/api/guest-portfolio") return this.handleGuestPortfolio(request);

    await this.ensureInitialized();
    const requestPath = requestUrl.pathname;
    const isDigest = requestPath === "/api/margin-digest";
    let recordKey = requestPath === "/api/history" ? "historyRecord" : "record";
    if (isDigest && request.method === "GET") {
      const digestKey = requestUrl.searchParams.get("key") || "";
      if (!/^(portfolio|position:[A-Z0-9.^=-]{1,20})$/.test(digestKey)) {
        return jsonResponse({ error: "A valid digest key is required." }, 400);
      }
      recordKey = "marginDigestRecord:" + digestKey;
    }

    if (request.method === "HEAD") {
      // A revision probe deliberately reads only the record manifest. Chunked
      // state and history can be several megabytes; unchanged revisions must not
      // require loading, joining, decoding or hashing their encrypted chunks.
      const record = await this.ctx.storage.get(recordKey);
      const revision = Number.isSafeInteger(record?.revision) && record.revision >= 0
        ? record.revision : 0;
      const headers = new Headers({
        ...CORS_HEADERS,
        "Cache-Control": "no-store",
        ETag: `"${revision}"`
      });
      if (!record) return new Response(null, { status: 404, headers });
      if (!Number.isSafeInteger(record.revision) || record.revision < 0) {
        return new Response(null, { status: 503, headers });
      }
      return new Response(null, { status: 200, headers });
    }

    if (request.method === "GET") {
      const record = await this.ctx.storage.get(recordKey);
      if (!record) {
        return jsonResponse({ error: "Portfolio state not found." }, 404, 0);
      }
      let payload = record.payload;
      if (record.format === CLOUD_RECORD_CHUNK_FORMAT) {
        try {
          payload = await readChunkedCloudRecordPayload(this.ctx.storage, recordKey, record);
        } catch {
          // Never return a partial snapshot or an empty successful response.
          return jsonResponse({ error: "Stored cloud record is incomplete or could not be verified." }, 503, record.revision ?? null);
        }
      }
      if (typeof payload !== "string") {
        return jsonResponse({ error: "Stored cloud record is invalid." }, 503, record.revision ?? null);
      }
      return new Response(payload, {
        status: 200,
        headers: { ...CORS_HEADERS, ETag: `"${record.revision}"` }
      });
    }

    const expectedHeader = request.headers.get("If-Match");
    if (expectedHeader === null) {
      return jsonResponse({ error: "If-Match revision is required for cloud writes." }, 428);
    }
    const expectedRevision = Number(expectedHeader.replace(/^W\//, "").replace(/^"|"$/g, ""));
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      return jsonResponse({ error: "Invalid If-Match revision." }, 400);
    }

    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (Number.isFinite(contentLength) && contentLength > CLOUD_RECORD_MAX_BYTES) {
      return jsonResponse({ error: "Cloud state payload exceeds the 20 MB limit." }, 413);
    }
    if (request.headers.get("Content-Type")?.toLowerCase().includes("application/json") !== true) {
      return jsonResponse({ error: "Cloud state writes must use application/json." }, 415);
    }

    // Bound the actual streamed body too: Content-Length can be omitted, and
    // cloning/arrayBuffer() can buffer an unbounded tee branch before JSON parsing.
    const bodyReader = request.body?.getReader();
    if (bodyReader) {
      let receivedBytes = 0;
      const chunks = [];
      try {
        while (true) {
          const { done, value } = await bodyReader.read();
          if (done) break;
          receivedBytes += value.byteLength;
          if (receivedBytes > CLOUD_RECORD_MAX_BYTES) {
            await bodyReader.cancel("Cloud state payload exceeds the configured limit.");
            return jsonResponse({ error: "Cloud state payload exceeds the 20 MB limit." }, 413);
          }
          chunks.push(value);
        }
      } finally {
        bodyReader.releaseLock();
      }
      const boundedHeaders = new Headers(request.headers);
      boundedHeaders.delete("Content-Length");
      request = new Request(request.url, {
        method: request.method,
        headers: boundedHeaders,
        body: new Blob(chunks)
      });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "Missing or invalid JSON body." }, 400);
    }

    if (isDigest) {
      if (typeof body.key !== "string" || !/^(portfolio|position:[A-Z0-9.^=-]{1,20})$/.test(body.key)) {
        return jsonResponse({ error: "Digest key must identify a portfolio or ticker position." }, 400);
      }

      if (typeof body.encryptedPayload === "string") {
        // New clients send only the lookup key and an AES-GCM v2 envelope.
        // Analysis, headlines, URLs, and other digest contents must never be
        // duplicated beside the ciphertext in the Durable Object record.
        const encryptedKeysOnly = Object.keys(body).every((key) => key === "key" || key === "encryptedPayload");
        const validEnvelope = body.encryptedPayload.length <= 128 * 1024 &&
          /^aesgcm:v2:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22,}={0,2}$/.test(body.encryptedPayload);
        if (!encryptedKeysOnly || !validEnvelope) {
          return jsonResponse({ error: "Margin digest must contain only a valid AES-GCM encrypted payload." }, 400);
        }
      } else {
        // Rollout compatibility: old clients may still send plaintext during
        // the client release window. Flip this Worker variable to true after
        // the encrypted client is deployed and legacy records have migrated.
        if (this.env?.MARGIN_DIGEST_ENCRYPTION_REQUIRED === "true") {
          return jsonResponse({ error: "Margin digest encryption is required." }, 400);
        }
        if (typeof body.analysis !== "string" || !body.analysis.trim() || body.analysis.length > 30_000 ||
            !Array.isArray(body.articles) || body.articles.length > 20 ||
            typeof body.syncedAt !== "string" || !Number.isFinite(Date.parse(body.syncedAt))) {
          return jsonResponse({ error: "Digest payload is missing valid analysis, articles, or sync timestamp." }, 400);
        }
      }
      recordKey = "marginDigestRecord:" + body.key;
    } else if (typeof body.encryptedPayload !== "string" || !body.encryptedPayload.trim()) {
      return jsonResponse({ error: "Cloud state must contain a non-empty encryptedPayload string." }, 400);
    }

    const idempotencyHeader = request.headers.get("Idempotency-Key");
    const idempotencyKey = idempotencyHeader === null ? null : idempotencyHeader.trim();
    if (idempotencyHeader !== null &&
        (!idempotencyKey || idempotencyKey.length > 180 || !/^[A-Za-z0-9._:-]+$/.test(idempotencyKey))) {
      return jsonResponse({ error: "Invalid Idempotency-Key header." }, 400);
    }
    // Serialize and size the exact request envelope before opening the storage
    // transaction. SQLite rows stay small; the public request limit remains 20 MiB.
    const serializedBody = JSON.stringify(body);
    const serializedBytes = authEncoder.encode(serializedBody);
    if (serializedBytes.byteLength > CLOUD_RECORD_MAX_BYTES) {
      return jsonResponse({ error: "Cloud state payload exceeds the 20 MB limit." }, 413);
    }
    const chunkableRecord = recordKey === "record" || recordKey === "historyRecord";
    const shouldChunkRecord = chunkableRecord && serializedBytes.byteLength > CLOUD_RECORD_CHUNK_BYTES;
    const cloudChunks = shouldChunkRecord
      ? Array.from({ length: Math.ceil(serializedBytes.byteLength / CLOUD_RECORD_CHUNK_BYTES) }, (_, index) => {
          const start = index * CLOUD_RECORD_CHUNK_BYTES;
          return encodeCloudRecordChunk(serializedBytes.subarray(start, start + CLOUD_RECORD_CHUNK_BYTES));
        })
      : [];
    // Hash the exact request envelope, never store ciphertext or financial payloads
    // a second time in the idempotency receipt or chunk manifest.
    const serializedDigest = shouldChunkRecord || idempotencyKey ? await digestHex(serializedBody) : null;
    const idempotencyFingerprint = idempotencyKey ? serializedDigest : null;
    const receiptStorageKey = "cloud-write-idempotency:" + recordKey;

    const result = await this.ctx.storage.transaction(async (transactionStorage) => {
      const current = await transactionStorage.get(recordKey);
      const currentRevision = current?.revision ?? 0;
      const now = Date.now();
      const storedReceipts = idempotencyKey
        ? await transactionStorage.get(receiptStorageKey)
        : null;
      const receipts = Array.isArray(storedReceipts)
        ? storedReceipts.filter((receipt) =>
            receipt && typeof receipt.key === "string" &&
            typeof receipt.fingerprint === "string" &&
            Number.isSafeInteger(receipt.revision) &&
            Number.isFinite(receipt.expiresAt) && receipt.expiresAt > now)
        : [];

      if (idempotencyKey) {
        const priorReceipt = receipts.find((receipt) => receipt.key === idempotencyKey);
        if (priorReceipt) {
          if (priorReceipt.fingerprint !== idempotencyFingerprint) {
            return { idempotencyConflict: true, revision: currentRevision };
          }
          // Do not turn a delayed retry into permission to overwrite a newer
          // device's snapshot. A replay is successful only while its commit is
          // still the latest revision for this record.
          if (currentRevision !== priorReceipt.revision) {
            return { idempotencySuperseded: true, revision: currentRevision };
          }
          return {
            replayed: true,
            revision: currentRevision,
            committedRevision: priorReceipt.revision
          };
        }
      }

      if (currentRevision !== expectedRevision) {
        return { conflict: true, revision: currentRevision };
      }

      const nextRevision = currentRevision + 1;
      if (shouldChunkRecord) {
        for (let index = 0; index < cloudChunks.length; index += 1) {
          await transactionStorage.put(
            cloudRecordChunkKey(recordKey, nextRevision, index),
            cloudChunks[index]
          );
        }
        await transactionStorage.put(recordKey, {
          format: CLOUD_RECORD_CHUNK_FORMAT,
          revision: nextRevision,
          chunkCount: cloudChunks.length,
          byteLength: serializedBytes.byteLength,
          sha256: serializedDigest
        });
      } else {
        await transactionStorage.put(recordKey, { payload: serializedBody, revision: nextRevision });
      }
      // Revisions are immutable during the transaction. Remove the previous
      // generation only after the new manifest/single-record value is staged.
      if (isChunkedCloudRecord(current)) {
        for (let index = 0; index < current.chunkCount; index += 1) {
          await transactionStorage.delete(cloudRecordChunkKey(recordKey, current.revision, index));
        }
      }
      if (idempotencyKey && idempotencyFingerprint) {
        // Keep a small rolling window of receipts. The seven-day TTL bounds
        // stale keys; the count cap bounds Durable Object storage growth.
        // Receipts remain coupled to the encrypted snapshot in this transaction.
        const nextReceipts = [...receipts, {
          key: idempotencyKey,
          fingerprint: idempotencyFingerprint,
          revision: nextRevision,
          expiresAt: now + 7 * 24 * 60 * 60 * 1000
        }].slice(-100);
        await transactionStorage.put(receiptStorageKey, nextReceipts);
      }
      return { conflict: false, revision: nextRevision };
    });

    if (result.idempotencyConflict) {
      return jsonResponse({
        error: "Idempotency key was already used for a different cloud write.",
        conflict: true,
        idempotencyConflict: true,
        currentRevision: result.revision
      }, 409, result.revision);
    }
    if (result.idempotencySuperseded) {
      return jsonResponse({
        error: "This cloud write was committed but has since been superseded by a newer snapshot. Pull the latest state before saving again.",
        conflict: true,
        idempotencySuperseded: true,
        currentRevision: result.revision
      }, 409, result.revision);
    }
    if (result.replayed) {
      const replayResponse = jsonResponse({
        success: true,
        revision: result.revision,
        committedRevision: result.committedRevision,
        replayed: true
      }, 200, result.revision);
      replayResponse.headers.set("Idempotency-Replayed", "true");
      return replayResponse;
    }
    if (result.conflict) {
      return jsonResponse({
        error: "Cloud portfolio changed since this device last synced. Pull the latest state before saving.",
        conflict: true,
        currentRevision: result.revision
      }, 409, result.revision);
    }

    return jsonResponse({ success: true, revision: result.revision }, 200, result.revision);
  }
}
