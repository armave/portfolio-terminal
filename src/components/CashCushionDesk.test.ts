import { readAppShellSource } from './appShell/sourceContractTestUtils';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildCashHoldingTableRows,
  filterAndSortCashHoldingDisplayRows,
  getReversibleBalanceAdjustmentEvents,
  formatDailyQuoteRange,
  getActiveTrancheMarketPrice,
  getAssignedGuestIds,
  getCashHoldingDisplayMetrics,
  getCashHoldingMarketPrice,
  shouldShowCashHoldingMarketDepth,
  summarizeCashHoldings,
  validateActiveTrancheMixDraft,
  buildCashHoldingDisplayGroups
} from '../features/cashCushion/domain/cashCushionModel';
import { mergeBrokerExecutionHistory } from '../domain/closedHistoryFees';
import type { PortfolioTransactionEvent } from '../types/portfolioTransaction';
import { loadRussianTranslations, translateText } from '../services/i18n';

const readCashCushionComponentSources = () => [
  '../components/CashCushionDesk.tsx',
  '../features/cashCushion/components/CashCushionHoldingsSummary.tsx',
  '../features/cashCushion/components/CashCushionGuestStocks.tsx',
  '../features/cashCushion/components/CashCushionHoldingsTable.tsx',
  '../features/cashCushion/components/CashCushionPurchaseLots.tsx',
  '../features/cashCushion/components/CashCushionFundingAllocationEditor.tsx',
  '../features/cashCushion/presentation/cashCushionPresentation.tsx',
  '../features/cashCushion/presentation/cashCushionViewModels.ts',
  '../components/cashCushion/useCashCushionDeskViewModel.ts',
  '../components/cashCushion/cashCushionDeskViewModel.ts',
  '../components/cashCushion/CashCushionDeskPanels.tsx'
].map((filePath) => readFileSync(new URL(filePath, import.meta.url), 'utf8').replace(/\r\n/g, '\n')).join('\n');

beforeAll(() => loadRussianTranslations());

describe('page-aware Balance data lifecycle', () => {
  const deskSource = readCashCushionComponentSources();
  it('pauses broker listeners, optional analyst reads, and market-session polling while Balance is hidden', () => {
    expect(deskSource).toContain('isActive = true');
    expect(deskSource).toContain('if (!isActive || !isAdmin) return;');
    expect(deskSource).toContain('if (!isActive || !shouldReadBrokerHistory) return;');
    expect(deskSource).toContain('}, [isActive, shouldReadBrokerHistory]);');
    expect(deskSource).toContain('if (!isActive || !showActiveTranches) return;');
    expect(deskSource).toContain('if (!isActive) return;');
  });
});

describe('active tranche operation accessibility', () => {
  const deskSource = readCashCushionComponentSources();

  it('keeps funding choices touch-sized and keyboard visible inside the allocation editor', () => {
    expect(deskSource).toContain('funding-choice-group');
    expect(deskSource).toContain('inline-flex min-h-11 min-w-11 flex-1');
    expect(deskSource).toContain('focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400');
    expect(deskSource).toContain('focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-400');
    expect(deskSource).toContain('focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400');
  });

  it('routes guest-directory failures through the safe diagnostic allowlist', () => {
    expect(deskSource).toContain("logSafeDiagnostic('warn', 'broker-data', error)");
    expect(deskSource).not.toContain('error instanceof Error ? error.message');
  });

  it('keeps tranche retry and disclosure actions touch-sized', () => {
    expect(deskSource).toContain('inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-slate-700 px-2 py-1');
    expect(deskSource).toContain('inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-amber-700/70');
    expect(deskSource).toContain('aria-controls="activeTranchesPanel"');
    expect(deskSource).toContain('aria-expanded={activeTranchesExpanded}');
  });

  it('preserves configured funding defaults without presenting them as a page instruction', () => {
    expect(deskSource).toContain('getActiveTrancheType(activeTrancheTypes, tranche.id, tranche.ticker, defaultActiveTrancheType)');
    expect(deskSource).not.toContain('new operations default to Margin');
  });

  it('localizes dynamic funding editor accessible names without translating ticker values', () => {
    expect(deskSource).toContain("translateText('Operation type', getAppLanguage()) + ': ' + ticker");
    expect(deskSource).toContain("translateText('Cash shares', getAppLanguage()) + ': ' + ticker");
    expect(deskSource).toContain("translateText('Margin shares', getAppLanguage()) + ': ' + ticker");
    expect(deskSource).toContain("translateText('Guest assignment', getAppLanguage()) + ': ' + tranche.ticker");
    expect(translateText('Operation type', 'ru') + ': GOOGL').toBe('Тип операции: GOOGL');
    expect(translateText('Cash shares', 'ru') + ': GOOGL').toBe('Акции за денежные средства: GOOGL');
    expect(translateText('Margin shares', 'ru') + ': GOOGL').toBe('Маржинальные акции: GOOGL');
    expect(translateText('Guest assignment', 'ru') + ': GOOGL').toBe('Назначение гостю: GOOGL');
  });

  it('keeps cash holdings value separate from the funding allocation summary', () => {
    const summaryStart = deskSource.indexOf("aria-label={translateText('Holdings summary'");
    const summaryEnd = deskSource.indexOf('</section>', summaryStart);
    const cashValueCardEnd = deskSource.indexOf('</article>', summaryStart);
    expect(summaryStart).toBeGreaterThanOrEqual(0);
    expect(summaryEnd).toBeGreaterThan(summaryStart);
    expect(cashValueCardEnd).toBeGreaterThan(summaryStart);
    const summarySource = deskSource.slice(summaryStart, summaryEnd);
    const cashValueCardSource = deskSource.slice(summaryStart, cashValueCardEnd);
    expect(cashValueCardSource).not.toMatch(/margin/i);
    expect(cashValueCardSource).toContain("translateText('Cash holdings market value'");
    expect(summarySource).toContain("translateText('Open purchase lots'");
    expect(summarySource).toContain('fundingSummary.cashPercent');
    expect(summarySource).toContain('fundingSummary.marginPercent');
  });
});

