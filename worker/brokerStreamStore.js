// @ts-check

import { TRADE_NET_UPSTREAM_TIMEOUT_MS } from "../src/services/tradeNetTimeouts.js";
import { requestTradeNetSessionInfo } from "../src/services/freedomTradeNet.js";
import { PortfolioStateDO } from "../state-store.js";
import { createFreedomMarketDepthBook } from "../src/services/freedomMarketDepth.js";
import { fetchFreedomTradeNetWebSocket, hasFreedomMarketDepthSnapshot } from "./freedomMarketDepthTransport.js";
import { logServerDiagnostic } from "../safeServerDiagnostics.js";
import { digestHex, toHex } from "./cloudRecordChunking.js";
import { createTradeNetSafeError, getTradeNetErrorResponse } from "./tradenetErrors.js";
import {
  classifyTradeNetLoginPayloadFailure,
  createTradeNetPasswordLoginRequest,
  getTradeNetLoginProviderRetryAfterMilliseconds,
  readTradeNetLoginResponse
} from "./tradenetLogin.js";
import {
  createTradeNetApiKeyWebSocketUrl,
  isTradeNetCloudflareHtmlForbidden,
  isTradeNetProductionSession,
  isTradeNetProductionSessionForLogin
} from "./tradenetWs.js";
import {
  clearFreedomSocketData as clearFreedomSocketDataImpl,
  scheduleFreedomSocketFlush as scheduleFreedomSocketFlushImpl,
  flushFreedomSocketData as flushFreedomSocketDataImpl,
  queueFreedomSocketData as queueFreedomSocketDataImpl,
  sendFreedomSocketPong as sendFreedomSocketPongImpl,
  readFreedomTradeNetLoginCooldown as readFreedomTradeNetLoginCooldownImpl,
  writeFreedomTradeNetLoginCooldown as writeFreedomTradeNetLoginCooldownImpl,
  clearFreedomTradeNetLoginCooldown as clearFreedomTradeNetLoginCooldownImpl,
  FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY,
  FREEDOM_TRADENET_API_KEY_EDGE_DENIAL_KEY
} from "./freedomSocketBroker.js";

/** @typedef {import("../src/types/workerContracts").BrokerStreamCooldown} BrokerStreamCooldown */
/** @typedef {Error & {status?:number, diagnostics?:unknown, code?:string}} TradeNetRouteError */
/** @typedef {{streamId:string, accountId:string, role:string, symbol:string, batchProtocolVersion?:number, createdAt:number, lastActivityAt:number, upstream:WebSocket|null, client:WebSocket|null, ready:boolean, waiter:{socket:WebSocket,resolve:()=>void,reject:(error:Error)=>void}|null, pendingUpdates:unknown[], book:ReturnType<typeof createFreedomMarketDepthBook>, resyncAttempts:number, resyncing:boolean, lastUpdatedAt:number, [key:string]:unknown}} FreedomMarketDepthSession */
/** @typedef {{order_id:string, trade:Array<{id:string, [key:string]:unknown}>, [key:string]:unknown}} FreedomStreamOrder */
/** @typedef {{eventName:"portfolio"|"orders",payload:unknown}} FreedomPendingAccountEvent */
/**
 * @typedef {{ get: (key: string) => Promise<unknown>, put: (key: string, value: unknown) => Promise<void>, delete: (key: string) => Promise<boolean> }} BrokerStreamMigrationTransaction
 */
/**
 * @typedef {{
 *   get: (key: string) => Promise<unknown>,
 *   transaction: <T>(callback: (transaction: BrokerStreamMigrationTransaction) => Promise<T>) => Promise<T>
 * }} BrokerStreamStorage
 */

const CORS_HEADERS = Object.freeze({
  "Content-Type": "application/json",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-App-Auth, If-Match, Idempotency-Key",
  "Access-Control-Expose-Headers": "ETag, Idempotency-Replayed",
  "Cache-Control": "no-store"
});
// TradeNet documents rememberMe=1 as a 14-day session. Reuse the SID in
// BrokerStreamDO memory for 13 days, leaving a one-day renewal safety margin.
// The SID is deliberately never persisted to Durable Object storage.
const DAY_MS = 24 * 60 * 60 * 1000;
const FREEDOM_TRADENET_SESSION_CACHE_TTL_MS = 13 * DAY_MS;
const FREEDOM_TRADENET_RECOVERED_SESSION_CACHE_TTL_MS = 15 * 60 * 1_000;
const FREEDOM_UPSTREAM_RECONNECT_DELAYS_MS = [2_000, 5_000, 10_000, 30_000, 60_000];
const FREEDOM_DEPTH_STREAM_TICKET_TTL_MS = 60_000;
const FREEDOM_DEPTH_STREAM_MAX_LIFETIME_MS = 30 * 60 * 1000;
const FREEDOM_DEPTH_STREAM_IDLE_TIMEOUT_MS = 60_000;
const FREEDOM_DEPTH_STREAM_HANDSHAKE_TIMEOUT_MS = 10_000;
const FREEDOM_DEPTH_STREAM_MAX_SESSIONS = 4;
const FREEDOM_DEPTH_STREAM_MAX_MESSAGE_BYTES = 256 * 1024;
const FREEDOM_DEPTH_STREAM_MAX_PENDING_UPDATES = 20;
const FREEDOM_DEPTH_STREAM_MAX_RESYNC_ATTEMPTS = 3;
const FREEDOM_STREAM_TICKET_PREFIXES = [
  "freedom:quote-stream-ticket:",
  "freedom:account-stream-ticket:",
  "freedom:market-depth-stream-ticket:"
];
const FREEDOM_STREAM_TICKET_CLEANUP_BATCH_SIZE = 256;
const FREEDOM_STREAM_TICKET_CLEANUP_CURSOR_KEY = "maintenance:freedom-stream-ticket-cleanup:v1";

function authJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Cache-Control": "no-store" }
  });
}
const COOLDOWN_MIGRATION_KEY = "migration:broker-stream-cooldown-from-portfolio-v1:v1";
/** @typedef {import("../src/types/portfolio").BrokerNetAssetsObservation} BrokerNetAssetsObservation */
/** The v1 key is retained only as the source for the one-time migration. */
const BROKER_NET_ASSETS_HISTORY_LEGACY_KEY = "broker:net-assets-history:v1";
const BROKER_NET_ASSETS_HISTORY_INDEX_KEY = "broker:net-assets-history:index:v2";
const BROKER_NET_ASSETS_HISTORY_PARTITION_PREFIX = "broker:net-assets-history:year:v2:";
const MAX_BROKER_NET_ASSETS_HISTORY_YEARS = 1_000;
const MAX_BROKER_NET_ASSETS_OBSERVATIONS_PER_YEAR = 366;

