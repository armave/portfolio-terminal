import { readAppShellSource } from '../components/appShell/sourceContractTestUtils';
import { readStylesheet } from './stylesheetTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const appSource = readAppShellSource();
const tickerSource = readFileSync(new URL('../components/TickerTab.tsx', import.meta.url), 'utf8');
const mobileNavigationSource = tickerSource.slice(tickerSource.indexOf('export const MobileWorkspaceNavigation'));
const cashSource = readFileSync(new URL('../components/CashCushionDesk.tsx', import.meta.url), 'utf8');
const tradesSource = readFileSync(new URL('../components/ClosedHistoryDesk.tsx', import.meta.url), 'utf8');
const lotsSource = readFileSync(new URL('../components/GuestTrancheHistory.tsx', import.meta.url), 'utf8');
const settingsSource = readFileSync(new URL('../components/SettingsDesk.tsx', import.meta.url), 'utf8');
const headerSource = readFileSync(new URL('../components/DeskPageHeader.tsx', import.meta.url), 'utf8');
const styles = readStylesheet();
const compactStyles = (source: string) => source.replace(/\s+/g, '');
const russian = readFileSync(new URL('../services/i18n-ru.ts', import.meta.url), 'utf8');

describe('standard non-Margin page layout', () => {
  it('keeps Balance, Lots, Trades and Settings inside the shared workspace shell', () => {
    const workspaceStart = appSource.indexOf('id="mainTerminalView"');
    const tradesStart = appSource.indexOf('id="closedHistoryContainer"');
    const settingsStart = appSource.indexOf('id="settings"');
    const workspaceEnd = appSource.indexOf('</main>', settingsStart);

    expect(workspaceStart).toBeGreaterThan(-1);
    expect(tradesStart).toBeGreaterThan(workspaceStart);
    expect(settingsStart).toBeGreaterThan(tradesStart);
    expect(workspaceEnd).toBeGreaterThan(settingsStart);
    expect(appSource).toContain('id="cashCushionContainer" class={"standard-desk-container');
    expect(appSource).toContain('id="guestHistoryContainer"');
    expect(appSource).toContain('standard-desk-container desk-view-transition');
    expect(appSource).toMatch(/id="guestHistoryContainer"\s+class={`standard-desk-container desk-view-transition text-center md:text-left min-w-0/);
    expect(appSource).toMatch(/id="closedHistoryContainer"\s+class={"standard-desk-container desk-view-transition min-w-0/);
    expect(appSource).toMatch(/id="settings"\s+class={"standard-desk-container min-w-0/);
    expect(appSource).not.toMatch(/id="settings"\s+class={"standard-desk-container desk-view-transition/);
    const settingsContainerEnd = appSource.indexOf('</div>', settingsStart);
    expect(settingsContainerEnd).toBeGreaterThan(settingsStart);
    expect(appSource.slice(settingsStart, settingsContainerEnd)).not.toContain('border-card');
  });

  it('does not apply the non-Margin page shell to the Margin board', () => {
    const marginStart = appSource.indexOf('id="mainDeskContainer"');
    const insightsStart = appSource.indexOf('id="marketInsightsPanel"', marginStart);
    expect(marginStart).toBeGreaterThan(-1);
    expect(appSource.slice(marginStart, insightsStart)).not.toContain('standard-desk-container');
  });

  it('provides a primary heading for the Margin desk and empty state', () => {
    const emptyStateSource = readFileSync(new URL('../components/EmptyStatePanel.tsx', import.meta.url), 'utf8');
    expect(appSource).toContain('<h1 class="board-title-text');
    expect(emptyStateSource).toContain('<h1 id="emptyPortfolioTitle" class="text-lg font-black');
  });

  it('uses one shared heading component for all non-Margin desks', () => {
    for (const source of [cashSource, tradesSource, lotsSource, settingsSource]) {
      expect(source).toContain("import { DeskPageHeader } from './DeskPageHeader';");
      expect(source).toContain('<DeskPageHeader');
    }
    expect(headerSource).toContain('<header class="desk-page-header md:text-left text-center">');
    expect(headerSource).toContain('<h1 id={titleId} class="desk-page-header__title md:justify-start justify-center">');
    expect(headerSource).toContain('desk-page-header__title');
    expect(headerSource).toContain('desk-page-header__description');
    expect(headerSource).toContain('desk-page-header__trailing');
  });

  it('uses a single outer page surface rather than nested cards', () => {
    expect(tradesSource).toContain('class="desk-page-content min-w-0 space-y-4"');
    expect(tradesSource).not.toContain('rounded-xl border-card p-4 space-y-4');
    expect(lotsSource).toContain('class="desk-page-content min-w-0 space-y-4"');
    expect(lotsSource).not.toContain('rounded-xl border border-indigo-900/50');
    expect(appSource).not.toContain('border-card p-4 sm:p-6 rounded-xl space-y-4 max-w-6xl md:text-left text-center mx-auto');
  });

  it('keeps page headings fluid with trailing metadata on its own mobile row', () => {
    expect(styles).toMatch(/\.standard-desk-container,\s*\.desk-page-content\s*\{[^}]*min-width:\s*0;[^}]*width:\s*100%;/s);
    expect(styles).toMatch(/\.desk-page-header\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;/s);
    expect(styles).toMatch(/\.desk-page-header__title\s*\{[^}]*overflow-wrap:\s*anywhere;/s);
    expect(styles).toMatch(/@media\s*\(max-width:\s*639px\)\s*\{\s*\.desk-page-header__trailing\s*\{[^}]*width:\s*100%;/s);
  });

  it('keeps page titles and descriptions visible and centered on mobile', () => {
    expect(headerSource).toContain('<h1 id={titleId} class="desk-page-header__title');
    expect(styles).toMatch(/@media\s*\(max-width:\s*767px\)\s*\{[^}]*\.desk-page-header\s*\{[^}]*justify-content:\s*center;/s);
    expect(styles).toMatch(/\.desk-page-header__copy\s*\{[^}]*position:\s*static;[^}]*width:\s*100%;/s);
    expect(styles).toMatch(/\.desk-page-header__title\s*\{[^}]*justify-content:\s*center;/s);
    expect(styles).toMatch(/\.desk-page-header__description\s*\{[^}]*text-align:\s*center;/s);
    expect(styles).toMatch(/\.desk-page-header__trailing\s*\{[^}]*justify-content:\s*center;/s);
  });

  it('keeps the Settings heading visible and centered without a desk-specific hiding override', () => {
    expect(settingsSource).toContain('class="settings-desk min-w-0"');
    expect(settingsSource).not.toContain('settings-desk min-w-0 space-y-4');
    expect(styles).toContain('gap: 0.7rem;');
    expect(compactStyles(styles)).not.toContain('.settings-desk>.desk-page-header{position:absolute;');
  });

  it('keeps manual refresh in Settings instead of the shared workspace header for every role', () => {
    expect(appSource).not.toContain('workspace-manual-sync');
    expect(appSource).not.toContain('portfolio:sync-request');
    expect(settingsSource).toContain('applicationRuntime.sync.requestManualSync()');
    expect(settingsSource).toContain('handleManualPortfolioSync');
  });

  it('increases key Settings and volume-badge text and control sizing on mobile', () => {
    expect(styles).toContain('.settings-desk .settings-section-nav a {');
    expect(styles).toContain('font-size: 0.8rem;');
    expect(styles).toContain('.quote-volume-badge {');
    expect(styles).toContain('font-size: 0.75rem;');
    expect(compactStyles(styles)).toContain('.guest-stock-metrics-grid>div>p:first-child{');
    expect(compactStyles(styles)).toContain('.guest-stock-metrics-grid>div>p:nth-child(2){');
  });

  it('localizes new desk page headings and descriptions in Russian', () => {
    for (const label of [
      'MY STOCKS', 'CASH & NON-MARGIN HOLDINGS', 'LOTS',
      'Manage account, data, and application preferences.',
      'Your cash-funded purchase allocations, including completed and removed assignments',
      'Closed trades and sell executions, including partial sales. Buy executions are used for duration matching, not shown as closed trades.'
    ]) {
      expect(
        russian.includes(`'${label}':`) || russian.includes(`"${label}":`)
      ).toBe(true);
    }
  });
});


describe('mobile workspace primary navigation', () => {
  it('renders localized destinations with the same role permissions as the desktop navigation', () => {
    expect(appSource).toContain('<MobileWorkspaceNavigation');
    expect(appSource).toContain('isAdmin={permissions.isAdmin}');
    expect(appSource).toContain('canViewGuestHistory={permissions.canViewGuestTrancheHistory}');
    expect(mobileNavigationSource).toContain('class="mobile-workspace-nav sm:hidden fixed z-30');
    expect(mobileNavigationSource).toContain('data-mobile-nav-kind={kind}');
    expect(mobileNavigationSource).toContain('getMobileWorkspaceNavigationViews(isAdmin, canViewGuestHistory)');
    for (const label of ['Portfolio', 'Balance', 'Trades', 'History', 'Settings']) {
      expect(mobileNavigationSource).toContain("'" + label + "'");
    }
  });

  it('marks only the active destination and keeps bottom-bar controls touch-sized', () => {
    expect(mobileNavigationSource).toContain('aria-current={isActive ? \'page\' : undefined}');
    expect(mobileNavigationSource).toContain('aria-pressed={isActive}');
    expect(styles).toMatch(/\.mobile-workspace-nav__tab\s*\{[^}]*min-height:\s*3\.5rem;/s);
    expect(styles).toContain('.mobile-workspace-nav__tab[aria-current="page"]');
    expect(styles).not.toContain('.mobile-workspace-nav__tab[aria-current="page"]::before');
  });
});
