import type { BrokerCashflow, BrokerExecution } from '../types/broker';
import type { ClosedTrade } from '../types/portfolio';
import type { CashflowCategory, PortfolioTransactionEvent } from '../types/portfolioTransaction';
import { classifyCashflow, normalizeClassifiedCashflowAmount } from './cashflowClassification';
import type { BrokerActivityFinding, BrokerActivityFindingConfidence, BrokerReconciliationFindingState, ReconciliationFeedStatus } from './brokerReconciliationFindings';
import { makeFinding } from './brokerReconciliationFindings';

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

export const SIGNED_CASHFLOW_EVENT_TYPES = new Set<PortfolioTransactionEvent['type']>([
  'cash.deposit', 'cash.withdrawal', 'cash.transfer', 'cash.adjustment', 'dividend', 'interest.income'
]);

export function hasExplicitSignedCashflowAmount(event: PortfolioTransactionEvent): boolean {
  return SIGNED_CASHFLOW_EVENT_TYPES.has(event.type) &&
    (event.externalCashFlowAmount !== undefined || event.cashDelta !== undefined);
}

export interface BrokerExecutionNormalizationInput {
  brokerExecutions: readonly BrokerExecution[];
  appEvents: readonly PortfolioTransactionEvent[];
  executionStatus: ReconciliationFeedStatus;
  cashflowStatus: ReconciliationFeedStatus;
  appHistoryStatus?: ReconciliationFeedStatus;
  legacyClosedTrades?: readonly ClosedTrade[];
}

export interface BrokerExecutionNormalizationResult extends BrokerReconciliationFindingState {
  brokerExecutionAbsenceEvidenceComplete: boolean;
  appExecutionAbsenceEvidenceComplete: boolean;
  brokerCashflowAbsenceEvidenceComplete: boolean;
  appCashflowAbsenceEvidenceComplete: boolean;
  uniqueBrokerRows: NormalizedExecution[];
  appExecutions: PortfolioTransactionEvent[];
  legacyClosedSales: NormalizedLegacyClosedSale[];
}

