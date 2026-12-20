import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const runtimeSource = readFileSync(new URL('../../app.ts', import.meta.url), 'utf8');
const summarySource = readFileSync(new URL('../components/SummaryMetricsGrid.tsx', import.meta.url), 'utf8');
const storageSource = readFileSync(new URL('../services/storage.ts', import.meta.url), 'utf8');

const renderBoardSource = readFileSync(new URL('./renderBoard.ts', import.meta.url), 'utf8');

describe('financial target and carry-break-even scope', () => {
  it('keeps the Combined Portfolio title standalone and outside the ticker target panel', () => {
    const combinedBranchStart = appSource.indexOf("{activeDeskView === 'COMBINED' ? (");
    const combinedBranchEnd = appSource.indexOf(") : (", combinedBranchStart);
    const combinedHeaderBranch = appSource.slice(combinedBranchStart, combinedBranchEnd);

    expect(combinedBranchStart).toBeGreaterThanOrEqual(0);
    expect(combinedHeaderBranch).toContain('id="boardTitle"');
    expect(combinedHeaderBranch).not.toContain('boardTargetSection');
  });

  it('uses the portfolio-wide target-price post-sale balance floor horizon', () => {
    expect(runtimeSource).not.toContain("translateText('BE', getAppLanguage())");
    expect(summarySource).toContain("translateText('Post-sale balance floor', getAppLanguage())");
    expect(runtimeSource).toContain('getPortfolioNetSaleProceeds(currentState, TRADERNET_RULES, getPortfolioProjectionTickers(currentState))');
    expect(runtimeSource).toContain('calculatePostSaleBalanceFloorHorizon');
    expect(runtimeSource).toContain("translateText('Post-sale balance estimate unavailable', getAppLanguage())");
    expect(runtimeSource).toContain("translateText('Already below floor', getAppLanguage())");
    expect(runtimeSource).toContain("translateText('No projected floor breach within 10 years', getAppLanguage())");
    expect(runtimeSource).toContain("translateText('No active trades', getAppLanguage())");
    expect(runtimeSource).toContain("translateText('days', getAppLanguage())");
  });

  it('keeps analyst provenance in state while the admin ticker header renders one source-neutral line', () => {
    expect(runtimeSource).toContain('${analystTargetLabel} · ${snapshot.source}');
    expect(runtimeSource).toContain('upsidePercent: upside');
    expect(appSource).toContain("permissions.isAdmin ? translateText('Analyst target', getAppLanguage()) : analystConsensus.label");
    expect(appSource).toContain("title={permissions.isAdmin ? undefined : analystConsensus.title}");
    expect(appSource).toContain('board-analyst-consensus--admin-compact');
    expect(appSource).toContain('analystConsensus.upsidePercent.toFixed(1)');
    expect(appSource).toContain('!permissions.isAdmin && typeof analystConsensus.analystCount');
  });
});

describe('Stage 3 before/after visual review evidence', () => {
  const smokeSource = readFileSync(new URL('../../scripts/browser-smoke.mjs', import.meta.url), 'utf8');
  const workflowSource = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');

  it('captures the admin ticker and guest Balance surfaces at mobile, tablet and desktop sizes', () => {
    expect(smokeSource).toContain("captureUxReviewScreenshots(page, 'admin-combined')");
    expect(smokeSource).toContain("captureUxReviewScreenshots(page, 'admin-ticker')");
    expect(smokeSource).toContain("captureUxReviewScreenshots(page, 'guest-balance')");
    expect(smokeSource).toContain("{ name: 'mobile', width: 390, height: 844 }");
    expect(smokeSource).toContain("{ name: 'tablet', width: 768, height: 1024 }");
    expect(smokeSource).toContain("{ name: 'desktop', width: 1440, height: 900 }");
    expect(smokeSource).toContain('process.env.UX_SCREENSHOT_DIR');
  });

  it('uses the correct Market Tools threshold for the production before/after snapshots', () => {
    expect(smokeSource).toContain('const marketPanelContentWidth = marketPanel && marketPanelStyle');
    expect(smokeSource).toContain('marketPanel.clientWidth -');
    expect(smokeSource).toContain('scenarioGridWidth: actionBounds?.width ?? 0,');
    expect(smokeSource).toContain('const marketToolsTwoColumnBreakpoint = expectResponsiveShell ? 15 * 16 : 30 * 16;');
    expect(smokeSource).toContain('if (expectResponsiveShell && Math.abs(layout.scenarioGridWidth - layout.marketPanelContentWidth) > 3)');
    expect(smokeSource).toContain('layout.marketPanelContentWidth > marketToolsTwoColumnBreakpoint');
  });

  it('compares the PR base build with the PR head and uploads the matching captures', () => {
    expect(workflowSource).toContain('git worktree add --detach "$BEFORE_WORKTREE" "$PR_BASE_SHA"');
    expect(workflowSource).toContain('AFTER_CHECKOUT_SHA="$(git rev-parse HEAD)"');
    expect(workflowSource).toContain('After tested checkout (PR merge candidate): $AFTER_CHECKOUT_SHA');
    expect(workflowSource).toContain('UX_SCREENSHOT_DIR="$GITHUB_WORKSPACE/artifacts/ux-visual-review/before"');
    expect(workflowSource).toContain('UX_SCREENSHOT_DIR="$GITHUB_WORKSPACE/artifacts/ux-visual-review/after"');
    expect(workflowSource).toContain('ux-visual-review-${{ github.event.pull_request.number }}-${{ github.run_id }}');
    expect(workflowSource).toContain('path: artifacts/ux-visual-review/');
  });
});

