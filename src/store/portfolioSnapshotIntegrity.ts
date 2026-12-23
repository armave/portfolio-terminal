import type {
  CashStockHolding,
  ClosedTrade,
  PortfolioPerformanceValuationSnapshot,
  PortfolioState,
  PositionRecord
} from '../types/portfolio';
import type { PortfolioTransactionEvent } from '../types/portfolioTransaction';
import {
  appendPortfolioTransactionEvent,
  createPortfolioTransactionEvent,
  inspectPortfolioTransactionJournalReplayCoverage,
  isPortfolioTransactionEventList
} from '../domain/portfolioTransactionJournal';
import { verifyClosedHistoryFeeCorrectionParity } from '../domain/closedHistoryFeeAudit';
import { verifyPortfolioTransactionLotParity } from '../domain/portfolioLotJournal';
import { isPortfolioCorporateActionEventList } from '../services/corporateActions';
import { isMarketHistoryCorrectionEventList } from '../services/marketHistoryCorrections';
import { isValidFreeCashInput, isValidSignedAccountBalance } from '../domain/portfolioValuation';

export function hasValidClosedHistoryFeeAuditHistory(
  events: readonly PortfolioTransactionEvent[],
  closedTrades: readonly ClosedTrade[],
  cashflows: readonly { id: string }[]
): boolean {
  const hasFeeCorrectionPayload = events.some((event) =>
    isRecord(event) && event.historyFeeCorrection !== undefined
  );
  if (!hasFeeCorrectionPayload) return true;
  if (!isPortfolioTransactionEventList(events)) return false;

  const corrections = events.filter((event) => Boolean(event.historyFeeCorrection));
  if (!corrections.length) return false;

  const sourceCashflows = cashflows
    .filter((cashflow) => cashflow && typeof cashflow.id === 'string' && Boolean(cashflow.id.trim()))
    .map((cashflow) => ({ id: cashflow.id }));
  if (!verifyClosedHistoryFeeCorrectionParity(events, closedTrades, sourceCashflows).matches) return false;

  const coverage = inspectPortfolioTransactionJournalReplayCoverage(events);
  const findingsById = new Map(coverage.findings
    .filter((finding) => finding.eventId)
    .map((finding) => [finding.eventId as string, finding]));
  return corrections.every((event) => findingsById.get(event.id)?.disposition === 'audit-only');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAccountingDetailForComparison(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeAccountingDetailForComparison);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [
      key,
      normalizeAccountingDetailForComparison(value[key])
    ])
  );
}

function serializeAccountingDetail(value: unknown): string {
  return JSON.stringify(normalizeAccountingDetailForComparison(value)) ?? 'undefined';
}

function getPositionAccountingDetails(position: PositionRecord | undefined): Record<string, unknown> | null {
  if (!position) return null;

  const tranches = Array.isArray(position.tranches) && position.tranches.length
    ? position.tranches.map((tranche) => {
        const lot: Record<string, unknown> = isRecord(tranche) ? tranche : {};
        return {
          lotId: lot.lotId,
          quantity: lot.qty,
          acquisitionPrice: lot.price,
          acquisitionDate: lot.date,
          acquiredAt: lot.acquiredAt,
          buyCommission: lot.buyCommission
        };
      })
    : undefined;
  const brokerFeeAllocations = isRecord(position.brokerMarginFeeAllocations) &&
      Object.keys(position.brokerMarginFeeAllocations).length
    ? Object.fromEntries(
        Object.entries(position.brokerMarginFeeAllocations).sort(([left], [right]) =>
          left.localeCompare(right)
        )
      )
    : undefined;
  const hasMaterialDetail = Boolean(tranches?.length || brokerFeeAllocations) ||
    (typeof position.commBuy === 'number' && Number.isFinite(position.commBuy) && position.commBuy !== 0) ||
    (typeof position.marginCharged === 'number' && Number.isFinite(position.marginCharged) && position.marginCharged !== 0) ||
    (typeof position.brokerMarginFee === 'number' && Number.isFinite(position.brokerMarginFee) && position.brokerMarginFee !== 0);
  if (!hasMaterialDetail) return null;

  return {
    ...(position.commBuy !== undefined ? { buyCommissionTotal: position.commBuy } : {}),
    ...(position.marginCharged !== undefined ? { modeledFinancingCharge: position.marginCharged } : {}),
    ...(position.brokerMarginFee !== undefined ? { openBrokerFeeTotal: position.brokerMarginFee } : {}),
    ...(brokerFeeAllocations ? { openBrokerFeeAllocations: brokerFeeAllocations } : {}),
    ...(tranches ? { acquisitionLots: tranches } : {})
  };
}

