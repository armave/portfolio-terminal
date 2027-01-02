export const PORTFOLIO_TRANSACTION_EVENT_SCHEMA_VERSION = 1 as const;

export const CASHFLOW_CATEGORIES = [
  'deposit',
  'withdrawal',
  'dividend',
  'interest_income',
  'commission',
  'fee',
  'tax',
  'margin_interest',
  'trade',
  'order_reservation',
  'transfer',
  'adjustment',
  'correction',
  'corporate_action',
  'unclassified'
] as const;
export type CashflowCategory = typeof CASHFLOW_CATEGORIES[number];

export const PORTFOLIO_TRANSACTION_EVENT_TYPES = [
  'trade.buy',
  'trade.sell',
  'cash-holding.buy',
  'cash-holding.sell',
  'cash-holding.adjustment',
  'cash.deposit',
  'cash.withdrawal',
  'broker.execution',
  'portfolio.reconciliation',
  'position.adjustment',
  'history.correction',
  'portfolio.reset',
  'cash.adjustment',
  'cash.transfer',
  'dividend',
  'interest.income',
  'fee',
  'margin.adjustment',
  'margin.interest',
  'corporate-action',
  'correction'
] as const;
export type PortfolioTransactionEventType = typeof PORTFOLIO_TRANSACTION_EVENT_TYPES[number];

export const PORTFOLIO_TRANSACTION_ACTOR_TYPES = [
  'user',
  'system',
  'broker',
  'ai',
  'import',
  'unknown'
] as const;
export type PortfolioTransactionActorType = typeof PORTFOLIO_TRANSACTION_ACTOR_TYPES[number];

interface PortfolioTransactionActor {
  type: PortfolioTransactionActorType;
  /** Stable user/service identity when the caller is authorized to provide one. */
  id?: string;
}

/** Exact FIFO slice removed from one acquisition lot by a sell execution. */
export interface PortfolioTransactionLotAllocation {
  /** Absent only for pre-identity/legacy lots that cannot be linked to a buy event. */
  lotId?: string;
  identity: 'stable' | 'legacy-unmapped';
  quantity: number;
  acquisitionPrice: number;
  acquisitionDate?: string;
  acquiredAt?: number;
  buyCommissionAllocated: number;
  sellPrice: number;
  sellCommissionAllocated: number;
  financingCostAllocated: number;
  /** Net realized contribution after buy/sell commissions and allocated financing. */
  realizedPnl: number;
}

export interface PortfolioTransactionHistoryFeeAllocation {
  cashflowId: string;
  amount: number;
}
export interface PortfolioTransactionHistoryFeeSnapshot {
  marginFee: number;
  feesAndCommissions: number | null;
  netProfit: number | null;
  /** null means the prior allocation cannot be reconstructed from legacy history. */
  cashflowAllocations: PortfolioTransactionHistoryFeeAllocation[] | null;
}
export interface PortfolioTransactionHistoryFeeCorrection {
  kind: 'closed-trade-margin-fee';
  closedTradeId: string;
  saleEventId: string;
  revisionOfEventId?: string;
  before: PortfolioTransactionHistoryFeeSnapshot;
  after: PortfolioTransactionHistoryFeeSnapshot;
}

/** Exact before/after cost-basis-preserving lot conversion for a verified split. */
export interface PortfolioCorporateActionLotAdjustment {
  ledger: 'position' | 'cash-holding';
  lotId: string;
  quantityBefore: number;
  quantityAfter: number;
  priceBefore: number;
  priceAfter: number;
  acquisitionDate: string;
  acquiredAt: number;
  /** null preserves an unknown legacy commission instead of inventing zero. */
  openBuyCommission: number | null;
}