describe('cash / borrowed split editor', () => {
  const deskSource = readCashCushionComponentSources();

  it('keeps share split drafts local until the explicit Save action', () => {
    expect(deskSource).toContain('value={draft.cash}');
    expect(deskSource).toContain('value={draft.margin}');
    expect(deskSource).toContain('validateActiveTrancheMixDraft(draft.cash, draft.margin, tranche.quantity)');
    expect(deskSource).toContain('onSave={row.onSave}');
    expect(deskSource).toContain("translateText('Save allocation', getAppLanguage())");
    expect(deskSource).toContain("translateText('Cancel', getAppLanguage())");
    expect(deskSource).not.toContain('onBlur={(event) => commitMixInput');
    expect(deskSource).toContain('current.quantity !== tranche.quantity');
  });

  it('renders a dedicated editor instead of controls in every purchase lot row', () => {
    expect(deskSource).toContain("translateText(editing ? 'Close editor' : 'Edit allocation', getAppLanguage())");
    expect(deskSource).toContain('active-tranche-allocation-row');
    expect(deskSource).toContain("translateText('Funding allocation', getAppLanguage())");
    expect(deskSource).toContain('disabled={!canSave}');
  });
});

describe('split allocation validation', () => {
  it('accepts complete share splits and preserves fractional shares', () => {
    expect(validateActiveTrancheMixDraft('2', '18', 20)).toEqual({ cash: 2, margin: 18 });
    expect(validateActiveTrancheMixDraft('0.25', '0.75', 1)).toEqual({ cash: 0.25, margin: 0.75 });
    expect(validateActiveTrancheMixDraft('0.1', '0.2', 0.3)).toEqual({ cash: 0.1, margin: 0.2 });
  });

  it('rejects incomplete, malformed, negative, and oversized allocations', () => {
    for (const [cash, margin, total] of [
      ['', '20', 20],
      ['2', '', 20],
      ['2', '17', 20],
      ['-1', '21', 20],
      ['21', '0', 20],
      ['not-a-number', '20', 20],
      ['2', Number.NaN, 20],
      ['0', '0', 0],
      ['1000000000000', '1', 1000000000000]
    ] as const) {
      expect(validateActiveTrancheMixDraft(cash, margin, total)).toBeNull();
    }
  });
});

describe('broker history adapter boundary', () => {
  const deskSource = readCashCushionComponentSources();

  it('shows an explicit localized warning for position-integrity issues', () => {
    expect(deskSource).toContain("state.brokerAccountInfo?.positionIntegrityIssues");
    expect(deskSource).toContain("state.brokerAccountInfo?.lastRefreshIssue?.positionIntegrityIssues");
    expect(deskSource).toContain("translateText('Some broker positions need review'");
    expect(deskSource).toContain('positionIntegrityMessage(issue.code)');
    expect(deskSource).toContain('The app retained the last accepted tracked values');
  });
});

describe('broker history adapter boundary', () => {
  const deskSource = readCashCushionComponentSources();

  it('normalizes cached executions through the provider adapter', () => {
    expect(deskSource).toContain("import { brokerAdapterRegistry } from '../services/brokerAdapters/registry';");
    expect(deskSource).toContain("freedomBrokerAdapter.normalizeExecutions(loadSavedHistory().brokerExecutedTrades, { source: 'cache' }).data");
    expect(deskSource).not.toContain('normalizeFreedomTrades');
  });
});

describe('Balance guest grouping', () => {
  it('keeps guest group headings as stable keyed table sibling rows', () => {
    const deskSource = readCashCushionComponentSources();
    const modelSource = readFileSync(new URL('../features/cashCushion/domain/cashCushionModel.ts', import.meta.url), 'utf8');

    expect(modelSource).toContain("type: 'group'");
    expect(modelSource).toContain("type: 'holding'");
    expect(deskSource).toContain('<tr key={row.key} class="cash-holding-group-row');
    expect(deskSource).toContain('text-center');
    expect(deskSource).not.toContain('h.isGroupStart');
  });

  it('uses stable assigned guest IDs rather than asynchronous directory order', () => {
    expect(getAssignedGuestIds({
      trancheC: 'guest-c',
      trancheA: 'guest-a',
      anotherTrancheA: 'guest-a',
      unassigned: ''
    })).toEqual(['guest-a', 'guest-c']);
    expect(getAssignedGuestIds(undefined)).toEqual([]);
  });
});

describe('cash holding market price', () => {
  it('prefers a valid current quote and falls back to the stored price', () => {
    expect(getCashHoldingMarketPrice({ currentPrice: 125, price: 120 })).toBe(125);
    expect(getCashHoldingMarketPrice({ currentPrice: 0, price: 120 })).toBe(120);
    expect(getCashHoldingMarketPrice({ currentPrice: null, price: '120.5' })).toBe(120.5);
  });

  it('does not turn invalid or coercible values into a market price', () => {
    expect(getCashHoldingMarketPrice({})).toBeNull();
    expect(getCashHoldingMarketPrice({ currentPrice: '', price: undefined })).toBeNull();
    expect(getCashHoldingMarketPrice({ currentPrice: 'not-a-price', price: Number.NaN })).toBeNull();
    expect(getCashHoldingMarketPrice({ currentPrice: -1, price: 0 })).toBeNull();
    expect(getCashHoldingMarketPrice({ currentPrice: true, price: '   ' })).toBeNull();
    expect(getCashHoldingMarketPrice({ currentPrice: [], price: {} })).toBeNull();
  });
});

describe('Balance holding row calculations', () => {
  it('calculates market value, gross unrealized return, and allocation from valid inputs', () => {
    expect(getCashHoldingDisplayMetrics({ shares: '2', currentPrice: 100, averagePrice: '80' }, 400, 0)).toEqual({
      shares: 2, price: 100, averagePrice: 80, averageValue: 160, marketValue: 200,
      unrealizedPnl: 40, unrealizedPnlPercent: 25, allocation: 50
    });
  });

  it('keeps P/L unavailable for zero or invalid quantities and zero cost basis', () => {
    for (const holding of [
      { shares: 0, currentPrice: 100, averagePrice: 80 },
      { shares: true, currentPrice: 100, averagePrice: 80 },
      { shares: 2, currentPrice: 100, averagePrice: 0 }
    ]) {
      const result = getCashHoldingDisplayMetrics(holding, 200, 0);
      expect(result.unrealizedPnl).toBeNull();
      expect(result.unrealizedPnlPercent).toBeNull();
      expect(result.allocation).toBe(holding.shares === 2 ? 100 : null);
    }
  });

  it('does not claim complete allocation when a different holding is unpriced', () => {
    expect(getCashHoldingDisplayMetrics({ shares: 1, currentPrice: 100, averagePrice: 80 }, 100, 1).allocation).toBeNull();
  });
});

