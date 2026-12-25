import { isMarginWorkspaceView } from '../../ui/tabNavigation';
import { lazy, memo, Suspense } from 'preact/compat';
import { DeskLoading } from '../../components/DeskLoading';
import { MobileWorkspaceNavigation, TickerTabs } from '../../components/TickerTab';
import { MarketStatusBadge } from '../../components/MarketStatusBadge';
import { CloudSyncIndicator } from '../../components/CloudSyncIndicator';
import { InfoMarker } from '../../components/InfoTooltip';
import { ProjectionsTable } from '../../components/ProjectionsTable';
import { TableScrollRegion } from '../../components/TableScrollRegion';
import { EmptyStatePanel } from '../../components/EmptyStatePanel';
import { getAppLanguage, translateText } from '../../services/i18n';
import { AppModalHost } from './AppModalHost';
import type { AppShellState } from './useAppShellState';

const MemoTickerTabs = memo(TickerTabs);
const MemoSummaryMetricsGrid = lazy(() =>
  import('../../components/SummaryMetricsGrid').then(({ SummaryMetricsGrid }) => ({
    default: memo(SummaryMetricsGrid)
  }))
);
const MemoMarginScenarioOutlook = lazy(() =>
  import('../../components/MarginScenarioOutlook').then(({ MarginScenarioOutlook }) => ({
    default: memo(MarginScenarioOutlook)
  }))
);
const MemoMarginSectionNavigation = lazy(() =>
  import('../../components/MarginSectionNavigation').then(({ MarginSectionNavigation }) => ({
    default: memo(MarginSectionNavigation)
  }))
);
const MemoMarginQuoteHeaderMeta = lazy(() =>
  import('../../components/MarginQuoteHeaderMeta').then(({ MarginQuoteHeaderMeta }) => ({
    default: memo(MarginQuoteHeaderMeta)
  }))
);
const MemoMarginQuoteProvenancePopover = lazy(() =>
  import('../../components/MarginQuoteHeaderMeta').then(({ MarginQuoteProvenancePopover }) => ({
    default: memo(MarginQuoteProvenancePopover)
  }))
);
const PortfolioPerformancePanel = lazy(() =>
  import('../../components/PortfolioPerformancePanel').then(({ PortfolioPerformancePanel }) => ({
    default: memo(PortfolioPerformancePanel)
  }))
);
const PortfolioHealthCenter = lazy(() =>
  import('../../components/PortfolioHealthCenter').then(({ PortfolioHealthCenter }) => ({
    default: memo(PortfolioHealthCenter)
  }))
);
const MemoProjectionsTable = memo(ProjectionsTable);

const ClosedHistoryDesk = lazy(() =>
  import('../../components/ClosedHistoryDesk').then(({ ClosedHistoryDesk }) => ({ default: memo(ClosedHistoryDesk) }))
);
const GuestTrancheHistory = lazy(() =>
  import('../../components/GuestTrancheHistory').then(({ GuestTrancheHistory }) => ({ default: memo(GuestTrancheHistory) }))
);
const CashCushionDesk = lazy(() =>
  import('../../components/CashCushionDesk').then(({ CashCushionDesk }) => ({ default: memo(CashCushionDesk) }))
);
const SettingsDesk = lazy(() =>
  import('../../components/SettingsDesk').then(({ SettingsDesk }) => ({ default: memo(SettingsDesk) }))
);
const MarketInsightsPanel = lazy(() =>
  import('../../components/MarketInsightsPanel').then(({ MarketInsightsPanel }) => ({ default: memo(MarketInsightsPanel) }))
);



