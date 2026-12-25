import { emitUiEvent, addUiEventListener, removeUiEventListener, type UiEvent } from '../../ui/uiEventBus';
import { useApplicationRuntime } from '../../ui/ApplicationRuntimeContext';
import { registerKeyboardShortcuts } from '../../ui/keyboardShortcuts';
import { isMarginDeskView, isTickerMarginDeskView, shouldShowPortfolioPerformanceHistory } from '../../ui/tabNavigation';
import { useCloudStatus, useCloudSyncStatus, useAnalystConsensus, useBoardTitle } from '../../ui/uiStateStore';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { MarginIntelligenceState } from '../../features/ai/marginIntelligenceState';
import type { AuthUser } from '../../services/api';
import { portfolioStore, useActiveView, usePortfolioSelector } from '../../store/portfolioStore';
import { getAccountPermissions } from '../../domain/accountPermissions';
import { addToast, useToasts } from '../../ui/notificationStore';
import { getAppLanguage, setAppLanguage, subscribeAppLanguage, translateText } from '../../services/i18n';
import { getWorkspaceDisclosurePreferences, saveWorkspaceDisclosurePreferences, type WorkspaceDisclosurePreferences } from '../../services/storage';
import { useQuoteRefreshInterval } from '../../ui/useQuoteRefreshInterval';
import { DEFAULT_ADMIN_REFRESH_INTERVAL_MS } from '../../services/portfolioAutoRefresh';
import { emitBrokerEvent } from '../../services/brokerEventBus';
import { logSafeDiagnostic } from '../../services/safeDiagnostics';
import { bindPortfolioBrokerRequestRuntime } from '../../services/portfolioBrokerRequestRuntime';
import { createPortfolioBrokerDataRuntime } from '../../services/portfolioBrokerDataRuntime';
import { createSessionIdentityGuard } from '../../utils/sessionIdentityGuard';
import { createMarginIntelligenceRuntime } from '../../features/ai/marginIntelligenceRuntime';
import { resolveActivePageRootId, watchPageRenderReadiness } from '../../services/pageRenderReadiness';
import { readPwaShortcutIntent, stripPwaShortcutIntentFromUrl } from '../../services/pwaShortcutNavigation';
import { getAppShellUserIdentity } from './sessionIdentity';

export type AppShellState = ReturnType<typeof useAppShellState>;