/** @param {unknown} value @returns {value is BrokerNetAssetsObservation} */
function isBrokerNetAssetsObservation(value) {
  if (!isRecord(value)) return false;
  const reportDate = value.reportDate;
  if (typeof reportDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) return false;
  const timestamp = Date.parse(reportDate + "T00:00:00.000Z");
  return Number.isFinite(timestamp) &&
    new Date(timestamp).toISOString().slice(0, 10) === reportDate &&
    Number.isSafeInteger(value.timestamp) && value.timestamp === timestamp &&
    typeof value.netAssets === "number" && Number.isFinite(value.netAssets) &&
    value.currency === "USD" &&
    value.source === "tradenet-broker-report" &&
    value.reportType === "account_at_end" &&
    value.timePeriod === "23:59:59" &&
    typeof value.receivedAt === "number" && Number.isSafeInteger(value.receivedAt) && value.receivedAt > 0;
}

function normalizeBrokerNetAssetsHistory(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Stored broker Net Assets history is malformed.");
  const byDate = new Map();
  for (const observation of value) {
    if (!isBrokerNetAssetsObservation(observation)) {
      throw new Error("Stored broker Net Assets history contains an invalid observation.");
    }
    if (!byDate.has(observation.reportDate)) byDate.set(observation.reportDate, observation);
  }
  return [...byDate.values()].sort((left, right) => left.reportDate.localeCompare(right.reportDate));
}

function normalizeBrokerNetAssetsHistoryYears(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_BROKER_NET_ASSETS_HISTORY_YEARS) {
    throw new Error("Stored broker Net Assets history index is malformed.");
  }
  const years = new Set();
  for (const year of value) {
    if (typeof year !== "string" || !/^\d{4}$/.test(year) ||
        !Number.isInteger(Number(year)) || Number(year) < 0 || Number(year) > 9999) {
      throw new Error("Stored broker Net Assets history index contains an invalid year.");
    }
    years.add(year);
  }
  return [...years].sort();
}

/** @param {string} year */
function brokerNetAssetsHistoryPartitionKey(year) {
  return BROKER_NET_ASSETS_HISTORY_PARTITION_PREFIX + year;
}

/** @param {unknown} value @param {string} year */
function normalizeBrokerNetAssetsHistoryPartition(value, year) {
  const observations = normalizeBrokerNetAssetsHistory(value);
  if (observations.length > MAX_BROKER_NET_ASSETS_OBSERVATIONS_PER_YEAR ||
      observations.some(item => item.reportDate.slice(0, 4) !== year)) {
    throw new Error("Stored broker Net Assets history partition is inconsistent.");
  }
  return observations;
}

/**
 * Move the legacy monolithic series into year-bounded partitions in one
 * transaction. If validation or any write fails, the transaction rolls back
 * and the original v1 key remains available for recovery.
 *
 * @param {BrokerStreamMigrationTransaction} transaction
 * @returns {Promise<string[]>}
 */
async function migrateLegacyBrokerNetAssetsHistory(transaction) {
  const years = normalizeBrokerNetAssetsHistoryYears(
    await transaction.get(BROKER_NET_ASSETS_HISTORY_INDEX_KEY)
  );
  const legacyValue = await transaction.get(BROKER_NET_ASSETS_HISTORY_LEGACY_KEY);
  if (legacyValue === undefined) return years;

  const partitions = new Map();
  for (const year of years) {
    const partitionValue = await transaction.get(brokerNetAssetsHistoryPartitionKey(year));
    if (partitionValue === undefined) {
      throw new Error("A broker Net Assets history partition referenced by the index is missing.");
    }
    partitions.set(year, normalizeBrokerNetAssetsHistoryPartition(partitionValue, year));
  }

  const legacyHistory = normalizeBrokerNetAssetsHistory(legacyValue);
  for (const observation of legacyHistory) {
    const year = observation.reportDate.slice(0, 4);
    const partition = partitions.get(year) || [];
    if (!partition.some(item => item.reportDate === observation.reportDate)) {
      partition.push(observation);
    }
    partitions.set(year, partition);
  }

  const nextYears = [...partitions.keys()].sort();
  if (nextYears.length > MAX_BROKER_NET_ASSETS_HISTORY_YEARS) {
    throw new Error("Broker Net Assets history exceeds the supported year index.");
  }
  for (const [year, observations] of partitions) {
    await transaction.put(
      brokerNetAssetsHistoryPartitionKey(year),
      normalizeBrokerNetAssetsHistoryPartition(observations, year)
    );
  }
  await transaction.put(BROKER_NET_ASSETS_HISTORY_INDEX_KEY, nextYears);
  await transaction.delete(BROKER_NET_ASSETS_HISTORY_LEGACY_KEY);
  return nextYears;
}

/**
 * @param {BrokerStreamMigrationTransaction} transaction
 * @returns {Promise<BrokerNetAssetsObservation[]>}
 */
async function readBrokerNetAssetsHistory(transaction) {
  const years = await migrateLegacyBrokerNetAssetsHistory(transaction);
  const observations = [];
  for (const year of years) {
    const partitionValue = await transaction.get(brokerNetAssetsHistoryPartitionKey(year));
    if (partitionValue === undefined) {
      throw new Error("A broker Net Assets history partition referenced by the index is missing.");
    }
    observations.push(...normalizeBrokerNetAssetsHistoryPartition(partitionValue, year));
  }
  return observations.sort((left, right) => left.reportDate.localeCompare(right.reportDate));
}

/**
 * A dedicated Durable Object identity for authenticated TradeNet socket
 * multiplexing. Reuse the established stream implementation but expose only
 * its internal socket/session surface, never portfolio or auth-storage routes.
 */
