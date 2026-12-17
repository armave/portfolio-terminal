import { deduplicateClosedHistoryRows } from '../../domain/closedHistoryFees';
import { normalizeExecutionTicker, type BrokerExecutionMetrics } from '../../domain/brokerExecutionMetrics';
import type { ClosedTradeAttribution, ClosedTradeMatchedPurchaseLot } from '../../domain/closedTradeAttribution';
import { resolveClosedTradeAllocation } from '../../domain/closedTradeAllocation';
import type { ActiveTrancheType, ClosedTradeAllocation } from '../../types/portfolio';
import type { ClosedTradeGuestAllocation, ResolvedClosedTradeAllocation } from '../../domain/closedTradeAllocation';
import type { FreedomExecutedTrade } from '../../types/freedomTrade';

function firstPositivePrice(...values: unknown[]): number | null {
  for (const value of values) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') continue;
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
  }
  return null;
}

function finiteNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

export type ClosedHistorySource = 'app' | 'tradenet';
export type ClosedHistoryAllocationType = ActiveTrancheType | 'unclassified';

/** The normalized trade facts consumed by closed-history aggregation and presentation. */
export interface ClosedHistoryTradeLike {
  id?: string | number | null;
  ticker?: string | null;
  shares?: number | null;
  quantity?: number | null;
  price?: number | null;
  exitDate?: string | number | null;
  sellDate?: string | number | null;
  closedAt?: string | number | null;
  date?: string | number | null;
  holdingDays?: number | null;
  daysHeld?: number | null;
  buyDate?: string | number | null;
  purchaseDate?: string | number | null;
  avgBuyPrice?: number | null;
  entryPrice?: number | null;
  sellPrice?: number | null;
  exitPrice?: number | null;
  grossProfit?: number | null;
  netProfit?: number | null;
  feesAndCommissions?: number | null;
  currency?: string | null;
  side?: string | null;
  source?: ClosedHistorySource;
}

/** Shared input/output shape for app-owned and broker-owned closed-history rows. */
export interface ClosedHistoryRow {
  trade: ClosedHistoryTradeLike;
  index?: number;
  source?: ClosedHistorySource;
  allocationKey?: string;
  profit?: number | null;
  profitIsUpperBound?: boolean;
  grossProfit?: number | null;
  entryPrice?: number | null;
  exitPrice?: number | null;
  priceCurrency?: string;
  fees?: number | null;
  commissions?: number | null;
  commissionsKnown?: boolean;
  commissionsComplete?: boolean;
  feesComplete?: boolean;
  feesTotal?: number;
  allocationType?: ClosedHistoryAllocationType;
  allocationTypes?: ClosedHistoryAllocationType[];
  cashQuantity?: number;
  marginQuantity?: number;
  guestAllocations?: ClosedTradeGuestAllocation[];
  unmatchedQuantity?: number;
  saleExecutions?: ClosedTradeSaleExecutionDetail[];
}

export type ClosedHistoryAppRow = ClosedHistoryRow;

interface BrokerClosedHistoryRow extends ClosedHistoryRow {
  index: number;
  source: 'tradenet';
  allocationKey: string;
  profit: number | null;
  profitIsUpperBound: boolean;
  grossProfit: number | null;
  entryPrice: number | null;
  exitPrice: number | null;
  priceCurrency: string;
  fees: number | null;
  commissions: number | null;
  commissionsKnown: boolean;
  commissionsComplete: boolean;
  feesComplete: boolean;
  feesTotal: number;
  allocationType: ClosedHistoryAllocationType;
  allocationTypes: ClosedHistoryAllocationType[];
  cashQuantity: number;
  marginQuantity: number;
  guestAllocations: ClosedTradeGuestAllocation[];
  unmatchedQuantity: number;
  saleExecutions: ClosedTradeSaleExecutionDetail[];
}

export interface ClosedTradeRecord extends Omit<ClosedHistoryRow, 'cashQuantity' | 'marginQuantity' | 'guestAllocations'>, ResolvedClosedTradeAllocation {
  allocationType: ActiveTrancheType;
  allocationTypes: ActiveTrancheType[];
  saleExecutions: ClosedTradeSaleExecutionDetail[];
}

