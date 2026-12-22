export type AuthenticatedStartupRole = 'admin' | 'guest' | null;

type StartupBackgroundTask = 'initial-quotes' | 'pending-cloud-writes' | 'shared-cloud-pull' | 'guest-snapshot';

export interface PortfolioAuthenticatedStartupDependencies {
  /** Re-arm owner cloud-write suppression before activating a different workspace/session. */
  beginWorkspaceActivation: () => void;
  loadBrokerRules: () => void;
  publishCurrentUser: () => Promise<unknown>;
  clearAccountIdentity: () => void;
  initializeOfflineHistoryStorage: () => Promise<unknown>;
  setGatewaySecret: (secret: string) => void;
  getAccountRole: () => AuthenticatedStartupRole;
  getActiveView?: () => string;
  getPreparedStartupContext?: (secret: string) => { role: 'admin' | 'guest'; view: string } | null;
  preloadDeskChunks?: (view: string, role: AuthenticatedStartupRole) => void;
  getTrackedQuoteSymbols?: () => string[];
  refreshNewTrackedQuotes?: (tickers: string[]) => Promise<unknown>;
  pullGuestPortfolioSnapshot: () => Promise<unknown>;
  importSavedAdminWorkspace: () => void;
  applyOvernightRollover: () => void;
  pullSharedCloudState: (onSnapshotApplied?: () => void) => Promise<unknown>;
  getInitialQuoteRefreshInterval: (role: AuthenticatedStartupRole) => number | string;
  setQuoteRefreshInterval: (interval: number | string) => number;
  configureAdminRollover: (enabled: boolean) => void;
  beginInitialQuoteRefresh: () => void;
  showGuestBalanceView: () => void;
  showSavedAdminView: () => void;
  scrollWorkspace: () => void;
  refreshLivePrices: () => Promise<unknown>;
  finishInitialQuoteRefresh: () => void;
  renderBoardAnalystConsensus: () => void;
  recoverPendingCloudWrites: () => Promise<void>;
  /** Notify the shell after the authenticated initial cloud/guest snapshot has settled. */
  onWorkspaceSyncSettled?: () => void;
  hideStartupLoading: () => void;
  reportBackgroundStartupError?: (task: StartupBackgroundTask, error: unknown) => void;
}

export interface PortfolioAuthenticatedStartupRuntime {
  startApp: (secret: string) => Promise<void>;
}

const INITIAL_QUOTE_REFRESH_DEADLINE_MS = 15_000;

function reportBackgroundError(
  dependencies: PortfolioAuthenticatedStartupDependencies,
  task: StartupBackgroundTask,
  error: unknown
): void {
  dependencies.reportBackgroundStartupError?.(task, error);
}

/**
 * Sequences authenticated admin/guest workspace startup without taking ownership
 * of portfolio storage, quote providers, cloud sync, or financial calculations.
 * The saved workspace becomes interactive before nonessential live-price and
 * pending-write work finishes; those tasks must never hold the startup shell open.
 */
