// @ts-check

import { PortfolioStateDO } from "../state-store.js";
import { FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY } from "./freedomSocketBroker.js";

/** @typedef {import("../src/types/workerContracts").BrokerStreamCooldown} BrokerStreamCooldown */
/**
 * @typedef {{ get: (key: string) => Promise<unknown>, put: (key: string, value: unknown) => Promise<void> }} BrokerStreamMigrationTransaction
 */
/**
 * @typedef {{
 *   get: (key: string) => Promise<unknown>,
 *   transaction: <T>(callback: (transaction: BrokerStreamMigrationTransaction) => Promise<T>) => Promise<T>
 * }} BrokerStreamStorage
 */

const CORS_HEADERS = Object.freeze({
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
});
const COOLDOWN_MIGRATION_KEY = "migration:broker-stream-cooldown-from-portfolio-v1:v1";
/** @typedef {import("../src/types/portfolio").BrokerNetAssetsObservation} BrokerNetAssetsObservation */
const BROKER_NET_ASSETS_HISTORY_KEY = "broker:net-assets-history:v1";
const MAX_BROKER_NET_ASSETS_OBSERVATIONS = 1_095;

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
  if (!Array.isArray(value)) return [];
  const byDate = new Map();
  for (const observation of value) {
    if (isBrokerNetAssetsObservation(observation) && !byDate.has(observation.reportDate)) {
      byDate.set(observation.reportDate, observation);
    }
  }
  return [...byDate.values()]
    .sort((left, right) => left.reportDate.localeCompare(right.reportDate))
    .slice(-MAX_BROKER_NET_ASSETS_OBSERVATIONS);
}

/**
 * A dedicated Durable Object identity for authenticated TradeNet socket
 * multiplexing. Reuse the established stream implementation but expose only
 * its internal socket/session surface, never portfolio or auth-storage routes.
 */
export class BrokerStreamDO extends PortfolioStateDO {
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
      const observations = normalizeBrokerNetAssetsHistory(
        await storage.get(BROKER_NET_ASSETS_HISTORY_KEY)
      );
      return this.brokerJson({ ok: true, observations });
    }
    if (request.method !== "POST") {
      return this.brokerJson({ error: "Method not allowed." }, 405);
    }
    const parsed = /** @type {unknown} */ (await request.json().catch(() => null));
    if (!isRecord(parsed) || !isBrokerNetAssetsObservation(parsed.observation)) {
      return this.brokerJson({ error: "A validated broker Net Assets observation is required." }, 400);
    }

    const observation = parsed.observation;
    const result = await storage.transaction(async transaction => {
      const existing = normalizeBrokerNetAssetsHistory(
        await transaction.get(BROKER_NET_ASSETS_HISTORY_KEY)
      );
      const previous = existing.find(item => item.reportDate === observation.reportDate);
      if (previous) return { saved: false, observation: previous };

      const next = normalizeBrokerNetAssetsHistory([...existing, observation]);
      await transaction.put(BROKER_NET_ASSETS_HISTORY_KEY, next);
      return { saved: true, observation };
    });
    return this.brokerJson({ ok: true, ...result });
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
