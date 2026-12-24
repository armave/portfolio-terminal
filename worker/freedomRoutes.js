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
    handleFreedomRoute: async (request, env, incomingUrl, action, symbol, accountRole, accountId, corsHeaders) =>
      await streams.handleFreedomStreamRoute(request, env, incomingUrl, action, symbol, accountRole, accountId, corsHeaders) ??
      await accounts.handleFreedomAccountRoute(request, env, incomingUrl, action, symbol, accountRole, accountId, corsHeaders) ??
      await markets.handleFreedomMarketDataRoute(request, env, incomingUrl, action, symbol, accountRole, accountId, corsHeaders),
    handleFreedomStreamTicketRoute: streams.handleFreedomStreamTicketRoute,
    handleFreedomWebSocketUpgradeRoute: streams.handleFreedomWebSocketUpgradeRoute,
    captureScheduledBrokerNetAssets: accounts.captureScheduledBrokerNetAssets
  };
}

export {
  sanitizeFreedomActiveOrders,
  normalizeFreedomUsMarketPhase,
  selectFreedomUsMarketStatus,
  sanitizeFreedomPositions,
  sanitizeFreedomBrokerReportNetAssets
} from "./freedomSanitizers.js";
