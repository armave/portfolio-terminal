import type { ClosedTrade, PortfolioState } from '../../types/portfolio';
import type {
  PortfolioTransactionDraft,
  PortfolioTransactionEvent
} from '../../types/portfolioTransaction';
import {
  isPortfolioTransactionEvent,
  isPortfolioTransactionEventList,
  mergePortfolioTransactionEvents
} from '../../domain/portfolioTransactionJournal';
import { hasValidClosedHistoryFeeAuditHistory } from '../portfolioSnapshotIntegrity';
import type { CorporateActionEvent } from '../../services/corporateActions';
import {
  mergePortfolioCorporateActionEvents,
  toPortfolioCorporateActionEvent
} from '../../services/corporateActions';
import {
  isMarketHistoryCorrectionEventList,
  mergeMarketHistoryCorrectionEvents,
  type MarketHistoryCorrectionEvent
} from '../../services/marketHistoryCorrections';

export interface ClosedHistoryFeeSyncPayload {
  changes: Pick<Partial<PortfolioState>, 'brokerExecutedTrades' | 'positions' | 'cashflows'>;
  closedTrades: ClosedTrade[];
  transactionEvents: PortfolioTransactionEvent[];
}

/** Merge the audited broker fee-sync projection without performing persistence. */
export function reduceClosedHistoryFeeSync(
  state: PortfolioState,
  payload: ClosedHistoryFeeSyncPayload
): PortfolioState {
  if (!Array.isArray(payload.closedTrades) ||
    !isPortfolioTransactionEventList(payload.transactionEvents)) return state;

  let mergedEvents: PortfolioTransactionEvent[];
  try {
    mergedEvents = mergePortfolioTransactionEvents(
      state.transactionEvents || [],
      payload.transactionEvents
    );
  } catch {
    return state;
  }
  const candidateCashflows = payload.changes.cashflows ?? state.cashflows ?? [];
  if (!hasValidClosedHistoryFeeAuditHistory(mergedEvents, payload.closedTrades, candidateCashflows)) {
    return state;
  }

  const candidate: PortfolioState = {
    ...state,
    ...payload.changes,
    closedTrades: payload.closedTrades,
    transactionEvents: mergedEvents
  };
  return candidate;
}

export interface ClosedTradeDeletionPayload {
  index: number;
  tradeId?: string;
  ticker?: string;
  quantity?: number;
  effectiveAt: number;
}

export interface PreparedClosedTradeDeletion {
  state: PortfolioState;
  event: PortfolioTransactionDraft;
}

export function prepareClosedTradeDeletion(
  state: PortfolioState,
  payload: ClosedTradeDeletionPayload
): PreparedClosedTradeDeletion | null {
  const closedTrades = state.closedTrades || [];
  const currentIndex = payload.tradeId
    ? closedTrades.findIndex((item) => item.id === payload.tradeId)
    : payload.index;
  if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= closedTrades.length) return null;

  return {
    state: {
      ...state,
      closedTrades: closedTrades.filter((_, index) => index !== currentIndex)
    },
    event: {
      type: 'history.correction',
      effectiveAt: payload.effectiveAt,
      ...(payload.ticker ? { ticker: payload.ticker } : {}),
      ...(payload.quantity !== undefined && payload.quantity > 0 ? { quantity: payload.quantity } : {}),
      note: `Closed-trade history record ${payload.tradeId ?? `at index ${currentIndex}`} removed from the display history; the append-only transaction journal and financial balances were not changed.`
    }
  };
}

export function reduceClosedTradeDeletion(
  state: PortfolioState,
  payload: ClosedTradeDeletionPayload
): PortfolioState {
  return prepareClosedTradeDeletion(state, payload)?.state ?? state;
}

export interface BalanceAdjustmentReversalPayload {
  originalEventId: string;
  reason: string;
  effectiveAt: number;
}

export interface PreparedBalanceAdjustmentReversal {
  state: PortfolioState;
  event: PortfolioTransactionDraft;
}

/** Prepare a balance-only reversal; the store still owns journal idempotency and commit. */
export function prepareBalanceAdjustmentReversal(
  state: PortfolioState,
  payload: BalanceAdjustmentReversalPayload
): PreparedBalanceAdjustmentReversal | null {
  const journal = state.transactionEvents || [];
  const currentOriginal = journal.find((event) =>
    isPortfolioTransactionEvent(event) && event.id === payload.originalEventId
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
      effectiveAt: payload.effectiveAt,
      ...(currentOriginal.ticker ? { ticker: currentOriginal.ticker } : {}),
      ...(currentOriginal.currency ? { currency: currentOriginal.currency } : {}),
      ...(currentOriginal.cashDelta !== undefined ? { cashDelta: -cashDelta } : {}),
      ...(currentOriginal.marginDebtDelta !== undefined ? { marginDebtDelta: -debtDelta } : {}),
      relatedEventId: currentOriginal.id,
      note: `Reversal of balance adjustment ${currentOriginal.id}: ${payload.reason}`
    }
  };
}

export function reduceBalanceAdjustmentReversal(
  state: PortfolioState,
  payload: BalanceAdjustmentReversalPayload
): PortfolioState {
  return prepareBalanceAdjustmentReversal(state, payload)?.state ?? state;
}

export interface ReconciliationReviewPayload {
  section: 'activity' | 'quote';
  findingId: string;
  findingType: string;
  subject: string;
  reason: string;
  effectiveAt: number;
}

/** Build an audit-only reconciliation event without changing financial values. */
export function prepareReconciliationReview(
  state: PortfolioState,
  payload: ReconciliationReviewPayload
): { state: PortfolioState; event: PortfolioTransactionDraft } {
  return {
    state: { ...state },
    event: {
      type: 'portfolio.reconciliation',
      effectiveAt: payload.effectiveAt,
      note: `Reviewed ${payload.section} finding ${payload.findingId} (${payload.findingType}) for ${payload.subject}. Reason: ${payload.reason}`
    }
  };
}

export function reduceMarketHistoryCorrection(
  state: PortfolioState,
  event: MarketHistoryCorrectionEvent
): PortfolioState {
  if (!isMarketHistoryCorrectionEventList(state.marketHistoryCorrections || [])) return state;
  try {
    const merged = mergeMarketHistoryCorrectionEvents(state.marketHistoryCorrections || [], [event]);
    return { ...state, marketHistoryCorrections: merged };
  } catch {
    return state;
  }
}

export interface CorporateActionEvidencePayload {
  event: CorporateActionEvent;
  recordedAt: number;
}

export function reduceCorporateActionEvidence(
  state: PortfolioState,
  payload: CorporateActionEvidencePayload
): PortfolioState {
  try {
    const portfolioEvent = toPortfolioCorporateActionEvent(
      payload.event,
      'review_required',
      payload.recordedAt,
      payload.event.kind === 'cash_dividend'
        ? 'Dividend announcement retained as evidence only. No cash or realized P&L was posted; broker settlement must be confirmed separately.'
        : 'Corporate-action evidence retained for manual review; no portfolio position or cash was changed.'
    );
    const merged = mergePortfolioCorporateActionEvents(
      state.corporateActionEvents || [],
      [portfolioEvent]
    );
    return { ...state, corporateActionEvents: merged };
  } catch {
    return state;
  }
}
