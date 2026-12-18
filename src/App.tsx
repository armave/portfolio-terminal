import { emitUiEvent, addUiEventListener, removeUiEventListener, type UiEvent } from './ui/uiEventBus';
import { registerKeyboardShortcuts } from './ui/keyboardShortcuts';
import { useCloudStatus, useCloudSyncStatus, useAnalystConsensus, useBoardTitle } from './ui/uiStateStore';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { lazy, memo, Suspense } from 'preact/compat';
import { AuthModal } from './components/AuthModal';
import { StartupOverlay } from './components/StartupOverlay';
import { DeskLoading } from './components/DeskLoading';
import { ModalLoadingFallback } from './components/ModalLoadingFallback';
import { TickerTabs } from './components/TickerTab';
import { MarketStatusBadge } from './components/MarketStatusBadge';
import { CloudSyncIndicator } from './components/CloudSyncIndicator';
import { ToastViewport } from './components/ToastViewport';
import { InfoMarker } from './components/InfoTooltip';
import { ProjectionsTable } from './components/ProjectionsTable';
import { TableScrollRegion } from './components/TableScrollRegion';
import { EmptyStatePanel } from './components/EmptyStatePanel';
import type { MarginIntelligenceState } from './features/ai/marginIntelligenceState';
import type { AuthUser } from './services/api';
import { portfolioStore, useActiveView, usePortfolioSelector } from './store/portfolioStore';
import { getAccountPermissions } from './domain/accountPermissions';
import { addToast, useToasts } from './ui/notificationStore';
import { getAppLanguage, setAppLanguage, subscribeAppLanguage, translateText } from './services/i18n';
import { PORTFOLIO_BACKUP_FILE_EXTENSION } from './services/portfolioBackupFile';
import { getWorkspaceDisclosurePreferences, saveWorkspaceDisclosurePreferences, type WorkspaceDisclosurePreferences } from './services/storage';
import { useQuoteRefreshInterval } from './ui/useQuoteRefreshInterval';
import { DEFAULT_ADMIN_REFRESH_INTERVAL_MS } from './services/portfolioAutoRefresh';
import { emitBrokerEvent } from './services/brokerEventBus';
import { bindPortfolioBrokerRequestRuntime } from './services/portfolioBrokerRequestRuntime';
import { createPortfolioBrokerDataRuntime } from './services/portfolioBrokerDataRuntime';
import { logSafeDiagnostic } from './services/safeDiagnostics';
import { createSessionIdentityGuard } from './utils/sessionIdentityGuard';
import { createMarginIntelligenceRuntime } from './features/ai/marginIntelligenceRuntime';
import { resolveActivePageRootId, watchPageRenderReadiness } from './services/pageRenderReadiness';
import { readPwaShortcutIntent, resolvePwaShortcutView, stripPwaShortcutIntentFromUrl } from './services/pwaShortcutNavigation';


const MemoTickerTabs = memo(TickerTabs);
const MemoSummaryMetricsGrid = lazy(() =>
  import('./components/SummaryMetricsGrid').then(({ SummaryMetricsGrid }) => ({
    default: memo(SummaryMetricsGrid)
  }))
);
const MemoMarginScenarioOutlook = lazy(() =>
  import('./components/SummaryMetricsGrid').then(({ MarginScenarioOutlook }) => ({
    default: memo(MarginScenarioOutlook)
  }))
);
const MemoMarginSectionNavigation = lazy(() =>
  import('./components/SummaryMetricsGrid').then(({ MarginSectionNavigation }) => ({
    default: memo(MarginSectionNavigation)
  }))
);
const MemoMarginQuoteHeaderMeta = lazy(() =>
  import('./components/SummaryMetricsGrid').then(({ MarginQuoteHeaderMeta }) => ({
    default: memo(MarginQuoteHeaderMeta)
  }))
);
const MemoMarginQuoteProvenancePopover = lazy(() =>
  import('./components/SummaryMetricsGrid').then(({ MarginQuoteProvenancePopover }) => ({
    default: memo(MarginQuoteProvenancePopover)
  }))
);
const PortfolioPerformancePanel = lazy(() =>
  import('./components/PortfolioPerformancePanel').then(({ PortfolioPerformancePanel }) => ({
    default: memo(PortfolioPerformancePanel)
  }))
);
const PortfolioHealthCenter = lazy(() =>
  import('./components/PortfolioHealthCenter').then(({ PortfolioHealthCenter }) => ({
    default: memo(PortfolioHealthCenter)
  }))
);
const MemoProjectionsTable = memo(ProjectionsTable);

const ClosedHistoryDesk = lazy(() =>
  import('./components/ClosedHistoryDesk').then(({ ClosedHistoryDesk }) => ({ default: memo(ClosedHistoryDesk) }))
);
const GuestTrancheHistory = lazy(() =>
  import('./components/GuestTrancheHistory').then(({ GuestTrancheHistory }) => ({ default: memo(GuestTrancheHistory) }))
);
const CashCushionDesk = lazy(() =>
  import('./components/CashCushionDesk').then(({ CashCushionDesk }) => ({ default: memo(CashCushionDesk) }))
);
const SettingsDesk = lazy(() =>
  import('./components/SettingsDesk').then(({ SettingsDesk }) => ({ default: memo(SettingsDesk) }))
);
const MarketInsightsPanel = lazy(() =>
  import('./components/MarketInsightsPanel').then(({ MarketInsightsPanel }) => ({ default: memo(MarketInsightsPanel) }))
);
const ExitComparisonModal = lazy(() =>
  import('./components/ExitComparisonModal').then(({ ExitComparisonModal }) => ({ default: ExitComparisonModal }))
);
const BuyMoreModal = lazy(() =>
  import('./components/BuyMoreModal').then(({ BuyMoreModal }) => ({ default: BuyMoreModal }))
);
const MarginIntelligenceModal = lazy(() =>
  import('./components/MarginIntelligenceModal').then(({ MarginIntelligenceModal }) => ({ default: MarginIntelligenceModal }))
);
const MarketDepthModal = lazy(() =>
  import('./components/MarketDepthModal').then(({ MarketDepthModal }) => ({ default: MarketDepthModal }))
);

interface AppProps {
  onSaveGatewaySecret: (secret: string) => Promise<boolean>;
  onStartFreedomAccountStream: (sessionKey: string) => Promise<boolean>;
}

