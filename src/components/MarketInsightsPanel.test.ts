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

  it('retains the existing loading, empty, and error branches for both feeds', () => {
    expect(source).toContain('MarketInsightsLoadingSkeleton label="Loading company news…"');
    expect(source).toContain('MarketInsightsLoadingSkeleton label="Loading Stocktwits stream…"');
    expect(source).toContain('Failed to load news:');
    expect(source).toContain('No recent news found.');
    expect(source).toContain('Stocktwits unavailable:');
    expect(source).toContain('No recent Stocktwits messages found.');
  });
});
