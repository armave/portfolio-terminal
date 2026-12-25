import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { getTablePaginationRange } from '../ui/useTablePagination';
import { areBrokerExecutionHistoriesEqual } from './ClosedHistoryDesk';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import { ClosedHistoryFilterBar } from './ClosedHistoryFilterBar';
import { ClosedHistorySummaryCards } from './ClosedHistorySummaryCards';

interface TestVNode {
  type: unknown;
  props: Record<string, unknown>;
}
function findTestVNode(value: unknown, predicate: (node: TestVNode) => boolean): TestVNode | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTestVNode(item, predicate);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object' && 'type' in value && 'props' in value) {
    const node = value as TestVNode;
    if (predicate(node)) return node;
    return findTestVNode(node.props.children, predicate);
  }
  return null;
}
function testVNodeText(value: unknown): string {
  if (value === null || value === undefined || typeof value === 'boolean') return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(testVNodeText).join('');
  if (value && typeof value === 'object' && 'props' in value) return testVNodeText((value as TestVNode).props.children);
  return '';
}


function readSource(): string {
  return [
    'ClosedHistoryDesk.tsx',
    'ClosedHistoryFilterBar.tsx',
    'ClosedHistorySummaryCards.tsx',
    'ClosedHistoryTradeCard.tsx',
    'ClosedHistoryTableRow.tsx',
    'ClosedHistoryComparisonDetails.tsx',
    'ClosedHistoryAllocationControls.tsx'
  ].map((file) => readFileSync(new URL('./' + file, import.meta.url), 'utf8')).join('\n').replace(/\r\n/g, '\n');
}