export function App({ onSaveGatewaySecret, onStartFreedomAccountStream }: AppProps) {
  const [authOpen, setAuthOpen] = useState(false);
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const pendingPwaShortcutRef = useRef(
    typeof window === 'undefined' ? null : readPwaShortcutIntent(window.location.search)
  );
  const [previewReturnBusy, setPreviewReturnBusy] = useState(false);
  const [, setLanguageRevision] = useState(0);
  const [workspaceDisclosurePreferences, setWorkspaceDisclosurePreferences] = useState<WorkspaceDisclosurePreferences>(
    () => getWorkspaceDisclosurePreferences()
  );
  const [performanceHasOpened, setPerformanceHasOpened] = useState(
    () => getWorkspaceDisclosurePreferences().performanceOpen === true
  );
  const permissions = getAccountPermissions(currentUser?.role);

  useEffect(() => {
    const preferences = getWorkspaceDisclosurePreferences();
    setWorkspaceDisclosurePreferences(preferences);
    setPerformanceHasOpened(preferences.performanceOpen === true);
  }, [currentUser?.id, currentUser?.role]);

  const updateWorkspaceDisclosurePreference = (key: keyof WorkspaceDisclosurePreferences, open: boolean) => {
    const next = { ...getWorkspaceDisclosurePreferences(), [key]: open };
    setWorkspaceDisclosurePreferences(next);
    saveWorkspaceDisclosurePreferences(next);
  };
  const backupImportInputRef = useRef<HTMLInputElement>(null);
  const mainWorkspaceRef = useRef<HTMLElement>(null);
  const previousCurrentUserRef = useRef<AuthUser | null>(null);
  const brokerSessionIdentityRef = useRef(createSessionIdentityGuard(null));
  brokerSessionIdentityRef.current.setIdentity(currentUser ? `${currentUser.role}:${currentUser.id}` : null);
  const accountSession = brokerSessionIdentityRef.current.capture();
  const isAccountSessionCurrent = useCallback(
    () => accountSession !== null && brokerSessionIdentityRef.current.isCurrent(accountSession),
    [accountSession?.identity, accountSession?.generation]
  );
  const activeDeskView = useActiveView();
  const isMarginDeskActive = permissions.canViewMarginDesk &&
    !["CASH_CUSHION", "BALANCE", "CLOSED_HISTORY", "GUEST_HISTORY", "SETTINGS"].includes(activeDeskView);
  const isSingleTickerMarginDesk = isMarginDeskActive && activeDeskView !== 'COMBINED';

  useEffect(() => registerKeyboardShortcuts({
    permissions,
    onNavigate: (view) => emitUiEvent('portfolio:set-active-view', { view })
  }), [
    permissions.canViewMarginDesk,
    permissions.canViewClosedHistory,
    permissions.canViewGuestTrancheHistory
  ]);
  const hasMarginPositions = usePortfolioSelector((state) => Object.keys(state.positions || {}).length > 0);
  const emptyStateContext = usePortfolioSelector(
    (state) => ({
      hasCashHoldings: (state.cashCushion?.holdings || []).some((holding) => Number(holding.shares) > 0),
      brokerSnapshotLoaded: state.brokerAccountInfo?.loaded === true,
      brokerSnapshotStatus: state.brokerAccountInfo?.status || ''
    }),
    (previous, next) =>
      previous.hasCashHoldings === next.hasCashHoldings &&
      previous.brokerSnapshotLoaded === next.brokerSnapshotLoaded &&
      previous.brokerSnapshotStatus === next.brokerSnapshotStatus
  );
  const scenarioRefreshIntervalMs = useQuoteRefreshInterval(
    DEFAULT_ADMIN_REFRESH_INTERVAL_MS,
    currentUser?.role === 'guest' ? 'guest' : 'admin'
  );
  const guestHistorySnapshot = usePortfolioSelector(
    (state) => ({
      guestTrancheLedger: state.guestTrancheLedger || [],
      guestPortfolioSnapshot: state.guestPortfolioSnapshot
    }),
    (previous, next) =>
      previous.guestTrancheLedger === next.guestTrancheLedger &&
      previous.guestPortfolioSnapshot === next.guestPortfolioSnapshot
  );
  const emptyStateVisible = !hasMarginPositions && activeDeskView === 'COMBINED';
  const [hasOpenedClosedHistory, setHasOpenedClosedHistory] = useState(false);
  const [hasOpenedGuestHistory, setHasOpenedGuestHistory] = useState(false);
  const [hasOpenedCashCushion, setHasOpenedCashCushion] = useState(false);
  const [hasOpenedSettings, setHasOpenedSettings] = useState(false);
  const [reconciliationRequest, setReconciliationRequest] = useState({ sessionIdentity: '', sessionGeneration: -1, requestId: 0 });
  const shouldRenderClosedHistory = hasOpenedClosedHistory || activeDeskView === 'CLOSED_HISTORY';
  const shouldRenderCashCushion = hasOpenedCashCushion ||
    activeDeskView === 'CASH_CUSHION' ||
    activeDeskView === 'BALANCE';
  // Render Settings on the same navigation update that activates its view.
  // The first-open flag only keeps the section mounted after the user leaves it.
  const shouldRenderSettings = hasOpenedSettings || activeDeskView === 'SETTINGS';




  const { title: boardTitle, showDailyMove, dailyMovePercent, dailyMoveUsdText, marginPtValue, marginPtReturnText, marginPtTitle } = useBoardTitle();
  const [quoteProviderDetailsOpen, setQuoteProviderDetailsOpen] = useState(false);
  const quoteProviderDisclosureRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => setQuoteProviderDetailsOpen(false), [activeDeskView]);
  useEffect(() => {
    if (!quoteProviderDetailsOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const anchor = quoteProviderDisclosureRef.current;
      if (anchor && event.target instanceof Node && !anchor.contains(event.target)) {
        setQuoteProviderDetailsOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setQuoteProviderDetailsOpen(false);
      quoteProviderDisclosureRef.current
        ?.querySelector<HTMLButtonElement>('.ticker-daily-move-trigger')
        ?.focus();
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [quoteProviderDetailsOpen]);
  const analystConsensus = useAnalystConsensus();
  const cloudStatus = useCloudStatus();
  const cloudSyncStatus = useCloudSyncStatus();
  const toasts = useToasts();
  const [startupState, setStartupState] = useState({ visible: true, failed: false, readyRequested: false });
  const [workspaceSyncReady, setWorkspaceSyncReady] = useState(false);
  const [exitComparisonRequest, setExitComparisonRequest] = useState<{ ticker?: string } | null>(null);
  const [buyMoreRequest, setBuyMoreRequest] = useState<{ ticker?: string } | null>(null);
  const [marginIntelligence, setMarginIntelligence] = useState<MarginIntelligenceState | null>(null);
  const [marketDepthTicker, setMarketDepthTicker] = useState<string | null>(null);
  const closeMarginIntelligence = useCallback(() => setMarginIntelligence(null), []);
  const closeExitComparison = useCallback(() => setExitComparisonRequest(null), []);
  const closeBuyMore = useCallback(() => setBuyMoreRequest(null), []);

  useEffect(() => portfolioStore.subscribePersistenceErrors((message) => {
    addToast(translateText(message, getAppLanguage()), 'error');
  }), []);

  const handleReturnFromGuestPreview = useCallback(async () => {
    if (previewReturnBusy) return;
    setPreviewReturnBusy(true);
    try {
      const error = await new Promise<string | undefined>((resolve) => {
        emitUiEvent('auth:admin-preview-return', { resolve });
      });
      if (error) addToast(translateText(error, getAppLanguage()), 'error');
    } catch (error) {
      addToast(
        translateText(error instanceof Error ? error.message : 'Could not return to the administrator workspace.', getAppLanguage()),
        'error'
      );
    } finally {
      setPreviewReturnBusy(false);
    }
  }, [previewReturnBusy]);


  useEffect(() => {
    if (!permissions.canViewMarginDesk) {
      setMarginIntelligence(null);
      return;
    }

    const marginIntelligenceRuntime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => permissions.canViewMarginDesk,
      getPortfolioState: () => portfolioStore.getState(),
      refreshIntervalMs: scenarioRefreshIntervalMs,
      setState: setMarginIntelligence,
      translate: (message) => translateText(message, getAppLanguage())
    });
    const handleMarginIntelligence = (event: UiEvent<{ ticker?: string; refresh?: boolean }>) => {
      void marginIntelligenceRuntime.handleRequest(event.detail);
    };

    addUiEventListener('margin:intelligence-request', handleMarginIntelligence);
    return () => {
      marginIntelligenceRuntime.dispose();
      removeUiEventListener('margin:intelligence-request', handleMarginIntelligence);
    };
  }, [permissions.canViewMarginDesk, scenarioRefreshIntervalMs]);

  // Register shell event listeners synchronously after mount. Startup dispatches
  // auth/loading events immediately after render; passive effects can miss them.
  useLayoutEffect(() => {
    const handleAuthVisibility = (event: UiEvent<{ isOpen: boolean }>) => {
      setAuthOpen(event.detail.isOpen);
    };
    const handleExitComparisonRequest = (event: UiEvent<{ ticker?: string }>) => {
      setExitComparisonRequest(event.detail);
    };
    const handleBuyMoreRequest = (event: UiEvent<{ ticker?: string }>) => {
      setBuyMoreRequest(event.detail);
    };
    const handleMarketDepthRequest = (event: UiEvent<{ ticker: string }>) => {
      if (permissions.isAdmin) setMarketDepthTicker(event.detail.ticker);
    };
    const handleBackupImportRequest = () => {
      if (permissions.canManageBackups) backupImportInputRef.current?.click();
    };
    const handleAuthUserChanged = (event: UiEvent<{ user: AuthUser | null }>) => {
      const user = event.detail.user;
      // Invalidate broker work synchronously, before Preact schedules the state update.
      brokerSessionIdentityRef.current.setIdentity(user ? `${user.role}:${user.id}` : null);
      setMarketDepthTicker(null);
      setExitComparisonRequest(null);
      setWorkspaceSyncReady(false);
      setCurrentUser(user);
      setAppLanguage(user?.language ?? 'en');
    };
    const unsubscribeLanguage = subscribeAppLanguage(() => {
      setLanguageRevision((revision) => revision + 1);
    });
    const handleScrollWorkspace = () => {
      requestAnimationFrame(() => {
        mainWorkspaceRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' });
      });
    };
    addUiEventListener('settings:backup-import-request', handleBackupImportRequest);
    addUiEventListener('app:scroll-workspace', handleScrollWorkspace);
    addUiEventListener('scenario:exit-comparison-request', handleExitComparisonRequest);
    addUiEventListener('scenario:buy-more-request', handleBuyMoreRequest);
    addUiEventListener('market:depth-request', handleMarketDepthRequest);
    addUiEventListener('auth:visibility', handleAuthVisibility);
    addUiEventListener('auth:user-changed', handleAuthUserChanged);
    const handleWorkspaceSyncSettled = () => setWorkspaceSyncReady(true);
    addUiEventListener('app:initial-workspace-sync-settled', handleWorkspaceSyncSettled);
    const handleStartupState = (event: UiEvent<{ visible: boolean; failed: boolean }>) => {
      if (event.detail.visible || event.detail.failed) {
        setStartupState({ ...event.detail, readyRequested: false });
      } else {
        // Startup completion is only a dismissal request. Keep the overlay in
        // place until the active desk has finished mounting and painting.
        setStartupState({ visible: true, failed: false, readyRequested: true });
      }
    };
    addUiEventListener('app:startup-state', handleStartupState);
    return () => {
      removeUiEventListener('settings:backup-import-request', handleBackupImportRequest);
      removeUiEventListener('app:scroll-workspace', handleScrollWorkspace);
      removeUiEventListener('scenario:exit-comparison-request', handleExitComparisonRequest);
      removeUiEventListener('scenario:buy-more-request', handleBuyMoreRequest);
      removeUiEventListener('market:depth-request', handleMarketDepthRequest);
      removeUiEventListener('auth:visibility', handleAuthVisibility);
      removeUiEventListener('auth:user-changed', handleAuthUserChanged);
      removeUiEventListener('app:initial-workspace-sync-settled', handleWorkspaceSyncSettled);
      removeUiEventListener('app:startup-state', handleStartupState);
      unsubscribeLanguage();
    };
  }, [permissions.canManageBackups, permissions.isAdmin]);

  useEffect(() => {
    if (!startupState.readyRequested || startupState.failed) return;

    return watchPageRenderReadiness({
      document,
      getRoot: () =>
        document.getElementById(resolveActivePageRootId(activeDeskView)) ??
        document.getElementById('mainTerminalView'),
      onTimeout: () => {
        console.warn(
          '[Startup Readiness]: The active desk did not finish rendering before the 12-second deadline. ' +
          'Releasing the full-screen overlay; the desk-level loading fallback remains available.'
        );
      },
      onReady: () => setStartupState({ visible: false, failed: false, readyRequested: false })
    });
  }, [activeDeskView, startupState.failed, startupState.readyRequested]);

  // The "startup-state: visible=false" message only requests dismissal. The
  // overlay remains mounted while page readiness is checked; report completion
  // only after Preact has committed the render that removes the overlay.
  useEffect(() => {
    if (!startupState.visible && !startupState.failed) {
      emitUiEvent('app:startup-overlay-dismissed');
    }
  }, [startupState.visible, startupState.failed]);

  useEffect(() => {
    const previousUser = previousCurrentUserRef.current;
    previousCurrentUserRef.current = currentUser;

    // A launcher intent is only a navigation request. Resolve it after the
    // authenticated identity is known, then let the existing role guard and
    // view permissions remain authoritative for every other navigation.
    const shortcutIntent = pendingPwaShortcutRef.current;
    if (currentUser && shortcutIntent) {
      const shortcutView = resolvePwaShortcutView(shortcutIntent, currentUser.role);
      pendingPwaShortcutRef.current = null;
      if (shortcutView) {
        emitUiEvent('portfolio:set-active-view', { view: shortcutView });
        if (typeof window !== 'undefined') {
          window.history.replaceState(
            window.history.state,
            '',
            stripPwaShortcutIntentFromUrl(window.location.href)
          );
        }
        // Do not let the normal first-guest-session Balance default override
        // an explicitly selected, role-validated launcher destination.
        return;
      }
    }

    // A guest may use Settings after signing in, but the sign-in transition itself
    // defaults to Balance unless a valid launcher destination was requested.
    if (currentUser?.role === 'guest' &&
      (previousUser?.id !== currentUser.id || previousUser?.role !== 'guest')) {
      emitUiEvent('portfolio:set-active-view', { view: 'BALANCE' });
    }

    if (currentUser && activeDeskView === 'GUEST_HISTORY' && !permissions.canViewGuestTrancheHistory) {
      emitUiEvent('portfolio:set-active-view', { view: currentUser.role === 'admin' ? 'COMBINED' : 'BALANCE' });
      return;
    }
    if (currentUser?.role === 'guest' &&
      !['CASH_CUSHION', 'BALANCE', 'GUEST_HISTORY', 'SETTINGS'].includes(activeDeskView)) {
      emitUiEvent('portfolio:set-active-view', { view: 'BALANCE' });
    }
    if (activeDeskView === 'CLOSED_HISTORY' && permissions.canViewClosedHistory) setHasOpenedClosedHistory(true);
    if (activeDeskView === 'GUEST_HISTORY' && permissions.canViewGuestTrancheHistory) setHasOpenedGuestHistory(true);
    if (activeDeskView === 'CASH_CUSHION' || activeDeskView === 'BALANCE') setHasOpenedCashCushion(true);
    if (activeDeskView === 'SETTINGS') setHasOpenedSettings(true);
  }, [
    activeDeskView,
    currentUser?.id,
    currentUser?.role,
    permissions.canViewClosedHistory,
    permissions.canViewGuestTrancheHistory
  ]);

  const previousDeskViewRef = useRef(activeDeskView);

  useEffect(() => {
    if (!currentUser || !workspaceSyncReady || startupState.visible || authOpen) return;
    emitUiEvent('portfolio:page-data-demand', { view: activeDeskView, trigger: 'navigation' });
  }, [activeDeskView, authOpen, currentUser?.id, currentUser?.role, startupState.visible, workspaceSyncReady]);

  useEffect(() => {
    const previousView = previousDeskViewRef.current;
    previousDeskViewRef.current = activeDeskView;
    if (previousView === activeDeskView || startupState.visible || authOpen) return;

    // Keep the workspace in view without making navigation wait for a smooth scroll.
    mainWorkspaceRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' });
  }, [activeDeskView, authOpen, startupState.visible]);

  // Broker data reads are session-bound in the broker data runtime. App remains
  // the single owner of portfolio state and injects its account/session boundary.
  useEffect(() => {
    if (currentUser?.role !== 'admin') return;
    const session = brokerSessionIdentityRef.current.capture();
    if (!session) return;

    const brokerDataRuntime = createPortfolioBrokerDataRuntime({
      startAccountStream: onStartFreedomAccountStream,
      getAccountId: () => currentUser?.id || '',
      isSessionCurrent: (requestedSession) => brokerSessionIdentityRef.current.isCurrent(requestedSession),
      getCurrentBrokerExecutions: () => portfolioStore.getState().brokerExecutedTrades || [],
      getClosedTrades: () => portfolioStore.getState().closedTrades || [],
      setBrokerExecutions: (executions) => portfolioStore.setState({ brokerExecutedTrades: executions }),
      emit: emitBrokerEvent,
      logError: (_message, error) => logSafeDiagnostic('error', 'broker-data', error)
    });

    return bindPortfolioBrokerRequestRuntime({
      refreshAccountInfo: () => brokerDataRuntime.refreshAccountInfo(session),
      refreshAccountInfoForWait: () => brokerDataRuntime.loadFreedomAccount(session),
      refreshExecutedTrades: (priority) => brokerDataRuntime.loadExecutedTrades(session, priority),
      refreshExecutedTradesForWait: (priority) => brokerDataRuntime.refreshExecutedTrades(session, priority),
      refreshActiveOrders: () => brokerDataRuntime.loadActiveOrders(session)
    });
  }, [currentUser?.id, currentUser?.role]);


  return (
    <>
      {currentUser?.isImpersonating && (
        <aside
          class="mx-auto mb-3 flex w-full max-w-6xl flex-col gap-3 rounded-xl border border-amber-700/70 bg-amber-950/35 p-3 text-amber-100 shadow-lg sm:flex-row sm:items-center sm:justify-between"
          role="region"
          aria-label={translateText('Guest preview', getAppLanguage())}
          aria-live="polite"
        >
          <div class="min-w-0">
            <p class="text-sm font-bold">{translateText('Guest preview', getAppLanguage())}: {currentUser.name}</p>
            <p class="mt-1 text-xs text-amber-200/80">
              {translateText('Read-only preview', getAppLanguage())}
              {currentUser.impersonatedByName ? ' · ' + currentUser.impersonatedByName : ''}
            </p>
          </div>
          <button
            type="button"
            disabled={previewReturnBusy}
            onClick={() => void handleReturnFromGuestPreview()}
            class="min-h-11 shrink-0 rounded-lg border border-amber-500/70 bg-amber-900/70 px-4 py-2 text-xs font-bold text-amber-50 hover:bg-amber-800 disabled:opacity-50"
          >
            {previewReturnBusy
              ? translateText('Returning to admin…', getAppLanguage())
              : translateText('Return to admin', getAppLanguage())}
          </button>
        </aside>
      )}
      {/* Active Position Header Panel */}
      <main
        ref={mainWorkspaceRef}
        id="mainTerminalView"
        data-workspace-sync-ready={workspaceSyncReady ? 'true' : 'false'}
        aria-label={translateText('Portfolio workspace', getAppLanguage())}
        class="border-card p-4 sm:p-6 pb-20 sm:pb-6 rounded-xl space-y-2 max-w-6xl mx-auto"
      >
        {/* Asset View Tabs */}
        <div
          id="boardHeaderBanner"
          class="board-header-banner sm:sticky sm:top-0 sm:z-30 sm:bg-slate-950/92 sm:backdrop-blur-md border-b border-slate-700/70 pb-3"
        >
          <div class="workspace-header-controls">
            <div class="workspace-header-destinations">
              <div id="tickerTabs" role="group" data-margin-active={isMarginDeskActive && hasMarginPositions ? 'true' : 'false'} aria-label={translateText('Workspace navigation', getAppLanguage())}>
                <MemoTickerTabs isAdmin={permissions.isAdmin} userId={currentUser?.role === 'guest' ? currentUser.id : undefined} />
              </div>
            </div>
            <div class="workspace-header-status" role="group" aria-label={translateText('Market and sync status', getAppLanguage())}>
              <MarketStatusBadge isAdmin={permissions.isAdmin} />
              {permissions.canViewKvStatus && <CloudSyncIndicator compact={permissions.isAdmin} cloudStatus={cloudStatus} cloudSyncStatus={cloudSyncStatus} />}
            </div>
          </div>
        </div>

        {/* Desk content and terminal share a responsive grid. It creates two columns only when both can fit. */}
        <div id="tradingWorkspaceGrid" class="trading-workspace-grid">
          {/* Main Board Content */}
          {permissions.canViewMarginDesk && <div id="mainDeskContainer" class={"space-y-4 " + (!permissions.canViewMarginDesk || ["CASH_CUSHION", "BALANCE", "CLOSED_HISTORY", "GUEST_HISTORY", "SETTINGS"].includes(activeDeskView) ? "hidden" : "")}>
            <div class="desk-content-reveal">

              <div
                id="emptyStatePanel"
                class={"border border-dashed border-slate-700 bg-slate-900/40 rounded-lg p-4 " + (emptyStateVisible ? "" : "hidden")}
              >{emptyStateVisible && (
                <EmptyStatePanel
                  hasCashHoldings={emptyStateContext.hasCashHoldings}
                  brokerSnapshotLoaded={emptyStateContext.brokerSnapshotLoaded}
                  brokerSnapshotStatus={emptyStateContext.brokerSnapshotStatus}
                />
              )}</div>

              <div
                id="boardTitleRow"
                class={"board-title-row " + (emptyStateVisible ? "hidden" : "")}
              >
                {activeDeskView === 'COMBINED' ? (
                  <h1 class="board-title-text min-w-0 text-lg font-bold text-white" id="boardTitle">
                    {boardTitle}
                  </h1>
                ) : (
                  <section
                    id="boardTargetSection"
                    class={"instrument-target-section board-target-section " + (!marginPtValue && !(analystConsensus.text && analystConsensus.className !== 'hidden') ? ' board-target-section--identity-only' : '') + (analystConsensus.text && analystConsensus.className !== 'hidden' ? ' has-analyst-target' : '') + (isSingleTickerMarginDesk ? ' sticky top-0 z-20 bg-slate-950/92 backdrop-blur-md sm:static sm:bg-transparent sm:backdrop-blur-none' : '')}
                    aria-label={translateText('Margin and analyst target information', getAppLanguage())}
                  >
                    <div id="boardTickerIdentity" class={"instrument-target-segment board-ticker-identity justify-center" + (permissions.isAdmin ? ' board-ticker-identity--compact-quote' : '')}>
                      <h1 class="board-title-text min-w-0 text-lg font-bold text-white" id="boardTitle">
                        {boardTitle}
                      </h1>
                      <div ref={quoteProviderDisclosureRef} class="ticker-quote-disclosure-anchor">
                        {typeof dailyMovePercent === 'number' && Number.isFinite(dailyMovePercent) && (
                          <button
                            type="button"
                            class={"ticker-daily-move ticker-daily-move--" + (dailyMovePercent > 0 ? 'positive' : dailyMovePercent < 0 ? 'negative' : 'neutral') + ' ticker-daily-move-trigger'}
                            aria-controls="marginQuoteProvenancePopover"
                            aria-describedby={quoteProviderDetailsOpen ? 'marginQuoteProvenancePopover' : undefined}
                            aria-expanded={quoteProviderDetailsOpen}
                            title={translateText('Click to view quote source and freshness', getAppLanguage())}
                            onClick={() => setQuoteProviderDetailsOpen((open) => !open)}
                          >
                            {(dailyMovePercent > 0 ? '+' : '') + dailyMovePercent.toFixed(2)}%{dailyMoveUsdText ? ' / ' + dailyMoveUsdText : ''} {translateText('DAY', getAppLanguage())} <InfoMarker />
                          </button>
                        )}
                        {permissions.isAdmin && !["COMBINED", "CASH_CUSHION", "BALANCE", "CLOSED_HISTORY", "GUEST_HISTORY", "SETTINGS"].includes(activeDeskView) && (
                          <Suspense fallback={null}>
                            <MemoMarginQuoteProvenancePopover key={activeDeskView} ticker={activeDeskView} open={quoteProviderDetailsOpen} />
                          </Suspense>
                        )}
                      </div>
                      {permissions.isAdmin && !["COMBINED", "CASH_CUSHION", "BALANCE", "CLOSED_HISTORY", "GUEST_HISTORY", "SETTINGS"].includes(activeDeskView) && (
                        <Suspense fallback={null}>
                          <MemoMarginQuoteHeaderMeta key={activeDeskView} ticker={activeDeskView} />
                        </Suspense>
                      )}
                    </div>
                    {marginPtValue && (
                      <div id="boardMarginTarget" class="instrument-target-segment board-target-segment board-target-segment--margin md:justify-start justify-center" title={marginPtTitle}>
                        <span class="instrument-target-label">{translateText('Margin PT', getAppLanguage())}</span>
                        <strong id="boardMarginPtValue" class="instrument-target-value">{marginPtValue}</strong>
                        <span id="boardMarginPtReturn" class="instrument-target-return">{marginPtReturnText}</span>
                      </div>
                    )}
                    <div id="boardAnalystConsensus" class={"instrument-target-segment board-target-segment board-target-segment--analyst md:justify-start justify-center board-analyst-consensus " + (permissions.isAdmin ? 'board-analyst-consensus--admin-compact ' : '') + analystConsensus.className} title={permissions.isAdmin ? undefined : analystConsensus.title}>
                      {analystConsensus.label && analystConsensus.value ? (
                        <>
                          <span class="instrument-target-label">{permissions.isAdmin ? translateText('Analyst target', getAppLanguage()) : analystConsensus.label}</span>
                          <strong class="instrument-target-value">{analystConsensus.value}</strong>
                          {permissions.isAdmin ? (
                            <span
                              class={"instrument-target-return board-target-upside board-target-upside--" + (analystConsensus.upsideTone || 'neutral')}
                              aria-label={typeof analystConsensus.upsidePercent === 'number' && Number.isFinite(analystConsensus.upsidePercent)
                                ? undefined
                                : translateText('Current price unavailable', getAppLanguage())}
                            >
                              {typeof analystConsensus.upsidePercent === 'number' && Number.isFinite(analystConsensus.upsidePercent)
                                ? (analystConsensus.upsidePercent > 0 ? '+' : '') + analystConsensus.upsidePercent.toFixed(1) + '%'
                                : '—'}
                            </span>
                          ) : (
                            analystConsensus.upsideText && (
                              <span class={"instrument-target-return board-target-upside board-target-upside--" + (analystConsensus.upsideTone || 'neutral')}>
                                {analystConsensus.upsideText}
                              </span>
                            )
                          )}
                          {!permissions.isAdmin && typeof analystConsensus.analystCount === 'number' && Number.isFinite(analystConsensus.analystCount) && analystConsensus.analystCount > 0 && (
                            <span class="mt-1 text-[9px] text-slate-500">{translateText('Analysts', getAppLanguage())}: {analystConsensus.analystCount.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US')}</span>
                          )}
                        </>
                      ) : (
                        <span class="board-analyst-consensus__status">{analystConsensus.text}</span>
                      )}
                    </div>
                  </section>
                )}
              </div>



              <div
                id="boardTitleActions"
                class="board-title-actions flex flex-wrap items-center gap-2"
              >
                <div id="boardDailyMove" class={showDailyMove ? "" : "hidden"}></div>
              </div>

              {permissions.isAdmin && activeDeskView === 'COMBINED' && (
                <Suspense fallback={<DeskLoading title={translateText('Preparing portfolio health', getAppLanguage())} message={translateText('Loading source status…', getAppLanguage())} accent="cyan" />}>
                  <PortfolioHealthCenter
                    key={`portfolio-health-${accountSession?.identity ?? 'none'}-${accountSession?.generation ?? -1}`}
                    accountId={currentUser?.id || ''}
                    cloudStatus={cloudStatus}
                    cloudSyncStatus={cloudSyncStatus}
                    onOpenBalance={() => emitUiEvent('portfolio:set-active-view', { view: 'BALANCE' })}
                    onOpenTrades={() => emitUiEvent('portfolio:set-active-view', { view: 'CLOSED_HISTORY' })}
                    onOpenSettings={() => emitUiEvent('portfolio:set-active-view', { view: 'SETTINGS' })}
                    onOpenReconciliation={() => {
                      setReconciliationRequest((current) => ({ sessionIdentity: accountSession?.identity || '', sessionGeneration: accountSession?.generation ?? -1, requestId: current.requestId + 1 }));
                      emitUiEvent('portfolio:set-active-view', { view: 'CLOSED_HISTORY' });
                    }}
                  />
                </Suspense>
              )}

              {permissions.canViewMarginDesk &&
                activeDeskView !== 'COMBINED' &&
                !["CASH_CUSHION", "BALANCE", "CLOSED_HISTORY", "GUEST_HISTORY", "SETTINGS"].includes(activeDeskView) && (
                  <Suspense fallback={null}>
                    <MemoMarginSectionNavigation />
                  </Suspense>
                )}

              <div
                id="portfolioMetricsGrid"
                aria-label={translateText('Portfolio summary metrics', getAppLanguage())}
                class={"portfolio-metrics-grid gap-2 text-xs text-slate-300 " + (emptyStateVisible ? "hidden" : "")}
              >
                {permissions.canViewMarginDesk &&
                  !["CASH_CUSHION", "BALANCE", "CLOSED_HISTORY", "GUEST_HISTORY", "SETTINGS"].includes(activeDeskView) && (
                    <Suspense fallback={<DeskLoading title={translateText('Preparing portfolio metrics', getAppLanguage())} message={translateText('Loading portfolio metrics…', getAppLanguage())} accent="cyan" />}>
                      <MemoSummaryMetricsGrid isAdmin={permissions.isAdmin} />
                    </Suspense>
                  )}
              </div>

              {permissions.isAdmin && activeDeskView === 'COMBINED' && (
                <details
                  class="workspace-disclosure"
                  data-workspace-disclosure="performance"
                  open={workspaceDisclosurePreferences.performanceOpen ?? false}
                  onToggle={(event) => {
                    const open = (event.currentTarget as HTMLDetailsElement).open;
                    updateWorkspaceDisclosurePreference('performanceOpen', open);
                    if (open) {
                      setPerformanceHasOpened(true);
                      emitUiEvent('portfolio:page-data-demand', {
                        view: activeDeskView, trigger: 'section', section: 'performance-history'
                      });
                    }
                  }}
                >
                  <summary>
                    <span>{translateText('Performance history', getAppLanguage())}</span>
                    <span>{translateText('Cash-flow-adjusted portfolio returns', getAppLanguage())}</span>
                  </summary>
                  {(performanceHasOpened || workspaceDisclosurePreferences.performanceOpen === true) && (
                    <div class="workspace-disclosure__content">
                      <Suspense fallback={<DeskLoading title={translateText('Preparing performance', getAppLanguage())} message={translateText('Loading portfolio performance…', getAppLanguage())} accent="cyan" />}>
                        <PortfolioPerformancePanel />
                      </Suspense>
                    </div>
                  )}
                </details>
              )}

              <div id="marginDataWorkspace" class={"margin-data-workspace" + (isSingleTickerMarginDesk ? " margin-data-workspace--single-ticker" : "")}>
                <div id="tickerProjectionsSection" class="workspace-panel" data-workspace-panel="projections">
                {activeDeskView !== 'COMBINED' && (
                  <Suspense fallback={null}>
                    <MemoMarginScenarioOutlook />
                  </Suspense>
                )}
                {/* Projection Table */}
                <TableScrollRegion
                  label={translateText('Portfolio projection by date', getAppLanguage())}
                  id="projectionTableContainer"
                  className={"table-scroll-wrapper overflow-x-auto pt-2 max-w-2xl mx-auto w-full lg:max-w-none " + (emptyStateVisible ? "hidden" : "")}
                >
                  <table aria-label={translateText('Portfolio projection by date', getAppLanguage())} class="projection-table w-full text-xs border-collapse">
                    <caption class="sr-only">{translateText('Projected portfolio net value, fees and commissions (including accrued margin interest), daily margin interest, and balance by date.', getAppLanguage())}</caption>
                    <colgroup>
                      <col class="projection-col-date" />
                      <col class="projection-col-net" />
                      <col class="projection-col-fees" />
                      <col class="projection-col-balance" />
                    </colgroup>
                    <thead>
                      <tr class="border-b border-slate-800 text-slate-400">
                        <th scope="col" class="projection-date-heading py-1 px-1 text-left">{translateText('Date', getAppLanguage())}</th>
                        <th scope="col" class="projection-number-heading py-1 px-1 text-right">{translateText('Net', getAppLanguage())}</th>
                        <th scope="col" class="projection-number-heading py-1 px-1 text-right">{translateText('Fee & Comm.', getAppLanguage())}</th>
                        <th scope="col" class="projection-number-heading py-1 px-1 text-right">{translateText('Balance', getAppLanguage())}</th>
                      </tr>
                    </thead>
                    <tbody
                      id="projectionTableBody"
                      class="divide-y divide-slate-800/60 font-mono"
                    ><MemoProjectionsTable /></tbody>
                  </table>
                </TableScrollRegion>

                </div>
                <div class="workspace-panel workspace-panel--research" data-workspace-panel="research">
                <section
                  id="marketInsightsPanel"
                  class={"market-insights-workspace space-y-4 rounded-lg border border-cyan-900/50 bg-gradient-to-br from-slate-900/80 to-slate-950/90 p-4 shadow-lg shadow-black/10 " + (["CASH_CUSHION", "BALANCE", "CLOSED_HISTORY", "GUEST_HISTORY", "SETTINGS"].includes(activeDeskView) ? "hidden" : "")}
                  aria-label={translateText('Market insights', getAppLanguage())}
                >
                  {activeDeskView === 'COMBINED' || !['CASH_CUSHION', 'BALANCE', 'CLOSED_HISTORY', 'GUEST_HISTORY', 'SETTINGS'].includes(activeDeskView) ? (
                    <Suspense fallback={<DeskLoading title={translateText('Preparing market insights', getAppLanguage())} message={translateText('Loading market data panels…', getAppLanguage())} accent="cyan" />}>
                      <MarketInsightsPanel />
                    </Suspense>
                  ) : null}
                </section>
                </div>
              </div>
            </div>
          </div>}

          {/* Cash Cushion Management Panel */}
          <div id="cashCushionContainer" class={"standard-desk-container desk-view-transition space-y-3 " + (["CASH_CUSHION", "BALANCE"].includes(activeDeskView) ? "" : "hidden")}>
            {shouldRenderCashCushion
              ? <div class="desk-content-reveal"><Suspense fallback={<DeskLoading title={translateText('Preparing balance', getAppLanguage())} message={translateText('Loading holdings and account allocations…', getAppLanguage())} accent="cyan" />}>
                <CashCushionDesk
                  key={`balance-${accountSession?.identity ?? 'none'}-${accountSession?.generation ?? -1}`}
                  showActiveTranches={permissions.canViewActiveTranches}
                  isAdmin={permissions.isAdmin}
                  guestUserId={currentUser?.role === 'guest' ? currentUser.id : undefined}
                  isActive={activeDeskView === 'CASH_CUSHION' || activeDeskView === 'BALANCE'}
                />
              </Suspense></div>
              : <DeskLoading title={translateText('Preparing balance', getAppLanguage())} message={translateText('Loading holdings and account allocations…', getAppLanguage())} accent="cyan" />}
          </div>

          {/* Guest-only assignment history is a standalone destination, separate from Balance. */}
          {permissions.canViewGuestTrancheHistory && <div
            id="guestHistoryContainer"
            class={`standard-desk-container desk-view-transition text-center md:text-left min-w-0 ${activeDeskView === 'GUEST_HISTORY' ? '' : 'hidden'}`}
          >
            {hasOpenedGuestHistory
              ? <div class="desk-content-reveal"><Suspense fallback={<DeskLoading title={translateText('Preparing lots', getAppLanguage())} message={translateText('Loading your assigned tranche history…', getAppLanguage())} accent="purple" />}>
                <GuestTrancheHistory
                  records={guestHistorySnapshot.guestTrancheLedger}
                  activeTranches={guestHistorySnapshot.guestPortfolioSnapshot?.tranches || []}
                />
              </Suspense></div>
              : <DeskLoading title={translateText('Preparing lots', getAppLanguage())} message={translateText('Loading your assigned tranche history…', getAppLanguage())} accent="purple" />}
          </div>}

          {/* Desk-specific content stays within the responsive portfolio workspace. */}


        </div>
        {/* Trades */}
        <div
          id="closedHistoryContainer"
          class={"standard-desk-container desk-view-transition min-w-0 " + (permissions.canViewClosedHistory && activeDeskView === "CLOSED_HISTORY" ? "" : "hidden")}
        >
          {permissions.canViewClosedHistory && shouldRenderClosedHistory
            ? <div class="desk-content-reveal"><Suspense fallback={<DeskLoading
              title={translateText('Preparing trades', getAppLanguage())}
              message={translateText('Restoring saved trades and broker activity…', getAppLanguage())}
              accent="purple"
            />}>
              <ClosedHistoryDesk
                key={`closed-history-${accountSession?.identity ?? 'none'}-${accountSession?.generation ?? -1}`}
                accountId={currentUser?.id || ''}
                canViewCashActivity={currentUser?.role === 'admin'}
                isSessionCurrent={isAccountSessionCurrent}
                isWorkspaceSyncReady={workspaceSyncReady}
                isActive={activeDeskView === 'CLOSED_HISTORY'}
                reconciliationRequestId={reconciliationRequest.sessionIdentity === accountSession?.identity && reconciliationRequest.sessionGeneration === accountSession?.generation ? reconciliationRequest.requestId : 0}
              />
            </Suspense></div>
            : null}
        </div>

        {/* Settings */}
        <div id="settings" class={"standard-desk-container min-w-0 " + (activeDeskView === "SETTINGS" ? "" : "hidden")}>
          {shouldRenderSettings
            ? <div class="desk-content-reveal"><Suspense fallback={<DeskLoading title={translateText('Preparing settings', getAppLanguage())} message={translateText('Loading account access and preferences…', getAppLanguage())} accent="blue" />}>
              <SettingsDesk currentUser={currentUser} />
            </Suspense></div>
            : <DeskLoading title={translateText('Preparing settings', getAppLanguage())} message={translateText('Loading account access and preferences…', getAppLanguage())} accent="blue" />}
        </div>

      </main>

      <nav
        aria-label={translateText('Workspace navigation', getAppLanguage())}
        class="mobile-workspace-nav sm:hidden fixed inset-x-0 bottom-0 z-30 border-t border-slate-800/90 bg-slate-950/95 backdrop-blur-md pb-[env(safe-area-inset-bottom)]"
      >
        {permissions.canViewMarginDesk && (
          <button
            type="button"
            data-mobile-nav-kind="portfolio"
            aria-current={isMarginDeskActive ? 'page' : undefined}
            onClick={() => emitUiEvent('portfolio:set-active-view', { view: 'COMBINED' })}
            class="mobile-workspace-nav__tab min-h-12 min-w-0 flex-1 flex flex-col items-center justify-center gap-1 px-2 text-[0.68rem] font-semibold text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyan-400"
          >
            {translateText('Portfolio', getAppLanguage())}
          </button>
        )}
        <button
          type="button"
          data-mobile-nav-kind="balance"
          aria-current={activeDeskView === 'BALANCE' || activeDeskView === 'CASH_CUSHION' ? 'page' : undefined}
          onClick={() => emitUiEvent('portfolio:set-active-view', { view: 'BALANCE' })}
          class="mobile-workspace-nav__tab min-h-12 min-w-0 flex-1 flex flex-col items-center justify-center gap-1 px-2 text-[0.68rem] font-semibold text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyan-400"
        >
          {translateText('Balance', getAppLanguage())}
        </button>
        {permissions.canViewClosedHistory && (
          <button
            type="button"
            data-mobile-nav-kind="trades"
            aria-current={activeDeskView === 'CLOSED_HISTORY' ? 'page' : undefined}
            onClick={() => emitUiEvent('portfolio:set-active-view', { view: 'CLOSED_HISTORY' })}
            class="mobile-workspace-nav__tab min-h-12 min-w-0 flex-1 flex flex-col items-center justify-center gap-1 px-2 text-[0.68rem] font-semibold text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyan-400"
          >
            {translateText('Trades', getAppLanguage())}
          </button>
        )}
        {permissions.canViewGuestTrancheHistory && (
          <button
            type="button"
            data-mobile-nav-kind="lots"
            aria-current={activeDeskView === 'GUEST_HISTORY' ? 'page' : undefined}
            onClick={() => emitUiEvent('portfolio:set-active-view', { view: 'GUEST_HISTORY' })}
            class="mobile-workspace-nav__tab min-h-12 min-w-0 flex-1 flex flex-col items-center justify-center gap-1 px-2 text-[0.68rem] font-semibold text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyan-400"
          >
            {translateText('Lots', getAppLanguage())}
          </button>
        )}
        <button
          type="button"
          data-mobile-nav-kind="settings"
          aria-current={activeDeskView === 'SETTINGS' ? 'page' : undefined}
          onClick={() => emitUiEvent('portfolio:set-active-view', { view: 'SETTINGS' })}
          class="mobile-workspace-nav__tab min-h-12 min-w-0 flex-1 flex flex-col items-center justify-center gap-1 px-2 text-[0.68rem] font-semibold text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyan-400"
        >
          {translateText('Settings', getAppLanguage())}
        </button>
      </nav>

      {/* Authentication is part of the application tree, not a second Preact root. */}
      <div id="auth-container" class={"auth-overlay " + (authOpen ? "auth-overlay-open" : "")}>
        <AuthModal isOpen={authOpen} onSaveSecret={onSaveGatewaySecret} />
      </div>
      {exitComparisonRequest && <Suspense fallback={<ModalLoadingFallback />}>
        <ExitComparisonModal
          key={`${currentUser?.id || 'local'}:${exitComparisonRequest.ticker || 'portfolio'}`}
          initialTicker={exitComparisonRequest.ticker}
          storageKey={`portfolio-terminal:exit-comparison:v1:${currentUser?.id || 'local'}`}
          onClose={closeExitComparison}
        />
      </Suspense>}
      {buyMoreRequest && <Suspense fallback={<ModalLoadingFallback />}>
        <BuyMoreModal
          key={`${currentUser?.id || 'local'}:${buyMoreRequest.ticker || 'portfolio'}`}
          initialTicker={buyMoreRequest.ticker}
          storageKey={`portfolio-terminal:buy-more:v1:${currentUser?.id || 'local'}`}
          onClose={closeBuyMore}
        />
      </Suspense>}
      {permissions.canViewMarginDesk && marginIntelligence && <Suspense fallback={<ModalLoadingFallback />}><MarginIntelligenceModal data={marginIntelligence} onClose={closeMarginIntelligence} onRefresh={() => emitUiEvent('margin:intelligence-request', { ticker: marginIntelligence.ticker, refresh: true })} /></Suspense>}
      {permissions.isAdmin && marketDepthTicker && <Suspense fallback={<ModalLoadingFallback />}><MarketDepthModal key={`${marketDepthTicker}:${currentUser?.id || ''}`} ticker={marketDepthTicker} sessionKey={`admin:${currentUser?.id || ''}`} onClose={() => setMarketDepthTicker(null)} /></Suspense>}
      <ToastViewport toasts={toasts} />
      {permissions.canManageBackups && <input
        ref={backupImportInputRef}
        type="file"
        id="importFileInput"
        class="hidden"
        accept={PORTFOLIO_BACKUP_FILE_EXTENSION}
        onChange={(event: Event) => {
          const input = event.currentTarget as HTMLInputElement;
          const file = input.files?.[0];
          input.value = '';
          if (file && permissions.canManageBackups) emitUiEvent('settings:backup-import-file', { file });
        }}
      />}
      {startupState.visible && <StartupOverlay
        failed={startupState.failed}
        onRetry={() => emitUiEvent('app:startup-retry', undefined)}
        onContinueOffline={() => emitUiEvent('app:startup-offline', undefined)}
        onRepair={() => emitUiEvent('app:startup-repair', undefined)}
      />}
    </>
  );
}
