/** Return the next roving-tab index for the supported horizontal tab keys. */
export function resolveTabNavigationIndex(
  currentIndex: number,
  tabCount: number,
  key: string
): number | null {
  if (
    !Number.isInteger(currentIndex) ||
    !Number.isInteger(tabCount) ||
    tabCount < 2 ||
    currentIndex < 0 ||
    currentIndex >= tabCount
  ) {
    return null;
  }

  switch (key) {
    case 'Home':
      return 0;
    case 'End':
      return tabCount - 1;
    case 'ArrowLeft':
      return (currentIndex - 1 + tabCount) % tabCount;
    case 'ArrowRight':
      return (currentIndex + 1) % tabCount;
    default:
      return null;
  }
}

const NON_MARGIN_DESK_VIEWS = new Set(['CASH_CUSHION', 'BALANCE', 'CLOSED_HISTORY', 'GUEST_HISTORY', 'SETTINGS']);

/** Whether a destination is one of the non-Margin desks. */
export function isNonMarginDeskView(view: string): boolean {
  return NON_MARGIN_DESK_VIEWS.has(view);
}

/** Whether the destination belongs to the shared Margin workspace, including Combined. */
export function isMarginWorkspaceView(view: string): boolean {
  return !isNonMarginDeskView(view);
}

/** Whether a destination is an administrator's individual ticker workspace, not Combined. */
export function isTickerMarginDeskView(view: string, isAdmin: boolean): boolean {
  return isAdmin && view !== 'COMBINED' && isMarginWorkspaceView(view);
}

/** Whether the current session can see the administrator Margin workspace. */
export function isMarginDeskView(view: string, isAdmin: boolean): boolean {
  return isAdmin && isMarginWorkspaceView(view);
}

/** Balance is stored as CASH_CUSHION after the navigation event is normalized. */
export function isBalanceDeskView(view: string): boolean {
  return view === 'BALANCE' || view === 'CASH_CUSHION';
}

/** Refresh only on an actual transition into Balance, not on same-page clicks. */
export function shouldRefreshQuotesWhenEnteringBalance(
  currentView: string,
  nextView: string
): boolean {
  return !isBalanceDeskView(currentView) && isBalanceDeskView(nextView);
}

/** Refresh quotes when an administrator selects a different Margin section. */
export function shouldRefreshQuotesOnNavigation(
  currentView: string,
  nextView: string,
  isAdmin: boolean
): boolean {
  return currentView !== nextView && isMarginDeskView(nextView, isAdmin);
}


/** Destinations owned by the phone navigation dock, constrained by the active role. */
export function getMobileWorkspaceNavigationViews(
  isAdmin: boolean,
  canViewGuestHistory: boolean
): string[] {
  return isAdmin
    ? ["COMBINED", "BALANCE", "CLOSED_HISTORY", "SETTINGS"]
    : ["BALANCE", ...(canViewGuestHistory ? ["GUEST_HISTORY"] : []), "SETTINGS"];
}

/** Resolve the administrator phone Portfolio action without losing a sole ticker destination. */
export function resolveMobileWorkspaceNavigationView(
  view: string,
  tickers: string[],
  isAdmin: boolean
): string {
  return isAdmin && view === 'COMBINED' && tickers.length === 1 ? tickers[0] : view;
}

export function getWorkspaceNavigationViews(tickers: string[], isAdmin: boolean, canViewGuestHistory: boolean): string[] {
  const margin = tickers.length > 1 ? ['COMBINED', ...tickers] : [tickers[0] || 'COMBINED'];
  return isAdmin
    ? [...margin, 'BALANCE', 'CLOSED_HISTORY', 'SETTINGS']
    : ['BALANCE', ...(canViewGuestHistory ? ['GUEST_HISTORY'] : []), 'SETTINGS'];
}


/** Show administrator performance history on Combined or the sole ticker desk. */
export function shouldShowPortfolioPerformanceHistory(
  view: string,
  tickers: readonly string[],
  isAdmin: boolean
): boolean {
  return isAdmin && (
    view === 'COMBINED' ||
    (tickers.length === 1 && view === tickers[0])
  );
}
