import type {
  CashStockHolding,
  CashStockLot,
  PortfolioState
} from '../../types/portfolio';
import type { PortfolioTransactionDraft } from '../../types/portfolioTransaction';
import { DEFAULT_BROKER_ASSUMPTIONS } from '../../domain/brokerAssumptions';
import { isValidFreeCashInput, isValidSignedAccountBalance } from '../../domain/portfolioValuation';
import {
  allocateFifoSaleTranches,
  buildSaleLotJournalAllocations,
  calculateSaleCommission,
  settleSaleProceeds
} from '../../domain/portfolioTransactions';
import { reducePortfolioSnapshotPatch } from './marketAndDerivedCommands';

const CASH_CUSHION_STATE_KEYS = new Set<keyof PortfolioState>([
  'cashCushion',
  'cashBalance',
  'cashStocks',
  'activeTrancheTypes',
  'activeTrancheMixes',
  'activeTrancheGuestAssignments',
  'activeTrancheGuestAssignmentDetails',
  'closedTradeAllocations',
  'guestPortfolioSnapshot',
  'guestTrancheLedger'
]);

type CashCushionStatePatch = Partial<Pick<
  PortfolioState,
  | 'cashCushion'
  | 'cashBalance'
  | 'cashStocks'
  | 'activeTrancheTypes'
  | 'activeTrancheMixes'
  | 'activeTrancheGuestAssignments'
  | 'activeTrancheGuestAssignmentDetails'
  | 'closedTradeAllocations'
  | 'guestPortfolioSnapshot'
  | 'guestTrancheLedger'
>>;

/**
 * Apply the cash-cushion, funding-allocation, and guest-assignment portion of a
 * public PortfolioState patch. Other keys are delegated to the general
 * snapshot-patch reducer so existing setState callers keep their API.
 */
export function reduceCashCushionStatePatch(
  state: PortfolioState,
  patch: Partial<PortfolioState>
): PortfolioState {
  const generalPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => !CASH_CUSHION_STATE_KEYS.has(key as keyof PortfolioState))
  ) as Partial<PortfolioState>;
  const cashPatch = patch as CashCushionStatePatch;
  const has = (key: keyof CashCushionStatePatch): boolean =>
    Object.prototype.hasOwnProperty.call(cashPatch, key);

  return {
    ...reducePortfolioSnapshotPatch(state, generalPatch),
    ...(has('cashCushion') ? { cashCushion: cashPatch.cashCushion } : {}),
    ...(has('cashBalance') ? { cashBalance: cashPatch.cashBalance } : {}),
    ...(has('cashStocks') ? { cashStocks: cashPatch.cashStocks } : {}),
    ...(has('activeTrancheTypes') ? { activeTrancheTypes: cashPatch.activeTrancheTypes } : {}),
    ...(has('activeTrancheMixes') ? { activeTrancheMixes: cashPatch.activeTrancheMixes } : {}),
    ...(has('activeTrancheGuestAssignments')
      ? { activeTrancheGuestAssignments: cashPatch.activeTrancheGuestAssignments }
      : {}),
    ...(has('activeTrancheGuestAssignmentDetails')
      ? { activeTrancheGuestAssignmentDetails: cashPatch.activeTrancheGuestAssignmentDetails }
      : {}),
    ...(has('closedTradeAllocations') ? { closedTradeAllocations: cashPatch.closedTradeAllocations } : {}),
    ...(has('guestPortfolioSnapshot') ? { guestPortfolioSnapshot: cashPatch.guestPortfolioSnapshot } : {}),
    ...(has('guestTrancheLedger') ? { guestTrancheLedger: cashPatch.guestTrancheLedger } : {})
  };
}

export interface CashHoldingAddPayload {
  ticker: string;
  shares: number;
  manualPrice: number;
  effectiveAt: number;
  acquisitionDate: string;
  eventId: string;
}

export interface CashHoldingMutationResult {
  state: PortfolioState;
  event: PortfolioTransactionDraft;
}

export interface PreparedCashHoldingAdd extends CashHoldingMutationResult {
  result: { ticker: string; shares: number; price: number };
}

export function prepareCashHoldingAdd(
  state: PortfolioState,
  payload: CashHoldingAddPayload
): PreparedCashHoldingAdd | null {
  const { ticker, shares, manualPrice, effectiveAt, acquisitionDate, eventId } = payload;
  const clean = ticker.trim().toUpperCase();
  if (!clean || !Number.isFinite(shares) || shares <= 0 ||
    !Number.isSafeInteger(effectiveAt) || effectiveAt <= 0) return null;
  const hasManualPrice = Number.isFinite(manualPrice) && manualPrice > 0;
  if (hasManualPrice && !Number.isFinite(shares * manualPrice)) return null;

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
  const lotId = hasManualPrice ? `cash-lot-${eventId}` : undefined;
  const nextLot: CashStockLot | undefined = hasManualPrice && lotId ? {
    lotId,
    qty: shares,
    price: manualPrice,
    date: acquisitionDate,
    acquiredAt: effectiveAt,
    buyCommission: 0
  } : undefined;
  const nextLots = nextLot ? [...previousLots, nextLot] : [...previousLots];
  const knownLotQuantity = nextLots.reduce((sum, lot) => sum + lot.qty, 0);
  const lotsCoverHolding = nextLots.length > 0 &&
    Math.abs(knownLotQuantity - nextShares) <= 1e-8;
  const averagePrice = lotsCoverHolding
    ? Number((nextLots.reduce((sum, lot) => sum + lot.qty * lot.price, 0) / nextShares).toFixed(8))
    : null;
  const resolvedPrice = hasManualPrice ? manualPrice : Number(previous?.price) || 0;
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
    result: { ticker: clean, shares, price: resolvedPrice },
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
}