export function AppShellView({ shell }: { shell: AppShellState }) {
  const {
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
    handleReturnFromGuestPreview
  } = shell;
  return (
    <>
      {currentUser?.isImpersonating && (
        <aside
          class="mx-auto mb-3 flex w-full max-w-[96rem] flex-col gap-3 rounded-xl border border-amber-700/70 bg-amber-950/35 p-3 text-amber-100 shadow-lg sm:flex-row sm:items-center sm:justify-between"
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
        id="mainTerminalView"
        data-workspace-sync-ready={workspaceSyncReady ? 'true' : 'false'}
        aria-label={translateText('Portfolio workspace', getAppLanguage())}
        class="main-terminal-view border-card p-4 sm:p-6 pb-20 sm:pb-6 rounded-xl space-y-2 mx-auto"
      >
        {/* Asset View Tabs */}
        <div
          id="boardHeaderBanner"
          class="board-header-banner sm:sticky sm:top-0 sm:z-30 sm:bg-slate-950/92 sm:backdrop-blur-md border-b border-slate-700/70"
        >
          <div class="workspace-header-controls">
            <div id="tickerTabs" role="group" data-margin-active={isMarginDeskActive && hasMarginPositions ? 'true' : 'false'} aria-label={translateText('Workspace navigation', getAppLanguage())}>
              <MemoTickerTabs isAdmin={permissions.isAdmin} userId={currentUser?.role === 'guest' ? currentUser.id : undefined} />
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
          {permissions.canViewMarginDesk && <div id="mainDeskContainer" class={"space-y-4 " + (!permissions.canViewMarginDesk || !isMarginWorkspaceView(activeDeskView) ? "hidden" : "")}>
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
                        {permissions.isAdmin && isMarginTickerDeskActive && (
                          <Suspense fallback={null}>
                            <MemoMarginQuoteProvenancePopover key={activeDeskView} ticker={activeDeskView} open={quoteProviderDetailsOpen} />
                          </Suspense>
                        )}
                      </div>
                      {permissions.isAdmin && isMarginTickerDeskActive && (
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
                    onOpenBalance={() => navigateToView('BALANCE')}
                    onOpenTrades={() => navigateToView('CLOSED_HISTORY')}
                    onOpenSettings={() => navigateToView('SETTINGS')}
                    onOpenReconciliation={() => {
                      setReconciliationRequest((current) => ({ sessionIdentity: accountSession?.identity || '', sessionGeneration: accountSession?.generation ?? -1, requestId: current.requestId + 1 }));
                      navigateToView('CLOSED_HISTORY');
                    }}
                  />
                </Suspense>
              )}

              {permissions.canViewMarginDesk &&
                activeDeskView !== 'COMBINED' &&
                isMarginWorkspaceView(activeDeskView) && (
                  <Suspense fallback={null}>
                    <MemoMarginSectionNavigation onOpenPortfolioChart={openPortfolioChart} />
                  </Suspense>
                )}

              <div
                id="portfolioMetricsGrid"
                aria-label={translateText('Portfolio summary metrics', getAppLanguage())}
                class={"portfolio-metrics-grid gap-2 text-xs text-slate-300 " + (emptyStateVisible ? "hidden" : "")}
              >
                {permissions.canViewMarginDesk &&
                  isMarginWorkspaceView(activeDeskView) && (
                    <Suspense fallback={<DeskLoading title={translateText('Preparing portfolio metrics', getAppLanguage())} message={translateText('Loading portfolio metrics…', getAppLanguage())} accent="cyan" />}>
                      <MemoSummaryMetricsGrid isAdmin={permissions.isAdmin} />
                    </Suspense>
                  )}
              </div>

              {showPortfolioPerformanceHistory && (
                <details
                  id="portfolioPerformanceHistory"
                  class="workspace-disclosure"
                  data-workspace-disclosure="performance"
                  open={workspaceDisclosurePreferences.performanceOpen ?? false}
                  onToggle={(event) => {
                    const open = (event.currentTarget as HTMLDetailsElement).open;
                    updateWorkspaceDisclosurePreference('performanceOpen', open);
                    if (open) {
                      setPerformanceHasOpened(true);
                      void applicationRuntime.sync.requestPageData(activeDeskView, 'section', 'performance-history');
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
                        <PortfolioPerformancePanel isAdmin={permissions.isAdmin} />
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
                  className={"projection-table-container table-scroll-wrapper overflow-x-auto pt-2 max-w-2xl mx-auto w-full lg:max-w-none " + (emptyStateVisible ? "hidden" : "")}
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
                  class={"market-insights-workspace space-y-4 rounded-lg border border-cyan-900/50 bg-gradient-to-br from-slate-900/80 to-slate-950/90 p-4 shadow-lg shadow-black/10 " + (!isMarginWorkspaceView(activeDeskView) ? "hidden" : "")}
                  aria-label={translateText('Market insights', getAppLanguage())}
                >
                  {isMarginWorkspaceView(activeDeskView) ? (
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

      <MobileWorkspaceNavigation
        isAdmin={permissions.isAdmin}
        canViewGuestHistory={permissions.canViewGuestTrancheHistory}
      />

      <AppModalHost shell={shell} />

    </>
  );
}
