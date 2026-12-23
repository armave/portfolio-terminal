import {
  createPageDataLoadingCoordinator,
  type PageDataLoadingDependencies
} from '../services/pageDataLoadingCoordinator';
import { createPortfolioAutoRefreshScheduler } from '../services/portfolioAutoRefresh';

export interface PortfolioDataLoadingRuntimeDependencies {
  getRole: PageDataLoadingDependencies['getRole'];
  getSessionKey: PageDataLoadingDependencies['getSessionKey'];
  getActiveView: PageDataLoadingDependencies['getActiveView'];
  isVisible: PageDataLoadingDependencies['isVisible'];
  isWorkspaceReady: PageDataLoadingDependencies['isWorkspaceReady'];
  getQuoteRefreshInterval: PageDataLoadingDependencies['getQuoteRefreshInterval'];
  loaders: PageDataLoadingDependencies['loaders'];
  onPageDataError?: PageDataLoadingDependencies['onError'];
  refreshQuotes: () => void | Promise<unknown>;
  refreshSupplemental: () => void | Promise<unknown>;
  syncState?: () => void | Promise<unknown>;
  syncHistory?: () => void | Promise<unknown>;
  onRefreshError?: (
    source: 'quotes' | 'supplemental' | 'state-sync' | 'history-sync' | 'page-refresh',
    error: unknown
  ) => void;
}

export interface PortfolioDataLoadingRuntime {
  pageDataLoadingCoordinator: ReturnType<typeof createPageDataLoadingCoordinator>;
  portfolioAutoRefresh: ReturnType<typeof createPortfolioAutoRefreshScheduler>;
}

/**
 * Compose page-aware resource loading with the existing automatic refresh policy.
 *
 * This is application orchestration only: request cadence, resource ownership,
 * coalescing and session checks remain in their existing service coordinators.
 * Manual Sync deliberately retains its comprehensive role-specific operations.
 */
export function createPortfolioDataLoadingRuntime(
  dependencies: PortfolioDataLoadingRuntimeDependencies
): PortfolioDataLoadingRuntime {
  const pageDataLoadingCoordinator = createPageDataLoadingCoordinator({
    getRole: dependencies.getRole,
    getSessionKey: dependencies.getSessionKey,
    getActiveView: dependencies.getActiveView,
    isVisible: dependencies.isVisible,
    isWorkspaceReady: dependencies.isWorkspaceReady,
    getQuoteRefreshInterval: dependencies.getQuoteRefreshInterval,
    loaders: dependencies.loaders,
    onError: dependencies.onPageDataError
  });

  const portfolioAutoRefresh = createPortfolioAutoRefreshScheduler({
    getRole: dependencies.getRole,
    isVisible: dependencies.isVisible,
    isWorkspaceReady: dependencies.isWorkspaceReady,
    refreshActivePage: (trigger) => pageDataLoadingCoordinator.refreshActivePage(trigger),
    refreshQuotes: dependencies.refreshQuotes,
    refreshSupplemental: dependencies.refreshSupplemental,
    syncState: dependencies.syncState,
    syncHistory: dependencies.syncHistory,
    onError: dependencies.onRefreshError
  });

  return { pageDataLoadingCoordinator, portfolioAutoRefresh };
}