export interface ClosedTradeSaleExecutionDetail {
  executionId: string;
  executedAt: string | null;
  quantity: number | null;
  price: number | null;
  currency: string;
  brokerReportedGrossProfit: number | null;
  sellCommission: number | null;
  sellCommissionCurrency: string;
  allocatedBuyCommission: number | null;
  allocatedFinancingFee: number | null;
  matchedLots: ClosedTradeMatchedPurchaseLot[];
  unmatchedQuantity: number | null;
}

export interface ClosedHistoryRowsInput {
  brokerTrades: FreedomExecutedTrade[];
  brokerTradeMetrics: ReadonlyMap<FreedomExecutedTrade, BrokerExecutionMetrics>;
  trancheAttributions: ReadonlyMap<FreedomExecutedTrade, ClosedTradeAttribution>;
  appTrades: ClosedHistoryAppRow[];
  closedTradeAllocations?: Record<string, ClosedTradeAllocation>;
}

/**
 * Create the canonical Closed History display rows.
 * Broker executions take precedence over duplicate app-owned sales. Adjacent
 * same-ticker sells are grouped only when the gap from the previous sell is
 * no more than one hour; allocations are resolved after grouping.
 */
export function buildClosedHistoryRows({
  brokerTrades,
  brokerTradeMetrics,
  trancheAttributions,
  appTrades,
  closedTradeAllocations
}: ClosedHistoryRowsInput): ClosedTradeRecord[] {
  const brokerRows: BrokerClosedHistoryRow[] = brokerTrades
    .filter((broker) => ['sell', 's', 'sale', 'sold', '2'].includes(String(broker.side ?? '').toLowerCase()))
    .map((broker, index) => {
      const marginAllocations = broker.marginFeeAllocations &&
        typeof broker.marginFeeAllocations === 'object' && !Array.isArray(broker.marginFeeAllocations)
        ? broker.marginFeeAllocations as Record<string, number>
        : null;
      const marginAllocationValues = marginAllocations
        ? Object.values(marginAllocations).map(amount => finiteNumberOrNull(amount))
        : null;
      const allocatedMarginFee = marginAllocationValues &&
        marginAllocationValues.every((amount): amount is number => amount !== null)
        ? marginAllocationValues.reduce((sum, amount) => sum + Math.abs(amount), 0)
        : null;
      const recordedMarginFee = finiteNumberOrNull(broker.marginFee);
      const marginFeeKnown = allocatedMarginFee !== null || recordedMarginFee !== null;
      const marginFee = allocatedMarginFee ?? recordedMarginFee ?? 0;
      const metrics = brokerTradeMetrics.get(broker);
      const sellCommissionCurrency = String(broker.commissionCurrency ?? broker.currency ?? '').trim().toUpperCase();
      const sellCommissionCurrencyIsUsd = sellCommissionCurrency === '' || sellCommissionCurrency === 'USD';
      const rawSellCommission = !sellCommissionCurrencyIsUsd || broker.commission === null || broker.commission === undefined
        ? NaN
        : Math.abs(Number(broker.commission));
      const sellCommission = Number.isFinite(rawSellCommission) ? rawSellCommission : null;
      const buyCommission = metrics?.buyCommission ?? null;
      const commissionsKnown = sellCommission !== null || buyCommission !== null;
      const commissionsComplete = sellCommission !== null && buyCommission !== null;
      const commissions = Number(((sellCommission ?? 0) + (buyCommission ?? 0)).toFixed(2));
      const fees = marginFeeKnown ? Number(Math.abs(marginFee).toFixed(2)) : null;
      const totalFees = Number((commissions + (fees ?? 0)).toFixed(2));
      const feesComplete = marginFeeKnown && commissionsComplete;
      const ticker = normalizeExecutionTicker(broker.ticker);
      const attribution = trancheAttributions.get(broker);
      const quantity = Math.abs(Number(broker.quantity ?? 0));
      const directSellPrice = Number(broker.price);
      const tradeValue = Math.abs(Number(broker.tradeValue ?? 0));
      const sellPrice = Number.isFinite(directSellPrice) && directSellPrice > 0
        ? directSellPrice
        : tradeValue > 0 && quantity > 0 ? tradeValue / quantity : null;
      const averageBuyPrice = attribution?.averagePrice;
      const hasCompleteFifoEntryPrice = Boolean(
        attribution &&
        Number.isFinite(attribution.unmatchedQuantity) &&
        attribution.unmatchedQuantity <= 1e-8 &&
        averageBuyPrice !== null &&
        averageBuyPrice !== undefined &&
        Number.isFinite(averageBuyPrice) &&
        averageBuyPrice > 0 &&
        quantity > 0
      );
      const hasCompleteFifoCostBasis = hasCompleteFifoEntryPrice &&
        sellPrice !== null && Number.isFinite(sellPrice) && sellPrice > 0;
      // Prefer TradeNet's reported gross result. If it is absent, derive gross
      // P&L only from a complete FIFO match with a known acquisition cost and
      // a usable sell execution price; never price unmatched shares by guesswork.
      const fifoGrossProfit = hasCompleteFifoCostBasis
        ? Number(((sellPrice! - averageBuyPrice!) * quantity).toFixed(2))
        : null;
      const grossProfit = broker.profit !== null && broker.profit !== undefined && Number.isFinite(broker.profit)
        ? broker.profit
        : fifoGrossProfit;
      // Known commission/fee components form a lower bound on total costs.
      // When gross P&L is known but one commission side is missing, expose the
      // resulting net value as an upper bound rather than hiding it or calling
      // it exact. The UI and summary keep that distinction explicit.
      const profit = grossProfit === null
        ? null
        : Number((grossProfit - totalFees).toFixed(2));
      const profitIsUpperBound = profit !== null && !feesComplete;
      const allocationType = attribution?.fundingType || 'unclassified';
      const executionQuantity = finiteNumberOrNull(broker.quantity);
      const reportedSellCommission = finiteNumberOrNull(broker.commission);
      const saleExecutionDetail: ClosedTradeSaleExecutionDetail = {
        executionId: String(broker.id ?? ('tradenet-' + index)),
        executedAt: broker.executedAt ?? null,
        quantity: executionQuantity === null ? null : Math.abs(executionQuantity),
        price: sellPrice,
        currency: String(broker.currency ?? '').trim().toUpperCase(),
        brokerReportedGrossProfit: finiteNumberOrNull(broker.profit),
        sellCommission: reportedSellCommission === null ? null : Math.abs(reportedSellCommission),
        sellCommissionCurrency: String(broker.commissionCurrency ?? broker.currency ?? '').trim().toUpperCase(),
        allocatedBuyCommission: finiteNumberOrNull(metrics?.buyCommission),
        allocatedFinancingFee: fees,
        matchedLots: attribution?.matchedLots || [],
        unmatchedQuantity: attribution ? Math.max(0, attribution.unmatchedQuantity) : null
      };
      return {
        trade: {
          id: broker.id ?? ('tradenet-' + index),
          ticker,
          shares: broker.quantity,
          exitDate: broker.executedAt,
          sellDate: broker.executedAt,
          holdingDays: metrics?.holdingDays ?? null,
          feesAndCommissions: feesComplete ? totalFees : null,
          netProfit: profit,
          side: broker.side,
          price: broker.price,
          source: 'tradenet' as const
        },
        index: -1,
        source: 'tradenet' as const,
        allocationKey: 'broker:' + String(broker.id ?? ('tradenet-' + index)),
        profit,
        profitIsUpperBound,
        grossProfit,
        entryPrice: hasCompleteFifoEntryPrice ? averageBuyPrice ?? null : null,
        exitPrice: sellPrice,
        priceCurrency: String(broker.currency ?? '').trim().toUpperCase(),
        fees,
        commissions: commissionsKnown ? commissions : null,
        commissionsKnown,
        commissionsComplete,
        feesComplete,
        feesTotal: totalFees,
        allocationType,
        allocationTypes: [allocationType],
        cashQuantity: attribution?.cashQuantity || 0,
        marginQuantity: attribution?.marginQuantity || 0,
        guestAllocations: attribution?.guestAllocations || [],
        unmatchedQuantity: attribution?.unmatchedQuantity || 0,
        saleExecutions: [saleExecutionDetail]
      };
    });

  const groupedBrokerRows = (() => {
    const sorted = [...brokerRows].sort((a, b) =>
      Date.parse(String(a.trade.exitDate ?? '')) -
      Date.parse(String(b.trade.exitDate ?? ''))
    );
    const groups: BrokerClosedHistoryRow[] = [];
    for (const row of sorted) {
      const ticker = String(row.trade.ticker ?? '').trim().toUpperCase();
      const time = Date.parse(String(row.trade.exitDate ?? ''));
      const previous = groups[groups.length - 1];
      const previousTicker = previous ? String(previous.trade.ticker ?? '').trim().toUpperCase() : '';
      const previousTime = previous ? Date.parse(String(previous.trade.exitDate ?? '')) : NaN;
      if (previous && ticker && ticker === previousTicker &&
          Number.isFinite(time) && Number.isFinite(previousTime) && time - previousTime <= 60 * 60 * 1000) {
        // The grouped display ID expands, but saved allocation identity stays anchored to its first execution.
        const oldTrade = previous.trade;
        const newTrade = row.trade;
        const oldQty = finiteNumberOrNull(oldTrade.shares);
        const newQty = finiteNumberOrNull(newTrade.shares);
        const oldProfit = previous.profit;
        const newProfit = row.profit;
        const oldDuration = finiteNumberOrNull(oldTrade.holdingDays);
        const newDuration = finiteNumberOrNull(newTrade.holdingDays);
        // Grouped quantities and weighted prices are exact only when both
        // executions have known quantities. Missing values must not become zero.
        const totalQty = oldQty !== null && newQty !== null ? oldQty + newQty : null;
        const oldEntryPrice = previous.entryPrice;
        const newEntryPrice = row.entryPrice;
        previous.entryPrice = oldEntryPrice !== null && newEntryPrice !== null &&
          oldQty !== null && newQty !== null && totalQty !== null && totalQty > 0
          ? (oldEntryPrice * oldQty + newEntryPrice * newQty) / totalQty
          : null;
        const oldExitPrice = previous.exitPrice;
        const newExitPrice = row.exitPrice;
        previous.exitPrice = oldExitPrice !== null && newExitPrice !== null &&
          oldQty !== null && newQty !== null && totalQty !== null && totalQty > 0
          ? (oldExitPrice * oldQty + newExitPrice * newQty) / totalQty
          : null;
        const oldGrossProfit = finiteNumberOrNull(previous.grossProfit);
        const newGrossProfit = finiteNumberOrNull(row.grossProfit);
        previous.grossProfit = oldGrossProfit !== null && newGrossProfit !== null
          ? Number((oldGrossProfit + newGrossProfit).toFixed(2))
          : null;
        previous.priceCurrency = previous.priceCurrency === row.priceCurrency
          ? previous.priceCurrency
          : '';
        const weightedHoldingDays = oldDuration !== null && newDuration !== null &&
            oldQty !== null && newQty !== null && totalQty !== null && totalQty > 0
          ? (oldDuration * oldQty + newDuration * newQty) / totalQty
          : null;
        previous.profit = oldProfit === null || newProfit === null ? null : oldProfit + newProfit;
        previous.profitIsUpperBound = previous.profit !== null &&
          (previous.profitIsUpperBound === true || row.profitIsUpperBound === true);
        previous.fees = previous.fees === null || row.fees === null
          ? null
          : Number((previous.fees + row.fees).toFixed(2));
        const anyKnownCommissions = previous.commissionsKnown || row.commissionsKnown;
        previous.commissions = anyKnownCommissions
          ? Number(((previous.commissions ?? 0) + (row.commissions ?? 0)).toFixed(2))
          : null;
        previous.commissionsKnown = anyKnownCommissions;
        previous.commissionsComplete = previous.commissionsComplete && row.commissionsComplete;
        previous.feesComplete = previous.feesComplete && row.feesComplete;
        previous.feesTotal = Number((previous.feesTotal + row.feesTotal).toFixed(2));
        // Keep the embedded trade record in sync without presenting a partial
        // fee lower bound as an exact aggregate. Build a fresh record so absent
        // weighted values cannot survive from the first execution.
        const {
          shares: omittedShares,
          holdingDays: omittedHoldingDays,
          price: omittedPrice,
          ...previousTradeFields
        } = oldTrade;
        void omittedShares;
        void omittedHoldingDays;
        void omittedPrice;
        previous.trade = {
          ...previousTradeFields,
          id: String(oldTrade.id) + '+' + String(newTrade.id),
          exitDate: newTrade.exitDate,
          sellDate: newTrade.exitDate,
          netProfit: previous.profit,
          feesAndCommissions: previous.feesComplete ? previous.feesTotal : null,
          ...(totalQty !== null ? { shares: totalQty } : {}),
          ...(weightedHoldingDays !== null ? { holdingDays: weightedHoldingDays } : {}),
          ...(previous.exitPrice !== null && oldQty !== null && newQty !== null && totalQty !== null
            ? { price: previous.exitPrice }
            : {})
        };
        previous.saleExecutions = [...previous.saleExecutions, ...row.saleExecutions];
        previous.cashQuantity += row.cashQuantity;
        previous.marginQuantity += row.marginQuantity;
        const allocationTypes = Array.from(new Set([
          ...previous.allocationTypes,
          ...row.allocationTypes
        ]));
        const knownTypes = allocationTypes.filter((type) => type !== 'unclassified');
        previous.allocationTypes = allocationTypes;
        previous.allocationType = knownTypes.length > 1 || knownTypes.includes('mix')
          ? 'mix'
          : knownTypes[0] || 'unclassified';
        const guestTotals = new Map<string, number>();
        [...previous.guestAllocations, ...row.guestAllocations].forEach((item) => {
          guestTotals.set(item.guestId, (guestTotals.get(item.guestId) || 0) + item.quantity);
        });
        previous.guestAllocations = Array.from(guestTotals.entries())
          .map(([guestId, quantity]) => ({ guestId, quantity }))
          .sort((a, b) => a.guestId.localeCompare(b.guestId));
        previous.unmatchedQuantity += row.unmatchedQuantity;
      } else {
        groups.push({
          ...row,
          trade: { ...row.trade },
          allocationTypes: [...row.allocationTypes],
          guestAllocations: [...row.guestAllocations],
          saleExecutions: [...row.saleExecutions]
        });
      }
    }
    return groups;
  })();

  // Match app-owned records to individual broker fills before comparing with
  // grouped broker rows. A grouped 5-share sale may contain the same 2-share
  // execution as an app row; matching only against the 5-share aggregate would
  // leave that duplicate in the table and double-count its P&L and fees.
  const appTradesWithoutFillDuplicates = deduplicateClosedHistoryRows(appTrades, brokerRows);
  const uniqueAppTrades = deduplicateClosedHistoryRows(appTradesWithoutFillDuplicates, groupedBrokerRows);
  const getExitTimestamp = (row: ClosedHistoryRow): number => {
    const raw = row.trade.exitDate ?? row.trade.sellDate ?? row.trade.closedAt ?? row.trade.date;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      if (raw > 1e12) return raw;
      if (raw > 20000 && raw < 100000) return Date.UTC(1899, 11, 30) + raw * 86400000;
    }
    const parsed = Date.parse(String(raw ?? ''));
    return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
  };

  return [...uniqueAppTrades, ...groupedBrokerRows].map((row): ClosedTradeRecord => {
    const trade = row.trade;
    const allocation = resolveClosedTradeAllocation(
      trade.shares,
      row.allocationType,
      row.guestAllocations ?? [],
      row.allocationKey ? closedTradeAllocations?.[row.allocationKey] : undefined,
      row.cashQuantity
    );
    return {
      ...row,
      ...allocation,
      saleExecutions: row.saleExecutions ?? [],
      entryPrice: firstPositivePrice(row.entryPrice, trade.avgBuyPrice, trade.entryPrice),
      exitPrice: firstPositivePrice(
        row.exitPrice,
        trade.sellPrice,
        trade.exitPrice,
        row.source === 'tradenet' ? trade.price : undefined
      ),
      grossProfit: finiteNumberOrNull(row.grossProfit) ?? finiteNumberOrNull(trade.grossProfit),
      priceCurrency: String(row.priceCurrency ?? trade.currency ?? '').trim().toUpperCase(),
      allocationType: allocation.fundingType,
      allocationTypes: [allocation.fundingType]
    };
  }).sort((a, b) => getExitTimestamp(b) - getExitTimestamp(a));
}

