import { getGuestAssignedCashHoldings, type GuestCashHolding } from '../../../domain/guestPortfolio';
import { formatUSD } from '../../../utils/formatters';
import { getUsEquityMarketSession } from '../../../services/marketSession';
import type {
  ActiveBrokerTranche,
  ActiveTrancheMix,
  ActiveTrancheType,
  CashStockHolding,
  PortfolioState,
  QuoteDetails
} from '../../../types/portfolio';
import type { PortfolioTransactionEvent } from '../../../types/portfolioTransaction';

/** The read-only depth action is available overnight as a best-effort TradeNet feed probe. */
export function shouldShowCashHoldingMarketDepth(date = new Date()): boolean {
  const session = getUsEquityMarketSession(date);
  return session === 'OVERNIGHT' || session === 'PRE' || session === 'REGULAR' || session === 'POST';
}

type CashHoldingGroup<T extends { ticker: string }> = {
  key: string;
  label: string;
  holdings: T[];
};

type CashHoldingTableRow<T extends { ticker: string }> =
  | { type: 'group'; key: string; label: string }
  | { type: 'holding'; key: string; holding: T };

/**
 * Build table rows at group granularity. Group headings have their own stable
 * keyed sibling rows, instead of being nested inside the first holding fragment.
 */
export function buildCashHoldingTableRows<T extends { ticker: string }>(
  groups: CashHoldingGroup<T>[],
  isAdmin: boolean
): CashHoldingTableRow<T>[] {
  return groups.flatMap((group) => [
    ...(isAdmin
      ? [{ type: 'group' as const, key: `group-${group.key}`, label: group.label }]
      : []),
    ...group.holdings.map((holding) => ({
      type: 'holding' as const,
      key: `holding-${group.key}-${holding.ticker}`,
      holding
    }))
  ]);
}

export function selectCashCushionPortfolioState(state: PortfolioState) {
  return {
    brokerAccountInfo: state.brokerAccountInfo,
    brokerExecutedTrades: state.brokerExecutedTrades,
    guestPortfolioSnapshot: state.guestPortfolioSnapshot,
    activeTrancheGuestAssignments: state.activeTrancheGuestAssignments,
    activeTrancheTypes: state.activeTrancheTypes,
    activeTrancheMixes: state.activeTrancheMixes,
    portfolioSettings: state.portfolioSettings,
    cashHoldings: state.cashCushion?.holdings,
    positions: state.positions,
    transactionEvents: state.transactionEvents
  };
}

export function areCashCushionPortfolioStatesEqual(
  previous: ReturnType<typeof selectCashCushionPortfolioState>,
  next: ReturnType<typeof selectCashCushionPortfolioState>
): boolean {
  return previous.brokerAccountInfo === next.brokerAccountInfo &&
    previous.brokerExecutedTrades === next.brokerExecutedTrades &&
    previous.guestPortfolioSnapshot === next.guestPortfolioSnapshot &&
    previous.activeTrancheGuestAssignments === next.activeTrancheGuestAssignments &&
    previous.activeTrancheTypes === next.activeTrancheTypes &&
    previous.activeTrancheMixes === next.activeTrancheMixes &&
    previous.portfolioSettings === next.portfolioSettings &&
    previous.cashHoldings === next.cashHoldings &&
    previous.positions === next.positions &&
    previous.transactionEvents === next.transactionEvents;
}

export function formatDailyQuoteRange(details: Pick<QuoteDetails, 'high' | 'low'>): string {
  return `H ${formatUSD(details.high)} / L ${formatUSD(details.low)}`;
}

export function getAssignedGuestIds(assignments: Record<string, string> | undefined): string[] {
  return [...new Set(Object.values(assignments || {}).filter(Boolean))].sort();
}

function finiteCashHoldingNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Validate a pending cash / borrowed-share split before it can be saved.
 * This rejects incomplete allocations instead of silently deriving or clamping either side.
 */
export function validateActiveTrancheMixDraft(
  cashValue: unknown,
  marginValue: unknown,
  totalQuantity: unknown
): ActiveTrancheMix | null {
  const cash = finiteCashHoldingNumber(cashValue);
  const margin = finiteCashHoldingNumber(marginValue);
  const total = finiteCashHoldingNumber(totalQuantity);
  if (cash === null || margin === null || total === null || total <= 0) return null;
  if (cash < 0 || margin < 0 || cash > total || margin > total) return null;
  const precisionScale = Math.max(1, Math.abs(total), Math.abs(cash), Math.abs(margin));
  const tolerance = Number.EPSILON * precisionScale * 8;
  if (Math.abs(cash + margin - total) > tolerance) return null;
  return { cash, margin };
}

