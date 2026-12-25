import { readAppShellSource } from './appShell/sourceContractTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  resolveAccountStreamHealthState,
  resolvePortfolioQuoteHealthState,
  resolveTradeHistoryHealthState
} from '../ui/portfolioHealthStatus';

function readSource(): string {
  return readFileSync(new URL('./PortfolioHealthCenter.tsx', import.meta.url), 'utf8');
}

describe('Portfolio Health Center', () => {
  it('classifies source health without conflating cached records and confirmed provider refreshes', () => {
    expect(resolvePortfolioQuoteHealthState({
      total: 1, fresh: 1, stale: 0, delayed: 0, unknown: 0, unavailable: 0
    })).toBe('current');
    expect(resolvePortfolioQuoteHealthState({
      total: 1, fresh: 0, stale: 0, delayed: 0, unknown: 1, unavailable: 0
    })).toBe('attention');
    expect(resolveAccountStreamHealthState({
      connected: true, connectionStatus: 'connected', portfolioReceived: false, ordersReceived: true
    })).toBe('waiting');
    expect(resolveAccountStreamHealthState({
      connected: true,
      connectionStatus: 'connected',
      portfolioReceived: true,
      ordersReceived: true,
      lastRestProbeAt: 1_000,
      now: 2_000
    })).toBe('verified');
    expect(resolveTradeHistoryHealthState(null, 4)).toBe('cached');
    expect(resolveTradeHistoryHealthState(null, 0)).toBe('unknown');
  });

  it('remounts on account session-generation changes to prevent prior-session status flashes', () => {
    const app = readAppShellSource();
    expect(app).toContain('key={`portfolio-health-${accountSession?.identity ?? \'none\'}-${accountSession?.generation ?? -1}`}');
  });

  it('keeps the three detailed source cards and read-only reconciliation entry in the Combined workspace', () => {
    const source = readSource();
    for (const label of [
      'TradeNet account stream', 'Market quotes', 'Trade history',
      'Broker reconciliation', 'Review broker activity'
    ]) {
      expect(source).toContain(label);
    }
    expect(source).toContain('getLastExecutedTradesRefreshAt(sessionKey)');
    expect(source).toContain('refresh.sessionIdentity === sessionKey');
    expect(source).toContain('resolveCloudSyncTone(cloudStatus, cloudSyncStatus)');
    expect(source).toContain('summarizeQuoteFreshness(quoteHoldings, now, refreshIntervalMs)');
    expect(source).toContain('const now = useSharedUiClock(30_000);');
    expect(source).toContain('attentionCount');
    expect(source).toContain("quoteState !== 'current'");
    expect(source).toContain("streamState !== 'live' && streamState !== 'verified'");
    expect(source).toContain("tradeState !== 'confirmed'");
    expect(source).toContain('const showDetails = detailsOpen;');
    expect(source).toContain('data-testid="portfolio-health-summary"');
    expect(source).toContain('data-testid="portfolio-health-details-toggle"');
    expect(source).toContain('aria-expanded={showDetails}');
    expect(source).toContain('aria-controls="portfolioHealthDetails"');
    expect(source).toContain('min-h-11');
    expect(source).toContain('hidden={!showDetails}');
    expect(source).not.toContain('disabled={attentionCount > 0}');
    expect(source).toContain('<InfoTooltip label={title}>{detail}</InfoTooltip>');
    expect(source).toContain("actionLabel={streamState !== 'live' && streamState !== 'verified' ? translateText('Check account stream', language) : undefined}");
    expect(source).toContain('Quote stream paused while the market is closed. Last-known-good prices are retained.');
    expect(source).toContain('subscribeFreedomQuoteStreamStatus(setQuoteStreamStatus)');
    expect(source).toContain("actionLabel={tradeState !== 'confirmed' ? translateText('Open Trades', language) : undefined}");
    expect(source).toContain("actionLabel={quoteState === 'attention' || quoteState === 'delayed' ? translateText('Review holdings', language) : undefined}");
    expect(source).toContain('xl:grid-cols-3');
  });

  it('keeps cloud failures in attention accounting and provides a contextual Settings recovery route without a duplicate card', () => {
    const source = readSource();
    expect(source).toContain('const cloudTone = resolveCloudSyncTone(cloudStatus, cloudSyncStatus);');
    expect(source).toContain("const needsCloudRecovery = cloudTone === 'conflict' || cloudTone === 'error' || cloudTone === 'warning';");
    const attentionCriteria = source.slice(
      source.indexOf('const attentionCount ='),
      source.indexOf('].filter(Boolean).length', source.indexOf('const attentionCount ='))
    );
    expect(attentionCriteria).toContain("cloudTone !== 'success'");
    expect(source).toContain('{needsCloudRecovery && (');
    expect(source).toContain('data-testid="portfolio-health-cloud-recovery"');
    expect(source).toContain('onClick={onOpenSettings}');
    expect(source).not.toContain("title={translateText('Cloud portfolio', language)}");
  });
  it('shows distinct quote freshness counts and never describes unknown observation time as fresh', () => {
    const source = readSource();
    expect(source).toContain('data-testid="portfolio-quote-quality-breakdown"');
    expect(source).toContain("['Fresh', quoteSummary.fresh");
    expect(source).toContain("['Stale', quoteSummary.stale");
    expect(source).toContain("['Delayed', quoteSummary.delayed");
    expect(source).toContain("['Unknown', quoteSummary.unknown");
    expect(source).toContain("['Unavailable', quoteSummary.unavailable");
    expect(source).toContain('Unknown observation time is not evidence of a fresh quote.');
  });

});

describe('Portfolio Health Center cross-device source cards', () => {
  it('keeps source cards equal-height, readable and independently actionable at touch size', () => {
    const source = readSource();
    expect(source).toContain('flex h-full min-w-0 flex-col');
    expect(source).toContain('break-words text-sm font-semibold leading-snug');
    expect(source).toContain('mt-auto inline-flex min-h-11');
    for (const title of ['TradeNet account stream', 'Market quotes', 'Trade history']) {
      expect(source).toContain(title);
    }
  });
});
