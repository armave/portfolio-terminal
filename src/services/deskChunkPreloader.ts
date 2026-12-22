type DeskRole = 'admin' | 'guest' | null;

/**
 * Start downloading only the active desk's lazy presentation modules. The
 * corresponding components stay lazy() in App.tsx; this is a best-effort
 * network hint that overlaps role-scoped workspace hydration.
 */
export function preloadDeskChunks(view: string, role: DeskRole): Promise<void> {
  const normalizedView = view.trim().toUpperCase();
  const imports: Promise<unknown>[] = [];

  if (normalizedView === 'BALANCE' || normalizedView === 'CASH_CUSHION' || role === 'guest') {
    imports.push(import('../components/CashCushionDesk'));
  }
  if (normalizedView === 'GUEST_HISTORY' || normalizedView === 'LOTS') {
    imports.push(import('../components/GuestTrancheHistory'));
  }
  if (normalizedView === 'CLOSED_HISTORY') {
    imports.push(import('../components/ClosedHistoryDesk'));
  } else if (normalizedView === 'SETTINGS') {
    imports.push(import('../components/SettingsDesk'));
  } else if (
    role === 'admin' &&
    normalizedView !== 'BALANCE' &&
    normalizedView !== 'CASH_CUSHION' &&
    normalizedView !== 'GUEST_HISTORY' &&
    normalizedView !== 'LOTS'
  ) {
    imports.push(
      import('../components/SummaryMetricsGrid'),
      import('../components/MarginSectionNavigation'),
      import('../components/MarginQuoteHeaderMeta'),
      import('../components/MarginScenarioOutlook')
    );
  }

  return Promise.all(imports).then(() => undefined);
}
