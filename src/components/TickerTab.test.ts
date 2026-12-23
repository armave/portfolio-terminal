import { readStylesheet } from '../ui/stylesheetTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getWorkspaceNavigationViews, resolveMobileWorkspaceNavigationView } from '../ui/tabNavigation';

const tickerTabSource = readFileSync(new URL('./TickerTab.tsx', import.meta.url), 'utf8');
const stylesheet = readStylesheet();

describe('standardized workspace navigation controls', () => {
  it('uses one shared icon, label, touch target and active-state contract for every destination', () => {
    expect(tickerTabSource).toContain('function WorkspaceNavigationIcon');
    expect(tickerTabSource).toContain('workspace-nav-button__icon');
    expect(tickerTabSource).toContain('workspace-nav-button__label');
    expect(tickerTabSource).toContain('workspaceNavigationButtonClass');
    expect(tickerTabSource).toContain('data-nav-kind="balance"');
    expect(tickerTabSource).toContain('data-nav-kind="trades"');
    expect(tickerTabSource).toContain('data-nav-kind="lots"');
    expect(tickerTabSource).toContain('data-nav-kind="settings"');
    expect(tickerTabSource).toContain('data-nav-kind="margin-ticker"');
    expect(tickerTabSource).toContain('aria-pressed={isCushionActive}');
  });

  it('rerenders the memoized phone dock when the application language changes', () => {
    expect(tickerTabSource).toContain('const [, setLanguageRevision] = useState(0)');
    expect(tickerTabSource).toContain('subscribeAppLanguage(() =>');
    expect(tickerTabSource).toContain('setLanguageRevision((revision) => revision + 1)');
    expect(tickerTabSource).toContain('translateText(label, getAppLanguage())');
  });

  it('resolves the phone Portfolio destination to the sole ticker when appropriate', () => {
    expect(resolveMobileWorkspaceNavigationView('COMBINED', ['AAPL'], true)).toBe('AAPL');
    expect(resolveMobileWorkspaceNavigationView('COMBINED', ['AAPL', 'MSFT'], true)).toBe('COMBINED');
    expect(tickerTabSource).toContain('const tickers = usePortfolioSelector(selectPositionTickers, areTickerListsEqual)');
    expect(tickerTabSource).toContain('data-nav-view={destinationView}');
    expect(tickerTabSource).toContain('onClick={() => selectView(destinationView)}');
  });

  it('separates primary destinations from ticker selection and exposes the current page', () => {
    expect(tickerTabSource).toContain('<div class="workspace-nav-primary-list">');
    expect(tickerTabSource).toContain('class="workspace-nav-ticker-list"');
    expect(tickerTabSource).toContain('data-nav-view={ticker}');
    expect(tickerTabSource).toContain('aria-current={activeView === ticker ? \'page\' : undefined}');
    expect(tickerTabSource).toContain('activeButton?.scrollIntoView({ block: \'nearest\', inline: \'nearest\', behavior: \'auto\' })');
    expect(tickerTabSource).toContain('export const MobileWorkspaceNavigation');
    expect(tickerTabSource).toContain('data-mobile-nav-kind={kind}');
  });

  it('removes the standalone Risk destination from administrator and guest navigation', () => {
    expect(getWorkspaceNavigationViews([], true, false)).not.toContain('RISK');
    expect(getWorkspaceNavigationViews(['AAPL'], true, false)).not.toContain('RISK');
    expect(getWorkspaceNavigationViews(['AAPL'], false, true)).not.toContain('RISK');
    expect(tickerTabSource).not.toContain("selectView('RISK')");
    expect(tickerTabSource).not.toContain('data-nav-kind="risk"');
  });

  it('keeps Margin destinations exclusive to admins while guests retain Balance, History and Settings', () => {
    expect(getWorkspaceNavigationViews(['AAPL'], true, false)).not.toContain('RISK');
    expect(getWorkspaceNavigationViews(['AAPL'], false, true)).not.toContain('RISK');
    expect(getWorkspaceNavigationViews(['AAPL'], false, true))
      .toEqual(['BALANCE', 'GUEST_HISTORY', 'SETTINGS']);
    expect(getWorkspaceNavigationViews(['AAPL'], false, false))
      .toEqual(['BALANCE', 'SETTINGS']);
    expect(tickerTabSource).toContain('{isAdmin && tickers.length === 1 &&');
    const singleTickerStart = tickerTabSource.indexOf('{isAdmin && tickers.length === 1 &&');
    const singleTickerEnd = tickerTabSource.indexOf('{isAdmin && tickers.length === 0 &&', singleTickerStart);
    const singleTickerDestination = tickerTabSource.slice(singleTickerStart, singleTickerEnd);
    expect(getWorkspaceNavigationViews(['AAPL'], true, false))
      .toEqual(['AAPL', 'BALANCE', 'CLOSED_HISTORY', 'SETTINGS']);
    expect(singleTickerDestination).toContain("onClick={() => selectView(tickers[0])}");
    expect(singleTickerDestination).toContain("aria-label={translateText('Portfolio', getAppLanguage())}");
    expect(singleTickerDestination).toContain('data-nav-kind="portfolio"');
    expect(singleTickerDestination).not.toContain('data-nav-kind="margin-ticker"');
    expect(singleTickerDestination).not.toContain("translateText('Margin', getAppLanguage())");
    expect(stylesheet).toContain('#tickerTabs[data-margin-active="true"] > .workspace-nav-primary-list');
    expect(stylesheet).toContain('#tickerTabs[data-margin-active="true"] > .workspace-nav-ticker-list > button[data-nav-kind="margin-ticker"]');
    expect(stylesheet).not.toContain('#tickerTabs[data-margin-active="true"] > button[data-nav-tab="true"]:not([data-nav-kind="margin-ticker"])');
    expect(tickerTabSource).toContain('{isAdmin && tickers.length > 1 &&');
    expect(tickerTabSource).toContain('{canViewGuestHistory && (');
    expect(tickerTabSource).toContain("translateText('History', getAppLanguage())");
  });

  it('marks an unverified broker balance as approximate in the equity badge', () => {
    expect(tickerTabSource).toContain("const equityBadgeText = brokerBalanceIsProvisional && formattedEquityBadgeText !== '—'");
    expect(tickerTabSource).toContain("? '≈' + formattedEquityBadgeText");
  });

  it('preserves selected, pressed, focus and touch feedback in the mobile navigation dock', () => {
    expect(stylesheet).toContain('.workspace-nav-button[aria-pressed="true"]');
    expect(stylesheet).toContain('.workspace-nav-button:active');
    expect(stylesheet).toContain('.workspace-nav-button:focus-visible');
    expect(stylesheet).toContain('@media (hover: hover) and (pointer: fine)');
    expect(stylesheet).not.toContain('#tickerTabs button,');
  });

  it('does not expose a dedicated guest refresh-assigned-data control', () => {
    expect(tickerTabSource).not.toContain('PortfolioSyncButton');
    expect(tickerTabSource).not.toContain('Refresh assigned holdings and history');
    expect(tickerTabSource).not.toContain('portfolio:sync-request');
  });
});