describe('active tranche market price', () => {
  it('uses the newest timestamped quote across cash and margin records', () => {
    expect(getActiveTrancheMarketPrice({
      ticker: 'AAPL',
      marketPrice: 110
    }, [{
      ticker: 'AAPL',
      currentPrice: 120,
      quoteDetails: { sourceTimestamp: 1_000 }
    }], {
      AAPL: {
        currentPrice: 130,
        quoteDetails: { sourceTimestamp: 2_000 }
      }
    })).toBe(130);
  });

  it('prefers the latest WebSocket receive time when TradeNet ltt has no numeric timestamp', () => {
    expect(getActiveTrancheMarketPrice({
      ticker: 'GOOGL',
      marketPrice: 265
    }, [{
      ticker: 'GOOGL',
      currentPrice: 280.55,
      price: 280.55,
      quoteUpdatedAt: 1_800_000_000_000,
      quoteDetails: {
        transport: 'websocket',
        receivedAt: 1_800_000_000_000,
        freshness: 'unknown'
      }
    }], {
      GOOGL: {
        currentPrice: 279,
        quoteUpdatedAt: 1_799_999_000_000,
        quoteDetails: {
          transport: 'websocket',
          receivedAt: 1_799_999_000_000,
          freshness: 'unknown'
        }
      }
    })).toBe(280.55);
  });

  it('uses the stored margin position price before the untimestamped broker fallback', () => {
    expect(getActiveTrancheMarketPrice({
      ticker: 'MSFT',
      marketPrice: 400
    }, [], {
      MSFT: { currentPrice: 410 }
    })).toBe(410);
  });
});

describe('cash holdings daily quote range', () => {
  it('formats the actual high and low prices instead of placeholder text', () => {
    expect(formatDailyQuoteRange({ high: 123.45, low: 120 })).toBe('H $123.45 / L $120.00');
  });
});

describe('guest stock subheader daily move formatting', () => {
  const deskSource = readCashCushionComponentSources();

  it('shows the daily monetary price change with the shared USD symbol', () => {
    expect(deskSource).toContain('formatUSD(Math.abs(details.change))');
    expect(deskSource).not.toContain('Math.abs(details.change).toFixed(2)');
  });
});

describe('cash holdings quote context', () => {
  const deskSource = readCashCushionComponentSources();

  it('localizes daily quote period, high and low labels', () => {
    expect(deskSource).toContain("translateText('Day:', getAppLanguage())");
    expect(deskSource).toContain("translateText('High', getAppLanguage())");
    expect(deskSource).toContain("translateText('Low', getAppLanguage())");
    expect(deskSource).not.toContain('Day: {parts.join');
  });

  it('places provider-reported USD turnover badges beside the daily move in both Balance presentations', () => {
    expect(deskSource).toContain('<QuoteVolumeBadge volumeValue={holding.quoteDetails?.volumeValue} currency={holding.quoteDetails?.currency} lastTradeTime={holding.quoteDetails?.lastTradeTime} serverTime={holding.quoteDetails?.serverTime} isAdmin={isAdmin} />');
    expect(deskSource).toContain('<QuoteVolumeBadge volumeValue={h.quoteDetails?.volumeValue} currency={h.quoteDetails?.currency} lastTradeTime={h.quoteDetails?.lastTradeTime} serverTime={h.quoteDetails?.serverTime} isAdmin={isAdmin} />');
    expect(deskSource).not.toContain('formatQuoteVolume');
    expect(deskSource).toContain('Number.isFinite(holding.quoteDetails?.changePercent)');
    expect(deskSource).toContain('isAdmin ? formatQuoteMetadata(holding, refreshIntervalMs) : formatQuoteProviderName(holding)');
    expect(deskSource).toContain('renderDailyQuoteSubtext(holding.quoteDetails)');
  });

  it('shows administrator Market Depth controls only during an open US equity session', () => {
    const deskSource = readCashCushionComponentSources();
    const guestStocksSource = readFileSync(new URL('../features/cashCushion/components/CashCushionGuestStocks.tsx', import.meta.url), 'utf8');
    const holdingsTableSource = readFileSync(new URL('../features/cashCushion/components/CashCushionHoldingsTable.tsx', import.meta.url), 'utf8');

    expect(holdingsTableSource).toContain('{isAdmin && marketDepthAvailable && <button');
    expect(holdingsTableSource).toContain('onClick={() => onMarketDepthRequest(h.ticker)}');
    expect(deskSource).toContain("onMarketDepthRequest={(ticker) => emitUiEvent('market:depth-request', { ticker })}");
    expect(deskSource).toContain('const marketSessionClock = useSharedUiClock(30_000, isActive);');
    expect(deskSource).toContain('}, [isActive, marketSessionClock]);');
    expect(deskSource).toContain("window.addEventListener('focus', refreshMarketSession)");
    expect(guestStocksSource).not.toContain('market:depth-request');
  });

  it('keeps the row-level depth control available overnight and hidden during closed periods', () => {
    expect(shouldShowCashHoldingMarketDepth(new Date('2026-11-02T12:00:00.000Z'))).toBe(true);
    expect(shouldShowCashHoldingMarketDepth(new Date('2026-11-02T15:00:00.000Z'))).toBe(true);
    expect(shouldShowCashHoldingMarketDepth(new Date('2026-11-02T22:00:00.000Z'))).toBe(true);
    expect(shouldShowCashHoldingMarketDepth(new Date('2026-11-03T02:00:00.000Z'))).toBe(false);
    expect(shouldShowCashHoldingMarketDepth(new Date('2026-12-07T02:00:00.000Z'))).toBe(true);
    expect(shouldShowCashHoldingMarketDepth(new Date('2027-01-18T02:00:00.000Z'))).toBe(false);
    expect(shouldShowCashHoldingMarketDepth(new Date('2027-01-19T02:00:00.000Z'))).toBe(true);
    expect(shouldShowCashHoldingMarketDepth(new Date('2026-11-07T15:00:00.000Z'))).toBe(false);
    expect(shouldShowCashHoldingMarketDepth(new Date('2026-11-26T15:00:00.000Z'))).toBe(false);
  });

  it('renders group heading rows as stable siblings, independent of the first holding row', () => {
    const groups = [
      { key: 'guest-a', label: 'AM', holdings: [{ ticker: 'GOOGL' }, { ticker: 'MSFT' }] },
      { key: 'guest-b', label: 'SU', holdings: [{ ticker: 'AAPL' }] }
    ];
    expect(buildCashHoldingTableRows(groups, true)).toEqual([
      { type: 'group', key: 'group-guest-a', label: 'AM' },
      { type: 'holding', key: 'holding-guest-a-GOOGL', holding: { ticker: 'GOOGL' } },
      { type: 'holding', key: 'holding-guest-a-MSFT', holding: { ticker: 'MSFT' } },
      { type: 'group', key: 'group-guest-b', label: 'SU' },
      { type: 'holding', key: 'holding-guest-b-AAPL', holding: { ticker: 'AAPL' } }
    ]);
    expect(buildCashHoldingTableRows(groups, false).map((row) => row.type))
      .toEqual(['holding', 'holding', 'holding']);
    expect(buildCashHoldingTableRows([
      { key: 'guest-pending', label: '', holdings: [{ ticker: 'TSLA' }] }
    ], true)).toEqual([
      { type: 'group', key: 'group-guest-pending', label: '' },
      { type: 'holding', key: 'holding-guest-pending-TSLA', holding: { ticker: 'TSLA' } }
    ]);
  });

  it('does not nest the group heading inside a conditional holding fragment', () => {
    const deskSource = readCashCushionComponentSources();
    const modelSource = readFileSync(new URL('../features/cashCushion/domain/cashCushionModel.ts', import.meta.url), 'utf8');
    expect(modelSource).toContain('buildCashHoldingTableRows');
    expect(deskSource).toContain('buildCashHoldingDisplayGroups');
    expect(deskSource).toContain("if (row.type === 'group')");
    expect(deskSource).not.toContain('<Fragment key={`${h.groupKey}-${h.ticker}`}>');
    expect(deskSource).not.toContain('h.isGroupStart');
  });
});