/** Aggregate display totals without turning unknown net profit into a fabricated zero. */
export function summarizeClosedHistoryRows(trades: readonly ClosedHistoryRow[]): {
  realizedNet: number;
  totalFees: number;
  hasIncompleteCommissions: boolean;
  hasUnknownProfit: boolean;
  knownProfitCount: number;
  winningTrades: number;
  averageHoldingDays: number | null;
  winRate: number;
} {
  // Bounded results are useful per-row, but are not exact realized P&L and
  // must not enter the Known Net P&L or win-rate denominator.
  const profitKnownTrades = trades.filter((row) =>
    row.profit !== null && row.profitIsUpperBound !== true
  );
  const winningTrades = profitKnownTrades.filter((row) => (row.profit ?? 0) > 0).length;
  const knownDurations = trades
    .map((row) => Number(row.trade.holdingDays ?? row.trade.daysHeld))
    .filter((days) => Number.isFinite(days) && days >= 0);

  return {
    realizedNet: profitKnownTrades.reduce((total, row) => total + (row.profit ?? 0), 0),
    totalFees: trades.reduce((total, row) => total + (
      row.feesTotal !== undefined && Number.isFinite(row.feesTotal)
        ? row.feesTotal
        : ((row.fees || 0) + (row.commissions || 0))
    ), 0),
    hasIncompleteCommissions: trades.some((row) =>
      row.commissionsComplete === false || row.feesComplete === false
    ),
    hasUnknownProfit: profitKnownTrades.length < trades.length,
    knownProfitCount: profitKnownTrades.length,
    winningTrades,
    averageHoldingDays: knownDurations.length
      ? knownDurations.reduce((total, days) => total + days, 0) / knownDurations.length
      : null,
    winRate: profitKnownTrades.length ? (winningTrades / profitKnownTrades.length) * 100 : 0
  };
}

