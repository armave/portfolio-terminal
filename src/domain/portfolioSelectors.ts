import type { BoardState, BrokerAssumptions, PositionRecord } from '../types/portfolio';
import { getPositiveMarketPrice, isValidFreeCashInput } from './portfolioValuation';
import { calculateSaleCommission } from './portfolioTransactions';
import {
  calculateCommission,
  calculateMarginInterest,
  collectOpenPositionTranches,
  resolveCommissionConfig
} from './portfolio';

/**
 * Compare only fields consumed by target-price, commission, lot-cost and margin
 * calculations. Live quote fields intentionally do not invalidate these inputs.
 */
export function arePortfolioPositionsFinanciallyEqual(
  previous: BoardState['positions'],
  next: BoardState['positions']
): boolean {
  const previousPositions = previous || {};
  const nextPositions = next || {};
  const previousTickers = Object.keys(previousPositions);
  const nextTickers = Object.keys(nextPositions);
  if (previousTickers.length !== nextTickers.length) return false;

  for (const ticker of previousTickers) {
    if (!Object.prototype.hasOwnProperty.call(nextPositions, ticker)) return false;
    const before = previousPositions[ticker];
    const after = nextPositions[ticker];
    if (before === after) continue;
    if (!before || !after ||
        before.ticker !== after.ticker ||
        before.shares !== after.shares ||
        before.pt !== after.pt ||
        before.commBuy !== after.commBuy ||
        before.startDate !== after.startDate ||
        before.tranches !== after.tranches) return false;
  }
  return true;
}

/** Returns the cost basis of all open margin-position tranches. */
export function getTotalPortfolioInvested(state?: BoardState | null): number {
  if (!state || typeof state !== 'object') return 0;
  return Object.values(state.positions || {}).reduce((acc, pos) => {
    return acc + (pos?.tranches || []).reduce((sum, tr) => sum + tr.qty * tr.price, 0);
  }, 0);
}

/** Resolve the same target-sale scope used by the portfolio projection table. */
export function getPortfolioProjectionTickers(state: BoardState): string[] {
  const tickers = Object.keys(state.positions || {});
  const activeView = state.activeView || '';
  const isCombined = activeView === 'COMBINED' ||
    (tickers.length !== 1 && !state.positions?.[activeView]);
  return isCombined
    ? tickers
    : [state.positions?.[activeView] ? activeView : tickers[0]]
      .filter((ticker): ticker is string => Boolean(ticker));
}


export interface MarginPositionMarketSummary {
  ticker: string;
  shares: number;
  costBasis: number | null;
  averageEntryPrice: number | null;
  marketPrice: number | null;
  marketValue: number | null;
  unrealizedPnl: number | null;
  unrealizedPnlPct: number | null;
  targetPrice: number | null;
}

