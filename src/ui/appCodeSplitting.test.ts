import { readAppShellSource } from '../components/appShell/sourceContractTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

describe('on-demand application code splitting', () => {
  it('defers root application orchestration until after the PWA shell paints', () => {
    const main = readSource('../main.ts');

    expect(main).not.toMatch(/^import\s+.*from\s+['"]\.\.\/app['"];?$/m);
    expect(main).not.toContain("import { pullCloudState, pushCloudState } from './services/api';");
    expect(main).toContain("appRuntimePromise = import('../app')");
    expect(main).toContain("apiRuntimePromise = import('./services/api')");
    expect(main).toContain('startupPreparation = startupPreparation ?? runtime.prepareStartup();');
    expect(main).toContain('const runtimePromise = loadAppRuntime();');
    expect(main).toContain('void startApplication(runtimePromise);');
    expect(main).toContain('preparePwaStartupUpdate<ServiceWorker>');
    expect(main).toContain('initialServiceWorkerUpdateCheckSettled');
    expect(main).toContain('waitForInitialPwaUpdateCheck(initialServiceWorkerUpdateCheck)');
    expect(main).toContain('isPwaInitializationInProgress({');
    expect(main).toContain('initialServiceWorkerUpdateCheckPending');
    const startupUpdateRuntime = readSource('../services/pwaStartupUpdateRuntime.ts');
    expect(startupUpdateRuntime).toContain('!input.startupOverlayDismissed ||');
    expect(startupUpdateRuntime).toContain('!input.initialWorkspaceSyncSettled ||');
    expect(startupUpdateRuntime).toContain('input.initialServiceWorkerUpdateCheckPending');
    const bootstrapStart = main.indexOf('async function bootstrapApplication()');
    const bootstrap = main.slice(bootstrapStart);
    const shellMount = bootstrap.indexOf('mountPreactApplication();');
    const watchdog = bootstrap.indexOf('armStartupWatchdog();');
    const runtimeLoad = bootstrap.indexOf('const runtimePromise = loadAppRuntime();');
    const animationFrame = bootstrap.indexOf('window.requestAnimationFrame(() => {');
    const applicationStart = bootstrap.indexOf('void startApplication(runtimePromise);');
    expect(bootstrapStart).toBeGreaterThanOrEqual(0);
    expect(shellMount).toBeGreaterThanOrEqual(0);
    expect(watchdog).toBeGreaterThan(shellMount);
    expect(runtimeLoad).toBeGreaterThan(watchdog);
    expect(animationFrame).toBeGreaterThan(runtimeLoad);
    expect(applicationStart).toBeGreaterThan(animationFrame);
    const startApplication = main.slice(main.indexOf('async function startApplication('), bootstrapStart);
    expect(startApplication.indexOf('preparePwaStartupUpdate<ServiceWorker>')).toBeLessThan(
      startApplication.indexOf('await runtimePromise')
    );
  });

  it('loads infrequently used desks and market insights through lazy component imports', () => {
    const app = readAppShellSource();
    const components = [
      ['ClosedHistoryDesk', 'ClosedHistoryDesk'],
      ['GuestTrancheHistory', 'GuestTrancheHistory'],
      ['CashCushionDesk', 'CashCushionDesk'],
      ['SettingsDesk', 'SettingsDesk'],
      ['MarketInsightsPanel', 'MarketInsightsPanel'],
    ] as const;

    expect(app).toContain("import { lazy, memo, Suspense } from 'preact/compat';");
    for (const [component, moduleName] of components) {
      expect(app, component).toContain(`const ${component} = lazy(() =>`);
      expect(app, component).toContain(`import('../../components/${moduleName}')`);
      expect(app, component).not.toContain(`import { ${component} } from '../../components/${moduleName}'`);
    }
    expect(app.match(/<Suspense\b/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
    expect(app).toContain('Preparing balance');
    expect(app).toContain('Preparing trades');
    expect(app).toContain('Preparing settings');
    expect(readSource('../components/DeskLoading.tsx')).toContain('data-desk-loading="true"');
    const preloader = readSource('../services/deskChunkPreloader.ts');
    expect(preloader).toContain("import('../components/CashCushionDesk')");
    expect(preloader).toContain("import('../components/ClosedHistoryDesk')");
    expect(preloader).toContain("import('../components/SettingsDesk')");
    expect(preloader).toContain("import('../components/SummaryMetricsGrid')");
  });

  it('loads Margin presentation panels from independent lazy modules', () => {
    const app = readAppShellSource();
    const summary = readSource('../components/SummaryMetricsGrid.tsx');
    const modules = [
      ['MarginScenarioOutlook', 'MarginScenarioOutlook'],
      ['MarginSectionNavigation', 'MarginSectionNavigation'],
      ['MarginQuoteHeaderMeta', 'MarginQuoteHeaderMeta'],
      ['MarginQuoteProvenancePopover', 'MarginQuoteHeaderMeta']
    ] as const;

    for (const [component, moduleName] of modules) {
      expect(app, component).toContain(`import('../../components/${moduleName}')`);
      expect(app, component).not.toContain(`import('./components/SummaryMetricsGrid').then(({ ${component} })`);
    }
    expect(summary).toContain("import { MarginMarketTools } from './MarginMarketTools';");
    expect(summary).not.toContain('export function MarginSectionNavigation');
    expect(summary).not.toContain('export function MarginScenarioOutlook');
    expect(readSource('../components/MarginSectionNavigation.tsx')).toContain('export function MarginSectionNavigation');
    expect(readSource('../components/MarginScenarioOutlook.tsx')).toContain('export function MarginScenarioOutlook');
    expect(readSource('../components/MarginQuoteHeaderMeta.tsx')).toContain('export function MarginQuoteProvenancePopover');
  });

  it('defers modal-only code until the corresponding dialog is opened', () => {
    const app = readAppShellSource();
    const components = [
      ['ExitComparisonModal', 'ExitComparisonModal'],
      ['BuyMoreModal', 'BuyMoreModal'],
      ['MarginIntelligenceModal', 'MarginIntelligenceModal']
    ] as const;

    for (const [component, moduleName] of components) {
      expect(app, component).toContain(`const ${component} = lazy(() =>`);
      expect(app, component).toContain(`import('../../components/${moduleName}')`);
      expect(app, component).not.toContain(`import { ${component} } from '../../components/${moduleName}'`);
    }
    expect(app.match(/<Suspense fallback=\{null\}>/g)?.length ?? 0).toBeGreaterThanOrEqual(components.length);
  });

  it('separates reconciliation domain logic from its lazy review UI', () => {
    const vite = readSource('../../vite.config.ts');
    expect(vite).toContain("return 'broker-reconciliation-domain';");
    expect(vite).toContain("return 'broker-reconciliation-ui';");
  });

  it('loads quote reconciliation findings separately from the activity reconciliation UI', () => {
    const reconciliation = readSource('../components/BrokerTransactionReconciliation.tsx');
    const quoteReview = readSource('../components/BrokerQuoteReconciliationReview.tsx');
    expect(reconciliation).toContain("import('./BrokerQuoteReconciliationReview')");
    expect(reconciliation).toContain('<LazyBrokerQuoteReconciliationReview');
    expect(quoteReview).toContain('export function BrokerQuoteReconciliationReview');
  });

  it('keeps reconciliation localization in a separate cacheable copy chunk', () => {
    const vite = readSource('../../vite.config.ts');
    const reconciliation = readSource('../components/BrokerTransactionReconciliation.tsx');
    expect(vite).toContain("return 'broker-reconciliation-copy';");
    expect(reconciliation).toContain('BROKER_RECONCILIATION_RU_COPY');
  });

  it('loads Russian translations on demand in a dedicated cacheable chunk', () => {
    const i18n = readSource('../services/i18n.ts');
    const vite = readSource('../../vite.config.ts');

    expect(i18n).toContain("import('./i18n-ru')");
    expect(i18n).not.toContain("import { RU_TRANSLATIONS } from './i18n-ru';");
    expect(vite).toContain("id.endsWith('/src/services/i18n-ru.ts')");
    expect(vite).toContain("return 'i18n-ru';");
  });

  it('excludes lazy-only chunks from the PWA precache', () => {
    const vite = readSource('../../vite.config.ts');
    const injectManifestStart = vite.indexOf('injectManifest: {');
    const injectManifestEnd = vite.indexOf('\n      },', injectManifestStart);
    const injectManifest = vite.slice(injectManifestStart, injectManifestEnd);

    expect(injectManifestStart).toBeGreaterThanOrEqual(0);
    expect(injectManifest).toContain("globIgnores: ['**/i18n-ru-*.js', '**/legacy-crypto-*.js']");
  });

  it('loads legacy CryptoJS only for legacy payload migration', () => {
    const security = readSource('../services/cloudStateSecurity.ts');
    expect(security).toContain("await import('crypto-js')");
    expect(security).not.toMatch(/import\s+(?:CryptoJS|[^'\n]*from\s+'crypto-js')/);
  });

  it('keeps logout behind the typed session controller and preserves the lazy bootstrap entry point', () => {
    const appRuntime = readSource('../bootstrap/portfolioApplicationRuntime.ts');
    const compatibilityEntry = readSource('../../app.ts');
    const historyOperation = readSource('../application/history/adminClosedHistorySyncOperation.ts');
    const sessionRuntime = readSource('../services/portfolioSessionRuntime.ts');
    expect(appRuntime).toContain("import { brokerAdapterRegistry } from '../services/brokerAdapters/registry';");
    expect(appRuntime).toContain('brokerAdapter: freedomBrokerAdapter,');
    expect(appRuntime).toContain("freedomBrokerAdapter.normalizeExecutions(");
    expect(historyOperation).toContain('dependencies.brokerAdapter.normalizeCashflows(');
    expect(appRuntime).not.toContain('normalizeFreedomTrades');
    expect(sessionRuntime).toContain('await dependencies.logoutAccount();');
    expect(sessionRuntime).toContain('dependencies.clearSavedGatewaySecret();');
    expect(appRuntime).not.toContain("await import('../services/api')");
    expect(compatibilityEntry).toContain("from './src/bootstrap/portfolioApplicationRuntime'");
  });
});


describe('device-local disclosure preference updates', () => {
  it('merges Performance History changes with the latest stored disclosure map', () => {
    const app = readAppShellSource();
    expect(app).toContain('const next = { ...getWorkspaceDisclosurePreferences(), [key]: open };');
    expect(app).toContain('saveWorkspaceDisclosurePreferences(next)');
  });
});