describe('Balance cache-first history retention', () => {
  it('keeps all cached executions when a refresh returns only one newer row', () => {
    const cached = Array.from({ length: 77 }, (_, index) => ({
      id: 'balance-trade-' + index,
      ticker: 'T' + index,
      side: 'buy',
      executedAt: '2026-10-01T10:00:00Z'
    }));
    const refreshed = [{
      id: 'balance-trade-76',
      ticker: 'T76',
      side: 'buy',
      executedAt: '2026-10-29T10:00:00Z',
      price: 125
    }];

    const merged = mergeBrokerExecutionHistory(cached, refreshed);

    expect(merged).toHaveLength(77);
    expect(merged.find((trade) => trade.id === 'balance-trade-0')).toBeDefined();
    expect(merged.find((trade) => trade.id === 'balance-trade-76')).toMatchObject({ price: 125 });
  });
});

describe('Balance cache-first rendering wiring', () => {
  const deskSource = readCashCushionComponentSources().replace(/\r\n/g, '\n');
  const appSource = readAppShellSource().replace(/\r\n/g, '\n');
  const brokerDataSource = readFileSync(new URL('../services/portfolioBrokerDataRuntime.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  it('uses the saved broker snapshot before showing a blocking first-load state', () => {
    expect(deskSource).toContain('createBalanceSyncState(Boolean(state.brokerAccountInfo?.loaded), isAdmin)');
    expect(deskSource).toContain("type: 'snapshot'");
    expect(deskSource).toContain('loaded: state.brokerAccountInfo?.loaded === true');
    expect(deskSource).toContain("isLoading: isAdmin && balanceSync.status === 'loading' && !balanceSync.hasSnapshot");
    expect(deskSource).toContain('if (vm.isLoading)');
    expect(deskSource).not.toContain('if (executedTradesLoading || guestUsersLoading)');
    expect(deskSource).toContain("emitBrokerEvent('broker:request-account-info')");
  });

  it('clears the balance spinner when an already-current live stream completes the refresh', () => {
    expect(deskSource).toContain("'broker:account-info-refresh-complete'");
    expect(deskSource).toContain("removeRefreshCompleteListener()");
    const spinnerCondition = deskSource.slice(
      deskSource.indexOf('const balanceRefreshing ='),
      deskSource.indexOf(';', deskSource.indexOf('const balanceRefreshing ='))
    );
    expect(spinnerCondition).not.toContain('guestUsersLoading');
    expect(spinnerCondition).not.toContain('shouldReadBrokerHistory');
  });

  it('renders separate delayed shared indicators for account balance and execution-history activity', () => {
    expect(deskSource).toContain("const balanceRefreshing = isAdmin && balanceSync.status === 'refreshing';");
    expect(deskSource).toContain("const executionHistoryBusy = shouldReadBrokerHistory &&");
    expect(deskSource).toContain('const showBalanceRefreshIndicator = useDelayedActivityVisibility(balanceRefreshing, {');
    expect(deskSource).toContain('const showExecutionHistoryIndicator = useDelayedActivityVisibility(executionHistoryBusy, {');
    expect(deskSource).toContain('showDelayMs: WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS');
    expect(deskSource).toContain('minimumVisibleMs: ACTIVITY_INDICATOR_MIN_VISIBLE_MS');
    expect(deskSource).toContain('<OperationActivityIndicator');
    expect(deskSource).toContain('visible={showBalanceRefreshIndicator}');
    expect(deskSource).toContain('visible={showExecutionHistoryIndicator}');
    expect(deskSource).toContain("'Loading TradeNet execution history…'");
    expect(deskSource).toContain("'Refreshing TradeNet execution history…'");
    expect(deskSource).not.toContain('<svg viewBox="0 0 24 24" aria-hidden="true" class="h-3.5 w-3.5 animate-spin">');
  });

  it('shows unpriced admin holdings as unavailable instead of zero-valued assets', () => {
    expect(deskSource).toContain('getCashHoldingDisplayMetrics(holding, stocksTotal, unpricedHoldingCount)');
    expect(deskSource).toContain('const cashHoldingTableRows = useMemo<CashHoldingTableRenderRow[]>');
    expect(deskSource).toContain("{price !== null ? formatUSD(price) : '—'}");
    expect(deskSource).toContain("{val !== null ? formatUSD(val) : '—'}");
    expect(deskSource).toContain("allocation !== null ? allocation.toFixed(1) + '%' : '—'");
    expect(deskSource).toContain("unpricedHoldingCount === 0 && stocksTotal > 0");
    expect(deskSource).toContain("translateText('Unpriced holdings', getAppLanguage())");
  });

  it('merges saved and in-memory executions instead of choosing only one cache', () => {
    expect(deskSource).toContain('mergeBrokerExecutionHistory(\n        savedTrades,');
    expect(deskSource).toContain('brokerExecutionHistoryRef.current.trades');
  });

  it('isolates Balance reducer and warning state to the authenticated account session', () => {
    expect(appSource).toContain('const accountSession = brokerSessionIdentityRef.current.capture()');
    expect(appSource).toContain('key={`balance-${accountSession?.identity ?? \'none\'}-${accountSession?.generation ?? -1}`}');
    expect(deskSource).toContain('}, [isActive, shouldReadBrokerHistory]);');
    expect(deskSource).toContain('isAdmin && (balanceSync.status === \'stale\' || balanceSync.status === \'error\')');
    expect(deskSource).toContain('shouldReadBrokerHistory && (brokerExecutionHistory.status === \'stale\' || brokerExecutionHistory.status === \'error\')');
  });

  it('starts rendering Balance in the navigation render instead of waiting for a passive effect', () => {
    expect(appSource).toContain("const shouldRenderCashCushion = hasOpenedCashCushion ||");
    expect(appSource).toContain("activeDeskView === 'BALANCE';");
    expect(appSource).toContain('{shouldRenderCashCushion');
  });

  it('subscribes Balance to canonical portfolio slices and derives active tranches through the pure view-model boundary', () => {
    const viewModelSource = readFileSync(new URL('../features/cashCushion/presentation/cashCushionViewModels.ts', import.meta.url), 'utf8');
    expect(deskSource).toContain('usePortfolioSelector(selectCashCushionPortfolioState, areCashCushionPortfolioStatesEqual)');
    expect(deskSource).not.toContain('const state = usePortfolio();');
    expect(deskSource).toContain('deriveCashCushionActiveTranches({');
    expect(deskSource).toContain('cashHoldings,');
    expect(deskSource).toContain('positions');
    expect(viewModelSource).toContain('getActiveTranchesFromTrades(input.executedTrades, input.brokerAccountInfo)');
    expect(viewModelSource).toContain('getActiveTrancheMarketPrice(tranche, input.cashHoldings, input.positions)');
    expect(viewModelSource).toContain('marketValue: latestPrice * tranche.quantity');
  });

  it('keeps guest group rows stable without exposing raw IDs while names resolve', () => {
    const modelSource = readFileSync(new URL('../features/cashCushion/domain/cashCushionModel.ts', import.meta.url), 'utf8');
    expect(deskSource).toContain('getCachedUsers()');
    expect(deskSource).toContain('guestDirectoryPending');
    expect(modelSource).toContain("label: input.guestNames.get(guestId) ||");
    expect(deskSource).toContain("translateText('Loading guest name', getAppLanguage())");
    expect(modelSource).not.toContain('guestNames.get(guestId) || guestId');
    expect(modelSource).toContain("...(unassignedHoldings.length");
  });

  it('uses the shared role-specific quote refresh defaults', () => {
    const refreshHookSource = readFileSync(new URL('../ui/useQuoteRefreshInterval.ts', import.meta.url), 'utf8');

    expect(deskSource).toContain('DEFAULT_ADMIN_REFRESH_INTERVAL_MS');
    expect(deskSource).toContain('DEFAULT_GUEST_REFRESH_INTERVAL_MS');
    expect(deskSource).toContain("useQuoteRefreshInterval(guestUserId ? DEFAULT_GUEST_REFRESH_INTERVAL_MS : DEFAULT_ADMIN_REFRESH_INTERVAL_MS");
    expect(deskSource).not.toContain('guestUserId ? 15_000 : 60_000');
    expect(refreshHookSource).toContain('fallbackMs = DEFAULT_ADMIN_REFRESH_INTERVAL_MS');
    expect(refreshHookSource).not.toContain('fallbackMs = 60000');
  });

  it('refreshes the full Balance snapshot without a date cursor', () => {
    const accountLoaderStart = brokerDataSource.indexOf('const loadFreedomAccount');
    const tradesLoaderStart = brokerDataSource.indexOf('const refreshAccountInfo', accountLoaderStart);
    const accountLoader = brokerDataSource.slice(accountLoaderStart, tradesLoaderStart);
    expect(accountLoader).toContain('fetchAccountInfo(forceRest)');
    expect(accountLoader).not.toContain('fromDate');
    expect(accountLoader).not.toContain('beginDate');
    expect(accountLoader).not.toContain('endDate');
  });
});