export class BrokerStreamDO extends PortfolioStateDO {
  /**
   * Broker session memory, upstream sockets, and one-use stream tickets belong
   * exclusively to the v3 BrokerStreamDO identity.
   * @param {DurableObjectState} ctx
   * @param {Env} env
   */
  constructor(ctx, env) {
    super(ctx, env);
    /** @type {{sid:string, expiresAt:number}|null} */ this.freedomTradeNetSession = null;
    /** @type {Promise<{sid:string,cacheTtlMs:number}>|null} */ this.freedomTradeNetSessionPromise = null;
    /** @type {BrokerStreamCooldown|null} */ this.freedomTradeNetLoginCooldown = null;
    this.freedomTradeNetLoginCooldownLoaded = false;
    /** @type {WebSocket|null} */ this.freedomQuoteUpstream = null;
    /** @type {Promise<void>|null} */ this.freedomQuoteUpstreamConnectPromise = null;
    this.freedomQuoteUpstreamRetryAt = 0;
    this.freedomQuoteUpstreamRetryAttempt = 0;
    this.freedomQuoteUpstreamReady = false;
    /** @type {{socket:WebSocket,resolve:()=>void,reject:(error:Error)=>void}|null} */ this.freedomQuoteUpstreamWaiter = null;
    /** @type {Set<string>} */ this.freedomQuoteSubscribedSymbols = new Set();
    /** @type {Map<string, unknown>} */ this.freedomQuoteLastBySymbol = new Map();
    /** @type {WebSocket|null} */ this.freedomAccountUpstream = null;
    /** @type {Promise<void>|null} */ this.freedomAccountUpstreamConnectPromise = null;
    this.freedomAccountUpstreamRetryAt = 0;
    this.freedomAccountUpstreamRetryAttempt = 0;
    this.freedomAccountUpstreamReady = false;
    /** @type {{socket:WebSocket,resolve:()=>void,reject:(error:Error)=>void}|null} */ this.freedomAccountUpstreamWaiter = null;
    /** @type {Map<string, unknown>} */ this.freedomAccountLastByEvent = new Map();
    /** @type {Map<string, FreedomStreamOrder>} */ this.freedomAccountOrdersById = new Map();
    this.freedomAccountOrdersSnapshotReceived = false;
    /** @type {FreedomPendingAccountEvent[]} */ this.freedomAccountPendingEvents = [];
    /** @type {Map<string, FreedomMarketDepthSession>} */ this.freedomDepthStreams = new Map();
    this.freedomSocketPendingData = new Map();
    this.freedomSocketFlushTimers = new Map();
    this.freedomSocketLastDataSentAt = new Map();
    this.freedomSocketLastPongSentAt = new Map();
  }

  clearFreedomSocketData(client) {
    clearFreedomSocketDataImpl(this, client);
  }

  scheduleFreedomSocketFlush(client) {
    scheduleFreedomSocketFlushImpl(this, client);
  }

  flushFreedomSocketData(client) {
    flushFreedomSocketDataImpl(this, client);
  }

  queueFreedomSocketData(client, key, message) {
    queueFreedomSocketDataImpl(this, client, key, message);
  }

  sendFreedomSocketPong(client) {
    sendFreedomSocketPongImpl(this, client);
  }

  async readFreedomTradeNetLoginCooldown() {
    return readFreedomTradeNetLoginCooldownImpl(this);
  }

  async writeFreedomTradeNetLoginCooldown(kind, retryAfterMs) {
    return writeFreedomTradeNetLoginCooldownImpl(this, kind, retryAfterMs);
  }

  async readFreedomTradeNetApiKeyEdgeDenial() {
    const stored = await this.ctx.storage.get(FREEDOM_TRADENET_API_KEY_EDGE_DENIAL_KEY);
    if (isRecord(stored) && stored.kind === "api_key_edge_denied" && stored.until === null) {
      return "api_key_edge_denied";
    }
    // The pre-separation edge_denied kind could have originated from either
    // auth path. Keep it fail-closed for public HMAC as well as private SID,
    // but retain the ambiguous classification until an operator clears it.
    const legacy = await this.ctx.storage.get(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY);
    if (isRecord(legacy) && legacy.kind === "edge_denied" && legacy.until === null) {
      return "legacy_edge_denied";
    }
    return null;
  }

  async writeFreedomTradeNetApiKeyEdgeDenial() {
    await this.ctx.storage.put(FREEDOM_TRADENET_API_KEY_EDGE_DENIAL_KEY, {
      kind: "api_key_edge_denied",
      until: null
    });
  }

  createFreedomTradeNetApiKeyEdgeDeniedError(denialKind = "api_key_edge_denied") {
    return createTradeNetSafeError("access_forbidden", 403, {
      phase: denialKind === "legacy_edge_denied"
        ? "legacy_edge_denied_cooldown"
        : "api_key_websocket_edge_denied_cooldown",
      ...(denialKind === "api_key_edge_denied" ? {
        apiKeyHandshakeResponseReceived: true,
        apiKeyHandshakeStatus: 403
      } : {}),
      upstreamHttpStatus: 403,
      responseContentType: "html",
      responseBodyFormat: "html",
      upstreamServer: "cloudflare"
    });
  }

  async handleFreedomTradeNetApiKeyEdgeDenialRequest(request) {
    if (request.method === "GET") {
      const denialKind = await this.readFreedomTradeNetApiKeyEdgeDenial();
      if (!denialKind) return authJson({ ok: true, blocked: false });
      const error = this.createFreedomTradeNetApiKeyEdgeDeniedError(denialKind);
      const safeError = getTradeNetErrorResponse(error);
      return authJson({
        ok: false,
        code: "access_forbidden",
        error: safeError.message,
        diagnostics: safeError.diagnostics
      }, 403);
    }
    if (request.method === "POST") {
      await this.writeFreedomTradeNetApiKeyEdgeDenial();
      return authJson({ ok: true, blocked: true });
    }
    if (request.method === "DELETE") {
      await this.ctx.storage.delete(FREEDOM_TRADENET_API_KEY_EDGE_DENIAL_KEY);
      return authJson({ ok: true, blocked: false });
    }
    return authJson({ error: "Method not allowed." }, 405);
  }

  async clearFreedomTradeNetLoginCooldown() {
    return clearFreedomTradeNetLoginCooldownImpl(this);
  }

