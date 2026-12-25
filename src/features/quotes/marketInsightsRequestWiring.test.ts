import { readAppShellSource } from '../../components/appShell/sourceContractTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

describe('Market Insights request lifecycle wiring', () => {
  it('keeps the panel instance mounted while the selected ticker changes', () => {
    const app = readAppShellSource();
    const start = app.indexOf('id="marketInsightsPanel"');
    const end = app.indexOf('</section>', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(app.slice(start, end)).not.toContain('key={`market-insights-');
  });

  it('requests each data family only when its tab and opt-in state require it', () => {
    const panel = readSource('../../components/MarketInsightsPanel.tsx');
    expect(panel).toContain('getMarketInsightsRequestPlan(ticker, activeSection, stocktwitsRequested)');
    expect(panel).toContain('if (!requestPlan.news) return;');
    expect(panel).toContain('if (!requestPlan.deepData)');
    expect(panel).toContain('const forceOnStart = deepDataRefreshRequest !== lastDeepDataManualRefreshRef.current;');
    expect(panel).toContain('fetchYahooDeepStockData(ticker, forceOnStart, controller.signal)');
    expect(panel).toContain('}, [ticker, deepDataRefreshRequest, requestPlan.deepData]);');
    expect(panel).not.toContain('}, [ticker, activeSection, requestPlan.deepData]);');
    expect(panel).toContain('onClick={() => setDeepDataRefreshRequest((value) => value + 1)}');
    expect(panel).toContain('disabled={deepDataRequest.ticker === ticker && deepDataRequest.loading}');
    expect(panel).toContain('if (!requestPlan.stocktwits) return;');
    expect(panel).toContain('if (stocktwitsRequested) setStocktwitsRefreshRequest((value) => value + 1);');
    expect(panel).toContain('else setStocktwitsRequested(true);');
  });

  it('keeps same-ticker data visible during refresh and exposes retry after a failed request', () => {
    const panel = readSource('../../components/MarketInsightsPanel.tsx');
    expect(panel).toContain('const loading = requestPlan.deepData && !currentStockData');
    expect(panel).toContain('if (error && !currentStockData)');
    expect(panel).toContain('{error && currentStockData && (');
    expect(panel).toContain("aria-label={translateText('Refresh market data', getAppLanguage())}");
    expect(panel).toContain("aria-label={translateText('Retry market data refresh', getAppLanguage())}");
  });

  it('does not display previous-ticker News, Stocktwits, or deep-data state', () => {
    const panel = [
      readSource('../../components/MarketInsightsPanel.tsx'),
      readSource('../../components/MarketInsightsNewsSection.tsx')
    ].join('\n');
    expect(panel).toContain('stockDataTicker === ticker ? stockData : null');
    expect(panel).toContain('hasCurrentNews ? newsData : []');
    expect(panel).toContain('hasCurrentStocktwits ? stocktwitsData : null');
    expect(panel).toContain('currentNewsData.slice(0, newsDisplayLimit).map((n, idx) =>');
    expect(panel).toContain('currentStocktwitsData?.messages');
  });

  it('uses the HTTP(S)-only external URL boundary for provider-supplied Stocktwits navigation', () => {
    const panel = readSource('../../components/MarketInsightsPanel.tsx');
    const urlPolicy = readSource('./marketInsightsContent.ts');
    expect(panel).toContain('getSafeNewsArticleUrl(currentStocktwitsData?.streamUrl)');
    expect(panel).toContain('{safeStocktwitsStreamUrl && (');
    expect(panel).toContain('href={safeStocktwitsStreamUrl}');
    expect(panel).not.toContain('href={currentStocktwitsData.streamUrl}');
    expect(panel).toContain('target="_blank" rel="noopener noreferrer"');
    expect(urlPolicy).toContain("url.protocol !== 'https:' && url.protocol !== 'http:'");
  });

  it('closes and clears an open News article when the active ticker changes', () => {
    const panel = readSource('../../components/MarketInsightsPanel.tsx');
    const dialog = readSource('../../components/MarketNewsArticleDialog.tsx');
    expect(panel).toContain('const currentSelectedNews = selectedNews?.ticker === ticker ? selectedNews.article : null;');
    expect(panel).toContain('if (selectedNews && selectedNews.ticker !== ticker) setSelectedNews(null);');
    expect(panel).toContain('setSelectedNews({ ticker, article: n });');
    expect(panel).toContain('<MarketNewsArticleDialog');
    expect(panel).toContain('article={currentSelectedNews}');
    expect(dialog).toContain('active: article !== null');
  });

  it('cancels and invalidates older deep-data requests on effect cleanup', () => {
    const panel = readSource('../../components/MarketInsightsPanel.tsx');
    expect(panel).toContain('const controller = new AbortController();');
    expect(panel).toContain('controller.abort();');
    expect(panel).toContain('requestIdRef.current += 1;');
    expect(panel).toContain('if (currentRequestId !== requestIdRef.current) return;');
  });
});