describe('balance adjustment reversal access', () => {
  const event = (
    id: string,
    type: PortfolioTransactionEvent['type'],
    recordedAt: number,
    overrides: Partial<PortfolioTransactionEvent> = {}
  ): PortfolioTransactionEvent => ({
    id,
    schemaVersion: 1,
    type,
    actor: { type: 'user' },
    source: 'manual-balance',
    effectiveAt: recordedAt,
    recordedAt,
    cashDelta: type === 'cash.adjustment' ? 100 : undefined,
    marginDebtDelta: type === 'margin.adjustment' ? 50 : undefined,
    ...overrides
  });

  it('lists only the five newest unreversed cash or margin balance adjustments', () => {
    const events = [
      event('cash-old', 'cash.adjustment', 1),
      event('cash-reversed', 'cash.adjustment', 2),
      event('cash-reversal-invalid', 'correction', 2.5, { relatedEventId: 'cash-reversed', cashDelta: -90 }),
      event('cash-reversal', 'correction', 3, { relatedEventId: 'cash-reversed', cashDelta: -100 }),
      event('trade', 'trade.buy', 4, { ticker: 'AAPL', quantity: 1, cashDelta: -100 }),
      ...Array.from({ length: 6 }, (_, index) =>
        event(`margin-${index}`, 'margin.adjustment', 10 + index)
      ),
      event('empty', 'margin.adjustment', 30, { cashDelta: undefined, marginDebtDelta: 0 })
    ];

    expect(getReversibleBalanceAdjustmentEvents(events).map((item) => item.id)).toEqual([
      'margin-5', 'margin-4', 'margin-3', 'margin-2', 'margin-1'
    ]);
  });

  it('keeps an adjustment visible when a linked correction is not its exact inverse', () => {
    const original = event('cash-original', 'cash.adjustment', 1, { cashDelta: 125 });
    const inconsistentCorrection = event('cash-correction', 'correction', 2, {
      relatedEventId: original.id,
      cashDelta: -120
    });

    expect(getReversibleBalanceAdjustmentEvents([original, inconsistentCorrection]).map((item) => item.id))
      .toEqual(['cash-original']);
  });

  it('keeps reversal controls restricted to the admin Balance desk and calls the guarded store command', () => {
    const source = readCashCushionComponentSources();
    expect(source).toContain('isAdmin && !guestUserId');
    expect(source).toContain('portfolioStore.reverseBalanceAdjustment(eventId, reason)');
    expect(source).toContain('data-balance-adjustment-event-id={event.id}');
    expect(source).toContain('immutable correction event');
    expect(source).toContain('disabled={!(balanceAdjustmentReasons[event.id] || \'\').trim()}');
    expect(source).toContain('onClick={() => setPendingBalanceAdjustmentId(event.id)}');
    expect(source).toContain("translateText('Confirm reversal', getAppLanguage())");
    expect(source).toContain("translateText('Cancel', getAppLanguage())");
  });

  it('localizes every new adjustment review label in Russian', () => {
    const copy = [
      'Recent balance adjustments',
      'Review and reverse eligible manual cash or margin adjustments.',
      'A reversal appends an immutable correction event. It is blocked when available cash or debt has already been used.',
      'Cash adjustment',
      'Margin adjustment',
      'Cash change',
      'Margin debt change',
      'Reason for reversal',
      'Enter why this adjustment should be reversed',
      'Review reversal',
      'Confirm reversal',
      'Confirm balance reversal',
      'Confirm this balance change. The original event remains in history.',
      'Cancel',
      'Enter a reason to reverse this adjustment.',
      'Balance adjustment reversed.',
      'Balance adjustment could not be reversed. The balance may have changed since the original adjustment.'
    ];
    for (const value of copy) {
      expect(translateText(value, 'ru'), value).not.toBe(value);
    }
  });
});

