import type { BrokerCashflow, BrokerExecution } from '../../types/broker';
import type { ClosedTrade } from '../../types/portfolio';
import type { CashflowCategory, PortfolioTransactionEvent } from '../../types/portfolioTransaction';
import { classifyCashflow, normalizeClassifiedCashflowAmount } from '../cashflowClassification';

/**
 * Converts broker and app journal evidence into stable, comparable facts.
 * This module is intentionally side-effect-free: it never mutates portfolio state.
 */

export interface NormalizedExecution {
  id: string;
  orderId?: string;
  ticker: string;
  side: 'buy' | 'sell';
  quantity: number;
  price: number | null;
  currency: string;
  fee: number | null;
  feeCurrency: string;
  at: number | null;
  source: BrokerExecution;
}

export interface NormalizedLegacyClosedSale {
  id: string;
  ticker: string;
  quantity: number;
  price: number;
  at: number;
  dateOnly: boolean;
}

export interface NormalizedCashflow {
  id: string;
  type: PortfolioTransactionEvent['type'];
  category: CashflowCategory;
  identityQuality: 'provider' | 'fallback';
  amount: number;
  currency: string;
  at: number | null;
}

export const EXECUTION_EVENT_TYPES = new Set<PortfolioTransactionEvent['type']>([
  'trade.buy', 'trade.sell', 'cash-holding.buy', 'cash-holding.sell'
]);
export const CASHFLOW_EVENT_TYPES = new Set<PortfolioTransactionEvent['type']>([
  'dividend', 'interest.income', 'fee', 'margin.interest', 'cash.deposit', 'cash.withdrawal',
  'cash.transfer', 'cash.adjustment'
]);

export function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
export function currency(value: unknown): string {
  return text(value).toUpperCase();
}

export function hasSameKnownCurrency(left: unknown, right: unknown): boolean {
  const leftCurrency = currency(left);
  const rightCurrency = currency(right);
  return Boolean(leftCurrency && rightCurrency && leftCurrency === rightCurrency);
}
export function ticker(value: unknown): string {
  return text(value).toUpperCase().replace(/\.US$/i, '');
}
export function number(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}
export function timestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1e12) return value;
    if (value > 1e9) return value * 1000;
    return null;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
function normalizeSide(value: unknown): 'buy' | 'sell' | null {
  const side = text(value).toLowerCase();
  if (['buy', 'b', 'purchase', '1'].includes(side)) return 'buy';
  if (['sell', 's', 'sale', 'sold', '2'].includes(side)) return 'sell';
  return null;
}
export function eventSide(event: PortfolioTransactionEvent): 'buy' | 'sell' | null {
  if (event.type === 'trade.buy' || event.type === 'cash-holding.buy') return 'buy';
  if (event.type === 'trade.sell' || event.type === 'cash-holding.sell') return 'sell';
  return null;
}
export function normalizeExecution(row: BrokerExecution): NormalizedExecution | null {
  const cleanTicker = ticker(row.ticker);
  const side = normalizeSide(row.side);
  const quantity = number(row.quantity);
  if (!cleanTicker || !side || quantity === null || quantity <= 0) return null;
  return {
    id: text(row.id) || `anonymous:${JSON.stringify([cleanTicker, side, quantity, row.executedAt])}`,
    ...(text(row.orderId) || text(row.raw?.order_id) || text(row.raw?.orderId)
      ? { orderId: text(row.orderId) || text(row.raw?.order_id) || text(row.raw?.orderId) }
      : {}),
    ticker: cleanTicker,
    side,
    quantity,
    price: number(row.price),
    currency: currency(row.currency),
    fee: number(row.commission),
    feeCurrency: currency(row.commissionCurrency),
    at: timestamp(row.executedAt),
    source: row
  };
}
export function normalizeLegacyClosedSale(row: ClosedTrade, index: number): NormalizedLegacyClosedSale | null {
  const cleanTicker = ticker(row.ticker);
  const quantity = number(row.shares);
  const rawPrice = number(row.sellPrice);
  const price = rawPrice !== null && rawPrice > 0 ? rawPrice : number(row.exitPrice);
  // Closed-trade rows describe the sale, not the underlying buy executions.
  // Require a sale price and date so this fallback cannot infer an opening lot.
  const rawSaleDate = row.sellDate ?? row.exitDate ?? row.closedAt ?? row.date;
  const at = timestamp(row.sellDate) ?? timestamp(row.exitDate) ?? timestamp(row.closedAt) ?? timestamp(row.date);
  const dateOnly = typeof rawSaleDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawSaleDate.trim());
  if (!cleanTicker || quantity === null || quantity <= 0 || price === null || price <= 0 || at === null) return null;
  return {
    id: text(row.id) || `legacy-closed-sale:${cleanTicker}:${at}:${quantity}:${price}:${index}`,
    ticker: cleanTicker,
    quantity,
    price,
    at,
    dateOnly
  };
}