function finiteCashHoldingProduct(left: number, right: number): number | null {
  const product = left * right;
  return Number.isFinite(product) ? product : null;
}

export function getCashHoldingMarketPrice(holding: { currentPrice?: unknown; price?: unknown }): number | null {
  const positivePrice = (value: unknown): number | null => {
    const parsed = finiteCashHoldingNumber(value);
    return parsed !== null && parsed > 0 ? parsed : null;
  };
  return positivePrice(holding.currentPrice) ?? positivePrice(holding.price);
}

export interface CashHoldingDisplayMetrics {
  shares: number;
  price: number | null;
  averagePrice: number | null;
  averageValue: number | null;
  marketValue: number | null;
  unrealizedPnl: number | null;
  unrealizedPnlPercent: number | null;
  allocation: number | null;
}

export function getCashHoldingDisplayMetrics(
  holding: { shares: unknown; currentPrice?: unknown; price?: unknown; averagePrice?: unknown },
  pricedMarketValueTotal: number,
  unpricedHoldingCount: number
): CashHoldingDisplayMetrics {
  const parsedShares = finiteCashHoldingNumber(holding.shares);
  const shares = parsedShares !== null && parsedShares > 0 ? parsedShares : 0;
  const price = getCashHoldingMarketPrice(holding);
  const parsedAveragePrice = finiteCashHoldingNumber(holding.averagePrice);
  const averagePrice = parsedAveragePrice !== null && parsedAveragePrice > 0 ? parsedAveragePrice : null;
  const averageValue = averagePrice === null || shares <= 0 ? null : finiteCashHoldingProduct(shares, averagePrice);
  const marketValue = price === null || shares <= 0 ? null : finiteCashHoldingProduct(shares, price);
  const canCompare = averageValue !== null && averageValue > 0 && marketValue !== null;
  const unrealizedPnl = canCompare ? marketValue - averageValue : null;
  const unrealizedPnlPercent = canCompare && unrealizedPnl !== null ? unrealizedPnl / averageValue * 100 : null;
  const allocation = unpricedHoldingCount === 0 &&
    Number.isFinite(pricedMarketValueTotal) && pricedMarketValueTotal > 0 && marketValue !== null
    ? marketValue / pricedMarketValueTotal * 100
    : null;
  return {
    shares, price, averagePrice, averageValue, marketValue,
    unrealizedPnl: unrealizedPnl !== null && Number.isFinite(unrealizedPnl) ? unrealizedPnl : null,
    unrealizedPnlPercent: unrealizedPnlPercent !== null && Number.isFinite(unrealizedPnlPercent) ? unrealizedPnlPercent : null,
    allocation: allocation !== null && Number.isFinite(allocation) ? allocation : null
  };
}

export type CashHoldingSortKey = 'ticker' | 'marketValue' | 'unrealizedPnl' | 'allocation';
export type CashHoldingSortDirection = 'asc' | 'desc';

export interface CashHoldingDisplayRow<T extends { ticker: string }> {
  group: { key: string; label: string };
  holding: T;
}

/**
 * Filter and sort the administrator Balance table without changing its source
 * records. Existing guest-assignment groups stay intact; unknown numeric
 * metrics remain last in both sort directions.
 */
export function filterAndSortCashHoldingDisplayRows<
  T extends {
    ticker: string;
    shares: unknown;
    currentPrice?: unknown;
    price?: unknown;
    averagePrice?: unknown;
  }
>(
  rows: ReadonlyArray<CashHoldingDisplayRow<T>>,
  options: {
    searchQuery: string;
    unpricedOnly: boolean;
    sortKey: CashHoldingSortKey;
    sortDirection: CashHoldingSortDirection;
    pricedMarketValueTotal: number;
    unpricedHoldingCount: number;
  }
): CashHoldingDisplayRow<T>[] {
  const query = options.searchQuery.trim().toUpperCase();
  const groups = new Map<string, {
    rows: Array<{
      row: CashHoldingDisplayRow<T>;
      sortValue: string | number | null;
      originalIndex: number;
    }>;
  }>();

  rows.forEach((row, originalIndex) => {
    const ticker = row.holding.ticker.trim();
    if (query && !ticker.toUpperCase().includes(query)) return;

    const metrics = getCashHoldingDisplayMetrics(
      row.holding,
      options.pricedMarketValueTotal,
      options.unpricedHoldingCount
    );
    if (options.unpricedOnly && metrics.price !== null) return;

    const sortValue: string | number | null = options.sortKey === 'ticker'
      ? ticker.toUpperCase()
      : metrics[options.sortKey];

    let group = groups.get(row.group.key);
    if (!group) {
      group = { rows: [] };
      groups.set(row.group.key, group);
    }
    group.rows.push({ row, sortValue, originalIndex });
  });

  return Array.from(groups.values()).flatMap(({ rows: groupRows }) => {
    groupRows.sort((left, right) => {
      if (left.sortValue === null && right.sortValue !== null) return 1;
      if (left.sortValue !== null && right.sortValue === null) return -1;
      if (left.sortValue === null && right.sortValue === null) {
        return left.originalIndex - right.originalIndex;
      }

      const comparison = typeof left.sortValue === 'string' && typeof right.sortValue === 'string'
        ? left.sortValue.localeCompare(right.sortValue)
        : Number(left.sortValue) - Number(right.sortValue);
      const directedComparison = options.sortDirection === 'desc' ? -comparison : comparison;
      return directedComparison || left.originalIndex - right.originalIndex;
    });
    return groupRows.map(({ row }) => row);
  });
}