/** Normalize and qualify broker/app execution evidence without selecting matches. */
export function normalizeBrokerExecutions(
  input: BrokerExecutionNormalizationInput
): BrokerExecutionNormalizationResult {
  const appStatus = input.appHistoryStatus ?? 'partial';
  let brokerExecutionAbsenceEvidenceComplete = input.executionStatus === 'complete';
  let appExecutionAbsenceEvidenceComplete = appStatus === 'complete';
  const brokerCashflowAbsenceEvidenceComplete = input.cashflowStatus === 'complete';
  const appCashflowAbsenceEvidenceComplete = appStatus === 'complete';
  let confidence: BrokerActivityFindingConfidence =
    input.executionStatus === 'complete' && input.cashflowStatus === 'complete' && appStatus === 'complete'
      ? 'confirmed' : 'provisional';
  const warnings: string[] = [];
  if (input.executionStatus !== 'complete') warnings.push('Broker execution history is incomplete; absence-based findings are suppressed.');
  if (input.cashflowStatus !== 'complete') warnings.push('Broker cashflow history is incomplete; absence-based findings are suppressed.');
  if (appStatus !== 'complete') warnings.push('App transaction journal coverage is incomplete; absence-based findings are suppressed.');

  const findings: BrokerActivityFinding[] = [];
  let sourceDataIncomplete = false;
  const normalizedExecutionRows: NormalizedExecution[] = [];
  input.brokerExecutions.forEach((raw, index) => {
    const row = normalizeExecution(raw);
    if (row) {
      normalizedExecutionRows.push(row);
      if (/^(?:anonymous:|fallback-)/i.test(row.id)) {
        sourceDataIncomplete = true;
        brokerExecutionAbsenceEvidenceComplete = false;
        warnings.push('One or more broker executions lack a provider-stable execution ID; matching is provisional.');
      }
      const missingSourceFields: string[] = [];
      if (row.price === null) missingSourceFields.push('Broker execution price');
      if (row.at === null) missingSourceFields.push('Broker execution timestamp');
      if (!row.currency) missingSourceFields.push('Broker execution currency');
      if (row.side !== 'sell' && row.fee === null) missingSourceFields.push('Broker execution commission');
      if (missingSourceFields.length > 0) {
        sourceDataIncomplete = true;
        brokerExecutionAbsenceEvidenceComplete = false;
        confidence = 'provisional';
        warnings.push('One or more broker executions lack verifiable price, commission, currency or timestamp evidence; matching is provisional.');
      }
      return;
    }
    sourceDataIncomplete = true;
    brokerExecutionAbsenceEvidenceComplete = false;
    warnings.push('One or more broker execution rows could not be classified; affected rows were excluded from matching.');
    const tickerValue = ticker((raw as BrokerExecution | null)?.ticker);
    const ref = text((raw as BrokerExecution | null)?.id);
    findings.push(makeFinding({
      id: `execution-unclassified:${ref || index}`,
      type: 'execution_unclassified',
      subject: tickerValue || `Broker execution row ${index + 1}`,
      currency: currency((raw as BrokerExecution | null)?.currency) || undefined,
      brokerValue: number((raw as BrokerExecution | null)?.quantity),
      appValue: null,
      brokerReferences: ref ? [ref] : [],
      appEventIds: [],
      brokerAt: timestamp((raw as BrokerExecution | null)?.executedAt) ?? undefined,
      explanation: 'The broker execution is missing a usable instrument, supported side or positive quantity and was excluded from matching.'
    }, 'provisional'));
  });

  const uniqueBrokerRows: NormalizedExecution[] = [];
  const executionRowsById = new Map<string, NormalizedExecution[]>();
  for (const row of normalizedExecutionRows) {
    const group = executionRowsById.get(row.id) || [];
    group.push(row);
    executionRowsById.set(row.id, group);
  }
  for (const [id, rows] of [...executionRowsById.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const orderedRows = rows
      .map(row => ({
        row,
        sortKey: JSON.stringify([
          row.orderId ?? '', row.ticker, row.side, row.quantity, row.price, row.currency,
          row.fee, row.feeCurrency, row.at
        ])
      }))
      .sort((a, b) => a.sortKey.localeCompare(b.sortKey))
      .map(({ row }) => row);
    const representative = orderedRows[0];
    if (orderedRows.every(row => sameExecutionObservation(representative, row))) {
      uniqueBrokerRows.push(representative);
      if (orderedRows.length > 1) {
        findings.push(makeFinding({
          id: `duplicate-execution:${id}`,
          type: 'duplicate_broker_execution',
          subject: `${representative.ticker} ${representative.side.toUpperCase()}`,
          currency: representative.currency || undefined,
          brokerValue: representative.quantity,
          appValue: null,
          brokerReferences: [id],
          appEventIds: [],
          brokerAt: representative.at ?? undefined,
          explanation: 'The broker history contains the same execution identifier and facts more than once.'
        }, confidence));
      }
      continue;
    }

    sourceDataIncomplete = true;
    findings.push(makeFinding({
      id: `execution-revision-conflict:${id}`,
      type: 'execution_revision_conflict',
      subject: `${representative.ticker} ${representative.side.toUpperCase()}`,
      currency: representative.currency || undefined,
      brokerValue: null,
      appValue: null,
      brokerReferences: [id],
      appEventIds: [],
      explanation: 'The same broker execution identifier appears with conflicting facts. No revision was selected because the feed does not identify which record supersedes the other.'
    }, 'provisional'));
    brokerExecutionAbsenceEvidenceComplete = false;
    warnings.push('One or more broker execution IDs have conflicting revisions; affected records were excluded from matching.');
  }
  uniqueBrokerRows.sort((a, b) => a.id.localeCompare(b.id));
  if (sourceDataIncomplete) confidence = 'provisional';

  const appExecutions = input.appEvents
    .filter(event => EXECUTION_EVENT_TYPES.has(event.type))
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id));
  appExecutions.forEach(event => {
    const missingSourceFields: string[] = [];
    if (number(event.quantity) === null) missingSourceFields.push('App execution quantity');
    if (number(event.unitPrice) === null) missingSourceFields.push('App execution price');
    if (!currency(event.currency)) missingSourceFields.push('App transaction currency');
    if (event.type !== 'trade.sell' && number(event.fees) === null) {
      missingSourceFields.push('App transaction commission');
    }
    if (missingSourceFields.length > 0) {
      sourceDataIncomplete = true;
      appExecutionAbsenceEvidenceComplete = false;
      confidence = 'provisional';
      warnings.push('One or more app-authored executions lack verifiable quantity, price, currency or commission evidence; matching is provisional.');
    }
  });
  if (!brokerExecutionAbsenceEvidenceComplete && input.executionStatus === 'complete') {
    warnings.push('Broker execution evidence is incomplete; absence-based findings are suppressed.');
  }
  if (!appExecutionAbsenceEvidenceComplete && appStatus === 'complete') {
    warnings.push('App execution evidence is incomplete; absence-based findings are suppressed.');
  }

  const legacyClosedSales = (input.legacyClosedTrades ?? [])
    .map(normalizeLegacyClosedSale)
    .filter((row): row is NormalizedLegacyClosedSale => row !== null);
  return {
    findings,
    warnings,
    sourceDataIncomplete,
    confidence,
    brokerExecutionAbsenceEvidenceComplete,
    appExecutionAbsenceEvidenceComplete,
    brokerCashflowAbsenceEvidenceComplete,
    appCashflowAbsenceEvidenceComplete,
    uniqueBrokerRows,
    appExecutions,
    legacyClosedSales
  };
}