function readAppSource(): string {
  return readFileSync(new URL('../App.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

function readRuntimeSource(): string {
  return readFileSync(new URL('../bootstrap/portfolioApplicationRuntime.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

function readHistorySyncOperationSource(): string {
  return readFileSync(new URL('../application/history/adminClosedHistorySyncOperation.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

function readBrokerRuntimeSource(): string {
  return readFileSync(new URL('../services/portfolioBrokerDataRuntime.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

describe('Cloud-priority history reconciliation', () => {
  it('prefers cloud facts for duplicate execution and cashflow IDs while keeping fresh broker evidence last', () => {
    const operation = readHistorySyncOperationSource();
    const start = operation.indexOf('async function performAdminClosedHistorySync');
    const pipeline = operation.slice(start);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(pipeline.length).toBeGreaterThan(0);
    const startupLocal = pipeline.indexOf('mergeBrokerExecutionHistory(savedExecutions, currentExecutions)');
    const startupCloud = pipeline.indexOf('cloudExecutions', startupLocal);
    const finalLocal = pipeline.indexOf('mergeBrokerExecutionHistory(latestSavedExecutions, latestCurrentExecutions)');
    const finalCloud = pipeline.indexOf('cloudExecutions', finalLocal);
    expect(startupLocal).toBeGreaterThanOrEqual(0);
    expect(startupCloud).toBeGreaterThan(startupLocal);
    expect(finalLocal).toBeGreaterThan(startupLocal);
    expect(finalCloud).toBeGreaterThan(finalLocal);
    const localCashflows = pipeline.indexOf('mergeFreedomCashflowRows(savedCashflows, currentCashflows)');
    const cloudCashflows = pipeline.indexOf('cloudCashflows', localCashflows);
    const latestProviderCashflows = pipeline.indexOf('fetchedCashflows', cloudCashflows);
    expect(localCashflows).toBeGreaterThanOrEqual(0);
    expect(cloudCashflows).toBeGreaterThan(localCashflows);
    expect(latestProviderCashflows).toBeGreaterThan(cloudCashflows);
  });
});

describe('Trades USD amount formatting', () => {
  it('uses the shared currency formatter without adding duplicate dollar symbols', () => {
    const source = readSource();
    expect(source).toContain("{knownProfitCount === 0 ? '—' : (realizedNet >= 0 ? '+' : '−') + formatUSD(Math.abs(realizedNet))}");
    expect(source).toContain("{formatUSD(totalFees)}");
    expect(source).toContain("row.fees == null ? '—' : formatUSD(Number(row.fees))");
    expect(source).not.toContain("formatUSD(Number(row.fees ?? 0))");
    expect(source).toContain("formatUSD(Math.abs(profit))");
    expect(source).not.toContain('${formatUSD(');
    expect(source).not.toContain('"$" + formatUSD(');
  });
});


describe('Closed trade execution audit details', () => {
  it('shows the underlying sell fills, FIFO-matched buy executions and unknown-value treatment', () => {
    const source = readSource();
    const model = readFileSync(new URL('../features/trades/closedHistoryRows.ts', import.meta.url), 'utf8');
    const attribution = readFileSync(new URL('../domain/closedTradeAttribution.ts', import.meta.url), 'utf8');

    expect(source).toContain('const saleExecutions = row.saleExecutions ?? []');
    expect(source).toContain("translateText('Execution and FIFO details', getAppLanguage())");
    expect(source).toContain('execution.matchedLots.map');
    expect(source).toContain('execution.unmatchedQuantity');
    expect(source).toContain('formatClosedTradeMoney(execution.sellCommission, execution.sellCommissionCurrency)');
    expect(source).toContain("execution.allocatedBuyCommission === null ? '—'");
    expect(model).toContain('previous.saleExecutions = [...previous.saleExecutions, ...row.saleExecutions]');
    expect(attribution).toContain('matchedLots.push({');
    expect(attribution).toContain('sourceExecutionId: lot.id');
    expect(attribution).toContain('guestId: assignmentIsActive ? metadata?.guestId ?? null : null');
    expect(source).not.toContain('Number(execution.sellCommission ?? 0)');
  });
});

describe('Trades reconciliation audit review', () => {
  it('records reviewed findings through the audit-only PortfolioStore API', () => {
    const source = readSource();
    expect(source).toContain('onRecordReview={(section, findingId, findingType, subject, reason) =>');
    expect(source).toContain('isSessionCurrent() &&');
    expect(source).toContain('portfolioStore.recordReconciliationReview(section, findingId, findingType, subject, reason)');
  });
});

describe('Combined workspace reconciliation shortcut', () => {
  it('opens the existing reconciliation review only for the requesting account session generation', () => {
    const app = readAppSource();
    const source = readSource();
    expect(app).toContain('setReconciliationRequest((current) => ({');
    expect(app).toContain('sessionIdentity: accountSession?.identity ||');
    expect(app).toContain('sessionGeneration: accountSession?.generation ?? -1');
    expect(app).toContain('reconciliationRequest.sessionGeneration === accountSession?.generation');
    expect(source).toContain('reconciliationRequestId?: number');
    expect(source).toContain('if (!isActive || reconciliationRequestId <= 0) return;');
    expect(source).toContain("void import('./BrokerTransactionReconciliation')");
    expect(source).toContain("translateText('Reconcile broker activity', getAppLanguage())");
  });
});

describe('Trades cache-first rendering', () => {
  it('starts lazy rendering in the navigation render instead of waiting for a passive effect', () => {
    const app = readAppSource();
    expect(app).toContain("const shouldRenderClosedHistory = hasOpenedClosedHistory || activeDeskView === 'CLOSED_HISTORY';");
    expect(app).toContain('{permissions.canViewClosedHistory && shouldRenderClosedHistory');
    expect(app).toContain(': null}');
  });

  it('waits for workspace hydration and delegates cashflow writes to the shared owner', () => {
    const app = readAppSource();
    const source = readSource();
    expect(app).toContain("addUiEventListener('app:initial-workspace-sync-settled', handleWorkspaceSyncSettled);");
    expect(app).toContain('setWorkspaceSyncReady(false);');
    expect(app).toContain('isWorkspaceSyncReady={workspaceSyncReady}');
    expect(source).toContain('isWorkspaceSyncReady: boolean');
    expect(source).toContain('!cashflowHistoryReady');
    expect(source).toContain("requestClosedHistorySync('refresh')");
    expect(source).toContain("emitBrokerEvent('broker:request-closed-history-sync-and-wait'");
    expect(source).not.toContain('processCashflowRows');
    expect(source).not.toContain('pushCloudHistory');
  });

  it('subscribes only to state used by Trades and memoizes derived history rows', () => {
    const source = readSource();
    expect(source).toContain('usePortfolioSelector(selectTradesDeskPortfolioState, areTradesDeskPortfolioSelectionsEqual)');
    expect(source).not.toContain('usePortfolio()');
    expect(source).toContain('const trades = useMemo(');
    expect(source).toContain('buildClosedHistoryRows({');
    expect(source).toContain('summarizeClosedHistoryRows(filteredTrades)');
    const model = readFileSync(new URL('../features/trades/closedHistoryRows.ts', import.meta.url), 'utf8');
    expect(model).toContain('time - previousTime <= 60 * 60 * 1000');
    expect(model).toContain('deduplicateClosedHistoryRows(appTrades, brokerRows)');
    expect(model).toContain('deduplicateClosedHistoryRows(appTradesWithoutFillDuplicates, groupedBrokerRows)');
    expect(model).toContain('resolveClosedTradeAllocation(');
  });

  it('wires Trades workspace tabs to semantic content regions', () => {
    const source = readSource();
    const ledger = readFileSync(new URL('../components/CashActivityLedger.tsx', import.meta.url), 'utf8');
    expect(source).toContain('aria-controls="closedTradesHistory"');
    expect(source).toContain('aria-controls="cashActivityPanel"');
    expect(source).toContain('<section key={pagination.currentPage} id="closedTradesHistory"');
    expect(ledger).toContain('<section id="cashActivityPanel"');
    expect(source).toContain('<div id="cashActivityPanel" hidden aria-hidden="true" />');
    expect(source).toContain('<div id="closedTradesHistory" hidden aria-hidden="true" />');
    expect(source).toContain("translateText('days', getAppLanguage())");
  });

  it('binds the Trades desk to the active account session and remounts after an identity change', () => {
    const app = readAppSource();
    const source = readSource();
    expect(app).toContain('const accountSession = brokerSessionIdentityRef.current.capture()');
    expect(app).toContain('isSessionCurrent={isAccountSessionCurrent}');
    expect(app).toContain('key={`closed-history-${accountSession?.identity ?? \'none\'}-${accountSession?.generation ?? -1}`}');
    expect(source).toContain('isSessionCurrent = () => true');
    expect(source).toContain('requestClosedHistorySync');
    expect(source).toContain("emitBrokerEvent('broker:request-closed-history-sync-and-wait'");
    expect(source).toContain('isSessionCurrent()');
  });

  it('rejects stale account-session work at the shared orchestration boundary', () => {
    const source = readSource();
    const coordinator = readFileSync(new URL('../application/history/tradesHistorySyncRuntime.ts', import.meta.url), 'utf8');
    expect(readHistorySyncOperationSource()).toContain('dependencies.sessionGuard.isCurrent(session)');
    expect(readHistorySyncOperationSource()).toContain('if (!isCurrentSession()) return false;');
    expect(coordinator).toContain('dependencies.getSessionKey() === sessionKey');
    expect(coordinator).toContain("status: 'stale'");
    expect(source).toContain('if (!isSessionCurrent()) return;');
  });

  it('routes scheduled, manual, desk and new-fill history work through one owner', () => {
    const app = readRuntimeSource();
    const source = readSource();
    const coordinator = readFileSync(new URL('../application/history/tradesHistorySyncRuntime.ts', import.meta.url), 'utf8');

    expect(app).toContain('createTradesHistorySyncRuntime({');
    expect(app).toContain("syncHistory: () => currentAccountRole === 'admin' ? syncAdminClosedHistory('scheduler') : undefined");
    expect(app).toContain("syncClosedHistory: () => currentAccountRole === 'admin' ? syncAdminClosedHistory('manual') : Promise.resolve(false)");
    expect(app).toContain("addBrokerEventListener('broker:request-closed-history-sync-and-wait'");
    expect(source).toContain("emitBrokerEvent('broker:request-closed-history-sync-and-wait'");
    expect(source).toContain("requestClosedHistorySync('refresh')");
    expect(source).not.toContain('pullCloudHistory');
    expect(source).not.toContain('pushCloudHistory');
    expect(source).not.toContain('fetchCashflows');
    expect(coordinator).toContain('activeBySession');
    expect(coordinator).toContain('diagnostics.coalesced += 1');
    expect(coordinator).toContain('diagnostics.queued += 1');
  });

  it('memoizes fee-allocation input serialization and ignores position changes when broker executions are authoritative', () => {
    const source = readSource();
    const start = source.indexOf('const allocationInputKey = useMemo(');
    const end = source.indexOf('\n\n  useEffect(() => {', start);
    const memo = source.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(memo).toContain('createFreedomMarginFeeAllocationInputKey(');
    expect(memo).toContain('state.cashflows,');
    expect(memo).toContain('allocationBrokerExecutions,');
    expect(memo).toContain('state.closedTrades,');
    expect(memo).toContain('state.activeTrancheTypes,');
    expect(memo).toContain('state.activeTrancheMixes,');
    expect(memo).toContain('allocationBrokerExecutions.length > 0 ? null : state.positionsForAllocation');
  });

  it('ignores shared-sync completion after the requesting Trades effect is disposed', () => {
    const source = readSource();
    const start = source.indexOf('const requestClosedHistorySync');
    const end = source.indexOf('const retryCloudHistoryMigration', start);
    const effects = source.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(effects).toContain('let active = true;');
    expect(effects).toContain('if (active && isSessionCurrent()) reportClosedHistorySync(success);');
    expect(effects).toContain('if (!active || !isSessionCurrent()) return;');
    expect(effects).toContain('return () => { active = false; };');
    expect(source).toContain("emitBrokerEvent('broker:request-closed-history-sync-and-wait'");
    expect(source).not.toContain('processCashflowRows');
  });

  it('allows retrying a failed shared history refresh without remounting Trades', () => {
    const source = readSource();
    const retryStart = source.indexOf('const retryCashflowSync =');
    const retryEnd = source.indexOf('const retryCloudHistoryMigration =', retryStart);
    const retry = source.slice(retryStart, retryEnd);
    expect(retry).toContain('cashflowSyncStarted.current = true');
    expect(retry).toContain('runForegroundCashflowRefresh()');
    expect(retry).toContain('setCashflowSyncReady(false)');
    expect(source).toContain('onClick={retryCashflowSync}');
    expect(source).toContain("translateText('Retry cashflow sync')");
  });

  it('uses shared pagination and clamps the rendered Trades page after a shrinking refresh', () => {
    const source = readSource();
    expect(source).toContain("useTablePagination('closed-history', sortedTrades.length, 10)");
    expect(source).toContain('sliceTablePage(sortedTrades, pagination.currentPage, pagination.pageSize)');
    expect(source).toContain('<TablePagination');
    // A requested page beyond the shortened result is clamped before slicing.
    expect(getTablePaginationRange(78, 9, 10)).toEqual({
      pageCount: 8, page: 8, start: 71, end: 78
    });
  });

  it('preserves the last valid Mix quantity when a closed-trade input is blank or invalid', () => {
    const source = readSource();
    expect(source).toContain('resolveActiveTrancheMixInput(value, rowQuantity, row.cashQuantity)');
    expect(source).toContain('resolveActiveTrancheMixInput(value, rowQuantity, row.marginQuantity)');
    expect(source).not.toContain('Number(value) || 0');
  });

  it('hydrates saved executions synchronously before the first component effect', () => {
    const source = readSource();
    expect(source).toContain('function loadInitialBrokerExecutions(): FreedomExecutedTrade[]');
    expect(source).toContain('normalizeBrokerExecutions(loadSavedHistory().brokerExecutedTrades)');
    expect(source).toContain('createBrokerExecutionHistoryState(loadInitialBrokerExecutions(), [], true)');
  });

  it('keeps cached mount catch-up quiet and reserves the header refresh state for explicit user requests', () => {
    const source = readSource();
    const mountEffectStart = source.indexOf('    readCurrentTrades();');
    const mountEffectEnd = source.indexOf('  }, []);', mountEffectStart);
    const mountEffect = source.slice(mountEffectStart, mountEffectEnd);
    const retryStart = source.indexOf('  const retryBrokerTrades =');
    const retryEnd = source.indexOf('  useEffect(() => addBrokerEventListener', retryStart);
    const explicitRefresh = source.slice(retryStart, retryEnd);

    expect(mountEffect).toContain("emitBrokerEvent('broker:request-executed-trades', { priority: 'interactive' });");
    expect(mountEffect).not.toContain("dispatchBrokerExecutionHistory({ type: 'refresh' });");
    expect(explicitRefresh).toContain("dispatchBrokerExecutionHistory({ type: 'refresh', requestId });");
    expect(explicitRefresh).toContain("emitBrokerEvent('broker:request-executed-trades-and-wait'");
    expect(explicitRefresh).toContain('if (showCashActivity && cashflowHistoryReady)');
    expect(explicitRefresh).toContain('runForegroundCashflowRefresh(true)');
    expect(explicitRefresh).toContain('setCashflowSyncReady(false)');
    expect(source).toContain("dispatchBrokerExecutionHistory({ type: 'failure' });");
    expect(source).toContain("brokerExecutionHistory.status === 'refreshing'");
    expect(source).toContain("brokerExecutionHistory.status === 'stale'");
  });

  it('tracks explicit Cash Activity cashflow progress independently from TradeNet history', () => {
    const source = readSource();
    const foregroundRefresh = source.slice(
      source.indexOf('const runForegroundCashflowRefresh'),
      source.indexOf('// Initial Trades hydration')
    );
    const initialHydration = source.slice(
      source.indexOf('// Initial Trades hydration'),
      source.indexOf('// Allocation-input changes')
    );

    expect(source).toContain('const [cashflowRefreshPending, setCashflowRefreshPending] = useState(false);');
    expect(foregroundRefresh).toContain("requestClosedHistorySync('refresh', forceRefresh)");
    expect(foregroundRefresh).toContain('.catch(() => reportClosedHistorySync(false))');
    expect(foregroundRefresh).toContain('setCashflowRefreshPending(false)');
    expect(initialHydration).not.toContain('setCashflowRefreshPending(true)');
    expect(source).toContain('const showCashflowRefreshIndicator = useDelayedActivityVisibility(cashflowRefreshPending, {');
    expect(source).toContain("cashflowRefreshPending ? 'Refreshing'");
    expect(source).toContain('visible={showCashflowRefreshIndicator}');
    expect(source).toContain("translateText('Refreshing cashflows…', getAppLanguage())");
    expect(source).toContain('disabled={brokerTradesRefreshing || cashflowRefreshPending}');
  });

  it('exposes the Trades view selector as an accessible button group, not an incomplete tab widget', () => {
    const source = readSource();
    expect(source).toContain("role=\"group\" aria-label={translateText('Trades workspace views', getAppLanguage())}");
    expect(source).toContain('aria-pressed={!showCashActivity}');
    expect(source).toContain('aria-pressed={showCashActivity}');
    expect(source).not.toContain('role="tablist"');
    expect(source).not.toContain('role="tab"');
  });

  it('localizes the initial Trades loading state before and after the desk chunk loads', () => {
    const source = readSource();
    const app = readAppSource();
    expect(source).toContain("title={translateText('Preparing trades', getAppLanguage())}");
    expect(source).toContain("message={translateText('Restoring saved trade history and loading the latest Freedom activity…', getAppLanguage())}");
    expect(source).not.toContain('<DeskLoading title="Preparing trades"');
    expect(app).toContain("title={translateText('Preparing trades', getAppLanguage())}");
    expect(app).toContain("message={translateText('Restoring saved trades and broker activity…', getAppLanguage())");
  });

  it('does not replace existing broker history with an incremental page and keeps a full cashflow baseline', () => {
    const source = readSource();
    const operation = readHistorySyncOperationSource();
    expect(source).toContain('...savedFeeRows, ...stored, ...brokerTrades');
    expect(operation).toContain('dependencies.hasFreedomCashflowHistoryBaseline(accountId)');
    expect(operation).toContain('const latestCashflowDate = hasCashflowBaseline && !forceRefresh');
    expect(operation).toContain('shouldFetchCashflows');
    expect(operation).toContain('dependencies.markFreedomCashflowHistoryBaseline(accountId)');
    expect(operation).toContain('dependencies.markFreedomCashflowTradeCheckpoint(accountId, latestTradeCheckpoint)');
  });

  it('performs a one-time full trades backfill before trusting a cached date cursor', () => {
    const source = readBrokerRuntimeSource();
    expect(source).toContain('hasHistoryBaseline(accountId)');
    expect(source).toContain('const fromDate = hasCompleteBaseline');
    expect(source).toContain('mergeBrokerExecutionHistory(');
    expect(source).toContain('persistedCount >= mergedTrades.length');
    expect(source).toContain('markHistoryBaseline(accountId)');
  });

  it('passes app-owned legacy closed sales to the read-only broker matcher', () => {
    const source = readFileSync(new URL('./BrokerTransactionReconciliation.tsx', import.meta.url), 'utf8');
    expect(source).toContain('legacyClosedTrades={state.closedTrades || []}');
  });

  it('rolls back a failed portfolio snapshot before any cloud-history write', () => {
    const operation = readHistorySyncOperationSource();
    const start = operation.indexOf('async function performAdminClosedHistorySync');
    const pipeline = operation.slice(start);
    const localSaveFailure = pipeline.indexOf('if (!persisted) {');
    const cloudHistoryWrite = pipeline.indexOf('const pushed = await dependencies.pushCloudHistory');

    expect(start).toBeGreaterThanOrEqual(0);
    expect(localSaveFailure).toBeGreaterThanOrEqual(0);
    expect(cloudHistoryWrite).toBeGreaterThan(localSaveFailure);
    expect(pipeline.slice(localSaveFailure, cloudHistoryWrite)).toContain('dependencies.store.restoreInMemorySnapshot(previousState)');
    expect(pipeline).toContain('if (!pushed) {');
    expect(pipeline).not.toContain('force: true');
    expect(pipeline).toContain('isCurrentSession');
    expect(pipeline).toContain('dependencies.pushCloudHistory(mergedHistory, undefined, undefined, {');
  });

  it('advances the cashflow checkpoint only to the trade set included in the fetch window', () => {
    const operation = readHistorySyncOperationSource();
    expect(operation).toContain('getLatestClosedTradeDate(executionsWithFees, currentAtStart.closedTrades || [])');
    expect(operation).toContain('const latestTradeCheckpoint = getLatestClosedTradeCheckpoint(');
    expect(operation).toContain('dependencies.brokerAdapter.fetchCashflows(latestCashflowDate)');
    expect(operation).toContain('dependencies.markFreedomCashflowTradeCheckpoint(accountId, latestTradeCheckpoint)');
  });

  it('refreshes cashflows only for a baseline, a changed fill checkpoint, or an explicit force request', () => {
    const source = readSource();
    const operation = readHistorySyncOperationSource();
    expect(source).toContain('!cashflowHistoryReady');
    expect(source).toContain('brokerTradesRefreshing');
    expect(source).toContain("requestClosedHistorySync('refresh')");
    expect(operation).toContain('latestTradeCheckpoint !== previousTradeCheckpoint');
    expect(operation).toContain('forceRefresh ||');
    expect(operation).toContain('!hasCashflowBaseline');
    expect(operation).toContain('dependencies.brokerAdapter.fetchCashflows(latestCashflowDate)');
  });

  it('waits only when there is no cached broker or app-owned trade data', () => {
    const source = readSource();
    expect(source).toContain('brokerTradesLoading && brokerTrades.length === 0 && appTrades.length === 0');
    expect(source).not.toContain('if (brokerTradesLoading || !cashflowHistoryReady');
    expect(source).toContain("emitBrokerEvent('broker:request-executed-trades', { priority: 'interactive' });");
    expect(source).toContain('const showBrokerRefreshIndicator = useDelayedActivityVisibility(brokerTradesRefreshing, {');
    expect(source).toContain('showDelayMs: WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS');
    expect(source).toContain('<OperationActivityIndicator');
    expect(source).toContain('visible={showBrokerRefreshIndicator}');
    expect(source).toContain('Refreshing TradeNet execution history…');
    expect(source).not.toContain('backgroundSyncPending');
    expect(source).not.toContain('Updating saved trade calculations in the background…');
    expect(source).toContain('createFreedomMarginFeeAllocationInputKey(');
    expect(source).toContain('const allocationInputKey =');
    const allocationEffect = source.slice(
      source.indexOf('const requestClosedHistorySync'),
      source.indexOf('const retryCloudHistoryMigration')
    );
    expect(source).toContain('}, [isActive, isWorkspaceSyncReady, cashflowHistoryReady, cashflowSyncReady, brokerTradesLoading, allocationInputKey]);');
    expect(allocationEffect).toContain("requestClosedHistorySync('recalculate')");
    expect(source).not.toContain('<svg viewBox="0 0 16 16"');
    expect(source).not.toContain('strokeDasharray="24 14"');
    expect(source).not.toContain('backgroundSyncPending && trades.length > 0');
    expect(source).not.toContain('Refreshing TradeNet history…</p>');
  });
});


describe('Cash Activity view context', () => {
  it('retains filter and pagination state in the account/session-owned Trades desk', () => {
    const source = readSource();
    const app = readAppSource();
    const stateStart = source.indexOf('const [cashActivityViewState, setCashActivityViewState]');
    const stateEnd = source.indexOf('const [BrokerReconciliationView', stateStart);
    const owner = source.slice(stateStart, stateEnd);

    expect(stateStart).toBeGreaterThanOrEqual(0);
    expect(owner).toContain('createInitialCashActivityLedgerViewState()');
    expect(owner).toContain('setCashActivityViewState(current => ({ ...current, ...patch }))');
    expect(source).toContain('viewState={cashActivityViewState}');
    expect(source).toContain('onViewStateChange={updateCashActivityViewState}');
    expect(app).toContain('key={`closed-history-');
    expect(app).toContain('accountSession?.generation');
  });
});

describe('Closed history allocation quantity safety', () => {
  it('does not expose funding edits when a legacy trade quantity is unknown', () => {
    const source = readSource();
    const start = source.indexOf('export function ClosedHistoryAllocationControls(');
    const controls = source.slice(start);
    const quantityGuard = controls.indexOf('if (!hasKnownQuantity)');
    const persistAction = controls.indexOf('onSaveAllocation(');

    expect(start).toBeGreaterThanOrEqual(0);
    expect(quantityGuard).toBeGreaterThanOrEqual(0);
    expect(persistAction).toBeGreaterThan(quantityGuard);
    expect(controls).toContain('Funding allocation cannot be changed because the trade quantity is unknown.');
    expect(controls).not.toContain('Math.max(0, Number(trade.shares) || 0)');
    expect(source).toContain("if (!isSessionCurrent()) return;");
    expect(source).toContain("emitBrokerEvent('broker:set-closed-trade-allocation'");
  });
});

describe('page-aware Trades loading', () => {
  it('pauses external data subscriptions and automatic reconciliation while inactive', () => {
    const source = readSource();
    expect(source).toContain('isActive = true');
    expect(source).toContain('if (!isActive) return;');
    expect(source).toContain('if (!isActive || !isWorkspaceSyncReady');
    expect(source).toContain("requestPageData('CLOSED_HISTORY', 'section', 'cash-activity')");
    expect(source).toContain("requestPageData('CLOSED_HISTORY', 'section', 'broker-reconciliation')");
  });
});

describe('Trades history UX', () => {
  it('filters before pagination and scopes the summary to the visible filter set', () => {
    const source = readSource();
    expect(source).toContain('filterClosedHistoryRows(trades, {');
    expect(source).toContain("useTablePagination('closed-history', sortedTrades.length, 10)");
    expect(source).toContain('sliceTablePage(sortedTrades, pagination.currentPage, pagination.pageSize)');
    expect(source).toContain('summarizeClosedHistoryRows(filteredTrades)');
    expect(source).toContain('Summary reflects current filters');
    expect(source).toContain('knownProfitCount === 0 ?');
  });

  it('keeps mobile cards and adds a dense desktop comparison table', () => {
    const source = readSource();
    expect(source).toContain('id="closedTradesHistory" class="closed-history-page-transition grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3"');
    expect(source).toContain("historyDisplayMode === 'table' ? 'lg:hidden' : ''");
    expect(source).toContain('hidden max-h-[70vh] overflow-auto');
    expect(source).toContain('sticky top-0 z-20 bg-slate-900');
    expect(source).toContain("translateText('Ticker'");
    expect(source).toContain("translateText('Exit date'");
    expect(source).toContain("translateText('Fees & commissions'");
    expect(source).toContain("h('table'");
    expect(source).toContain('h(ClosedHistoryComparisonDetails, { saleExecutions })');
    expect(source).not.toContain('<table');
    expect(source).toContain("aria-pressed={historyDisplayMode === 'cards'}");
    expect(source).toContain("aria-pressed={historyDisplayMode === 'table'}");
    expect(source).toContain('border-l-emerald-500/80');
    expect(source).toContain('border-l-rose-500/80');
    expect(source).toContain('border-l-slate-700');
    expect(source.match(/<ClosedHistoryAllocationControls/g)?.length).toBe(1);
    expect(source).toContain('Funding and guest allocation');
    expect(source).toContain("translateText('Avg. entry'");
    expect(source).toContain("translateText('Avg. exit'");
    expect(source).toContain("translateText('Gross P&L'");
    expect(source).toContain('controlsId="closedTradesHistory"');
    expect(source).toContain('compact');
  });

  it('keeps the authenticated browser journey aligned with the responsive card list', () => {
    const browserSource = readFileSync(new URL('../../scripts/browser-smoke-operations.mjs', import.meta.url), 'utf8');
    expect(browserSource).toContain("#closedTradesHistory article");
    expect(browserSource).not.toContain("#closedTradesTableBody");
  });

  it('removes provenance from filters while preserving it on each trade entry', () => {
    const source = readSource();
    expect(source).not.toContain('sourceFilter');
    expect(source).not.toContain('ClosedHistorySourceFilter');
    expect(source).not.toContain('closedHistorySource');
    expect(source).toContain("row.source === 'tradenet'");
    expect(source).toContain('const sourceLabel = row.source ===');
  });

  it('delays only the broker refresh indicator instead of combining unrelated background tasks', () => {
    const source = readSource();
    expect(source).toContain('useDelayedActivityVisibility(brokerTradesRefreshing, {');
    expect(source).toContain('showDelayMs: WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS');
    expect(source).not.toContain('backgroundSyncPending');
  });
});

describe('Trades subscription isolation', () => {
  it('keeps hidden reconciliation state out of the main Trades subscription', () => {
    const source = readSource();
    const reconciliation = readFileSync(new URL('./BrokerTransactionReconciliation.tsx', import.meta.url), 'utf8');
    const selectors = readFileSync(new URL('../features/trades/tradesDeskStateSelectors.ts', import.meta.url), 'utf8');

    expect(source).toContain('module.BrokerTransactionReconciliationPanel');
    expect(source).not.toContain('state.cashCushion');
    expect(source).not.toContain('state.brokerAccountInfo');
    expect(source).not.toContain('state.transactionEvents');
    expect(reconciliation).toContain('usePortfolioSelector(');
    expect(reconciliation).toContain('selectBrokerReconciliationPortfolioState');
    expect(selectors).toContain('positionsForAllocation: state.positions');
    expect(selectors).toContain('brokerExecutionsAreAuthoritative');
  });
});

describe('Trades broker quote reconciliation wiring', () => {
  it('passes current app quote provenance and broker snapshot metadata to the read-only review', () => {
    const source = readFileSync(new URL('./BrokerTransactionReconciliation.tsx', import.meta.url), 'utf8');
    const selectors = readFileSync(new URL('../features/trades/tradesDeskStateSelectors.ts', import.meta.url), 'utf8');
    expect(source).toContain('const state = usePortfolioSelector(');
    expect(source).toContain('const positions = state.positions || {};');
    expect(selectors).toContain('positions: state.positions');
    expect(source).toContain('state.cashCushion?.holdings');
    expect(source).toContain('state.brokerAccountInfo');
    expect(source).toContain('const appQuotes = [');
    expect(source).toContain('price: holding.currentPrice,');
    expect(source).not.toContain('price: holding.currentPrice ?? holding.price,');
    expect(source).toContain('const brokerQuoteSnapshot = state.brokerAccountInfo ? {');
    expect(source).toContain('quality: state.brokerAccountInfo.quality ?? state.brokerAccountInfo.snapshotQuality');
  });
});

import {
  buildClosedHistoryRows,
  filterClosedHistoryRows,
  summarizeClosedHistoryRows
} from '../features/trades/closedHistoryRows';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import type { BrokerExecutionMetrics } from '../domain/brokerExecutionMetrics';
import type { ClosedTradeAttribution } from '../domain/closedTradeAttribution';

const createSellExecution = (
  id: string,
  quantity: number,
  price: number,
  executedAt: string,
  overrides: Partial<FreedomExecutedTrade> = {}
): FreedomExecutedTrade => ({
  id,
  ticker: 'AAPL',
  side: 'sell',
  quantity,
  price,
  currency: 'USD',
  executedAt,
  tradeValue: quantity * price,
  profit: 20,
  marginFee: 1,
  commission: 1,
  commissionCurrency: 'USD',
  raw: {},
  ...overrides
});

describe('closed history row model', () => {
  it('groups adjacent same-ticker sells within one hour and preserves weighted metrics', () => {
    const first = createSellExecution('sell-1', 2, 100, '2026-11-10T10:00:00.000Z', { profit: 20 });
    const second = createSellExecution('sell-2', 3, 110, '2026-11-10T11:00:00.000Z', { profit: 30 });
    const metrics = new Map<FreedomExecutedTrade, BrokerExecutionMetrics>([
      [first, { buyCommission: 0.5, holdingDays: 10 }],
      [second, { buyCommission: 0.5, holdingDays: 20 }]
    ]);
    const attributions = new Map<FreedomExecutedTrade, ClosedTradeAttribution>([
      [first, {
        fundingType: 'cash', cashQuantity: 2, marginQuantity: 0,
        guestAllocations: [], guestMetrics: {}, matchedLots: [], averagePrice: 80,
        purchasedAt: Date.parse('2026-10-01T10:00:00.000Z'), unmatchedQuantity: 0
      }],
      [second, {
        fundingType: 'cash', cashQuantity: 3, marginQuantity: 0,
        guestAllocations: [], guestMetrics: {}, matchedLots: [], averagePrice: 90,
        purchasedAt: Date.parse('2026-10-02T10:00:00.000Z'), unmatchedQuantity: 0
      }]
    ]);
    const rows = buildClosedHistoryRows({
      brokerTrades: [first, second],
      brokerTradeMetrics: metrics,
      trancheAttributions: attributions,
      appTrades: [],
      closedTradeAllocations: {
        'broker:sell-1': { fundingType: 'cash', cashQuantity: 5, marginQuantity: 0 }
      }
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: 'tradenet',
      allocationType: 'cash',
      cashQuantity: 5,
      marginQuantity: 0,
      commissionsComplete: true,
      fees: 2,
      commissions: 3,
      feesTotal: 5,
      profit: 45,
      grossProfit: 50,
      entryPrice: 86,
      exitPrice: 106,
      priceCurrency: 'USD',
      allocationKey: 'broker:sell-1'
    });
    expect(rows[0].trade).toMatchObject({
      id: 'sell-1+sell-2',
      ticker: 'AAPL',
      shares: 5,
      price: 106,
      exitDate: '2026-11-10T11:00:00.000Z',
      holdingDays: 16
    });
  });

  it('exposes stored app entry, exit and gross values without deriving missing values', () => {
    const rows = buildClosedHistoryRows({
      brokerTrades: [],
      brokerTradeMetrics: new Map(),
      trancheAttributions: new Map(),
      appTrades: [{
        trade: {
          id: 'app-sale', ticker: 'MSFT', shares: 4,
          avgBuyPrice: 100, sellPrice: 115, grossProfit: 60,
          exitDate: '2026-11-10T10:00:00.000Z', currency: 'USD'
        },
        source: 'app',
        allocationType: 'unclassified' as const,
        guestAllocations: []
      }]
    });

    expect(rows[0]).toMatchObject({
      source: 'app',
      entryPrice: 100,
      exitPrice: 115,
      grossProfit: 60,
      priceCurrency: 'USD'
    });
  });

  it('keeps a known FIFO entry price when the execution exit price is unavailable', () => {
    const sell = createSellExecution('sell-without-price', 2, 100, '2026-11-10T10:00:00.000Z', {
      price: null,
      tradeValue: 0,
      profit: null
    });
    const rows = buildClosedHistoryRows({
      brokerTrades: [sell],
      brokerTradeMetrics: new Map(),
      trancheAttributions: new Map([[sell, {
        fundingType: 'cash',
        cashQuantity: 2,
        marginQuantity: 0,
        guestAllocations: [],
        guestMetrics: {},
        matchedLots: [],
        averagePrice: 80,
        purchasedAt: Date.parse('2026-10-01T10:00:00.000Z'),
        unmatchedQuantity: 0
      }]]),
      appTrades: []
    });

    expect(rows[0]).toMatchObject({
      entryPrice: 80,
      exitPrice: null,
      grossProfit: null
    });
  });

  it('starts a new row when the gap from the previous same-ticker sell exceeds one hour', () => {
    const first = createSellExecution('sell-1', 2, 100, '2026-11-10T10:00:00.000Z');
    const second = createSellExecution('sell-2', 3, 110, '2026-11-10T11:00:00.001Z');
    const rows = buildClosedHistoryRows({
      brokerTrades: [first, second],
      brokerTradeMetrics: new Map(),
      trancheAttributions: new Map(),
      appTrades: []
    });

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.trade.id)).toEqual(['sell-2', 'sell-1']);
  });

  it('prefers a broker row when it duplicates an app-owned sale while retaining other app trades', () => {
    const broker = createSellExecution('broker-sale', 5, 100, '2026-11-10T10:00:00.000Z');
    const appTrades = [
      {
        trade: { id: 'duplicate-app', ticker: 'AAPL', shares: 5, exitDate: '2026-11-10T10:30:00.000Z', sellPrice: 100 },
        allocationKey: 'app:duplicate-app',
        allocationType: 'unclassified' as const,
        guestAllocations: [],
        profit: 50
      },
      {
        trade: { id: 'other-app', ticker: 'MSFT', shares: 2, exitDate: '2026-11-09T10:00:00.000Z' },
        allocationKey: 'app:other-app',
        allocationType: 'unclassified' as const,
        guestAllocations: [],
        profit: 10
      }
    ];
    const rows = buildClosedHistoryRows({
      brokerTrades: [broker],
      brokerTradeMetrics: new Map([[broker, { buyCommission: 0.5, holdingDays: 3 }]]),
      trancheAttributions: new Map(),
      appTrades
    });

    expect(rows.map((row) => row.trade.id)).toEqual(['broker-sale', 'other-app']);
    expect(rows[0].source).toBe('tradenet');
  });
});

describe('closed history filters', () => {
  const now = Date.UTC(2026, 10, 21, 12, 0, 0);
  const rows = [
    { trade: { ticker: 'AAPL', exitDate: '2026-11-20T12:00:00.000Z' }, source: 'tradenet', profit: 25, allocationType: 'cash' },
    { trade: { ticker: 'MSFT', exitDate: '2026-10-15T12:00:00.000Z' }, source: 'app', profit: -8, allocationType: 'margin' },
    { trade: { ticker: 'TSLA', exitDate: '2026-11-19T12:00:00.000Z' }, source: 'tradenet', profit: 6, profitIsUpperBound: true, allocationType: 'mix' },
    { trade: { ticker: 'NVDA', exitDate: '2026-01-01T12:00:00.000Z' }, source: 'app', profit: 0, allocationType: 'unclassified' },
    { trade: { ticker: 'ORCL' }, source: 'app', profit: null, allocationType: 'unclassified' }
  ];
  const filters = {
    query: '',
    dateRange: 'all' as const,
    performance: 'all' as const,
    funding: 'all' as const,
  };

  it('searches ticker case-insensitively and combines funding filters', () => {
    expect(filterClosedHistoryRows(rows, { ...filters, query: 'aAp' }, now).map((row) => row.trade.ticker))
      .toEqual(['AAPL']);
    expect(filterClosedHistoryRows(rows, { ...filters, funding: 'mix' }, now).map((row) => row.trade.ticker))
      .toEqual(['TSLA']);
  });

  it('classifies only exact known P&L as profitable, losing or breakeven', () => {
    expect(filterClosedHistoryRows(rows, { ...filters, performance: 'profitable' }, now).map((row) => row.trade.ticker))
      .toEqual(['AAPL']);
    expect(filterClosedHistoryRows(rows, { ...filters, performance: 'losing' }, now).map((row) => row.trade.ticker))
      .toEqual(['MSFT']);
    expect(filterClosedHistoryRows(rows, { ...filters, performance: 'breakeven' }, now).map((row) => row.trade.ticker))
      .toEqual(['NVDA']);
    expect(filterClosedHistoryRows(rows, { ...filters, performance: 'unknown' }, now).map((row) => row.trade.ticker))
      .toEqual(['TSLA', 'ORCL']);
  });

  it('filters rolling windows and current year without admitting unknown or future dates', () => {
    expect(filterClosedHistoryRows(rows, { ...filters, dateRange: '7d' }, now).map((row) => row.trade.ticker))
      .toEqual(['AAPL', 'TSLA']);
    expect(filterClosedHistoryRows(rows, { ...filters, dateRange: 'year' }, now).map((row) => row.trade.ticker))
      .toEqual(['AAPL', 'MSFT', 'TSLA', 'NVDA']);
  });

  it('keeps all sources in the same result set because provenance is not a filter', () => {
    expect(filterClosedHistoryRows(rows, filters, now).map((row) => row.trade.ticker))
      .toEqual(['AAPL', 'MSFT', 'TSLA', 'NVDA', 'ORCL']);
  });

  it('does not mutate or rewrite the source rows', () => {
    const filtered = filterClosedHistoryRows(rows, { ...filters, performance: 'unknown' }, now);
    expect(filtered[0]).toBe(rows[2]);
    expect(rows[2].profit).toBe(6);
    expect(rows[2].profitIsUpperBound).toBe(true);
  });
});

describe('closed history summary model', () => {
  it('keeps unknown profits out of win-rate denominators and aggregates fees', () => {
    expect(summarizeClosedHistoryRows([
      { profit: 10, feesTotal: 2, commissionsComplete: true, trade: { holdingDays: 2 } },
      { profit: null, fees: 3, commissions: 1, commissionsComplete: false, trade: { holdingDays: null } },
      { profit: -5, feesTotal: 4, commissionsComplete: true, trade: { daysHeld: 4 } }
    ])).toEqual({
      realizedNet: 5,
      totalFees: 10,
      hasIncompleteCommissions: true,
      hasUnknownProfit: true,
      knownProfitCount: 2,
      winningTrades: 1,
      averageHoldingDays: 3,
      winRate: 50
    });
  });

  it('returns safe empty-history defaults', () => {
    expect(summarizeClosedHistoryRows([])).toEqual({
      realizedNet: 0,
      totalFees: 0,
      hasIncompleteCommissions: false,
      hasUnknownProfit: false,
      knownProfitCount: 0,
      winningTrades: 0,
      averageHoldingDays: null,
      winRate: 0
    });
  });
});


describe('Trades lot and closed-history parity wiring', () => {
  it('passes canonical position lots, cash-holding lots and closed history to the read-only parity report', () => {
    const source = readFileSync(new URL('./BrokerTransactionReconciliation.tsx', import.meta.url), 'utf8');
    expect(source).toContain('legacyClosedTrades={state.closedTrades || []}');
    expect(source).toContain('positions={positions}');
    expect(source).toContain('cashHoldings={cashHoldings}');
  });
});


describe('Trades freshness, sorting and transparency UX', () => {
  it('shows provider-confirmed freshness and uses a waitable provider catch-up action', () => {
    const source = readSource();
    expect(source).toContain('getLastExecutedTradesRefreshAt(`admin:${accountId}`)');
    expect(source).toContain('broker:executed-trades-refresh-complete');
    expect(source).toContain('broker:request-executed-trades-and-wait');
    expect(source).toContain("translateText('Refresh history'");
    expect(source).toContain("translateText('Last REST history refresh'");
    expect(source).toContain("translateText('Cashflow reconciliation'");
  });
  it('adds sorting without changing filter-scoped summary calculations', () => {
    const source = readSource();
    expect(source).toContain("useState<ClosedHistorySortOrder>('newest')");
    expect(source).toContain('sortClosedHistoryRows(filteredTrades, sortOrder)');
    expect(source).toContain('summarizeClosedHistoryRows(filteredTrades)');
    expect(source).toContain('id="closedHistorySort"');
  });
  it('keeps search visible and collapses only the four non-search controls below sm', () => {
    const source = readSource();
    expect(source).toContain('id="closedHistorySearch"');
    expect(source).toContain('aria-expanded={filtersExpanded}');
    expect(source).toContain('aria-controls="closedHistoryFilterControls"');
    expect(source).toContain('id="closedHistoryFilterControls"');
    expect(source).toContain('id="closedHistoryDateRange"');
    expect(source).toContain('id="closedHistoryPerformance"');
    expect(source).toContain('id="closedHistoryFunding"');
    expect(source).toContain('id="closedHistorySort"');
    expect(source).toContain('activeNonDefaultTradeFilterCount');
    expect(source).toContain("sortOrder !== 'newest'");
    expect(source).toContain("window.matchMedia('(min-width: 640px)').matches");
    expect(source).toContain('activeTradeFilters.map((filter) =>');
    expect(source).toContain("translateText('Remove filter', getAppLanguage())");
    expect(source).toContain("translateText('Clear all', getAppLanguage())");
    expect(source).toContain("remove: () => { setTradeSearchQuery(''); pagination.setPage(1); }");
    expect(source).toContain("remove: () => { setDateRange('all'); pagination.setPage(1); }");
    expect(source).toContain("remove: () => { setPerformanceFilter('all'); pagination.setPage(1); }");
    expect(source).toContain("remove: () => { setFundingFilter('all'); pagination.setPage(1); }");
    expect(source).toContain("remove: () => { setSortOrder('newest'); pagination.setPage(1); }");
    expect(source).toContain("setSortOrder('newest')");
  });
  it('explains incomplete net P&L and lower-bound cost totals', () => {
    const source = readSource();
    expect(source).toContain('Unknown or incomplete trade results are excluded from the net P&L total and win rate.');
    expect(source).toContain('Known fees and commissions are a lower bound; missing fee or commission inputs may increase actual costs.');
    expect(source).toContain('Upper bound: some fee or commission inputs are missing; actual net P&L may be lower.');
    expect(source).toContain('Net P&L unavailable because required trade or cost-basis data is incomplete.');
  });
});

describe('Closed Trades removable filters', () => {
  it('makes every active search/filter/sort chip removable without clearing other controls', () => {
    const source = readSource();
    expect(source).toContain('const activeTradeFilters: Array<{ key: string; label: string; remove: () => void }> = [];');
    expect(source).toContain("key: 'search'");
    expect(source).toContain("key: 'date'");
    expect(source).toContain("key: 'performance'");
    expect(source).toContain("key: 'funding'");
    expect(source).toContain("key: 'sort'");
    expect(source).toContain('onClick={filter.remove}');
    expect(source).toContain('const activeNonDefaultTradeFilterCount = activeTradeFilters.length;');
    expect(source).toContain('onClick={clearTradeFilters}');
  });

  it('keeps the Clear all filter action at the 44px touch-target minimum', () => {
    expect(readSource()).toContain('onClick={clearTradeFilters} class="min-h-11 rounded border border-slate-700');
  });
});

describe('device-persisted Trades disclosures', () => {
  it('remembers the responsive filter-panel choice in the active device scope', () => {
    const source = readSource();
    expect(source).toContain("useDeviceDisclosure('trades.filters', defaultFiltersExpanded)");
    expect(source).toContain('aria-expanded={filtersExpanded}');
    expect(source).toContain('aria-controls="closedHistoryFilterControls"');
  });
});


describe('closed-history trade typing', () => {
  it('uses explicit trade and row contracts without unsafe any casts', () => {
    const source = readSource();
    const model = readFileSync(new URL('../features/trades/closedHistoryRows.ts', import.meta.url), 'utf8');

    expect(model).toContain('export interface ClosedHistoryTradeLike');
    expect(model).toContain('export interface ClosedTradeRecord');
    expect(model).not.toContain('as any');
    expect(source).not.toContain('as any');
    expect(source).toContain('const trade = row.trade;');
  });
});

describe('compact mobile closed-trade filters', () => {
  it('keeps search, active count and removable filters visible while grouping controls into two mobile columns', () => {
    const source = readSource();
    expect(source).toContain('id="closedHistorySearch"');
    expect(source).toContain('aria-expanded={filtersExpanded}');
    expect(source).toContain('activeNonDefaultTradeFilterCount');
    expect(source).toContain('grid grid-cols-2 gap-2 sm:col-span-4 sm:grid-cols-4');
    expect(source).toContain("role=\"group\" aria-label={translateText('Active filters', getAppLanguage())}");
    expect(source).toContain('onClick={clearTradeFilters}');
    expect(source).toContain('pagination.setPage(1)');
    expect(source).toContain('min-h-11 w-full rounded border');
  });
});

describe('extracted Closed History presentation components', () => {
  it('renders the filter bar as controlled UI and forwards search input', () => {
    const searchChanged = vi.fn();
    const tree = ClosedHistoryFilterBar({
      tradeSearchInputRef: { current: null },
      tradeSearchQuery: '',
      setTradeSearchQuery: searchChanged,
      pagination: { setPage: vi.fn() },
      dateRange: 'all',
      setDateRange: vi.fn(),
      performanceFilter: 'all',
      setPerformanceFilter: vi.fn(),
      fundingFilter: 'all',
      setFundingFilter: vi.fn(),
      sortOrder: 'newest',
      setSortOrder: vi.fn(),
      filtersExpanded: true,
      setFiltersExpanded: vi.fn(),
      activeNonDefaultTradeFilterCount: 0,
      filteredTradeCount: 0,
      totalTradeCount: 0,
      hasActiveTradeFilters: false,
      clearTradeFilters: vi.fn(),
      activeTradeFilters: []
    });
    const searchInput = findTestVNode(tree, node => node.type === 'input' && node.props.id === 'closedHistorySearch');
    expect(searchInput).not.toBeNull();
    const onInput = searchInput?.props.onInput;
    expect(typeof onInput).toBe('function');
    if (typeof onInput !== 'function') throw new Error('Missing controlled search input handler');
    (onInput as (event: { currentTarget: { value: string } }) => void)({ currentTarget: { value: 'AAPL' } });
    expect(searchChanged).toHaveBeenCalledWith('AAPL');
    expect(testVNodeText(tree)).toContain('Search ticker');
  });

  it('keeps unknown profits excluded from the displayed win-rate denominator', () => {
    const tree = ClosedHistorySummaryCards({
      hasUnknownProfit: true,
      realizedNet: 125,
      knownProfitCount: 2,
      winningTrades: 1,
      winRate: 50,
      hasIncompleteCommissions: true,
      totalFees: 8,
      averageHoldingDays: null
    });
    const text = testVNodeText(tree);
    expect(text).toContain('Known net P&L');
    expect(text).toContain('50.0%');
    expect(text).toContain('Fees & commissions');
    expect(text).toContain('≥$8.00');
  });
});


describe('broker execution history structural equality', () => {
  const execution: FreedomExecutedTrade = {
    id: 'fill-1',
    orderId: 'order-1',
    ticker: 'AAPL',
    side: 'BUY',
    quantity: 10,
    price: 100,
    currency: 'USD',
    executedAt: '2026-12-24T15:00:00Z',
    tradeValue: 1_000,
    profit: 0,
    marginFee: 0,
    commission: 1,
    commissionCurrency: 'USD',
    raw: { q: '10', p: '100', oper: 'BUY', date: '2026-12-24T15:00:00Z' }
  };

  it('compares normalized execution facts and calculation-relevant raw aliases', () => {
    expect(areBrokerExecutionHistoriesEqual([execution], [{ ...execution, raw: { ...execution.raw, providerNote: 'ignored' } }])).toBe(true);
    expect(areBrokerExecutionHistoriesEqual([execution], [{ ...execution, id: 'fill-2' }])).toBe(false);
    expect(areBrokerExecutionHistoriesEqual([execution], [{ ...execution, executedAt: '2026-12-24T15:01:00Z' }])).toBe(false);
    expect(areBrokerExecutionHistoriesEqual([execution], [{ ...execution, quantity: 9 }])).toBe(false);
    expect(areBrokerExecutionHistoriesEqual([execution], [{ ...execution, price: 101 }])).toBe(false);
    expect(areBrokerExecutionHistoriesEqual([execution], [{ ...execution, commission: 2 }])).toBe(false);
    expect(areBrokerExecutionHistoriesEqual([execution], [{ ...execution, raw: { ...execution.raw, oper: 'SELL' } }])).toBe(false);
    expect(areBrokerExecutionHistoriesEqual([execution], [])).toBe(false);
  });

  it('compares persisted margin-fee allocation metadata structurally', () => {
    expect(areBrokerExecutionHistoriesEqual(
      [{ ...execution, marginFeeAllocations: { lotA: 0.25 } }],
      [{ ...execution, marginFeeAllocations: { lotA: 0.25 } }]
    )).toBe(true);
    expect(areBrokerExecutionHistoriesEqual(
      [{ ...execution, marginFeeAllocations: { lotA: 0.25 } }],
      [{ ...execution, marginFeeAllocations: { lotA: 0.5 } }]
    )).toBe(false);
  });
});