describe('cash holding model summaries and display groups', () => {
  it('counts only positive-share holdings and keeps missing prices explicitly unpriced', () => {
    expect(summarizeCashHoldings([
      { ticker: 'AAPL', shares: 2, currentPrice: 100 },
      { ticker: 'MSFT', shares: 3, currentPrice: null, price: undefined },
      { ticker: 'ZERO', shares: 0, currentPrice: 50 },
      { ticker: 'INVALID', shares: 'not-shares', currentPrice: 5 }
    ])).toEqual({
      unpricedHoldingCount: 1,
      pricedHoldingCount: 1,
      stocksTotal: 200
    });
  });

  it('splits administrator holdings into guest-assigned and unassigned shares', () => {
    const cashHoldings = [
      { ticker: 'AAPL', shares: 10, currentPrice: 100, price: 100 },
      { ticker: 'MSFT', shares: 5, currentPrice: 200, price: 200 }
    ];
    const activeTranches = [{
      id: 'tranche-aapl',
      ticker: 'AAPL',
      name: 'Apple',
      quantity: 4,
      marketPrice: 100,
      averagePrice: 80,
      marketValue: 400,
      purchasedAt: 1
    }];

    const result = buildCashHoldingDisplayGroups({
      isAdmin: true,
      guestNames: new Map([['guest-a', 'Guest A']]),
      guestDirectoryPending: false,
      guestUnavailableLabel: 'Guest unavailable',
      activeTranches,
      activeTrancheGuestAssignments: { 'tranche-aapl': 'guest-a' },
      activeTrancheTypes: { 'tranche-aapl': 'cash' },
      activeTrancheMixes: {},
      cashHoldings,
      holdings: cashHoldings
    });

    expect(result.adminHoldingGroups).toMatchObject([{
      key: 'guest-a',
      label: 'Guest A',
      holdings: [{ ticker: 'AAPL', shares: 4 }]
    }]);
    expect(result.unassignedHoldings).toMatchObject([
      { ticker: 'AAPL', shares: 6 },
      { ticker: 'MSFT', shares: 5 }
    ]);
    expect(result.displayTableRows.map((row) => row.type)).toEqual([
      'group', 'holding', 'group', 'holding', 'holding'
    ]);
  });

  it('keeps a guest display ungrouped and does not expose administrator assignment rows', () => {
    const guestHoldings = [{
      ticker: 'AAPL',
      shares: 2,
      averagePrice: 80,
      currentPrice: 100,
      price: 100,
      marketValue: 200
    }];
    const result = buildCashHoldingDisplayGroups({
      isAdmin: false,
      guestNames: new Map(),
      guestDirectoryPending: false,
      guestUnavailableLabel: 'Guest unavailable',
      activeTranches: [],
      activeTrancheGuestAssignments: {},
      activeTrancheTypes: {},
      activeTrancheMixes: {},
      cashHoldings: [],
      holdings: guestHoldings
    });
    expect(result.adminHoldingGroups).toEqual([]);
    expect(result.unassignedHoldings).toEqual([]);
    expect(result.displayTableRows).toEqual([
      { type: 'holding', key: 'holding-guest-AAPL', holding: guestHoldings[0] }
    ]);
  });
});


describe('guest holding card compact presentation', () => {
  const source = readCashCushionComponentSources();

  it('shows the My Stocks overview only when more than one distinct stock is present', () => {
    expect(source).toContain("guestUserId ? 'MY STOCKS'");
    expect(source).toContain('guestUserId && guestHoldings.length > 1 &&');
    expect(source).toContain('<GuestPortfolioOverview holdings={guestHoldings} />');
    expect(source).toContain('Current market value');
  });

  it('centers one desktop holding card and keeps tranche details collapsed until requested', () => {
    expect(source).toContain('sm:col-span-2 sm:mx-auto sm:w-full sm:max-w-2xl');
    expect(source).toContain('<details class="guest-tranche-details">');
    expect(source).toContain('<summary class="flex min-h-11 list-none cursor-pointer');
  });

  it('does not expose margin targets or PT labels in guest Stocks cards', () => {
    const source = readCashCushionComponentSources();
    expect(source).not.toContain('Margin PT');
    expect(source).not.toContain('Your PT');
    expect(source).not.toContain('Net return at target');
    expect(source).toContain('Current market value');
    expect(source).toContain('Unrealized P/L');
  });

  it('places current value and Yahoo Analyst target in one internally separated guest section', () => {
    expect(source).toContain('instrument-target-section guest-stock-value-section');
    expect(source).toContain('guest-stock-market-value');
    expect(source).toContain('guest-stock-analyst-target');
    expect(source).toContain('fetchYahooDeepStockData(ticker, false, controller.signal)');
    expect(source).not.toContain('Margin PT');
    expect(source).not.toContain('Your PT');
  });

  it('localizes the new break-even and guest detail labels in Russian', () => {
    expect(translateText('Post-sale balance floor', 'ru')).toBe('Минимальный баланс после продажи');
    expect(translateText('Details', 'ru')).toBe('Детали');
    expect(translateText('Analyst target', 'ru')).toBe('Цель аналитиков');
  });
});


