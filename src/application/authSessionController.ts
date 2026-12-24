import { createPortfolioSessionRuntime } from '../services/portfolioSessionRuntime';
import type { FreedomExecutedTrade } from '../types/freedomTrade';

import {
  createPortfolioAuthenticatedStartupRuntime
} from '../services/portfolioAuthenticatedStartupRuntime';
import { refreshTrackedQuotes, QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS, type RecordTrackedPrice } from '../services/quotePolling';
import { getMarketInsightsTicker } from '../domain/portfolioSelectors';
import type { PortfolioState } from '../types/portfolio';
import { launchBackgroundTask } from '../services/launchBackgroundTask';


import { createGuestPortfolioHydrationRuntime, type GuestPortfolioHydrationRuntimeDependencies } from '../services/guestPortfolioHydrationRuntime';

import type { AuthUser } from '../services/api';

export interface AuthSessionStateStore {
  getCurrentUser(): AuthUser | null;
  setCurrentUser(user: AuthUser | null): void;
  subscribe(listener: (user: AuthUser | null) => void): () => void;
}

export function createAuthSessionStateStore(initialUser: AuthUser | null = null): AuthSessionStateStore {
  let currentUser = initialUser;
  const listeners = new Set<(user: AuthUser | null) => void>();
  return {
    getCurrentUser: () => currentUser,
    setCurrentUser: (user) => {
      if (currentUser === user) return;
      currentUser = user;
      for (const listener of [...listeners]) listener(user);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      listener(currentUser);
      return () => listeners.delete(listener);
    }
  };
}

export interface AuthSessionControllerDependencies {
  state: AuthSessionStateStore;
  publishCurrentUser(): Promise<AuthUser | null>;
  requireAdmin(action: string): Promise<boolean>;
  saveGatewaySecret(secret: string): Promise<boolean>;
  logout(): Promise<void>;
  startGuestPreview(userId: string): Promise<void>;
  returnToAdminPreview(): Promise<void>;
  continueOffline(): Promise<void>;
  retryStartup(): Promise<void>;
  repairBrowserCache(): Promise<void>;
}

export interface AuthSessionController extends AuthSessionStateStore {
  publishCurrentUser(): Promise<AuthUser | null>;
  requireAdmin(action: string): Promise<boolean>;
  saveGatewaySecret(secret: string): Promise<boolean>;
  logout(): Promise<void>;
  startGuestPreview(userId: string): Promise<void>;
  returnToAdminPreview(): Promise<void>;
  continueOffline(): Promise<void>;
  retryStartup(): Promise<void>;
  repairBrowserCache(): Promise<void>;
}

/** Commands delegate to the authenticated session owner; this controller never owns account scope or workspace data. */
export function createAuthSessionController(
  dependencies: AuthSessionControllerDependencies
): AuthSessionController {
  return {
    getCurrentUser: () => dependencies.state.getCurrentUser(),
    setCurrentUser: (user) => dependencies.state.setCurrentUser(user),
    subscribe: (listener) => dependencies.state.subscribe(listener),
    publishCurrentUser: () => dependencies.publishCurrentUser(),
    requireAdmin: (action) => dependencies.requireAdmin(action),
    saveGatewaySecret: (secret) => dependencies.saveGatewaySecret(secret),
    logout: () => dependencies.logout(),
    startGuestPreview: (userId) => dependencies.startGuestPreview(userId),
    returnToAdminPreview: () => dependencies.returnToAdminPreview(),
    continueOffline: () => dependencies.continueOffline(),
    retryStartup: () => dependencies.retryStartup(),
    repairBrowserCache: () => dependencies.repairBrowserCache()
  };
}



export interface GuestPortfolioWorkspaceControllerDependencies extends Omit<
  GuestPortfolioHydrationRuntimeDependencies,
  'createCleanWorkspaceState' | 'importGuestWorkspace'
> {
  getState(): PortfolioState;
  createBlankPortfolioState(now?: number): PortfolioState;
  importState(state: PortfolioState): boolean;
  saveState(state: PortfolioState): void;
  renderBoard(): void;
  getCloudSyncStatus(): string;
  setCloudStatus(status: string, text: string): void;
}