export type ClosedHistoryDateRange = 'all' | '7d' | '30d' | '90d' | 'year';
export type ClosedHistoryPerformanceFilter = 'all' | 'profitable' | 'losing' | 'breakeven' | 'unknown';
export type ClosedHistoryFundingFilter = 'all' | 'cash' | 'margin' | 'mix';

export interface ClosedHistoryFilters {
  query: string;
  dateRange: ClosedHistoryDateRange;
  performance: ClosedHistoryPerformanceFilter;
  funding: ClosedHistoryFundingFilter;
}

interface FilterableClosedHistoryRow {
  trade?: {
    ticker?: unknown;
    exitDate?: unknown;
    sellDate?: unknown;
    closedAt?: unknown;
    date?: unknown;
    shares?: unknown;
  };
  profit?: number | null;
  profitIsUpperBound?: boolean;
  allocationType?: unknown;
}

function getClosedHistoryTimestamp(row: FilterableClosedHistoryRow): number {
  const trade = row.trade;
  const raw = trade?.exitDate ?? trade?.sellDate ?? trade?.closedAt ?? trade?.date;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw > 1e12) return raw;
    if (raw > 20_000 && raw < 100_000) {
      return Date.UTC(1899, 11, 30) + raw * 86_400_000;
    }
  }
  const parsed = Date.parse(String(raw ?? ''));
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function isKnownClosedTradeProfit(row: FilterableClosedHistoryRow): boolean {
  return typeof row.profit === 'number' &&
    Number.isFinite(row.profit) &&
    row.profitIsUpperBound !== true;
}