  async requestFreedomTradeNetSession() {
    if (!this.env.FREEDOM_LOGIN || !this.env.FREEDOM_PASSWORD) {
      throw createTradeNetSafeError("missing_secrets");
    }

    const loginRequest = createTradeNetPasswordLoginRequest(
      this.env.FREEDOM_LOGIN,
      this.env.FREEDOM_PASSWORD
    );
    let response;
    try {
      response = await fetch(loginRequest.url, {
        ...loginRequest.init,
        signal: AbortSignal.timeout(TRADE_NET_UPSTREAM_TIMEOUT_MS)
      });
    } catch (error) {
      const timedOut = error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      throw createTradeNetSafeError(
        timedOut ? "login_request_timeout" : "login_request_network_error",
        timedOut ? 504 : 502,
        { phase: "login_request", reason: timedOut ? "timeout" : "network_error" }
      );
    }
    const { payload, diagnostics: responseDiagnostics } = await readTradeNetLoginResponse(response);

    if (response.ok && responseDiagnostics.responseBodyFormat !== "json") {
      throw createTradeNetSafeError("login_response_invalid", 502, {
        phase: "login_response",
        loginHttpStatus: response.status,
        upstreamHttpStatus: response.status,
        reason: responseDiagnostics.responseBodyFormat === "unreadable"
          ? "response_body_error" : "invalid_json",
        ...responseDiagnostics
      });
    }

    if (isTradeNetCloudflareHtmlForbidden(response) ||
        (!response.ok && response.status === 403 &&
          responseDiagnostics.responseBodyFormat === "html" &&
          responseDiagnostics.upstreamServer === "cloudflare")) {
      // This is an intermediary HTML denial, not a normal TradeNet JSON
      // credential rejection. With no provider retry window, pause all SID
      // password-login attempts until broker support confirms recovery.
      await this.writeFreedomTradeNetLoginCooldown("login_edge_denied", null);
      throw createTradeNetSafeError("access_forbidden", 403, {
        phase: "login_edge_denied_response",
        loginResponseReceived: true,
        loginHttpStatus: response.status,
        upstreamHttpStatus: response.status,
        payloadReceived: false,
        success: false,
        logged: false,
        sidPresent: false,
        productionSession: null,
        providerErrorFieldPresent: false,
        verificationChallengeIndicated: false,
        ...responseDiagnostics
      });
    }

    if (!response.ok || !payload || payload.success !== true ||
        payload.logged !== true || typeof payload.SID !== "string" ||
        payload.SID.length < 10 || payload.real !== true) {
      const retryAfterMs = getTradeNetLoginProviderRetryAfterMilliseconds(response, payload);
      const error = classifyTradeNetLoginPayloadFailure(response.status, payload, {
        responseOk: response.ok,
        detectRateLimit: true,
        retryAfterMs
      });
      if (error.diagnostics && typeof error.diagnostics === "object") {
        Object.assign(error.diagnostics, {
          upstreamHttpStatus: response.status,
          ...responseDiagnostics
        });
      }
      if (error.code === "login_locked") {
        await this.writeFreedomTradeNetLoginCooldown("login_blocked", retryAfterMs);
      } else if (error.code === "rate_limited") {
        await this.writeFreedomTradeNetLoginCooldown("rate_limited", retryAfterMs);
      }
      throw error;
    }

    const sid = payload.SID;
    await this.clearFreedomTradeNetLoginCooldown();
    return sid;
  }

  async requestFreedomTradeNetSidInfo() {
    // Preserve legacy password-only deployments. When the API keypair is
    // configured, getSidInfo is always attempted before a new broker login.
    if (!this.env.FREEDOM_PUBLIC_KEY && !this.env.FREEDOM_PRIVATE_KEY) return null;
    return requestTradeNetSessionInfo(this.env);
  }

  async requestFreedomTradeNetSessionWithRecovery() {
    // getSidInfo is read-only and API-key HMAC authenticated. It recovers the
    // latest active session after a Durable Object restart without opening a
    // new broker login or consuming the broker's password-login allowance.
    const sessionInfo = await this.requestFreedomTradeNetSidInfo();
    if (sessionInfo?.sid) {
      // getSidInfo does not return the session's creation/expiry time. Keep a
      // recovered SID cache short; a new authByLogin SID has a known 14-day
      // lifetime and can retain the existing 13-day renewal safety margin.
      return {
        sid: sessionInfo.sid,
        cacheTtlMs: FREEDOM_TRADENET_RECOVERED_SESSION_CACHE_TTL_MS
      };
    }

    // Only a definitive "no active session" response permits password login.
    // HMAC errors (including edge denial or invalid API credentials) propagate
    // and never trigger a second authentication path.
    const now = Date.now();
    const cooldown = await this.readFreedomTradeNetLoginCooldown();
    if (cooldown) {
      const loginBlocked = cooldown.kind === "login_blocked";
      const loginEdgeDenied = cooldown.kind === "login_edge_denied";
      const legacyEdgeDenied = cooldown.kind === "edge_denied";
      const edgeDenied = loginEdgeDenied || legacyEdgeDenied;
      const retryAfterSeconds = typeof cooldown.until === "number" && Number.isFinite(cooldown.until)
        ? Math.max(1, Math.ceil((cooldown.until - now) / 1000))
        : null;
      const error = createTradeNetSafeError(
        loginBlocked ? "login_locked" : edgeDenied ? "access_forbidden" : "rate_limited",
        loginBlocked ? 423 : edgeDenied ? 403 : 429
      );
      error.diagnostics = {
        phase: loginEdgeDenied ? "login_edge_denied_cooldown"
          : legacyEdgeDenied ? "legacy_edge_denied_cooldown"
            : loginBlocked ? "login_blocked_cooldown" : "login_rate_limit_cooldown",
        ...(edgeDenied ? {
          upstreamHttpStatus: 403,
          responseContentType: "html",
          responseBodyFormat: "html",
          upstreamServer: "cloudflare"
        } : {}),
        ...(loginEdgeDenied ? {
          loginResponseReceived: true,
          loginHttpStatus: 403,
          payloadReceived: false
        } : {}),
        ...(loginBlocked ? {} : edgeDenied ? {} : {
          providerErrorCode: 429,
          providerErrorMessage: "TradeNet login request was rate limited."
        }),
        ...(retryAfterSeconds !== null
          ? { retryAfterSeconds, retryWindowSource: "tradenet" }
          : edgeDenied ? {} : { retryWindowSource: "not_provided" }),
        cachedSessionAvailable: false
      };
      throw error;
    }
    return {
      sid: await this.requestFreedomTradeNetSession(),
      cacheTtlMs: FREEDOM_TRADENET_SESSION_CACHE_TTL_MS
    };
  }

