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
/** @typedef {{ storage: BrokerStreamStorage }} BrokerStreamState */
/** @typedef {{ TENANT_INTERNAL_AUTH_SECRET?: string }} BrokerStreamEnvironment */

const CORS_HEADERS = Object.freeze({
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
});
const COOLDOWN_MIGRATION_KEY = "migration:broker-stream-cooldown-from-portfolio-v1:v1";

/**
 * A dedicated Durable Object identity for authenticated TradeNet socket
 * multiplexing. Reuse the established stream implementation but expose only
 * its internal socket/session surface, never portfolio or auth-storage routes.
 */
export class BrokerStreamDO extends PortfolioStateDO {
  /**
   * @param {BrokerStreamState} ctx
   * @param {BrokerStreamEnvironment} env
   */
  constructor(ctx, env) {
    super(ctx, env);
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
