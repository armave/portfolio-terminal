import type { PortfolioState, PositionRecord, TrancheItem } from '../../types/portfolio';
import type {
  PortfolioTransactionContext,
  PortfolioTransactionDraft
} from '../../types/portfolioTransaction';
import { DEFAULT_BROKER_ASSUMPTIONS } from '../../domain/brokerAssumptions';
import { isValidFreeCashInput, isValidSignedAccountBalance } from '../../domain/portfolioValuation';
import { validateSaleCostBasisTranches } from '../../domain/saleCostBasis';
import {
  allocateFifoSaleTranches,
  buildSaleLotJournalAllocations,
  calculateSaleAccounting,
  calculateSaleCommission,
  createClosedTradeRecord,
  resolveClosedTradeTimestamp,
  settleSaleProceeds
} from '../../domain/portfolioTransactions';

export interface PositionTargetPricePayload {
  ticker: string;
  targetPrice: number;
}

export interface PositionEditPayload {
  ticker: string;
  changes: Partial<Omit<PositionRecord, 'ticker'>>;
}

/** Edit one existing position's tracked fields, including commission and tranche metadata. */
export function reducePositionEdit(
  state: PortfolioState,
  payload: PositionEditPayload
): PortfolioState {
  const position = state.positions?.[payload.ticker];
  if (!position) return state;
  return {
    ...state,
    positions: {
      ...state.positions,
      [payload.ticker]: {
        ...position,
        ...payload.changes,
        ticker: position.ticker
      }
    }
  };
}

export function reducePositionTargetPrice(
  state: PortfolioState,
  payload: PositionTargetPricePayload
): PortfolioState {
  return reducePositionEdit(state, {
    ticker: payload.ticker,
    changes: { pt: payload.targetPrice }
  });
}

export type PositionStatePatchPayload = Pick<
  Partial<PortfolioState>,
  'positions' | 'holdings' | 'tranches' | 'startDate'
>;

/** Route generic position/lot snapshot patches through the position command boundary. */
export function reducePositionStatePatch(
  state: PortfolioState,
  payload: PositionStatePatchPayload
): PortfolioState {
  return { ...state, ...payload };
}

export interface PositionBuyPayload {
  ticker: string;
  shares: number;
  price: number;
  purchaseDate: string;
  targetPrice?: number;
  buyCommission: number;
  lotId: string;
  lastTradeAt: number;
}

/** Apply an already-validated buy execution without touching the journal or store singleton. */
export function reducePositionBuy(
  state: PortfolioState,
  payload: PositionBuyPayload
): PortfolioState {
  const { ticker, shares, price, purchaseDate, buyCommission, lotId, lastTradeAt } = payload;
  if (!ticker || !Number.isFinite(shares) || shares <= 0 ||
    !Number.isFinite(price) || price <= 0 ||
    !Number.isFinite(buyCommission) || buyCommission < 0 ||
    !Number.isFinite(lastTradeAt) ||
    !isValidSignedAccountBalance(state.balance) ||
    !isValidFreeCashInput(state.cashCushion?.freeCash)) return state;

  const totalOrderCost = shares * price + buyCommission;
  if (!Number.isFinite(totalOrderCost)) return state;

  const positions = { ...(state.positions || {}) };
  const existingPosition = positions[ticker];
  const nextTranches: TrancheItem[] = [
    ...(existingPosition?.tranches || []),
    { qty: shares, price, date: purchaseDate, buyCommission, lotId }
  ];
  const nextShares = (Number(existingPosition?.shares) || 0) + shares;
  const nextCommissionBuy = (Number(existingPosition?.commBuy) || 0) + buyCommission;
  if (!Number.isFinite(nextShares) || !Number.isFinite(nextCommissionBuy)) return state;

  const earliestPositionDate =
    nextTranches
      .map((tranche) => tranche.date)
      .filter((date): date is string => Boolean(date))
      .sort()[0] || purchaseDate;

  const nextPosition: PositionRecord = {
    ...existingPosition,
    ticker,
    shares: nextShares,
    currentPrice: price,
    pt:
      payload.targetPrice !== undefined && Number.isFinite(payload.targetPrice) && payload.targetPrice > 0
        ? payload.targetPrice
        : existingPosition?.pt || Number((price * 1.1).toFixed(2)),
    commBuy: nextCommissionBuy,
    startDate: earliestPositionDate,
    tranches: nextTranches,
    quoteSource: 'Trade input',
    quoteUpdatedAt: undefined,
    quoteDetails: undefined,
    quoteRequestStartedAt: undefined,
    lastTradeAt
  };
  positions[ticker] = nextPosition;

  const allDates = Object.values(positions)
    .flatMap((position) => (position.tranches || []).map((tranche) => tranche.date))
    .filter((date): date is string => Boolean(date))
    .sort();
  const earliestPortfolioDate = allDates[0] || state.startDate || purchaseDate;

  const previousFreeCash = Math.max(0, Number(state.cashCushion?.freeCash) || 0);
  const previousDebt = Math.abs(Number(state.balance) || 0);
  let freeCash = previousFreeCash;
  let currentDebt = previousDebt;
  if (freeCash >= totalOrderCost) {
    freeCash -= totalOrderCost;
  } else {
    currentDebt += totalOrderCost - freeCash;
    freeCash = 0;
  }
  if (!Number.isFinite(currentDebt) || !Number.isFinite(freeCash)) return state;

  return {
    ...state,
    positions,
    startDate: earliestPortfolioDate,
    activeView: ticker,
    balance: currentDebt > 0 ? -currentDebt : 0,
    cashBalance: freeCash,
    cashCushion: {
      ...(state.cashCushion || { freeCash: 0, holdings: [] }),
      freeCash
    }
  };
}