export interface GuestPortfolioWorkspaceController {
  pullGuestPortfolioSnapshot(): Promise<boolean>;
}

/** Owns guest-only workspace projection hydration and its read-only sync status. */
export function createGuestPortfolioWorkspaceController(
  dependencies: GuestPortfolioWorkspaceControllerDependencies
): GuestPortfolioWorkspaceController {
  const hydration = createGuestPortfolioHydrationRuntime({
    getSessionIdentity: dependencies.getSessionIdentity,
    getGuestPortfolioSnapshot: dependencies.getGuestPortfolioSnapshot,
    getActiveView: dependencies.getActiveView,
    getCurrentCashHoldings: dependencies.getCurrentCashHoldings,
    createCleanWorkspaceState: () => {
      const current = dependencies.getState();
      return {
        ...dependencies.createBlankPortfolioState(),
        brokerAssumptions: current.brokerAssumptions,
        apiKeys: current.apiKeys,
        gatewaySecret: current.gatewaySecret,
        autoRefreshInterval: current.autoRefreshInterval
      };
    },
    importGuestWorkspace: (guestWorkspace) => {
      if (!dependencies.importState(guestWorkspace)) return;
      dependencies.saveState(dependencies.getState());
      dependencies.renderBoard();
    }
  });

  const pullGuestPortfolioSnapshot = async (): Promise<boolean> => {
    try {
      const refreshed = await hydration.pullGuestPortfolioSnapshot();
      if (!refreshed) return false;
      // Guest hydration is a read-only, server-scoped projection refresh, not a
      // KV workspace write. Keep it out of the global write-progress animation.
      if (dependencies.getCloudSyncStatus() !== 'syncing') {
        dependencies.setCloudStatus('online', 'CONNECTED');
      }
      return true;
    } catch (error) {
      if (dependencies.getCloudSyncStatus() !== 'syncing') {
        dependencies.setCloudStatus('error', 'UNAVAILABLE');
      }
      throw error;
    }
  };

  return { pullGuestPortfolioSnapshot };
}


type AuthenticatedStartupRuntimeDependencies = Omit<
  Parameters<typeof createPortfolioAuthenticatedStartupRuntime>[0],
  | 'getTrackedQuoteSymbols'
  | 'refreshNewTrackedQuotes'
  | 'pullGuestPortfolioSnapshot'
  | 'pullSharedCloudState'
  | 'refreshLivePrices'
  | 'renderBoardAnalystConsensus'
> & {
  renderBoardAnalystConsensus(ticker: string): void;
  getPortfolioState(): PortfolioState;
  getAccountId(): string | null;
  recordTrackedPrice: RecordTrackedPrice;
  saveCurrentState(): void;
  renderBoard(): void;
  pullGuestSnapshot(): Promise<boolean>;
  markGuestProjectionFresh(): void;
  settleInitialWorkspaceSync(): void;
  setCloudStatus(status: string, text: string): void;
  syncCloudState(
    mode: 'pull',
    options: {
      protectLocalEditsDuringPull: boolean;
      cloudAuthoritative: boolean;
      skipUnchangedSnapshotOnStartup: boolean;
      onSnapshotApplied?: () => void;
    }
  ): Promise<boolean>;
  requestStartupPageData(): Promise<unknown>;
  logStartupBackgroundError(error: unknown): void;
};