function getCashHoldingAccountingDetails(
  holdings: readonly CashStockHolding[] | undefined
): Map<string, Record<string, unknown>> {
  const result = new Map<string, Record<string, unknown>>();
  for (const holding of holdings || []) {
    if (!holding || typeof holding.ticker !== 'string') continue;
    const ticker = holding.ticker.trim().toUpperCase();
    if (!ticker) continue;

    const lots = Array.isArray(holding.lots) && holding.lots.length
      ? holding.lots.map((lot) => {
          const record: Record<string, unknown> = isRecord(lot) ? lot : {};
          return {
            lotId: record.lotId,
            quantity: record.qty,
            acquisitionPrice: record.price,
            acquisitionDate: record.date,
            acquiredAt: record.acquiredAt,
            buyCommission: record.buyCommission
          };
        })
      : undefined;
    const hasAverageCost = typeof holding.averagePrice === 'number' &&
      Number.isFinite(holding.averagePrice) && holding.averagePrice > 0;
    if (!lots && !hasAverageCost) continue;

    const detail = {
      ...(lots ? { acquisitionLots: lots } : {}),
      ...(holding.averagePrice !== undefined ? { averageCost: holding.averagePrice } : {})
    };
    const previous = result.get(ticker);
    result.set(ticker, previous
      ? { holdingRows: [...(Array.isArray(previous.holdingRows) ? previous.holdingRows : [previous]), detail] }
      : detail);
  }
  return result;
}

function getChangedAccountingDetailFields(
  previous: Record<string, unknown> | null,
  next: Record<string, unknown> | null
): string[] {
  const keys = new Set([
    ...Object.keys(previous || {}),
    ...Object.keys(next || {})
  ]);
  return Array.from(keys).filter((key) =>
    serializeAccountingDetail(previous?.[key]) !== serializeAccountingDetail(next?.[key])
  );
}

function normalizeAccountingTicker(value: string): string {
  const ticker = value.trim().toUpperCase();
  return ticker.endsWith('.US') ? ticker.slice(0, -3) : ticker;
}

