import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readStylesheet } from './stylesheetTestUtils';

const stylesheet = readStylesheet();
const smokeSource = readFileSync(new URL('../../scripts/browser-smoke.mjs', import.meta.url), 'utf8');
const marker = '/* Fluid workspace layout: adapt to the space each desk actually receives. */';
const compactStyles = (source: string) => source.replace(/\s+/g, '');
const fluidStyles = stylesheet.slice(stylesheet.lastIndexOf(marker));

describe('fluid workspace styles', () => {
  it('uses the full desktop canvas without removing the workspace readability cap', () => {
    const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    const settingsSource = readFileSync(new URL('../components/SettingsDesk.tsx', import.meta.url), 'utf8');
    const fluidRootStart = stylesheet.indexOf(marker);
    const rootStart = stylesheet.indexOf('#root {', fluidRootStart);
    const rootRule = stylesheet.slice(rootStart, stylesheet.indexOf('}', rootStart));
    const workspaceStart = stylesheet.indexOf('.main-terminal-view {', fluidRootStart);
    const workspaceRule = stylesheet.slice(workspaceStart, stylesheet.indexOf('}', workspaceStart));

    expect(rootRule).toContain('max-width: none;');
    expect(rootRule).toContain('box-sizing: border-box;');
    expect(workspaceRule).toContain('width: min(100%, 96rem);');
    expect(workspaceRule).toContain('max-width: 96rem;');
    expect(appSource).toContain('class="main-terminal-view');
    expect(appSource).toContain('projection-table-container table-scroll-wrapper');
    expect(settingsSource).toContain('class="settings-desk min-w-0"');
  });

  it('keeps the main portfolio workspace single-column without a command console', () => {
    expect(fluidStyles).toMatch(/container-name:\s*portfolio-workspace;/);
    expect(fluidStyles).toMatch(/#tradingWorkspaceGrid\.trading-workspace-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
    expect(fluidStyles).not.toMatch(/grid-template-columns:\s*minmax\(0,\s*1\.72fr\)\s+minmax\(20rem,\s*0\.88fr\)/s);
  });

  it('adapts financial summary columns to their own available width', () => {
    const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    expect(fluidStyles).toMatch(/\.board-title-row\s*\{[^}]*flex-direction:\s*row;[^}]*flex-wrap:\s*wrap;/s);
    expect(fluidStyles).toMatch(/#boardTitle\s*\{[^}]*flex:\s*1\s+1\s+0;[^}]*width:\s*auto;/s);
    expect(fluidStyles).toMatch(/#boardAnalystConsensus\s*\{[^}]*white-space:\s*nowrap;/s);
    expect(appSource).toContain('board-target-section--identity-only');
    expect(stylesheet).toMatch(/\.board-target-section--identity-only\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
    const adminAnalystRule = fluidStyles.match(/\.board-target-section #boardAnalystConsensus\.board-analyst-consensus--admin-compact\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(adminAnalystRule).toContain('flex-wrap: nowrap;');
    expect(adminAnalystRule).toContain('white-space: nowrap;');
    expect(adminAnalystRule).toContain('justify-content: center;');
    expect(adminAnalystRule).toContain('gap: 0.25rem 0.3rem;');
    expect(adminAnalystRule).toContain('padding: 0.4rem 0.45rem;');
    expect(stylesheet).toContain('font-size: 0.56rem;');
    expect(stylesheet).toContain('font-size: 0.82rem;');
    expect(stylesheet).toContain('font-size: 0.72rem;');
    expect(fluidStyles).toMatch(/container-name:\s*portfolio-metrics;/);
    expect(stylesheet).toMatch(/\.portfolio-health-summary-column\s*\{[^}]*container-name:\s*portfolio-health-summary;/s);
    expect(stylesheet).toMatch(/\.portfolio-health-summary-column\s*>\s*\.portfolio-micro-summary\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/s);
    expect(fluidStyles).toMatch(/\.portfolio-micro-costs,\s*\.portfolio-micro-actions\s*\{[^}]*grid-column:\s*auto;/s);
    expect(stylesheet).toMatch(/@container\s+portfolio-health-summary\s*\(max-width:\s*52rem\)/);
    expect(stylesheet).toMatch(/@container\s+portfolio-health-summary\s*\(max-width:\s*30rem\)/);
    expect(fluidStyles).toMatch(/overflow-wrap:\s*anywhere;/);
    expect(fluidStyles).toMatch(/font-variant-numeric:\s*tabular-nums lining-nums;/);
  });

  it('keeps each financial summary group full-width on mobile', () => {
    expect(stylesheet).toMatch(
      /@media\s*\(max-width:\s*767px\)\s*\{[^}]*\.portfolio-health-summary-column\s*>\s*\.portfolio-micro-summary\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s
    );
    expect(stylesheet).toMatch(
      /\.portfolio-health-summary-column\s*>\s*\.portfolio-micro-summary\s*>\s*\.portfolio-micro-column\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;[^}]*width:\s*100%;/s
    );
  });

  it('keeps the financial summary compact while preserving readable metric sizing', () => {
    expect(stylesheet).toMatch(/\.portfolio-health-summary-column\s*\{[^}]*height:\s*100%;[^}]*min-height:\s*100%;/s);
    expect(stylesheet).toMatch(/\.portfolio-health-summary-column\s*>\s*\.portfolio-micro-summary--redesigned\s*\{[^}]*flex:\s*0\s+0\s+auto;[^}]*min-height:\s*0;/s);
    expect(stylesheet).toMatch(/\.portfolio-health-summary-column\s*\.portfolio-micro-row\s*\.portfolio-metric-label\s*\{[^}]*font-size:\s*0\.72rem;/s);
    expect(stylesheet).toMatch(/\.portfolio-health-summary-column\s*\.portfolio-micro-row\s*\.portfolio-metric-value\s*\{[^}]*font-size:\s*0\.88rem;/s);
  });

  it('reduces the Market Tools parent horizontal inset while preserving vertical spacing', () => {
    const panelRule = stylesheet.match(/\.portfolio-market-tools\s*\{([^}]*)\}/)?.[1] ?? '';
    const mobilePanelRule = stylesheet.match(/@media\s*\(max-width:\s*767px\)\s*\{\s*\.portfolio-market-tools\s*\{([^}]*)\}/s)?.[1] ?? '';

    expect(panelRule).toContain('padding: 0.9rem 0.8rem;');
    expect(mobilePanelRule).toContain('padding: 0.75rem 0.7rem;');
  });

  it('adapts explicitly marked two-action Market Tools grids to the panel width', () => {
    expect(stylesheet).toContain('.portfolio-market-tools {');
    const marketToolsPanelRule = stylesheet.match(/\.portfolio-market-tools\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(marketToolsPanelRule).toContain('display: flex;');
    expect(marketToolsPanelRule).toContain('flex-direction: column;');
    expect(marketToolsPanelRule).toContain('align-items: stretch;');
    expect(marketToolsPanelRule).toContain('justify-content: flex-start;');
    const sectionRule = stylesheet.match(/\.market-tools-section,\s*\.market-tools-external\s*\{([^}]*)\}/)?.[1] ?? '';
    const gridRule = stylesheet.match(/\.market-tools-grid\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(sectionRule).toContain('width: 100%;');
    expect(gridRule).toContain('width: 100%;');
    expect(stylesheet).toContain('container-name: portfolio-market-tools;');
    expect(stylesheet).toContain('.market-tools-grid--two-up {');
    expect(stylesheet).toContain('grid-template-columns: repeat(2, minmax(0, 1fr));');
    expect(stylesheet).toContain('.market-tools-grid--two-up .market-tool-card');
    expect(stylesheet).toContain('@container portfolio-market-tools (max-width: 22rem)');
    expect(stylesheet).toContain('grid-template-columns: minmax(0, 1fr) auto;');
    expect(stylesheet).toContain('grid-column: 1 / -1;');
    expect(stylesheet).toContain('@container portfolio-market-tools (max-width: 15rem)');
    expect(stylesheet).toContain('.portfolio-market-tools .market-tools-grid--two-up {');
    expect(stylesheet).toContain('.market-tools-section--single-action .market-tools-grid,');
    expect(stylesheet).toContain('.market-tools-section--portfolio .market-tools-grid {');
    expect(smokeSource).toContain('const marketPanelContentWidth = marketPanel && marketPanelStyle');
    expect(smokeSource).toContain('marketPanel.clientWidth -');
    expect(smokeSource).toContain('marketPanelContentWidth,');
    expect(smokeSource).toContain('scenarioGridWidth: actionBounds?.width ?? 0,');
    expect(smokeSource).toContain('const marketToolsSupportsTwoColumns = layout.marketPanelContentWidth > 15 * 16;');
    expect(smokeSource).toContain('if (Math.abs(layout.scenarioGridWidth - layout.marketPanelContentWidth) > 3)');
    expect(smokeSource).not.toContain('const marketToolsTwoColumnBreakpoint = expectResponsiveShell ? 15 * 16 : 30 * 16;');
  });
  it('stretches the health and Market Tools side blocks to the same desktop height', () => {
    expect(stylesheet).toMatch(/@media\s*\(min-width:\s*768px\)[\s\S]*?\.portfolio-risk-tools-row\s*\{[^}]*align-items:\s*stretch;[^}]*grid-auto-rows:\s*minmax\(0,\s*1fr\);/s);
    expect(stylesheet).toMatch(/\.portfolio-risk-tools-row\s*>\s*\.portfolio-health-summary-column,\s*\.portfolio-risk-tools-row\s*>\s*\.portfolio-market-tools-row\s*\{[^}]*height:\s*100%;[^}]*min-height:\s*100%;/s);
    expect(stylesheet).toMatch(/\.portfolio-risk-tools-row\s*\.portfolio-market-tools\s*\{[^}]*height:\s*100%;[^}]*justify-content:\s*space-between;/s);
    expect(stylesheet).toMatch(/@media\s*\(max-width:\s*767px\)[\s\S]*?\.portfolio-risk-tools-row\s*>\s*\.portfolio-health-summary-column,[\s\S]*?height:\s*auto;/s);
  });

  it('keeps the Tranches action inside narrow summary columns without compressing its icon', () => {
    expect(stylesheet).toMatch(/\.portfolio-micro-basis\s*\.portfolio-tranches-value>button\s*\{[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*white-space:\s*normal;/s);
    expect(stylesheet).toMatch(/\.portfolio-micro-tranches-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*44%\)\s+minmax\(0,\s*1fr\)/s);
    expect(stylesheet).toMatch(/\.portfolio-micro-tranches-row\s*>\s*#boardTranches\s*\{[^}]*min-width:\s*0;[^}]*justify-content:\s*flex-end;/s);
    expect(stylesheet).toMatch(/\.portfolio-micro-tranches-row\s*>\s*#boardTranches\s*>\s*\.tranche-details-trigger\s*\{[^}]*flex:\s*0\s+1\s+auto;[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*white-space:\s*normal;/s);
    expect(stylesheet).toMatch(/\.portfolio-micro-basis\s*\.tranche-details-trigger\s*>\s*span:first-child\s*\{[^}]*overflow-wrap:\s*anywhere;/s);
    expect(stylesheet).toMatch(/\.portfolio-micro-basis\s*\.tranche-details-trigger\s*>\s*\.tranche-details-trigger-icon\s*\{[^}]*flex:\s*0\s+0\s+auto;/s);
  });

  it('keeps market value and position basis inside one compact responsive panel', () => {
    const redesignedStyles = stylesheet.slice(
      stylesheet.indexOf('.portfolio-health-summary-column>.portfolio-micro-summary--redesigned'),
      stylesheet.indexOf('/* Purchase tranche ledger modal;')
    );
    expect(compactStyles(redesignedStyles)).toContain('"marketbasis"');
    expect(redesignedStyles).toContain('grid-template-rows: auto;');
    expect(redesignedStyles).toContain('flex: 0 0 auto;');
    expect(redesignedStyles).toContain('min-height: 0;');
    expect(compactStyles(redesignedStyles)).toContain('.portfolio-micro-summary--redesigned>.portfolio-micro-column');
    expect(redesignedStyles).toContain('border: 0;');
    expect(redesignedStyles).toContain('background: transparent;');
    expect(redesignedStyles).toContain('box-shadow: none;');
    expect(redesignedStyles).not.toContain('inset 2px 0 0');
    expect(redesignedStyles).toContain('border-left: 1px solid rgba(148, 163, 184, 0.17) !important;');
    expect(redesignedStyles).toContain('margin-top: 0.5rem;');
    expect(redesignedStyles).not.toContain('margin-top: auto;');
    expect(redesignedStyles).toContain('grid-template-columns: repeat(2, minmax(0, 1fr));');
    expect(redesignedStyles).toContain('@container portfolio-health-summary (max-width: 30rem)');
    expect(redesignedStyles).toContain('border-top: 1px solid rgba(148, 163, 184, 0.17);');
    expect(redesignedStyles).toContain('border-left: 0 !important;');
    expect(redesignedStyles).toContain('@container portfolio-health-summary (max-width: 24rem)');
  });

  it('styles the tranche details modal and keeps the lot table independently scrollable', () => {
    expect(stylesheet).toContain('.tranche-details-backdrop');
    expect(stylesheet).toContain('.tranche-details-dialog');
    expect(stylesheet).toContain('.tranche-details-table-scroll');
    expect(stylesheet).toContain('overflow: auto;');
    expect(stylesheet).toContain('.tranche-details-table thead th');
    expect(stylesheet).toContain('@media (max-width: 639px)');
  });

  it('fills available desktop width while retaining intrinsic column sizing and narrow-screen scrolling', () => {
    expect(fluidStyles).toMatch(/\.table-scroll-wrapper,\s*.projection-table-container\s*\{[^}]*overflow-x:\s*auto;/s);
    expect(stylesheet).toMatch(/.main-terminal-view .projection-table-container \.projection-table,\s*\.desktop-workspace-grid .projection-table-container \.projection-table\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*max-content;[^}]*table-layout:\s*auto;/s);
    expect(stylesheet).toMatch(/.main-terminal-view .projection-table-container \.projection-entry-description\s*\{[^}]*max-width:\s*16rem;[^}]*white-space:\s*normal;/s);
    expect(stylesheet).not.toMatch(/.projection-table-container \.projection-col-(date|net|fees|balance)\s*\{\s*width:\s*\d+%;/);
    expect(stylesheet).toMatch(/.projection-table-container \.projection-number-cell\s*\{[^}]*white-space:\s*nowrap;[^}]*text-align:\s*right;[^}]*font-variant-numeric:\s*tabular-nums lining-nums;/s);
    expect(stylesheet).toMatch(/.projection-table-container \.projection-date-cell\s*\{[^}]*min-width:\s*0;[^}]*white-space:\s*normal;/s);
    expect(stylesheet).toMatch(/\.portfolio-health-summary-column\s*\{[^}]*container-name:\s*portfolio-health-summary;/s);
    expect(stylesheet).toMatch(/@container portfolio-health-summary \(max-width: 52rem\)/);
    expect(stylesheet).toMatch(/@container portfolio-health-summary \(max-width: 30rem\)/);
    expect(stylesheet).toMatch(/\.portfolio-health-summary-column\s*>\s*\.portfolio-micro-summary\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/s);
    expect(stylesheet.replaceAll(' ', '').replaceAll(String.fromCharCode(10), '')).toContain('.portfolio-health-summary-column>.margin-risk-gauge-card{');
    expect(stylesheet).toMatch(
      /@container portfolio-health-summary \(max-width: 52rem\)[\s\S]*?\.portfolio-health-summary-column\s*>\s*\.portfolio-micro-summary\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s
    );
    expect(stylesheet).toMatch(
      /\.portfolio-health-summary-column\s*>\s*\.portfolio-micro-summary\s*>\s*\.portfolio-micro-costs\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;/s
    );
    expect(fluidStyles).toMatch(/#marketInsightsPanel\s*\{[^}]*min-width:\s*0;/s);
    expect(stylesheet).toMatch(/#activeTranches \.table-scroll-wrapper,\s*#cashCushionContainer \.table-scroll-wrapper\s*\{\s*overflow-x:\s*hidden;/);
    expect(stylesheet).not.toMatch(/#activeTranches \.table-scroll-wrapper,\s*#cashCushionContainer \.table-scroll-wrapper\s*\{\s*overflow-x:\s*visible;/);
  });
});