function finitePositiveMarketInput(value: unknown): number | null {
  if (typeof value === 'boolean' || value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' ? Number(value.trim()) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function finiteNonNegativeMarketInput(value: unknown): number | null {
  if (typeof value === 'boolean' || value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export interface MarginPositionCostBasisResolution {
  status: 'complete' | 'unavailable';
  shares: number | null;
  totalQuantity: number | null;
  costBasis: number | null;
  averageEntryPrice: number | null;
  reason: string | null;
}

/** Resolve open-lot cost basis only when every lot is valid and quantity matches the position. */
export function resolveMarginPositionCostBasis(position: PositionRecord | null | undefined): MarginPositionCostBasisResolution {
  if (!position) return { status: 'unavailable', shares: null, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'position-unavailable' };
  const shares = finitePositiveMarketInput(position.shares);
  if (shares === null) return { status: 'unavailable', shares: null, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'open-shares-unavailable' };
  const tranches = Array.isArray(position.tranches) ? position.tranches : [];
  if (tranches.length === 0) return { status: 'unavailable', shares, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'open-lots-unavailable' };
  let totalQuantity = 0;
  let costBasis = 0;
  for (const tranche of tranches) {
    const quantity = finitePositiveMarketInput(tranche?.qty);
    const entryPrice = finitePositiveMarketInput(tranche?.price);
    if (quantity === null || entryPrice === null) return { status: 'unavailable', shares, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'invalid-open-lot' };
    const lotCost = quantity * entryPrice;
    if (!Number.isFinite(lotCost) || lotCost <= 0) return { status: 'unavailable', shares, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'invalid-open-lot' };
    totalQuantity += quantity;
    costBasis += lotCost;
    if (!Number.isFinite(totalQuantity) || !Number.isFinite(costBasis)) return { status: 'unavailable', shares, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'invalid-cost-basis' };
  }
  const tolerance = Math.max(1e-8, shares * 1e-8);
  if (Math.abs(totalQuantity - shares) > tolerance) return { status: 'unavailable', shares, totalQuantity, costBasis: null, averageEntryPrice: null, reason: 'lot-quantity-mismatch' };
  const averageEntryPrice = costBasis / shares;
  if (!Number.isFinite(costBasis) || costBasis <= 0 || !Number.isFinite(averageEntryPrice) || averageEntryPrice <= 0) return { status: 'unavailable', shares, totalQuantity, costBasis: null, averageEntryPrice: null, reason: 'invalid-cost-basis' };
  return { status: 'complete', shares, totalQuantity, costBasis, averageEntryPrice, reason: null };
}

export interface MarginPositionAllocationBasisResolution {
  status: 'complete' | 'unavailable';
  selectedCostBasis: number | null;
  portfolioCostBasis: number | null;
  selectedWeight: number | null;
  reason: string | null;
}

/** Resolve invested-cost weights only when every open Margin position has complete basis. */
export function resolveMarginPositionAllocationBasis(positions: BoardState['positions'], selectedTicker: string): MarginPositionAllocationBasisResolution {
  const selected = resolveMarginPositionCostBasis(positions?.[selectedTicker]);
  if (selected.status !== 'complete' || selected.costBasis === null) return { status: 'unavailable', selectedCostBasis: null, portfolioCostBasis: null, selectedWeight: null, reason: selected.reason || 'selected-position-cost-basis-incomplete' };
  let portfolioCostBasis = 0;
  let selectedFound = false;
  for (const [ticker, position] of Object.entries(positions || {})) {
    if (!position) return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis: null, selectedWeight: null, reason: 'portfolio-open-lots-incomplete' };
    const shares = finiteNonNegativeMarketInput(position.shares);
    if (shares === null) return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis: null, selectedWeight: null, reason: 'portfolio-open-shares-unavailable' };
    if (shares === 0) continue;
    const resolved = resolveMarginPositionCostBasis(position);
    if (resolved.status !== 'complete' || resolved.costBasis === null) return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis: null, selectedWeight: null, reason: 'portfolio-open-lots-incomplete' };
    portfolioCostBasis += resolved.costBasis;
    if (!Number.isFinite(portfolioCostBasis)) return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis: null, selectedWeight: null, reason: 'portfolio-cost-basis-invalid' };
    if (ticker === selectedTicker) selectedFound = true;
  }
  if (!selectedFound || !Number.isFinite(portfolioCostBasis) || portfolioCostBasis <= 0) return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis: null, selectedWeight: null, reason: 'selected-position-not-in-open-allocation' };
  const selectedWeight = selected.costBasis / portfolioCostBasis;
  if (!Number.isFinite(selectedWeight) || selectedWeight <= 0 || selectedWeight > 1 + 1e-8) return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis, selectedWeight: null, reason: 'portfolio-allocation-weight-invalid' };
  return { status: 'complete', selectedCostBasis: selected.costBasis, portfolioCostBasis, selectedWeight: Math.min(1, selectedWeight), reason: null };
}

/** Read-only active Margin position values for Combined comparison. */
export function getMarginPositionMarketSummaries(
  positions: BoardState['positions']
): MarginPositionMarketSummary[] {
  return Object.entries(positions || {}).flatMap(([ticker, position]) => {
    if (!position) return [];
    const shares = finitePositiveMarketInput(position.shares);
    if (shares === null) return [];
    const costBasisResolution = resolveMarginPositionCostBasis(position);
    const costBasis = costBasisResolution.status === 'complete' ? costBasisResolution.costBasis : null;
    const marketPrice = getPositiveMarketPrice(position.currentPrice);
    const totalValue = marketPrice === null ? Number.NaN : shares * marketPrice;
    const marketValue = Number.isFinite(totalValue) ? totalValue : null;
    const unrealizedPnl = marketValue !== null && costBasis !== null ? marketValue - costBasis : null;
    const averageEntryPrice = costBasis !== null && Number.isFinite(costBasis / shares)
      ? costBasis / shares
      : null;
    const unrealizedPnlPct = unrealizedPnl !== null && costBasis !== null && costBasis > 0
      ? (unrealizedPnl / costBasis) * 100
      : null;
    return [{
      ticker, shares, costBasis, averageEntryPrice, marketPrice, marketValue,
      unrealizedPnl, unrealizedPnlPct, targetPrice: getPositiveMarketPrice(position.pt)
    }];
  });
}

/** Sum hypothetical net proceeds from target-price sales after the configured sell commission. */
export function getPortfolioNetSaleProceeds(
  state: BoardState,
  rules: BrokerAssumptions,
  tickers: string[] = Object.keys(state.positions || {})
): number | null {
  return tickers.reduce<number | null>((total, ticker) => {
    if (total === null) return null;
    const position = state.positions?.[ticker];
    if (!position) return total;
    const shares = Number(position.shares);
    if (!Number.isFinite(shares)) return null;
    if (shares <= 0) return total;
    const exitPrice = Number(position.pt);
    if (!Number.isFinite(exitPrice) || exitPrice <= 0) return null;
    const grossProceeds = shares * exitPrice;
    return total + grossProceeds - calculateSaleCommission(shares, grossProceeds, rules);
  }, 0);
}

