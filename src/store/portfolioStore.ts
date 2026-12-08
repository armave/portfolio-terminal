import {
  subscribeToActiveView as subscribeActiveViewFromStore,
  subscribeToPortfolioSelector as subscribePortfolioSelectorFromStore,
  subscribeToPortfolioState as subscribePortfolioStateFromStore,
  useActiveViewFromStore,
  usePortfolioFromStore,
  usePortfolioSelectorFromStore
} from './portfolioSubscriptions';
import {
  PortfolioState,
  ClosedTrade,
  PortfolioPerformanceValuationSnapshot,
  PositionRecord,
  Holding,
  TrancheItem,
  CashStockLot,
  CashStockHolding,
  PendingMutation
} from '../types/portfolio';
import type {
  PortfolioTransactionContext,
  PortfolioTransactionDraft,
  PortfolioTransactionEvent,
  PortfolioCorporateActionLotAdjustment
} from '../types/portfolioTransaction';
import {
  appendPortfolioTransactionEvent,
  createPortfolioTransactionEvent,
  hasPortfolioTransactionIdempotencyKey,
  isPortfolioTransactionEvent,
  isPortfolioTransactionEventList,
  normalizePortfolioTransactionIdempotencyKey,
  mergePortfolioTransactionEvents,
  freezePortfolioTransactionEventList,
  appendBrokerHistoryAuditEvents,
  inspectPortfolioTransactionJournalReplayCoverage,
  verifyPortfolioTransactionParity
} from '../domain/portfolioTransactionJournal';
import { verifyClosedHistoryFeeCorrectionParity } from '../domain/closedHistoryFeeAudit';
import { isUsEquityTradingDay } from '../domain/tradingCalendar';
import { replayPortfolioTransactionLots, verifyPortfolioTransactionLotParity } from '../domain/portfolioLotJournal';
import {
  adjustPositionForSplit,
  adjustCashHoldingForSplit,
  mergePortfolioCorporateActionEvents,
  toPortfolioCorporateActionEvent,
  type CorporateActionEvent,
  isPortfolioCorporateActionEventList,
  type PortfolioCorporateActionEvent
} from '../services/corporateActions';
import {
  isMarketHistoryCorrectionEventList,
  mergeMarketHistoryCorrectionEvents,
  type MarketHistoryCorrectionEvent
} from '../services/marketHistoryCorrections';
import {
  loadSavedState,
  saveState,
  saveAuthoritativeCloudPortfolioSnapshot,
  loadBrokerRules,
  getQuoteRefreshInterval
} from '../services/storage';
import type { PortfolioSnapshotOptions } from '../services/storage';
import { calculateCommission, normalizePortfolioTranche, resolveCommissionConfig } from '../domain/portfolio';
import { isValidFreeCashInput, isValidSignedAccountBalance } from '../domain/portfolioValuation';
import { validateSaleCostBasisTranches } from '../domain/saleCostBasis';
import { allocateFifoSaleTranches, buildSaleLotJournalAllocations, calculateSaleAccounting, calculateSaleCommission, createClosedTradeRecord, resolveClosedTradeTimestamp, settleSaleProceeds } from '../domain/portfolioTransactions';
import { createBlankPortfolioState } from './portfolioDefaults';
import { migrateLegacyHoldingsToPositions, buildHoldingsProjection } from './portfolioMigrations';
export { migrateLegacyCloudHoldingsToPositions, migrateLegacyHoldingsToPositions, buildHoldingsProjection } from './portfolioMigrations';
import { DEFAULT_BROKER_ASSUMPTIONS, normalizeBrokerAssumptions } from '../domain/brokerAssumptions';
import { normalizePortfolioSettings } from '../domain/portfolioSettings';
import { logSafeDiagnostic } from '../services/safeDiagnostics';

export type PortfolioStoreChangeSource = 'durable' | 'live-quote' | 'derived';

const PORTFOLIO_PERSISTENCE_ERROR_MESSAGE =
  'Could not save portfolio changes. The current portfolio remains open; export a backup before reloading.';

/**
 * Structured closed-history fee corrections must retain valid sale links and
 * revision lineage. Corrections after the latest reset must also reference
 * current source cashflows and match exactly one canonical closed-trade row;
 * pre-reset corrections remain archived audit history after reset.
 * Other legacy rows retain their existing compatibility rules and are not
 * upgraded to replayable financial events by this guard.
 */
