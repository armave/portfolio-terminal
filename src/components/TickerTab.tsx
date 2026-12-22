import { memo } from 'preact/compat';
import { useEffect, useRef, useState } from 'preact/hooks';
import { getMobileWorkspaceNavigationViews, getWorkspaceNavigationViews, isBalanceDeskView, isMarginDeskView, resolveMobileWorkspaceNavigationView, resolveTabNavigationIndex, shouldRefreshQuotesOnNavigation } from '../ui/tabNavigation';
import { useActiveView, usePortfolioSelector } from '../store/portfolioStore';
import {
  calculatePortfolioValuation,
  isBrokerAccountBalanceProvisional,
  isValidSignedAccountBalance
} from '../domain/portfolioValuation';
import { emitBrokerEvent } from '../services/brokerEventBus';
import { emitUiEvent } from '../ui/uiEventBus';
import { calculateGuestPersonalEquity, getGuestAssignedCashHoldings, getGuestHoldingValuation } from '../domain/guestPortfolio';
import { getAppLanguage, subscribeAppLanguage, translateText } from '../services/i18n';
import { formatPortfolioEquityBadge } from '../ui/portfolioEquityBadge';
import { prefetchWorkspaceDesk } from '../ui/workspaceDeskPrefetch';
import type { PortfolioState } from '../types/portfolio';

type WorkspaceNavigationIconName = 'margin' | 'portfolio' | 'balance' | 'trades' | 'lots' | 'settings';

function WorkspaceNavigationIcon({ name }: { name: WorkspaceNavigationIconName }) {
  const paths: Record<WorkspaceNavigationIconName, string> = {
    margin: 'M4 19V5 M9 19V10 M14 19V6 M19 19V3 M3 19H21',
    portfolio: 'M4 4H11V11H4Z M13 4H20V11H13Z M4 13H11V20H4Z M13 13H20V20H13Z',
    balance: 'M4 7.5H20A1.5 1.5 0 0 1 21.5 9V18A2 2 0 0 1 19.5 20H4.5A2.5 2.5 0 0 1 2 17.5V6A2 2 0 0 1 4 4H18 M2 8H21.5 M16 14H18',
    trades: 'M4 7H20 M16 3L20 7L16 11 M20 17H4 M8 13L4 17L8 21',
    lots: 'M12 3L21 8L12 13L3 8L12 3Z M3 12L12 17L21 12 M3 16L12 21L21 16',
    settings: 'M12 8.5A3.5 3.5 0 1 0 12 15.5A3.5 3.5 0 1 0 12 8.5 M19.4 15A1.7 1.7 0 0 0 19.7 16.9L19.8 17L17 19.8L16.9 19.7A1.7 1.7 0 0 0 15 19.4A1.7 1.7 0 0 0 13.8 21H10.2A1.7 1.7 0 0 0 9 19.4A1.7 1.7 0 0 0 7.1 19.7L7 19.8L4.2 17L4.3 16.9A1.7 1.7 0 0 0 4.6 15A1.7 1.7 0 0 0 3 13.8V10.2A1.7 1.7 0 0 0 4.6 9A1.7 1.7 0 0 0 4.3 7.1L4.2 7L7 4.2L7.1 4.3A1.7 1.7 0 0 0 9 4.6A1.7 1.7 0 0 0 10.2 3H13.8A1.7 1.7 0 0 0 15 4.6A1.7 1.7 0 0 0 16.9 4.3L17 4.2L19.8 7L19.7 7.1A1.7 1.7 0 0 0 19.4 9A1.7 1.7 0 0 0 21 10.2V13.8A1.7 1.7 0 0 0 19.4 15Z'
  };
  return <svg class="workspace-nav-button__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d={paths[name]} /></svg>;
}

function workspaceNavigationButtonClass(active: boolean, ticker = false): string {
  return 'workspace-nav-button' +
    (active ? ' workspace-nav-button--active' : '') +
    (ticker ? ' workspace-nav-button--ticker' : '');
}


function requestNavigationQuoteRefresh(): Promise<void> {
  return new Promise<void>((resolve) => {
    emitUiEvent('portfolio:refresh-live-prices', { resolve });
  });
}