describe('Balance and purchase-lot localization', () => {
  const deskSource = readCashCushionComponentSources();

  it('routes holdings metrics, purchase-lot states, and funding editor copy through the locale system', () => {
    const copy = [
      'Unable to load TradeNet history. Please retry.',
      'TradeNet refresh failed. Showing saved history, which may be out of date.',
      'Market quote unavailable. Market value and unrealized P/L will appear when a valid quote is received.',
      'Verifying account access…',
      'No active cash-funded stocks are linked to your account.',
      'No broker-reported cash holdings available.',
      'Holdings',
      'Holdings summary',
      'Cash holdings market value',
      'Cash holdings',
      'No cash holdings are currently tracked.',
      'Priced holdings only; some quotes are unavailable.',
      'Based on priced cash holdings.',
      'Holdings data is unavailable.',
      'Last saved broker holdings; latest refresh failed.',
      'Tracked holding records',
      'Open purchase lots',
      'Individual purchase records from Freedom trade history. Review funding and guest assignments here.',
      'Last saved trade history; latest refresh failed.',
      'Loading purchase history…',
      'Purchase history is unavailable.',
      'From individual purchase records.',
      'No open purchase lots.',
      'Open purchase lots will appear after Freedom trade history loads.',
      'Guest account refresh failed. Existing assignments are still shown.',
      'No guest accounts',
      'No cash allocation',
      'Cash',
      'Margin',
      'Split',
      'Unassigned',
      'Guest unavailable',
      'cash shares',
      'Funding',
      'Guest assignment',
      'Open purchase lots and funding allocations',
      'Funding allocation',
      'Funding type',
      'Edit allocation',
      'Close editor',
      'Save allocation',
      'Choose how this purchase lot is funded. Its share allocations must equal the lot quantity.',
      'Cash and margin shares must add up to {count}.',
      'Purchase lot quantity changed. Close and reopen this editor.',
      'Funding allocation changed. Close and reopen this editor before saving.',
      'All {count} shares will be assigned to {type}.',
      'Market value minus average purchase value'
    ];
    for (const item of copy) {
      expect(deskSource).toContain(item);
      expect(translateText(item, 'ru'), item).not.toBe(item);
    }
    expect(deskSource).toContain("translateText(brokerExecutionHistory.status === 'stale'");
    expect(deskSource).toContain("translateText(!isAdmin && !guestUserId ?");
    expect(deskSource).toContain("translateText(executedTradesCount ?");
    expect(deskSource).toContain("translateText(editing ? 'Close editor' : 'Edit allocation'");
    expect(deskSource).toContain('allocationChanged');
    expect(deskSource).toContain('balanceSync.hasSnapshot ? holdings.length.toLocaleString');
    expect(deskSource).toContain("translateText('Holdings data is unavailable.'");
  });
});

describe('guest My Stocks presentation', () => {
  const deskSource = readCashCushionComponentSources();

  it('hides the overview for zero or one stock and keeps extracted guest stock view models rendered', () => {
    const viewModelSource = readFileSync(new URL('../features/cashCushion/presentation/cashCushionViewModels.ts', import.meta.url), 'utf8');
    const guestCardSource = readFileSync(new URL('../features/cashCushion/components/CashCushionGuestStocks.tsx', import.meta.url), 'utf8');
    expect(deskSource).toContain('guestUserId && guestHoldings.length > 1 &&');
    expect(deskSource).toContain('<GuestPortfolioOverview holdings={guestHoldings} />');
    expect(deskSource).toContain('guestCards.length === 0');
    expect(deskSource).toContain('buildGuestStockCardViewModels({');
    expect(viewModelSource).toContain('input.holdings.map(holding => {');
    expect(viewModelSource).toContain('const valuation = getGuestHoldingValuation(holding)');
    expect(viewModelSource).toContain('return { holding, valuation, relatedTranches, analystTarget, upside };');
    expect(guestCardSource).toContain('guestCards.length === 0');
    expect(guestCardSource).toContain('guestCards.map((card) => {');
  });

  it('removes the shared-scope panel, data-health panel and dedicated refresh action', () => {
    expect(deskSource).not.toContain('<PortfolioSyncButton');
    expect(deskSource).not.toContain("translateText('Refresh assigned data'");
    expect(deskSource).not.toContain('guest-assigned-data-health');
    expect(deskSource).toContain("useCloudSyncStatus()");
  });

  it('keeps a failed first load distinct from a confirmed empty My Stocks list', () => {
    expect(deskSource).toContain("guestSyncStatus.status === 'error' ? 'Unable to load My Stocks.'");
    expect(deskSource).toContain("!hasGuestPortfolioSnapshot");
    expect(deskSource).toContain('You do not have any stocks yet.');
  });

  it('shows a direct analyst target with a clear price move and optional analyst count', () => {
    expect(deskSource).toContain("translateText('Analyst target', getAppLanguage())");
    expect(deskSource).toContain("translateText('upside to target', getAppLanguage())");
    expect(deskSource).toContain('analystTarget.analystCount');
    expect(deskSource).not.toContain('Analyst price targets are third-party estimates, not forecasts or guaranteed outcomes.');
  });
});