export interface PortfolioTransactionEvent {
  id: string;
  schemaVersion: typeof PORTFOLIO_TRANSACTION_EVENT_SCHEMA_VERSION;
  type: PortfolioTransactionEventType;
  /** Shared broker/manual classification; raw source descriptions remain preserved separately. */
  cashflowCategory?: CashflowCategory;
  actor: PortfolioTransactionActor;
  /** Origin of the command, not the storage mechanism. */
  source: string;
  /** Effective business timestamp supplied by the command or transaction date. */
  effectiveAt: number;
  /** Local commit timestamp assigned when the event is appended. */
  recordedAt: number;
  /** Optional caller-supplied key; unique within this portfolio journal. */
  idempotencyKey?: string;
  /** Non-secret canonical command fingerprint to reject key reuse for a different command. */
  requestFingerprint?: string;
  /** Stable ID of the acquisition lot created by this buy event. */
  lotId?: string;
  /** Exact source purchase date retained separately from the event timestamp. */
  acquisitionDate?: string;
  /** Exact per-lot FIFO allocations for a sell; legacy lots are explicitly unmapped. */
  lotAllocations?: PortfolioTransactionLotAllocation[];
  ticker?: string;
  currency?: string;
  /** Broker-reported execution side (e.g. BUY/SELL), separate from app commands. */
  side?: string;
  feeCurrency?: string;
  quantity?: number;
  unitPrice?: number;
  grossAmount?: number;
  /** Fees/commissions attributed to this event in the event currency. */
  fees?: number;
  /** Signed amount imported from an external broker cashflow; not a local cash posting. */
  externalCashFlowAmount?: number;
  /** Stable provider-side identifier for this imported execution/fill or cashflow. */
  externalReferenceId?: string;
  /** Parent broker order identifier; kept distinct from the execution/fill reference. */
  externalOrderReferenceId?: string;
  /** Signed change to the canonical active-position quantity. */
  positionQuantityDelta?: number;
  /** Signed change to cash-cushion holding quantity. */
  cashHoldingQuantityDelta?: number;
  /** Financing/interest cost allocated to this transaction, separate from commissions. */
  financingCost?: number;
  /** Signed change to cumulative realized margin-interest charges, distinct from debt capitalization. */
  realizedMarginChargeDelta?: number;
  /** Signed change in available free cash. */
  cashDelta?: number;
  /** Positive means margin debt increased; negative means it was repaid. */
  marginDebtDelta?: number;
  /** Net proceeds for a sale, after sell commission and before debt-first allocation. */
  netAmount?: number;
  /** Realized profit/loss when the event closes or reduces a position. */
  realizedPnl?: number;
  relatedEventId?: string;
  /** Immutable history-only fee correction evidence; never posts balance deltas. */
  historyFeeCorrection?: PortfolioTransactionHistoryFeeCorrection;
  /** Verified split ratio and exact lot conversions for shadow cost-basis replay. */
  corporateActionMultiplier?: number;
  corporateActionLotAdjustments?: PortfolioCorporateActionLotAdjustment[];
  note?: string;
}

export interface PortfolioTransactionDraft {
  type: PortfolioTransactionEventType;
  cashflowCategory?: CashflowCategory;
  effectiveAt: number;
  lotId?: string;
  acquisitionDate?: string;
  lotAllocations?: PortfolioTransactionLotAllocation[];
  ticker?: string;
  currency?: string;
  side?: string;
  feeCurrency?: string;
  quantity?: number;
  unitPrice?: number;
  grossAmount?: number;
  fees?: number;
  externalCashFlowAmount?: number;
  externalReferenceId?: string;
  externalOrderReferenceId?: string;
  positionQuantityDelta?: number;
  cashHoldingQuantityDelta?: number;
  financingCost?: number;
  realizedMarginChargeDelta?: number;
  cashDelta?: number;
  marginDebtDelta?: number;
  netAmount?: number;
  realizedPnl?: number;
  relatedEventId?: string;
  historyFeeCorrection?: PortfolioTransactionHistoryFeeCorrection;
  /** Verified split ratio and exact lot conversions for shadow cost-basis replay. */
  corporateActionMultiplier?: number;
  corporateActionLotAdjustments?: PortfolioCorporateActionLotAdjustment[];
  note?: string;
}

export interface PortfolioTransactionContext {
  idempotencyKey?: string;
  requestFingerprint?: string;
  actor?: PortfolioTransactionActor;
  source?: string;
  /** Optional override for the event's business/effective timestamp. */
  effectiveAt?: number;
  /** Deterministic identifiers/timestamps are exposed for import/replay tests. */
  eventId?: string;
  recordedAt?: number;
}