function hasValidClosedHistoryFeeAuditHistory(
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

function isRecord(value: unknown): value is Record<string, unknown> {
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

/**
 * Extract only position fields that can affect acquisition cost, financing or
 * source-linked open fee attribution. Quote, target-price and presentation
 * metadata deliberately remain outside this audit comparison.
 */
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

/** Normalize ticker aliases to the same instrument identity for audit matching. */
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

/**
 * Record accounting-detail changes that cannot be fully explained by a
 * complete ticker-scoped lot replay of the candidate canonical snapshot.
 * The event has no synthetic financial delta and is intentionally classified
 * incomplete by the shadow replay contract.
 */
function appendCanonicalSnapshotAccountingDetailEvents(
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

let fallbackTransactionIdSequence = 0;

function createPortfolioTransactionId(): string {
  try {
    const randomUUID = globalThis.crypto?.randomUUID;
    if (typeof randomUUID === 'function') return randomUUID.call(globalThis.crypto);
  } catch {
    // The fallback is only an opaque local identifier, not a security token.
  }
  fallbackTransactionIdSequence += 1;
  return `tx-${Date.now().toString(36)}-${fallbackTransactionIdSequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Validate persisted daily valuation rows before exposing them to calculations. */
function isPerformanceValuationSnapshot(value: unknown): value is PortfolioPerformanceValuationSnapshot {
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


/**
 * Validate the containers at the import boundary before merging a snapshot.
 * A malformed collection must not be normalized to an empty collection and
 * accidentally replace recoverable portfolio data.
 */
function hasValidPortfolioImportShape(value: unknown): boolean {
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

function createMutationFingerprint(parts: readonly (string | number | null | undefined)[]): string {
  return JSON.stringify(parts);
}

function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Keep the last known provider turnover when a later q tick omits daily
 * volume fields. Do not carry a previous session's turnover into a new day.
 */
function mergeLiveTurnoverDetails(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>
): Record<string, unknown> {
  if (!previous) return incoming;

  const previousServerDate = typeof previous.serverTime === 'string'
    ? /^(\d{4}-\d{2}-\d{2})/.exec(previous.serverTime.trim())?.[1]
    : undefined;
  const incomingServerDate = typeof incoming.serverTime === 'string'
    ? /^(\d{4}-\d{2}-\d{2})/.exec(incoming.serverTime.trim())?.[1]
    : undefined;
  if (previousServerDate && incomingServerDate && previousServerDate !== incomingServerDate) {
    return incoming;
  }

  const previousCurrency = typeof previous.currency === 'string' ? previous.currency : '';
  const incomingCurrency = typeof incoming.currency === 'string' ? incoming.currency : '';
  const hasPreviousTurnover = previous.volumeValue !== null && previous.volumeValue !== undefined &&
    previousCurrency !== '';
  const hasIncomingTurnover = incoming.volumeValue !== null && incoming.volumeValue !== undefined;

  if (hasIncomingTurnover) {
    return !incomingCurrency && previousCurrency
      ? { ...incoming, currency: previousCurrency }
      : incoming;
  }
  if (!hasPreviousTurnover || (incomingCurrency && incomingCurrency !== previousCurrency)) {
    return incoming;
  }

  return {
    ...incoming,
    volumeValue: previous.volumeValue,
    currency: incomingCurrency || previousCurrency,
    ...(incoming.lastTradeTime ? {} : previous.lastTradeTime ? { lastTradeTime: previous.lastTradeTime } : {})
  };
}

function finiteQuoteNumber(value: unknown): number | null {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && !value.trim())
  ) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function positiveQuoteNumber(value: unknown): number | null {
  const parsed = finiteQuoteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function readQuoteDatePrefix(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const datePart = /^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/.exec(value.trim())?.[1];
  if (!datePart) return null;
  const parsed = new Date(datePart + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === datePart
    ? datePart
    : null;
}

function addQuoteCalendarDays(date: Date, days: number): Date {
  const result = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  result.setDate(result.getDate() + days);
  return result;
}

function quoteTradingDateFromTimestamp(timestamp: number): string | null {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(timestamp));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find(item => item.type === type)?.value ?? '';
  const year = Number(part('year'));
  const month = Number(part('month'));
  const day = Number(part('day'));
  const hour = Number(part('hour'));
  const minute = Number(part('minute'));
  if (![year, month, day, hour, minute].every(Number.isFinite)) return null;

  const localDate = new Date(year, month - 1, day);
  const dateKey = (value: Date) =>
    value.getFullYear() + '-' +
    String(value.getMonth() + 1).padStart(2, '0') + '-' +
    String(value.getDate()).padStart(2, '0');
  const overnightEnabled = dateKey(localDate) >= '2026-12-06';
  const nextDate = addQuoteCalendarDays(localDate, 1);
  const previousDate = addQuoteCalendarDays(localDate, -1);
  const minutes = hour * 60 + minute;

  // Mirror the existing U.S.-equity refresh calendar: the evening start
  // belongs to the next trading date, and the after-midnight segment keeps it.
  if (
    overnightEnabled &&
    minutes >= 21 * 60 &&
    isUsEquityTradingDay(nextDate)
  ) return dateKey(nextDate);
  if (
    minutes < 4 * 60 &&
    isUsEquityTradingDay(localDate) &&
    dateKey(previousDate) >= '2026-12-06'
  ) return dateKey(localDate);
  return dateKey(localDate);
}

/**
 * Return the US-equity trading date associated with a quote without upgrading
 * its freshness. The 21:00-04:00 overnight phase belongs to its following
 * trading date even when it crosses local midnight. Client receipt time is
 * only a final session-partition fallback.
 */
function quoteSessionDate(details: Record<string, unknown>): string | null {
  const toTradingDate = (value: unknown): string | null => {
    const rawTimestamp = positiveQuoteNumber(value);
    if (rawTimestamp === null) return null;
    const timestamp = rawTimestamp < 1e12 ? rawTimestamp * 1000 : rawTimestamp;
    return quoteTradingDateFromTimestamp(timestamp);
  };

  return toTradingDate(details.sourceTimestamp) ??
    toTradingDate(details.receivedAt) ??
    readQuoteDatePrefix(details.marketSessionDate) ??
    readQuoteDatePrefix(details.serverTime) ??
    readQuoteDatePrefix(details.lastTradeTime);
}

/**
 * Preserve a partial-tick daily move only when the previous and incoming
 * observations resolve to the same market date. An explicit incoming close
 * always wins; a prior inferred baseline is never carried across dates or
 * when either observation has no usable session identity.
 *
 * Freshness and timestamps always come from the incoming quote. Receipt time
 * may partition a session, but is never promoted to source observation time.
 */
function mergeLiveQuoteDetails(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown> | undefined,
  previousPrice: unknown,
  nextPrice: number
): Record<string, unknown> | undefined {
  if (!incoming) return previous;

  const next = mergeLiveTurnoverDetails(previous, incoming);
  const incomingPreviousClose = positiveQuoteNumber(incoming.previousClose);
  if (incomingPreviousClose !== null) {
    const change = nextPrice - incomingPreviousClose;
    return {
      ...next,
      previousClose: incomingPreviousClose,
      change,
      changePercent: (change / incomingPreviousClose) * 100
    };
  }

  const incomingChange = finiteQuoteNumber(incoming.change);
  const incomingChangePercent = finiteQuoteNumber(incoming.changePercent);
  if (incomingChange !== null && incomingChangePercent !== null) {
    next.change = incomingChange;
    next.changePercent = incomingChangePercent;
    return next;
  }

  if (!previous) return next;

  const previousSessionDate = quoteSessionDate(previous);
  const incomingSessionDate = quoteSessionDate(incoming);
  if (!previousSessionDate || !incomingSessionDate || previousSessionDate !== incomingSessionDate) {
    return next;
  }

  const previousChange = finiteQuoteNumber(previous.change);
  const priorQuotePrice = positiveQuoteNumber(previous.price) ?? positiveQuoteNumber(previousPrice);
  const previousClose = positiveQuoteNumber(previous.previousClose) ??
    (priorQuotePrice !== null && previousChange !== null
      ? positiveQuoteNumber(priorQuotePrice - previousChange)
      : null);
  if (previousClose === null) return next;

  const change = nextPrice - previousClose;
  return {
    ...next,
    previousClose,
    change,
    changePercent: (change / previousClose) * 100
  };
}

export class PortfolioStore {
  private state: PortfolioState;
  private readonly committedSnapshots = new WeakSet<PortfolioState>();
  private authoritativeCloudSnapshotCommitInFlight = false;
  private authoritativeCloudSnapshotCommitGuard: (() => boolean) | null = null;
  private listeners: Set<(state: PortfolioState, source: PortfolioStoreChangeSource) => void> = new Set();
  private activeViewListeners: Set<(view: string) => void> = new Set();
  private persistenceErrorListeners: Set<(message: string) => void> = new Set();

  constructor() {
    this.state = this.initializeState();
    this.committedSnapshots.add(this.state);
  }

  private initializeState(): PortfolioState {
    const defaults = createBlankPortfolioState();
    // Keep the persisted snapshot's own property set intact so a truly legacy
    // holdings-only record remains distinguishable from a canonical empty map.
    const saved = loadSavedState({}) as Partial<PortfolioState> | null;
    const savedRules = loadBrokerRules();
    const refreshInterval = getQuoteRefreshInterval();

    const raw: PortfolioState = {
      ...defaults,
      ...saved,
      positions: saved?.positions || {},
      // Operation-level cash/margin choices are canonical portfolio data and must survive reloads/cloud pulls.
      activeTrancheTypes: saved?.activeTrancheTypes && typeof saved.activeTrancheTypes === 'object'
        ? saved.activeTrancheTypes
        : {},
      activeTrancheMixes: saved?.activeTrancheMixes && typeof saved.activeTrancheMixes === 'object'
        ? saved.activeTrancheMixes
        : {},
      activeTrancheGuestAssignments: saved?.activeTrancheGuestAssignments && typeof saved.activeTrancheGuestAssignments === 'object'
        ? saved.activeTrancheGuestAssignments
        : {},
      activeTrancheGuestAssignmentDetails: saved?.activeTrancheGuestAssignmentDetails &&
        typeof saved.activeTrancheGuestAssignmentDetails === 'object'
        ? saved.activeTrancheGuestAssignmentDetails
        : {},
      closedTradeAllocations: saved?.closedTradeAllocations && typeof saved.closedTradeAllocations === 'object' && !Array.isArray(saved.closedTradeAllocations)
        ? saved.closedTradeAllocations
        : {},
      guestPortfolioSnapshot: saved?.guestPortfolioSnapshot && typeof saved.guestPortfolioSnapshot === 'object'
        ? saved.guestPortfolioSnapshot
        : undefined,
      guestTrancheLedger: Array.isArray(saved?.guestTrancheLedger) ? saved.guestTrancheLedger : [],
      // Balance relies on the last successful broker snapshot being available on
      // the very first render. Older records may not have the newer status field.
      brokerAccountInfo: saved?.brokerAccountInfo &&
        saved.brokerAccountInfo.loaded === true &&
        Array.isArray(saved.brokerAccountInfo.balances) &&
        Array.isArray(saved.brokerAccountInfo.positions)
        ? saved.brokerAccountInfo
        : undefined,
      cashCushion: saved?.cashCushion === undefined
        ? { freeCash: 0, holdings: [] }
        : saved.cashCushion as PortfolioState['cashCushion'],
      // Preserve explicitly malformed persisted values so valuation can mark
      // them unavailable; do not turn a broken balance into a plausible zero.
      balance: saved?.balance === undefined ? defaults.balance : saved.balance as number,
      realizedMarginCharged: Number.isFinite(Number(saved?.realizedMarginCharged))
        ? Number(saved?.realizedMarginCharged)
        : 0,
      tranches: saved?.tranches || [],
      startDate: saved?.startDate || todayIso(),
      // Keep navigation preference local to this device; cloud state must not
      // overwrite the user's current view on another device.
      activeView: this.readDeviceActiveView() || saved?.activeView || 'COMBINED',
      closedTrades: Array.isArray(saved?.closedTrades) ? saved!.closedTrades : [],
      brokerExecutedTrades: Array.isArray(saved?.brokerExecutedTrades) ? saved!.brokerExecutedTrades : [],
      cashflows: Array.isArray(saved?.cashflows) ? saved!.cashflows : [],
      brokerAssumptions: normalizeBrokerAssumptions(
        savedRules,
        normalizeBrokerAssumptions(saved?.brokerAssumptions)
      ),
      lastRolloverTimestamp: saved?.lastRolloverTimestamp,
      lastUpdated: saved?.lastUpdated || Date.now(),
      gatewaySecret: saved?.gatewaySecret,
      cashBalance: saved?.cashBalance !== undefined
        ? saved.cashBalance as number
        : saved?.cashCushion?.freeCash !== undefined
          ? saved.cashCushion.freeCash as number
          : defaults.cashBalance,
      holdings: Array.isArray(saved?.holdings) ? saved!.holdings : [],
      cashStocks: Array.isArray(saved?.cashStocks) ? saved!.cashStocks : [],
      apiKeys: saved?.apiKeys || {},
      selectedTicker: saved?.selectedTicker ?? null,
      autoRefreshInterval:
        typeof refreshInterval === 'number' ? refreshInterval : saved?.autoRefreshInterval ?? 60000,
      pendingMutation: null
    };

    // Only migrate legacy holdings when the persisted snapshot truly predates the
    // canonical positions field. An explicitly empty positions map is authoritative.
    const allowLegacyMigration = !Object.prototype.hasOwnProperty.call(saved || {}, 'positions');
    return this.normalizeState(raw, allowLegacyMigration);
  }

  /**
   * Positions are the canonical active-trade structure. Legacy `holdings`
   * entries are imported only for tickers missing from positions, then rebuilt
   * as a compatibility projection from the canonical positions map.
   */
  private normalizeState(raw: PortfolioState, allowLegacyMigration = false): PortfolioState {
    const legacyHoldings: Holding[] = Array.isArray(raw.holdings) ? raw.holdings : [];
    const candidatePositions = raw.positions && typeof raw.positions === 'object' && !Array.isArray(raw.positions)
      ? raw.positions
      : {};
    // A partially written or old snapshot must not make normalization crash or
    // expose malformed records as active positions.
    const sourcePositions = Object.fromEntries(
      Object.entries(candidatePositions).filter(([ticker, position]) => {
        if (!ticker || !position || typeof position !== 'object' || Array.isArray(position)) return false;
        const shares = Number((position as PositionRecord).shares);
        return Number.isFinite(shares) && shares > 0;
      }).map(([ticker, position]) => {
        const record = position as PositionRecord;
        const cleanTicker = String(record.ticker || ticker).trim().toUpperCase();
        return [cleanTicker, {
          ...record,
          ticker: cleanTicker,
          shares: Number(record.shares),
          currentPrice: Number.isFinite(Number(record.currentPrice)) ? Number(record.currentPrice) : 0,
          pt: Number.isFinite(Number(record.pt)) ? Number(record.pt) : 0,
          commBuy: Number.isFinite(Number(record.commBuy)) ? Number(record.commBuy) : 0,
          tranches: Array.isArray(record.tranches)
            ? record.tranches
              .filter((tranche) => tranche && typeof tranche === 'object' && !Array.isArray(tranche))
              .map((tranche) => normalizePortfolioTranche(tranche as unknown as Record<string, unknown>))
              .filter((tranche) => tranche.qty > 0 && tranche.price > 0)
            : []
        }];
      })
    ) as Record<string, PositionRecord>;
    const positions = allowLegacyMigration
      ? migrateLegacyHoldingsToPositions(sourcePositions, legacyHoldings)
      : { ...sourcePositions };
    const holdings = buildHoldingsProjection(positions, legacyHoldings);

    const cashCushionWasProvided = raw.cashCushion !== undefined;
    const cashCushion = raw.cashCushion && typeof raw.cashCushion === 'object' && !Array.isArray(raw.cashCushion)
      ? raw.cashCushion
      : cashCushionWasProvided
        ? { freeCash: null, holdings: [] }
        : { freeCash: 0, holdings: [] };
    const assignmentDetails = raw.activeTrancheGuestAssignmentDetails &&
      typeof raw.activeTrancheGuestAssignmentDetails === 'object' && !Array.isArray(raw.activeTrancheGuestAssignmentDetails)
      ? raw.activeTrancheGuestAssignmentDetails
      : {};
    const guestTrancheLedger = Array.isArray(raw.guestTrancheLedger)
      ? raw.guestTrancheLedger.filter((record) => record && typeof record === 'object' && !Array.isArray(record))
      : [];
    const rawFreeCash = Object.hasOwn(cashCushion, 'freeCash') && cashCushion.freeCash !== undefined
      ? cashCushion.freeCash
      : raw.cashBalance;
    const freeCash = rawFreeCash === undefined
      ? 0
      : isValidFreeCashInput(rawFreeCash) ? Number(rawFreeCash) : rawFreeCash;
    const cashHoldings = Array.isArray(cashCushion.holdings)
      ? cashCushion.holdings.filter((holding) =>
          holding && typeof holding === 'object' && !Array.isArray(holding) &&
          typeof holding.ticker === 'string' && holding.ticker.trim().length > 0 &&
          Number.isFinite(Number(holding.shares)) && Number(holding.shares) > 0
        )
      : [];

    // Cloud hydration runs after the initial constructor state and can otherwise
    // overwrite the device's chosen desk with an older cloud activeView.
    const deviceView = this.readDeviceActiveView();
    const requestedView = deviceView || (typeof raw.activeView === 'string' ? raw.activeView : 'COMBINED');
    const supportedViews = ['COMBINED', 'CASH_CUSHION', 'BALANCE', 'CLOSED_HISTORY', 'GUEST_HISTORY', 'SETTINGS'];
    const activeView = supportedViews.includes(requestedView) || positions[requestedView]
      ? requestedView
      : 'COMBINED';

    const normalized: PortfolioState = {
      ...raw,
      brokerAssumptions: normalizeBrokerAssumptions(raw.brokerAssumptions),
      portfolioSettings: normalizePortfolioSettings(raw.portfolioSettings),
      transactionEvents: Array.isArray(raw.transactionEvents)
        ? (isPortfolioTransactionEventList(raw.transactionEvents)
          ? freezePortfolioTransactionEventList(raw.transactionEvents)
          : Object.freeze([...raw.transactionEvents]) as unknown as PortfolioTransactionEvent[])
        : freezePortfolioTransactionEventList([]),
      corporateActionEvents: Array.isArray(raw.corporateActionEvents) &&
        isPortfolioCorporateActionEventList(raw.corporateActionEvents)
        ? raw.corporateActionEvents
        : [],
      marketHistoryCorrections: Array.isArray(raw.marketHistoryCorrections) &&
        isMarketHistoryCorrectionEventList(raw.marketHistoryCorrections)
        ? raw.marketHistoryCorrections
        : [],
      performanceValuations: Array.isArray(raw.performanceValuations)
        ? raw.performanceValuations.filter(isPerformanceValuationSnapshot).slice(-1095)
        : [],
      activeView,
      positions,
      holdings,
      activeTrancheGuestAssignments: raw.activeTrancheGuestAssignments &&
        typeof raw.activeTrancheGuestAssignments === 'object' && !Array.isArray(raw.activeTrancheGuestAssignments)
        ? raw.activeTrancheGuestAssignments
        : {},
      activeTrancheGuestAssignmentDetails: assignmentDetails,
      guestTrancheLedger,
      cashBalance: freeCash as number,
      cashCushion: {
        freeCash: freeCash as PortfolioState['cashCushion']['freeCash'],
        holdings: cashHoldings
      }
    };

    // Imported broker rows are immutable external evidence, not app-owned
    // position/cash commands. Keep them in the same snapshot journal so cloud,
    // local history and backup restoration share an auditable provenance trail.
    if (!isPortfolioTransactionEventList(normalized.transactionEvents || [])) return normalized;

    let transactionEvents = appendBrokerHistoryAuditEvents(
      normalized.transactionEvents || [],
      Array.isArray(normalized.brokerExecutedTrades) ? normalized.brokerExecutedTrades : [],
      Array.isArray(normalized.cashflows) ? normalized.cashflows : []
    );

    // Catch any financial mutation path that still writes canonical state
    // directly (imports, broker reconciliation, legacy UI paths). Record only
    // the observed quantity/balance delta; never infer a sale, proceeds, cost
    // basis, commission or investment return from a snapshot difference.
    const parity = verifyPortfolioTransactionParity(transactionEvents, normalized);
    if (!parity.matches) {
      for (const discrepancy of parity.discrepancies) {
        // An invalid canonical cash/balance input is not a numeric correction.
        // Keep the source value unavailable and skip inventing a NaN journal delta.
        if (![discrepancy.replayed, discrepancy.canonical, discrepancy.delta].every(Number.isFinite)) {
          continue;
        }
        const event = createPortfolioTransactionEvent({
          type: 'portfolio.reconciliation',
          effectiveAt: Date.now(),
          ...(discrepancy.ticker ? { ticker: discrepancy.ticker } : {}),
          ...(discrepancy.field === 'position'
            ? { positionQuantityDelta: discrepancy.delta }
            : discrepancy.field === 'cash-holding'
              ? { cashHoldingQuantityDelta: discrepancy.delta }
              : discrepancy.field === 'free-cash'
                ? { cashDelta: discrepancy.delta }
                : discrepancy.field === 'margin-debt'
                  ? { marginDebtDelta: discrepancy.delta }
                  : { realizedMarginChargeDelta: discrepancy.delta }),
          note: `Canonical snapshot reconciliation (${discrepancy.field}${discrepancy.ticker ? ` ${discrepancy.ticker}` : ''}): journal ${discrepancy.replayed}, canonical ${discrepancy.canonical}. No execution, cost basis, fee or P&L was inferred.`
        }, {
          actor: { type: 'system' },
          source: 'canonical-snapshot-reconciliation'
        });
        transactionEvents = appendPortfolioTransactionEvent(transactionEvents, event).events;
      }
    }

    return {
      ...normalized,
      transactionEvents
    };
  }

  public getState(): PortfolioState {
    return this.state;
  }

  public subscribe(listener: (state: PortfolioState, source: PortfolioStoreChangeSource) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public subscribeActiveView(listener: (view: string) => void): () => void {
    this.activeViewListeners.add(listener);
    return () => {
      this.activeViewListeners.delete(listener);
    };
  }

  private notifyActiveView(): void {
    const activeView = this.state.activeView;
    this.activeViewListeners.forEach((listener) => {
      try {
        listener(activeView);
      } catch (error) {
        // A faulty view subscriber must not prevent other subscribers from
        // observing a committed navigation change.
        logSafeDiagnostic('error', 'portfolio-store', error);
      }
    });
  }

  public subscribePersistenceErrors(listener: (message: string) => void): () => void {
    this.persistenceErrorListeners.add(listener);
    return () => this.persistenceErrorListeners.delete(listener);
  }

  private notify(source: PortfolioStoreChangeSource = 'durable'): void {
    const state = this.state;
    this.listeners.forEach((listener) => {
      try {
        listener(state, source);
      } catch (error) {
        // State is already committed before notification. Isolate subscriber
        // failures so one consumer cannot starve the remaining subscribers or
        // make a successful mutation appear to have failed.
        logSafeDiagnostic('error', 'portfolio-store', error);
      }
    });
  }

  private notifyPersistenceFailure(): void {
    this.persistenceErrorListeners.forEach((listener) => {
      try {
        listener(PORTFOLIO_PERSISTENCE_ERROR_MESSAGE);
      } catch (error) {
        logSafeDiagnostic('error', 'portfolio-store', error);
      }
    });
  }

  /**
   * Commit a candidate snapshot before making it visible to subscribers.
   * saveState mutates candidate.lastUpdated only after its storage transaction
   * succeeds, so a failed write leaves the current in-memory snapshot intact.
   */
  private update(
    updater: (state: PortfolioState) => PortfolioState,
    persist = true,
    source: PortfolioStoreChangeSource = 'durable',
    persistenceOptions?: PortfolioSnapshotOptions
  ): boolean {
    // While an IndexedDB-backed authoritative adoption is committing, reject
    // same-session local mutations instead of silently overwriting them after
    // the asynchronous recovery transaction completes. Account switches are
    // still allowed once the captured session guard becomes stale.
    if (this.authoritativeCloudSnapshotCommitInFlight &&
        this.authoritativeCloudSnapshotCommitGuard?.()) return false;

    const next = updater(this.state);

    // A returned current-state reference is an intentional no-op, not a failed save.
    if (next === this.state) return true;

    const previousState = this.state;
    // Reject malformed financial edits without disturbing the active snapshot.
    // An already-corrupt persisted value may remain visible as unavailable, but
    // unrelated updates must not silently rewrite it to zero.
    if (!Object.is(next.balance, previousState.balance) &&
        !isValidSignedAccountBalance(next.balance)) return false;
    if (!Object.is(next.cashCushion, previousState.cashCushion) &&
        (!isRecord(next.cashCushion) || !isValidFreeCashInput(next.cashCushion.freeCash))) return false;
    if (!Object.is(next.cashCushion?.freeCash, previousState.cashCushion?.freeCash) &&
        !isValidFreeCashInput(next.cashCushion?.freeCash)) return false;
    const candidate = this.normalizeState({
      ...next,
      lastUpdated: Date.now()
    });

    if (persist && !saveState(candidate, undefined, persistenceOptions)) {
      this.notifyPersistenceFailure();
      return false;
    }

    this.state = candidate;
    this.committedSnapshots.add(candidate);
    this.notify(source);
    if (this.state.activeView !== previousState.activeView) this.notifyActiveView();
    return true;
  }

  /**
   * Roll back to a snapshot reference previously issued by this store. This is
   * reserved for in-memory rollback when a multi-step local/cloud commit fails;
   * ordinary external writes must use the guarded setter or explicit command/import boundary.
   */
  public restoreInMemorySnapshot(snapshot: PortfolioState): boolean {
    if (!this.committedSnapshots.has(snapshot)) return false;
    return this.update(() => snapshot, false);
  }

  /**
   * Atomically commits an app-owned financial mutation and its audit event in
   * the same portfolio snapshot. Existing positions remain canonical; the
   * journal is append-only evidence and never becomes a second source of truth.
   */
  /**
   * Commit the Closed History Sync projections and their immutable fee-correction
   * events in one snapshot. This is the only non-command path allowed to append
   * history-only fee events; generic setState continues to reject journal writes.
   */
  public commitClosedHistoryFeeSync(
    changes: Pick<Partial<PortfolioState>, 'brokerExecutedTrades' | 'positions' | 'cashflows'>,
    closedTrades: ClosedTrade[],
    transactionEvents: PortfolioTransactionEvent[],
    persist = false
  ): boolean {
    if (!Array.isArray(closedTrades) || !isPortfolioTransactionEventList(transactionEvents)) return false;
    let mergeFailed = false;
    const committed = this.update((state) => {
      let mergedEvents: PortfolioTransactionEvent[];
      try {
        mergedEvents = mergePortfolioTransactionEvents(state.transactionEvents || [], transactionEvents);
      } catch {
        mergeFailed = true;
        return state;
      }
      const candidateCashflows = changes.cashflows ?? state.cashflows ?? [];
      if (!hasValidClosedHistoryFeeAuditHistory(mergedEvents, closedTrades, candidateCashflows)) {
        mergeFailed = true;
        return state;
      }
      const candidate = {
        ...state,
        ...changes,
        closedTrades,
        transactionEvents: mergedEvents
      };
      const auditedEvents = appendCanonicalSnapshotAccountingDetailEvents(
        state,
        candidate,
        mergedEvents,
        'closed-history-sync-detail-reconciliation'
      );
      return auditedEvents === mergedEvents
        ? candidate
        : { ...candidate, transactionEvents: auditedEvents };
    }, persist);
    return committed && !mergeFailed;
  }

  private updateFinancialMutation(
    context: PortfolioTransactionContext | undefined,
    prepare: (state: PortfolioState) => {
      state: PortfolioState;
      event: PortfolioTransactionDraft;
    } | null,
    persist = true
  ): boolean {
    let idempotencyKey: string | undefined;
    try {
      idempotencyKey = normalizePortfolioTransactionIdempotencyKey(context?.idempotencyKey);
    } catch {
      return false;
    }

    const currentEvents = Array.isArray(this.state.transactionEvents)
      ? this.state.transactionEvents
      : [];
    if (!isPortfolioTransactionEventList(currentEvents)) return false;
    if (idempotencyKey) {
      if (!context?.requestFingerprint?.trim()) return false;
      const previous = currentEvents.find((event) =>
        isPortfolioTransactionEvent(event) && event.idempotencyKey === idempotencyKey
      );
      if (previous) return previous.requestFingerprint === context.requestFingerprint;
    }

    let preparationRejected = false;
    const committed = this.update((state) => {
      const existingEvents = Array.isArray(state.transactionEvents) ? state.transactionEvents : [];
      // Re-check inside the commit boundary. This also protects synchronous
      // re-entrancy from a subscriber or command dispatcher.
      if (idempotencyKey && hasPortfolioTransactionIdempotencyKey(existingEvents, idempotencyKey)) {
        return state;
      }

      const prepared = prepare(state);
      if (!prepared) {
        preparationRejected = true;
        return state;
      }
      if (prepared.state === state) return state;

      const event = createPortfolioTransactionEvent(prepared.event, {
        ...context,
        ...(idempotencyKey ? { idempotencyKey } : {})
      });
      const appended = appendPortfolioTransactionEvent(existingEvents, event);
      if (!appended.appended) return state;

      return {
        ...prepared.state,
        transactionEvents: appended.events
      };
    }, persist);
    return committed && !preparationRejected;
  }

  private findAppliedTransaction(context?: PortfolioTransactionContext): PortfolioTransactionEvent | undefined {
    let idempotencyKey: string | undefined;
    try {
      idempotencyKey = normalizePortfolioTransactionIdempotencyKey(context?.idempotencyKey);
    } catch {
      return undefined;
    }
    if (!idempotencyKey) return undefined;
    return (this.state.transactionEvents || []).find((event) =>
      isPortfolioTransactionEvent(event) && event.idempotencyKey === idempotencyKey
    );
  }

  public setState(
    partial: Partial<PortfolioState>,
    persist = true,
    source: PortfolioStoreChangeSource = 'durable'
  ): boolean {
    // Closed-history rows may change only through audited financial commands,
    // the dedicated linked fee-sync commit, or validated import/workspace/reset paths.
    // Append-only journals likewise remain behind their audited mutation boundaries.
    if (Object.prototype.hasOwnProperty.call(partial, 'closedTrades') ||
        Object.prototype.hasOwnProperty.call(partial, 'transactionEvents') ||
        Object.prototype.hasOwnProperty.call(partial, 'corporateActionEvents') ||
        Object.prototype.hasOwnProperty.call(partial, 'marketHistoryCorrections')) return false;
    return this.update((state) => {
      const candidate = {
        ...state,
        ...partial
      };
      const transactionEvents = Array.isArray(state.transactionEvents)
        ? state.transactionEvents
        : [];
      const auditedEvents = appendCanonicalSnapshotAccountingDetailEvents(
        state,
        candidate,
        transactionEvents,
        'canonical-snapshot-detail-reconciliation'
      );
      return auditedEvents === transactionEvents
        ? candidate
        : { ...candidate, transactionEvents: auditedEvents };
    }, persist, source);
  }

  /** Update derived display values without making them a new durable mutation. */
  public setDerivedState(partial: Partial<PortfolioState>, persist = true): boolean {
    return this.setState(partial, persist, 'derived');
  }

  /**
   * Replace the in-memory workspace after the authenticated browser scope changes.
   * Same-workspace cloud and backup imports must continue using importState(),
   * which deliberately merges append-only journals.
   */
  public replaceWorkspace(newState: PortfolioState, persist = true): boolean {
    if (!hasValidPortfolioImportShape(newState) ||
        !hasValidClosedHistoryFeeAuditHistory(
          newState.transactionEvents || [],
          newState.closedTrades || [],
          newState.cashflows || []
        )) return false;
    return this.update(() => ({ ...newState }), persist, 'derived');
  }

  /**
   * Replace the same-workspace snapshot after the user explicitly confirms a
   * backup-protected Pull cloud action. Unlike importState(), this deliberately
   * replaces append-only journals from the cloud instead of merging conflicting
   * local event identities. Keep this behind the Settings confirmation flow.
   */
  public replaceFromConfirmedCloudPull(newState: PortfolioState): boolean {
    if (!hasValidPortfolioImportShape(newState) ||
        !hasValidClosedHistoryFeeAuditHistory(
          newState.transactionEvents || [],
          newState.closedTrades || [],
          newState.cashflows || []
        )) return false;
    return this.update((state) => {
      const candidate = { ...newState };
      const transactionEvents = Array.isArray(candidate.transactionEvents)
        ? candidate.transactionEvents
        : [];
      const auditedEvents = appendCanonicalSnapshotAccountingDetailEvents(
        state,
        candidate,
        transactionEvents,
        'confirmed-cloud-pull-detail-reconciliation'
      );
      return auditedEvents === transactionEvents
        ? candidate
        : { ...candidate, transactionEvents: auditedEvents };
    }, true, 'derived');
  }

  /**
   * Adopt a complete, authenticated and validated cloud snapshot as authoritative.
   * This replaces the device snapshot and journals exactly as supplied: it does not
   * merge local event IDs or synthesize financial reconciliation events from stale
   * device state. The normal persistence boundary retains the previous scoped
   * snapshot into the account-scoped last-known-good recovery queue as the new state is committed.
   */
  public replaceFromAuthoritativeCloudSnapshot(newState: PortfolioState): boolean {
    if (!hasValidPortfolioImportShape(newState) ||
        !hasValidClosedHistoryFeeAuditHistory(
          newState.transactionEvents || [],
          newState.closedTrades || [],
          newState.cashflows || []
        )) return false;
    return this.update(() => ({ ...newState }), true, 'derived');
  }

  /**
   * Adopt a validated cloud snapshot with an IndexedDB-backed recovery path.
   * The existing synchronous commit remains the fast path. If localStorage
   * rejects it (for example, because the browser quota is exhausted), IndexedDB
   * must atomically store the cloud snapshot and the previous local snapshot
   * before the new state is published or its cloud revision is accepted.
   */
  public async replaceFromAuthoritativeCloudSnapshotWithRecovery(
    newState: PortfolioState,
    isCurrentSession: () => boolean = () => true
  ): Promise<boolean> {
    if (!hasValidPortfolioImportShape(newState) ||
        !hasValidClosedHistoryFeeAuditHistory(
          newState.transactionEvents || [],
          newState.closedTrades || [],
          newState.cashflows || []
        )) return false;

    const previousState = this.state;
    const candidate = this.normalizeState({
      ...newState,
      lastUpdated: Date.now()
    });
    if ((!Object.is(candidate.balance, previousState.balance) &&
        !isValidSignedAccountBalance(candidate.balance)) ||
        (!Object.is(candidate.cashCushion, previousState.cashCushion) &&
          (!isRecord(candidate.cashCushion) || !isValidFreeCashInput(candidate.cashCushion.freeCash))) ||
        (!Object.is(candidate.cashCushion?.freeCash, previousState.cashCushion?.freeCash) &&
          !isValidFreeCashInput(candidate.cashCushion?.freeCash))) {
      return false;
    }
    if (!isCurrentSession()) return false;

    let saved = saveState(candidate);
    if (!saved) {
      this.authoritativeCloudSnapshotCommitInFlight = true;
      this.authoritativeCloudSnapshotCommitGuard = isCurrentSession;
      try {
        saved = await saveAuthoritativeCloudPortfolioSnapshot(candidate, previousState);
      } finally {
        this.authoritativeCloudSnapshotCommitInFlight = false;
        this.authoritativeCloudSnapshotCommitGuard = null;
      }
    }
    if (!saved || !isCurrentSession() || this.state !== previousState) {
      if (isCurrentSession()) this.notifyPersistenceFailure();
      return false;
    }

    this.state = candidate;
    this.committedSnapshots.add(candidate);
    this.notify('derived');
    if (this.state.activeView !== previousState.activeView) this.notifyActiveView();
    return true;
  }

  public importState(newState: Partial<PortfolioState>): boolean {
    if (!hasValidPortfolioImportShape(newState)) return false;

    let mergedEvents = this.state.transactionEvents || [];
    if (Array.isArray(newState.transactionEvents)) {
      try {
        mergedEvents = mergePortfolioTransactionEvents(
          mergedEvents,
          newState.transactionEvents
        );
      } catch {
        return false;
      }
    }
    let mergedCorporateActions = this.state.corporateActionEvents || [];
    if (Array.isArray(newState.corporateActionEvents)) {
      try {
        mergedCorporateActions = mergePortfolioCorporateActionEvents(
          mergedCorporateActions,
          newState.corporateActionEvents
        );
      } catch {
        return false;
      }
    }
    let mergedHistoryCorrections = this.state.marketHistoryCorrections || [];
    if (Array.isArray(newState.marketHistoryCorrections)) {
      try {
        mergedHistoryCorrections = mergeMarketHistoryCorrectionEvents(
          mergedHistoryCorrections,
          newState.marketHistoryCorrections
        );
      } catch {
        return false;
      }
    }

    const candidateClosedTrades = newState.closedTrades ?? this.state.closedTrades ?? [];
    const candidateCashflows = newState.cashflows ?? this.state.cashflows ?? [];
    if (!hasValidClosedHistoryFeeAuditHistory(mergedEvents, candidateClosedTrades, candidateCashflows)) {
      return false;
    }

    return this.update((state) => {
      const candidate = {
        ...state,
        ...newState,
        // Imports append/merge history; an older backup may never erase events
        // already committed on this device.
        transactionEvents: mergedEvents,
        corporateActionEvents: mergedCorporateActions,
        marketHistoryCorrections: mergedHistoryCorrections
      };
      const auditedEvents = appendCanonicalSnapshotAccountingDetailEvents(
        state,
        candidate,
        mergedEvents,
        'canonical-import-detail-reconciliation'
      );
      return auditedEvents === mergedEvents
        ? candidate
        : { ...candidate, transactionEvents: auditedEvents };
    });
  }

  /**
   * Clear portfolio and broker-history data while preserving device/account configuration.
   * Broker rules, provider keys, the signed-in Gateway Secret, and refresh preferences
   * are settings rather than portfolio content and intentionally remain in place.
   */
  public resetToBlankState(
    now = Date.now(),
    persist = true,
    context?: PortfolioTransactionContext
  ): boolean {
    // The selected desk is device-local and also participates in normalization.
    // Restore it when the persistent portfolio write fails so navigation cannot
    // advertise a reset while the previous portfolio is still active.
    const previousDeviceView = this.readDeviceActiveView();
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('portfolio_active_view', 'COMBINED');
    } catch {
      // Continue resetting portfolio data when browser preference storage is unavailable.
    }

    const requestFingerprint = createMutationFingerprint(['portfolio.reset', now]);
    const mutationContext: PortfolioTransactionContext = {
      ...context,
      idempotencyKey: context?.idempotencyKey ?? `portfolio-reset:${now}`,
      requestFingerprint,
      source: context?.source ?? 'user-reset',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt: context?.effectiveAt ?? now
    };

    const committed = this.updateFinancialMutation(mutationContext, (state) => ({
      state: {
        ...state,
        ...createBlankPortfolioState(now),
        // Reset portfolio-owned data while retaining device/account configuration.
        // The append-only transaction journal survives reset and receives this event.
        transactionEvents: state.transactionEvents || [],
        brokerAssumptions: state.brokerAssumptions,
        apiKeys: state.apiKeys,
        gatewaySecret: state.gatewaySecret,
        autoRefreshInterval: state.autoRefreshInterval,
        positions: {},
        cashCushion: {
          freeCash: 0,
          holdings: [] as PortfolioState['cashCushion']['holdings']
        },
        activeTrancheTypes: {},
        activeTrancheMixes: {},
        activeTrancheGuestAssignments: {},
        activeTrancheGuestAssignmentDetails: {},
        closedTradeAllocations: {},
        guestPortfolioSnapshot: undefined,
        brokerAccountInfo: undefined,
        portfolioEquity: undefined,
        portfolioEquityUpdatedAt: undefined,
        brokerExecutedTrades: [],
        cashflows: [],
        closedHistory: [],
        tranches: [],
        cashStocks: [],
        selectedTicker: null,
        pendingMutation: null
      },
      event: {
        type: 'portfolio.reset',
        effectiveAt: context?.effectiveAt ?? now,
        note: 'Portfolio-owned state and history sidecars reset; append-only transaction journal retained.'
      }
    }), persist);

    if (!committed) {
      try {
        if (typeof localStorage !== 'undefined') {
          if (previousDeviceView === null) localStorage.removeItem('portfolio_active_view');
          else localStorage.setItem('portfolio_active_view', previousDeviceView);
        }
      } catch (error) {
        logSafeDiagnostic('error', 'browser-storage', error);
      }
    }
    return committed;
  }

    private readDeviceActiveView(): string | null {
    try {
      return typeof localStorage !== 'undefined' ? localStorage.getItem('portfolio_active_view') : null;
    } catch {
      return null;
    }
  }

  public setActiveView(view: string): void {
    const supportedViews = ['COMBINED', 'CASH_CUSHION', 'BALANCE', 'CLOSED_HISTORY', 'GUEST_HISTORY', 'SETTINGS'];
    const nextView = supportedViews.includes(view) || this.state.positions?.[view] ? view : 'COMBINED';
    const previousActiveView = this.state.activeView;

    // A desk selection is a device-local UI preference, not a portfolio mutation.
    // Preserve portfolio collection references and avoid normalization, full-state
    // serialization, and notifications to unrelated portfolio subscribers.
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('portfolio_active_view', nextView);
    } catch {
      // Navigation still works if browser storage is unavailable.
    }

    if (previousActiveView === nextView && this.state.selectedTicker === nextView) return;
    this.state = { ...this.state, activeView: nextView, selectedTicker: nextView };
    if (previousActiveView !== nextView) this.notifyActiveView();
  }

  public selectTicker(ticker: string | null): void {
    this.setState({
      selectedTicker: ticker,
      activeView: ticker || 'COMBINED'
    });
  }

  public updateAssumptions(rules: unknown): boolean {
    const mergedRules = normalizeBrokerAssumptions(
      rules,
      this.state.brokerAssumptions || DEFAULT_BROKER_ASSUMPTIONS
    );
    return this.update(
      (state) => ({ ...state, brokerAssumptions: mergedRules }),
      true,
      'durable',
      { brokerRules: mergedRules }
    );
  }

  /** Persist a rollover boundary through the canonical store. */
  public setLastRolloverTimestamp(timestamp: number): boolean {
    if (!Number.isFinite(timestamp) || timestamp <= 0) return false;
    return this.update((state) => ({
      ...state,
      lastRolloverTimestamp: timestamp
    }));
  }

  /**
   * Atomically commits accrued rollover debt and its accounting timestamp.
   * Realized charges are tracked separately only when no open investment can
   * carry the interest in the active-position calculations.
   */
  public applyRollover(
    compoundedDebt: number,
    interestAccrued: number,
    timestamp: number,
    recordAsRealized: boolean,
    context?: PortfolioTransactionContext
  ): boolean {
    if (![compoundedDebt, interestAccrued, timestamp].every(Number.isFinite) ||
      compoundedDebt < 0 || interestAccrued < 0 || timestamp <= 0) return false;

    const mutationContext: PortfolioTransactionContext = {
      ...context,
      idempotencyKey: context?.idempotencyKey ?? `rollover:${timestamp}`,
      requestFingerprint: createMutationFingerprint(['margin.interest', timestamp, compoundedDebt, interestAccrued, recordAsRealized ? 1 : 0]),
      actor: context?.actor ?? { type: 'system' },
      source: context?.source ?? 'rollover',
      effectiveAt: context?.effectiveAt ?? timestamp
    };

    return this.updateFinancialMutation(mutationContext, (state) => {
      if (!isValidSignedAccountBalance(state.balance)) return null;
      const nextState = {
        ...state,
        balance: compoundedDebt > 0 ? -compoundedDebt : 0,
        lastRolloverTimestamp: timestamp,
        realizedMarginCharged: Math.max(0, Number(state.realizedMarginCharged) || 0) +
          (recordAsRealized ? interestAccrued : 0)
      };
      return {
        state: nextState,
        event: {
          type: 'margin.interest',
          effectiveAt: timestamp,
          currency: 'USD',
          grossAmount: interestAccrued,
          marginDebtDelta: compoundedDebt - Math.abs(Number(state.balance) || 0),
          realizedMarginChargeDelta: recordAsRealized ? interestAccrued : 0,
          note: recordAsRealized ? 'Recorded as realized margin interest.' : 'Capitalized into margin debt.'
        }
      };
    });
  }

  /** Set the cash-cushion balance without changing margin debt. */
  public setFreeCash(amount: number, context?: PortfolioTransactionContext): boolean {
    const num = Number(amount);
    if (!Number.isFinite(num) || num < 0) {
      throw new Error('Free cash must be a finite non-negative amount.');
    }

    return this.updateFinancialMutation({
      ...context,
      requestFingerprint: createMutationFingerprint(['cash.set-free', num]),
      source: context?.source ?? 'manual-cash-adjustment',
      actor: context?.actor ?? { type: 'user' }
    }, (state) => {
      if (!isValidFreeCashInput(state.cashCushion?.freeCash)) return null;
      const previousCash = Math.max(0, Number(state.cashCushion?.freeCash) || 0);
      return {
        state: {
          ...state,
          cashBalance: num,
          cashCushion: {
            ...(state.cashCushion || { freeCash: 0, holdings: [] }),
            freeCash: num
          }
        },
        event: {
          type: 'cash.adjustment',
          effectiveAt: context?.effectiveAt ?? Date.now(),
          grossAmount: Math.abs(num - previousCash),
          cashDelta: num - previousCash,
          note: 'Free cash balance adjusted.'
        }
      };
    });
  }

  public setCashBalance(amount: number, context?: PortfolioTransactionContext): boolean {
    if (!Number.isFinite(amount)) return false;
    const num = amount;
    return this.updateFinancialMutation({
      ...context,
      requestFingerprint: createMutationFingerprint(['cash.set-balance', num]),
      source: context?.source ?? 'manual-cash-adjustment',
      actor: context?.actor ?? { type: 'user' }
    }, (state) => {
      if (!isValidFreeCashInput(state.cashCushion?.freeCash) ||
          !isValidSignedAccountBalance(state.balance)) return null;
      const previousCash = Math.max(0, Number(state.cashCushion?.freeCash) || 0);
      const previousDebt = Math.abs(Number(state.balance) || 0);
      const freeCash = Math.max(0, num);
      // A positive balance entry represents available cash and clears any old margin debt.
      const balance = num < 0 ? num : 0;
      const nextDebt = Math.abs(balance);
      return {
        state: {
          ...state,
          balance,
          cashBalance: freeCash,
          cashCushion: {
            ...(state.cashCushion || { freeCash: 0, holdings: [] }),
            freeCash
          }
        },
        event: {
          type: 'cash.adjustment',
          effectiveAt: context?.effectiveAt ?? Date.now(),
          grossAmount: Math.abs(freeCash - previousCash),
          cashDelta: freeCash - previousCash,
          marginDebtDelta: nextDebt - previousDebt,
          note: 'Cash balance manually adjusted.'
        }
      };
    });
  }

  public setMarginDebt(debtAmount: number, context?: PortfolioTransactionContext): boolean {
    const amount = Number(debtAmount);
    if (!Number.isFinite(amount)) return false;
    const debt = Math.abs(amount);
    return this.updateFinancialMutation({
      ...context,
      requestFingerprint: createMutationFingerprint(['margin.set-debt', debt]),
      source: context?.source ?? 'manual-margin-adjustment',
      actor: context?.actor ?? { type: 'user' }
    }, (state) => {
      if (!isValidSignedAccountBalance(state.balance)) return null;
      const previousDebt = Math.abs(Number(state.balance) || 0);
      return {
        state: {
          ...state,
          balance: -debt
        },
        event: {
          type: 'margin.adjustment',
          effectiveAt: context?.effectiveAt ?? Date.now(),
          grossAmount: Math.abs(debt - previousDebt),
          marginDebtDelta: debt - previousDebt,
          note: 'Margin debt balance adjusted.'
        }
      };
    });
  }

  /**
   * Reverse a balance-only manual adjustment without deleting its original
   * event. Trade, lot, closed-history and corporate-action reversals are
   * intentionally rejected until their cost-basis/P&L semantics are modeled.
   */
  /**
   * Record that a broker reconciliation finding was reviewed. This appends an
   * audit-only journal event and deliberately leaves every financial field
   * unchanged; it is not a correction, resolution or writeback command.
   */
  public recordReconciliationReview(
    section: 'activity' | 'quote',
    findingId: string,
    findingType: string,
    subject: string,
    reason: string
  ): boolean {
    const cleanFindingId = typeof findingId === 'string' ? findingId.trim() : '';
    const cleanFindingType = typeof findingType === 'string' ? findingType.trim() : '';
    const cleanSubject = typeof subject === 'string' ? subject.trim() : '';
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if ((section !== 'activity' && section !== 'quote') ||
      !cleanFindingId || cleanFindingId.length > 160 ||
      !cleanFindingType || cleanFindingType.length > 60 ||
      !cleanSubject || cleanSubject.length > 80 ||
      !cleanReason || cleanReason.length > 240) return false;

    const idempotencyKey = `reconciliation-review:${section}:${cleanFindingId}`;
    const requestFingerprint = createMutationFingerprint([
      'review', section, cleanFindingType, cleanSubject, cleanReason
    ]);
    const context: PortfolioTransactionContext = {
      idempotencyKey,
      requestFingerprint,
      actor: { type: 'user' },
      source: 'broker-reconciliation-review',
      effectiveAt: Date.now()
    };

    return this.updateFinancialMutation(context, (state) => ({
      // A fresh top-level object commits the audit event through the same
      // persistence-before-publication boundary as other store mutations.
      state: { ...state },
      event: {
        type: 'portfolio.reconciliation',
        effectiveAt: context.effectiveAt ?? Date.now(),
        note: `Reviewed ${section} finding ${cleanFindingId} (${cleanFindingType}) for ${cleanSubject}. Reason: ${cleanReason}`
      }
    }));
  }

  public reverseBalanceAdjustment(
    originalEventId: string,
    reason: string,
    context?: PortfolioTransactionContext
  ): boolean {
    const originalId = typeof originalEventId === 'string' ? originalEventId.trim() : '';
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if (!originalId || !cleanReason || cleanReason.length > 500) return false;

    const original = (this.state.transactionEvents || []).find((event) =>
      isPortfolioTransactionEvent(event) && event.id === originalId
    );
    if (!original ||
      (original.type !== 'cash.adjustment' && original.type !== 'margin.adjustment')) return false;

    const originalCashDelta = Number(original.cashDelta ?? 0);
    const originalDebtDelta = Number(original.marginDebtDelta ?? 0);
    if (![originalCashDelta, originalDebtDelta].every(Number.isFinite) ||
      (Math.abs(originalCashDelta) < 1e-10 && Math.abs(originalDebtDelta) < 1e-10)) return false;

    const requestFingerprint = createMutationFingerprint([
      'transaction.reversal.balance-adjustment',
      original.id,
      cleanReason
    ]);
    const previousReversal = (this.state.transactionEvents || []).find((event) =>
      isPortfolioTransactionEvent(event) &&
      event.type === 'correction' &&
      event.relatedEventId === original.id
    );
    if (previousReversal) {
      return previousReversal.requestFingerprint === requestFingerprint;
    }

    // Reject unsafe inverse deltas before entering updateFinancialMutation:
    // its generic no-op result is intentionally successful for idempotent
    // commands, while this API must report an unsafe reversal as false.
    const currentFreeCashValue = this.state.cashCushion?.freeCash;
    const currentBalanceValue = this.state.balance;
    if (typeof currentFreeCashValue !== 'number' || !Number.isFinite(currentFreeCashValue) ||
      currentFreeCashValue < 0 || typeof currentBalanceValue !== 'number' ||
      !Number.isFinite(currentBalanceValue)) return false;
    const currentFreeCash = currentFreeCashValue;
    const currentDebt = Math.abs(currentBalanceValue);
    const nextFreeCash = currentFreeCash - originalCashDelta;
    const nextDebt = currentDebt - originalDebtDelta;
    const tolerance = 1e-8;
    if (!Number.isFinite(nextFreeCash) || !Number.isFinite(nextDebt) ||
      nextFreeCash < -tolerance || nextDebt < -tolerance) return false;

    const mutationContext: PortfolioTransactionContext = {
      ...context,
      idempotencyKey: context?.idempotencyKey ?? `transaction-reversal:${original.id}`,
      requestFingerprint,
      actor: context?.actor ?? { type: 'user' },
      source: context?.source ?? 'transaction-reversal',
      effectiveAt: context?.effectiveAt ?? Date.now()
    };

    return this.updateFinancialMutation(mutationContext, (state) => {
      const journal = state.transactionEvents || [];
      const currentOriginal = journal.find((event) =>
        isPortfolioTransactionEvent(event) && event.id === original.id
      );
      if (!currentOriginal ||
        (currentOriginal.type !== 'cash.adjustment' && currentOriginal.type !== 'margin.adjustment') ||
        journal.some((event) =>
          isPortfolioTransactionEvent(event) &&
          event.type === 'correction' &&
          event.relatedEventId === currentOriginal.id
        )) return null;

      const cashDelta = Number(currentOriginal.cashDelta ?? 0);
      const debtDelta = Number(currentOriginal.marginDebtDelta ?? 0);
      if (![cashDelta, debtDelta].every(Number.isFinite) ||
        (Math.abs(cashDelta) < 1e-10 && Math.abs(debtDelta) < 1e-10)) return null;

      const currentFreeCashValue = state.cashCushion?.freeCash;
      const currentBalanceValue = state.balance;
      if (typeof currentFreeCashValue !== 'number' || !Number.isFinite(currentFreeCashValue) ||
        currentFreeCashValue < 0 || typeof currentBalanceValue !== 'number' ||
        !Number.isFinite(currentBalanceValue)) return null;
      const currentFreeCash = currentFreeCashValue;
      const currentDebt = Math.abs(currentBalanceValue);
      const nextFreeCash = currentFreeCash - cashDelta;
      const nextDebt = currentDebt - debtDelta;
      const tolerance = 1e-8;

      // A later transaction may already have spent the adjusted cash or repaid
      // the adjusted debt. Never create a negative balance to force a reversal.
      if (!Number.isFinite(nextFreeCash) || !Number.isFinite(nextDebt) ||
        nextFreeCash < -tolerance || nextDebt < -tolerance) return null;

      const freeCash = Math.max(0, Number(nextFreeCash.toFixed(8)));
      const debt = Math.max(0, Number(nextDebt.toFixed(8)));
      return {
        state: {
          ...state,
          balance: debt > 0 ? -debt : 0,
          cashBalance: freeCash,
          cashCushion: {
            ...(state.cashCushion || { freeCash: 0, holdings: [] }),
            freeCash
          }
        },
        event: {
          type: 'correction',
          effectiveAt: mutationContext.effectiveAt ?? Date.now(),
          ...(currentOriginal.ticker ? { ticker: currentOriginal.ticker } : {}),
          ...(currentOriginal.currency ? { currency: currentOriginal.currency } : {}),
          ...(currentOriginal.cashDelta !== undefined ? { cashDelta: -cashDelta } : {}),
          ...(currentOriginal.marginDebtDelta !== undefined ? { marginDebtDelta: -debtDelta } : {}),
          relatedEventId: currentOriginal.id,
          note: `Reversal of balance adjustment ${currentOriginal.id}: ${cleanReason}`
        }
      };
    });
  }

  public buyStock(
    ticker: string,
    shares: number,
    price: number,
    date?: string,
    pt?: number,
    context?: PortfolioTransactionContext
  ): boolean {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(shares) || shares <= 0 || !Number.isFinite(price) ||
      price <= 0 || !Number.isFinite(shares * price)) return false;

    const purchaseDate = date || todayIso();
    const parsedEffectiveAt = Date.parse(purchaseDate);
    const effectiveAt = context?.effectiveAt ??
      (Number.isFinite(parsedEffectiveAt) && parsedEffectiveAt > 0 ? parsedEffectiveAt : Date.now());
    // Generate the event and lot identity before the mutation callback so the
    // committed snapshot and journal event always refer to the same acquisition.
    const eventId = context?.eventId?.trim() || createPortfolioTransactionId();
    const lotId = `lot-${eventId}`;

    return this.updateFinancialMutation({
      ...context,
      eventId,
      effectiveAt,
      requestFingerprint: createMutationFingerprint(['trade.buy', clean, shares, price, purchaseDate]),
      source: context?.source ?? 'manual',
      actor: context?.actor ?? { type: 'user' }
    }, (state) => {
      if (!isValidSignedAccountBalance(state.balance) ||
          !isValidFreeCashInput(state.cashCushion?.freeCash)) return null;
      const totalVal = shares * price;

      // Extract broker commission rules with safe fallbacks.
      const rules = state.brokerAssumptions || DEFAULT_BROKER_ASSUMPTIONS;

      // One buyStock call represents one broker execution, so enforce the
      // minimum ticket commission here rather than recalculating across the position.
      const buyComm = Number(calculateCommission(
        shares, totalVal, resolveCommissionConfig(rules)
      ).toFixed(2));
      const totalOrderCost = totalVal + buyComm;
      if (!Number.isFinite(buyComm) || buyComm < 0 || !Number.isFinite(totalOrderCost)) return null;

      const positions = { ...(state.positions || {}) };
      const existingPos = positions[clean];
      const nextTranches: TrancheItem[] = [
        ...(existingPos?.tranches || []),
        { qty: shares, price, date: purchaseDate, buyCommission: buyComm, lotId }
      ];
      const nextShares = (Number(existingPos?.shares) || 0) + shares;
      const nextCommBuy = (Number(existingPos?.commBuy) || 0) + buyComm;
      const earliestPosDate =
        nextTranches
          .map((t) => t.date)
          .filter((d): d is string => Boolean(d))
          .sort()[0] || purchaseDate;

      positions[clean] = {
        ...existingPos,
        ticker: clean,
        shares: nextShares,
        // A confirmed execution price is newer than any previously fetched
        // quote. Invalidate quote metadata so an older in-flight response cannot
        // visually overwrite the latest trade.
        currentPrice: price,
        pt:
          pt !== undefined && Number.isFinite(pt) && pt > 0
            ? pt
            : existingPos?.pt || Number((price * 1.1).toFixed(2)),
        commBuy: nextCommBuy,
        startDate: earliestPosDate,
        tranches: nextTranches,
        quoteSource: 'Trade input',
        quoteUpdatedAt: undefined,
        quoteDetails: undefined,
        quoteRequestStartedAt: undefined,
        lastTradeAt: Date.now()
      } as PositionRecord;

      const allDates = Object.values(positions)
        .flatMap((p) => (p.tranches || []).map((t) => t.date))
        .filter((d): d is string => Boolean(d))
        .sort();
      const earliestPortfolioDate = allDates[0] || state.startDate || purchaseDate;

      const previousFreeCash = Math.max(0, Number(state.cashCushion?.freeCash) || 0);
      const previousDebt = Math.abs(Number(state.balance) || 0);
      let freeCash = previousFreeCash;
      let currentDebt = previousDebt;

      if (!Number.isFinite(nextShares) || !Number.isFinite(nextCommBuy) ||
        !Number.isFinite(currentDebt) || !Number.isFinite(freeCash)) return null;

      if (freeCash >= totalOrderCost) {
        freeCash -= totalOrderCost;
      } else {
        const remainingCost = totalOrderCost - freeCash;
        freeCash = 0;
        currentDebt += remainingCost;
      }
      if (!Number.isFinite(currentDebt) || !Number.isFinite(freeCash)) return null;

      return {
        state: {
          ...state,
          positions,
          startDate: earliestPortfolioDate,
          activeView: clean,
          balance: currentDebt > 0 ? -currentDebt : 0,
          cashBalance: freeCash,
          cashCushion: {
            ...(state.cashCushion || { freeCash: 0, holdings: [] }),
            freeCash
          }
        },
        event: {
          type: 'trade.buy',
          effectiveAt,
          ticker: clean,
          lotId,
          acquisitionDate: purchaseDate,
          quantity: shares,
          positionQuantityDelta: shares,
          unitPrice: price,
          grossAmount: totalVal,
          fees: buyComm,
          cashDelta: freeCash - previousFreeCash,
          marginDebtDelta: currentDebt - previousDebt
        }
      };
    });
  }

  public addTranche(
    ticker: string,
    tranche: { shares: number; entryPrice: number; purchaseDate?: string; targetPrice?: number },
    context?: PortfolioTransactionContext
  ): boolean {
    return this.buyStock(
      ticker,
      Number(tranche.shares) || 0,
      Number(tranche.entryPrice) || 0,
      tranche.purchaseDate,
      tranche.targetPrice,
      context
    );
  }

  public removeTranche(
    ticker: string,
    trancheId: string,
    context?: PortfolioTransactionContext
  ): boolean {
    const clean = ticker.trim().toUpperCase();
    const prefix = clean ? `${clean}-` : '';
    if (!prefix || !trancheId.startsWith(prefix)) return false;

    const indexText = trancheId.slice(prefix.length);
    if (!/^\d+$/.test(indexText)) return false;
    const idxToRemove = Number(indexText);
    const position = this.state.positions?.[clean];
    const tranche = position?.tranches?.[idxToRemove];
    if (!position || !tranche) return false;

    const requestFingerprint = createMutationFingerprint([
      'position.adjustment.remove-tranche',
      clean,
      trancheId,
      tranche.qty,
      tranche.price,
      tranche.date
    ]);
    return this.updateFinancialMutation({
      ...context,
      requestFingerprint,
      source: context?.source ?? 'manual-position-correction',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt: context?.effectiveAt ?? Date.now()
    }, (state) => {
      const positions = { ...(state.positions || {}) };
      const pos = positions[clean];
      if (!pos || !Array.isArray(pos.tranches) || idxToRemove >= pos.tranches.length) return null;

      const removed = pos.tranches[idxToRemove];
      const nextTranches = pos.tranches.filter((_, index) => index !== idxToRemove);
      if (nextTranches.length === pos.tranches.length) return null;

      if (nextTranches.length === 0) {
        delete positions[clean];
      } else {
        const nextShares = nextTranches.reduce((sum, item) => sum + item.qty, 0);
        positions[clean] = {
          ...pos,
          shares: nextShares,
          tranches: nextTranches
        };
      }

      return {
        state: { ...state, positions },
        event: {
          type: 'position.adjustment',
          effectiveAt: context?.effectiveAt ?? Date.now(),
          ticker: clean,
          quantity: removed.qty,
          positionQuantityDelta: -removed.qty,
          unitPrice: removed.price,
          note: `Active tranche ${trancheId} removed from tracking; no sale proceeds or cash settlement were recorded.`
        }
      };
    });
  }

    public sellStock(
    ticker: string,
    sharesToSell: number | 'ALL',
    sellPrice: number,
    date?: string,
    context?: PortfolioTransactionContext
  ): boolean {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(sellPrice) || sellPrice <= 0 ||
      (sharesToSell !== 'ALL' && (!Number.isFinite(sharesToSell) || sharesToSell <= 0))) return false;

    const exitDate = date || todayIso();
    const parsedEffectiveAt = Date.parse(exitDate);
    const effectiveAt = context?.effectiveAt ??
      (Number.isFinite(parsedEffectiveAt) && parsedEffectiveAt > 0 ? parsedEffectiveAt : Date.now());
    const requestFingerprint = createMutationFingerprint([
      'trade.sell',
      clean,
      sharesToSell === 'ALL' ? 'ALL' : sharesToSell,
      sellPrice,
      exitDate
    ]);
    // Generate the journal event identity before the atomic sale mutation so
    // the closed-history row can link back to its exact immutable trade.sell event.
    const eventId = context?.eventId?.trim() || createPortfolioTransactionId();
    const transactionContext: PortfolioTransactionContext = {
      ...context,
      eventId,
      effectiveAt,
      requestFingerprint,
      source: context?.source ?? 'manual',
      actor: context?.actor ?? { type: 'user' }
    };
    const previouslyApplied = this.findAppliedTransaction(transactionContext);
    if (previouslyApplied) {
      return previouslyApplied.type === 'trade.sell' &&
        previouslyApplied.requestFingerprint === requestFingerprint;
    }

    const previousState = this.state;
    this.applyMarginSale(clean, sharesToSell, sellPrice, exitDate, { transactionContext });
    return this.state !== previousState;
  }

  private applyMarginSale(
    ticker: string,
    sharesToSell: number | 'ALL',
    sellPrice: number,
    date?: string,
    options: { closedAt?: number; transactionContext?: PortfolioTransactionContext } = {}
  ): { ticker: string; sharesSold: number; remainingShares: number; netProceeds: number; debtRepaid: number; cashSurplus: number } | null {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(sellPrice) || sellPrice <= 0) return null;
    if (sharesToSell !== 'ALL' && (!Number.isFinite(sharesToSell) || sharesToSell <= 0)) return null;

    let result: { ticker: string; sharesSold: number; remainingShares: number; netProceeds: number; debtRepaid: number; cashSurplus: number } | null = null;

    const committed = this.updateFinancialMutation(options.transactionContext, (state) => {
      if (!isValidSignedAccountBalance(state.balance) ||
          !isValidFreeCashInput(state.cashCushion?.freeCash)) return null;
      const positions = { ...(state.positions || {}) };
      const pos = positions[clean];
      if (!pos || !Number.isFinite(pos.shares) || pos.shares <= 0) return null;
      if (sharesToSell !== 'ALL' && sharesToSell - pos.shares > 1e-8) return null;

      // A tolerance accepts insignificant floating-point noise at the boundary;
      // clamp that noise so the closed ledger can never exceed owned shares.
      const actualSold = sharesToSell === 'ALL' ? pos.shares : Math.min(pos.shares, sharesToSell);
      if (actualSold <= 0 || !Number.isFinite(actualSold * sellPrice)) return null;

      const rules = state.brokerAssumptions || DEFAULT_BROKER_ASSUMPTIONS;
      // Fail closed for legacy or corrupted records without a trustworthy
      // acquisition ledger. A live quote is never a purchase-price source.
      const validatedCostBasis = validateSaleCostBasisTranches(
        pos.tranches,
        pos.shares,
        Number(pos.commBuy ?? 0),
        clean
      );
      const origTranches = validatedCostBasis.tranches as TrancheItem[];
      const earliestBuyDate =
        origTranches[0]?.date || pos.startDate || state.startDate || todayIso();

      const allocation = allocateFifoSaleTranches(
        origTranches,
        actualSold,
        pos.shares,
        validatedCostBasis.aggregateBuyCommission
      );
      const { soldCostBasis, buyCommissionAllocated: buyCommAllocated, remainingTranches: updatedTranches } = allocation;

      const sellProceeds = actualSold * sellPrice;
      const sellComm = calculateSaleCommission(actualSold, sellProceeds, rules);
      if (!Number.isFinite(sellComm) || sellComm < 0) return null;

      const accounting = calculateSaleAccounting({
        tranches: origTranches,
        positions,
        positionShares: pos.shares,
        sharesSold: actualSold,
        balance: state.balance,
        brokerAssumptions: rules,
        positionMarginCharged: pos.marginCharged,
        sellProceeds,
        soldCostBasis,
        buyCommissionAllocated: buyCommAllocated,
        sellCommission: sellComm
      });
      const {
        marginInterestAllocated,
        totalCommissions,
        grossProfit,
        netProfit,
        netCashProceeds
      } = accounting;
      if (![marginInterestAllocated, totalCommissions, grossProfit, netProfit, netCashProceeds]
        .every(Number.isFinite)) return null;

      const lotAllocations = buildSaleLotJournalAllocations({
        soldLots: allocation.soldLots,
        sellPrice,
        sellCommission: sellComm,
        financingCost: marginInterestAllocated,
        totalRealizedPnl: netProfit
      });

      const totalDebt = Math.abs(Number(state.balance) || 0);
      const previousFreeCash = Math.max(0, Number(state.cashCushion?.freeCash) || 0);
      const settlement = settleSaleProceeds(
        totalDebt,
        previousFreeCash,
        netCashProceeds
      );
      if (![settlement.remainingDebt, settlement.debtRepaid, settlement.cashSurplus, settlement.freeCash]
        .every(Number.isFinite)) return null;
      const currentDebt = settlement.remainingDebt;
      const freeCash = settlement.freeCash;

      const remainingShares = pos.shares - actualSold;
      if (remainingShares <= 0 || updatedTranches.length === 0) {
        delete positions[clean];
      } else {
        const remainingPosition = {
          ...pos,
          shares: remainingShares,
          commBuy: Math.max(0, validatedCostBasis.aggregateBuyCommission - buyCommAllocated),
          tranches: updatedTranches
        };
        // The sold slice has been realized below; do not carry a one-shot
        // margin charge forward and count it again on the next partial exit.
        delete remainingPosition.marginCharged;
        positions[clean] = remainingPosition;
      }

      const exitDateStr = date || todayIso();
      const exitTimestamp = new Date(exitDateStr).getTime();
      const requestedClosedAt = Number(options.closedAt);
      const fallbackTimestamp = Number.isFinite(requestedClosedAt) && requestedClosedAt > 0
        ? 0
        : Number.isFinite(exitTimestamp) ? 0 : Date.now();
      const closedTimestamp = resolveClosedTradeTimestamp(
        requestedClosedAt,
        exitTimestamp,
        fallbackTimestamp
      );

      const closedRecord = createClosedTradeRecord({
        id: `${clean}-${Date.now()}`,
        transactionEventId: options.transactionContext?.eventId,
        ticker: clean,
        shares: actualSold,
        soldCostBasis,
        sellPrice,
        buyDate: earliestBuyDate,
        sellDate: exitDateStr,
        closedTimestamp,
        grossProfit,
        commissions: totalCommissions,
        marginInterest: marginInterestAllocated,
        netProfit
      });

      const nextActiveView = positions[clean] ? clean : 'COMBINED';
      result = {
        ticker: clean,
        sharesSold: actualSold,
        remainingShares: Math.max(0, Number(remainingShares) || 0),
        netProceeds: netCashProceeds,
        debtRepaid: settlement.debtRepaid,
        cashSurplus: settlement.cashSurplus
      };

      return {
        state: {
          ...state,
          positions,
          activeView: nextActiveView,
          selectedTicker: nextActiveView === 'COMBINED' ? null : state.selectedTicker,
          balance: currentDebt > 0 ? -currentDebt : 0,
          cashBalance: freeCash,
          cashCushion: {
            ...(state.cashCushion || { freeCash: 0, holdings: [] }),
            freeCash
          },
          realizedMarginCharged: Math.max(0, Number(state.realizedMarginCharged) || 0) + marginInterestAllocated,
          closedTrades: [closedRecord, ...(state.closedTrades || [])]
        },
        event: {
          type: 'trade.sell',
          effectiveAt: options.transactionContext?.effectiveAt ?? closedTimestamp,
          ticker: clean,
          quantity: actualSold,
          positionQuantityDelta: -actualSold,
          unitPrice: sellPrice,
          grossAmount: sellProceeds,
          fees: totalCommissions,
          financingCost: marginInterestAllocated,
          cashDelta: freeCash - previousFreeCash,
          marginDebtDelta: currentDebt - totalDebt,
          netAmount: netCashProceeds,
          realizedPnl: netProfit,
          lotAllocations
        }
      };
    });

    return committed ? result : null;
  }

  /**
   * Applies volatile market data to the latest in-memory snapshot.
   * Durable callers explicitly persist their surrounding portfolio action.
   */
  public updateLiveQuote(
    ticker: string,
    quote: { price?: number; currentPrice?: number; quoteUpdatedAt?: number; quoteSource?: string; quoteDetails?: Record<string, unknown>; requestStartedAt?: number; requestSequence?: number }
  ): boolean {
    const clean = ticker.trim().toUpperCase();
    const price = Number(quote.currentPrice ?? quote.price);
    if (!clean || !Number.isFinite(price) || price <= 0) return false;
    const receivedAt = Date.now();
    const requestStartedAt = quote.requestStartedAt ?? receivedAt;
    const quoteUpdatedAt = quote.quoteUpdatedAt ?? receivedAt;
    const quoteSource = quote.quoteSource ?? 'Live quote';

    let accepted = false;
    const committed = this.update((latestState) => {
      const positions = { ...(latestState.positions || {}) };
      const position = positions[clean];
      const cashHoldings = [...(latestState.cashCushion?.holdings || [])];
      const hasMatchingCashHolding = cashHoldings.some((holding) => holding.ticker.toUpperCase() === clean);
      const cashStocks = [...(latestState.cashStocks || [])];
      const hasMatchingCashStock = cashStocks.some((holding) => holding.ticker.toUpperCase() === clean);
      const guestPortfolioSnapshot = latestState.guestPortfolioSnapshot;
      const hasMatchingGuestTranche = Boolean(guestPortfolioSnapshot?.tranches.some(
        (tranche) => tranche.ticker.trim().toUpperCase() === clean
      ));
      const latestRequestStartedAt = Math.max(
        Number(position?.quoteRequestStartedAt) || 0,
        ...cashHoldings.filter((holding) => holding.ticker.toUpperCase() === clean)
          .map((holding) => Number(holding.quoteRequestStartedAt) || 0),
        ...cashStocks.filter((holding) => holding.ticker.toUpperCase() === clean)
          .map((holding) => Number(holding.quoteRequestStartedAt) || 0)
      );
      const requestSequence = quote.requestSequence ?? (Number(quote.quoteDetails?.requestSequence) || undefined);
      const latestRequestSequence = Math.max(
        Number(position?.quoteRequestSequence) || 0,
        ...cashHoldings.filter((holding) => holding.ticker.toUpperCase() === clean)
          .map((holding) => Number(holding.quoteRequestSequence) || 0),
        ...cashStocks.filter((holding) => holding.ticker.toUpperCase() === clean)
          .map((holding) => Number(holding.quoteRequestSequence) || 0)
      );
      const latestSourceTimestamp = Math.max(
        Number(position?.quoteDetails?.sourceTimestamp) || 0,
        ...cashHoldings.filter((holding) => holding.ticker.toUpperCase() === clean)
          .map((holding) => Number(holding.quoteDetails?.sourceTimestamp) || 0),
        ...cashStocks.filter((holding) => holding.ticker.toUpperCase() === clean)
          .map((holding) => Number((holding as any).quoteDetails?.sourceTimestamp) || 0),
        ...(guestPortfolioSnapshot?.tranches || [])
          .filter((tranche) => tranche.ticker.trim().toUpperCase() === clean)
          .map((tranche) => Number((tranche as any).quoteDetails?.sourceTimestamp) || 0)
      );
      const incomingSourceTimestamp = Number(quote.quoteDetails?.sourceTimestamp) || 0;


      // Request start time is the primary ordering signal. The sequence only
      // breaks ties for requests started in the same millisecond; it can reset
      // across page loads and must never make a later request look older.
      const hasRequestStartTime = quote.requestStartedAt !== undefined;
      const isOlderRequest = hasRequestStartTime
        ? requestStartedAt < latestRequestStartedAt ||
          (requestStartedAt === latestRequestStartedAt &&
            latestRequestSequence > 0 &&
            (requestSequence === undefined || requestSequence < latestRequestSequence))
        : requestSequence !== undefined &&
          latestRequestSequence > 0 &&
          requestSequence < latestRequestSequence;

      if (isOlderRequest) {
        return latestState;
      }
      // Request order protects against async races; source time separately
      // protects against a later response carrying an older market observation.
      // A persistent WebSocket delivers quote events in connection order.
      // Once a new q event arrives, its local arrival order is authoritative:
      // provider ltt timestamps can repeat or regress across reconnects/timezone
      // boundaries, but must not prevent the latest received tick rewriting the
      // ticker's local price and quote metadata. Keep source-time rejection for
      // one-shot HTTP/provider responses, where responses can complete out of order.
      const isLiveWebSocketTick = quote.quoteDetails?.transport === 'websocket';
      if (
        !isLiveWebSocketTick &&
        incomingSourceTimestamp > 0 &&
        latestSourceTimestamp > 0 &&
        incomingSourceTimestamp < latestSourceTimestamp
      ) {
        return latestState;
      }
      if (
        position &&
        quote.requestStartedAt !== undefined &&
        Number(position.lastTradeAt || 0) > quote.requestStartedAt
      ) {
        return latestState;
      }

      const matchingQuoteRecords = [
        ...(position ? [{
          currentPrice: position.currentPrice,
          quoteSource: position.quoteSource,
          quoteUpdatedAt: position.quoteUpdatedAt,
          quoteRequestStartedAt: position.quoteRequestStartedAt,
          quoteRequestSequence: position.quoteRequestSequence
        }] : []),
        ...cashHoldings.filter((holding) => holding.ticker.toUpperCase() === clean).map((holding) => ({
          currentPrice: holding.currentPrice ?? holding.price,
          quoteSource: holding.quoteSource,
          quoteUpdatedAt: holding.quoteUpdatedAt,
          quoteRequestStartedAt: holding.quoteRequestStartedAt,
          quoteRequestSequence: holding.quoteRequestSequence
        })),
        ...cashStocks.filter((holding) => holding.ticker.toUpperCase() === clean).map((holding) => ({
          currentPrice: holding.currentPrice,
          quoteSource: (holding as { quoteSource?: string }).quoteSource,
          quoteUpdatedAt: holding.quoteUpdatedAt,
          quoteRequestStartedAt: holding.quoteRequestStartedAt,
          quoteRequestSequence: holding.quoteRequestSequence
        }))
      ];
      if (
        quote.quoteDetails === undefined &&
        quote.quoteSource &&
        matchingQuoteRecords.length > 0 &&
        matchingQuoteRecords.every((record) =>
          record.currentPrice === price &&
          record.quoteSource === quoteSource &&
          record.quoteUpdatedAt === quoteUpdatedAt &&
          record.quoteRequestStartedAt === requestStartedAt &&
          (requestSequence === undefined || record.quoteRequestSequence === requestSequence)
        )
          && (guestPortfolioSnapshot?.tranches || [])
            .filter((tranche) => tranche.ticker.trim().toUpperCase() === clean)
            .every((tranche) =>
              tranche.marketPrice === price &&
              tranche.marketValue === price * tranche.quantity
            )
      ) {
        return latestState;
      }

      const positionQuoteDetails = position
        ? mergeLiveQuoteDetails(position.quoteDetails, quote.quoteDetails, position.currentPrice, price)
        : undefined;
      if (position) {
        positions[clean] = {
          ...position,
          currentPrice: price,
          quoteUpdatedAt,
          quoteRequestStartedAt: requestStartedAt,
          ...(requestSequence !== undefined ? { quoteRequestSequence: requestSequence } : {}),
          quoteSource: quote.quoteSource ?? 'Live quote',
          ...(quote.requestStartedAt === undefined && quote.quoteSource === 'Manual'
            ? { lastTradeAt: requestStartedAt }
            : {}),
          ...(positionQuoteDetails ? { quoteDetails: positionQuoteDetails } : {})
        };
      }

      const updatedCashHoldings = cashHoldings.map((holding) => {
        if (holding.ticker.toUpperCase() !== clean) return holding;
        const quoteDetails = mergeLiveQuoteDetails(
          holding.quoteDetails,
          quote.quoteDetails,
          holding.currentPrice ?? holding.price,
          price
        );
        return {
          ...holding,
          currentPrice: price,
          price,
          quoteUpdatedAt,
          quoteRequestStartedAt: requestStartedAt,
          ...(requestSequence !== undefined ? { quoteRequestSequence: requestSequence } : {}),
          quoteSource: quote.quoteSource ?? 'Live quote',
          ...(quoteDetails ? { quoteDetails } : {})
        };
      });
      const updatedCashStocks = cashStocks.map((holding) => {
        if (holding.ticker.toUpperCase() !== clean) return holding;
        const quoteDetails = mergeLiveQuoteDetails(
          holding.quoteDetails,
          quote.quoteDetails,
          holding.currentPrice,
          price
        );
        return {
          ...holding,
          currentPrice: price,
          quoteUpdatedAt,
          quoteRequestStartedAt: requestStartedAt,
          ...(requestSequence !== undefined ? { quoteRequestSequence: requestSequence } : {}),
          quoteSource: quote.quoteSource ?? 'Live quote',
          ...(quoteDetails ? { quoteDetails } : {})
        };
      });
      // Guest Balance cards read cashCushion.holdings, while the standalone LOTS
      // desk reads guestPortfolioSnapshot.tranches. Keep both projections on the
      // same accepted quote so LOTS market values do not remain at admin-publish time.
      const updatedGuestPortfolioSnapshot = hasMatchingGuestTranche && guestPortfolioSnapshot
        ? {
          ...guestPortfolioSnapshot,
          tranches: guestPortfolioSnapshot.tranches.map((tranche) => {
            if (tranche.ticker.trim().toUpperCase() !== clean) return tranche;
            const quoteDetails = mergeLiveQuoteDetails(
              tranche.quoteDetails,
              quote.quoteDetails,
              tranche.marketPrice,
              price
            );
            return {
              ...tranche,
              marketPrice: price,
              marketValue: price * tranche.quantity,
              ...(quoteDetails ? { quoteDetails } : {})
            };
          })
        }
        : guestPortfolioSnapshot;

      if (!position && !hasMatchingCashHolding && !hasMatchingCashStock && !hasMatchingGuestTranche) return latestState;

      accepted = true;
      return {
        ...latestState,
        positions,
        cashStocks: updatedCashStocks,
        ...(updatedGuestPortfolioSnapshot ? { guestPortfolioSnapshot: updatedGuestPortfolioSnapshot } : {}),
        cashCushion: {
          ...(latestState.cashCushion || { freeCash: 0, holdings: [] }),
          holdings: updatedCashHoldings
        }
      };
    }, false, 'live-quote');
    return accepted && committed;
  }

  public updatePrice(ticker: string, price: number): boolean {
    return this.updateLiveQuote(ticker, { price, quoteSource: 'Manual' });
  }

  public updateTargetPrice(ticker: string, pt: number): boolean {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(pt) || pt <= 0 ) return false;

    return this.update((state) => {
      const positions = { ...(state.positions || {}) };
      if (!positions[clean]) return state;
      positions[clean] = {
        ...positions[clean],
        pt
      };
      return {
        ...state,
        positions
      };
    });
  }

  /**
   * Adds shares to a cash-cushion holding while keeping the holding mutation
   * inside the canonical store. A missing/invalid manual price preserves the
   * existing quote (or initializes a new holding at zero until quote refresh).
   */
  public addCashHolding(
    ticker: string,
    shares: number,
    price = 0,
    context?: PortfolioTransactionContext
  ): { ticker: string; shares: number; price: number } | null {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(shares) || shares <= 0) return null;

    const manualPrice = Number(price);
    const hasManualPrice = Number.isFinite(manualPrice) && manualPrice > 0;
    const effectiveAt = context?.effectiveAt ?? Date.now();
    if (!Number.isSafeInteger(effectiveAt) || effectiveAt <= 0 ||
      (hasManualPrice && !Number.isFinite(shares * manualPrice))) return null;
    const acquisitionDateValue = new Date(effectiveAt);
    if (!Number.isFinite(acquisitionDateValue.getTime())) return null;
    const acquisitionDate = acquisitionDateValue.toISOString().slice(0, 10);
    const eventId = context?.eventId?.trim() || createPortfolioTransactionId();
    const lotId = hasManualPrice ? `cash-lot-${eventId}` : undefined;
    const currentHoldings = this.state.cashCushion?.holdings || [];
    const existing = currentHoldings.find((holding) => holding.ticker.trim().toUpperCase() === clean);
    const resolvedPrice = hasManualPrice ? manualPrice : Number(existing?.price) || 0;
    const requestFingerprint = createMutationFingerprint([
      'cash-holding.buy',
      clean,
      shares,
      hasManualPrice ? manualPrice : null
    ]);

    const committed = this.updateFinancialMutation({
      ...context,
      eventId,
      requestFingerprint,
      source: context?.source ?? 'manual-cash-holding',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt
    }, (state) => {
      const holdings = [...(state.cashCushion?.holdings || [])];
      const existingIndex = holdings.findIndex(
        (holding) => holding.ticker.trim().toUpperCase() === clean
      );

      const previous = existingIndex >= 0 ? holdings[existingIndex] : undefined;
      const previousShares = Number(previous?.shares) || 0;
      const nextShares = previousShares + shares;
      if (!Number.isFinite(nextShares) || nextShares <= 0) return null;
      const rawPreviousLots = Array.isArray(previous?.lots) ? previous.lots : [];
      const previousLotsAreValid = rawPreviousLots.every((lot) =>
        typeof lot?.lotId === 'string' && Boolean(lot.lotId.trim()) &&
        Number.isFinite(lot.qty) && lot.qty > 0 &&
        Number.isFinite(lot.price) && lot.price > 0 &&
        typeof lot.date === 'string' && Boolean(lot.date.trim()) &&
        Number.isFinite(lot.acquiredAt) && lot.acquiredAt > 0 &&
        Number.isFinite(lot.buyCommission) && lot.buyCommission >= 0
      );
      const previousLots = previousLotsAreValid ? rawPreviousLots : [];
      const nextLot: CashStockLot | undefined = hasManualPrice && lotId ? {
        lotId,
        qty: shares,
        price: manualPrice,
        date: acquisitionDate,
        acquiredAt: effectiveAt,
        // This manual command does not charge a buy-side commission.
        buyCommission: 0
      } : undefined;
      const nextLots = nextLot ? [...previousLots, nextLot] : [...previousLots];
      const knownLotQuantity = nextLots.reduce((sum, lot) => sum + lot.qty, 0);
      const lotsCoverHolding = nextLots.length > 0 &&
        Math.abs(knownLotQuantity - nextShares) <= 1e-8;
      const averagePrice = lotsCoverHolding
        ? Number((nextLots.reduce((sum, lot) => sum + lot.qty * lot.price, 0) / nextShares).toFixed(8))
        : null;
      const nextHolding: CashStockHolding = {
        ...(previous || {}),
        ticker: clean,
        shares: nextShares,
        ...(nextLots.length ? { lots: nextLots } : { lots: undefined }),
        averagePrice,
        ...(hasManualPrice
          ? { price: manualPrice, currentPrice: manualPrice }
          : existingIndex >= 0
            ? {}
            : { price: resolvedPrice })
      };
      if (existingIndex >= 0) holdings[existingIndex] = nextHolding;
      else holdings.push(nextHolding);

      return {
        state: {
          ...state,
          cashCushion: {
            ...(state.cashCushion || { freeCash: 0, holdings: [] }),
            holdings
          }
        },
        event: {
          type: 'cash-holding.buy',
          effectiveAt,
          ticker: clean,
          quantity: shares,
          cashHoldingQuantityDelta: shares,
          ...(hasManualPrice ? {
            lotId,
            acquisitionDate,
            unitPrice: manualPrice,
            grossAmount: shares * manualPrice,
            fees: 0
          } : {}),
          cashDelta: 0,
          note: hasManualPrice
            ? 'App-recorded cash-holding acquisition lot created from a manually supplied entry price. No buy-side commission or free-cash settlement is modeled.'
            : 'Cash-cushion holding quantity added without an execution price; no acquisition lot or cost basis is inferred.'
        }
      };
    });

    return committed ? { ticker: clean, shares, price: resolvedPrice } : null;
  }

    /** Legacy compatibility wrapper; the canonical mutation is addCashHolding. */
  public addCashStock(ticker: string, shares: number, price: number): boolean {
    if (!Number.isFinite(price) || price <= 0 ) return false;
    return this.addCashHolding(ticker, shares, price) !== null;
  }

  public removeCashStock(
    indexOrTicker: number | string,
    context?: PortfolioTransactionContext
  ): boolean {
    const commandReference = typeof indexOrTicker === 'number'
      ? `index:${indexOrTicker}`
      : `ticker:${indexOrTicker.trim().toUpperCase()}`;
    const requestFingerprint = createMutationFingerprint([
      'cash-holding.adjustment.remove',
      commandReference
    ]);
    // A successful retry may reach this method after the holding has already
    // disappeared. Consult the event key before the existence check so the
    // same confirmed command is reported as an idempotent success.
    const previous = context?.idempotencyKey
      ? this.findAppliedTransaction({ ...context, requestFingerprint })
      : undefined;
    if (previous) {
      return previous.type === 'cash-holding.adjustment' &&
        previous.requestFingerprint === requestFingerprint;
    }

    const holdings = this.state.cashCushion?.holdings || [];
    const target = typeof indexOrTicker === 'number'
      ? (Number.isInteger(indexOrTicker) && indexOrTicker >= 0 ? holdings[indexOrTicker] : undefined)
      : holdings.find((holding) => holding.ticker.trim().toUpperCase() === indexOrTicker.trim().toUpperCase());
    if (!target) return false;

    const clean = target.ticker.trim().toUpperCase();
    const targetIndex = typeof indexOrTicker === 'number'
      ? indexOrTicker
      : holdings.findIndex((holding) => holding.ticker.trim().toUpperCase() === clean);
    const quantity = Number(target.shares) || 0;

    return this.updateFinancialMutation({
      ...context,
      requestFingerprint,
      source: context?.source ?? 'manual-cash-holding-correction',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt: context?.effectiveAt ?? Date.now()
    }, (state) => {
      const nextHoldings = [...(state.cashCushion?.holdings || [])];
      if (targetIndex < 0 || targetIndex >= nextHoldings.length) return null;
      const current = nextHoldings[targetIndex];
      if (!current || current.ticker.trim().toUpperCase() !== clean) return null;
      nextHoldings.splice(targetIndex, 1);
      return {
        state: {
          ...state,
          cashCushion: {
            ...(state.cashCushion || { freeCash: 0, holdings: [] }),
            holdings: nextHoldings
          }
        },
        event: {
          type: 'cash-holding.adjustment',
          effectiveAt: context?.effectiveAt ?? Date.now(),
          ticker: clean,
          ...(quantity > 0 ? { quantity, cashHoldingQuantityDelta: -quantity } : {}),
          note: 'Cash-cushion holding removed from tracking; no sale proceeds or cash settlement were recorded.'
        }
      };
    });
  }

    /**
   * Sells a cash-cushion holding as one atomic balance transition. Unlike a
   * margin-position exit, this does not create a margin closed-trade record.
   */
  public sellCashHolding(
    ticker: string,
    sharesToSell: number,
    sellPrice: number,
    context?: PortfolioTransactionContext
  ): { ticker: string; sharesSold: number; remainingShares: number; netProceeds: number; debtRepaid: number; cashSurplus: number } | null {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(sharesToSell) || sharesToSell <= 0 ||
      !Number.isFinite(sellPrice) || sellPrice <= 0 ||
      !Number.isFinite(sharesToSell * sellPrice)) return null;

    const requestFingerprint = createMutationFingerprint([
      'cash-holding.sell',
      clean,
      sharesToSell,
      sellPrice
    ]);
    const transactionContext: PortfolioTransactionContext = {
      ...context,
      requestFingerprint,
      source: context?.source ?? 'manual-cash-holding',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt: context?.effectiveAt ?? Date.now()
    };
    const previouslyApplied = this.findAppliedTransaction(transactionContext);
    if (previouslyApplied) {
      if (previouslyApplied.type !== 'cash-holding.sell' ||
        previouslyApplied.requestFingerprint !== requestFingerprint) return null;
      const debtDelta = Number(previouslyApplied.marginDebtDelta) || 0;
      return {
        ticker: clean,
        sharesSold: Number(previouslyApplied.quantity) || 0,
        remainingShares: Number(this.state.cashCushion?.holdings.find(
          (holding) => holding.ticker.trim().toUpperCase() === clean
        )?.shares) || 0,
        netProceeds: Number(previouslyApplied.netAmount) || 0,
        debtRepaid: Math.max(0, -debtDelta),
        cashSurplus: Math.max(0, Number(previouslyApplied.cashDelta) || 0)
      };
    }

    let result: { ticker: string; sharesSold: number; remainingShares: number; netProceeds: number; debtRepaid: number; cashSurplus: number } | null = null;

    const committed = this.updateFinancialMutation(transactionContext, (state) => {
      if (!isValidSignedAccountBalance(state.balance) ||
          !isValidFreeCashInput(state.cashCushion?.freeCash)) return null;
      const holdings = [...(state.cashCushion?.holdings || [])];
      const holdingIndex = holdings.findIndex(
        (holding) => holding.ticker.trim().toUpperCase() === clean
      );
      if (holdingIndex < 0) return null;

      const holding = holdings[holdingIndex];
      const availableShares = Number(holding.shares) || 0;
      const actualSold = Math.min(availableShares, sharesToSell);
      if (actualSold <= 0) return null;

      const grossProceeds = actualSold * sellPrice;
      if (!Number.isFinite(grossProceeds)) return null;
      const rules = state.brokerAssumptions || DEFAULT_BROKER_ASSUMPTIONS;
      const sellCommission = calculateSaleCommission(actualSold, grossProceeds, rules);
      const netProceeds = Number((grossProceeds - sellCommission).toFixed(2));
      if (!Number.isFinite(netProceeds) || netProceeds < 0) return null;

      let lotAllocations: ReturnType<typeof buildSaleLotJournalAllocations> | undefined;
      let realizedPnl: number | undefined;
      let remainingLots: CashStockLot[] | undefined;
      const sourceLots: CashStockLot[] = Array.isArray(holding.lots) ? holding.lots : [];
      const sourceLotQuantity = sourceLots.reduce((sum, lot) =>
        sum + (Number.isFinite(Number(lot?.qty)) ? Number(lot.qty) : 0), 0);
      const hasCompleteLots = sourceLots.length > 0 &&
        Math.abs(sourceLotQuantity - availableShares) <= Math.max(1e-8, availableShares * 1e-8) &&
        sourceLots.every((lot) => typeof lot?.lotId === 'string' && Boolean(lot.lotId.trim()) &&
          Number.isFinite(lot.qty) && lot.qty > 0 &&
          Number.isFinite(lot.price) && lot.price > 0 &&
          typeof lot.date === 'string' && Boolean(lot.date.trim()) &&
          Number.isFinite(lot.acquiredAt) && lot.acquiredAt > 0 &&
          Number.isFinite(lot.buyCommission) && lot.buyCommission >= 0);
      if (hasCompleteLots) {
        try {
          const fifo = allocateFifoSaleTranches(
            sourceLots.map((lot) => ({
              lotId: lot.lotId,
              qty: lot.qty,
              price: lot.price,
              date: lot.date,
              acquiredAt: lot.acquiredAt,
              buyCommission: lot.buyCommission
            })),
            actualSold,
            availableShares,
            sourceLots.reduce((sum, lot) => sum + lot.buyCommission, 0)
          );
          realizedPnl = Number((
            grossProceeds - fifo.soldCostBasis -
            fifo.buyCommissionAllocated - sellCommission
          ).toFixed(2));
          lotAllocations = buildSaleLotJournalAllocations({
            soldLots: fifo.soldLots,
            sellPrice,
            sellCommission,
            financingCost: 0,
            totalRealizedPnl: realizedPnl
          });
          remainingLots = fifo.remainingTranches.map((lot) => ({
            lotId: String(lot.lotId),
            qty: lot.qty,
            price: lot.price,
            date: String(lot.date),
            acquiredAt: Number(lot.acquiredAt),
            buyCommission: Number(lot.buyCommission) || 0
          }));
        } catch {
          // A sale of a legacy/incomplete holding remains possible, but a
          // cost basis is never inferred when the recorded lots fail validation.
          lotAllocations = undefined;
          realizedPnl = undefined;
          remainingLots = undefined;
        }
      }

      const previousDebt = Math.abs(Number(state.balance) || 0);
      const previousFreeCash = Math.max(0, Number(state.cashCushion?.freeCash) || 0);
      const settlement = settleSaleProceeds(previousDebt, previousFreeCash, netProceeds);
      const nextDebt = settlement.remainingDebt;
      const debtRepaid = settlement.debtRepaid;
      const cashSurplus = settlement.cashSurplus;
      const freeCash = settlement.freeCash;
      const remainingShares = Math.max(0, availableShares - actualSold);

      if (remainingShares <= 1e-8) {
        holdings.splice(holdingIndex, 1);
      } else if (remainingLots !== undefined) {
        const remainingLotQuantity = remainingLots.reduce((sum, lot) => sum + lot.qty, 0);
        const lotsCoverRemainder = Math.abs(remainingLotQuantity - remainingShares) <= 1e-8;
        holdings[holdingIndex] = {
          ...holding,
          shares: remainingShares,
          lots: remainingLots,
          averagePrice: lotsCoverRemainder && remainingLots.length
            ? Number((remainingLots.reduce((sum, lot) => sum + lot.qty * lot.price, 0) / remainingShares).toFixed(8))
            : null
        };
      } else {
        // If acquisition lots do not cover the entire holding, a partial sale
        // cannot safely identify which known/unknown shares were disposed.
        holdings[holdingIndex] = { ...holding, shares: remainingShares, lots: undefined, averagePrice: null };
      }

      result = {
        ticker: clean,
        sharesSold: actualSold,
        remainingShares,
        netProceeds,
        debtRepaid,
        cashSurplus
      };

      return {
        state: {
          ...state,
          balance: nextDebt > 0 ? -nextDebt : 0,
          cashBalance: freeCash,
          cashCushion: {
            ...(state.cashCushion || { freeCash: 0, holdings: [] }),
            freeCash,
            holdings
          }
        },
        event: {
          type: 'cash-holding.sell',
          effectiveAt: transactionContext.effectiveAt ?? Date.now(),
          ticker: clean,
          quantity: actualSold,
          cashHoldingQuantityDelta: -actualSold,
          unitPrice: sellPrice,
          grossAmount: grossProceeds,
          fees: lotAllocations
            ? Number((lotAllocations.reduce((sum, allocation) => sum + allocation.buyCommissionAllocated, 0) + sellCommission).toFixed(2))
            : sellCommission,
          financingCost: 0,
          netAmount: netProceeds,
          cashDelta: freeCash - previousFreeCash,
          marginDebtDelta: nextDebt - previousDebt,
          ...(lotAllocations && realizedPnl !== undefined ? { lotAllocations, realizedPnl } : {}),
          note: lotAllocations
            ? 'Cash-cushion holding sold with exact FIFO acquisition-lot cost basis and realized P&L.'
            : 'Cash-cushion holding sold without complete app-recorded acquisition lots; proceeds are recorded but cost basis and realized P&L remain unavailable.'
        }
      };
    });

    return committed ? result : null;
  }

    /**
   * Compatibility entry point for AI-confirmed sales. Terminal and AI sales
   * share the same FIFO, commission, margin-interest, debt/cash, and history path.
   */
  public sellMarginPosition(
    ticker: string,
    sharesToSell: number,
    sellPrice: number,
    closedAt = Date.now(),
    context?: PortfolioTransactionContext
  ): { ticker: string; sharesSold: number; remainingShares: number; netProceeds: number; debtRepaid: number; cashSurplus: number } | null {
    const clean = ticker.trim().toUpperCase();
    const position = this.state.positions?.[clean];
    if (!clean || !position || !Number.isFinite(sharesToSell) || sharesToSell <= 0 ||
      sharesToSell - position.shares > 1e-8 || !Number.isFinite(sellPrice) || sellPrice <= 0 ||
      !Number.isFinite(closedAt) || closedAt <= 0) return null;

    const date = new Date(closedAt).toISOString().slice(0, 10);
    // The caller's idempotency key identifies the command; a retry may naturally
    // arrive at a different wall-clock instant, which must not change its fingerprint.
    const requestFingerprint = createMutationFingerprint(['trade.sell', clean, sharesToSell, sellPrice]);
    const eventId = context?.eventId?.trim() || createPortfolioTransactionId();
    const transactionContext: PortfolioTransactionContext = {
      ...context,
      eventId,
      effectiveAt: context?.effectiveAt ?? closedAt,
      requestFingerprint,
      source: context?.source ?? 'ai-confirmed',
      actor: context?.actor ?? { type: 'ai' }
    };
    const previouslyApplied = this.findAppliedTransaction(transactionContext);
    if (previouslyApplied) {
      if (previouslyApplied.type !== 'trade.sell' ||
        previouslyApplied.requestFingerprint !== requestFingerprint) return null;
      const marginDebtDelta = Number(previouslyApplied.marginDebtDelta) || 0;
      return {
        ticker: clean,
        sharesSold: Number(previouslyApplied.quantity) || 0,
        remainingShares: Number(this.state.positions?.[clean]?.shares) || 0,
        netProceeds: Number(previouslyApplied.netAmount) || 0,
        debtRepaid: Math.max(0, -marginDebtDelta),
        cashSurplus: Math.max(0, Number(previouslyApplied.cashDelta) || 0)
      };
    }

    const previousState = this.state;
    const result = this.applyMarginSale(clean, sharesToSell, sellPrice, date, {
      closedAt,
      transactionContext
    });
    return this.state !== previousState ? result : null;
  }

  public deleteClosedTrade(
    index: number,
    context?: PortfolioTransactionContext
  ): boolean {
    const currentTrade = this.state.closedTrades?.[index];
    if (!currentTrade || !Number.isInteger(index) || index < 0) return false;
    const trade = currentTrade as typeof currentTrade & {
      id?: string;
      ticker?: string;
      shares?: number;
      sellDate?: string;
      netProfit?: number;
    };
    const tradeId = typeof trade.id === 'string' ? trade.id : undefined;
    const ticker = typeof trade.ticker === 'string' ? trade.ticker.trim().toUpperCase() : undefined;
    const quantity = Number.isFinite(Number(trade.shares)) ? Number(trade.shares) : undefined;
    const requestFingerprint = createMutationFingerprint([
      'history.correction.delete-closed-trade',
      tradeId ?? '',
      ticker ?? '',
      quantity ?? 0,
      trade.sellDate ?? '',
      Number.isFinite(Number(trade.netProfit)) ? Number(trade.netProfit) : null
    ]);
    const transactionContext: PortfolioTransactionContext = {
      ...context,
      ...(context?.idempotencyKey || !tradeId ? {} : { idempotencyKey: `closed-trade-delete:${tradeId}` }),
      requestFingerprint,
      source: context?.source ?? 'closed-history-maintenance',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt: context?.effectiveAt ?? Date.now()
    };

    return this.updateFinancialMutation(transactionContext, (state) => {
      const closedTrades = state.closedTrades || [];
      const currentIndex = tradeId
        ? closedTrades.findIndex((item) => (item as typeof trade).id === tradeId)
        : index;
      if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= closedTrades.length) return null;
      const nextClosed = closedTrades.filter((_, idx) => idx !== currentIndex);
      return {
        state: {
          ...state,
          closedTrades: nextClosed
        },
        event: {
          type: 'history.correction',
          effectiveAt: context?.effectiveAt ?? Date.now(),
          ...(ticker ? { ticker } : {}),
          ...(quantity !== undefined && quantity > 0 ? { quantity } : {}),
          note: `Closed-trade history record ${tradeId ?? `at index ${currentIndex}`} removed from the display history; the append-only transaction journal and financial balances were not changed.`
        }
      };
    });
  }

  /** Append a reproducible historical candle correction without rewriting provider history. */
  public recordMarketHistoryCorrection(
    event: MarketHistoryCorrectionEvent
  ): MarketHistoryCorrectionEvent | null {
    if (!isMarketHistoryCorrectionEventList(this.state.marketHistoryCorrections || [])) return null;
    let committed: MarketHistoryCorrectionEvent | null = null;
    const saved = this.update(state => {
      try {
        const merged = mergeMarketHistoryCorrectionEvents(
          state.marketHistoryCorrections || [],
          [event]
        );
        committed = merged.find(item => item.sourceId === event.sourceId) ?? event;
        return { ...state, marketHistoryCorrections: merged };
      } catch {
        return state;
      }
    });
    return saved ? committed : null;
  }

  /**
   * Retain sourced dividend, merger, spin-off or other action evidence without
   * changing positions, cash, debt, or realized P&L. Broker settlement and
   * cost-basis allocation are separate reviewed workflows.
   */
  public recordCorporateActionEvidence(
    event: CorporateActionEvent,
    recordedAt = Date.now()
  ): PortfolioCorporateActionEvent | null {
    if (!isPortfolioCorporateActionEventList(this.state.corporateActionEvents || [])) return null;
    const previous = (this.state.corporateActionEvents || []).find(item => item.sourceId === event.sourceId);
    if (previous) {
      // A duplicate source ID is idempotent only when the provider evidence is
      // unchanged. Do not bypass the journal's immutable-evidence conflict check.
      try {
        mergePortfolioCorporateActionEvents([previous], [
          toPortfolioCorporateActionEvent(event, previous.status, recordedAt, previous.note)
        ]);
      } catch {
        return null;
      }
      return previous;
    }
    let committed: PortfolioCorporateActionEvent | null = null;
    const saved = this.update(state => {
      let merged: PortfolioCorporateActionEvent[];
      try {
        const portfolioEvent = toPortfolioCorporateActionEvent(
          event,
          'review_required',
          recordedAt,
          event.kind === 'cash_dividend'
            ? 'Dividend announcement retained as evidence only. No cash or realized P&L was posted; broker settlement must be confirmed separately.'
            : 'Corporate-action evidence retained for manual review; no portfolio position or cash was changed.'
        );
        merged = mergePortfolioCorporateActionEvents(state.corporateActionEvents || [], [portfolioEvent]);
        committed = merged.find(item => item.sourceId === event.sourceId) ?? portfolioEvent;
      } catch {
        return state;
      }
      return { ...state, corporateActionEvents: merged };
    });
    return saved ? committed : null;
  }

  /**
   * Apply a sourced split only after an explicit user action. Position quantity
   * and lot prices are adjusted together; total acquisition cost is conserved.
   * Dividends and mergers remain evidence-only until settlement/basis allocation
   * is modeled. Every attempt is persisted, including review-required outcomes.
   */
  public applyCorporateActionSplit(
    event: CorporateActionEvent,
    recordedAt = Date.now()
  ): PortfolioCorporateActionEvent | null {
    if (event.kind !== 'stock_split' && event.kind !== 'reverse_split') return null;
    if (!isPortfolioCorporateActionEventList(this.state.corporateActionEvents || [])) return null;
    const existing = (this.state.corporateActionEvents || []).find(item => item.sourceId === event.sourceId);
    if (existing) {
      // Preserve idempotency for an already-applied action, but first verify
      // that a reused source ID still describes exactly the same source event.
      try {
        mergePortfolioCorporateActionEvents([existing], [
          toPortfolioCorporateActionEvent(event, existing.status, recordedAt, existing.note)
        ]);
      } catch {
        return null;
      }
      if (existing.status === 'applied' || existing.status === 'not_applicable') return existing;
    }

    let committed: PortfolioCorporateActionEvent | null = null;
    const saved = this.update(state => {
      const currentActions = state.corporateActionEvents || [];
      const normalizeActionTicker = (value: string): string => {
        const token = value.trim().toUpperCase();
        return token.endsWith('.US') ? token.slice(0, -3) : token;
      };
      const actionTicker = normalizeActionTicker(event.symbol);
      const positionEntry = Object.entries(state.positions || {}).find(([key, position]) =>
        normalizeActionTicker(key) === actionTicker || normalizeActionTicker(position.ticker) === actionTicker
      );
      const positionKey = positionEntry?.[0];
      const position = positionEntry?.[1];
      const cashHoldingMatches = (state.cashCushion?.holdings || []).filter(holding =>
        typeof holding?.ticker === 'string' && normalizeActionTicker(holding.ticker) === actionTicker
      );
      const brokerCashMatches = (state.cashStocks || []).filter(holding =>
        typeof holding?.ticker === 'string' && normalizeActionTicker(holding.ticker) === actionTicker
      );
      type BrokerSnapshotWithIntegrity = NonNullable<PortfolioState['brokerAccountInfo']> & {
        positionIntegrityIssues?: Array<{ ticker: string; code: string; source: string }>;
        snapshotQuality?: string;
      };
      const brokerSnapshot = state.brokerAccountInfo as BrokerSnapshotWithIntegrity | undefined;
      const brokerIntegrityIssue = brokerSnapshot?.positionIntegrityIssues?.some(issue =>
        normalizeActionTicker(issue.ticker) === actionTicker
      ) === true;
      const brokerSnapshotNotVerified = brokerSnapshot?.loaded === true &&
        (brokerSnapshot.status !== 'current' ||
          brokerSnapshot.quality !== 'complete' ||
          brokerSnapshot.snapshotQuality !== 'complete');
      const quoteUnavailable = (reason: string) => ({
        status: 'review_required' as const,
        reason
      });
      const cashHolding = cashHoldingMatches.length === 1 ? cashHoldingMatches[0] : undefined;
      const cashShares = Number(cashHolding?.shares);
      const brokerCashMirrorValid = brokerCashMatches.every(item =>
        Number.isFinite(Number(item.shares)) &&
        Math.abs(Number(item.shares) - cashShares) <= Math.max(1e-8, cashShares * 1e-8)
      );
      const cashHoldingLotHistoryValid = (() => {
        if (!cashHolding || !Array.isArray(cashHolding.lots) || cashHolding.lots.length === 0) return false;
        try {
          const replay = replayPortfolioTransactionLots(state.transactionEvents || []);
          const relatedEventIds = new Set((state.transactionEvents || [])
            .filter(item =>
              normalizeActionTicker(item.ticker || '') === actionTicker &&
              (item.type === 'cash-holding.buy' ||
                item.type === 'cash-holding.sell' ||
                item.type === 'cash-holding.adjustment' ||
                (item.type === 'corporate-action' &&
                  (item.cashHoldingQuantityDelta !== undefined ||
                    item.corporateActionLotAdjustments?.some(adjustment => adjustment.ledger === 'cash-holding'))))
            )
            .map(item => item.id));
          if (replay.issues.some(issue => issue.eventId && relatedEventIds.has(issue.eventId))) return false;
          const replayLots = replay.cashHoldingOpenLots.filter(lot => normalizeActionTicker(lot.ticker) === actionTicker);
          if (replayLots.length !== cashHolding.lots.length) return false;
          return cashHolding.lots.every(lot => {
            const replayLot = replayLots.find(item => item.lotId === lot.lotId);
            return Boolean(replayLot) &&
              Math.abs(replayLot!.openQuantity - lot.qty) <= Math.max(1e-8, lot.qty * 1e-8) &&
              Math.abs(replayLot!.acquisitionPrice - lot.price) <= Math.max(1e-8, lot.price * 1e-8) &&
              replayLot!.acquisitionDate === lot.date &&
              Math.abs(replayLot!.acquiredAt - lot.acquiredAt) <= 1 &&
              replayLot!.openBuyCommission !== null &&
              Math.abs(replayLot!.openBuyCommission - lot.buyCommission) <= 0.011;
          });
        } catch {
          return false;
        }
      })();
      const adjusted = brokerIntegrityIssue || brokerSnapshotNotVerified ? {
        status: 'review_required' as const,
        reason: brokerIntegrityIssue
          ? 'Broker position integrity is unresolved for this ticker. Resolve the position-side or execution discrepancy before applying a corporate action.'
          : 'The latest broker position snapshot is stale or incomplete. Refresh and verify it before applying the split.'
      } : position && (cashHoldingMatches.length > 0 || brokerCashMatches.length > 0) ? {
        status: 'review_required' as const,
        reason: 'A margin position and cash holding both exist for this ticker. The split was not partially applied to only one ledger.'
      } : position ? adjustPositionForSplit(position, event)
        : cashHoldingMatches.length > 1 ? quoteUnavailable(
          'More than one cash holding matches this ticker; reconcile duplicate holding rows before applying the split.'
        )
        : cashHolding ? brokerCashMatches.length <= 1 && brokerCashMirrorValid
          ? cashHoldingLotHistoryValid
            ? adjustCashHoldingForSplit(cashHolding, event)
            : quoteUnavailable(
              'Cash-holding lots do not reconcile to the immutable buy/sale journal; restore or reconcile transaction history before applying the split.'
            )
          : quoteUnavailable(
            'The broker cash compatibility quantity is duplicated or does not match the app-owned cash lots; refresh and reconcile the account before applying the split.'
          )
        : brokerCashMatches.length > 0 ? quoteUnavailable(
          'Broker-only cash holdings have no app-recorded acquisition lots; add or reconcile exact lot evidence before applying the split.'
        )
        : quoteUnavailable('No matching open position or app-owned cash holding was found for this corporate action.');
      const status = adjusted.status;
      const portfolioEvent = toPortfolioCorporateActionEvent(
        event,
        status,
        recordedAt,
        adjusted.status === 'applied'
          ? ('holding' in adjusted
              ? 'Verified split applied to every app-owned cash-holding lot; total acquisition cost was preserved and no cash or realized P&L was posted.'
              : 'Verified split applied to all eligible open position lots; aggregate acquisition cost was preserved.')
          : adjusted.reason
      );
      let mergedActions: PortfolioCorporateActionEvent[];
      try {
        mergedActions = mergePortfolioCorporateActionEvents(currentActions, [portfolioEvent]);
      } catch {
        return state;
      }
      committed = mergedActions.find(item => item.sourceId === event.sourceId) ?? portfolioEvent;
      if (adjusted.status !== 'applied') {
        return { ...state, corporateActionEvents: mergedActions };
      }

      const adjustedCashHolding = 'holding' in adjusted ? adjusted.holding : null;
      const adjustedPosition = 'position' in adjusted ? adjusted.position : null;
      const lotAdjustments: PortfolioCorporateActionLotAdjustment[] = adjustedCashHolding && cashHolding
        ? cashHolding.lots!.map((beforeLot, index) => ({
            ledger: 'cash-holding',
            lotId: beforeLot.lotId,
            quantityBefore: beforeLot.qty,
            quantityAfter: adjustedCashHolding.lots![index].qty,
            priceBefore: beforeLot.price,
            priceAfter: adjustedCashHolding.lots![index].price,
            acquisitionDate: beforeLot.date,
            acquiredAt: beforeLot.acquiredAt,
            openBuyCommission: beforeLot.buyCommission
          }))
        : [];
      const sharesBefore = adjusted.sharesBefore;
      const sharesAfter = adjusted.sharesAfter;
      const costBasisAfter = adjusted.costBasisAfter;
      const transactionDraft: PortfolioTransactionDraft = {
        type: 'corporate-action',
        effectiveAt: Date.parse(event.effectiveDate + 'T00:00:00Z'),
        ticker: event.symbol,
        quantity: sharesBefore,
        ...(adjustedCashHolding
          ? {
              cashHoldingQuantityDelta: sharesAfter - sharesBefore,
              corporateActionMultiplier: event.sharesAfterPerShareBefore,
              corporateActionLotAdjustments: lotAdjustments
            }
          : { positionQuantityDelta: sharesAfter - sharesBefore }),
        externalReferenceId: event.sourceId,
        note: (adjustedCashHolding
          ? 'Applied verified ' + event.kind + ' to app-owned cash-holding lots; '
          : 'Applied verified ' + event.kind + ' to open position lots; ') +
          'total acquisition cost remained ' + costBasisAfter.toFixed(8) +
          '; no cash or realized P&L was posted.'
      };
      let transaction: PortfolioTransactionEvent;
      try {
        transaction = createPortfolioTransactionEvent(transactionDraft, {
          actor: { type: 'user' },
          source: 'corporate-action',
          idempotencyKey: 'corporate-action:' + event.sourceId,
          requestFingerprint: JSON.stringify([
            event.sourceId,
            event.fromFactor,
            event.toFactor,
            lotAdjustments
          ]),
          recordedAt
        }, recordedAt);
      } catch {
        committed = null;
        return state;
      }
      const appended = appendPortfolioTransactionEvent(state.transactionEvents || [], transaction);
      if (!appended.appended && !appended.duplicate) {
        committed = null;
        return state;
      }

      if (adjustedPosition && positionKey) {
        return {
          ...state,
          positions: { ...state.positions, [positionKey]: adjustedPosition },
          transactionEvents: appended.events,
          corporateActionEvents: mergedActions
        };
      }
      if (!adjustedCashHolding) return state;

      const holdings = (state.cashCushion?.holdings || []).map(holding =>
        normalizeActionTicker(holding.ticker) === actionTicker ? adjustedCashHolding : holding
      );
      const cashStocks = (state.cashStocks || []).map(holding =>
        normalizeActionTicker(holding.ticker) === actionTicker
          ? {
              ...holding,
              shares: Number(adjustedCashHolding.shares),
              currentPrice: Number(adjustedCashHolding.currentPrice),
              ...(adjustedCashHolding.quoteDetails ? { quoteDetails: adjustedCashHolding.quoteDetails } : {})
            }
          : holding
      );
      return {
        ...state,
        cashCushion: {
          ...(state.cashCushion || { freeCash: 0, holdings: [] }),
          holdings
        },
        ...(state.cashStocks ? { cashStocks } : {}),
        transactionEvents: appended.events,
        corporateActionEvents: mergedActions
      };
    });
    return saved ? committed : null;
  }

  /** Pending confirmation UI state is transient and is never restored from a portfolio snapshot. */
  public setPendingMutation(mutation: PendingMutation | null): void {
    this.setState({ pendingMutation: mutation }, false, 'derived');
  }

  public setApiKey(provider: keyof PortfolioState['apiKeys'], key: string): void {
    this.update((state) => ({
      ...state,
      apiKeys: {
        ...(state.apiKeys || {}),
        [provider]: key
      }
    }));
  }
}

export const portfolioStore = new PortfolioStore();

export function subscribeToPortfolioState(
  listener: (state: PortfolioState) => void,
  store: Pick<PortfolioStore, 'getState' | 'subscribe'> = portfolioStore
): () => void {
  return subscribePortfolioStateFromStore(listener, store);
}

export function subscribeToPortfolioSelector<T>(
  selector: (state: PortfolioState) => T,
  listener: (selection: T) => void,
  isEqual: (previous: T, next: T) => boolean = Object.is,
  store: Pick<PortfolioStore, 'getState' | 'subscribe'> = portfolioStore
): () => void {
  return subscribePortfolioSelectorFromStore(selector, listener, store, isEqual);
}

export function usePortfolioSelector<T>(
  selector: (state: PortfolioState) => T,
  isEqual: (previous: T, next: T) => boolean = Object.is
): T {
  return usePortfolioSelectorFromStore(selector, isEqual, portfolioStore);
}

export function usePortfolio(): PortfolioState {
  return usePortfolioFromStore(portfolioStore);
}

export function subscribeToActiveView(
  listener: (view: string) => void,
  store: Pick<PortfolioStore, 'getState' | 'subscribeActiveView'> = portfolioStore
): () => void {
  return subscribeActiveViewFromStore(listener, store);
}

export function useActiveView(): string {
  return useActiveViewFromStore(portfolioStore);
}