/** Filter already-normalized display rows without changing their financial values. */
export function filterClosedHistoryRows<T extends FilterableClosedHistoryRow>(
  rows: readonly T[],
  filters: ClosedHistoryFilters,
  now = Date.now()
): T[] {
  const query = filters.query.trim().toLocaleLowerCase();
  let earliestTimestamp = Number.NEGATIVE_INFINITY;
  if (filters.dateRange === '7d') earliestTimestamp = now - 7 * 86_400_000;
  else if (filters.dateRange === '30d') earliestTimestamp = now - 30 * 86_400_000;
  else if (filters.dateRange === '90d') earliestTimestamp = now - 90 * 86_400_000;
  else if (filters.dateRange === 'year') {
    const current = new Date(now);
    earliestTimestamp = new Date(current.getFullYear(), 0, 1).getTime();
  }

  return rows.filter((row) => {
    if (query && !String(row.trade?.ticker ?? '').toLocaleLowerCase().includes(query)) return false;

    if (filters.dateRange !== 'all') {
      const timestamp = getClosedHistoryTimestamp(row);
      if (!Number.isFinite(timestamp) || timestamp < earliestTimestamp || timestamp > now) return false;
    }

    const knownProfit = isKnownClosedTradeProfit(row);
    if (filters.performance === 'unknown' && knownProfit) return false;
    if (filters.performance === 'profitable' && (!knownProfit || Number(row.profit) <= 0)) return false;
    if (filters.performance === 'losing' && (!knownProfit || Number(row.profit) >= 0)) return false;
    if (filters.performance === 'breakeven' && (!knownProfit || Number(row.profit) !== 0)) return false;

    if (filters.funding !== 'all' &&
      String(row.allocationType ?? 'unclassified').toLowerCase() !== filters.funding) return false;

    return true;
  });
}