/** Keep header and phone destinations on the same role-aware navigation path. */
function selectWorkspaceNavigationView(
  currentView: string,
  nextView: string,
  isAdmin: boolean,
  canViewGuestHistory: boolean,
  onRefreshQuotes: () => void
): void {
  if (!isAdmin && nextView !== 'BALANCE' && nextView !== 'SETTINGS' &&
      !(canViewGuestHistory && nextView === 'GUEST_HISTORY')) return;

  const refreshQuotes = shouldRefreshQuotesOnNavigation(currentView, nextView, isAdmin);
  emitUiEvent('portfolio:set-active-view', { view: nextView });
  if (refreshQuotes) onRefreshQuotes();
}

export const TickerTabs = memo(function TickerTabs({
  isAdmin = false,
  userId
}: {
  isAdmin?: boolean;
  userId?: string;
} = {}) {
  const tickers = usePortfolioSelector(selectPositionTickers, areTickerListsEqual);
  const activeView = useActiveView();
  const canViewGuestHistory = !isAdmin && Boolean(userId);
  const selectView = (view: string) => selectWorkspaceNavigationView(
    activeView,
    view,
    isAdmin,
    canViewGuestHistory,
    () => { void requestNavigationQuoteRefresh(); }
  );
  const prefetchView = (view: string) => prefetchWorkspaceDesk(view, isAdmin);

  const isCushionActive = activeView === 'CASH_CUSHION' || activeView === 'BALANCE';
  const isClosedHistoryActive = activeView === 'CLOSED_HISTORY';
  const isGuestHistoryActive = activeView === 'GUEST_HISTORY';
  const isSettingsActive = activeView === 'SETTINGS';
  const isMarginDeskActive = isMarginDeskView(activeView, isAdmin);

  // Margin requests active orders only when entering the Margin workspace.
  useEffect(() => {
    if (isMarginDeskActive) emitBrokerEvent('broker:request-active-orders');
  }, [isMarginDeskActive]);

  const navigationViews = getWorkspaceNavigationViews(tickers, isAdmin, canViewGuestHistory);
  const navigationSignature = navigationViews.join('|');
  const balanceNavIndex = navigationViews.indexOf('BALANCE');
  const guestHistoryNavIndex = navigationViews.indexOf('GUEST_HISTORY');
  const closedHistoryNavIndex = navigationViews.indexOf('CLOSED_HISTORY');
  const settingsNavIndex = navigationViews.indexOf('SETTINGS');
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleTabKeyDown = (event: KeyboardEvent) => {
    const currentButton = event.currentTarget as HTMLButtonElement;
    const visibleButtons = tabButtonRefs.current.filter(
      (button): button is HTMLButtonElement => Boolean(button?.getClientRects().length)
    );
    const currentIndex = visibleButtons.indexOf(currentButton);
    const nextIndex = resolveTabNavigationIndex(currentIndex, visibleButtons.length, event.key);
    if (nextIndex === null) return;

    const nextButton = visibleButtons[nextIndex];
    const nextView = nextButton.dataset.navView;
    if (!nextView) return;

    event.preventDefault();
    nextButton.focus({ preventScroll: true });
    nextButton.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
    selectView(nextView);
  };

  // Keep programmatic, deep-link and PWA navigation selections visible in the
  // independently scrollable ticker rail without taking ownership of the view.
  useEffect(() => {
    const activeButton = tabButtonRefs.current.find(
      (button) => button?.dataset.navView === activeView && Boolean(button.getClientRects().length)
    );
    activeButton?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
  }, [activeView, navigationSignature]);

  return (
    <>
      <div class="workspace-nav-primary-list">
        {isAdmin && tickers.length > 1 && (
          <button
            type="button"
            onPointerEnter={() => prefetchView('COMBINED')}
            onFocus={() => prefetchView('COMBINED')}
            onClick={() => selectView('COMBINED')}
            aria-label={translateText('COMBINED PORTFOLIO', getAppLanguage())}
            aria-pressed={activeView === 'COMBINED'}
            aria-current={activeView === 'COMBINED' ? 'page' : undefined}
            class={workspaceNavigationButtonClass(activeView === 'COMBINED')}
            data-nav-tab="true"
            data-nav-kind="portfolio"
            data-nav-view="COMBINED"
            data-nav-index={0}
            ref={(element) => { tabButtonRefs.current[0] = element; }}
            onKeyDown={handleTabKeyDown}
            title={translateText('COMBINED PORTFOLIO', getAppLanguage())}
          >
            <WorkspaceNavigationIcon name="portfolio" />
            <span class="workspace-nav-button__label workspace-nav-label--desktop">{translateText('COMBINED PORTFOLIO', getAppLanguage())}</span>
            <span class="workspace-nav-button__label workspace-nav-label--mobile">{translateText('Portfolio', getAppLanguage())}</span>
          </button>
        )}

        {isAdmin && tickers.length === 1 && (
          <button
            type="button"
            onPointerEnter={() => prefetchView(tickers[0])}
            onFocus={() => prefetchView(tickers[0])}
            onClick={() => selectView(tickers[0])}
            aria-label={translateText('Portfolio', getAppLanguage())}
            aria-pressed={isMarginDeskActive}
            aria-current={isMarginDeskActive ? 'page' : undefined}
            class={workspaceNavigationButtonClass(isMarginDeskActive)}
            data-nav-tab="true"
            data-nav-kind="portfolio"
            data-nav-view={tickers[0]}
            data-nav-index={0}
            ref={(element) => { tabButtonRefs.current[0] = element; }}
            onKeyDown={handleTabKeyDown}
            title={translateText('Portfolio', getAppLanguage())}
          >
            <WorkspaceNavigationIcon name="portfolio" />
            <span class="workspace-nav-button__label">{translateText('Portfolio', getAppLanguage())}</span>
          </button>
        )}

        {isAdmin && tickers.length === 0 && (
          <button
            type="button"
            data-nav-tab="true"
            data-nav-kind="margin"
            data-nav-view="COMBINED"
            data-nav-index={0}
            ref={(element) => { tabButtonRefs.current[0] = element; }}
            onKeyDown={handleTabKeyDown}
            onPointerEnter={() => prefetchView('COMBINED')}
            onFocus={() => prefetchView('COMBINED')}
            onClick={() => selectView('COMBINED')}
            aria-label={translateText('COMBINED PORTFOLIO', getAppLanguage())}
            aria-pressed={isMarginDeskActive}
            aria-current={isMarginDeskActive ? 'page' : undefined}
            class={workspaceNavigationButtonClass(isMarginDeskActive)}
            title={translateText('MARGIN DESK', getAppLanguage())}
          >
            <WorkspaceNavigationIcon name="margin" />
            <span class="workspace-nav-button__label">{translateText('MARGIN DESK', getAppLanguage())}</span>
          </button>
        )}

        <button
          type="button"
          onPointerEnter={() => prefetchView('BALANCE')}
          onFocus={() => prefetchView('BALANCE')}
          onClick={() => selectView('BALANCE')}
          aria-label={translateText('Balance', getAppLanguage())}
          aria-pressed={isCushionActive}
          aria-current={isCushionActive ? 'page' : undefined}
          class={workspaceNavigationButtonClass(isCushionActive)}
          data-nav-tab="true"
          data-nav-kind="balance"
          data-nav-view="BALANCE"
          data-nav-index={balanceNavIndex}
          ref={(element) => { tabButtonRefs.current[balanceNavIndex] = element; }}
          onKeyDown={handleTabKeyDown}
          title={translateText('Balance', getAppLanguage())}
        >
          <WorkspaceNavigationIcon name="balance" />
          <span class="workspace-nav-button__label">{translateText('Balance', getAppLanguage())}</span>
          <BalanceEquityBadge isAdmin={isAdmin} userId={userId} />
        </button>

        {canViewGuestHistory && (
          <button
            type="button"
            onPointerEnter={() => prefetchView('GUEST_HISTORY')}
            onFocus={() => prefetchView('GUEST_HISTORY')}
            onClick={() => selectView('GUEST_HISTORY')}
            aria-label={translateText('History', getAppLanguage())}
            aria-pressed={isGuestHistoryActive}
            aria-current={isGuestHistoryActive ? 'page' : undefined}
            class={workspaceNavigationButtonClass(isGuestHistoryActive)}
            data-nav-tab="true"
            data-nav-kind="lots"
            data-nav-view="GUEST_HISTORY"
            data-nav-index={guestHistoryNavIndex}
            ref={(element) => { tabButtonRefs.current[guestHistoryNavIndex] = element; }}
            onKeyDown={handleTabKeyDown}
            title={translateText('History', getAppLanguage())}
          >
            <WorkspaceNavigationIcon name="lots" />
            <span class="workspace-nav-button__label">{translateText('History', getAppLanguage())}</span>
          </button>
        )}

        {isAdmin && (
          <button
            type="button"
            onPointerEnter={() => prefetchView('CLOSED_HISTORY')}
            onFocus={() => prefetchView('CLOSED_HISTORY')}
            onClick={() => selectView('CLOSED_HISTORY')}
            aria-label={translateText('Trades', getAppLanguage())}
            aria-pressed={isClosedHistoryActive}
            aria-current={isClosedHistoryActive ? 'page' : undefined}
            class={workspaceNavigationButtonClass(isClosedHistoryActive)}
            data-nav-tab="true"
            data-nav-kind="trades"
            data-nav-view="CLOSED_HISTORY"
            data-nav-index={closedHistoryNavIndex}
            ref={(element) => { tabButtonRefs.current[closedHistoryNavIndex] = element; }}
            onKeyDown={handleTabKeyDown}
            title={translateText('Trades', getAppLanguage())}
          >
            <WorkspaceNavigationIcon name="trades" />
            <span class="workspace-nav-button__label">{translateText('TRADES', getAppLanguage())}</span>
          </button>
        )}

        <button
          id="settingsBtn"
          type="button"
          aria-pressed={isSettingsActive}
          aria-current={isSettingsActive ? 'page' : undefined}
          onPointerEnter={() => prefetchView('SETTINGS')}
          onFocus={() => prefetchView('SETTINGS')}
          onClick={() => selectView('SETTINGS')}
          class={workspaceNavigationButtonClass(isSettingsActive)}
          data-nav-tab="true"
          data-nav-kind="settings"
          data-nav-view="SETTINGS"
          data-nav-index={settingsNavIndex}
          ref={(element) => { tabButtonRefs.current[settingsNavIndex] = element; }}
          onKeyDown={handleTabKeyDown}
          aria-label={translateText('Settings', getAppLanguage())}
          title={translateText('Settings', getAppLanguage())}
        >
          <WorkspaceNavigationIcon name="settings" />
          <span class="workspace-nav-button__label">{translateText('Settings', getAppLanguage())}</span>
        </button>
      </div>

      {isAdmin && tickers.length > 1 && (
        <div class="workspace-nav-ticker-list" role="group" aria-label={translateText('MARGIN DESK', getAppLanguage())}>
          {tickers.map((ticker, index) => (
            <button
              key={ticker}
              type="button"
              onPointerEnter={() => prefetchView(ticker)}
              onFocus={() => prefetchView(ticker)}
              onClick={() => selectView(ticker)}
              aria-label={translateText('Margin', getAppLanguage()) + ': ' + ticker}
              aria-pressed={activeView === ticker}
              aria-current={activeView === ticker ? 'page' : undefined}
              class={workspaceNavigationButtonClass(activeView === ticker, true)}
              data-nav-tab="true"
              data-nav-kind="margin-ticker"
              data-nav-view={ticker}
              data-nav-index={index + 1}
              ref={(element) => { tabButtonRefs.current[index + 1] = element; }}
              onKeyDown={handleTabKeyDown}
              title={translateText('Margin', getAppLanguage()) + ': ' + ticker}
            >
              <WorkspaceNavigationIcon name="margin" />
              <span class="workspace-nav-button__label">{ticker}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
});

export const MobileWorkspaceNavigation = memo(function MobileWorkspaceNavigation({
  isAdmin = false,
  canViewGuestHistory = false
}: {
  isAdmin?: boolean;
  canViewGuestHistory?: boolean;
}) {
  const [, setLanguageRevision] = useState(0);
  useEffect(() => subscribeAppLanguage(() => {
    setLanguageRevision((revision) => revision + 1);
  }), []);
  const activeView = useActiveView();
  const tickers = usePortfolioSelector(selectPositionTickers, areTickerListsEqual);
  const navigationViews = getMobileWorkspaceNavigationViews(isAdmin, canViewGuestHistory);
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectView = (view: string) => selectWorkspaceNavigationView(
    activeView,
    view,
    isAdmin,
    canViewGuestHistory,
    () => { void requestNavigationQuoteRefresh(); }
  );
  const prefetchView = (view: string) => prefetchWorkspaceDesk(view, isAdmin);

  const handleTabKeyDown = (event: KeyboardEvent) => {
    const currentButton = event.currentTarget as HTMLButtonElement;
    const visibleButtons = tabButtonRefs.current.filter(
      (button): button is HTMLButtonElement => Boolean(button?.getClientRects().length)
    );
    const currentIndex = visibleButtons.indexOf(currentButton);
    const nextIndex = resolveTabNavigationIndex(currentIndex, visibleButtons.length, event.key);
    if (nextIndex === null) return;

    const nextButton = visibleButtons[nextIndex];
    const nextView = nextButton.dataset.navView;
    if (!nextView) return;

    event.preventDefault();
    nextButton.focus({ preventScroll: true });
    nextButton.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
    selectView(nextView);
  };

  return (
    <nav
      aria-label={translateText('Workspace navigation', getAppLanguage())}
      class="mobile-workspace-nav sm:hidden fixed z-30"
    >
      {navigationViews.map((view, index) => {
        const destinationView = resolveMobileWorkspaceNavigationView(view, tickers, isAdmin);
        const isPortfolio = view === 'COMBINED';
        const isBalance = view === 'BALANCE';
        const kind = isPortfolio
          ? 'portfolio'
          : isBalance
            ? 'balance'
            : view === 'CLOSED_HISTORY'
              ? 'trades'
              : view === 'GUEST_HISTORY'
                ? 'lots'
                : 'settings';
        const label = isPortfolio
          ? 'Portfolio'
          : isBalance
            ? 'Balance'
            : view === 'CLOSED_HISTORY'
              ? 'Trades'
              : view === 'GUEST_HISTORY'
                ? 'History'
                : 'Settings';
        const isActive = isPortfolio
          ? isMarginDeskView(activeView, isAdmin)
          : isBalance
            ? isBalanceDeskView(activeView)
            : activeView === view;
        const iconName: WorkspaceNavigationIconName = isPortfolio
          ? 'portfolio'
          : isBalance
            ? 'balance'
            : view === 'CLOSED_HISTORY'
              ? 'trades'
              : view === 'GUEST_HISTORY'
                ? 'lots'
                : 'settings';
        return (
          <button
            key={view}
            type="button"
            data-mobile-nav-kind={kind}
            data-nav-view={destinationView}
            data-nav-index={index}
            aria-label={translateText(label, getAppLanguage())}
            aria-current={isActive ? 'page' : undefined}
            aria-pressed={isActive}
            onPointerEnter={() => prefetchView(destinationView)}
            onFocus={() => prefetchView(destinationView)}
            onClick={() => selectView(destinationView)}
            onKeyDown={handleTabKeyDown}
            ref={(element) => { tabButtonRefs.current[index] = element; }}
            title={translateText(label, getAppLanguage())}
            class="mobile-workspace-nav__tab"
          >
            <WorkspaceNavigationIcon name={iconName} />
            <span class="mobile-workspace-nav__label">{translateText(label, getAppLanguage())}</span>
          </button>
        );
      })}
    </nav>
  );
});

type BalanceBadgeSnapshot = Pick<
  PortfolioState,
  'positions' | 'balance' | 'cashCushion' | 'guestPortfolioSnapshot' | 'brokerAccountInfo'
>;

function selectBalanceBadgeSnapshot(state: PortfolioState): BalanceBadgeSnapshot {
  return {
    positions: state.positions,
    balance: state.balance,
    cashCushion: state.cashCushion,
    guestPortfolioSnapshot: state.guestPortfolioSnapshot,
    brokerAccountInfo: state.brokerAccountInfo
  };
}

function areBalanceBadgeSnapshotsEqual(previous: BalanceBadgeSnapshot, next: BalanceBadgeSnapshot): boolean {
  return previous.positions === next.positions &&
    previous.balance === next.balance &&
    previous.cashCushion === next.cashCushion &&
    previous.guestPortfolioSnapshot === next.guestPortfolioSnapshot &&
    previous.brokerAccountInfo === next.brokerAccountInfo;
}

function selectPositionTickers(state: PortfolioState): string[] {
  return Object.keys(state.positions || {});
}

function areTickerListsEqual(previous: string[], next: string[]): boolean {
  return previous.length === next.length && previous.every((ticker, index) => ticker === next[index]);
}

/** Isolate live valuation updates from the navigation buttons themselves. */
const BalanceEquityBadge = memo(function BalanceEquityBadge({
  isAdmin,
  userId
}: {
  isAdmin: boolean;
  userId?: string;
}) {
  const state = usePortfolioSelector(selectBalanceBadgeSnapshot, areBalanceBadgeSnapshotsEqual);
  const portfolioValuation = calculatePortfolioValuation({
    signedAccountBalance: state.balance,
    freeCash: state.cashCushion?.freeCash,
    marginPositions: Object.values(state.positions || {}),
    cashHoldings: state.cashCushion?.holdings || []
  });
  const guestTranches = state.guestPortfolioSnapshot?.tranches || [];
  const guestAssignments = userId
    ? Object.fromEntries(guestTranches.map((tranche) => [tranche.id, userId]))
    : {};
  const guestTypes = Object.fromEntries(guestTranches.map((tranche) => [tranche.id, 'cash' as const]));
  const guestHoldings = !isAdmin && userId
    ? getGuestAssignedCashHoldings({
      guestId: userId,
      activeTranches: guestTranches,
      assignments: guestAssignments,
      types: guestTypes,
      cashHoldings: state.cashCushion?.holdings || []
    })
    : [];
  const guestEquity = calculateGuestPersonalEquity(guestHoldings);
  const hasIncompletePortfolioCash = isAdmin &&
    (!portfolioValuation.accountBalanceAvailable || !portfolioValuation.freeCashAvailable);
  const hasCurrentBrokerUsdBalance = state.brokerAccountInfo?.loaded === true &&
    Array.isArray(state.brokerAccountInfo.balances) &&
    state.brokerAccountInfo.balances.some(balance =>
      String(balance.currency ?? '').toUpperCase() === 'USD' && isValidSignedAccountBalance(balance.amount)
    );
  const brokerBalanceIsProvisional = isAdmin && isBrokerAccountBalanceProvisional({
    loaded: state.brokerAccountInfo?.loaded,
    status: state.brokerAccountInfo?.status,
    quality: state.brokerAccountInfo?.quality,
    hasCurrentUsdBalance: hasCurrentBrokerUsdBalance
  });
  const displayedEquity = isAdmin
    ? hasIncompletePortfolioCash ? Number.NaN : portfolioValuation.equity
    : guestEquity;
  const hasUnpricedPortfolioHoldings = portfolioValuation.unpricedHoldings > 0;
  const hasPricedPortfolioHoldings = portfolioValuation.pricedHoldings > 0;
  const hasUnpricedGuestHoldings = guestHoldings.some((holding) => getGuestHoldingValuation(holding).currentPrice === null);
  const hasPricedGuestHoldings = guestHoldings.some((holding) => getGuestHoldingValuation(holding).currentPrice !== null);
  const formattedEquityBadgeText = formatPortfolioEquityBadge({
    equity: displayedEquity,
    locale: getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US',
    hasUnpricedHoldings: isAdmin ? hasUnpricedPortfolioHoldings : hasUnpricedGuestHoldings,
    hasPricedHoldings: isAdmin ? hasPricedPortfolioHoldings : hasPricedGuestHoldings,
    empty: !isAdmin && Boolean(userId) && guestHoldings.length === 0
  });
  const equityBadgeText = brokerBalanceIsProvisional && formattedEquityBadgeText !== '—'
    ? '≈' + formattedEquityBadgeText
    : formattedEquityBadgeText;
  const hasPartialEquity = isAdmin
    ? hasUnpricedPortfolioHoldings || hasIncompletePortfolioCash
    : hasUnpricedGuestHoldings;
  const equityBadgeTitle = translateText(
    hasIncompletePortfolioCash
      ? 'Account balance or free cash unavailable'
      : brokerBalanceIsProvisional
        ? 'Portfolio equity uses a broker balance that is stale, unavailable, or not yet verified as current.'
        : hasPartialEquity
          ? 'Partial value: holdings without a valid market quote are excluded.'
          : isAdmin
            ? 'Current portfolio equity from available market quotes and broker cash balance.'
            : 'Current market value of your assigned cash-funded stocks.',
    getAppLanguage()
  );

  return (
    <span
      title={equityBadgeTitle}
      aria-label={`${translateText('Balance', getAppLanguage())}: ${equityBadgeText}. ${equityBadgeTitle}`}
      class={'workspace-nav-equity-badge' + (isAdmin ? ' workspace-nav-equity-badge--admin' : '')}
    >
      {equityBadgeText}
    </span>
  );
});