export interface PositionTrancheRemovalPayload {
  ticker: string;
  trancheIndex: number;
}

export function reducePositionTrancheRemoval(
  state: PortfolioState,
  payload: PositionTrancheRemovalPayload
): PortfolioState {
  const position = state.positions?.[payload.ticker];
  if (!position || !Array.isArray(position.tranches) ||
    !Number.isInteger(payload.trancheIndex) ||
    payload.trancheIndex < 0 || payload.trancheIndex >= position.tranches.length) return state;

  const nextTranches = position.tranches.filter((_, index) => index !== payload.trancheIndex);
  const positions = { ...(state.positions || {}) };
  if (nextTranches.length === 0) {
    delete positions[payload.ticker];
  } else {
    positions[payload.ticker] = {
      ...position,
      shares: nextTranches.reduce((sum, tranche) => sum + tranche.qty, 0),
      tranches: nextTranches
    };
  }
  return { ...state, positions };
}

export interface PositionSaleResult {
  ticker: string;
  sharesSold: number;
  remainingShares: number;
  netProceeds: number;
  debtRepaid: number;
  cashSurplus: number;
}

export interface PositionSalePayload {
  ticker: string;
  sharesToSell: number | 'ALL';
  sellPrice: number;
  date: string;
  closedAt?: number;
  transactionContext?: PortfolioTransactionContext;
  closedTradeId: string;
  fallbackTimestamp: number;
}

export interface PreparedPositionSale {
  state: PortfolioState;
  event: PortfolioTransactionDraft;
  result: PositionSaleResult;
}

/**
 * Purely prepare a FIFO sale transition and its journal draft. The store owns
 * idempotency, event creation, persistence, and publication.
 */
