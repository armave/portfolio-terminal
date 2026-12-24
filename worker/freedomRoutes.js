// @ts-check

import { createFreedomStreamRouteHandlers } from "./freedomStreamRoutes.js";
import { createFreedomAccountRouteHandlers } from "./freedomAccountRoutes.js";
import { createFreedomMarketDataRouteHandlers } from "./freedomMarketDataRoutes.js";

/** @typedef {import("../src/types/workerContracts").FreedomRouteDependencies} FreedomRouteDependencies */
/** @typedef {import("../src/types/workerContracts").FreedomRouteHandlers} FreedomRouteHandlers */

/**
 * Compose the focused Freedom route modules behind the stable Worker contract.
 * @param {FreedomRouteDependencies} dependencies
 * @returns {FreedomRouteHandlers}
 */
export function createFreedomRouteHandlers(dependencies) {
  const streams = createFreedomStreamRouteHandlers(dependencies);
  const accounts = createFreedomAccountRouteHandlers(dependencies, streams);
  const markets = createFreedomMarketDataRouteHandlers(dependencies, streams);

  return {
    handleFreedomRoute: async (request, env, incomingUrl, action, symbol, accountRole, accountId, corsHeaders) => {
      const workerEnv = /** @type {Env} */ (env);
      return await streams.handleFreedomStreamRoute(request, workerEnv, incomingUrl, action, symbol, accountRole, accountId, corsHeaders) ??
        await accounts.handleFreedomAccountRoute(request, workerEnv, incomingUrl, action, symbol, accountRole, accountId, corsHeaders) ??
        await markets.handleFreedomMarketDataRoute(request, workerEnv, incomingUrl, action, symbol, accountRole, accountId, corsHeaders);
    },
    handleFreedomStreamTicketRoute: async (request, env, url, action, accountRole, accountId, corsHeaders) =>
      await streams.handleFreedomStreamTicketRoute(request, /** @type {Env} */ (env), url, action, accountRole, accountId, corsHeaders),
    handleFreedomWebSocketUpgradeRoute: async (request, incomingUrl, env, corsHeaders) =>
      await streams.handleFreedomWebSocketUpgradeRoute(request, incomingUrl, /** @type {Env} */ (env), corsHeaders),
    captureScheduledBrokerNetAssets: async (env, reportDate) =>
      await accounts.captureScheduledBrokerNetAssets(/** @type {Env} */ (env), reportDate)
  };
}

export {
  sanitizeFreedomActiveOrders,
  normalizeFreedomUsMarketPhase,
  selectFreedomUsMarketStatus,
  sanitizeFreedomPositions,
  sanitizeFreedomBrokerReportNetAssets
} from "./freedomSanitizers.js";
