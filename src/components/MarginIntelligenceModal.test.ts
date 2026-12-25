import { readAppShellSource } from './appShell/sourceContractTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getSafeNewsArticleUrl } from '../features/quotes/marketInsightsContent';

describe('Margin Intelligence source article links', () => {
  it('accepts only absolute HTTP(S) URLs without credentials or unsafe schemes', () => {
    expect(getSafeNewsArticleUrl('https://example.com/article')).toBe('https://example.com/article');
    expect(getSafeNewsArticleUrl('http://example.com/article')).toBe('http://example.com/article');
    expect(getSafeNewsArticleUrl('javascript:alert(1)')).toBeNull();
    expect(getSafeNewsArticleUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(getSafeNewsArticleUrl('https://user:password@example.com/article')).toBeNull();
  });

  it('validates provider-supplied URLs before rendering external links', () => {
    const source = readFileSync(new URL('./MarginIntelligenceModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain('const safeArticleUrl = getSafeNewsArticleUrl(article.url)');
    expect(source).toContain('href={safeArticleUrl}');
    expect(source).toContain('rel="noopener noreferrer"');
    expect(source).not.toContain('href={article.url}');
  });
  it('keeps AI-provider data-use details available through a compact tooltip', () => {
    const source = readFileSync(new URL('./MarginIntelligenceModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain("import { InfoTooltip } from './InfoTooltip';");
    expect(source).toContain("<InfoTooltip label={translateText('AI data use and storage', getAppLanguage())} align=\"end\">");
    expect(source).toContain('When a Margin Intelligence review is generated, selected portfolio facts and up to 12 recent news headlines and summaries are sent to Google Gemini. The generated review and selected source metadata are saved as an encrypted cloud digest.');
    expect(source).not.toContain('InfoDisclosure');
  });

  it('renders only source cards explicitly cited by validated analysis', () => {
    const source = readFileSync(new URL('./MarginIntelligenceModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain('const citedArticles = data.loading || invalidReview || reviewStatus === \'failed\'');
    expect(source).toContain('const showAnalysis = !data.loading && !invalidReview && Boolean(data.analysis)');
    expect(source).toContain('citedArticles.map((article, index)');
    expect(source).not.toContain('data.articles.map((article, index)');
    expect(source).not.toContain('News coverage by position');
    expect(source).toContain('{showAnalysis && <div data-animate-content');
    expect(source).toContain('{invalidReview && !data.loading && <div');
    expect(source).toContain('data.error && !invalidReview');
  });

  it('hides the previous analysis and source cards while a refresh is in flight', () => {
    const source = readFileSync(new URL('./MarginIntelligenceModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain('const showAnalysis = !data.loading && !invalidReview && Boolean(data.analysis)');
    expect(source).toContain("const citedArticles = data.loading || invalidReview || reviewStatus === 'failed'");
    expect(source).toContain('{data.loading && <div');
    expect(source).toContain("data.stale && reviewStatus === 'previous' && !invalidReview && !data.loading && !data.error");
    expect(source).not.toContain("reviewStatus === 'current' && !data.loading && <div");
  });

  it('consolidates stale-review context into refresh errors and hides stale notices on success', () => {
    const source = readFileSync(new URL('./MarginIntelligenceModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain("data.stale && reviewStatus === 'previous' && !invalidReview && !data.loading && !data.error");
    expect(source).toContain("reviewStatus === 'previous' && !data.stale && !data.loading && !data.error");
    expect(source).toContain("reviewStatus === 'previous' && data.stale && <p");
    expect(source).toContain("translateText('This saved review is from an earlier snapshot. It may not reflect the current portfolio or news.'");
  });

  it('keeps citation cards collapsed until the user opens the sources section', () => {
    const source = readFileSync(new URL('./MarginIntelligenceModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain('<details class="mt-5 border-t border-slate-800 pt-4">');
    expect(source).toContain('<summary class="cursor-pointer text-xs font-bold uppercase tracking-wider text-slate-400">');
    expect(source).toContain('<ul class="mt-3 space-y-2">');
  });

  it('refreshes canonical portfolio inputs before requesting a new AI assessment', () => {
    const app = readAppShellSource();
    const refreshStart = app.indexOf('const refreshMarginIntelligence = useCallback');
    const refreshEnd = app.indexOf('const closeExitComparison', refreshStart);
    const refreshHandler = app.slice(refreshStart, refreshEnd);

    expect(refreshStart).toBeGreaterThanOrEqual(0);
    expect(refreshHandler).toContain("applicationRuntime.sync.requestPageData('BALANCE', 'refresh')");
    expect(refreshHandler).toContain('if (!portfolioDataRefreshed)');
    expect(refreshHandler).toContain("emitUiEvent('margin:intelligence-request'");
    expect(refreshHandler.indexOf('if (!portfolioDataRefreshed)'))
      .toBeLessThan(refreshHandler.indexOf("emitUiEvent('margin:intelligence-request'"));
    expect(refreshHandler).toContain('marginIntelligenceRefreshGenerationRef.current');
    expect(app).toContain('onRefresh={refreshMarginIntelligence}');

    const appRuntime = readFileSync(new URL('../bootstrap/portfolioApplicationRuntime.ts', import.meta.url), 'utf8');
    expect(appRuntime).toContain("quotes: (trigger) => refreshAllLivePrices(trigger === 'startup' || trigger === 'refresh')");
    expect(appRuntime).toContain("'broker-account': (trigger) => refreshSupplementalPortfolioData(trigger === 'refresh')");
    expect(appRuntime).toContain('portfolioBrokerRefreshRuntime.refreshAccountInfo(true)');
    expect(app).toContain('refreshAccountInfoForWait: (force) => brokerDataRuntime.refreshAccountInfo(session, force)');
  });

});
