import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const browserSmoke = readFileSync(new URL('./browser-smoke.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('Margin browser smoke quote-context ownership', () => {
  it('keeps the selected-ticker summary free of Quote Context after it moves to the ticker header', () => {
    expect(browserSmoke).toContain('marketSectionVisible: Boolean(marketSection?.getClientRects().length)');
    expect(browserSmoke).toContain("if (view === 'ticker' && layout.marketSectionVisible)");
    expect(browserSmoke).toContain('The selected-ticker summary must not reintroduce the removed Quote Context panel');
  });

  it('checks equal-height Quote Context and Position Basis panels only in Combined view', () => {
    expect(browserSmoke).toContain("if (view === 'combined' && layout.summaryColumnCount > 1 && !layout.marketAndTranchesSameHeight)");
    expect(browserSmoke).not.toContain('if (layout.summaryColumnCount > 1 && !layout.marketAndTranchesSameHeight)');
  });

  it('exercises the ticker quote provenance tooltip without header layout shift', () => {
    expect(browserSmoke).toContain("if (process.env.UX_EXPECT_NEW_HEADER !== 'false') {");
    expect(browserSmoke).toContain("const quoteDisclosureTrigger = page.locator('.ticker-daily-move-trigger')");
    expect(browserSmoke).toContain("quoteDisclosure.waitFor({ state: 'visible'");
    expect(browserSmoke).toContain("quoteDisclosure.waitFor({ state: 'hidden'");
    expect(browserSmoke).toContain('headerBeforeDisclosure.height - headerAfterDisclosure.height');
    expect(browserSmoke).toContain("page.keyboard.press('Escape')");
    expect(browserSmoke).toContain("page.locator('#boardTitle').click()");
  });

  it('compares Market Tools card columns against the shared production container content-width contract', () => {
    expect(browserSmoke).toContain('const marketPanelContentWidth = marketPanel && marketPanelStyle');
    expect(browserSmoke).toContain('marketPanel.clientWidth -');
    expect(browserSmoke).toContain('marketPanelContentWidth,');
    expect(browserSmoke).toContain('scenarioGridWidth: actionBounds?.width ?? 0,');
    expect(browserSmoke).toContain('const marketToolsSupportsTwoColumns = layout.marketPanelContentWidth > 15 * 16;');
    expect(browserSmoke).toContain('if (Math.abs(layout.scenarioGridWidth - layout.marketPanelContentWidth) > 3)');
    expect(browserSmoke).not.toContain('const marketToolsTwoColumnBreakpoint = expectResponsiveShell ? 15 * 16 : 30 * 16;');
    expect(browserSmoke).toContain('Market Tools sections must fill the full panel content track');
    expect(browserSmoke).toContain("tickerTabsDisplay: dockStyle?.display ?? 'missing'");
    expect(browserSmoke).toContain('The inactive phone ticker surface must collapse');
    expect(browserSmoke).not.toContain('const baseAlreadyUsesTwoUpGrid = Boolean(');
    expect(browserSmoke).not.toContain('layout.marketPanelWidth > 15 * 16');
  });

  it('validates the rendered mobile navigation model for both visual-review snapshots', () => {
    expect(browserSmoke).toContain("mobileNavigationDisplay: mobileNav ? getComputedStyle(mobileNav).display : 'none'");
    expect(browserSmoke).toContain("if (mobileMeasurements.mobileNavigationDisplay !== 'none')");
    expect(browserSmoke).toContain('mobileMeasurements.mobileDestinationsVisible');
    expect(browserSmoke).toContain('mobileMeasurements.primaryNavigationDuplicatedInTickerRail');
    expect(browserSmoke).toContain("mobileMeasurements.visibleHeaderDestinationCount < 3");
    expect(browserSmoke).toContain("nav.querySelector('.workspace-nav-primary-list')");
    expect(browserSmoke).toContain("primaryNavigationVisible: Boolean(primaryNavigation?.getClientRects().length)");
    expect(browserSmoke).toContain('The phone dock must be the only visible primary destination navigation surface');
    expect(browserSmoke).toContain('navigation.mobileNavBottomGap < 6');
    expect(browserSmoke).toContain('navigation.mobileNavBottomGap > 48');
    expect(browserSmoke).toContain('The floating mobile destination dock must clear the viewport edge and safe area');
    expect(browserSmoke).not.toContain('The base mobile footer navigation must retain visible primary destinations');
    expect(browserSmoke).toContain('await assertManyTickerNavigation(page);');
  });

  it('enables sticky header checks on dev/main pushes while retaining the before-build baseline', () => {
    const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    expect(workflow).toContain("UX_EXPECT_STICKY_STACKING: ${{ github.ref == 'refs/heads/dev' || github.ref == 'refs/heads/main' || github.base_ref == 'dev' || github.base_ref == 'main' }}");
    expect(workflow).toContain('UX_EXPECT_STICKY_STACKING=false \\');
    expect(workflow).toContain('UX_EXPECT_STICKY_STACKING=true \\');
  });

  it('checks that the sticky Margin section rail sits below the sticky workspace header without overlap', () => {
    expect(browserSmoke).toContain('const assertMarginNavigationStacking = async (context) =>');
    expect(browserSmoke).toContain("process.env.UX_EXPECT_STICKY_STACKING !== 'true'");
    expect(browserSmoke).toContain("getPropertyValue('--workspace-sticky-header-offset')");
    expect(browserSmoke).toContain('Number.parseFloat(baseline.stickyHeaderOffset) <= 0');
    expect(browserSmoke).toContain("Baseline Margin navigation must remain pinned near the viewport top");
    expect(browserSmoke).toContain("document.querySelector('#boardHeaderBanner')");
    expect(browserSmoke).toContain('const gap = stacking.navTop - stacking.headerBottom;');
    expect(browserSmoke).toContain('gap < -1');
    expect(browserSmoke).toContain('stacking.navZIndex >= stacking.headerZIndex');
    expect(browserSmoke).toContain("await assertMarginNavigationStacking('Market Tools');");
    expect(browserSmoke).toContain("await assertMarginNavigationStacking('Projections');");
    expect(browserSmoke).not.toContain('Margin section navigation must remain pinned near the viewport top');
  });

  it('keeps a one-ticker portfolio destination generic while testing the multi-ticker rail', () => {
    expect(browserSmoke).toContain("const primaryNavigation = nav.querySelector('.workspace-nav-primary-list')");
    expect(browserSmoke).toContain("const portfolioButton = primaryNavigation?.querySelector");
    expect(browserSmoke).toContain("portfolioLabel !== 'Portfolio'");
    expect(browserSmoke).toContain("data-nav-kind=\"margin-ticker\"");
    expect(browserSmoke).toContain("A one-ticker portfolio must expose a generic Portfolio destination, not a ticker-symbol tab.");
    expect(browserSmoke).toContain("nav.querySelector(':scope > .workspace-nav-ticker-list')?.remove()");
  });

  it('covers the complete phone, tablet, and desktop navigation viewport matrix', () => {
    expect(browserSmoke).toContain('[320, 336, 360, 375, 390, 414, 430, 768, 1024, 1440]');
    expect(browserSmoke).toContain('[320, 336, 360, 375, 390, 414, 430, 639, 640, 768, 769, 1024, 1100, 1280, 1440]');
    expect(browserSmoke).toContain('[320, 360, 390, 430, 640, 768, 1024, 1280, 1440]');
    expect(browserSmoke).toContain("document.activeElement?.getAttribute('data-mobile-nav-kind')");
    expect(browserSmoke).toContain("page.keyboard.press('End')");
    expect(browserSmoke).toContain("page.keyboard.press('Home')");
  });

  it('finds Combined phone cards by their stable section structure', () => {
    expect(browserSmoke).toContain("const positionsCards = document.querySelector('.combined-positions > ul');");
    expect(browserSmoke).toContain('positionsCardsVisible: Boolean(positionsCards?.getClientRects().length)');
    expect(browserSmoke).not.toContain("document.querySelector('.combined-position-cards')");
  });

  it('waits for the auth-status response and mounted sign-in field before checking modal focus', () => {
    expect(browserSmoke).toContain("Number.isInteger(authStatusCalls.at(-1)?.responseStatus)");
    expect(browserSmoke).toContain("await page.locator('#authUserName').waitFor({ state: 'visible', timeout: 10_000 })");
    expect(browserSmoke).toContain("page.waitForFunction(() => document.activeElement?.id === 'authUserName'");
  });

  it('seeds the synthetic owner portfolio into both local and IndexedDB recovery records after sync settles', () => {
    const operationsSmoke = readFileSync(new URL('./browser-smoke-operations.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(operationsSmoke).toContain("async function seedSyntheticPortfolio(page, worker)");
    expect(operationsSmoke).toContain("await waitForWorkspaceSyncReady(page)");
    expect(operationsSmoke).toContain("async function waitForWorkerRequestsToSettle(worker, label, timeoutMs = 20_000, quietWindowMs = 400)");
    expect(operationsSmoke).toContain('return Date.now() - quietSince >= quietWindowMs;');
    expect(operationsSmoke).toContain("'initial authenticated workspace requests and debounced cloud checkpoints to settle'");
    expect(operationsSmoke).toContain('20_000,\n    1_200');
    expect(operationsSmoke).toContain("localStorage.setItem(recoveryKey, serialized)");
    expect(operationsSmoke).toContain("indexedDB.open('portfolio-terminal-history-cache::owner', 1)");
    expect(operationsSmoke).toContain("store.put(state, 'portfolio-state-v1')");
    expect(operationsSmoke).toContain("store.put(state, 'portfolio-state-v1:last-known-good')");
    expect(operationsSmoke).toContain("'seeded synthetic portfolio startup requests to settle'");
    expect(operationsSmoke).toContain('20_000,\n      1_200');
    expect(operationsSmoke).toContain('let cloudStatePlainPayload = null');
    expect(operationsSmoke).toContain('worker.setCloudStateSnapshot(seededCloudSnapshot)');
    expect(operationsSmoke).toContain('cloudStatePlainPayload = cloudSnapshot');
    expect(operationsSmoke).toContain('cloudStatePlainPayload = null');
    expect(operationsSmoke).toContain("const statePostsBeforeSeedReload = worker.count('POST', '/api/state')");
    expect(operationsSmoke).toContain('The accepted legacy cloud fixture was not upgraded to an encrypted snapshot.');
    expect(operationsSmoke).toContain('Synthetic AAPL portfolio was not restored from durable storage:');
    expect(operationsSmoke).toContain("await seedSyntheticPortfolio(page, worker)");
  });

  it('accepts and encrypts the seeded cloud baseline before injecting a revision conflict', () => {
    const operationsSmoke = readFileSync(new URL('./browser-smoke-operations.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(operationsSmoke).toContain('worker.setCloudStateSnapshot(seededCloudSnapshot)');
    expect(operationsSmoke).toContain('The accepted legacy cloud fixture was not upgraded to an encrypted snapshot.');
    expect(operationsSmoke).toContain("const statePostsBeforeConflict = worker.count('POST', '/api/state')");
    expect(operationsSmoke).toContain('worker.failNextStateConflict()');
    expect(operationsSmoke).toContain("const syncButton = visibleSettingsDesk().getByRole('button', { name: 'Sync portfolio' })");
    expect(operationsSmoke).toContain("'cloud writes resuming after successful pull'");
    expect(operationsSmoke.indexOf('worker.setCloudStateSnapshot(seededCloudSnapshot)')).toBeLessThan(operationsSmoke.indexOf('worker.failNextStateConflict()'));
    expect(operationsSmoke.indexOf("await conflictPanel.waitFor({ state: 'detached'")).toBeLessThan(operationsSmoke.indexOf('await syncButton.click()'));
  });

  it('verifies page-scoped broker snapshots on Balance and execution history on Trades', () => {
    const operationsSmoke = readFileSync(new URL('./browser-smoke-operations.mjs', import.meta.url), 'utf8');
    expect(operationsSmoke).toContain("const brokerPortfolioSnapshotCalls = () => worker.findCalls('GET', '/')");
    expect(operationsSmoke).toContain("['freedom-portfolio-snapshot', 'freedom-positions'].includes(call.action)");
    expect(operationsSmoke).toContain("'complete broker portfolio snapshot available to Balance'");
    expect(operationsSmoke).toContain("'Balance broker account requests to settle'");
    expect(operationsSmoke).toContain("const historyCallsBeforeBalance = worker.findCalls('GET', '/')");
    expect(operationsSmoke).toContain("'broker execution history on Trades'");
    expect(operationsSmoke).not.toContain('broker positions snapshot for Market Insights');
  });

  it('selects the Trades workspace destination through the correct desktop or phone navigation', () => {
    const operationsSmoke = readFileSync(new URL('./browser-smoke-operations.mjs', import.meta.url), 'utf8');
    expect(operationsSmoke).toContain('const tradesTab = isMobileViewport');
    expect(operationsSmoke).toContain("page.locator('[data-mobile-nav-kind=\"trades\"]')");
    expect(operationsSmoke).toContain("page.locator('#tickerTabs [data-nav-kind=\"trades\"]')");
    expect(operationsSmoke).toContain("selector: isMobileViewport ? '[data-mobile-nav-kind=\"trades\"]' : '#tickerTabs [data-nav-kind=\"trades\"]'");
    expect(operationsSmoke).toContain("navigationItem?.getAttribute('aria-current') === 'page'");
    expect(operationsSmoke).toContain("navigationItem?.getAttribute('aria-pressed') === 'true'");
    expect(operationsSmoke).not.toContain("page.getByRole('button', { name: 'Trades' }).click()");
  });
});
