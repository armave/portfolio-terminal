// @ts-check

/** @typedef {import("../src/types/workerContracts").FreedomRouteDependencies} FreedomRouteDependencies */
/** @typedef {import("../src/types/workerContracts").FreedomRouteHandlers} FreedomRouteHandlers */

import { createFreedomRouteHandlers as createLegacyFreedomRouteHandlers } from "./freedomRoutesLegacy.js";

/**
 * Build the typed Freedom route boundary.
 *
 * The legacy provider adapter keeps its current request/response behavior while
 * it is incrementally annotated; all Worker call sites use this strict contract.
 *
 * @param {FreedomRouteDependencies} dependencies
 * @returns {FreedomRouteHandlers}
 */
export function createFreedomRouteHandlers(dependencies) {
  return /** @type {FreedomRouteHandlers} */ (
    /** @type {unknown} */ (createLegacyFreedomRouteHandlers(dependencies))
  );
}
