import { canAccessPortfolioView, type AccountRole } from '../domain/accountPermissions';
import { resolvePwaShortcutView, type PwaShortcutIntent } from '../services/pwaShortcutNavigation';
export interface NavigationControllerDependencies {
  getAccountRole(): AccountRole | null;
  getActiveView(): string;
  setActiveView(view: string): void;
  refreshLivePrices(): Promise<unknown>;
  scrollWorkspace(): void;
}
export interface NavigationController {
  navigate(view: string): Promise<string>;
  resolveShortcut(intent: PwaShortcutIntent): string | null;
  getActiveView(): string;
  scrollWorkspace(): void;
}
export function createNavigationController(dependencies: NavigationControllerDependencies): NavigationController {
  return {
    navigate: async (requestedView) => {
      const activeView = dependencies.getActiveView();
      const nextView = canAccessPortfolioView(dependencies.getAccountRole(), requestedView) ? requestedView : 'BALANCE';
      const wasBalance = activeView === 'BALANCE' || activeView === 'CASH_CUSHION';
      const nextIsBalance = nextView === 'BALANCE' || nextView === 'CASH_CUSHION';
      const isAdmin = dependencies.getAccountRole() === 'admin';
      const isMarginWorkspace = !['CASH_CUSHION', 'BALANCE', 'CLOSED_HISTORY', 'GUEST_HISTORY', 'SETTINGS'].includes(nextView);
      const refreshMargin = isAdmin && activeView !== nextView && isMarginWorkspace;
      dependencies.setActiveView(nextView);
      if ((!wasBalance && nextIsBalance) || refreshMargin) {
        void dependencies.refreshLivePrices().catch(() => undefined);
      }
      return nextView;
    },
    resolveShortcut: (intent) => resolvePwaShortcutView(intent, dependencies.getAccountRole()),
    getActiveView: () => dependencies.getActiveView(),
    scrollWorkspace: () => dependencies.scrollWorkspace()
  };
}