describe('Balance holdings workbench', () => {
  const deskSource = readCashCushionComponentSources();

  const rows: Array<{
    group: { key: string; label: string };
    holding: { ticker: string; shares: number; currentPrice: number | null; averagePrice: number | null };
  }> = [
    { group: { key: 'guest-a', label: 'Guest A' }, holding: { ticker: 'TSLA', shares: 1, currentPrice: null, averagePrice: 100 } },
    { group: { key: 'guest-a', label: 'Guest A' }, holding: { ticker: 'AAPL', shares: 2, currentPrice: 50, averagePrice: 60 } },
    { group: { key: 'guest-a', label: 'Guest A' }, holding: { ticker: 'NVDA', shares: 2, currentPrice: 100, averagePrice: 50 } },
    { group: { key: 'guest-a', label: 'Guest A' }, holding: { ticker: 'MSFT', shares: 1, currentPrice: 70, averagePrice: null } },
    { group: { key: 'guest-b', label: 'Guest B' }, holding: { ticker: 'AMD', shares: 1, currentPrice: 20, averagePrice: 10 } }
  ];

  const options = {
    searchQuery: '',
    unpricedOnly: false,
    sortKey: 'ticker' as const,
    sortDirection: 'asc' as const,
    pricedMarketValueTotal: 390,
    unpricedHoldingCount: 1
  };

  it('searches tickers case-insensitively and preserves the existing assignment group', () => {
    const result = filterAndSortCashHoldingDisplayRows(rows, {
      ...options,
      searchQuery: ' aAp '
    });
    expect(result.map(({ group, holding }) => [group.key, holding.ticker])).toEqual([
      ['guest-a', 'AAPL']
    ]);
  });

  it('sorts market value in either direction while keeping unavailable values last', () => {
    const descending = filterAndSortCashHoldingDisplayRows(rows.slice(0, 4), {
      ...options,
      sortKey: 'marketValue',
      sortDirection: 'desc'
    });
    expect(descending.map(({ holding }) => holding.ticker)).toEqual(['NVDA', 'AAPL', 'MSFT', 'TSLA']);

    const ascending = filterAndSortCashHoldingDisplayRows(rows.slice(0, 4), {
      ...options,
      sortKey: 'marketValue',
      sortDirection: 'asc'
    });
    expect(ascending.map(({ holding }) => holding.ticker)).toEqual(['MSFT', 'AAPL', 'NVDA', 'TSLA']);
  });

  it('keeps unknown P&L at the end when sorting in either direction', () => {
    const descending = filterAndSortCashHoldingDisplayRows(rows.slice(0, 4), {
      ...options,
      sortKey: 'unrealizedPnl',
      sortDirection: 'desc'
    });
    expect(descending.map(({ holding }) => holding.ticker)).toEqual(['NVDA', 'AAPL', 'TSLA', 'MSFT']);

    const ascending = filterAndSortCashHoldingDisplayRows(rows.slice(0, 4), {
      ...options,
      sortKey: 'unrealizedPnl',
      sortDirection: 'asc'
    });
    expect(ascending.map(({ holding }) => holding.ticker)).toEqual(['AAPL', 'NVDA', 'TSLA', 'MSFT']);
  });

  it('sorts allocation only from the existing complete allocation metrics', () => {
    const pricedRows = [rows[1], rows[2], rows[3]];
    const descending = filterAndSortCashHoldingDisplayRows(pricedRows, {
      ...options,
      sortKey: 'allocation',
      sortDirection: 'desc',
      pricedMarketValueTotal: 370,
      unpricedHoldingCount: 0
    });
    expect(descending.map(({ holding }) => holding.ticker)).toEqual(['NVDA', 'AAPL', 'MSFT']);

    const ascending = filterAndSortCashHoldingDisplayRows(pricedRows, {
      ...options,
      sortKey: 'allocation',
      sortDirection: 'asc',
      pricedMarketValueTotal: 370,
      unpricedHoldingCount: 0
    });
    expect(ascending.map(({ holding }) => holding.ticker)).toEqual(['MSFT', 'AAPL', 'NVDA']);
  });

  it('filters only holdings without a usable market quote', () => {
    const result = filterAndSortCashHoldingDisplayRows(rows, {
      ...options,
      unpricedOnly: true
    });
    expect(result.map(({ holding }) => holding.ticker)).toEqual(['TSLA']);
  });

  it('sorts within groups and keeps group order stable', () => {
    const result = filterAndSortCashHoldingDisplayRows(rows, {
      ...options,
      sortKey: 'ticker',
      sortDirection: 'desc'
    });
    expect(result.map(({ group, holding }) => [group.key, holding.ticker])).toEqual([
      ['guest-a', 'TSLA'],
      ['guest-a', 'NVDA'],
      ['guest-a', 'MSFT'],
      ['guest-a', 'AAPL'],
      ['guest-b', 'AMD']
    ]);
  });

  it('uses filtered rows for pagination and resets the page when workbench criteria change', () => {
    expect(deskSource).toContain("useTablePagination('cash-holdings', filteredDisplayHoldingRows.length, 10)");
    expect(deskSource).toContain('sliceTablePage(\n      filteredDisplayHoldingRows,');
    expect(deskSource).toContain("translateText('Search holdings', getAppLanguage())");
    expect(deskSource).toContain('aria-pressed={unpricedOnly}');
    expect(deskSource).toContain('cashHoldingsPagination.setPage(1)');
    expect(deskSource).toContain("translateText('No holdings match the current search or filters.', getAppLanguage())");
  });
});


describe('device-persisted Balance disclosures', () => {
  it('stores the active purchase-lots section state but leaves allocation editor drafts transient', () => {
    const source = readCashCushionComponentSources();
    expect(source).toContain("useDeviceDisclosure('balance.active-tranches', true)");
    expect(source).toContain('aria-expanded={activeTranchesExpanded}');
    expect(source).toContain('const [allocationDrafts, setAllocationDrafts]');
  });
});


describe('Balance cross-device presentation', () => {
  const presentationSource = readCashCushionComponentSources();

  it('keeps desktop holdings table IDs and renders mobile cards with expandable details', () => {
    expect(presentationSource).toContain('id="cashStocksTable"');
    expect(presentationSource).toContain('id="cashStocksTableBody"');
    expect(presentationSource).toContain('id="cashStocksTableFooter"');
    expect(presentationSource).toContain('id="cashStocksMobileCards"');
    expect(presentationSource).toContain('class="md:hidden space-y-2"');
    expect(presentationSource).toContain('class="hidden md:block"');
    expect(presentationSource).toContain('<summary class="flex min-h-11 list-none cursor-pointer');
    expect(presentationSource).toContain("translateText('Quote sources and observation times'");
    expect(presentationSource).toContain("translateText('Analyst target unavailable'");
    expect(presentationSource).toContain('guestAnalystTargets[holding.ticker.trim().toUpperCase()]');
    expect(presentationSource).toContain("translateText('Analysts', getAppLanguage())");
    expect(presentationSource).toContain('hasUnpricedActiveTranche');
    expect(presentationSource).toContain('Day:');
    expect(presentationSource).toContain('tabular-nums');
  });

  it('anchors ticker columns and renders a priced-lot funding ratio', () => {
    expect(presentationSource).toContain('sticky left-0 z-20');
    expect(presentationSource).toContain('sticky left-0 z-10 bg-slate-950/95');
    expect(presentationSource).toContain('id="activeTranchesTable"');
    expect(presentationSource).toContain('cashPercent');
    expect(presentationSource).toContain('marginPercent');
    expect(presentationSource).toContain('role="img"');
  });
});

describe('Balance role and valuation clarity', () => {
  const presentationSource = readCashCushionComponentSources();

  it('avoids a duplicate assigned-holdings panel while keeping guest cards read-only', () => {
    expect(presentationSource).not.toContain('guest-assigned-holdings-readonly');
    expect(presentationSource).not.toContain("translateText('Assigned holdings', getAppLanguage())");
    expect(presentationSource).toContain('guestUserId ? (');
    expect(presentationSource).toContain('<CashCushionGuestStocks');
  });

  it('shows explicit priced and unpriced row counts beside the existing partial-value presentation', () => {
    const summary = readFileSync(new URL('../features/cashCushion/components/CashCushionHoldingsSummary.tsx', import.meta.url), 'utf8');
    expect(summary).toContain('data-testid="cash-holdings-quality"');
    expect(summary).toContain("translateText('Priced', getAppLanguage())");
    expect(summary).toContain("translateText('Unpriced', getAppLanguage())");
    expect(summary).toContain("(unpricedHoldingCount > 0 ? '≥' : '') + formatUSD(stocksTotal)");
    expect(summary).toContain(": '—'");
  });

  it('keeps guest financial values shrinkable and tabular on narrow cards', () => {
    const guest = readFileSync(new URL('../features/cashCushion/components/CashCushionGuestStocks.tsx', import.meta.url), 'utf8');
    expect(guest).toContain('grid min-w-0 grid-cols-1');
    expect(guest).toContain('guest-stock-card-enter min-w-0');
    expect(guest).toContain('break-words font-mono text-sm font-bold tabular-nums');
  });
});