describe('financial title and KPI single-source presentation', () => {
  it('keeps Combined title treatment and groups ticker identity, PT and analyst target together', () => {
    const combinedTitle = renderBoardSource.slice(
      renderBoardSource.indexOf('if (isCombined)'),
      renderBoardSource.indexOf("if (typeof onRenderAnalystConsensus === 'function' && tickers[0])")
    );
    expect(combinedTitle).toContain('COMBINED PORTFOLIO (${tickers.length} Positions)');
    expect(combinedTitle).not.toContain('Net Target');
    expect(renderBoardSource).toContain('title: pos.ticker');
    expect(renderBoardSource).toContain('shareCount: pos.shares');
    expect(renderBoardSource).toContain('dailyMovePercent:');
    expect(renderBoardSource).toContain('marginPtValue: formatUSD(pos.pt)');
    expect(renderBoardSource).toContain('marginPtReturnText:');
    expect(renderBoardSource).toContain('formatMarginTargetDifference(pos.pt, pos.currentPrice)');
    expect(renderBoardSource).not.toContain('metrics.netPct');
    expect(appSource).toContain("{activeDeskView === 'COMBINED' ? (");
    expect(appSource).toContain('id="boardTickerIdentity"');
    expect(appSource).toContain('id="boardTargetSection"');
    expect(appSource).toContain('id="boardMarginTarget"');
    expect(appSource).toContain('id="boardAnalystConsensus"');
    expect(appSource).toContain('analystConsensus.upsideText');
    expect(appSource).not.toContain('ticker-share-count');
    expect(appSource).not.toContain('shareCount, dailyMovePercent');
    expect(summarySource).toContain("translateText('Open shares', getAppLanguage())");
    expect(renderBoardSource).not.toContain('Margin PT ${formatUSD(pos.pt)} in the ticker title');
    expect(renderBoardSource).not.toContain('Guest PT');
  });

  it('keeps Guest Stocks PT-free and labels the Yahoo target consistently', () => {
    const guestSource = readFileSync(new URL('../components/CashCushionGuestStocks.tsx', import.meta.url), 'utf8');
    expect(guestSource).toContain("translateText('Analyst target', getAppLanguage())");
    expect(guestSource).not.toContain('Analyst price targets are third-party estimates, not forecasts or guaranteed outcomes.');
    expect(guestSource).not.toContain('Margin PT');
    expect(guestSource).toContain('guest-stock-value-section');
  });

describe('Combined workspace progressive disclosure', () => {
  it('wraps optional analysis in native disclosures and keeps preferences account-scoped', () => {
    expect(appSource).toContain('data-workspace-disclosure="performance"');
    expect(appSource).not.toContain('data-workspace-disclosure="projections"');
    expect(appSource).not.toContain('data-workspace-disclosure="research"');
    expect(appSource).toContain('data-workspace-panel="projections"');
    expect(appSource).toContain('data-workspace-panel="research"');
    expect(appSource).toContain('<MarketInsightsPanel />');
    expect(storageSource).toContain('getWorkspaceDisclosurePreferences');
    expect(storageSource).toContain('scopedStorageKey(STORAGE_KEY_WORKSPACE_DISCLOSURES)');
    expect(appSource).toContain('performanceHasOpened');
    expect(appSource).not.toContain('marketResearchHasOpened');
  });
});

});