function hasCompleteAccountingLotParity(
  ticker: string,
  scope: 'position' | 'cash-holding',
  changedFields: readonly string[],
  next: Pick<PortfolioState, 'positions' | 'cashCushion' | 'closedTrades'>,
  previousEvents: readonly PortfolioTransactionEvent[] | undefined,
  transactionEvents: readonly PortfolioTransactionEvent[]
): boolean {
  const explainableFields = scope === 'position'
    ? new Set(['acquisitionLots', 'buyCommissionTotal'])
    : new Set(['acquisitionLots', 'averageCost']);
  if (changedFields.some((field) => !explainableFields.has(field))) return false;

  const previousIds = new Set((previousEvents || []).map((event) => event.id));
  const hasNewResetMarker = transactionEvents.some((event) =>
    !previousIds.has(event.id) && event.type === 'portfolio.reset'
  );
  const hasNewTickerCommand = transactionEvents.some((event) => {
    if (previousIds.has(event.id) || typeof event.ticker !== 'string' ||
      normalizeAccountingTicker(event.ticker) !== ticker) return false;
    if (scope === 'position') {
      return event.type === 'trade.buy' || event.type === 'trade.sell' ||
        event.type === 'position.adjustment' ||
        (event.type === 'portfolio.reconciliation' && event.positionQuantityDelta !== undefined) ||
        (event.type === 'correction' && event.positionQuantityDelta !== undefined) ||
        (event.type === 'corporate-action' && (
          event.positionQuantityDelta !== undefined ||
          event.corporateActionLotAdjustments?.some((adjustment) => adjustment.ledger === 'position') === true
        ));
    }
    return event.type === 'cash-holding.buy' || event.type === 'cash-holding.sell' ||
      event.type === 'cash-holding.adjustment' ||
      (event.type === 'portfolio.reconciliation' && event.cashHoldingQuantityDelta !== undefined) ||
      (event.type === 'correction' && event.cashHoldingQuantityDelta !== undefined) ||
      (event.type === 'corporate-action' && (
        event.cashHoldingQuantityDelta !== undefined ||
        event.corporateActionLotAdjustments?.some((adjustment) => adjustment.ledger === 'cash-holding') === true
      ));
  });
  // An old transaction that happens to match a rewritten snapshot is not an
  // explanation for a new snapshot mutation. Require a new command/reset marker
  // and then prove complete parity against the candidate canonical state.
  if (!hasNewResetMarker && !hasNewTickerCommand) return false;

  const relevantEvents = transactionEvents.filter((event) => {
    if (event.type === 'portfolio.reset') return true;
    const eventTicker = typeof event.ticker === 'string'
      ? normalizeAccountingTicker(event.ticker)
      : '';
    if (eventTicker !== ticker) return false;

    if (scope === 'position') {
      return event.type === 'trade.buy' ||
        event.type === 'trade.sell' ||
        event.type === 'position.adjustment' ||
        (event.type === 'portfolio.reconciliation' && event.positionQuantityDelta !== undefined) ||
        (event.type === 'correction' && event.positionQuantityDelta !== undefined) ||
        (event.type === 'corporate-action' && (
          event.positionQuantityDelta !== undefined ||
          event.corporateActionLotAdjustments?.some((adjustment) => adjustment.ledger === 'position') === true
        ));
    }
    return event.type === 'cash-holding.buy' ||
      event.type === 'cash-holding.sell' ||
      event.type === 'cash-holding.adjustment' ||
      (event.type === 'portfolio.reconciliation' && event.cashHoldingQuantityDelta !== undefined) ||
      (event.type === 'correction' && event.cashHoldingQuantityDelta !== undefined) ||
      (event.type === 'corporate-action' && (
        event.cashHoldingQuantityDelta !== undefined ||
        event.corporateActionLotAdjustments?.some((adjustment) => adjustment.ledger === 'cash-holding') === true
      ));
  });

  if (scope === 'position') {
    const positions = new Map<string, PositionRecord>();
    for (const [key, position] of Object.entries(next.positions || {})) {
      if (!position || typeof position !== 'object') continue;
      const positionTicker = normalizeAccountingTicker(String(position.ticker || key));
      if (positionTicker) positions.set(positionTicker, position);
    }
    const position = positions.get(ticker);
    const saleEventIds = new Set(relevantEvents
      .filter((event) => event.type === 'trade.sell')
      .map((event) => event.id));
    const linkedClosedTrades = (next.closedTrades || []).filter((trade) =>
      Boolean(trade.transactionEventId && saleEventIds.has(trade.transactionEventId))
    );
    const parity = verifyPortfolioTransactionLotParity(relevantEvents, {
      positions: position ? { [ticker]: position } : {},
      closedTrades: linkedClosedTrades
    });
    if (!parity.matches) return false;

    const replayById = new Map(parity.replay.openLots.map((lot) => [lot.lotId, lot]));
    for (const tranche of position?.tranches || []) {
      if (tranche.acquiredAt === undefined) continue;
      const replayedLot = tranche.lotId ? replayById.get(tranche.lotId) : undefined;
      if (!replayedLot || !Number.isFinite(tranche.acquiredAt) ||
        Math.abs(replayedLot.acquiredAt - tranche.acquiredAt) > 1) return false;
    }
    return true;
  }

  const holdings = (next.cashCushion?.holdings || []).filter((holding) =>
    normalizeAccountingTicker(holding.ticker) === ticker
  );
  const parity = verifyPortfolioTransactionLotParity(relevantEvents, { cashHoldings: holdings });
  if (!parity.matches) return false;

  const replayById = new Map(parity.replay.cashHoldingOpenLots.map((lot) => [lot.lotId, lot]));
  for (const holding of holdings) {
    const lots = Array.isArray(holding.lots) ? holding.lots : [];
    let quantity = 0;
    let totalCost = 0;
    for (const lot of lots) {
      const replayedLot = lot.lotId ? replayById.get(lot.lotId) : undefined;
      if (!replayedLot || !Number.isFinite(lot.acquiredAt) ||
        Math.abs(replayedLot.acquiredAt - lot.acquiredAt) > 1) return false;
      quantity += lot.qty;
      totalCost += lot.qty * lot.price;
    }
    const shares = Number(holding.shares);
    const averagePrice = Number(holding.averagePrice);
    if (!lots.length || !Number.isFinite(shares) || shares <= 0 ||
      Math.abs(quantity - shares) > 1e-8 ||
      !Number.isFinite(averagePrice) || averagePrice <= 0 ||
      Math.abs(Number((totalCost / quantity).toFixed(8)) - averagePrice) > 1e-7) return false;
  }
  return true;
}