export type ClosedHistorySortOrder = 'newest' | 'oldest' | 'profit-high' | 'profit-low' | 'largest';

/** Sort display rows without mutating them or treating unknown values as zero. */
export function sortClosedHistoryRows<T extends FilterableClosedHistoryRow>(
  rows: readonly T[],
  sortOrder: ClosedHistorySortOrder
): T[] {
  const indexedRows = rows.map((row, index) => ({ row, index }));
  indexedRows.sort((left, right) => {
    let comparison = 0;
    if (sortOrder === 'newest' || sortOrder === 'oldest') {
      const leftTime = getClosedHistoryTimestamp(left.row);
      const rightTime = getClosedHistoryTimestamp(right.row);
      const leftKnown = Number.isFinite(leftTime);
      const rightKnown = Number.isFinite(rightTime);
      if (leftKnown !== rightKnown) return leftKnown ? -1 : 1;
      if (leftKnown && rightKnown) comparison = sortOrder === 'newest' ? rightTime - leftTime : leftTime - rightTime;
    } else if (sortOrder === 'profit-high' || sortOrder === 'profit-low') {
      const leftKnown = isKnownClosedTradeProfit(left.row);
      const rightKnown = isKnownClosedTradeProfit(right.row);
      if (leftKnown !== rightKnown) return leftKnown ? -1 : 1;
      if (leftKnown && rightKnown) comparison = sortOrder === 'profit-high'
        ? Number(right.row.profit) - Number(left.row.profit)
        : Number(left.row.profit) - Number(right.row.profit);
    } else {
      const leftShares = finiteNumberOrNull(left.row.trade?.shares);
      const rightShares = finiteNumberOrNull(right.row.trade?.shares);
      if ((leftShares !== null) !== (rightShares !== null)) return leftShares !== null ? -1 : 1;
      if (leftShares !== null && rightShares !== null) comparison = Math.abs(rightShares) - Math.abs(leftShares);
    }
    return comparison || left.index - right.index;
  });
  return indexedRows.map(({ row }) => row);
}