/**
 * Return only unreversed cash/margin balance adjustments that the store's
 * guarded reversal command explicitly supports. Trade, lot and corporate
 * action events remain excluded.
 */
export function getReversibleBalanceAdjustmentEvents(
  events: readonly PortfolioTransactionEvent[] | undefined
): PortfolioTransactionEvent[] {
  if (!Array.isArray(events) || events.length === 0) return [];
  const eventsById = new Map(events.map((event) => [event.id, event]));
  const reversedEventIds = new Set<string>();
  for (const correction of events) {
    if (correction.type !== 'correction' || typeof correction.relatedEventId !== 'string') continue;
    const original = eventsById.get(correction.relatedEventId);
    if (!original || (original.type !== 'cash.adjustment' && original.type !== 'margin.adjustment')) continue;
    const cashDeltaMatches = original.cashDelta === undefined
      ? correction.cashDelta === undefined
      : typeof correction.cashDelta === 'number' &&
        Math.abs(correction.cashDelta + original.cashDelta) <= 1e-10;
    const debtDeltaMatches = original.marginDebtDelta === undefined
      ? correction.marginDebtDelta === undefined
      : typeof correction.marginDebtDelta === 'number' &&
        Math.abs(correction.marginDebtDelta + original.marginDebtDelta) <= 1e-10;
    if (cashDeltaMatches && debtDeltaMatches) reversedEventIds.add(original.id);
  }
  return events
    .filter((event) => {
      if (event.type !== 'cash.adjustment' && event.type !== 'margin.adjustment') return false;
      if (reversedEventIds.has(event.id)) return false;
      return [event.cashDelta, event.marginDebtDelta].some((delta) =>
        typeof delta === 'number' && Number.isFinite(delta) && Math.abs(delta) > 1e-10
      );
    })
    .sort((left, right) => right.recordedAt - left.recordedAt)
    .slice(0, 5);
}

type ActiveTrancheQuoteRecord = {
  currentPrice?: unknown;
  price?: unknown;
  quoteUpdatedAt?: unknown;
  quoteDetails?: { sourceTimestamp?: unknown; receivedAt?: unknown; transport?: unknown;[key: string]: unknown };
};

export function getActiveTrancheMarketPrice(
  tranche: { ticker: string; marketPrice?: unknown },
  cashHoldings: Array<{ ticker: string } & ActiveTrancheQuoteRecord>,
  positions: Record<string, ActiveTrancheQuoteRecord>
): number | null {
  const ticker = tranche.ticker.trim().toUpperCase();
  const cashHolding = cashHoldings.find((holding) => holding.ticker.trim().toUpperCase() === ticker);
  const position = positions[ticker];

  // Prefer the newest verifiable observation across cash and margin ledgers.
  // q events may carry an ISO ltt value that the provider cannot normalize into
  // a numeric sourceTimestamp; their local receive time is still authoritative.
  // The broker tranche snapshot has no observation timestamp and is last resort.
  let latestTimestamp = 0;
  let latestPrice: number | null = null;
  for (const candidate of [cashHolding, position]) {
    if (!candidate) continue;
    const price = getCashHoldingMarketPrice(candidate);
    const sourceTimestamp = Number(candidate.quoteDetails?.sourceTimestamp);
    const arrivalTimestamp = candidate.quoteDetails?.transport === 'websocket'
      ? Number(candidate.quoteDetails?.receivedAt) || Number(candidate.quoteUpdatedAt)
      : 0;
    const orderingTimestamp = Number.isFinite(sourceTimestamp) && sourceTimestamp > 0
      ? sourceTimestamp
      : Number.isFinite(arrivalTimestamp) && arrivalTimestamp > 0
        ? arrivalTimestamp
        : 0;
    if (price !== null && orderingTimestamp > latestTimestamp) {
      latestTimestamp = orderingTimestamp;
      latestPrice = price;
    }
  }
  if (latestPrice !== null) return latestPrice;

  return getCashHoldingMarketPrice(cashHolding || {}) ??
    getCashHoldingMarketPrice(position || {}) ??
    getCashHoldingMarketPrice({ currentPrice: tranche.marketPrice });
}