export interface BrokerCashflowNormalizationInput {
  brokerCashflows: readonly BrokerCashflow[];
  appEvents: readonly PortfolioTransactionEvent[];
  cashflowStatus: ReconciliationFeedStatus;
  appHistoryStatus?: ReconciliationFeedStatus;
}

export interface BrokerCashflowNormalizationResult extends BrokerReconciliationFindingState {
  brokerCashflowAbsenceEvidenceComplete: boolean;
  appCashflowAbsenceEvidenceComplete: boolean;
  brokerCashflows: NormalizedCashflow[];
  appCashflows: PortfolioTransactionEvent[];
  appCashflowCount: number;
}

/** Normalize cashflow evidence after execution matching has finalized confidence. */
export function normalizeBrokerCashflows(
  input: BrokerCashflowNormalizationInput,
  prior: BrokerReconciliationFindingState
): BrokerCashflowNormalizationResult {
  const appStatus = input.appHistoryStatus ?? 'partial';
  let brokerCashflowAbsenceEvidenceComplete = input.cashflowStatus === 'complete';
  let appCashflowAbsenceEvidenceComplete = appStatus === 'complete';
  const findings = [...prior.findings];
  const warnings = [...prior.warnings];
  let sourceDataIncomplete = prior.sourceDataIncomplete;
  let confidence = prior.confidence;
  const unresolvedCashAdjustmentReversals = findUnresolvedCashAdjustmentReversals(input.appEvents);
  const unresolvedCashAdjustmentEventIds = new Set<string>();
  let unresolvedCashAdjustmentEventCount = 0;
  for (const reversal of unresolvedCashAdjustmentReversals) {
    unresolvedCashAdjustmentEventIds.add(reversal.original.id);
    unresolvedCashAdjustmentEventCount += 1;
    for (const correction of reversal.corrections) {
      unresolvedCashAdjustmentEventIds.add(correction.id);
      unresolvedCashAdjustmentEventCount += 1;
    }
    sourceDataIncomplete = true;
    appCashflowAbsenceEvidenceComplete = false;
    confidence = 'provisional';
    findings.push(makeFinding({
      id: `cashflow-reversal-unresolved:${reversal.original.id}`,
      type: 'cashflow_unclassified',
      subject: 'Reversed cash adjustment',
      currency: currency(reversal.original.currency) || undefined,
      brokerValue: null,
      appValue: null,
      brokerReferences: [],
      appEventIds: [reversal.original.id, ...reversal.corrections.map(event => event.id)].sort(),
      appAt: reversal.original.effectiveAt,
      explanation: 'The app journal contains a cash adjustment with one or more linked correction events. The original and correction are preserved, but their broker-side cashflow identity is not established; both are excluded from matching and cashflow absence claims are suppressed.'
    }, 'provisional'));
  }
  const appCashflows = input.appEvents.filter(event =>
    CASHFLOW_EVENT_TYPES.has(event.type) &&
    event.actor.type !== 'broker' &&
    !unresolvedCashAdjustmentEventIds.has(event.id)
  );
  const normalizedCashflowRows: NormalizedCashflow[] = [];
  input.brokerCashflows.forEach((raw, index) => {
    const row = normalizeCashflow(raw);
    if (row) {
      normalizedCashflowRows.push(row);
      if (row.identityQuality === 'fallback' || /^anonymous:/i.test(row.id) || /^freedom-\d{4}-\d{2}-\d{2}\|/i.test(row.id)) {
        sourceDataIncomplete = true;
        brokerCashflowAbsenceEvidenceComplete = false;
        warnings.push('One or more broker cashflows lack a provider-stable cashflow ID; matching is provisional.');
      }
      if (!row.currency || row.at === null) {
        sourceDataIncomplete = true;
        brokerCashflowAbsenceEvidenceComplete = false;
      }
      if (row.at === null) {
        warnings.push('One or more broker cashflows lack a verifiable timestamp; affected rows were excluded from matching.');
      }
      if (!row.currency) {
        warnings.push('One or more broker cashflows lack a verifiable currency; affected rows were excluded from matching.');
      }
      return;
    }
    sourceDataIncomplete = true;
    brokerCashflowAbsenceEvidenceComplete = false;
    warnings.push('One or more broker cashflow rows could not be classified; affected rows were excluded from matching.');
    const ref = text((raw as BrokerCashflow | null)?.id);
    findings.push(makeFinding({
      id: `cashflow-unclassified:${ref || index}`,
      type: 'cashflow_unclassified',
      subject: text((raw as BrokerCashflow | null)?.type) || `Broker cashflow row ${index + 1}`,
      currency: currency((raw as BrokerCashflow | null)?.currency) || undefined,
      brokerValue: null,
      appValue: null,
      brokerReferences: ref ? [ref] : [],
      appEventIds: [],
      explanation: 'The broker cashflow could not be safely classified or had no usable amount and was excluded from matching.'
    }, 'provisional'));
  });

  const brokerCashflowById = new Map<string, NormalizedCashflow>();
  const conflictingCashflowIds = new Set<string>();
  const brokerCashflows: NormalizedCashflow[] = [];
  for (const row of normalizedCashflowRows) {
    if (conflictingCashflowIds.has(row.id)) continue;
    const prior = brokerCashflowById.get(row.id);
    if (prior) {
      if (sameCashflowObservation(prior, row)) {
        findings.push(makeFinding({
          id: `duplicate-cashflow:${row.id}`,
          type: 'duplicate_broker_cashflow',
          subject: row.type,
          currency: row.currency || undefined,
          brokerValue: row.amount,
          appValue: null,
          brokerReferences: [row.id],
          appEventIds: [],
          brokerAt: row.at ?? undefined,
          explanation: 'The broker history contains the same cashflow identifier and facts more than once.'
        }, confidence));
      } else {
        sourceDataIncomplete = true;
        brokerCashflowAbsenceEvidenceComplete = false;
        conflictingCashflowIds.add(row.id);
        const priorIndex = brokerCashflows.findIndex(candidate => candidate.id === row.id);
        if (priorIndex >= 0) brokerCashflows.splice(priorIndex, 1);
        findings.push(makeFinding({
          id: `cashflow-revision-conflict:${row.id}`,
          type: 'cashflow_revision_conflict',
          subject: row.type,
          currency: row.currency || undefined,
          brokerValue: row.amount,
          appValue: prior.amount,
          brokerReferences: [row.id],
          appEventIds: [],
          brokerAt: row.at ?? undefined,
          explanation: 'The same broker cashflow identifier appears with conflicting facts. No revision was selected because the feed does not identify which record supersedes the other.'
        }, 'provisional'));
        warnings.push('One or more broker cashflow IDs have conflicting revisions; affected records were excluded from matching.');
      }
      continue;
    }
    brokerCashflowById.set(row.id, row);
    brokerCashflows.push(row);
  }
  if (sourceDataIncomplete) confidence = 'provisional';
  appCashflows.forEach(event => {
    if (eventAmount(event) === null || !currency(event.currency)) {
      sourceDataIncomplete = true;
      appCashflowAbsenceEvidenceComplete = false;
      confidence = 'provisional';
      warnings.push('One or more app cashflow events lack a usable amount or currency; matching is provisional.');
    }
  });
  if (!brokerCashflowAbsenceEvidenceComplete && input.cashflowStatus === 'complete') {
    warnings.push('Broker cashflow evidence is incomplete; absence-based findings are suppressed.');
  }
  if (!appCashflowAbsenceEvidenceComplete && appStatus === 'complete') {
    warnings.push('App cashflow evidence is incomplete; absence-based findings are suppressed.');
  }

  return {
    findings,
    warnings,
    sourceDataIncomplete,
    confidence,
    brokerCashflowAbsenceEvidenceComplete,
    appCashflowAbsenceEvidenceComplete,
    brokerCashflows,
    appCashflows,
    appCashflowCount: appCashflows.length + unresolvedCashAdjustmentEventCount
  };
}