/** Composes authenticated startup with session-scoped quote and cloud snapshot guards. */
export function createAuthenticatedStartupController(
  dependencies: AuthenticatedStartupRuntimeDependencies
): ReturnType<typeof createPortfolioAuthenticatedStartupRuntime> {
  return createPortfolioAuthenticatedStartupRuntime({
    ...dependencies,
    getTrackedQuoteSymbols: () => {
      const current = dependencies.getPortfolioState();
      const role = dependencies.getAccountRole();
      const tickers = role === 'guest'
        ? (current.guestPortfolioSnapshot?.tranches || []).map((tranche) => tranche.ticker)
        : role === 'admin'
          ? [
            ...Object.keys(current.positions || {}),
            ...(current.cashCushion?.holdings || []).map((holding) => holding.ticker),
            ...(current.cashStocks || []).map((holding) => holding.ticker)
          ]
          : [];
      return Array.from(new Set(tickers
        .filter((ticker): ticker is string => typeof ticker === 'string')
        .map((ticker) => ticker.trim().toUpperCase())
        .filter(Boolean)));
    },
    refreshNewTrackedQuotes: async (tickers) => {
      const role = dependencies.getAccountRole();
      const accountId = dependencies.getAccountId();
      const sessionKey = role && accountId ? `${role}:${accountId}` : '';
      if (!sessionKey || tickers.length === 0) return;
      const getCurrentSessionKey = () => {
        const activeRole = dependencies.getAccountRole();
        const activeAccountId = dependencies.getAccountId();
        return activeRole && activeAccountId ? `${activeRole}:${activeAccountId}` : '';
      };
      const result = await refreshTrackedQuotes(
        tickers,
        Date.now(),
        (ticker, price, sourceName, updatedAt, quoteDetails, requestStartedAt) => {
          if (getCurrentSessionKey() !== sessionKey) return false;
          return dependencies.recordTrackedPrice(ticker, price, sourceName, updatedAt, quoteDetails, requestStartedAt);
        },
        false,
        sessionKey,
        Date.now,
        QUOTE_SNAPSHOT_FALLBACK_SUCCESS_TTL_MS
      );
      if (getCurrentSessionKey() !== sessionKey) return;
      if (result.updatedCount > 0) {
        dependencies.saveCurrentState();
        dependencies.renderBoard();
      }
    },
    pullGuestPortfolioSnapshot: async () => {
      try {
        const succeeded = await dependencies.pullGuestSnapshot();
        if (succeeded) dependencies.markGuestProjectionFresh();
        return succeeded;
      } finally {
        dependencies.settleInitialWorkspaceSync();
      }
    },
    pullSharedCloudState: async (onSnapshotApplied) => {
      try {
        dependencies.setCloudStatus('syncing', 'CHECKING...');
        return await dependencies.syncCloudState('pull', {
          protectLocalEditsDuringPull: true,
          cloudAuthoritative: true,
          skipUnchangedSnapshotOnStartup: true,
          onSnapshotApplied
        });
      } finally {
        dependencies.settleInitialWorkspaceSync();
      }
    },
    refreshLivePrices: () => {
      // The accepted workspace snapshot is ready; never block the shell on providers.
      launchBackgroundTask(
        () => dependencies.requestStartupPageData(),
        (error) => dependencies.logStartupBackgroundError(error)
      );
      return Promise.resolve();
    },
    renderBoardAnalystConsensus: () =>
      dependencies.renderBoardAnalystConsensus(getMarketInsightsTicker(dependencies.getPortfolioState()))
  });
}


export interface PortfolioSessionControllerDependencies {
  getCurrentUser: () => Promise<AuthUser>;
  getAccountRole: () => AuthUser['role'] | null;
  getAccountId: () => string | null;
  setAccountRole(role: AuthUser['role'] | null): void;
  setAccountId(accountId: string | null): void;
  setCloudWritePermission(allowed: boolean): void;
  setSessionIdentity(identity: string | null): void;
  cancelPendingApiReads(): void;
  clearCloudEncryptionSecretCache(): void;
  clearPendingCloudWrite(): void;
  store: {
    replaceWorkspace(state: PortfolioState, persist?: boolean): boolean;
    setState(updates: Partial<PortfolioState>): boolean;
  };
  createBlankPortfolioState(): PortfolioState;
  activateStorageScope(scope: string, options: { migrateLegacy: boolean }): Promise<unknown>;
  loadSavedState(fallback: PortfolioState): Partial<PortfolioState>;
  loadSavedHistory(): { brokerExecutedTrades: unknown; cashflows: unknown };
  normalizeExecutions(rows: unknown): FreedomExecutedTrade[];
  normalizeCashflows(rows: unknown): PortfolioState['cashflows'];
  getActiveAccountRole(): AuthUser['role'] | null;
  getActiveAccountId(): string | null;
  emitUserChanged(user: AuthUser | null): void;
  showAuthContainer(): void;
  showToast(message: string, tone: 'error'): void;
  translate(message: string): string;
  logSafeDiagnostic(error: unknown): void;
  logoutAccount(): Promise<void>;
  clearSavedGatewaySecret(): void;
  persistGatewaySecret(): Promise<boolean>;
  clearStoreGatewaySecret(): void;
  reloadPage(): void;
}