export function useAppShellState() {
  const applicationRuntime = useApplicationRuntime();
  const navigateToView = useCallback((view: string) => {
    void applicationRuntime.navigation.navigate(view);
  }, [applicationRuntime]);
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

  const updateWorkspaceDisclosurePreference = useCallback((key: keyof WorkspaceDisclosurePreferences, open: boolean) => {
    const next = { ...getWorkspaceDisclosurePreferences(), [key]: open };
    setWorkspaceDisclosurePreferences(next);
    saveWorkspaceDisclosurePreferences(next);
  }, []);
  const openPortfolioChart = useCallback(() => {
    setPerformanceHasOpened(true);
    updateWorkspaceDisclosurePreference('performanceOpen', true);
  }, [updateWorkspaceDisclosurePreference]);
  const backupImportInputRef = useRef<HTMLInputElement>(null);
  const previousCurrentUserRef = useRef<AuthUser | null>(null);
  const brokerSessionIdentityRef = useRef(createSessionIdentityGuard(null));
  brokerSessionIdentityRef.current.setIdentity(getAppShellUserIdentity(currentUser));
  const accountSession = brokerSessionIdentityRef.current.capture();
  const isAccountSessionCurrent = useCallback(
    () => accountSession !== null && brokerSessionIdentityRef.current.isCurrent(accountSession),
    [accountSession?.identity, accountSession?.generation]
  );
  const activeDeskView = useActiveView();
  const isMarginDeskActive = permissions.canViewMarginDesk &&
    isMarginDeskView(activeDeskView, permissions.isAdmin);
  const isMarginTickerDeskActive = isTickerMarginDeskView(activeDeskView, permissions.isAdmin);
  const isSingleTickerMarginDesk = isMarginDeskActive && isMarginTickerDeskActive;

  useEffect(() => registerKeyboardShortcuts({
    permissions,
    onNavigate: navigateToView
  }), [
    permissions.canViewMarginDesk,
    permissions.canViewClosedHistory,
    permissions.canViewGuestTrancheHistory,
    applicationRuntime
  ]);
  const marginPositionTickers = usePortfolioSelector(
    (state) => Object.keys(state.positions || {}),
    (previous, next) => previous.length === next.length &&
      previous.every((ticker, index) => ticker === next[index])
  );
  const hasMarginPositions = marginPositionTickers.length > 0;
  const showPortfolioPerformanceHistory = shouldShowPortfolioPerformanceHistory(
    activeDeskView,
    permissions.isAdmin
  );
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
  const marginIntelligenceRefreshGenerationRef = useRef(0);
  const closeMarginIntelligence = useCallback(() => {
    marginIntelligenceRefreshGenerationRef.current += 1;
    setMarginIntelligence(null);
  }, []);
  const refreshMarginIntelligence = useCallback(async () => {
    const requestedReview = marginIntelligence;
    if (!requestedReview || requestedReview.loading) return;

    const generation = ++marginIntelligenceRefreshGenerationRef.current;
    setMarginIntelligence((current) => {
      if (!current || current.scope !== requestedReview.scope || current.ticker !== requestedReview.ticker) return current;
      return {
        ...current,
        loading: true,
        reviewStatus: current.analysis ? 'previous' : 'refreshing',
        error: undefined
      };
    });

    const portfolioDataRefreshed = await applicationRuntime.sync.requestPageData('BALANCE', 'refresh');
    if (generation !== marginIntelligenceRefreshGenerationRef.current) return;

    if (!portfolioDataRefreshed) {
      setMarginIntelligence((current) => {
        if (!current || current.scope !== requestedReview.scope || current.ticker !== requestedReview.ticker) return current;
        return {
          ...current,
          loading: false,
          stale: Boolean(current.analysis) || Boolean(current.stale),
          reviewStatus: current.analysis ? 'previous' : 'failed',
          error: translateText('Portfolio data could not be refreshed. The saved review was not regenerated.', getAppLanguage())
        };
      });
      return;
    }

    // The runtime now reads the accepted canonical PortfolioStore snapshot and
    // separately forces fresh news before generating and validating the review.
    emitUiEvent('margin:intelligence-request', {
      ticker: requestedReview.ticker,
      refresh: true
    });
  }, [applicationRuntime, marginIntelligence]);
  const closeExitComparison = useCallback(() => setExitComparisonRequest(null), []);
  const closeBuyMore = useCallback(() => setBuyMoreRequest(null), []);

  useEffect(() => portfolioStore.subscribePersistenceErrors((message) => {
    addToast(translateText(message, getAppLanguage()), 'error');
  }), []);

  const handleReturnFromGuestPreview = useCallback(async () => {
    if (previewReturnBusy) return;
    setPreviewReturnBusy(true);
    try {
      await applicationRuntime.auth.returnToAdminPreview();
    } catch (error) {
      logSafeDiagnostic('warn', 'auth', error);
      addToast(translateText('Could not return to the administrator workspace.', getAppLanguage()), 'error');
    } finally {
      setPreviewReturnBusy(false);
    }
  }, [applicationRuntime, previewReturnBusy]);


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
    const handleAuthUserChanged = (user: AuthUser | null) => {
      // Invalidate broker work synchronously, before Preact schedules the state update.
      brokerSessionIdentityRef.current.setIdentity(user ? `${user.role}:${user.id}` : null);
      marginIntelligenceRefreshGenerationRef.current += 1;
      setMarginIntelligence(null);
      setMarketDepthTicker(null);
      setExitComparisonRequest(null);
      setWorkspaceSyncReady(false);
      setCurrentUser(user);
      setAppLanguage(user?.language ?? 'en');
    };
    const unsubscribeLanguage = subscribeAppLanguage(() => {
      setLanguageRevision((revision) => revision + 1);
    });
    addUiEventListener('settings:backup-import-request', handleBackupImportRequest);
    addUiEventListener('scenario:exit-comparison-request', handleExitComparisonRequest);
    addUiEventListener('scenario:buy-more-request', handleBuyMoreRequest);
    addUiEventListener('market:depth-request', handleMarketDepthRequest);
    addUiEventListener('auth:visibility', handleAuthVisibility);
    const unsubscribeAuthUser = applicationRuntime.auth.subscribe(handleAuthUserChanged);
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
      removeUiEventListener('scenario:exit-comparison-request', handleExitComparisonRequest);
      removeUiEventListener('scenario:buy-more-request', handleBuyMoreRequest);
      removeUiEventListener('market:depth-request', handleMarketDepthRequest);
      removeUiEventListener('auth:visibility', handleAuthVisibility);
      unsubscribeAuthUser();
      removeUiEventListener('app:initial-workspace-sync-settled', handleWorkspaceSyncSettled);
      removeUiEventListener('app:startup-state', handleStartupState);
      unsubscribeLanguage();
    };
  }, [applicationRuntime, permissions.canManageBackups, permissions.isAdmin]);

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
      const shortcutView = applicationRuntime.navigation.resolveShortcut(shortcutIntent);
      pendingPwaShortcutRef.current = null;
      if (shortcutView) {
        navigateToView(shortcutView);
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
      navigateToView('BALANCE');
    }

    if (currentUser && activeDeskView === 'GUEST_HISTORY' && !permissions.canViewGuestTrancheHistory) {
      navigateToView(currentUser.role === 'admin' ? 'COMBINED' : 'BALANCE');
      return;
    }
    if (currentUser?.role === 'guest' &&
      !['CASH_CUSHION', 'BALANCE', 'GUEST_HISTORY', 'SETTINGS'].includes(activeDeskView)) {
      navigateToView('BALANCE');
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
    void applicationRuntime.sync.requestPageData(activeDeskView, 'navigation');
  }, [activeDeskView, applicationRuntime, authOpen, currentUser?.id, currentUser?.role, startupState.visible, workspaceSyncReady]);

  useEffect(() => {
    const previousView = previousDeskViewRef.current;
    previousDeskViewRef.current = activeDeskView;
    if (previousView === activeDeskView || startupState.visible || authOpen) return;

    // Keep the workspace in view without making navigation wait for a smooth scroll.
    applicationRuntime.navigation.scrollWorkspace();
  }, [activeDeskView, applicationRuntime, authOpen, startupState.visible]);

  // Broker data reads are session-bound in the broker data runtime. App remains
  // the single owner of portfolio state and injects its account/session boundary.
  useEffect(() => {
    if (currentUser?.role !== 'admin') return;
    const session = brokerSessionIdentityRef.current.capture();
    if (!session) return;

    const brokerDataRuntime = createPortfolioBrokerDataRuntime({
      startAccountStream: (sessionKey) => applicationRuntime.marketData.startFreedomAccountStream(sessionKey),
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
      refreshAccountInfoForWait: (force) => brokerDataRuntime.refreshAccountInfo(session, force),
      refreshExecutedTrades: (priority) => brokerDataRuntime.loadExecutedTrades(session, priority),
      refreshExecutedTradesForWait: (priority) => brokerDataRuntime.refreshExecutedTrades(session, priority),
      refreshActiveOrders: () => brokerDataRuntime.loadActiveOrders(session)
    });
  }, [currentUser?.id, currentUser?.role]);


  return {
    applicationRuntime,
    navigateToView,
    currentUser,
    previewReturnBusy,
    workspaceDisclosurePreferences,
    performanceHasOpened,
    setPerformanceHasOpened,
    permissions,
    updateWorkspaceDisclosurePreference,
    openPortfolioChart,
    accountSession,
    isAccountSessionCurrent,
    activeDeskView,
    isMarginDeskActive,
    isMarginTickerDeskActive,
    isSingleTickerMarginDesk,
    hasMarginPositions,
    showPortfolioPerformanceHistory,
    emptyStateContext,
    guestHistorySnapshot,
    emptyStateVisible,
    hasOpenedGuestHistory,
    reconciliationRequest,
    setReconciliationRequest,
    shouldRenderClosedHistory,
    shouldRenderCashCushion,
    shouldRenderSettings,
    boardTitle,
    showDailyMove,
    dailyMovePercent,
    dailyMoveUsdText,
    marginPtValue,
    marginPtReturnText,
    marginPtTitle,
    quoteProviderDetailsOpen,
    setQuoteProviderDetailsOpen,
    quoteProviderDisclosureRef,
    analystConsensus,
    cloudStatus,
    cloudSyncStatus,
    workspaceSyncReady,
    handleReturnFromGuestPreview,
    authOpen,
    backupImportInputRef,
    toasts,
    startupState,
    exitComparisonRequest,
    buyMoreRequest,
    marginIntelligence,
    marketDepthTicker,
    setMarketDepthTicker,
    closeMarginIntelligence,
    refreshMarginIntelligence,
    closeExitComparison,
    closeBuyMore
  };
}