export function appendCanonicalSnapshotAccountingDetailEvents(
  previous: Pick<PortfolioState, 'positions' | 'cashCushion' | 'transactionEvents' | 'closedTrades'>,
  next: Pick<PortfolioState, 'positions' | 'cashCushion' | 'closedTrades'>,
  transactionEvents: PortfolioTransactionEvent[],
  source: string
): PortfolioTransactionEvent[] {
  if (!isPortfolioTransactionEventList(transactionEvents)) return transactionEvents;

  const changes: Array<{ ticker: string; scope: 'position' | 'cash-holding'; fields: string[] }> = [];
  const collectPositions = (positions: Record<string, PositionRecord> | undefined) => {
    const result = new Map<string, PositionRecord>();
    for (const [key, position] of Object.entries(positions || {})) {
      if (!position || typeof position !== 'object') continue;
      const ticker = normalizeAccountingTicker(String(position.ticker || key));
      if (ticker) result.set(ticker, position);
    }
    return result;
  };

  const previousPositions = collectPositions(previous.positions);
  const nextPositions = collectPositions(next.positions);
  const positionTickers = new Set([...previousPositions.keys(), ...nextPositions.keys()]);
  for (const ticker of Array.from(positionTickers).sort()) {
    const fields = getChangedAccountingDetailFields(
      getPositionAccountingDetails(previousPositions.get(ticker)),
      getPositionAccountingDetails(nextPositions.get(ticker))
    );
    if (fields.length && !hasCompleteAccountingLotParity(
      ticker,
      'position',
      fields,
      next,
      previous.transactionEvents,
      transactionEvents
    )) changes.push({ ticker, scope: 'position', fields });
  }

  const previousCashHoldings = getCashHoldingAccountingDetails(previous.cashCushion?.holdings);
  const nextCashHoldings = getCashHoldingAccountingDetails(next.cashCushion?.holdings);
  const cashTickers = new Set([...previousCashHoldings.keys(), ...nextCashHoldings.keys()]);
  for (const ticker of Array.from(cashTickers).sort()) {
    const fields = getChangedAccountingDetailFields(
      previousCashHoldings.get(ticker) ?? null,
      nextCashHoldings.get(ticker) ?? null
    );
    if (fields.length && !hasCompleteAccountingLotParity(
      ticker,
      'cash-holding',
      fields,
      next,
      previous.transactionEvents,
      transactionEvents
    )) changes.push({ ticker, scope: 'cash-holding', fields });
  }

  if (!changes.length) return transactionEvents;

  let events = transactionEvents;
  for (const change of changes) {
    const observedAt = Date.now();
    const scope = change.scope === 'position' ? 'Position' : 'Cash-holding';
    const event = createPortfolioTransactionEvent({
      type: 'portfolio.reconciliation',
      effectiveAt: observedAt,
      ticker: change.ticker,
      note: `Canonical ${scope.toLowerCase()} accounting details changed through a snapshot update (${change.fields.join(', ')}). The canonical snapshot remains authoritative; no execution, settlement, cost-basis adjustment, fee posting or realized P&L was inferred. Shadow replay remains incomplete pending source-backed transaction evidence.`
    }, {
      actor: { type: 'system' },
      source,
      recordedAt: observedAt
    }, observedAt);
    events = appendPortfolioTransactionEvent(events, event).events;
  }
  return events;
}