/** Returns free cash plus the current market value of cash-cushion holdings. */
export function getCashCushionTotal(state?: BoardState | null): number {
  if (!state?.cashCushion) return 0;
  const freeCashInput = state.cashCushion.freeCash === undefined
    ? state.cashBalance
    : state.cashCushion.freeCash;
  if (!isValidFreeCashInput(freeCashInput)) return Number.NaN;
  const cashVal = Number(freeCashInput ?? 0);
  const stocksVal = (state.cashCushion.holdings || []).reduce((sum, holding) => {
    const price = getPositiveMarketPrice(holding.currentPrice, holding.price) ?? 0;
    const shares = Number(holding.shares);
    return sum + (Number.isFinite(shares) && shares > 0 ? shares * price : 0);
  }, 0);
  return cashVal + stocksVal;
}


/** Resolve the stock symbol whose quote context backs the market-insights panel. */
export function getMarketInsightsTicker(state?: BoardState | null): string {
  if (!state) return '';
  const currentView = state.activeView;
  const isPositionView = Boolean(
    currentView &&
    !['COMBINED', 'CASH_CUSHION', 'BALANCE', 'CLOSED_HISTORY', 'SETTINGS'].includes(currentView) &&
    state.positions?.[currentView]
  );
  if (isPositionView) return currentView || '';
  const tickers = Object.keys(state.positions || {});
  const preferredTicker = state.selectedTicker;
  if (preferredTicker && state.positions?.[preferredTicker]) return preferredTicker;
  return tickers[0] || '';
}

/** Guard async analyst-target completions against a changed or missing active ticker. */
export function isCurrentMarketInsightsTicker(
  state: BoardState | null | undefined,
  requestedTicker: string
): boolean {
  const normalizedTicker = requestedTicker.trim().toUpperCase();
  return normalizedTicker.length > 0 && getMarketInsightsTicker(state) === normalizedTicker;
}


export interface PortfolioProjectionInputs {
  gross: number;
  totalComms: number;
  debtToUse: number;
  marginChargedToUse: number;
  entryDate?: string;
  dailyRate: number;
}

/** Resolve the chronologically earliest valid acquisition date for projection rows. */
export function resolvePositionEntryDate(
  tranches: Array<{ date?: string; purchaseDate?: string; acquiredAt?: number }> | undefined,
  fallbackDate?: string,
  now: Date = new Date()
): string | undefined {
  const parseTrancheDate = (value: unknown): string | undefined => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      const date = new Date(value);
      return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : undefined;
    }
    if (typeof value !== 'string' || !value.trim()) return undefined;
    const raw = value.trim();
    const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) {
      const [, year, month, day] = iso;
      const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
      return date.getUTCFullYear() === Number(year) &&
        date.getUTCMonth() === Number(month) - 1 &&
        date.getUTCDate() === Number(day)
        ? `${year}-${month}-${day}`
        : undefined;
    }

    // Tranche dates are also persisted/displayed in the legacy "22 Oct" form.
    const short = raw.match(/^(\d{1,2})\s+([A-Za-z]{3,})$/) ||
      raw.match(/^([A-Za-z]{3,})\s+(\d{1,2})$/);
    if (!short) return undefined;
    const dayFirst = /^\d+$/.test(short[1]);
    const day = Number(dayFirst ? short[1] : short[2]);
    const monthName = (dayFirst ? short[2] : short[1]).slice(0, 3).toLowerCase();
    const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(monthName);
    if (month < 0 || day < 1 || day > 31) return undefined;
    const year = now.getFullYear();
    const date = new Date(Date.UTC(year, month, day));
    if (date.getUTCMonth() !== month || date.getUTCDate() !== day) return undefined;
    return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  };

  const activeTrancheDates = (tranches || [])
    .map((tranche) => parseTrancheDate(tranche.date ?? tranche.purchaseDate ?? tranche.acquiredAt))
    .filter((date): date is string => Boolean(date))
    .sort((a, b) => a.localeCompare(b));

  return activeTrancheDates[0] || fallbackDate;
}