  async getFreedomTradeNetSession() {
    const now = Date.now();
    if (this.freedomTradeNetSession && this.freedomTradeNetSession.expiresAt > now) {
      return this.freedomTradeNetSession.sid;
    }
    if (this.freedomTradeNetSession) this.freedomTradeNetSession = null;

    if (!this.freedomTradeNetSessionPromise) {
      const sessionPromise = this.requestFreedomTradeNetSessionWithRecovery();
      this.freedomTradeNetSessionPromise = sessionPromise;
    }
    const pending = this.freedomTradeNetSessionPromise;
    try {
      const session = await pending;
      if (this.freedomTradeNetSessionPromise === pending) {
        this.freedomTradeNetSession = {
          sid: session.sid,
          expiresAt: Date.now() + session.cacheTtlMs
        };
      }
      return session.sid;
    } finally {
      if (this.freedomTradeNetSessionPromise === pending) {
        this.freedomTradeNetSessionPromise = null;
      }
    }
  }

  /**
   * Use API-key HMAC for quote and order-book WebSockets. Only a structured
   * API-key rejection may fall back to the SID session path; an HTML Cloudflare
   * 403 must never trigger another password-login attempt.
   * @returns {Promise<{response:Response & {webSocket?:WebSocket|null},sid:string|null}>}
   */
  async connectFreedomTradeNetMarketDataWebSocket() {
    const publicKey = this.env.FREEDOM_PUBLIC_KEY;
    const privateKey = this.env.FREEDOM_PRIVATE_KEY;
    if (publicKey && privateKey && this.env.FREEDOM_LOGIN) {
      const denialKind = await this.readFreedomTradeNetApiKeyEdgeDenial();
      if (denialKind) {
        throw this.createFreedomTradeNetApiKeyEdgeDeniedError(denialKind);
      }
      const apiKeyUrl = await createTradeNetApiKeyWebSocketUrl(publicKey, privateKey);
      const apiKeyResponse = await fetchFreedomTradeNetWebSocket(apiKeyUrl);
      if (apiKeyResponse.status === 101 && apiKeyResponse.webSocket) {
        return { response: apiKeyResponse, sid: null };
      }
      if (isTradeNetCloudflareHtmlForbidden(apiKeyResponse)) {
        await this.writeFreedomTradeNetApiKeyEdgeDenial();
        throw this.createFreedomTradeNetApiKeyEdgeDeniedError();
      }
      if (![401, 403].includes(apiKeyResponse.status)) {
        return { response: apiKeyResponse, sid: null };
      }
    }

    const sid = await this.getFreedomTradeNetSession();
    const url = new URL("https://wss.tradernet.com/");
    url.searchParams.set("SID", sid);
    const response = await fetchFreedomTradeNetWebSocket(url.toString());
    if (response.status === 401 || response.status === 403) {
      this.invalidateFreedomTradeNetSession(sid);
    }
    return { response, sid };
  }