export function normalizeCashflow(row: BrokerCashflow): NormalizedCashflow | null {
  const amount = number(row.amount);
  if (amount === null) return null;
  const classification = classifyCashflow({ type: row.type, description: row.description, raw: row.raw });
  if (!classification.eventType) return null;
  const classificationText = [row.type, row.description, ...Object.values(row.raw || {})].join(' ');
  const signedAmount = normalizeClassifiedCashflowAmount(
    classification.category, amount, classificationText
  );
  const id = text(row.id) || `anonymous:${JSON.stringify([row.date, row.type, signedAmount, row.currency])}`;
  const identityQuality = row.identityQuality ??
    (/^anonymous:/i.test(id) || /^freedom-\d{4}-\d{2}-\d{2}\|/i.test(id) ? 'fallback' : 'provider');
  return { id, type: classification.eventType, category: classification.category, identityQuality,
    amount: signedAmount, currency: currency(row.currency), at: timestamp(row.date) };
}
export function eventAmount(event: PortfolioTransactionEvent): number | null {
  const amount = event.type === 'margin.interest'
    ? event.externalCashFlowAmount ?? event.financingCost ?? event.marginDebtDelta ?? event.grossAmount ?? event.cashDelta
    : event.externalCashFlowAmount ?? event.cashDelta ?? event.grossAmount ?? event.netAmount ??
      (event.type === 'fee' ? event.fees : undefined);
  return number(amount);
}

export interface UnresolvedCashAdjustmentReversal {
  original: PortfolioTransactionEvent;
  corrections: PortfolioTransactionEvent[];
}

/**
 * A PT-02 balance-adjustment reversal is an immutable correction linked to
 * the original cash.adjustment. Without stable broker-side identity for both
 * rows, keep the pair visible and fail closed instead of matching one side.
 */
export function findUnresolvedCashAdjustmentReversals(
  events: readonly PortfolioTransactionEvent[]
): UnresolvedCashAdjustmentReversal[] {
  const eventsById = new Map(events.map(event => [event.id, event]));
  const correctionsByOriginalId = new Map<string, PortfolioTransactionEvent[]>();
  for (const event of events) {
    if (event.type !== 'correction' || event.actor.type === 'broker' ||
      typeof event.relatedEventId !== 'string' || !event.relatedEventId.trim()) continue;
    const original = eventsById.get(event.relatedEventId);
    if (!original || original.type !== 'cash.adjustment' || original.actor.type === 'broker') continue;
    const corrections = correctionsByOriginalId.get(original.id) || [];
    corrections.push(event);
    correctionsByOriginalId.set(original.id, corrections);
  }
  return [...correctionsByOriginalId.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([originalId, corrections]) => ({
      original: eventsById.get(originalId)!,
      corrections: [...corrections].sort((left, right) => left.id.localeCompare(right.id))
    }));
}
export function sameExecutionObservation(left: NormalizedExecution, right: NormalizedExecution): boolean {
  return left.orderId === right.orderId &&
    left.ticker === right.ticker &&
    left.side === right.side &&
    left.quantity === right.quantity &&
    left.price === right.price &&
    left.currency === right.currency &&
    left.fee === right.fee &&
    left.feeCurrency === right.feeCurrency &&
    left.at === right.at;
}

export function sameCashflowObservation(left: NormalizedCashflow, right: NormalizedCashflow): boolean {
  return left.type === right.type &&
    left.category === right.category &&
    left.amount === right.amount &&
    left.currency === right.currency &&
    left.at === right.at;
}
