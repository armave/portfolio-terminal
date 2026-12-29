import { readAppShellSource } from './appShell/sourceContractTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('progressive disclosure coverage', () => {
  it('marks the existing quote provenance trigger and market action explanations', () => {
    const app = readAppShellSource();
    const summary = read('./SummaryMetricsGrid.tsx');
    const marketTools = read('./MarginMarketTools.tsx');
    expect(app).toContain('<InfoMarker />');
    expect(app).toContain('aria-expanded={quoteProviderDetailsOpen}');
    expect(summary).toContain('<InfoTooltip');
    expect(marketTools).toContain('Preview average entry, P&L and margin impact. No order is placed.');
    expect(marketTools).toContain('Compare hypothetical exit dates, prices and net proceeds.');
    expect(summary).not.toContain("<p>{translateText('Model trades, compare exits and research market conditions.",);
  });

  it('keeps portfolio attention states visible while allowing diagnostics to remain collapsed', () => {
    const health = read('./PortfolioHealthCenter.tsx');
    expect(health).toContain("translateText('Needs attention', language)");
    expect(health).toContain('const showDetails = detailsOpen;');
    expect(health).toContain('hidden={!showDetails}');
    expect(health).not.toContain('disabled={attentionCount > 0}');
    expect(health).toContain('<InfoTooltip label={title}>{detail}</InfoTooltip>');
  });

  it('marks financial and data-quality caveats without removing them from the interface', () => {
    const balance = read('../features/cashCushion/components/CashCushionHoldingsSummary.tsx');
    const cash = read('./CashActivityLedger.tsx');
    const closed = read('./ClosedHistoryDesk.tsx');
    const performance = read('./PortfolioPerformancePanel.tsx');
    expect(balance).toContain('<InfoTooltip');
    expect(balance).toContain("translateText('Priced holdings only; some quotes are unavailable.'");
    expect(cash).toContain('<InfoTooltip');
    expect(cash).toContain('Verified inflows less outflows across the current filters · not realized trading P&L');
    expect(closed).toContain('<InfoTooltip');
    expect(closed).toContain('Known fees and commissions are a lower bound; missing fee or commission inputs may increase actual costs.');
    expect(performance).toContain('<InfoDisclosure');
    expect(performance).toContain('TWR uses linked Modified Dietz, a flow-weighted approximation.');
  });

  it('keeps AI data-use details discoverable through a tooltip and live-feed diagnostics in disclosures', () => {
    const ai = read('./MarginIntelligenceModal.tsx');
    const buyMore = read('./BuyMoreModal.tsx');
    const exitComparison = read('./ExitComparisonModal.tsx');
    const depth = read('./MarketDepthModal.tsx');
    expect(ai).toContain("<InfoTooltip label={translateText('AI data use and storage'");
    expect(ai).toContain('selected portfolio facts and up to 12 recent news headlines');
    expect(buyMore).toContain('<InfoDisclosure label={translateText(\'Scenario summary\', language)}>');
    expect(buyMore).not.toContain('useDeviceDisclosure');
    expect(exitComparison).toContain('<InfoTooltip');
    expect(exitComparison).toContain('Projected cash/debt balance');
    expect(depth).toContain("<InfoDisclosure label={depthText('Feed diagnostics'");
    expect(depth).toContain("depthText('Authenticated live book · read-only')");
    expect(depth).toContain('No live Market Depth data is available.');
  });

  it('keeps explanatory notes in modal tooltips or collapsed disclosures', () => {
    const auth = read('./AuthModal.tsx');
    const brokerCapacity = read('./BrokerScenarioCapacityNotice.tsx');
    const exit = read('./ExitComparisonModal.tsx');
    const buyMore = read('./BuyMoreModal.tsx');
    const ai = read('./MarginIntelligenceModal.tsx');
    const depth = read('./MarketDepthModal.tsx');
    const risk = read('./MarginRiskOverviewModal.tsx');
    const news = read('./MarketNewsArticleDialog.tsx');

    expect(auth).toContain('<InfoTooltip label={setupRequired ?');
    expect(auth).toContain('Initial setup is one-time. Use the Worker Gateway Secret');
    expect(auth).toContain('Use at least 6 characters.');
    expect(auth).not.toContain('<span class="text-[10px] text-slate-500">{translateText(\'Use at least 6 characters.\'');
    expect(brokerCapacity).toContain('<InfoTooltip label={translateText(\'Broker capacity not verified\', language)}>');
    expect(brokerCapacity).toContain('Broker account buying power and instrument buy/sell quantity limits');
    expect(brokerCapacity).not.toContain('class="mt-1 text-[11px] leading-relaxed text-slate-400"');
    expect(exit).toContain("<InfoTooltip label={translateText('Expected exit price', language)}>");
    expect(exit).toContain('Inputs and latest results are saved automatically in this browser for this account.');
    expect(exit).toContain('Estimate only · no broker order is submitted');
    expect(exit).not.toContain('class="mt-1 max-w-xl text-[10px] leading-relaxed text-slate-400"');
    expect(buyMore).toContain("<InfoTooltip label={translateText('App planning floor', language)}>");
    expect(buyMore).toContain('Inputs and latest results are saved automatically in this browser for this account.');
    expect(buyMore).toContain('Estimate only · no broker order is placed');
    expect(ai).toContain('<InfoTooltip label={translateText(\'AI data use and storage\'');
    expect(ai).toContain('AI-generated analysis can be wrong or incomplete.');
    expect(depth).toContain('<InfoTooltip label={depthText(\'Market Depth\')}>');
    expect(depth).toContain('Contact Freedom Broker to check whether deeper market-data access is available');
    expect(risk).toContain("<InfoTooltip label={translateText('Margin risk overview', language)}>");
    expect(risk).toContain("<InfoTooltip label={translateText('Data quality', language)}>");
    expect(news).toContain('<InfoDisclosure label={translateText(\'Company news\', getAppLanguage())}>');
    expect(news).toContain('A summary is not available from the news provider.');
  });

  it('uses marked disclosures for long Settings explanations', () => {
    const settings = [
      read('./SettingsDesk.tsx'),
      read('./SettingsSyncBackupSection.tsx'),
      read('./SettingsWorkspaceAdminSection.tsx'),
      read('./SettingsPortfolioSection.tsx'),
      read('./SettingsBrokerSection.tsx'),
      read('./SettingsMaintenanceSection.tsx')
    ].join('\n');
    const risk = read('./MarginRiskOverviewModal.tsx');
    const summary = read('./SummaryMetricsGrid.tsx');
    const insights = [read('./MarketInsightsPanel.tsx'), read('./MarketInsightsCalendarSection.tsx')].join('\n');
    expect(risk).toContain('<InfoDisclosure');
    expect(risk).toContain("translateText('Stress scenario assumptions', language)");
    expect(risk).toContain('This sensitivity is illustrative, not a broker call price or liquidation forecast.');
    expect(risk).toContain('<details class="margin-risk-overview-disclosure">');
    expect(risk).toContain('<details class="margin-risk-overview-disclosure margin-risk-stress-disclosure">');
    const summaryStart = risk.indexOf('<div class="margin-risk-overview-grid">');
    const summaryEnd = risk.indexOf('</div>', summaryStart);
    const primarySummary = risk.slice(summaryStart, summaryEnd);
    expect((primarySummary.match(/<OverviewItem/g) ?? [])).toHaveLength(4);
    expect(primarySummary).toContain("translateText('Risk status', language)");
    expect(primarySummary).toContain("translateText('Data quality', language)");
    expect(primarySummary).not.toContain("Configured maintenance threshold");
    expect(risk).toContain("value={collateralText}");
    expect(risk).toContain("translateText('Configured maintenance threshold', language)");
    expect(risk).toContain("riskSnapshot.longExposure");
    expect(risk).toContain("riskSnapshot.initialMarginRequirement.amount");
    expect(risk).not.toContain('class="margin-risk-overview-disclosure" open');
    expect(risk).not.toContain('class="margin-risk-overview-disclosure margin-risk-stress-disclosure" open');
    expect(summary).toContain('<InfoTooltip label={translateText(\'STOP-OUT BUFFER\', language)}>{stopOutTitle}</InfoTooltip>');
    expect(insights).toContain('<InfoTooltip label={marketEventLabel(\'Corporate actions\')}>');
    expect(settings).toContain("<InfoDisclosure label={translateText('Synchronization details'");
    expect(settings).toContain("<InfoDisclosure label={translateText('Planning notes'");
    expect(settings).toContain('These browser-stored assumptions affect modeled financing and transaction costs.');
    expect(settings).toContain('<InfoTooltip');
    expect(settings).toContain('<label for="portfolioMinimumRemainingBalanceUsd">');
    expect(settings).toContain('id="portfolioMinimumRemainingBalanceUsd"');
  });
});