export function isPerformanceValuationSnapshot(value: unknown): value is PortfolioPerformanceValuationSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Number.isSafeInteger(row.timestamp) && Number(row.timestamp) > 0 &&
    typeof row.equity === 'number' && Number.isFinite(row.equity) &&
    typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency) &&
    (row.quality === 'current' || row.quality === 'provisional') &&
    typeof row.cashflowHistoryComplete === 'boolean' &&
    Array.isArray(row.items) && row.items.length > 0 &&
    row.items.every(item => item && typeof item === 'object' &&
      typeof (item as Record<string, unknown>).key === 'string' &&
      typeof (item as Record<string, unknown>).value === 'number' &&
      Number.isFinite((item as Record<string, unknown>).value));
}

export function hasValidPortfolioImportShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (Object.hasOwn(value, 'balance') && value.balance !== undefined &&
      !isValidSignedAccountBalance(value.balance)) return false;

  const requiredArrayFields = ['closedTrades'] as const;
  for (const field of requiredArrayFields) {
    if (Object.prototype.hasOwnProperty.call(value, field) && !Array.isArray(value[field])) {
      return false;
    }
  }

  const arrayFields = [
    'brokerExecutedTrades',
    'closedHistory',
    'cashflows',
    'tranches',
    'cashStocks',
    'guestTrancheLedger',
    'transactionEvents',
    'corporateActionEvents',
    'marketHistoryCorrections',
    'brokerNetAssetsHistory',
    'performanceValuations'
  ] as const;
  for (const field of arrayFields) {
    if (Object.prototype.hasOwnProperty.call(value, field) &&
        value[field] !== undefined && !Array.isArray(value[field])) {
      return false;
    }
  }

  const requiredRecordFields = ['positions', 'apiKeys', 'brokerAssumptions'] as const;
  for (const field of requiredRecordFields) {
    if (Object.prototype.hasOwnProperty.call(value, field) && !isRecord(value[field])) {
      return false;
    }
  }

  const recordFields = [
    'activeTrancheTypes',
    'activeTrancheMixes',
    'activeTrancheGuestAssignments',
    'activeTrancheGuestAssignmentDetails',
    'closedTradeAllocations',
    'apiKeys',
    'brokerAssumptions'
  ] as const;
  for (const field of recordFields) {
    if (Object.prototype.hasOwnProperty.call(value, field) &&
        value[field] !== undefined && !isRecord(value[field])) {
      return false;
    }
  }

  if (Object.prototype.hasOwnProperty.call(value, 'transactionEvents') &&
      value.transactionEvents !== undefined && !isPortfolioTransactionEventList(value.transactionEvents)) {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'corporateActionEvents') &&
      value.corporateActionEvents !== undefined && !isPortfolioCorporateActionEventList(value.corporateActionEvents)) {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'marketHistoryCorrections') &&
      value.marketHistoryCorrections !== undefined && !isMarketHistoryCorrectionEventList(value.marketHistoryCorrections)) {
    return false;
  }

  if (Object.prototype.hasOwnProperty.call(value, 'cashCushion')) {
    if (!isRecord(value.cashCushion)) return false;
    if (Object.prototype.hasOwnProperty.call(value.cashCushion, 'holdings') &&
        value.cashCushion.holdings !== undefined && !Array.isArray(value.cashCushion.holdings)) {
      return false;
    }
    if (Object.prototype.hasOwnProperty.call(value.cashCushion, 'freeCash') &&
        value.cashCushion.freeCash !== undefined && !isValidFreeCashInput(value.cashCushion.freeCash)) {
      return false;
    }
  }

  if (Object.prototype.hasOwnProperty.call(value, 'guestPortfolioSnapshot') &&
      value.guestPortfolioSnapshot !== undefined) {
    if (!isRecord(value.guestPortfolioSnapshot) ||
        !Array.isArray(value.guestPortfolioSnapshot.tranches)) {
      return false;
    }
  }

  if (Object.prototype.hasOwnProperty.call(value, 'brokerAccountInfo') &&
      value.brokerAccountInfo !== undefined) {
    if (!isRecord(value.brokerAccountInfo) ||
        !Array.isArray(value.brokerAccountInfo.balances) ||
        !Array.isArray(value.brokerAccountInfo.positions)) {
      return false;
    }
  }

  return true;
}
