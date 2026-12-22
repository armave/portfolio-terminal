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
    if (role === 'guest') {
      return Promise.resolve()
        .then(() => dependencies.pullGuestPortfolioSnapshot())
        .then((result) => result !== false)
        .catch((error) => {
          reportBackgroundError(dependencies, 'guest-snapshot', error);
          return false;
        });
    }
    if (secret) {
      return Promise.resolve()
        .then(() => dependencies.pullSharedCloudState(onSnapshotApplied))
        .then((result) => result !== false)
        .catch((error) => {
          reportBackgroundError(dependencies, 'shared-cloud-pull', error);
          return false;
        });
    }
    return Promise.resolve(true);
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
    // Resolve identity and activate its account-scoped storage before reading rules.
    // Offline history is initialized only after we know no account workspace applies.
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
    dependencies.preloadDeskChunks?.(activeView, role);
    if (role !== 'guest') {
      dependencies.importSavedAdminWorkspace();
      dependencies.applyOvernightRollover();
    }

    dependencies.setQuoteRefreshInterval(dependencies.getInitialQuoteRefreshInterval(role));
    dependencies.configureAdminRollover(role === 'admin');

    // Avoid duplicate per-ticker analyst requests while the initial quote batch
    // already includes deep data for the tracked symbols.
    dependencies.beginInitialQuoteRefresh();
    if (role === 'guest') dependencies.showGuestBalanceView();
    else dependencies.showSavedAdminView();

    dependencies.scrollWorkspace();

    // Local/account workspace and its initial cloud/guest snapshot are ready.
    // Live quotes and cloud-write recovery continue without blocking navigation.
    dependencies.hideStartupLoading();
    const initialTrackedSymbols = new Set(dependencies.getTrackedQuoteSymbols?.() || []);
    const quoteRequestedSymbols = new Set(initialTrackedSymbols);
    let initialQuotesStarted = false;
    const startInitialQuotesOnce = (): void => {
      if (initialQuotesStarted) return;
      initialQuotesStarted = true;
      startInitialQuoteRefresh(role);
    };
    const handleSnapshotApplied = (): void => {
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
    // Local administrator state was loaded only after the authenticated identity
    // activated its account-scoped IndexedDB partition. Fetch its tracked quotes
    // immediately while the bundled cloud snapshot is applied in parallel.
    if (role === 'admin' && initialTrackedSymbols.size > 0) startInitialQuotesOnce();
    const workspaceSync = synchronizeWorkspaceInBackground(role, secret, handleSnapshotApplied);
    // Start the initial quote-only pass as soon as an authoritative cloud snapshot
    // (or confirmed empty baseline) has been committed. Scheduler work and queued
    // cloud writes remain gated until the complete pull/migration flow settles.
    void workspaceSync.then((workspaceSyncAccepted) => {
      // A failed pull has no accepted-snapshot callback; keep the saved local view usable.
      startInitialQuotesOnce();
      // A timeout, HTTP failure, or protected conflict is not a valid revision
      // baseline. Keep queued local writes suppressed until a later pull succeeds.
      if (workspaceSyncAccepted) recoverPendingCloudWritesInBackground();
      dependencies.onWorkspaceSyncSettled?.();
    });
  };

  return { startApp };
}
