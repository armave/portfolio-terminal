import { readAppShellSource } from '../components/appShell/sourceContractTestUtils';
import { readStylesheet } from './stylesheetTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

function getTableHeaderTags(source: string): string[] {
  return Array.from(source.matchAll(/<th\b[^>]*>/g), ([tag]) => tag);
}

describe('Stage 10 accessibility wiring', () => {
  it('keeps manual portfolio sync in Settings and removes the guest Balance refresh action', () => {
    const app = readAppShellSource();
    const ticker = readSource('../components/TickerTab.tsx');
    const desk = readSource('../components/CashCushionDesk.tsx');
    const settings = readSource('../components/SettingsDesk.tsx');
    const tabsStart = ticker.indexOf('export const TickerTabs');
    expect(tabsStart).toBeGreaterThan(-1);
    expect(ticker.slice(tabsStart)).toContain('workspace-nav-ticker-list');
    expect(ticker).not.toContain('PortfolioSyncButton');
    expect(ticker).not.toContain("emitUiEvent('portfolio:sync-request'");
    expect(desk).not.toContain('PortfolioSyncButton');
    expect(desk).not.toContain('Refresh assigned data');
    expect(settings).toContain('applicationRuntime.sync.requestManualSync()');
    expect(app).toContain("aria-label={translateText('Workspace navigation', getAppLanguage())}");
    expect(app).toContain('class="workspace-header-controls"');
    expect(app).not.toContain("emitUiEvent('portfolio:sync-request'");
    expect(app).not.toContain('workspace-manual-sync__button');
    expect(app).not.toContain('currentWorkspaceManualSync');
    expect(app).not.toContain('workspace-header-destinations');
    expect(app).toContain('id="tickerTabs" role="group" data-margin-active=');
    expect(app).toContain('class="workspace-header-status" role="group"');
    expect(app).toContain('id="tickerTabs" role="group"');
    expect(app).toContain('<MobileWorkspaceNavigation');
    expect(ticker).toContain('export const MobileWorkspaceNavigation');
    expect(ticker).toContain('aria-current={isActive ? \'page\' : undefined}');
    expect(ticker).toContain('data-nav-view={destinationView}');
    expect(ticker).toContain('onKeyDown={handleTabKeyDown}');
    expect(ticker).toContain("scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' })");
  });


  it('keeps the cloud indicator visually compact and exposes the plain-language state and saved age', () => {
    const source = readSource('../components/CloudSyncIndicator.tsx');
    expect(source).toContain('<span class="cloud-sync-indicator__dot" aria-hidden="true" />');
    expect(source).toContain("translateText('Cloud', language)");
    expect(source).toContain('class="cloud-sync-indicator__state">{statusLabel}');
    expect(source).toContain('class="cloud-sync-indicator__time">{relativeTime}');
    expect(source).toContain('aria-label={accessibleText}');
  });

  it('uses shared modal focus behavior for News and restores focus to the article trigger', () => {
    const source = [
      readSource('../components/MarketInsightsPanel.tsx'),
      readSource('../components/MarketInsightsNewsSection.tsx')
    ].join('\n');
    const dialog = readSource('../components/MarketNewsArticleDialog.tsx');

    expect(source).toContain("import { MarketNewsArticleDialog } from './MarketNewsArticleDialog';");
    expect(source).toContain('restoreFocusRef={newsTriggerRef}');
    expect(source).toContain('newsTriggerRef.current = event.currentTarget;');
    expect(dialog).toContain("import { createPortal } from 'preact/compat';");
    expect(dialog).toContain('document.body');
    expect(dialog).toContain('news-article-content min-h-0 flex-1');
    expect(dialog).toContain('useDialogFocus(dialogRef, {');
    expect(dialog).toContain('active: article !== null');
    expect(dialog).toContain('initialFocusRef: closeButtonRef');
    expect(dialog).toContain('restoreFocusRef,');
    expect(dialog).toContain('onEscape: requestClose');
    expect(dialog).toContain('ref={closeButtonRef}');
    expect(dialog).not.toContain('NEWS_DIALOG_FOCUSABLE_SELECTOR');
  });

  it('mounts Margin Risk Overview at the document root for stable cross-device positioning', () => {
    const modal = readSource('../components/MarginRiskOverviewModal.tsx');
    const styles = readStylesheet();

    expect(modal).toContain("import { createPortal } from 'preact/compat';");
    expect(modal).toContain('document.body');
    expect(styles).toContain('height: 100dvh;');
    expect(styles).toContain('env(safe-area-inset-top)');
    expect(styles).toContain('env(safe-area-inset-bottom)');
    expect(styles).toContain('.margin-risk-overview-dialog');
  });

  it('uses named semantic Closed History regions and controls', () => {
    const source = readSource('../components/ClosedHistoryDesk.tsx');
    const ledger = readSource('../components/CashActivityLedger.tsx');
    expect(source).toContain('aria-controls="closedTradesHistory"');
    expect(source).toContain('aria-controls="cashActivityPanel"');
    expect(source).toContain('<section key={pagination.currentPage} id="closedTradesHistory"');
    expect(ledger).toContain('<section id="cashActivityPanel"');
    expect(source).toContain('<div id="cashActivityPanel" hidden aria-hidden="true" />');
    expect(source).toContain('<div id="closedTradesHistory" hidden aria-hidden="true" />');
  });

  it('makes News and Stocktwits feeds keyboard-scrollable named regions', () => {
    const source = [
      readSource('../components/MarketInsightsPanel.tsx'),
      readSource('../components/MarketInsightsNewsSection.tsx'),
      readSource('../components/MarketInsightsSentimentSection.tsx')
    ].join('\n');

    expect(source).toContain("role=\"region\" aria-label={translateText('Company news articles', getAppLanguage())} tabIndex={0}");
    expect(source).toContain("role=\"region\" aria-label={translateText('Stocktwits messages', getAppLanguage())} tabIndex={0}");
  });

  it('wires translated, focusable controls and cited sources through the Margin Intelligence dialog', () => {
    const intelligence = readSource('../components/MarginIntelligenceModal.tsx');
    const sourceCopy = readSource('../features/ai/marginIntelligenceCopy.ts');

    expect(intelligence).toContain("const citedArticles = data.loading || invalidReview || reviewStatus === 'failed'");
    expect(intelligence).toContain('const showAnalysis = !data.loading && !invalidReview && Boolean(data.analysis)');
    expect(intelligence).toContain('citedArticles.map((article, index)');
    expect(intelligence).toContain("translateText('AI data use and storage', getAppLanguage())");
    expect(intelligence).toContain('<InfoTooltip');
    expect(intelligence).not.toContain('News coverage by position');
    expect(intelligence).toContain('min-h-11');
    expect(intelligence).toContain('focus-visible:ring-2');
    expect(sourceCopy).toContain("translateText('Sources cited', language)");
  });

  it('provides accessible, keyboard-managed controls in the Market Tools exit comparison dialog', () => {
    const exit = readSource('../components/ExitComparisonModal.tsx');
    expect(exit).toContain('useDialogFocus(dialogRef');
    expect(exit).toContain('<ModalFrame');
    expect(exit).toContain('ariaLabelledBy="exitComparisonTitle"');
    expect(exit).toContain('initialFocusRef: closeButtonRef');
    expect(exit).toContain('type="date"');
    expect(exit).toContain('type="number"');
    expect(exit).toContain('min-h-[44px]');
    expect(exit).toContain('min-w-[44px]');
    expect(exit).toContain('focus-visible:ring-2');
    expect(exit).toContain("translateText('Compare Exits', language)");
  });

  it('portals Compare Exits above app layers and constrains it to the safe viewport', () => {
    const exit = readSource('../components/ExitComparisonModal.tsx');
    const styles = readStylesheet();

    expect(exit).toContain("import { createPortal } from 'preact/compat';");
    expect(exit).toContain('document.body');
    expect(exit).toContain('exit-comparison-backdrop');
    expect(exit).toContain('exit-comparison-dialog');
    // useDialogFocus owns the shared reference-counted body + document scroll lock.
    // A second component-local lock would restore "hidden" after shared cleanup.
    expect(exit).toContain('useDialogFocus(dialogRef');
    expect(exit).not.toContain('document.body.style.overflow');
    expect(exit).not.toContain('document.documentElement.style.overflow');
    expect(exit).toContain('formatUSDDisplayValue(value)');
    expect(styles).toContain('.exit-comparison-dialog button,');
    expect(styles).toContain('min-height: 44px;');
    expect(styles).toContain('.exit-comparison-backdrop {');
    expect(styles).toContain('z-index: 10000;');
    expect(styles).toContain('height: 100dvh;');
    expect(styles).toContain('align-items: center;');
    expect(styles).toContain('overflow-y: auto;');
    expect(styles).toContain('env(safe-area-inset-top)');
    expect(styles).toContain('env(safe-area-inset-bottom)');
    expect(styles).toContain('.exit-comparison-backdrop .exit-comparison-dialog');
    expect(styles).toContain('max-height: calc(');
    expect(styles).toContain('.exit-comparison-dialog>div');
  });

  it('uses the shared modal frame for smooth opening and closing transitions', () => {
    const exit = readSource('../components/ExitComparisonModal.tsx');
    const frame = readSource('../components/ModalFrame.tsx');

    expect(exit).toContain('<ModalFrame');
    expect(exit).toContain('closeRef={closeRef}');
    expect(exit).not.toContain('scheduleDialogClose');
    expect(frame).toContain('MODAL_TRANSITION_MS = 200');
    expect(frame).toContain('view.requestAnimationFrame');
    expect(frame).toContain('window.setTimeout');
    expect(frame).toContain('prefers-reduced-motion: reduce');
    expect(frame).toContain('transform: isVisible');
  });

  it('keeps empty-state, auth, and quote-link actions touch-sized with visible keyboard focus', () => {
    const auth = readSource('../components/AuthModal.tsx');
    const emptyState = readSource('../components/EmptyStatePanel.tsx');
    const externalLinks = readSource('../components/BoardExternalLinks.tsx');

    expect(emptyState).toContain('min-h-11');
    expect(emptyState).toContain('focus-visible:outline-2');
    expect(externalLinks).toContain('min-h-11');
    expect(externalLinks).toContain('focus-visible:ring-2');
    expect(auth).toContain('focus-visible:ring-2');
    expect(externalLinks).toContain('inline-flex min-h-11 min-w-11 items-center justify-center');
  });

  it('makes long Market Insights and Margin Intelligence content keyboard-scrollable', () => {
    const news = readSource('../components/MarketNewsArticleDialog.tsx');
    const intelligence = readSource('../components/MarginIntelligenceModal.tsx');

    expect(news).toContain('role="region"');
    expect(news).toContain('aria-labelledby="newsArticleModalTitle"');
    expect(news).toContain('tabIndex={0}');
    expect(intelligence).toContain('role="region" aria-labelledby="marginIntelligenceTitle" tabIndex={0}');
  });



  it('keeps Market Insights news controls touch-sized and visibly keyboard-focused', () => {
    const source = [
      readSource('../components/MarketInsightsPanel.tsx'),
      readSource('../components/MarketInsightsNewsSection.tsx')
    ].join('\n');
    const dialog = readSource('../components/MarketNewsArticleDialog.tsx');

    expect(source).toContain('news-feed-item block min-h-11');
    expect(source).toContain('insight-tab min-h-11');
    expect(dialog).toContain('min-h-11 min-w-11 items-center justify-center');
    expect(dialog).toContain('inline-flex min-h-11 items-center gap-2');
    expect(source).toContain('focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400');
    expect(dialog).toContain('focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400');

    const styles = readStylesheet();
    expect(styles).toContain('.workspace-disclosure>summary:focus-visible');
    expect(styles).toContain('.market-insights-ticker-control select:focus-visible');
  });

  it('keeps Market Insights and portfolio summary actions touch-sized', () => {
    const marketInsights = [
      '../components/MarketInsightsPanel.tsx',
      '../components/MarketInsightsNewsSection.tsx',
      '../components/MarketInsightsCalendarSection.tsx',
      '../components/MarketInsightsSentimentSection.tsx'
    ].map(path => readSource(path)).join('\n');
    const articleDialog = readSource('../components/MarketNewsArticleDialog.tsx');
    const summary = readSource('../components/SummaryMetricsGrid.tsx');
    const marketTools = readSource('../components/MarginMarketTools.tsx');
    const summaryStyles = readStylesheet();

    expect(marketInsights.match(/class="min-h-11 rounded border border-slate-700 px-2 py-1 text-\[10px\] font-semibold text-cyan-300 disabled:opacity-50"/g)).toHaveLength(2);
    expect(marketInsights).toContain('class="min-h-11 rounded border border-slate-700 px-2 py-1 text-[10px] font-semibold text-cyan-300 disabled:cursor-not-allowed disabled:opacity-40"');
    expect(marketInsights).toContain('class="min-h-11 rounded border border-slate-700 px-2 text-[9px] text-cyan-300 disabled:opacity-40"');
    expect(marketInsights).toContain('class="min-h-11 rounded border border-cyan-700 px-2 py-1 text-[10px] font-semibold text-cyan-300 disabled:opacity-40"');
    expect(marketInsights).toContain('class="min-h-11 rounded border border-slate-700 px-2 py-1 text-[10px] text-slate-300"');
    expect(articleDialog).toContain('inline-flex min-h-11 items-center gap-2');
    expect(marketTools).toContain('class="market-tool-card market-tool-card--buy"');
    expect(marketTools).toContain('class="market-tool-card market-tool-card--exit"');
    expect(marketTools).toContain('class="market-tool-card market-tool-card--ai"');
    expect(marketTools).toContain('class="market-tool-card market-tool-card--depth"');
    expect(summaryStyles).toContain('.market-tool-card {');
    expect(summaryStyles).toContain('min-height: 5.15rem;');
    expect(marketTools).toContain('aria-label={translateText(reviewLabel, language)}');
    expect(summary).toContain('data-tranche-details-trigger');
    expect(summary).toContain('aria-haspopup="dialog"');
    expect(summaryStyles.replace(/\s+/g, ' ')).toMatch(/\.tranche-details-trigger\s*\{[^}]*display:\s*inline-flex;[^}]*min-height:\s*2\.75rem;/);
  });

  it('keeps Guest LOTS filters and broker reconciliation actions touch-sized', () => {
    const guestHistory = readSource('../components/GuestTrancheHistory.tsx');
    const reconciliation = readSource('../components/BrokerTransactionReconciliation.tsx');

    expect(guestHistory.match(/class="[^"]*min-h-11[^"]*rounded border border-slate-700/g)).toHaveLength(6);
    expect(guestHistory).not.toContain('class="h-8 rounded border border-slate-700');
    expect(reconciliation.match(/inline-flex min-h-11 min-w-11 items-center justify-center rounded border/g)).toHaveLength(3);
    expect(reconciliation).toContain('focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300');
    expect(reconciliation).toContain('focus-visible:outline focus-visible:outline-2 focus-visible:outline-slate-300');
  });

  it('keeps Closed History funding controls at least 44px tall for touch use', () => {
    const source = readSource('../components/ClosedHistoryDesk.tsx');

    expect(source).toContain("role=\"group\" aria-label={translateText('Funding type for trade', getAppLanguage()) + ' ' + ticker}");
    expect(source).toContain("const buttonBase = compact");
    expect(source).toContain("'inline-flex min-h-11 min-w-11 items-center justify-center rounded px-2 py-1 text-[10px] font-bold'");
    expect(source).toContain("'inline-flex min-h-11 flex-1 items-center justify-center rounded px-2 py-1 text-[10px] font-bold'");
    expect(source).toContain("aria-pressed={allocationType === 'cash'}");
    expect(source).toContain("aria-pressed={allocationType === 'margin'}");
    expect(source).toContain("aria-pressed={allocationType === 'mix'}");
  });

  it('does not display missing margin quotes as zero-value positions or false negative returns', () => {
    const source = readSource('../components/SummaryMetricsGrid.tsx');
    expect(source).toContain('getUsableMarketPrice(pos.currentPrice)');
    expect(source).toContain("usableMarketPrice !== null ? formatUSD(usableMarketPrice) : '—'");
    expect(source).toContain("translateText('Unrealized return unavailable', getAppLanguage())");
    expect(source).toContain('unpricedMarginPositionCount > 0');
    expect(source).toContain("translateText('Unpriced positions', getAppLanguage())");
    expect(source).toContain('valuationStatus={valuationStatus}');
    const riskInputs = readSource('../domain/allocatedPositionMarginRisk.ts');
    expect(source).toContain('const riskValuationStatus = allocatedRiskInput.quality;');
    expect(source).toContain('valuationStatus={riskValuationStatus}');
    expect(riskInputs).toContain('cashHoldingsForQuotes');
    expect(riskInputs).toContain('accountBalanceStale: brokerBalanceIsStale');
    expect(source).toContain("valuationStatus === 'incomplete'");
    expect(source).toContain('Margin risk estimate unavailable until the account balance and every holding can be valued.');
    expect(source).not.toContain('Some market quotes or broker account data are stale, delayed, or lack verifiable observation times.');
  });



  it('marks the compact admin Balance equity badge as partial when holdings are unpriced', () => {
    const source = readSource('../components/TickerTab.tsx');
    expect(source).toContain('portfolioValuation.unpricedHoldings > 0');
    expect(source).toContain('hasPricedPortfolioHoldings = portfolioValuation.pricedHoldings > 0');
    expect(source).toContain('formatPortfolioEquityBadge({');
    expect(source).toContain('hasUnpricedHoldings: isAdmin ? hasUnpricedPortfolioHoldings : hasUnpricedGuestHoldings');
    expect(source).toContain("'Partial value: holdings without a valid market quote are excluded.'");
    expect(source).toContain("aria-label={`${translateText('Balance', getAppLanguage())}: ${equityBadgeText}. ${equityBadgeTitle}`}");
  });

  it('makes the Margin projection table a named keyboard-scrollable region', () => {
    const source = readAppShellSource();
    expect(source).toContain('<TableScrollRegion');
    expect(source).toContain("label={translateText('Portfolio projection by date', getAppLanguage())}");
    expect(source).toContain('id="projectionTableContainer"');
    expect(source).toContain('</TableScrollRegion>');
  });

  it('gives Cash, LOTS, and Settings data tables column headers', () => {
    const paths = [
      '../features/cashCushion/components/CashCushionHoldingsTable.tsx',
      '../components/GuestTrancheHistory.tsx',
      '../components/SettingsWorkspaceAdminSection.tsx'
    ];
    for (const path of paths) {
      const headers = getTableHeaderTags(readSource(path));
      expect(headers.length, path).toBeGreaterThan(0);
      expect(headers.every((tag) => tag.includes('scope="col"')), path).toBe(true);
    }
  });

  it('exposes closed trade history as a named region of semantic entries', () => {
    const source = readSource('../components/ClosedHistoryDesk.tsx');
    expect(source).toContain('aria-label={translateText(\'Closed trade history\', getAppLanguage())}');
    expect(source).toContain('<article key={allocationKey}');
    expect(source).not.toContain('<table');
  });

  it('uses the same positive-price fallback across broker cash refresh and tranche valuation', () => {
    const app = readSource('../bootstrap/portfolioApplicationRuntime.ts');
    const cashModel = readSource('../features/cashCushion/domain/cashCushionModel.ts');
    expect(app).toContain('getPositiveMarketPrice(holding.currentPrice, holding.price)');
    expect(app.split('const brokerCashHoldings = classified.cashStocks.map((holding) => {').length - 1).toBe(3);
    expect(cashModel).toContain('getCashHoldingMarketPrice(cashHolding || {}) ??');
    expect(cashModel).toContain('getCashHoldingMarketPrice({ currentPrice: tranche.marketPrice })');
  });

  it('warns before a manual cloud pull can replace local portfolio changes', () => {
    const settings = [
      readSource('../components/SettingsDesk.tsx'),
      readSource('../components/SettingsSyncBackupSection.tsx')
    ].join('\n');
    expect(settings).toContain("aria-label={translateText('Replace local portfolio from cloud')}");
    expect(settings).toContain("aria-label={translateText('Reset local and cloud portfolio data')}");
    expect(settings).toContain("Replace this device's local portfolio with the latest shared cloud snapshot. Unsynced local changes can be lost; export a JSON backup first.");
    expect(settings).toContain("Pull cloud replaces this device's local portfolio with the shared KV cloud snapshot. Changes that have not synced can be lost.");
    expect(settings).toContain("Reset deletes saved portfolio and history data from this device and KV cloud. TradeNet records held by the broker are not deleted.");
    expect(settings).toContain("Export a JSON backup before pulling cloud state or resetting the portfolio.");
    expect(settings).toContain("const confirmed = window.confirm(translateText(\"Pulling cloud will replace this device's local portfolio with the shared KV cloud snapshot. Any changes that have not synced can be lost. Export a JSON backup first if you may need them. Continue?\"));");
    expect(settings).toContain("if (confirmed) void applicationRuntime.sync.syncCloudState('pull', { replaceLocalState: true });");
  });

  it('prevents deferred local writes from undoing an explicit cloud replacement', () => {
    const app = readSource('../bootstrap/portfolioApplicationRuntime.ts');
    const gate = readSource('../services/startupCloudWriteGate.ts');

    expect(app).toContain('startupCloudWriteGate.beginConfirmedReplacement()');
    expect(app).toContain('if (activeCloudStateWrite) await activeCloudStateWrite;');
    expect(app).toContain('startupCloudWriteGate.finishConfirmedReplacement(succeeded, wasStartupSuppressed)');
    expect(app).toContain('if (gistSyncTimeout) clearTimeout(gistSyncTimeout);');
    expect(gate).toContain('pending = false;');
    expect(gate).toContain("return 'discarded';");
  });

  it('gives new user credentials explicit accessible names', () => {
    const source = readSource('../components/SettingsWorkspaceAdminSection.tsx');
    expect(source).toContain("aria-label={translateText('User name')}");
    expect(source).toContain("aria-label={translateText('Password (6+ characters)')}");
  });

  it('keeps admin user-management and broker-rule actions at least 44px for touch use', () => {
    const source = [
      readSource('../components/SettingsWorkspaceAdminSection.tsx'),
      readSource('../components/SettingsBrokerSection.tsx')
    ].join('\n');

    expect(source.match(/min-h-11 min-w-11/g)).toHaveLength(5);
    expect(source).toContain("translateText('Add user')");
    expect(source).toContain("translateText('Save')");
    expect(source).toContain("translateText('Delete')");
    expect(source).toContain('Save rules');
    expect(source).toContain('Restore defaults');
  });
});


describe('position integrity valuation guard wiring', () => {
  it('uses the shared broker-snapshot freshness policy for the margin-risk valuation gate', () => {
    const source = readSource('../components/SummaryMetricsGrid.tsx');
    const valuation = readSource('../domain/portfolioValuation.ts');
    expect(source).toContain('isBrokerAccountBalanceProvisional({');
    expect(source).toContain('accountBalanceStale: brokerBalanceIsStale');
    expect(valuation).toContain("input.quality !== 'complete'");
    expect(valuation).toContain("input.status !== 'current'");
  });
});