/** Owns account switch ordering and role-scoped workspace hydration. */
export function createPortfolioSessionController(
  dependencies: PortfolioSessionControllerDependencies
): ReturnType<typeof createPortfolioSessionRuntime> {
  const activateWorkspaceStorage = async (user: AuthUser): Promise<void> => {
    // Remove the previous identity's in-memory portfolio before any asynchronous
    // storage work. Do not persist this temporary blank over the outgoing scope.
    if (!dependencies.store.replaceWorkspace(dependencies.createBlankPortfolioState(), false)) {
      throw new Error('The previous portfolio workspace could not be cleared safely.');
    }

    const scope = user.role === 'admin' ? 'owner' : 'guest:' + user.id;
    await dependencies.activateStorageScope(scope, { migrateLegacy: user.role === 'admin' });

    // A newer identity may have superseded this queued storage transition.
    // Never hydrate or publish the stale user's workspace.
    if (
      dependencies.getActiveAccountRole() !== user.role ||
      dependencies.getActiveAccountId() !== user.id
    ) return;

    const blank = dependencies.createBlankPortfolioState();
    const saved = dependencies.loadSavedState(blank);
    const history = dependencies.loadSavedHistory();
    const workspace: PortfolioState = {
      ...blank,
      ...saved,
      // Persisted history is untrusted input; normalize it through the same
      // broker adapters used by the live history-sync path before importing.
      brokerExecutedTrades: dependencies.normalizeExecutions(history.brokerExecutedTrades),
      cashflows: dependencies.normalizeCashflows(history.cashflows)
    };
    if (!dependencies.store.replaceWorkspace(workspace, false)) {
      throw new Error('The authenticated portfolio workspace could not be loaded safely.');
    }
  };

  const clearWorkspaceForSignedOutSession = async (): Promise<void> => {
    // A signed-out identity must not keep a previous account's workspace visible.
    dependencies.store.replaceWorkspace(dependencies.createBlankPortfolioState(), false);
    try {
      await dependencies.activateStorageScope('offline', { migrateLegacy: false });
    } catch {
      // Keep the authentication flow available if local storage is unavailable.
    }
  };

  return createPortfolioSessionRuntime({
    getCurrentUser: dependencies.getCurrentUser,
    getAccountRole: dependencies.getAccountRole,
    getAccountId: dependencies.getAccountId,
    setAccountRole: dependencies.setAccountRole,
    setAccountId: dependencies.setAccountId,
    setCloudWritePermission: dependencies.setCloudWritePermission,
    setSessionIdentity: dependencies.setSessionIdentity,
    cancelPendingApiReads: dependencies.cancelPendingApiReads,
    clearCloudEncryptionSecretCache: dependencies.clearCloudEncryptionSecretCache,
    clearPendingCloudWrite: dependencies.clearPendingCloudWrite,
    activateWorkspaceStorage,
    clearWorkspaceForSignedOutSession,
    emitUserChanged: dependencies.emitUserChanged,
    showAuthContainer: dependencies.showAuthContainer,
    showToast: dependencies.showToast,
    translate: dependencies.translate,
    logSafeDiagnostic: dependencies.logSafeDiagnostic,
    logoutAccount: dependencies.logoutAccount,
    clearSavedGatewaySecret: dependencies.clearSavedGatewaySecret,
    persistGatewaySecret: dependencies.persistGatewaySecret,
    clearStoreGatewaySecret: dependencies.clearStoreGatewaySecret,
    reloadPage: dependencies.reloadPage
  });
}