/** Calculate combined-view financial inputs shared by board summary and projections. */
export function calculateCombinedMetrics(
  state: BoardState,
  rules: BrokerAssumptions,
  tickers = Object.keys(state.positions || {}),
  dailyRate = rules.annualBorrowRate / rules.dayCountBasis,
  marginInterestTranches?: NonNullable<BoardState['tranches']>
) {
  let totalInvested = 0;
  let totalCommBuy = 0;
  let totalCommSell = 0;
  let totalGrossTarget = 0;

  tickers.forEach((ticker) => {
    const position = state.positions?.[ticker];
    if (!position) return;
    const cost = (position.tranches || []).reduce((sum, tranche) => sum + tranche.qty * tranche.price, 0);
    totalInvested += cost;
    totalCommBuy += position.commBuy;
    const valueAtTarget = position.shares * position.pt;
    totalCommSell += calculateCommission(position.shares, valueAtTarget, resolveCommissionConfig(rules));
    totalGrossTarget += valueAtTarget - cost;
  });

  const totalDebt = Math.abs(Number(state.balance) || 0);
  const canonicalMarginInterestTranches = collectOpenPositionTranches(state.positions || {});
  const openMarginCharged = calculateMarginInterest(
    marginInterestTranches ?? canonicalMarginInterestTranches,
    { dailyRate, marginDebt: totalDebt, totalDebt }
  );
  // The legacy summary input historically affects the displayed margin charge only.
  // Target return remains based on canonical positions, even if that projection is stale.
  const netReturnOpenMarginCharged = marginInterestTranches === undefined
    ? openMarginCharged
    : calculateMarginInterest(canonicalMarginInterestTranches, {
      dailyRate, marginDebt: totalDebt, totalDebt
    });
  const totalMarginCharged = (state.realizedMarginCharged || 0) + openMarginCharged;
  const totalComms = totalCommBuy + totalCommSell;
  const net0 = totalGrossTarget - totalComms -
    (state.realizedMarginCharged || 0) - netReturnOpenMarginCharged;
  const netPct = totalInvested > 0 ? (net0 / totalInvested) * 100 : 0;

  return {
    totalInvested,
    totalCommBuy,
    totalCommSell,
    totalGrossTarget,
    totalComms,
    totalMarginCharged,
    totalDebt,
    netPct
  };
}

/** Calculate the same single-position target, debt allocation, and financing inputs used by projections. */
export function calculatePositionMetrics(
  state: BoardState,
  position: PositionRecord,
  rules: BrokerAssumptions,
  dailyRate = rules.annualBorrowRate / rules.dayCountBasis
) {
  const totalInvested = (position.tranches || []).reduce((sum, tranche) => sum + tranche.qty * tranche.price, 0);
  const valueAtTarget = position.shares * position.pt;
  const commissionSell = calculateCommission(position.shares, valueAtTarget, resolveCommissionConfig(rules));
  const totalComms = position.commBuy + commissionSell;
  const gross = valueAtTarget - totalInvested;

  const portfolioInvested = getTotalPortfolioInvested(state);
  const weight = portfolioInvested > 0 ? totalInvested / portfolioInvested : 1;
  const totalAccountDebt = Math.abs(Number(state.balance) || 0);
  const allocatedDebt = totalAccountDebt * weight;

  const positionMarginCharged = calculateMarginInterest(position.tranches || [], {
    dailyRate,
    marginDebt: allocatedDebt,
    totalDebt: totalAccountDebt
  });
  const net0 = gross - totalComms - positionMarginCharged;
  const netPct = totalInvested > 0 ? (net0 / totalInvested) * 100 : 0;

  return { gross, totalComms, allocatedDebt, posMarginCharged: positionMarginCharged, netPct };
}

/** Derive the projections row inputs directly from canonical portfolio state. */
export function getPortfolioProjectionInputs(
  state: BoardState,
  rules: BrokerAssumptions
): PortfolioProjectionInputs {
  const tickers = Object.keys(state.positions || {});
  const dailyRate = rules.annualBorrowRate / rules.dayCountBasis;
  const isCombined = state.activeView === 'COMBINED' ||
    (tickers.length !== 1 && !state.positions?.[state.activeView || '']);

  if (isCombined) {
    const metrics = calculateCombinedMetrics(state, rules, tickers, dailyRate);
    return {
      gross: metrics.totalGrossTarget,
      totalComms: metrics.totalComms,
      debtToUse: metrics.totalDebt,
      marginChargedToUse: metrics.totalMarginCharged,
      entryDate: resolvePositionEntryDate(collectOpenPositionTranches(state.positions || {}), state.startDate),
      dailyRate
    };
  }

  const position = (state.activeView ? state.positions?.[state.activeView] : undefined) ||
    state.positions?.[tickers[0]];
  if (!position) {
    return { gross: 0, totalComms: 0, debtToUse: 0, marginChargedToUse: 0, dailyRate };
  }
  const metrics = calculatePositionMetrics(state, position, rules, dailyRate);
  return {
    gross: metrics.gross,
    totalComms: metrics.totalComms,
    debtToUse: metrics.allocatedDebt,
    marginChargedToUse: metrics.posMarginCharged,
    entryDate: resolvePositionEntryDate(position.tranches, position.startDate || state.startDate),
    dailyRate
  };
}
