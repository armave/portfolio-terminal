import { addBrokerEventListener } from './brokerEventBus';
import type { BrokerExecutionRequestPriority } from '../types/broker';

export interface PortfolioBrokerRequestRuntimeDependencies {
  /** Normal account-info refresh; owns stale-session error publication. */
  refreshAccountInfo: () => Promise<boolean>;
  /** Waitable account-info refresh preserves the resolve(false) failure contract. */
  refreshAccountInfoForWait: (force?: boolean) => Promise<boolean>;
  refreshExecutedTrades: (priority?: BrokerExecutionRequestPriority) => Promise<boolean>;
  /** Explicit Manual Sync path; ordinary startup requests stay stream-first. */
  refreshExecutedTradesForWait?: (priority?: BrokerExecutionRequestPriority) => Promise<boolean>;
  refreshActiveOrders: () => Promise<boolean>;
}

/**
 * Starts the independent administrator broker snapshots in user-visible
 * priority order. All operations remain concurrent; invocation order lets the
 * account and active-orders loaders claim the shared bounded stream handshake
 * before the complete execution-history backfill.
 */
export function refreshBrokerSnapshotsInPriorityOrder(loaders: {
  accountInfo: () => Promise<boolean>;
  activeOrders: () => Promise<boolean>;
  executionHistory: () => Promise<boolean>;
}): Promise<[boolean, boolean, boolean]> {
  return Promise.all([
    loaders.accountInfo(),
    loaders.activeOrders(),
    loaders.executionHistory()
  ]);
}

/**
 * Binds administrator broker request channels to their session-scoped loaders.
 * Provider calls and response shaping remain with the caller; this adapter owns
 * event registration, waitable completion, initial refresh ordering, and cleanup.
 */
export function bindPortfolioBrokerRequestRuntime(
  dependencies: PortfolioBrokerRequestRuntimeDependencies
): () => void {
  const run = (operation: () => Promise<boolean>): void => {
    try {
      void Promise.resolve(operation()).catch(() => undefined);
    } catch {
      // Provider adapters publish their own current-session error events.
    }
  };

  const resolveWaiter = (
    operation: () => Promise<boolean>,
    resolve: (success: boolean) => void
  ): void => {
    try {
      void Promise.resolve(operation()).then(resolve, () => resolve(false));
    } catch {
      resolve(false);
    }
  };

  const disposers = [
    addBrokerEventListener('broker:request-account-info', () => run(dependencies.refreshAccountInfo)),
    addBrokerEventListener('broker:request-account-info-and-wait', (request) => {
      resolveWaiter(() => dependencies.refreshAccountInfoForWait(request.force), request.resolve);
    }),
    addBrokerEventListener('broker:request-executed-trades', (request) => {
      run(() => dependencies.refreshExecutedTrades(request?.priority));
    }),
    addBrokerEventListener('broker:request-executed-trades-and-wait', (request) => {
      const operation = dependencies.refreshExecutedTradesForWait || dependencies.refreshExecutedTrades;
      resolveWaiter(() => operation(request.priority), request.resolve);
    }),
    addBrokerEventListener('broker:request-active-orders', () => run(dependencies.refreshActiveOrders)),
    addBrokerEventListener('broker:request-active-orders-and-wait', (request) => {
      resolveWaiter(dependencies.refreshActiveOrders, request.resolve);
    })
  ];

  // Start the portfolio and active-orders snapshots before the full
  // execution-history backfill. These remain concurrent and share the same
  // account/session-scoped stream startup grace.
  run(dependencies.refreshAccountInfo);
  run(dependencies.refreshActiveOrders);
  run(dependencies.refreshExecutedTrades);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    disposers.forEach((dispose) => dispose());
  };
}
