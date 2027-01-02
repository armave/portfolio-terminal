import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SOURCE_ROOT = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx']);
const TEST_FILE = /\.(?:test|spec)\.[^.]+$/;

function productionSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return productionSourceFiles(path);
    if (!entry.isFile() || !SOURCE_EXTENSIONS.has(extname(entry.name)) || TEST_FILE.test(entry.name)) {
      return [];
    }
    return [path];
  });
}

describe('browser security source boundaries', () => {
  it('enforces the measured interim CSP endpoint allowlist without unsupported meta directives', () => {
    const index = readFileSync(join(SOURCE_ROOT, '..', 'index.html'), 'utf8');

    expect(index).toContain('http-equiv="Content-Security-Policy"');
    expect(index).toContain("default-src 'self'");
    expect(index).toContain("script-src 'self'");
    expect(index).toContain("style-src 'self' 'unsafe-inline'");
    expect(index).toContain("frame-src 'none'");
    expect(index).toContain("media-src 'none'");
    expect(index).toContain("manifest-src 'self'");
    expect(index).toContain("object-src 'none'");
    expect(index).toContain("base-uri 'self'");
    expect(index).not.toContain('frame-ancestors');
    expect(index).toContain('https://trading-proxy.armenavetisyan-sa.workers.dev');
    expect(index).toContain('wss://trading-proxy.armenavetisyan-sa.workers.dev');
    expect(index).toContain('https://finnhub.io');
    expect(index).not.toContain("connect-src https:");
    expect(index).not.toContain("script-src https:");
  });

  it('denies embedded frame loads because the application has no frame embedding surface', () => {
    const index = readFileSync(join(SOURCE_ROOT, '..', 'index.html'), 'utf8');
    const applicationFiles = [
      ...productionSourceFiles(SOURCE_ROOT),
      join(SOURCE_ROOT, 'bootstrap', 'portfolioApplicationRuntime.ts')
    ];
    const frameCreation = /<iframe\b|(?:document\.)?createElement\s*\(\s*['"]iframe['"]\s*\)/i;
    const iframeEmbeds = applicationFiles.filter(path =>
      frameCreation.test(readFileSync(path, 'utf8'))
    );

    expect(index).toContain("frame-src 'none'");
    expect(iframeEmbeds).toEqual([]);
  });

  it('keeps active-origin resource loading limited to the reviewed production document', () => {
    const resourceSink = /<(?:img|iframe|video|audio|source|object|embed|script)\b|(?:document\.)?createElement\s*\(\s*['"](?:img|iframe|video|audio|source|object|embed|script)['"]\s*\)|\b(?:src|srcSet|poster)\s*=|(?:\.|\[['"])(?:src|srcset|poster)(?:['"]\])?\s*=/i;
    const resourceFiles = productionSourceFiles(SOURCE_ROOT).flatMap(path =>
      resourceSink.test(readFileSync(path, 'utf8'))
        ? [path.slice(SOURCE_ROOT.length + 1)]
        : []
    );

    expect(resourceFiles).toEqual([]);
  });

  it('keeps raw HTML insertion APIs out of production application source', () => {
    const forbidden = /\b(?:dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|srcdoc)\b|document\.write\s*\(/;
    const findings = productionSourceFiles(SOURCE_ROOT).flatMap(path => {
      const source = readFileSync(path, 'utf8');
      return forbidden.test(source) ? [path.slice(SOURCE_ROOT.length + 1)] : [];
    });
    expect(findings).toEqual([]);
  });

  it('keeps external navigation confined to fixed or HTTP(S)-validated destinations', () => {
    const boardLinks = readFileSync(join(SOURCE_ROOT, 'components', 'BoardExternalLinks.tsx'), 'utf8');
    const articleDialog = readFileSync(join(SOURCE_ROOT, 'components', 'MarketNewsArticleDialog.tsx'), 'utf8');
    const marginDialog = readFileSync(join(SOURCE_ROOT, 'components', 'MarginIntelligenceModal.tsx'), 'utf8');
    const insightsPanel = readFileSync(join(SOURCE_ROOT, 'components', 'MarketInsightsPanel.tsx'), 'utf8');
    const urlValidator = readFileSync(join(SOURCE_ROOT, 'features', 'quotes', 'marketInsightsContent.ts'), 'utf8');
    const settings = readFileSync(join(SOURCE_ROOT, 'components', 'SettingsDesk.tsx'), 'utf8');

    expect(boardLinks).toContain('const symbol = encodeURIComponent(ticker)');
    expect(boardLinks).toContain('https://finviz.com/stock');
    expect(boardLinks).toContain('https://stocktwits.com/symbol/');
    expect(boardLinks).toContain('https://tradingview.com/chart/');
    expect(boardLinks).toContain('rel="noopener noreferrer"');

    expect(urlValidator).toContain("url.protocol !== 'https:' && url.protocol !== 'http:'");
    expect(urlValidator).toContain('url.username || url.password');
    expect(articleDialog).toContain('getSafeNewsArticleUrl(article.url)');
    expect(marginDialog).toContain('getSafeNewsArticleUrl(article.url)');
    expect(insightsPanel).toContain('getSafeNewsArticleUrl(currentStocktwitsData?.streamUrl)');
    expect(articleDialog).toContain('rel="noopener noreferrer"');
    expect(marginDialog).toContain('rel="noopener noreferrer"');
    expect(insightsPanel).toContain('rel="noopener noreferrer"');

    const settingsExternalLinks = settings.match(/<a\b[^>]*href="[^"]+"/g) || [];
    expect(settingsExternalLinks.every(link => /href="#settings-[a-z-]+"/.test(link))).toBe(true);
  });
  it('keeps runtime-generated research destinations covered by production browser journeys', () => {
    const browserSmoke = readFileSync(join(SOURCE_ROOT, '..', 'scripts', 'browser-smoke.mjs'), 'utf8');
    const operationsSmoke = readFileSync(join(SOURCE_ROOT, '..', 'scripts', 'browser-smoke-operations.mjs'), 'utf8');

    expect(browserSmoke).toContain("page.locator('#tickerMarketTools .market-tools-external a.stock-external-link')");
    expect(browserSmoke).toContain("https://finviz.com/stock?t=MSFT");
    expect(browserSmoke).toContain("https://stocktwits.com/symbol/MSFT");
    expect(browserSmoke).toContain("https://tradingview.com/chart/?symbol=MSFT");
    expect(browserSmoke).toContain("https://tradingview.com/symbols/MSFT/ideas/?sort=recent");
    expect(browserSmoke).toContain("JSON.stringify(actualResearchDestinations) !== JSON.stringify(expectedResearchDestinations)");

    expect(operationsSmoke).toContain("? 'https://stocktwits.com/symbol/AAPL'");
    expect(operationsSmoke).toContain("'javascript:alert(1)'");
    expect(operationsSmoke).toContain("'Stocktwits hostile destination refresh'");
    expect(operationsSmoke).toContain("page.locator('#marketInsightsPanel a')");
    expect(operationsSmoke).toContain("stocktwitsLink.waitFor({ state: 'detached'");
  });

  it('keeps every component JSX anchor inside an explicitly reviewed link boundary', () => {
    const componentRoot = join(SOURCE_ROOT, 'components');
    const anchorFiles = productionSourceFiles(componentRoot)
      .filter(path => /<a\b/.test(readFileSync(path, 'utf8')))
      .map(path => relative(componentRoot, path).split(sep).join('/'))
      .sort();

    expect(anchorFiles).toEqual([
      'BoardExternalLinks.tsx',
      'MarginIntelligenceModal.tsx',
      'MarginSectionNavigation.tsx',
      'MarketInsightsPanel.tsx',
      'MarketNewsArticleDialog.tsx',
      'SettingsDesk.tsx',
    ]);

    const marginNavigationAnchors = readFileSync(join(componentRoot, 'MarginSectionNavigation.tsx'), 'utf8')
      .match(/<a\b[^>]*href="[^"]+"/g) || [];
    expect(marginNavigationAnchors).toHaveLength(6);
    expect(marginNavigationAnchors.every(link =>
      /href="#(?:tickerPositionOverview|tickerAccountContext|tickerMarketTools|portfolioPerformanceHistory|tickerProjectionsSection|marketInsightsPanel)"/.test(link)
    )).toBe(true);
  });

  it('keeps portfolio-linked values and untrusted error details out of browser console diagnostics', () => {
    const app = readFileSync(join(SOURCE_ROOT, 'bootstrap', 'portfolioApplicationRuntime.ts'), 'utf8');
    const api = readFileSync(join(SOURCE_ROOT, 'services', 'api.ts'), 'utf8');
    const insightsPanel = readFileSync(join(SOURCE_ROOT, 'components', 'MarketInsightsPanel.tsx'), 'utf8');
    const activeOrdersStart = app.indexOf("addBrokerEventListener('broker:active-orders'");
    const activeOrdersEnd = app.indexOf("addBrokerEventListener('broker:active-orders-error'", activeOrdersStart);
    const activeOrders = app.slice(activeOrdersStart, activeOrdersEnd);

    expect(activeOrdersStart).toBeGreaterThanOrEqual(0);
    expect(activeOrdersEnd).toBeGreaterThan(activeOrdersStart);
    expect(activeOrders).toContain("logSafeDiagnostic('info', 'broker-data')");
    expect(activeOrders).not.toContain('logAppMessage');
    expect(activeOrders).not.toContain('update.ticker');
    expect(activeOrders).not.toContain('update.price');
    expect(activeOrders).not.toContain('JSON.stringify(marginQuantities)');

    const unsafeConsoleMessages = [
      'logAppMessage(`[Freedom] ${ticker} purchase operation classified as ${selectedType}.`)',
      'logAppMessage(`[Freedom] Updated ${update.ticker} target from active limit sell:',
      'logAppMessage(`[KV Cloud Sync Error]: ${message}`)',
      'issue.warnings.join',
      'logAppMessage(message',
      'logAppMessage(`[Closed History Sync Warning]: Freedom cashflow or cloud history refresh failed',
      'logAppMessage(`[Auto Update Warning]: ${source} refresh failed',
      'logAppMessage(`[Backup]: Exported state to ${filename}',
      'logAppMessage(`[Backup Import]: Imported ${file.name}',
      'logAppMessage(`[Backup Error]: Could not import backup'
    ];
    for (const source of unsafeConsoleMessages) expect(app).not.toContain(source);

    expect(api).toContain('createSafeApiMetricEntry(metric, details)');
    expect(api).not.toContain('JSON.stringify({ metric, ...details })');

    // Provider error bodies are untrusted even when the Worker normally redacts them.
    expect(insightsPanel).toContain("translateText('Unable to load company news.', getAppLanguage())");
    expect(insightsPanel).not.toContain('setNewsError(err instanceof Error ? err.message');
  });

  it('keeps autofill opt-outs declarative and leaves authentication autocomplete intact', () => {
    const main = readFileSync(join(SOURCE_ROOT, 'main.ts'), 'utf8');
    expect(main).not.toContain('disableAutofillForNonAuthFields');
    expect(main).not.toContain('new MutationObserver');
    expect(main).not.toContain('observer.observe(document.documentElement');

    const componentRoot = join(SOURCE_ROOT, 'components');
    const componentFiles = productionSourceFiles(componentRoot);
    for (const path of componentFiles) {
      const source = readFileSync(path, 'utf8');
      const controls = source.match(/<(?:input|textarea|select)\b/g) || [];
      const optOutProps = source.match(/\{\.\.\.nonAuth(?:TextField|Field)Props\}/g) || [];
      const authControls = path.endsWith('AuthModal.tsx') ? 3 : 0;
      expect(optOutProps, relative(componentRoot, path)).toHaveLength(controls.length - authControls);
    }

    const authModal = readFileSync(join(componentRoot, 'AuthModal.tsx'), 'utf8');
    expect(authModal).toMatch(/<input id="authUserName"[\s\S]*?autoComplete="username"/);
    expect(authModal).toMatch(/<input id="authPassword"[\s\S]*?autoComplete=\{setupRequired \? "new-password" : "current-password"\}/);
    expect(authModal).toMatch(/<input id="bootstrapSecret"[\s\S]*?autoComplete="off"/);
    for (const inputId of ['authUserName', 'authPassword', 'bootstrapSecret']) {
      const inputStart = authModal.indexOf(`<input id="${inputId}"`);
      const inputEnd = authModal.indexOf('/>', inputStart);
      const inputMarkup = inputStart >= 0 && inputEnd > inputStart
        ? authModal.slice(inputStart, inputEnd)
        : '';
      expect(inputMarkup, `${inputId} touch target`).toContain('min-h-11');
      expect(inputMarkup, `${inputId} mobile font size`).toContain('text-base sm:text-xs');
    }
    expect(authModal).toContain('auth-submit-button min-h-11');
    expect(authModal).toContain('ref={passwordRef} type="password"');
    expect(authModal).toContain("passwordRef.current.type = nextShowPassword ? 'text' : 'password'");
    expect(authModal).toContain('aria-pressed={showPassword}');
    expect(authModal).toContain("translateText(showPassword ? 'Hide password' : 'Show password', getAppLanguage())");
    expect(authModal).toContain('setShowPassword(false)');
    expect(authModal).toContain("passwordRef.current.type = 'password'");
    expect(authModal).not.toContain('nonAuthTextFieldProps');
    expect(authModal).not.toContain('nonAuthFieldProps');
  });

});
