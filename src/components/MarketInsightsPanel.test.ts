import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readMarketInsightsSource();

function readMarketInsightsSource(): string {
  return [
    './MarketInsightsPanel.tsx',
    './MarketInsightsLoadingSkeleton.tsx',
    './MarketInsightsNewsSection.tsx',
    './MarketInsightsFundamentalsSection.tsx',
    './MarketInsightsAnalystsSection.tsx',
    './MarketInsightsCalendarSection.tsx',
    './MarketInsightsSentimentSection.tsx',
    './marketInsightsPresentation.ts'
  ].map(path => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\n');
}

describe('Combined Market Insights ticker selection', () => {
  it('uses selectedTicker without navigating away from Combined', () => {
    expect(source).toContain('getMarketInsightsTicker(state)');
    expect(source).not.toContain('selectedTicker: state.activeView');
    expect(source).toContain('portfolioStore.setDerivedState({ selectedTicker: nextTicker }, false)');
    expect(source).toContain('id="marketInsightsTickerSelect"');
  });

  it('shows the selector only for Combined view with multiple positions', () => {
    expect(source).toContain("const isCombinedView = activeView === 'COMBINED'");
    expect(source).toContain('isCombinedView && tickerOptions.length > 1');
  });
});


describe('Market Insights retry and stale-data presentation', () => {
  it('keeps one retry affordance when stale research data is visible and a header retry when no snapshot exists', () => {
    expect(source).toContain("requestPlan.deepData && (!error || !currentStockData)");
    expect(source).toContain("translateText('Retry market data refresh', getAppLanguage())");
    expect(source).toContain("translateText('Refresh failed; showing previously loaded market data.', getAppLanguage())");
  });
});

describe('Market Insights news quantity control', () => {
  it('defaults to three visible articles and allows a bounded choice from three through ten', () => {
    expect(source).toContain('const [newsDisplayLimit, setNewsDisplayLimit] = useState(3)');
    expect(source).toContain('currentNewsData.slice(0, newsDisplayLimit)');
    expect(source).toContain('value >= 3 && value <= 10');
    expect(source).toContain('Array.from({ length: 8 }, (_, index) => index + 3)');
    expect(source).toContain("translateText('News count', getAppLanguage())");
  });
});


describe('Market Insights responsive feeds and keyboard tabs', () => {
  it('keeps the tablist keyboard-accessible with touch-sized tabs', () => {
    expect(source).toContain('id="marketInsightsTabs"');
    expect(source).toContain('role="tablist"');
    expect(source).toContain('onKeyDown={handleTabKeyDown}');
    expect(source).toContain('role="tab"');
    expect(source).toContain('min-h-11 whitespace-nowrap');
    expect(source).toContain('aria-selected={selected}');
    expect(source).toContain('tabIndex={selected ? 0 : -1}');
  });

  it('uses container-width grids for News and Stocktwits while preserving narrow-sidebar single columns', () => {
    expect(source).toContain('news-feed-list @container h-[240px]');
    expect(source).toContain('stocktwits-feed-list @container h-[306px]');
    expect(source.match(/grid grid-cols-1 gap-2\.5 @lg:grid-cols-2/g)?.length).toBe(2);
    expect(source).toContain('col-span-full rounded border border-slate-800');
  });

  it('distinguishes provider publication time from app receipt time and labels estimates as sourced', () => {
    expect(source).toContain("translateText('Published', getAppLanguage())");
    expect(source).toContain("translateText('App received', getAppLanguage())");
    expect(source).toContain("translateText('Provider-sourced fundamentals', getAppLanguage())");
    expect(source).toContain("translateText('Provider analyst estimates · not a prediction', getAppLanguage())");
    expect(source).toContain("translateText('Community posts are user discussion, not verified market evidence.', getAppLanguage())");
    expect(source).toContain('aria-busy={currentNewsLoading}');
  });

  it('retains the existing loading, empty, and error branches for both feeds', () => {
    expect(source).toContain("translateText('Loading company news…', getAppLanguage())");
    expect(source).toContain("translateText('Loading Stocktwits stream…', getAppLanguage())");
    expect(source).toContain("translateText('Failed to load news', getAppLanguage())");
    expect(source).toContain("translateText('No recent news found.', getAppLanguage())");
    expect(source).toContain("translateText('Stocktwits unavailable', getAppLanguage())");
    expect(source).toContain("translateText('No recent Stocktwits messages found.', getAppLanguage())");
  });
});