export function preparePositionSale(
  state: PortfolioState,
  payload: PositionSalePayload
): PreparedPositionSale | null {
  const clean = payload.ticker.trim().toUpperCase();
  const { sharesToSell, sellPrice, date, transactionContext } = payload;
  if (!clean || !Number.isFinite(sellPrice) || sellPrice <= 0 ||
    (sharesToSell !== 'ALL' && (!Number.isFinite(sharesToSell) || sharesToSell <= 0)) ||
    !isValidSignedAccountBalance(state.balance) ||
    !isValidFreeCashInput(state.cashCushion?.freeCash)) return null;

  const positions = { ...(state.positions || {}) };
  const position = positions[clean];
  if (!position || !Number.isFinite(position.shares) || position.shares <= 0) return null;
  if (sharesToSell !== 'ALL' && sharesToSell - position.shares > 1e-8) return null;

  // Clamp only insignificant floating-point excess at the ownership boundary.
  const actualSold = sharesToSell === 'ALL'
    ? position.shares
    : Math.min(position.shares, sharesToSell);
  if (actualSold <= 0 || !Number.isFinite(actualSold * sellPrice)) return null;

  const rules = state.brokerAssumptions || DEFAULT_BROKER_ASSUMPTIONS;
  const validatedCostBasis = validateSaleCostBasisTranches(
    position.tranches,
    position.shares,
    Number(position.commBuy ?? 0),
    clean
  );
  const originalTranches = validatedCostBasis.tranches;
  const earliestBuyDate =
    originalTranches[0]?.date || position.startDate || state.startDate || date;

  const allocation = allocateFifoSaleTranches(
    originalTranches,
    actualSold,
    position.shares,
    validatedCostBasis.aggregateBuyCommission
  );
  const {
    soldCostBasis,
    buyCommissionAllocated,
    remainingTranches
  } = allocation;

  const sellProceeds = actualSold * sellPrice;
  const sellCommission = calculateSaleCommission(actualSold, sellProceeds, rules);
  if (!Number.isFinite(sellCommission) || sellCommission < 0) return null;

  const accounting = calculateSaleAccounting({
    tranches: originalTranches,
    positions,
    positionShares: position.shares,
    sharesSold: actualSold,
    balance: state.balance,
    brokerAssumptions: rules,
    positionMarginCharged: position.marginCharged,
    sellProceeds,
    soldCostBasis,
    buyCommissionAllocated,
    sellCommission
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
    sellCommission,
    financingCost: marginInterestAllocated,
    totalRealizedPnl: netProfit
  });

  const totalDebt = Math.abs(Number(state.balance) || 0);
  const previousFreeCash = Math.max(0, Number(state.cashCushion?.freeCash) || 0);
  const settlement = settleSaleProceeds(totalDebt, previousFreeCash, netCashProceeds);
  if (![settlement.remainingDebt, settlement.debtRepaid, settlement.cashSurplus, settlement.freeCash]
    .every(Number.isFinite)) return null;
  const currentDebt = settlement.remainingDebt;
  const freeCash = settlement.freeCash;

  const remainingShares = position.shares - actualSold;
  if (remainingShares <= 0 || remainingTranches.length === 0) {
    delete positions[clean];
  } else {
    const remainingPosition: PositionRecord = {
      ...position,
      shares: remainingShares,
      commBuy: Math.max(0, validatedCostBasis.aggregateBuyCommission - buyCommissionAllocated),
      tranches: remainingTranches
    };
    // The sold slice has been realized; do not carry a one-shot charge forward.
    delete remainingPosition.marginCharged;
    positions[clean] = remainingPosition;
  }

  const exitTimestamp = new Date(date).getTime();
  const requestedClosedAt = Number(payload.closedAt);
  const fallbackTimestamp = Number.isFinite(requestedClosedAt) && requestedClosedAt > 0
    ? 0
    : Number.isFinite(exitTimestamp) ? 0 : payload.fallbackTimestamp;
  const closedTimestamp = resolveClosedTradeTimestamp(
    requestedClosedAt,
    exitTimestamp,
    fallbackTimestamp
  );
  const closedRecord = createClosedTradeRecord({
    id: payload.closedTradeId,
    transactionEventId: transactionContext?.eventId,
    ticker: clean,
    shares: actualSold,
    soldCostBasis,
    sellPrice,
    buyDate: earliestBuyDate,
    sellDate: date,
    closedTimestamp,
    grossProfit,
    commissions: totalCommissions,
    marginInterest: marginInterestAllocated,
    netProfit
  });

  const nextActiveView = positions[clean] ? clean : 'COMBINED';
  const nextState: PortfolioState = {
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
  };

  return {
    state: nextState,
    result: {
      ticker: clean,
      sharesSold: actualSold,
      remainingShares: Math.max(0, Number(remainingShares) || 0),
      netProceeds: netCashProceeds,
      debtRepaid: settlement.debtRepaid,
      cashSurplus: settlement.cashSurplus
    },
    event: {
      type: 'trade.sell',
      effectiveAt: transactionContext?.effectiveAt ?? closedTimestamp,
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
}

/** Reducer facade for tests and state-only command consumers. */
export function reducePositionSale(
  state: PortfolioState,
  payload: PositionSalePayload
): PortfolioState {
  return preparePositionSale(state, payload)?.state ?? state;
}