/**
 * Summarize only positive-share holdings with verifiable positive market prices.
 * Missing prices remain visible as unpriced rather than being valued at zero.
 */
export function summarizeCashHoldings<T extends { shares: unknown; currentPrice?: unknown; price?: unknown }>(
  holdings: ReadonlyArray<T>
): { unpricedHoldingCount: number; pricedHoldingCount: number; stocksTotal: number } {
  let unpricedHoldingCount = 0;
  let pricedHoldingCount = 0;
  let stocksTotal = 0;

  for (const holding of holdings) {
    const shares = finiteCashHoldingNumber(holding.shares);
    if (shares === null || shares <= 0) continue;
    const price = getCashHoldingMarketPrice(holding);
    const marketValue = price === null ? null : finiteCashHoldingProduct(shares, price);
    if (marketValue === null) unpricedHoldingCount++;
    else {
      const nextTotal = stocksTotal + marketValue;
      if (!Number.isFinite(nextTotal)) {
        unpricedHoldingCount++;
        continue;
      }
      pricedHoldingCount++;
      stocksTotal = nextTotal;
    }
  }

  return { unpricedHoldingCount, pricedHoldingCount, stocksTotal };
}

type CashHoldingLike = CashStockHolding | GuestCashHolding;

interface CashHoldingDisplayGroupsInput {
  isAdmin: boolean;
  guestNames: ReadonlyMap<string, string>;
  guestDirectoryPending: boolean;
  guestUnavailableLabel: string;
  activeTranches: ActiveBrokerTranche[];
  activeTrancheGuestAssignments: Record<string, string>;
  activeTrancheTypes: Record<string, ActiveTrancheType>;
  activeTrancheMixes: Record<string, ActiveTrancheMix>;
  cashHoldings: CashStockHolding[];
  holdings: CashHoldingLike[];
}

/** Build the admin guest-assignment groups and the exact display rows for Balance. */
export function buildCashHoldingDisplayGroups(input: CashHoldingDisplayGroupsInput): {
  adminHoldingGroups: CashHoldingGroup<GuestCashHolding>[];
  unassignedHoldings: CashStockHolding[];
  displayHoldingGroups: CashHoldingGroup<CashHoldingLike>[];
  displayTableRows: CashHoldingTableRow<CashHoldingLike>[];
} {
  const adminHoldingGroups = input.isAdmin
    ? getAssignedGuestIds(input.activeTrancheGuestAssignments).map((guestId) => ({
      key: guestId,
      label: input.guestNames.get(guestId) ||
        (input.guestDirectoryPending ? '' : input.guestUnavailableLabel),
      holdings: getGuestAssignedCashHoldings({
        guestId,
        activeTranches: input.activeTranches,
        assignments: input.activeTrancheGuestAssignments,
        types: input.activeTrancheTypes,
        mixes: input.activeTrancheMixes,
        cashHoldings: input.cashHoldings
      })
    })).filter((group) => group.holdings.length > 0)
    : [];

  const unassignedHoldings = input.isAdmin
    ? (() => {
      const assignedByTicker = new Map<string, number>();
      adminHoldingGroups.forEach((group) => group.holdings.forEach((holding) => {
        assignedByTicker.set(holding.ticker, (assignedByTicker.get(holding.ticker) || 0) + holding.shares);
      }));
      return input.cashHoldings.flatMap((holding) => {
        const brokerShares = finiteCashHoldingNumber(holding.shares) ?? 0;
        const shares = Math.max(0, brokerShares - (assignedByTicker.get(holding.ticker) || 0));
        return shares > 1e-8 ? [{ ...holding, shares }] : [];
      });
    })()
    : [];

  const displayHoldingGroups: CashHoldingGroup<CashHoldingLike>[] = input.isAdmin
    ? [
      ...adminHoldingGroups,
      ...(unassignedHoldings.length
        ? [{ key: 'unassigned', label: 'Unassigned · shared holdings', holdings: unassignedHoldings }]
        : [])
    ]
    : [{ key: 'guest', label: '', holdings: input.holdings }];

  return {
    adminHoldingGroups,
    unassignedHoldings,
    displayHoldingGroups,
    displayTableRows: buildCashHoldingTableRows(displayHoldingGroups, input.isAdmin)
  };
}