export function reduceCashHoldingAdd(
  state: PortfolioState,
  payload: CashHoldingAddPayload
): PortfolioState {
  return prepareCashHoldingAdd(state, payload)?.state ?? state;
}

export interface CashHoldingRemovalPayload {
  ticker: string;
  targetIndex: number;
  quantity: number;
  effectiveAt: number;
}

export function prepareCashHoldingRemoval(
  state: PortfolioState,
  payload: CashHoldingRemovalPayload
): CashHoldingMutationResult | null {
  const holdings = [...(state.cashCushion?.holdings || [])];
  if (!Number.isInteger(payload.targetIndex) ||
    payload.targetIndex < 0 || payload.targetIndex >= holdings.length) return null;
  const current = holdings[payload.targetIndex];
  if (!current || current.ticker.trim().toUpperCase() !== payload.ticker) return null;
  holdings.splice(payload.targetIndex, 1);

  return {
    state: {
      ...state,
      cashCushion: {
        ...(state.cashCushion || { freeCash: 0, holdings: [] }),
        holdings
      }
    },
    event: {
      type: 'cash-holding.adjustment',
      effectiveAt: payload.effectiveAt,
      ticker: payload.ticker,
      ...(payload.quantity > 0
        ? { quantity: payload.quantity, cashHoldingQuantityDelta: -payload.quantity }
        : {}),
      note: 'Cash-cushion holding removed from tracking; no sale proceeds or cash settlement were recorded.'
    }
  };
}

export function reduceCashHoldingRemoval(
  state: PortfolioState,
  payload: CashHoldingRemovalPayload
): PortfolioState {
  return prepareCashHoldingRemoval(state, payload)?.state ?? state;
}

export interface CashHoldingSaleResult {
  ticker: string;
  sharesSold: number;
  remainingShares: number;
  netProceeds: number;
  debtRepaid: number;
  cashSurplus: number;
}

export interface CashHoldingSalePayload {
  ticker: string;
  sharesToSell: number;
  sellPrice: number;
  effectiveAt: number;
}

export interface PreparedCashHoldingSale extends CashHoldingMutationResult {
  result: CashHoldingSaleResult;
}

export function prepareCashHoldingSale(
  state: PortfolioState,
  payload: CashHoldingSalePayload
): PreparedCashHoldingSale | null {
  const clean = payload.ticker.trim().toUpperCase();
  const { sharesToSell, sellPrice, effectiveAt } = payload;
  if (!clean || !Number.isFinite(sharesToSell) || sharesToSell <= 0 ||
    !Number.isFinite(sellPrice) || sellPrice <= 0 ||
    !Number.isFinite(sharesToSell * sellPrice) ||
    !isValidSignedAccountBalance(state.balance) ||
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
      // A legacy/incomplete holding can be sold, but its cost basis stays unknown.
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
    holdings[holdingIndex] = { ...holding, shares: remainingShares, lots: undefined, averagePrice: null };
  }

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
    result: {
      ticker: clean,
      sharesSold: actualSold,
      remainingShares,
      netProceeds,
      debtRepaid,
      cashSurplus
    },
    event: {
      type: 'cash-holding.sell',
      effectiveAt,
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
}

export function reduceCashHoldingSale(
  state: PortfolioState,
  payload: CashHoldingSalePayload
): PortfolioState {
  return prepareCashHoldingSale(state, payload)?.state ?? state;
}

export interface FreeCashBalancePayload {
  amount: number;
}

export function reduceFreeCashBalance(
  state: PortfolioState,
  payload: FreeCashBalancePayload
): PortfolioState {
  return {
    ...state,
    cashBalance: payload.amount,
    cashCushion: {
      ...(state.cashCushion || { freeCash: 0, holdings: [] }),
      freeCash: payload.amount
    }
  };
}

export interface CashBalancePayload {
  amount: number;
}

export function reduceCashBalance(
  state: PortfolioState,
  payload: CashBalancePayload
): PortfolioState {
  const freeCash = Math.max(0, payload.amount);
  return {
    ...state,
    balance: payload.amount < 0 ? payload.amount : 0,
    cashBalance: freeCash,
    cashCushion: {
      ...(state.cashCushion || { freeCash: 0, holdings: [] }),
      freeCash
    }
  };
}

export interface MarginDebtPayload {
  debt: number;
}

export function reduceMarginDebt(
  state: PortfolioState,
  payload: MarginDebtPayload
): PortfolioState {
  return { ...state, balance: -Math.abs(payload.debt) };
}
