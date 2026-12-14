import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

describe('administrator Risk & Stress desk', () => {
  it('limits history requests to the mounted desk lifecycle and aborts superseded work', () => {
    const source = readSource('./RiskDesk.tsx');
    expect(source).toContain('selectRiskHistoryTargets(snapshot, 8)');
    expect(source).toContain('new AbortController()');
    expect(source).toContain('signal: controller.signal');
    expect(source).toContain('marketHistoryProviderRegistry.fetchDailyHistory');
    expect(source).toContain('return () => controller.abort()');
    expect(source).toContain('applyMarketHistoryCorrectionsToResult');
    expect(source).toContain('record.currency === active.currency');
    expect(source).toContain('record.exchange === active.exchange');
    expect(source).toContain('calculateHistoricalRisk');
    expect(source).toContain('calculateHistoricalCorrelation');
    expect(source).toContain('record.currency === active.currency');
    expect(source).toContain('record.exchange === active.exchange');
    expect(source).toContain('formatRiskTimestamp(record.series.observedAt, language)');
    expect(source).toContain("record.correctionStatus === 'review_required'");
    expect(source).toContain('colSpan={4}');
    expect(source).toContain("formatRiskTimestamp(record.series.observedAt, language)");
    expect(source).toContain("formatRiskTimestamp(record.receivedAt, language)");
    expect(source).toContain('receivedAt: sourceResult.receivedAt ?? null');
    expect(source).not.toContain('receivedAt: sourceResult.receivedAt || Date.now()');
    expect(source).toContain("record.correctionStatus === 'review_required'");
    expect(source).toContain("colSpan={4}");
  });

  it('keeps the Combined preview free of historical-provider and stress-desk dependencies', () => {
    const preview = readSource('./PortfolioRiskPreview.tsx');
    expect(preview).toContain('buildPortfolioRiskSnapshot');
    expect(preview).not.toContain('marketHistoryProviderRegistry');
    expect(preview).not.toContain('applyMarketHistoryCorrectionsToResult');
    expect(preview).not.toContain('calculateRiskStressScenario');
  });

  it('uses read-only domain calculations and does not write portfolio or broker state', () => {
    const source = readSource('./RiskDesk.tsx');
    expect(source).toContain('calculatePortfolioRiskSnapshot');
    expect(source).toContain('calculateRiskStressScenario');
    expect(source).not.toContain('portfolioStore.');
    expect(source).not.toContain('emitBrokerEvent(');
    expect(source).not.toContain('emitUiEvent(');
    expect(source).not.toContain('saveState(');
    expect(source).not.toContain('pushStateToCloud(');
  });

  it('keeps Risk navigation and the full desk administrator-only', () => {
    const app = readSource('../App.tsx');
    const navigation = readSource('./TickerTab.tsx');
    expect(app).toContain("permissions.isAdmin && activeDeskView === 'COMBINED'");
    expect(app).toContain("{permissions.isAdmin && activeDeskView === 'COMBINED' && (");
    expect(app).toContain("{permissions.isAdmin && activeDeskView === 'RISK' && (");
    expect(app).toContain("activeDeskView === 'RISK' && (");
    expect(app).toContain('id="riskDeskContainer"');
    expect(app).toContain("import('./components/RiskDesk')");
    expect(app).toContain("import('./components/PortfolioRiskPreview')");
    expect(app).toContain('["CASH_CUSHION", "BALANCE", "CLOSED_HISTORY", "GUEST_HISTORY", "RISK", "SETTINGS"]');
    expect(navigation).toContain("isAdmin && (");
    expect(navigation).toContain("onClick={() => selectView('RISK')}");
    expect(navigation).toContain("selectView('RISK')");
    expect(navigation).toContain("activeView === 'RISK'");
  });

  it('presents an accessible drawdown path and supports individual shocks for all tracked tickers', () => {
    const source = readSource('./RiskDesk.tsx');
    expect(source).toContain('role="img"');
    expect(source).toContain('aria-label={label}');
    expect(source).toContain('<DrawdownSparkline');
    expect(source).toContain('stressTickers.map(ticker => (');
    expect(source).toContain('Shock override for {ticker}');
  });
});