describe('Margin projection and insights layout', () => {
  const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const projectionSource = readFileSync(new URL('../components/ProjectionsTable.tsx', import.meta.url), 'utf8');
  const paginationSource = readFileSync(new URL('../components/TablePagination.tsx', import.meta.url), 'utf8');

  it('places the projection table and market insights in the same responsive workspace row', () => {
    const workspaceStart = appSource.indexOf('id="marginDataWorkspace"');
    const projection = appSource.indexOf('<MemoProjectionsTable />', workspaceStart);
    const insights = appSource.indexOf('<MarketInsightsPanel />', workspaceStart);
    const workspaceEnd = appSource.indexOf('</div>', insights);
    expect(workspaceStart).toBeGreaterThan(-1);
    expect(projection).toBeGreaterThan(workspaceStart);
    expect(insights).toBeGreaterThan(projection);
    expect(workspaceEnd).toBeGreaterThan(insights);
    expect(appSource).toContain('id="tradingWorkspaceGrid" class="trading-workspace-grid"');
  });

  it('uses explicit compact column widths and semantic numeric alignment in the projection table', () => {
    expect(appSource).toContain('<colgroup>');
    expect(appSource).toContain('<col class="projection-col-date" />');
    expect(appSource).toContain('<col class="projection-col-net" />');
    expect(appSource).toContain('<col class="projection-col-fees" />');
    expect(appSource).toContain('<col class="projection-col-balance" />');
    expect(appSource).toContain('projection-date-heading py-1 px-1 text-left');
    expect(appSource).toContain('projection-number-heading py-1 px-1 text-right');
    expect(projectionSource).toContain('projection-number-cell');
  });

  it('combines the accrued fee total and daily margin interest in the Fee & Comm. column', () => {
    expect(appSource).toContain("translateText('Fee & Comm.', getAppLanguage())");
    expect(appSource).not.toContain("translateText('Margin fee', getAppLanguage())");
    expect(projectionSource).toContain('feesAndCommissions === null || dailyFee === null');
    expect(projectionSource).toContain('`${formatUSD(feesAndCommissions)} (${formatUSD(dailyFee)})`');
    expect(projectionSource).not.toContain('marginFee');
    expect(projectionSource).toContain('colSpan={3}');
    expect(projectionSource).not.toContain('colSpan={5}');
  });

  it('keeps Margin projection rows stable during pagination swaps and keeps controls accessible and fluid', () => {
    expect(projectionSource).toContain('projection-page-row');
    expect(projectionSource).toContain('controlsClassName="projection-pagination-controls"');
    expect(projectionSource).toContain('<TablePagination');
    expect(paginationSource).toContain('aria-live="polite"');
    expect(paginationSource).toContain('TABLE_PAGE_SIZE_OPTIONS');
    expect(fluidStyles).toContain('.projection-table-container .projection-page-row');
    expect(fluidStyles).toContain('animation: none;');
    expect(fluidStyles).not.toContain('animation: projection-page-swap');
    expect(fluidStyles).not.toContain('@keyframes projection-page-swap');
    expect(fluidStyles).toContain('.projection-table-container .projection-pagination-controls');
    expect(fluidStyles).toContain('flex-wrap: wrap;');
  });

  it('keeps the Margin data workspace responsive within the desk width', () => {
    expect(fluidStyles).toMatch(/\.margin-data-workspace\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
    expect(fluidStyles).toMatch(/container-name:\s*margin-desk;/);
    expect(fluidStyles).toMatch(/@container\s+margin-desk\s*\(min-width:\s*56rem\)/);
    expect(fluidStyles).toMatch(/\.margin-data-workspace\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1\.2fr\)\s+minmax\(18rem,\s*1fr\)/s);
    expect(fluidStyles).toMatch(/@media\s*\(max-width:\s*767px\)\s*\{\s*\.margin-data-workspace\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  });
});

describe('desk transitions and supporting layouts', () => {
  const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const cashSource = readFileSync(new URL('../components/CashCushionDesk.tsx', import.meta.url), 'utf8');
  const closedSource = readFileSync(new URL('../components/ClosedHistoryDesk.tsx', import.meta.url), 'utf8');
  const settingsSource = [
    '../components/SettingsDesk.tsx',
    '../components/SettingsPreferencesSection.tsx',
    '../components/SettingsSyncBackupSection.tsx',
    '../components/SettingsWorkspaceAdminSection.tsx',
    '../components/SettingsPortfolioSection.tsx',
    '../components/SettingsBrokerSection.tsx',
    '../components/SettingsMaintenanceSection.tsx'
  ].map(path => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\n');
  const authSource = readFileSync(new URL('../components/AuthModal.tsx', import.meta.url), 'utf8');
  const toastViewportSource = readFileSync(new URL('../components/ToastViewport.tsx', import.meta.url), 'utf8');

  it('animates Trades pagination on the responsive card list', () => {
    expect(closedSource).toContain('<section key={pagination.currentPage} id="closedTradesHistory" class="closed-history-page-transition grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3"');
    expect(closedSource).not.toContain('<tbody id="closedTradesTableBody"');
    expect(closedSource).toContain('className="closed-history-pagination pt-2"');
    expect(closedSource).toContain('controlsClassName="closed-history-pagination-controls"');
    expect(closedSource).toContain('controlsId="closedTradesHistory"');
    expect(closedSource).not.toContain('<table');
    expect(fluidStyles).toMatch(/\.closed-history-page-transition\s*\{[^}]*display:\s*flow-root/s);
    expect(fluidStyles).toMatch(/@keyframes trades-page-swap/);
    expect(fluidStyles).toMatch(/animation:\s*trades-page-swap\s+180ms/);
    expect(fluidStyles).toMatch(/\.closed-history-pagination-controls\s*\{[^}]*flex-wrap:\s*wrap;/s);
    expect((stylesheet.match(/^\.closed-history-page-transition\s*\{/gm) ?? [])).toHaveLength(1);
    expect(stylesheet).not.toContain('@keyframes closed-history-page-enter');
    expect(stylesheet).not.toMatch(/:where\(tbody tr\)\s*\{[^}]*transition:\s*opacity/s);
    expect(stylesheet).not.toMatch(/table tbody tr\s*\{[^}]*transition:\s*opacity/s);
    expect(stylesheet).not.toMatch(/table tbody tr:hover\s*\{[^}]*transform:\s*translateY\(-1px\)/s);
  });

  it('limits control and toast transitions to the properties that actually change', () => {
    const inputTransition = stylesheet.match(/input,\s*select\s*\{([^}]*)\}/s)?.[1] ?? '';
    expect(inputTransition).toContain('color 140ms ease');
    expect(inputTransition).toContain('background-color 140ms ease');
    expect(inputTransition).toContain('border-color 140ms ease');
    expect(inputTransition).not.toMatch(/\b(?:box-shadow|opacity|transform)\b/);
    expect(toastViewportSource).toContain('transition-[opacity,transform] duration-200 ease-out');
    expect(appSource).toContain('<ToastViewport toasts={toasts} />');
    expect(appSource).not.toContain('transition-all');
  });

  it('gives Settings a fluid container, responsive panels, and a scrollable user table', () => {
    expect(settingsSource).toContain('id="settingsDesk"');
    expect(settingsSource).toContain('settings-user-form');
    expect(settingsSource).toContain('settings-user-panel');
    expect(settingsSource).toContain('settings-user-cards');
    expect(settingsSource).toContain('md:hidden');
    expect(settingsSource).toContain('hidden min-w-0 md:block');
    expect(settingsSource).toContain('settings-user-card-fields');
    expect(settingsSource).toContain('settings-broker-rules');
    expect(fluidStyles).toMatch(/container-name:\s*settings-workspace;/);
    expect(fluidStyles).toContain('.settings-desk .settings-section-nav');
    expect(fluidStyles).toMatch(/.settings-desk \.settings-section-nav\s*\{[^}]*position:\s*sticky;/s);
    expect(fluidStyles).toContain('.settings-desk .settings-section-nav a.is-active');
    expect(fluidStyles).toContain('.settings-desk .settings-cadence-grid');
    expect(fluidStyles).toContain('.settings-desk .settings-manual-sync-results');
    expect(fluidStyles).toContain('.settings-desk .settings-danger-zone');
    expect(fluidStyles).toContain('.settings-desk .settings-field-group-heading');
    expect(fluidStyles).toContain('.settings-desk .settings-section-nav-groups');
    expect(fluidStyles).toContain('.settings-desk .settings-section-nav-mobile select');
    expect(fluidStyles).toContain('padding: clamp(0.9rem, 1.35vw, 1.25rem);');
    expect(fluidStyles).toContain('scroll-margin-top: 6.5rem;');
    expect(fluidStyles.replaceAll(' ', '').replaceAll(String.fromCharCode(10), '')).toContain('.settings-desk.settings-subsection>summary');
    expect(stylesheet).toMatch(/.settings-desk \.settings-subsection>summary,\s*.settings-desk \.settings-device-details>summary\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;/s);
    expect(stylesheet).toContain('.settings-desk .settings-device-details>summary::before');
    expect(stylesheet).toContain('.settings-desk .settings-device-details[open]>summary::before');
    expect(stylesheet).toMatch(/.settings-desk \.settings-user-card-fields input,\s*.settings-desk \.settings-user-card-fields select\s*\{[^}]*min-height:\s*2\.75rem;/s);
    expect(fluidStyles).toMatch(/@container\s+settings-workspace\s*\(min-width:\s*54rem\)/);
    expect(fluidStyles).toMatch(/.settings-desk \.settings-table-scroll table\s*\{[^}]*min-width:\s*49rem/s);
  });

  it('keeps Auth transitions responsive and provides visible focus feedback', () => {
    expect(authSource).toContain('auth-dialog-surface');
    expect(authSource).toContain('auth-form');
    expect(authSource).toContain('auth-input');
    expect(authSource).toContain('auth-feedback');
    expect(fluidStyles).toMatch(/#auth-container \.auth-dialog-surface\s*\{[^}]*max-height:/s);
    expect(fluidStyles).toMatch(/#auth-container \.auth-input:focus-visible/);
    expect(fluidStyles).toMatch(/@keyframes auth-feedback-enter/);
    expect(fluidStyles).toMatch(/@media\s*\(max-width:\s*480px\)/);
  });

  it('reveals ready desk content after the shared loading shell', () => {
    expect(appSource).toContain('desk-content-reveal');
    expect(cashSource).not.toContain('desk-content-reveal');
    expect(closedSource).not.toContain('desk-content-reveal rounded-xl');
    expect(settingsSource).not.toContain('settings-desk desk-content-reveal');
    expect(appSource).toContain('<div class="desk-content-reveal">');
    expect(fluidStyles).toMatch(/@keyframes desk-content-reveal/);
    expect(fluidStyles).toMatch(/animation:\s*desk-content-reveal\s+100ms/);
    expect(stylesheet).not.toMatch(/\.desk-view-transition:not\(\.hidden\)\s*\{[^}]*animation:/s);
  });
});


describe('selected Margin ticker navigation styles', () => {
  it('keeps section navigation sticky, active, touch-sized and offset from its targets', () => {
    expect(stylesheet).toContain('.margin-section-nav {');
    expect(stylesheet).toMatch(/\.margin-section-nav\s*\{[^}]*position:\s*sticky;[^}]*overflow-x:\s*auto;[^}]*scroll-snap-type:\s*x\s+proximity;/s);
    expect(stylesheet).toMatch(/\.margin-section-nav\s+a\s*\{[^}]*min-height:\s*2\.75rem;[^}]*flex:\s*0\s+0\s+auto;/s);
    expect(stylesheet).toContain('.margin-section-nav a[aria-current="location"]');
    expect(stylesheet).toContain('scroll-margin-top: calc(env(safe-area-inset-top, 0px) + var(--workspace-sticky-header-offset, 0rem) + 4.5rem);');
    expect(stylesheet).toContain('--workspace-sticky-header-offset: 4rem;');
    expect(stylesheet).toContain('--workspace-sticky-header-offset: 6rem;');
    expect(stylesheet).toContain('--workspace-sticky-header-offset: 10rem;');
    expect(stylesheet).toContain('.main-terminal-view:has(#tickerTabs > .workspace-nav-ticker-list)');
    expect(stylesheet).toMatch(/\.margin-section-nav\s*\{[^}]*top:\s*calc\(env\(safe-area-inset-top, 0px\) \+ var\(--workspace-sticky-header-offset, 0rem\) \+ 0\.5rem\);[^}]*z-index:\s*20;/s);
    expect(stylesheet).toMatch(/#tickerPositionOverview,\s*#tickerAccountContext,\s*#tickerScenarioOutlook,\s*#tickerRiskTools,/);
    expect(stylesheet).toContain('#portfolioPerformanceHistory,');
    expect(stylesheet).not.toContain('.ticker-data-quality');
    expect(stylesheet).toContain('.ticker-scenario-outlook');
  });
});

describe('Margin desk localization', () => {
  const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const summarySource = readFileSync(new URL('../components/SummaryMetricsGrid.tsx', import.meta.url), 'utf8');
  const projectionSource = readFileSync(new URL('../components/ProjectionsTable.tsx', import.meta.url), 'utf8');
  const paginationSource = readFileSync(new URL('../components/TablePagination.tsx', import.meta.url), 'utf8');
  const russianSource = readFileSync(new URL('../services/i18n-ru.ts', import.meta.url), 'utf8');

  it('routes projection table labels and its accessible description through i18n', () => {
    for (const label of [
      'Portfolio workspace',
      'Portfolio summary metrics',
      'Market insights',
      'Preparing portfolio metrics',
      'Loading portfolio metrics…',
      'Portfolio projection by date',
      'Projected portfolio net value, fees and commissions (including accrued margin interest), daily margin interest, and balance by date.',
      'Date',
      'Net',
      'Fee & Comm.',
      'Balance'
    ]) {
      expect(appSource).toContain(`translateText('${label}', getAppLanguage())`);
    }
    expect(appSource).not.toContain('<th scope="col" class="py-2 px-3">F&amp;C</th>');
    expect(appSource).not.toContain('<th scope="col" class="py-2 px-3">M Fee</th>');
  });

  it('localizes selected-position, quote, and financing summary metric labels', () => {
    for (const label of [
      'Position overview',
      'Open shares',
      'Last price',
      'Market value',
      'Gross unrealized P&L',
      'Risk & financing estimates',
      'Quote status',
      'Tranches',
      'Invested / Avg. Entry',
      'Total Comm.',
      'Accrued Margin Interest'
    ]) {
      expect(summarySource).toContain(`translateText('${label}', getAppLanguage())`);
    }
    expect(summarySource).not.toContain("translateText('Share Price / Market Value', getAppLanguage())");
    expect(summarySource).not.toContain("translateText('Open Broker Margin Fees', getAppLanguage())");
  });

  it('localizes projection entry, status, and pagination copy', () => {
    for (const label of [
      'No active position to project.',
      'Entry',
      'Position opened',
      'TODAY',
      'BALANCE FLOOR',
      'EOW · +{days}d',
      'NTD · +{days}d'
    ]) {
      expect(projectionSource).toContain(`translateText('${label}', getAppLanguage())`);
    }
    expect(projectionSource).toContain("useTablePagination('portfolio-projection'");
    expect(projectionSource).toContain('<TablePagination');
    for (const label of [
      'Rows', 'Rows per page for {table}', 'Pagination for {table}',
      'Previous page', 'Next page', 'Rows {start}–{end} of {total}', 'Page {current} of {total}'
    ]) {
      expect(paginationSource).toContain(`translateText('${label}', language)`);
      expect(russianSource).toContain(`'${label}':`);
    }
  });

  it('provides Russian translations for the combined fee header and projection description', () => {
    expect(russianSource).toContain("'Fee & Comm.': 'Комиссии и сборы'");
    expect(russianSource).toContain("'Open Broker Margin Fees': 'Комиссии брокера по открытой марже'");
    expect(russianSource).toContain("'Projected portfolio net value, fees and commissions (including accrued margin interest), daily margin interest, and balance by date.':");
  });
});


describe('responsive global workspace shell', () => {
  const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');

  it('keeps the selected ticker quote strip sticky on mobile and bounds its provenance popover', () => {
    expect(appSource).toContain('sticky top-0 z-20 bg-slate-950/92 backdrop-blur-md sm:static sm:bg-transparent sm:backdrop-blur-none');
    expect(appSource).toContain('isSingleTickerMarginDesk ? " margin-data-workspace--single-ticker" : ""');
    expect(stylesheet).toMatch(/\.ticker-quote-header-meta__popover\s*\{[^}]*z-index:\s*40;/s);
    const mobileQuoteStyles = stylesheet.slice(stylesheet.lastIndexOf('@media (max-width: 480px)'));
    expect(mobileQuoteStyles).toMatch(/\.ticker-quote-header-meta__popover\s*\{[^}]*min-width:\s*min\(14rem,\s*calc\(100vw - 1\.5rem\)\);[^}]*max-width:\s*min\(calc\(100vw - 1\.5rem\),\s*19rem\);/s);
  });

  it('balances the single-ticker projections and research panels on wide desktops', () => {
    expect(appSource).toContain('isSingleTickerMarginDesk ? " margin-data-workspace--single-ticker" : ""');
    expect(stylesheet).toMatch(/@media\s*\(min-width:\s*1280px\)[\s\S]*?#mainDeskContainer \.margin-data-workspace--single-ticker\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1\.08fr\)\s+minmax\(24rem,\s*0\.92fr\);/s);
  });

  it('keeps the shared workspace header sticky above scrolling table headers on tablet and desktop', () => {
    expect(appSource).toContain('sm:sticky sm:top-0 sm:z-30 sm:bg-slate-950/92 sm:backdrop-blur-md');
    expect(stylesheet).toMatch(/@media \(min-width:\s*640px\)\s*\{[\s\S]*?#boardHeaderBanner\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*z-index:\s*30;/s);
    expect(stylesheet).toMatch(/.projection-table-container table thead th\s*\{[^}]*position:\s*sticky;[^}]*z-index:\s*10;/s);
    expect(stylesheet).toMatch(/\.table-scroll-wrapper table thead th,[\s\S]*?\{[^}]*position:\s*sticky;[^}]*z-index:\s*10;/s);
    expect(stylesheet).toMatch(/\.tranche-details-table thead th\s*\{[^}]*position:\s*sticky;[^}]*z-index:\s*10;/s);
    expect(stylesheet).toMatch(/\.ticker-quote-header-meta__popover\s*\{[^}]*z-index:\s*40;/s);
    expect(stylesheet).toMatch(/\.margin-section-nav\s*\{[^}]*z-index:\s*20;/s);
    expect(stylesheet).toContain('background: rgba(11, 18, 32, 0.98);');
  });

  it('reserves workspace footer space for the phone navigation without changing tablet padding', () => {
    expect(appSource).toContain('pb-20 sm:pb-6');
    expect(stylesheet).toMatch(/@media \(max-width:\s*639px\)\s*\{[^}]*.main-terminal-view\s*\{[^}]*padding-bottom:\s*calc\(6rem \+ env\(safe-area-inset-bottom\)\);/s);
    expect(stylesheet).toMatch(/@media \(min-width:\s*640px\)\s*\{[\s\S]*?.main-terminal-view\s*\{[^}]*padding-bottom:\s*1\.5rem;/s);
  });
});


describe('workspace top inset density', () => {
  it('reduces empty space above the workspace without changing its horizontal gutters or dock clearance', () => {
    expect(stylesheet).toContain('padding: clamp(0.375rem, 0.75vw, 0.75rem) clamp(0.5rem, 1.4vw, 1.5rem) calc(1.25rem + env(safe-area-inset-bottom));');
    expect(stylesheet).toContain('padding-top: clamp(0.625rem, 1.1vw, 1.125rem);');
    expect(stylesheet).toMatch(/@media \(max-width: 639px\)\s*\{\s*.main-terminal-view\s*\{[^}]*padding-top: 0\.5rem;/s);
    expect(stylesheet).toContain('padding-bottom: calc(6rem + env(safe-area-inset-bottom));');
  });
});

describe('workspace density and responsive Market Tools layout', () => {
  it('flattens redundant header surfaces while preserving individual navigation controls', () => {
    const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');

    expect(stylesheet).toContain('margin: 0 0 0.45rem;');
    expect(stylesheet).toContain('border: 0;\n  border-bottom: 1px solid rgba(100, 116, 139, 0.3);');
    expect(stylesheet).toContain('padding: 0 0 0.55rem;');
    expect(stylesheet).toContain('box-shadow: none;');
    const headerStylesStart = stylesheet.indexOf('/* Shared cross-role workspace navigation and status system.');
    const controlsRule = stylesheet.slice(stylesheet.indexOf('.workspace-header-controls {', headerStylesStart)).split('}')[0];
    expect(controlsRule).toContain('padding-block: 0.15rem 0.3rem;');
    expect(controlsRule).toContain('padding-inline: clamp(0.35rem, 0.8vw, 0.75rem);');
    expect(stylesheet).toContain('padding: 0.125rem 0.35rem;');
    const primaryRule = stylesheet.slice(stylesheet.indexOf('.workspace-nav-primary-list {', headerStylesStart)).split('}')[0];
    const statusRule = stylesheet.slice(stylesheet.indexOf('.workspace-header-status {', headerStylesStart)).split('}')[0];
    expect(primaryRule).toContain('padding: 0;');
    expect(primaryRule).toContain('border: 0;');
    expect(primaryRule).toContain('background: transparent;');
    expect(statusRule).toContain('padding: 0;');
    expect(statusRule).toContain('border: 0;');
    expect(statusRule).toContain('background: transparent;');
    expect(stylesheet).toContain('#tickerTabs[data-margin-active="false"]');
    expect(appSource).not.toContain('workspace-header-destinations');
    expect(appSource).toContain('<div id="tickerTabs" role="group" data-margin-active=');
  });

  it('keeps two-action Market Tools sections side by side until the compact panel is genuinely narrow', () => {
    const twoUpRule = stylesheet.split('.market-tools-grid--two-up {')[1]?.split('}')[0] ?? '';
    const stackRule = stylesheet.split('@container portfolio-market-tools (max-width: 15rem) {')[1]?.split('}')[0] ?? '';
    const panelRule = stylesheet.split('.portfolio-market-tools {')[1]?.split('}')[0] ?? '';

    expect(twoUpRule).toContain('grid-template-columns: repeat(2, minmax(0, 1fr));');
    expect(stackRule).toContain('grid-template-columns: minmax(0, 1fr);');
    expect(panelRule).toContain('padding: 0.9rem 0.8rem;');
    expect(stylesheet).toContain('padding: 0.75rem 0.7rem;');
    expect(stylesheet).toContain('@container portfolio-market-tools (max-width: 22rem)');
    expect(smokeSource).toContain('const marketToolsSupportsTwoColumns = layout.marketPanelContentWidth > 15 * 16;');
    expect(smokeSource).toContain('if (Math.abs(layout.scenarioGridWidth - layout.marketPanelContentWidth) > 3)');
    expect(smokeSource).not.toContain('const marketToolsTwoColumnBreakpoint = expectResponsiveShell ? 15 * 16 : 30 * 16;');
  });
});
