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
  it('keeps the external AI-provider disclosure available but collapsed by default', () => {
    const source = readFileSync(new URL('./MarginIntelligenceModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain("import { InfoDisclosure } from './InfoDisclosure';");
    expect(source).toContain("<InfoDisclosure label={translateText('AI data use and storage', getAppLanguage())} className=\"mt-2\">");
    expect(source).toContain('When a Margin Intelligence review is generated, selected portfolio facts and up to 12 recent news headlines and summaries are sent to Google Gemini. The generated review and selected source metadata are saved as an encrypted cloud digest.');
    expect(source).toContain('translateText(');
  });

  it('renders only source cards explicitly cited by validated analysis', () => {
    const source = readFileSync(new URL('./MarginIntelligenceModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain('const citedArticles = invalidReview || reviewStatus === \'failed\'');
    expect(source).toContain('const showAnalysis = !invalidReview && Boolean(data.analysis)');
    expect(source).toContain('citedArticles.map((article, index)');
    expect(source).not.toContain('data.articles.map((article, index)');
    expect(source).not.toContain('News coverage by position');
    expect(source).toContain('{showAnalysis && <div data-animate-content');
    expect(source).toContain('{invalidReview && <div');
    expect(source).toContain('data.error && !invalidReview');
  });

  it('refreshes canonical portfolio inputs before requesting a new AI assessment', () => {
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    const refreshStart = app.indexOf('const refreshMarginIntelligence = useCallback');
    const refreshEnd = app.indexOf('const closeExitComparison', refreshStart);
    const refreshHandler = app.slice(refreshStart, refreshEnd);

    expect(refreshStart).toBeGreaterThanOrEqual(0);
    expect(refreshHandler).toContain("view: 'BALANCE'");
    expect(refreshHandler).toContain("trigger: 'refresh'");
    expect(refreshHandler).toContain('if (!portfolioDataRefreshed)');
    expect(refreshHandler).toContain("emitUiEvent('margin:intelligence-request'");
    expect(refreshHandler.indexOf('if (!portfolioDataRefreshed)'))
      .toBeLessThan(refreshHandler.indexOf("emitUiEvent('margin:intelligence-request'"));
    expect(refreshHandler).toContain('marginIntelligenceRefreshGenerationRef.current');
    expect(app).toContain('onRefresh={refreshMarginIntelligence}');

    const appRuntime = readFileSync(new URL('../../app.ts', import.meta.url), 'utf8');
    expect(appRuntime).toContain("quotes: (trigger) => refreshAllLivePrices(trigger === 'startup' || trigger === 'refresh')");
    expect(appRuntime).toContain("'broker-account': (trigger) => refreshSupplementalPortfolioData(trigger === 'refresh')");
    expect(appRuntime).toContain('portfolioBrokerRefreshRuntime.refreshAccountInfo(true)');
    expect(app).toContain('refreshAccountInfoForWait: (force) => brokerDataRuntime.refreshAccountInfo(session, force)');
  });

});