export function createPortfolioAuthenticatedStartupRuntime(
  dependencies: PortfolioAuthenticatedStartupDependencies
): PortfolioAuthenticatedStartupRuntime {
  const startInitialQuoteRefresh = (role: AuthenticatedStartupRole): void => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const refresh = Promise.resolve().then(() => dependencies.refreshLivePrices());
    const deadline = new Promise<never>((_resolve, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error('Initial market-data refresh exceeded its startup deadline.'));
      }, INITIAL_QUOTE_REFRESH_DEADLINE_MS);
    });

    void Promise.race([refresh, deadline])
      .catch((error) => reportBackgroundError(dependencies, 'initial-quotes', error))
      .finally(() => {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        dependencies.finishInitialQuoteRefresh();
        if (role === 'guest') dependencies.showGuestBalanceView();
        try {
          dependencies.renderBoardAnalystConsensus();
        } catch (error) {
          reportBackgroundError(dependencies, 'initial-quotes', error);
        }
      });
  };

  const recoverPendingCloudWritesInBackground = (): void => {
    void Promise.resolve()
      .then(() => dependencies.recoverPendingCloudWrites())
      .catch((error) => reportBackgroundError(dependencies, 'pending-cloud-writes', error));
  };

  const synchronizeWorkspaceInBackground = (
    role: AuthenticatedStartupRole,
    secret: string,
    onSnapshotApplied?: () => void
  ): Promise<boolean> => {
    try {
      // Invoke the existing snapshot owner immediately. Its first request/decrypt
      // step starts in this turn, overlapping the synchronous desk setup below.
      const pending = role === 'guest'
        ? dependencies.pullGuestPortfolioSnapshot()
        : secret
          ? dependencies.pullSharedCloudState(onSnapshotApplied)
          : Promise.resolve(true);
      return Promise.resolve(pending)
        .then((result) => result !== false)
        .catch((error) => {
          reportBackgroundError(
            dependencies,
            role === 'guest' ? 'guest-snapshot' : 'shared-cloud-pull',
            error
          );
          return false;
        });
    } catch (error) {
      reportBackgroundError(
        dependencies,
        role === 'guest' ? 'guest-snapshot' : 'shared-cloud-pull',
        error
      );
      return Promise.resolve(false);
    }
  };

  const startApp = async (secret: string): Promise<void> => {
    // Re-arm cloud-write suppression on every startup, including account switches.
    dependencies.beginWorkspaceActivation();
    // Credential validation already established this role and view. Start the
    // corresponding lazy chunks before awaiting account-scoped IndexedDB hydration.
    if (secret) {
      const preparedContext = dependencies.getPreparedStartupContext?.(secret);
      if (preparedContext) {
        dependencies.preloadDeskChunks?.(preparedContext.view, preparedContext.role);
      }
    }

    // This resolves only after the authenticated identity has activated and
    // hydrated its account-scoped IndexedDB workspace. Never pull or render an
    // administrator snapshot before this identity boundary has been crossed.
    if (secret) {
      const authenticatedUser = await dependencies.publishCurrentUser();
      if (authenticatedUser == null) {
        throw new Error('The authenticated account could not be activated. Please retry sign-in.');
      }
    }
    if (!secret) dependencies.clearAccountIdentity();
    if (!secret || dependencies.getAccountRole() === null) {
      await dependencies.initializeOfflineHistoryStorage();
    }

    dependencies.loadBrokerRules();
    dependencies.setGatewaySecret(secret);
    const role = dependencies.getAccountRole();
    const activeView = dependencies.getActiveView?.() || (role === 'guest' ? 'BALANCE' : 'COMBINED');
    const initialTrackedSymbols = new Set(dependencies.getTrackedQuoteSymbols?.() || []);
    const quoteRequestedSymbols = new Set(initialTrackedSymbols);

    let initialQuotesStarted = false;
    let startupUiReady = false;
    let snapshotAppliedBeforeUiReady = false;
    const startInitialQuotesOnce = (): void => {
      if (initialQuotesStarted) return;
      initialQuotesStarted = true;
      startInitialQuoteRefresh(role);
    };
    const handleSnapshotApplied = (): void => {
      // A very fast bundled response may commit before the synchronous desk
      // setup below finishes. Defer quote side-effects until that setup is ready.
      if (!startupUiReady) {
        snapshotAppliedBeforeUiReady = true;
        return;
      }
      if (!initialQuotesStarted) {
        startInitialQuotesOnce();
        return;
      }
      const addedSymbols = (dependencies.getTrackedQuoteSymbols?.() || [])
        .filter((ticker) => !quoteRequestedSymbols.has(ticker));
      if (addedSymbols.length === 0 || !dependencies.refreshNewTrackedQuotes) return;
      addedSymbols.forEach((ticker) => quoteRequestedSymbols.add(ticker));
      void dependencies.refreshNewTrackedQuotes(addedSymbols).catch((error) => {
        reportBackgroundError(dependencies, 'initial-quotes', error);
      });
    };

    // Account storage is active and its local snapshot is already hydrated.
    // Start the bundled admin/guest snapshot now, before remaining desk setup.
    // beginWorkspaceActivation() keeps writes suppressed until this promise settles.
    const workspaceSync = synchronizeWorkspaceInBackground(role, secret, handleSnapshotApplied);

    dependencies.preloadDeskChunks?.(activeView, role);
    if (role !== 'guest') {
      dependencies.importSavedAdminWorkspace();
      dependencies.applyOvernightRollover();
    }

    dependencies.setQuoteRefreshInterval(dependencies.getInitialQuoteRefreshInterval(role));
    dependencies.configureAdminRollover(role === 'admin');

    // Local admin watchlist quotes do not wait for the remote snapshot. If the
    // accepted snapshot adds symbols, handleSnapshotApplied requests only the delta.
    dependencies.beginInitialQuoteRefresh();
    if (role === 'admin' && initialTrackedSymbols.size > 0) startInitialQuotesOnce();
    if (role === 'guest') dependencies.showGuestBalanceView();
    else dependencies.showSavedAdminView();

    dependencies.scrollWorkspace();
    dependencies.hideStartupLoading();
    startupUiReady = true;
    if (snapshotAppliedBeforeUiReady) handleSnapshotApplied();

    // Keep scheduler recovery and PWA readiness gated until the full decrypt,
    // validation, commit, history/migration, and revision path has settled.
    void workspaceSync.then((workspaceSyncAccepted) => {
      // A failed pull has no accepted-snapshot callback; local state stays usable.
      startInitialQuotesOnce();
      if (workspaceSyncAccepted) recoverPendingCloudWritesInBackground();
      dependencies.onWorkspaceSyncSettled?.();
    });
  };

  return { startApp };
}