  async cleanupExpiredFreedomStreamTickets(now = Date.now()) {
    const storage = this.ctx.storage;
    if (typeof storage?.list !== "function") return { nextDeadline: null, more: false };
    const savedValue = await storage.get(FREEDOM_STREAM_TICKET_CLEANUP_CURSOR_KEY);
    const saved = savedValue !== null && typeof savedValue === "object" && !Array.isArray(savedValue)
      ? /** @type {Record<string, unknown>} */ (savedValue)
      : {};
    const savedCursors = saved.cursors;
    const cursors = savedCursors !== null && typeof savedCursors === "object" && !Array.isArray(savedCursors)
      ? /** @type {Record<string, string>} */ (savedCursors)
      : {};
    const savedNextDeadline = saved.nextDeadline;
    /** @type {number|null} */
    let nextDeadline = typeof savedNextDeadline === "number" && Number.isSafeInteger(savedNextDeadline) && savedNextDeadline > now
      ? savedNextDeadline
      : null;
    let more = false;

    for (const prefix of FREEDOM_STREAM_TICKET_PREFIXES) {
      const startAfter = typeof cursors[prefix] === "string" ? cursors[prefix] : undefined;
      const entries = await storage.list({
        prefix,
        limit: FREEDOM_STREAM_TICKET_CLEANUP_BATCH_SIZE,
        ...(startAfter ? { startAfter } : {})
      });
      /** @type {string|null} */ let lastKey = null;
      for (const [key, value] of entries) {
        lastKey = key;
        const ticketRecord = value !== null && typeof value === "object" && !Array.isArray(value)
          ? /** @type {Record<string, unknown>} */ (value)
          : {};
        const expiresAt = Number(ticketRecord.expiresAt);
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
        return authJson({ ok: true, sid, expiresInSeconds: Math.floor(FREEDOM_TRADENET_SESSION_CACHE_TTL_MS / 1000) });
      } catch (error) {
        const safeError = getTradeNetErrorResponse(error);
        const headers = new Headers(CORS_HEADERS);
        if (safeError.diagnostics?.retryAfterSeconds) {
          headers.set("Retry-After", String(safeError.diagnostics.retryAfterSeconds));
        }
        const source = error && typeof error === "object"
          ? /** @type {Record<string, unknown>} */ (error)
          : {};
        const statusCode = safeError.status === 400 ? "upstream_rejected"
          : safeError.status === 401 ? "authentication_failed"
            : safeError.status === 403 ? "access_forbidden"
              : safeError.status === 423 ? "login_locked"
                : safeError.status === 429 ? "rate_limited"
                  : safeError.status === 503 ? "upstream_service_unavailable"
                    : safeError.status === 504 ? "api_request_timeout"
                      : "upstream_unavailable";
        const safeCode = error instanceof Error && error.name === "TradeNetSafeError" &&
          typeof source.code === "string" ? source.code : statusCode;
        return new Response(JSON.stringify({
          ok: false,
          code: safeCode,
          error: safeError.message,
          diagnostics: safeError.diagnostics || null
        }), { status: safeError.status, headers });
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
      return authJson({ error: getTradeNetErrorResponse(error, 400).message }, 400);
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
      const storedValue = await transaction.get(ticketKey);
      if (!storedValue || typeof storedValue !== "object" || Array.isArray(storedValue)) return null;
      await transaction.delete(ticketKey);
      const stored = /** @type {Record<string, unknown>} */ (storedValue);
      if (typeof stored.expiresAt !== "number" || !Number.isFinite(stored.expiresAt) || stored.expiresAt <= Date.now()) return null;
      if ((stored.role !== "admin" && stored.role !== "guest") ||
          typeof stored.accountId !== "string" || !Array.isArray(stored.symbols) ||
          !stored.symbols.every(symbol => typeof symbol === "string")) return null;
      try {
        return {
          accountId: stored.accountId,
          role: stored.role,
          symbols: this.normalizeFreedomQuoteSymbols(/** @type {string[]} */ (stored.symbols)),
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
      const safeError = getTradeNetErrorResponse(error);
      const headers = new Headers(CORS_HEADERS);
      if (safeError.diagnostics?.retryAfterSeconds) {
        headers.set("Retry-After", String(safeError.diagnostics.retryAfterSeconds));
      }
      return new Response(JSON.stringify({ error: safeError.message }), { status: safeError.status, headers });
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
      const storedValue = await transaction.get(ticketKey);
      if (!storedValue || typeof storedValue !== "object" || Array.isArray(storedValue)) return null;
      await transaction.delete(ticketKey);
      const stored = /** @type {Record<string, unknown>} */ (storedValue);
      if (typeof stored.expiresAt !== "number" || !Number.isFinite(stored.expiresAt) || stored.expiresAt <= Date.now() ||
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
      const safeError = getTradeNetErrorResponse(error);
      const headers = new Headers(CORS_HEADERS);
      if (safeError.diagnostics?.retryAfterSeconds) {
        headers.set("Retry-After", String(safeError.diagnostics.retryAfterSeconds));
      }
      return new Response(JSON.stringify({ error: safeError.message }), { status: safeError.status, headers });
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
      const storedValue = await transaction.get(ticketKey);
      if (!storedValue || typeof storedValue !== "object" || Array.isArray(storedValue)) return null;
      await transaction.delete(ticketKey);
      const stored = /** @type {Record<string, unknown>} */ (storedValue);
      if (typeof stored.expiresAt !== "number" || !Number.isFinite(stored.expiresAt) || stored.expiresAt <= Date.now() ||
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
    /** @type {FreedomMarketDepthSession} */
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

    // Complete the browser upgrade before contacting TradeNet. The upstream
    // handshake can take several seconds or fail independently; tying it to
    // the browser's HTTP upgrade turns those failures into opaque browser 1006
    // closes. Keep the SID and upstream socket inside this Durable Object, and
    // publish readiness only after the production userData handshake succeeds.
    const connectTask = this.connectFreedomMarketDepthUpstream(session)
      .then(() => {
        if (this.freedomDepthStreams.get(streamId) !== session || session.client !== server) return;
        server.send(JSON.stringify({
          type: "ready",
          provider: "Freedom TradeNet",
          transport: "websocket",
          symbol: claims.symbol
        }));
        if (session.book.updateCount > 0) this.sendFreedomMarketDepthSnapshot(session);
      })
      .catch(error => {
        if (this.freedomDepthStreams.get(streamId) !== session || session.client !== server) return;
        this.sendFreedomMarketDepthError(session, error);
        this.closeFreedomMarketDepthSession(streamId, "TradeNet Market Depth connection failed");
      });
    this.ctx.waitUntil(connectTask);
    void this.scheduleFreedomMarketDepthAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async connectFreedomMarketDepthUpstream(session) {
    const { response, sid } = await this.connectFreedomTradeNetMarketDataWebSocket();
    if (this.freedomDepthStreams.get(session.streamId) !== session) {
      try { response.webSocket?.close(1000, "Market Depth session closed before TradeNet connected"); } catch { /* ignore */ }
      throw new Error("Market Depth session was closed before TradeNet connected.");
    }
    const socket = response.webSocket;
    // The browser can close while the upstream upgrade is in flight. Do not
    // attach a late TradeNet socket to a session that no longer has a client.
    if (this.freedomDepthStreams.get(session.streamId) !== session) {
      try { socket?.close(1000, "Market Depth session closed before TradeNet connected"); } catch { /* ignore */ }
      throw new Error("Market Depth session was closed before TradeNet connected.");
    }
    if (response.status !== 101 || !socket) {
      if (sid && (response.status === 401 || response.status === 403)) this.invalidateFreedomTradeNetSession(sid);
      const error = /** @type {TradeNetRouteError} */ (new Error("TradeNet rejected the Market Depth WebSocket connection."));
      error.status = response.status === 401 || response.status === 403 ? response.status : 502;
      throw error;
    }

    session.upstream = socket;
    /** @type {Promise<void>} */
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
    socket.addEventListener("close", () => {
      if (this.freedomDepthStreams.get(session.streamId) !== session || session.upstream !== socket) return;
      session.upstream = null;
      session.ready = false;
      const error = createTradeNetSafeError("market_depth_stream_closed");
      session.waiter?.reject(error);
      this.sendFreedomMarketDepthError(session, error);
      this.closeFreedomMarketDepthSession(session.streamId, error.message.slice(0, 120));
    });
    socket.addEventListener("error", () => {
      if (this.freedomDepthStreams.get(session.streamId) !== session || session.upstream !== socket) return;
      session.upstream = null;
      session.ready = false;
      const error = createTradeNetSafeError("market_depth_connection_failed");
      session.waiter?.reject(error);
      this.sendFreedomMarketDepthError(session, error);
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
      this.sendFreedomMarketDepthError(session, createTradeNetSafeError("market_depth_update_oversized"));
      this.closeFreedomMarketDepthSession(session.streamId, "Oversized Market Depth update");
      return;
    }
    let packet;
    try { packet = JSON.parse(text); } catch { return; }
    if (!Array.isArray(packet) || typeof packet[0] !== "string") return;
    const eventName = packet[0];
    if (eventName === "userData") {
      const userData = packet[1];
      const validProductionSession = sid
        ? isTradeNetProductionSession(userData)
        : isTradeNetProductionSessionForLogin(userData, this.env?.FREEDOM_LOGIN || "");
      if (!validProductionSession) {
        if (sid) this.invalidateFreedomTradeNetSession(sid);
        const error = createTradeNetSafeError("market_depth_non_production_session");
        session.waiter?.reject(error);
        this.sendFreedomMarketDepthError(session, error);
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
      const error = createTradeNetSafeError("market_depth_subscription_rejected");
      session.waiter?.reject(error);
      this.sendFreedomMarketDepthError(session, error);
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
      /** @type {Parameters<typeof createTradeNetSafeError>[0]} */ let errorCode = "market_depth_update_failed";
      const upstreamCode = error !== null && typeof error === "object" && "code" in error ? error.code : null;

      if (upstreamCode === "BOOK_OUT_OF_SYNC") {
        if (session.upstream?.readyState === 1) {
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
              errorCode = "market_depth_resubscription_failed";
            }
          } else {
            errorCode = "market_depth_out_of_sync";
          }
        } else {
          errorCode = "market_depth_out_of_sync";
        }
      }

      const safeError = createTradeNetSafeError(errorCode);
      this.sendFreedomMarketDepthError(session, safeError);
      this.closeFreedomMarketDepthSession(session.streamId, safeError.message.slice(0, 120));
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

  sendFreedomMarketDepthError(session, error) {
    if (!session.client || session.client.readyState !== 1) return;
    const safeError = getTradeNetErrorResponse(error);
    try {
      session.client.send(JSON.stringify({ type: "error", message: safeError.message }));
    } catch { /* socket is closing */ }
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
      try { client.close(1000, "Market Depth stream closed."); } catch { /* ignore */ }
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
    if (typeof currentAlarm === "number" && Number.isFinite(currentAlarm) && currentAlarm > now) deadlines.push(currentAlarm);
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
        this.sendFreedomMarketDepthError(session, createTradeNetSafeError("market_depth_max_duration"));
        this.closeFreedomMarketDepthSession(session.streamId, "Maximum Market Depth session duration reached");
      } else if (now - session.lastActivityAt >= FREEDOM_DEPTH_STREAM_IDLE_TIMEOUT_MS) {
        this.closeFreedomMarketDepthSession(session.streamId, "Market Depth session idle timeout");
      }
    }
    /** @type {number|null} */ let maintenanceDeadline = null;
    try {
      const tickets = await this.cleanupExpiredFreedomStreamTickets(now);
      if (tickets.more) maintenanceDeadline = now + 1_000;
      else if (tickets.nextDeadline !== null) maintenanceDeadline = tickets.nextDeadline;
    } catch {
      logServerDiagnostic("warn", "durable_object_storage_cleanup_deferred");
      maintenanceDeadline = now + 60_000;
    }
    if (maintenanceDeadline !== null) await this.scheduleStorageMaintenance(maintenanceDeadline);
    await this.scheduleFreedomMarketDepthAlarm();
  }

  /** @param {"quotes"|"account"} stream @returns {TradeNetRouteError} */
  getFreedomUpstreamRetryError(stream) {
    const prefix = stream === "quotes" ? "freedomQuote" : "freedomAccount";
    const retryAt = Number(this[`${prefix}UpstreamRetryAt`]) || 0;
    const retryAfterSeconds = Math.max(1, Math.ceil(Math.max(0, retryAt - Date.now()) / 1000));
    const error = /** @type {TradeNetRouteError} */ (new Error(`The TradeNet ${stream} stream is waiting for its bounded recovery window.`));
    error.status = 503;
    error.diagnostics = { retryAfterSeconds };
    return error;
  }

  /** @param {"quotes"|"account"} stream @param {unknown} [error] */
  recordFreedomUpstreamFailure(stream, error = null) {
    // Provider lockouts/throttles own their Retry-After policy; do not replace it
    // with an application-generated recovery window.
    if (error instanceof Error) {
      const routeError = /** @type {TradeNetRouteError} */ (error);
      const diagnostics = routeError.diagnostics && typeof routeError.diagnostics === "object" &&
        !Array.isArray(routeError.diagnostics)
        ? /** @type {Record<string, unknown>} */ (routeError.diagnostics)
        : {};
      if ([423, 429].includes(Number(routeError.status)) ||
          (Number(routeError.status) === 403 &&
            ["api_key_websocket_edge_denied_cooldown", "legacy_edge_denied_cooldown"]
              .includes(String(diagnostics.phase)))) return;
    }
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
      const error = /** @type {TradeNetRouteError} */ (new Error("TradeNet rejected the persistent portfolio/orders WebSocket connection."));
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

    /** @type {Promise<void>} */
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

  broadcastFreedomAccountStatus(status) {
    const message = status === "reconnecting" ? "TradeNet account stream is reconnecting." : undefined;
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
      if (!isTradeNetProductionSessionForLogin(userData, this.env?.FREEDOM_LOGIN || "")) {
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
      this.broadcastFreedomAccountStatus("reconnecting");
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
    const { response, sid } = await this.connectFreedomTradeNetMarketDataWebSocket();
    const socket = response.webSocket;
    if (response.status !== 101 || !socket) {
      if (sid && (response.status === 401 || response.status === 403)) this.invalidateFreedomTradeNetSession(sid);
      const error = /** @type {TradeNetRouteError} */ (new Error("TradeNet rejected the persistent quote WebSocket connection."));
      error.status = response.status === 401 || response.status === 403 ? response.status : 502;
      throw error;
    }

    this.freedomQuoteUpstream = socket;
    this.freedomQuoteUpstreamReady = false;
    this.freedomQuoteSubscribedSymbols = new Set(symbols);

    /** @type {Promise<void>} */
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
      const validProductionSession = sid
        ? isTradeNetProductionSession(userData)
        : isTradeNetProductionSessionForLogin(userData, this.env?.FREEDOM_LOGIN || "");
      if (!validProductionSession) {
        if (sid) this.invalidateFreedomTradeNetSession(sid);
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


  /**
   * @param {unknown} body
   * @param {number} [status]
   * @returns {Response}
   */
  brokerJson(body, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { ...CORS_HEADERS }
    });
  }

  /**
   * One-time, transactional import of the sanitized v1 login cooldown.
   * A pre-existing v3 value always wins and retries never replace it.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async handleLegacyCooldownMigrationRequest(request) {
    if (request.method === "GET") {
      const storage = /** @type {BrokerStreamStorage} */ (this.ctx.storage);
      const marker = await storage.get(COOLDOWN_MIGRATION_KEY);
      return this.brokerJson({ ok: true, migrated: isRecord(marker) && marker.status === "completed" });
    }
    if (request.method !== "POST") {
      return this.brokerJson({ error: "Method not allowed." }, 405);
    }

    const parsed = /** @type {unknown} */ (await request.json().catch(() => null));
    if (!isRecord(parsed) || !Object.prototype.hasOwnProperty.call(parsed, "cooldown")) {
      return this.brokerJson({ error: "A cooldown migration payload is required." }, 400);
    }

    /** @type {BrokerStreamCooldown | null} */
    let cooldown = null;
    if (parsed.cooldown !== null) {
      if (!isRecord(parsed.cooldown)) {
        return this.brokerJson({ error: "The cooldown migration payload is invalid." }, 400);
      }
      const candidate = parsed.cooldown;
      const untilValue = candidate.until;
      let until;
      if (untilValue === null) {
        until = null;
      } else if (
        typeof untilValue === "number" &&
        Number.isSafeInteger(untilValue) &&
        untilValue >= 0
      ) {
        until = untilValue;
      } else {
        return this.brokerJson({ error: "The cooldown migration payload is invalid." }, 400);
      }
      if (candidate.kind !== "login_blocked" && candidate.kind !== "rate_limited") {
        return this.brokerJson({ error: "The cooldown migration payload is invalid." }, 400);
      }
      cooldown = { kind: candidate.kind, until };
    }

    const storage = /** @type {BrokerStreamStorage} */ (this.ctx.storage);
    const result = await storage.transaction(async (transaction) => {
      const marker = await transaction.get(COOLDOWN_MIGRATION_KEY);
      if (isRecord(marker) && marker.status === "completed") {
        return { alreadyMigrated: true };
      }

      const existing = await transaction.get(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY);
      if (existing === undefined && cooldown !== null) {
        await transaction.put(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY, cooldown);
      }
      await transaction.put(COOLDOWN_MIGRATION_KEY, {
        status: "completed",
        completedAt: Date.now()
      });
      return { alreadyMigrated: false };
    });

    return this.brokerJson({ ok: true, migrated: true, ...result });
  }

  /**
   * Read or atomically append one validated broker-reported daily observation.
   * An existing report date is immutable so retries cannot rewrite history.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async handleBrokerNetAssetsHistoryRequest(request) {
    const storage = /** @type {BrokerStreamStorage} */ (this.ctx.storage);
    if (request.method === "GET") {
      try {
        const observations = await storage.transaction(readBrokerNetAssetsHistory);
        return this.brokerJson({ ok: true, observations });
      } catch {
        return this.brokerJson({ error: "Broker Net Assets history storage is unavailable." }, 503);
      }
    }
    if (request.method !== "POST") {
      return this.brokerJson({ error: "Method not allowed." }, 405);
    }
    const parsed = /** @type {unknown} */ (await request.json().catch(() => null));
    if (!isRecord(parsed) || !isBrokerNetAssetsObservation(parsed.observation)) {
      return this.brokerJson({ error: "A validated broker Net Assets observation is required." }, 400);
    }

    const observation = parsed.observation;
    try {
      const result = await storage.transaction(async transaction => {
        const years = await migrateLegacyBrokerNetAssetsHistory(transaction);
        const year = observation.reportDate.slice(0, 4);
        const partitionKey = brokerNetAssetsHistoryPartitionKey(year);
        const partitionValue = await transaction.get(partitionKey);
        if (years.includes(year) && partitionValue === undefined) {
          throw new Error("A broker Net Assets history partition referenced by the index is missing.");
        }
        const existing = normalizeBrokerNetAssetsHistoryPartition(partitionValue, year);
        const previous = existing.find(item => item.reportDate === observation.reportDate);
        if (previous) return { saved: false, observation: previous };

        const next = normalizeBrokerNetAssetsHistoryPartition([...existing, observation], year);
        await transaction.put(partitionKey, next);
        if (!years.includes(year)) {
          const nextYears = [...years, year].sort();
          if (nextYears.length > MAX_BROKER_NET_ASSETS_HISTORY_YEARS) {
            throw new Error("Broker Net Assets history exceeds the supported year index.");
          }
          await transaction.put(BROKER_NET_ASSETS_HISTORY_INDEX_KEY, nextYears);
        }
        return { saved: true, observation };
      });
      return this.brokerJson({ ok: true, ...result });
    } catch {
      return this.brokerJson({ error: "Broker Net Assets history storage is unavailable." }, 503);
    }
  }

  /**
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/internal/")) {
      return this.brokerJson({ error: "Not found." }, 404);
    }

    const authorized = await this.authorizeInternalRequest(request);
    if (!authorized) {
      return this.brokerJson({ error: "Internal request authorization is invalid or expired." }, 401);
    }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });

    if (url.pathname === "/internal/freedom-tradenet-cooldown/migration") {
      return this.handleLegacyCooldownMigrationRequest(request);
    }
    if (url.pathname === "/internal/freedom-tradenet-api-key-edge-denial") {
      return this.handleFreedomTradeNetApiKeyEdgeDenialRequest(request);
    }
    if (url.pathname === "/internal/freedom-net-assets-observations") {
      return this.handleBrokerNetAssetsHistoryRequest(request);
    }
    if (url.pathname === "/internal/freedom-quote-stream-ticket") {
      return this.handleFreedomQuoteStreamTicketRequest(request);
    }
    if (url.pathname === "/internal/freedom-quote-stream-socket") {
      return this.handleFreedomQuoteStreamSocketRequest(request);
    }
    if (url.pathname === "/internal/freedom-account-stream-ticket") {
      return this.handleFreedomAccountStreamTicketRequest(request);
    }
    if (url.pathname === "/internal/freedom-account-stream-socket") {
      return this.handleFreedomAccountStreamSocketRequest(request);
    }
    if (url.pathname === "/internal/freedom-market-depth-stream-ticket") {
      return this.handleFreedomMarketDepthStreamTicketRequest(request);
    }
    if (url.pathname === "/internal/freedom-market-depth-stream-socket") {
      return this.handleFreedomMarketDepthStreamSocketRequest(request);
    }
    if (url.pathname.startsWith("/internal/freedom-tradenet-session")) {
      const response = await this.handleFreedomTradeNetSessionRequest(request);
      return response || this.brokerJson({ error: "Not found." }, 404);
    }
    return this.brokerJson({ error: "Not found." }, 404);
  }
}

/** @param {unknown} value */
/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
