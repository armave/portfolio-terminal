type FeeRecord = Record<string, unknown>;
function asFeeRecord(value: unknown): FeeRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as FeeRecord;
}

function firstFiniteNumber(...values: unknown[]): number | null {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function hasCompleteFiniteAllocationMap(value: unknown): value is FeeRecord {
  const allocations = asFeeRecord(value);
  return allocations !== null &&
    Object.values(allocations).every(amount => firstFiniteNumber(amount) !== null);
}



const BUY_SIDES = new Set(['buy', 'b', 'purchase', 'bought', '1']);
const SELL_SIDES = new Set(['sell', 's', 'sale', 'sold', '2']);

/**
 * Reattach locally persisted cashflow allocations when freshly fetched broker rows
 * omit client-calculated fields. Broker refreshes are authoritative for execution
 * facts, but are not authoritative for the fee allocations derived by this app.
 */
export function preservePersistedBrokerFeeAllocations<T extends object>(
  executions: T[],
  persistedExecutions: readonly unknown[]
): T[] {
  const rowsWithAllocations = new Map<string, FeeRecord>();
  for (const candidate of persistedExecutions) {
    const trade = asFeeRecord(candidate);
    if (!trade) continue;
    const id = trade.id == null ? '' : String(trade.id);
    const allocations = asFeeRecord(trade.marginFeeAllocations);
    const openAllocations = asFeeRecord(trade.openMarginFeeAllocations);
    // An explicitly empty, valid allocation map is known-zero evidence.
    // Keep it across broker refreshes just like a non-zero allocation map.
    const hasClosedFeeEvidence = hasCompleteFiniteAllocationMap(allocations) ||
      firstFiniteNumber(trade.marginFee) !== null;
    const hasOpenFeeEvidence = hasCompleteFiniteAllocationMap(openAllocations) ||
      firstFiniteNumber(trade.openMarginFee) !== null;
    if (!id || (!hasClosedFeeEvidence && !hasOpenFeeEvidence)) continue;
    rowsWithAllocations.set(id, trade);
  }

  return executions.map((trade) => {
    const current = asFeeRecord(trade) ?? {};
    const id = current.id == null ? '' : String(current.id);
    const persisted = id ? rowsWithAllocations.get(id) : undefined;
    if (!persisted) return trade;
    const side = String(current.side ?? '').trim().toLowerCase();
    if (BUY_SIDES.has(side)) {
      // An explicit empty open-allocation object is a calculated clearing result,
      // not a missing provider field. Never resurrect an older buy-side allocation.
      if (hasCompleteFiniteAllocationMap(current.openMarginFeeAllocations) ||
          firstFiniteNumber(current.openMarginFee) !== null) return trade;
      return {
        ...trade,
        openMarginFeeAllocations: persisted.openMarginFeeAllocations,
        openMarginFee: persisted.openMarginFee
      } as T;
    }
    // Sell-side cashflow allocations are app-owned history, not broker facts.
    const currentAllocations = asFeeRecord(current.marginFeeAllocations);
    const hasFreshCalculatedAllocations = hasCompleteFiniteAllocationMap(currentAllocations) &&
      Object.keys(currentAllocations).length > 0;
    const currentMarginFee = firstFiniteNumber(current.marginFee);
    if (hasFreshCalculatedAllocations ||
        (currentMarginFee !== null && currentMarginFee !== 0)) return trade;

    // An empty/zero fresh broker placeholder is not authoritative for this
    // app-owned allocation. Reattach the latest persisted local value (including
    // an explicitly empty known-zero map) rather than losing it on refresh.
    return {
      ...trade,
      marginFeeAllocations: persisted.marginFeeAllocations,
      marginFee: persisted.marginFee,
      feesAndCommissions: persisted.feesAndCommissions,
      netProfit: persisted.netProfit
    } as T;
  });
}


/** Merge a refreshed bounded broker page into the retained execution history. */
export function mergeBrokerExecutionHistory<T extends object>(persisted: T[], fetched: T[]): T[] {
  const byId = new Map<string, T>();
  for (const trade of persisted) {
    const record = asFeeRecord(trade);
    const id = record?.id == null ? '' : String(record.id);
    if (id) byId.set(id, trade);
  }
  for (const trade of fetched) {
    const record = asFeeRecord(trade);
    const id = record?.id == null ? '' : String(record.id);
    if (!id || !record) continue;
    const previous = byId.get(id);
    byId.set(id, previous ? { ...asFeeRecord(previous), ...record } as T : trade);
  }
  return [...byId.values()].sort((left, right) => {
    const a = asFeeRecord(left) ?? {};
    const b = asFeeRecord(right) ?? {};
    const aTime = Date.parse(String(a.executedAt ?? a.date ?? ''));
    const bTime = Date.parse(String(b.executedAt ?? b.date ?? ''));
    if (!Number.isFinite(aTime)) return Number.isFinite(bTime) ? -1 : 0;
    if (!Number.isFinite(bTime)) return 1;
    return aTime - bTime || String(a.id).localeCompare(String(b.id));
  });
}

export function applyCashflowAllocationsToBrokerExecutions<T extends object>(
  executions: T[],
  allocationsBySell: ReadonlyMap<number, Record<string, number>>,
  allocationsByOpenBuy: ReadonlyMap<number, Record<string, number>> = new Map()
): T[] {
  return executions.map((trade, index) => {
    const record = asFeeRecord(trade) ?? {};
    const side = String(record.side ?? '').trim().toLowerCase();

    if (BUY_SIDES.has(side)) {
      const openMarginFeeAllocations = Object.fromEntries(
        Object.entries(allocationsByOpenBuy.get(index) ?? {})
          .map(([id, amount]) => [id, Number(amount.toFixed(6))])
      ) as Record<string, number>;
      const openMarginFee = Number(
        Object.values(openMarginFeeAllocations)
          .reduce((sum, amount) => sum + (Number(amount) || 0), 0)
          .toFixed(2)
      );
      const hadPreviousOpenAllocation = record.openMarginFeeAllocations !== undefined ||
        record.openMarginFee !== undefined;
      if (!hadPreviousOpenAllocation && Object.keys(openMarginFeeAllocations).length === 0) return trade;
      if (
        JSON.stringify(record.openMarginFeeAllocations ?? {}) === JSON.stringify(openMarginFeeAllocations) &&
        Number(record.openMarginFee ?? 0) === openMarginFee
      ) return trade;
      return { ...trade, openMarginFeeAllocations, openMarginFee } as T;
    }

    if (!SELL_SIDES.has(side)) return trade;

    // Rebuild from the current broker cashflows. Keeping the old allocation
    // object here would retain fees from cashflow rows that were replaced/removed.
    const marginFeeAllocations = Object.fromEntries(
      Object.entries(allocationsBySell.get(index) ?? {})
        .map(([id, amount]) => [id, Number(amount.toFixed(6))])
    ) as Record<string, number>;
    const marginFee = Number(
      Object.values(marginFeeAllocations)
        .reduce((sum, amount) => sum + (Number(amount) || 0), 0)
        .toFixed(2)
    );
    const commissionValue = firstFiniteNumber(record.commission);
    const previousAllocationRecord = asFeeRecord(record.marginFeeAllocations);
    const previousAllocationValues = previousAllocationRecord
      ? Object.values(previousAllocationRecord).map(value => firstFiniteNumber(value))
      : null;
    const previousAllocationsComplete = previousAllocationValues !== null &&
      previousAllocationValues.every((value): value is number => value !== null);
    const previousAllocatedMargin = previousAllocationsComplete
      ? previousAllocationValues.reduce((sum, value) => sum + Math.abs(value), 0)
      : null;
    const previousMarginValues = [
      firstFiniteNumber(record.marginFee),
      firstFiniteNumber(record.marginInterest)
    ].filter((value): value is number => value !== null);
    const previousMarginKnown = previousMarginValues.length > 0 || previousAllocatedMargin !== null;
    const previousMargin = previousMarginKnown
      ? Math.max(...previousMarginValues.map(value => Math.abs(value)), previousAllocatedMargin ?? 0)
      : null;
    const aggregateFees = firstFiniteNumber(record.feesAndCommissions);
    const commissionBase = commissionValue !== null
      ? Math.abs(commissionValue)
      : aggregateFees !== null && previousMargin !== null
        ? Math.max(0, Math.abs(aggregateFees) - previousMargin)
        : null;
    const parsedProfit = record.profit == null ? null : Number(record.profit);
    const profit = parsedProfit !== null && Number.isFinite(parsedProfit) ? parsedProfit : null;

    // An allocation refresh may prove the new margin fee, but it cannot prove
    // the commission component when both the broker commission and a safely
    // decomposable prior aggregate are absent.
    const feesAndCommissions = commissionBase === null
      ? null
      : Number((commissionBase + marginFee).toFixed(2));
    const netProfit = profit === null || feesAndCommissions === null
      ? null
      : Number((profit - feesAndCommissions).toFixed(2));
    const previousAllocations = record.marginFeeAllocations ?? {};
    const sameAllocations = JSON.stringify(previousAllocations) === JSON.stringify(marginFeeAllocations);
    const currentFees = firstFiniteNumber(record.feesAndCommissions);
    const feesMatch = feesAndCommissions === null
      ? record.feesAndCommissions == null
      : currentFees !== null && currentFees === feesAndCommissions;
    const netMatches = netProfit === null
      ? record.netProfit == null
      : firstFiniteNumber(record.netProfit) === netProfit;
    if (
      sameAllocations &&
      firstFiniteNumber(record.marginFee) === marginFee &&
      feesMatch &&
      netMatches
    ) return trade;
    return { ...trade, marginFeeAllocations, marginFee, feesAndCommissions, netProfit } as T;
  });
}

/** Collapse per-buy-lot open broker fees to the active ticker position for display/reporting. */
export function aggregateOpenBrokerMarginFeeAllocationsByTicker<T extends object>(
  executions: readonly T[],
  allocationsByOpenBuy: ReadonlyMap<number, Record<string, number>>
): Map<string, Record<string, number>> {
  const result = new Map<string, Record<string, number>>();
  executions.forEach((execution, index) => {
    const record = asFeeRecord(execution) ?? {};
    const side = String(record.side ?? '').trim().toLowerCase();
    if (!BUY_SIDES.has(side)) return;
    const ticker = String(record.ticker ?? '').trim().toUpperCase().replace(/\.US$/i, '');
    if (!ticker) return;
    const allocations = allocationsByOpenBuy.get(index);
    if (!allocations) return;
    const byFee = result.get(ticker) ?? {};
    for (const [feeId, amount] of Object.entries(allocations)) {
      byFee[feeId] = Number((((byFee[feeId] || 0) * 100 + Number(amount || 0) * 100) / 100).toFixed(2));
    }
    result.set(ticker, byFee);
  });
  return result;
}

/** Apply broker-imported financing fees to active app-owned Margin positions without
 * mutating the separate modeled/accrued `marginCharged` field. */
export function applyCashflowAllocationsToMarginPositions<T extends object>(
  positions: Record<string, T>,
  allocationsByPosition: ReadonlyMap<string, Record<string, number>>
): Record<string, T> {
  return Object.fromEntries(Object.entries(positions).map(([key, position]) => {
    const record = asFeeRecord(position) ?? {};
    const brokerMarginFeeAllocations = Object.fromEntries(
      Object.entries(allocationsByPosition.get(key) ?? {})
        .map(([id, amount]) => [id, Number(amount.toFixed(6))])
    ) as Record<string, number>;
    const brokerMarginFee = Number(
      Object.values(brokerMarginFeeAllocations)
        .reduce((sum, amount) => sum + (Number(amount) || 0), 0)
        .toFixed(2)
    );
    const hadPrevious = record.brokerMarginFeeAllocations !== undefined || record.brokerMarginFee !== undefined;
    if (!hadPrevious && Object.keys(brokerMarginFeeAllocations).length === 0) return [key, position];
    if (
      JSON.stringify(record.brokerMarginFeeAllocations ?? {}) === JSON.stringify(brokerMarginFeeAllocations) &&
      Number(record.brokerMarginFee ?? 0) === brokerMarginFee
    ) return [key, position];
    return [key, {
      ...position,
      brokerMarginFeeAllocations,
      brokerMarginFee
    }];
  }));
}

export function applyCashflowAllocationsToClosedTrades<T extends object>(
  trades: T[],
  allocationsByTrade: ReadonlyMap<number, number>,
  allocationDetailsByTrade?: ReadonlyMap<number, Record<string, number>>
): T[] {
  return trades.map((trade, index) => {
    const record = asFeeRecord(trade) ?? {};
    const hasAllocationDetails = allocationDetailsByTrade !== undefined;
    const hasMappedAmount = allocationsByTrade.has(index);
    const rawAddedFee = Number(allocationsByTrade.get(index) ?? 0);
    const addedFee = Number((Number.isFinite(rawAddedFee) ? Math.max(0, rawAddedFee) : 0).toFixed(2));
    const previousAllocations = asFeeRecord(record.marginFeeAllocations);
    const marginAliases = [
      firstFiniteNumber(record.marginInterest),
      firstFiniteNumber(record.marginFee)
    ].filter((value): value is number => value !== null);
    const allocationValues = previousAllocations
      ? Object.values(previousAllocations).map(value => firstFiniteNumber(value))
      : [];
    const previousAllocationsComplete = previousAllocations !== null &&
      allocationValues.every(value => value !== null);
    const previousMarginKnown = marginAliases.length > 0 || previousAllocationsComplete;
    const previousMargin = previousMarginKnown
      ? Math.max(
          ...marginAliases.map(value => Math.abs(value)),
          ...allocationValues.map(value => value === null ? 0 : Math.abs(value)),
          0
        )
      : null;
    const marginAllocationKnown = previousMarginKnown || hasMappedAmount || hasAllocationDetails;
    if (!marginAllocationKnown) return trade;

    const marginFeeAllocations = hasAllocationDetails
      ? Object.fromEntries(Object.entries(allocationDetailsByTrade.get(index) ?? {})
          .map(([cashflowId, amount]) => [cashflowId, Number(amount.toFixed(2))])
          .sort(([left], [right]) => String(left).localeCompare(String(right))))
      : undefined;
    // Do not infer a zero commission base from missing legacy fields. An
    // aggregate total can be split only when the previous margin component is
    // independently known; otherwise the revised total remains unavailable.
    const explicitCommission = firstFiniteNumber(record.commissions, record.commission);
    const aggregateFees = firstFiniteNumber(record.feesAndCommissions);
    const legacyCommission = firstFiniteNumber(record.totalCommissions);
    const commissionBase = explicitCommission !== null
      ? Math.abs(explicitCommission)
      : aggregateFees !== null && previousMargin !== null
        ? Math.max(0, Math.abs(aggregateFees) - previousMargin)
        : aggregateFees === null && legacyCommission !== null
          ? Math.abs(legacyCommission)
          : null;

    const net = firstFiniteNumber(record.netProfit, record.netRealizedGain);
    const gross = firstFiniteNumber(record.grossProfit);
    const netAfterFee = commissionBase !== null && gross !== null
      ? Number((gross - commissionBase - addedFee).toFixed(2))
      : net !== null && previousMargin !== null
        ? Number((net + previousMargin - addedFee).toFixed(2))
        : null;
    const feesTotal = commissionBase === null
      ? null
      : Number((commissionBase + addedFee).toFixed(2));

    if (
      feesTotal !== null &&
      Number(record.feesAndCommissions) === feesTotal &&
      Number(record.totalCommissions) === feesTotal &&
      Number(record.marginInterest) === addedFee &&
      Number(record.marginFee) === addedFee &&
      (!hasAllocationDetails || JSON.stringify(previousAllocations ?? {}) === JSON.stringify(marginFeeAllocations ?? {})) &&
      ((netAfterFee === null && record.netProfit == null && record.netRealizedGain == null) ||
        (netAfterFee !== null &&
          Number(record.netProfit ?? record.netRealizedGain) === netAfterFee &&
          Number(record.netRealizedGain ?? netAfterFee) === netAfterFee))
    ) return trade;

    return {
      ...trade,
      // Null means the new margin allocation is known but the full fee total is
      // not, because commission evidence or the old aggregate split is missing.
      feesAndCommissions: feesTotal,
      totalCommissions: feesTotal,
      marginInterest: addedFee,
      marginFee: addedFee,
      ...(hasAllocationDetails ? { marginFeeAllocations } : {}),
      netProfit: netAfterFee,
      netRealizedGain: netAfterFee
    } as T;
  });
}


export interface ClosedTradeFeeBreakdown {
  /** Known margin fee, or null when the source does not establish it. */
  fees: number | null;
  /** Known commission amount, or null when no commission source is present. */
  commissions: number | null;
  /** Known total or a lower bound from the individual components that are available. */
  feesTotal: number;
  commissionsKnown: boolean;
  marginFeeKnown?: boolean;
  feesComplete?: boolean;
}

/** Resolve fee components without treating absent margin or commission evidence as zero. */
export function resolveClosedTradeFeeBreakdown(trade: object): ClosedTradeFeeBreakdown {
  const record = asFeeRecord(trade) ?? {};
  const marginValue = firstFiniteNumber(record.marginFee, record.marginInterest);
  const allocationRecord = asFeeRecord(record.marginFeeAllocations);
  const allocationValues = allocationRecord
    ? Object.values(allocationRecord).map(amount => firstFiniteNumber(amount))
    : null;
  const marginFeeFromAllocations = allocationValues &&
      allocationValues.every((value): value is number => value !== null)
    ? allocationValues.reduce((total, value) => total + Math.abs(value), 0)
    : null;
  const marginFeeKnown = marginValue !== null || marginFeeFromAllocations !== null;
  const marginFee = marginValue !== null
    ? Math.max(Math.abs(Number(record.marginFee) || 0), Math.abs(Number(record.marginInterest) || 0))
    : marginFeeFromAllocations;
  const explicitValue = firstFiniteNumber(record.commissions, record.commission);
  const aggregateValue = firstFiniteNumber(record.feesAndCommissions);
  const totalValue = firstFiniteNumber(record.totalCommissions);
  const commissionsKnown = explicitValue !== null || totalValue !== null ||
    (aggregateValue !== null && marginFeeKnown);
  const commissions = explicitValue !== null
    ? Math.abs(explicitValue)
    : aggregateValue !== null && marginFee !== null
      ? Math.max(0, Math.abs(aggregateValue) - marginFee)
      : totalValue !== null ? Math.abs(totalValue) : null;
  const feesComplete = aggregateValue !== null ||
    (marginFeeKnown && commissionsKnown);
  const knownComponentTotal = (marginFee ?? 0) + (commissions ?? 0);
  const feesTotal = aggregateValue !== null
    ? Math.abs(aggregateValue)
    : Number(knownComponentTotal.toFixed(2));
  return {
    fees: marginFee === null ? null : Number(marginFee.toFixed(2)),
    commissions: commissions === null ? null : Number(commissions.toFixed(2)),
    feesTotal: Number(feesTotal.toFixed(2)),
    commissionsKnown,
    marginFeeKnown,
    feesComplete
  };
}


/** Resolve net P/L without presenting gross P/L as net when total cost evidence is incomplete. */
export function resolveClosedTradeNetProfit(
  trade: object,
  feeBreakdown: ClosedTradeFeeBreakdown
): number | null {
  const record = asFeeRecord(trade) ?? {};
  const netValue = firstFiniteNumber(record.netProfit, record.netRealizedGain);
  if (netValue !== null) return netValue;
  const grossValue = firstFiniteNumber(record.grossProfit);
  if (grossValue === null || !(feeBreakdown.feesComplete ?? feeBreakdown.commissionsKnown)) return null;
  return Number((grossValue - feeBreakdown.feesTotal).toFixed(2));
}

type ClosedHistoryRow = { trade: object };

/** Prefer broker rows for app/broker records that describe the same closed sale. */
export function deduplicateClosedHistoryRows<
  T extends ClosedHistoryRow,
  U extends ClosedHistoryRow
>(
  appRows: T[],
  brokerRows: U[]
): T[] {
  const matchKey = (trade: object): string | null => {
    const record = asFeeRecord(trade) ?? {};
    const ticker = String(record.ticker ?? '').trim().toUpperCase().replace(/\.US$/, '');
    const rawDate = record.exitDate ?? record.sellDate ?? record.closedAt ?? record.date;
    const timestamp = typeof rawDate === 'number' ? rawDate : Date.parse(String(rawDate ?? ''));
    const shares = Math.abs(Number(record.shares ?? record.quantity ?? 0));
    const rawSellPrice = record.sellPrice ?? record.exitPrice ?? record.price;
    const sellPrice = rawSellPrice === null || rawSellPrice === undefined || rawSellPrice === ''
      ? NaN : Math.abs(Number(rawSellPrice));
    if (!ticker || !Number.isFinite(timestamp) || !Number.isFinite(shares) || shares <= 0) return null;
    const date = new Date(timestamp);
    const day = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
    // A same-day, same-quantity execution is not enough to prove two records
    // describe the same sale. Compare the available per-share exit price too;
    // retain the legacy unknown-price fallback only when both sides lack it.
    const priceKey = Number.isFinite(sellPrice) && sellPrice > 0 ? sellPrice.toFixed(4) : 'unknown';
    return `${ticker}|${day}|${shares.toFixed(6)}|${priceKey}`;
  };
  const available = new Map<string, number>();
  for (const row of brokerRows) {
    const key = matchKey(row.trade);
    if (key) available.set(key, (available.get(key) || 0) + 1);
  }
  return appRows.filter((row) => {
    const key = matchKey(row.trade);
    const count = key ? available.get(key) || 0 : 0;
    if (!key || count <= 0) return true;
    available.set(key, count - 1);
    return false;
  });
}
