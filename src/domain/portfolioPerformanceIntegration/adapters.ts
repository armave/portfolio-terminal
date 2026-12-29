import type { PortfolioState } from '../../types/portfolio';
import type { PortfolioTransactionEvent, PortfolioTransactionEventType } from '../../types/portfolioTransaction';
import type { PerformanceAdjustment, PerformanceExternalCashFlow } from '../portfolioPerformance';
import { classifyCashflow, normalizeClassifiedCashflowAmount } from '../cashflowClassification';
import type { PerformanceHistoricalFxConverter } from './historicalFx';

/**
 * Adapts accepted journal and broker cashflow facts to the deterministic performance kernel.
 * The adapters are read-only and fail closed when source amounts, currencies or chronology are incomplete.
 */

const CASH_ITEM_KEY = 'cash';
const MARGIN_DEBT_ITEM_KEY = 'margin-debt';

function finiteNumber(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function currencyCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

type AdapterResult<T> = { value: T; warnings: string[] } | { reason: string; warnings: string[] };

export function mapExternalCashFlows(
  events: readonly PortfolioTransactionEvent[],
  startAt: number,
  endAt: number,
  currency: string,
  convertAmount?: PerformanceHistoricalFxConverter
): AdapterResult<PerformanceExternalCashFlow[]> {
  const flows: PerformanceExternalCashFlow[] = [];
  const seen = new Map<string, PortfolioTransactionEvent>();
  const unsupported = new Set([
    'cash.adjustment',
    'margin.adjustment',
    'position.adjustment',
    'history.correction',
    'portfolio.reconciliation',
    'portfolio.reset',
    'correction',
    'cash-holding.buy',
    'cash-holding.adjustment',
    'cash.transfer',
    'corporate-action'
  ]);

  for (const event of events) {
    if (!event || !Number.isFinite(event.effectiveAt) ||
        event.effectiveAt <= startAt || event.effectiveAt > endAt) continue;

    if (unsupported.has(event.type)) {
      const amountValue = event.externalCashFlowAmount ?? event.grossAmount ?? event.cashDelta;
      const amount = finiteNumber(amountValue);
      // A recorded cash transfer/adjustment without a valid amount is not a
      // verified zero movement. Keep performance unavailable until its source
      // evidence is repaired rather than silently omitting the event.
      if (['cash.transfer', 'cash.adjustment', 'margin.adjustment'].includes(event.type) && amount === null) {
        return {
          reason: 'A cash transfer or balance adjustment is missing a valid amount; performance is unavailable until its source evidence is repaired.',
          warnings: []
        };
      }
      // Tracking-only cash-holding changes alter the valuation buckets without
      // recording a modeled cash settlement. This includes additions with no
      // entry price, so amount-based checks alone would silently turn them into
      // investment gains/losses when the holding later receives a quote.
      const hasUnmodeledCashHoldingQuantityChange =
        (event.type === 'cash-holding.buy' || event.type === 'cash-holding.adjustment') &&
        typeof event.cashHoldingQuantityDelta === 'number' &&
        Number.isFinite(event.cashHoldingQuantityDelta) &&
        event.cashHoldingQuantityDelta !== 0;
      if ((amount !== null && Math.abs(amount) > 0) || hasUnmodeledCashHoldingQuantityChange ||
          ['portfolio.reset', 'history.correction', 'portfolio.reconciliation', 'position.adjustment', 'margin.adjustment', 'correction'].includes(event.type)) {
        return { reason: 'The transaction history contains an adjustment or correction that cannot yet be classified as an external investment flow.', warnings: [] };
      }
      continue;
    }
    if (event.type !== 'cash.deposit' && event.type !== 'cash.withdrawal') continue;

    const amountValue = event.externalCashFlowAmount ?? event.grossAmount ?? event.cashDelta;
    const amount = amountValue === undefined ? NaN : Math.abs(Number(amountValue));
    const flowCurrency = currencyCode(event.currency);
    if (!Number.isFinite(amount) || amount <= 0) {
      return { reason: 'An external cash flow is missing a valid positive amount.', warnings: [] };
    }
    if (!flowCurrency) {
      return { reason: 'An external cash flow uses an unknown currency; performance is unavailable.', warnings: [] };
    }
    if (flowCurrency !== currency && !convertAmount) {
      return { reason: 'An external cash flow uses a different or unknown currency; historical FX conversion is not enabled.', warnings: [] };
    }
    const reportingAmount = flowCurrency === currency
      ? amount
      : convertAmount?.(amount, flowCurrency, event.effectiveAt);
    if (reportingAmount === null || reportingAmount === undefined || !Number.isFinite(reportingAmount)) {
      return { reason: 'An external cash flow is missing a complete exact-date historical FX rate.', warnings: [] };
    }

    const identity = event.externalReferenceId || event.id;
    const previous = seen.get(identity);
    if (previous) {
      const sameSourceObservation =
        previous.type === event.type &&
        previous.requestFingerprint !== undefined &&
        previous.requestFingerprint === event.requestFingerprint &&
        previous.effectiveAt === event.effectiveAt;
      if (sameSourceObservation) continue;
      return {
        reason: 'The broker cashflow history contains a corrected or conflicting source record; performance is unavailable until the revision is reconciled.',
        warnings: []
      };
    }
    seen.set(identity, event);
    const brokerSourced = event.actor?.type === 'broker' &&
      String(event.source || '').toLowerCase().includes('freedom');
    flows.push({
      timestamp: event.effectiveAt,
      amount: reportingAmount,
      type: event.type === 'cash.deposit' ? 'contribution' : 'withdrawal',
      currency,
      quality: brokerSourced ? 'current' : 'provisional'
    });
  }

  return {
    value: flows,
    warnings: flows.some(flow => flow.quality === 'provisional')
      ? ['One or more external flows come from app-side journal events; source coverage is provisional.']
      : []
  };
}

export function mapAttributionItemFlows(
  events: readonly PortfolioTransactionEvent[],
  externalFlows: readonly PerformanceExternalCashFlow[],
  startAt: number,
  endAt: number,
  currency: string,
  convertAmount?: PerformanceHistoricalFxConverter
): AdapterResult<Map<string, PerformanceExternalCashFlow[]>> {
  const result = new Map<string, PerformanceExternalCashFlow[]>();
  const warnings: string[] = [];
  const add = (
    key: string,
    timestamp: number,
    amount: number,
    quality: PerformanceExternalCashFlow['quality'] = 'current'
  ) => {
    if (Math.abs(amount) < 1e-10) return;
    const flow: PerformanceExternalCashFlow = {
      timestamp,
      // Attribution item flows are signed movements. The kernel sums these
      // directly when reconciling item-level capital movements to external flows.
      amount,
      type: amount >= 0 ? 'contribution' : 'withdrawal',
      currency,
      quality
    };
    const current = result.get(key) || [];
    current.push(flow);
    result.set(key, current);
  };

  // External flows belong to cash. Security/debt flows are internal reallocations.
  for (const flow of externalFlows) {
    add(CASH_ITEM_KEY, flow.timestamp, flow.type === 'contribution' ? flow.amount : -flow.amount, flow.quality);
  }

  for (const event of events) {
    if (event.effectiveAt <= startAt || event.effectiveAt > endAt) continue;
    const isTrade = event.type === 'trade.buy' || event.type === 'trade.sell';
    const isCashHoldingSale = event.type === 'cash-holding.sell';
    if (!isTrade && !isCashHoldingSale) continue;

    const ticker = typeof event.ticker === 'string' ? event.ticker.trim().toUpperCase() : '';

    // Older/manual store events omit currency. Preserve their existing USD
    // compatibility and provisional label; explicit foreign currencies require
    // a verified same-date conversion for every monetary component.
    let flowQuality: 'current' | 'provisional' = 'current';
    if (event.currency === undefined) {
      flowQuality = 'provisional';
      warnings.push('One or more trade journal events predate explicit currency metadata; attribution is provisional.');
    }
    const eventCurrency = event.currency === undefined ? currency : currencyCode(event.currency);
    if (!eventCurrency) {
      return { reason: 'A trade event has an unknown currency; attribution is unavailable.', warnings };
    }
    const feeCurrency = event.feeCurrency === undefined ? eventCurrency : currencyCode(event.feeCurrency);
    if (!feeCurrency) {
      return { reason: 'A trade event has an unknown fee currency; attribution is unavailable.', warnings };
    }
    if (!convertAmount && eventCurrency !== currency) {
      return { reason: 'A trade event uses a different or unknown currency; attribution is unavailable.', warnings };
    }
    if (!convertAmount && feeCurrency !== currency) {
      return { reason: 'A trade event has an explicit fee currency that differs from the portfolio currency; attribution is unavailable.', warnings };
    }
    const convertTradeAmount = (value: number | null, sourceCurrency: string): number | null => {
      if (value === null) return null;
      return sourceCurrency === currency ? value : convertAmount?.(value, sourceCurrency, event.effectiveAt) ?? null;
    };
    const gross = convertTradeAmount(finiteNumber(event.grossAmount), eventCurrency);
    // cashDelta and marginDebtDelta are signed movements in the canonical USD
    // account ledger. They are not denominated in the instrument quote currency.
    const cashDelta = finiteNumber(event.cashDelta);
    const debtDelta = event.marginDebtDelta === undefined ? 0 : finiteNumber(event.marginDebtDelta);
    const fees = event.fees === undefined
      ? 0
      : convertTradeAmount(finiteNumber(event.fees), feeCurrency);
    if (!ticker || gross === null || gross <= 0 || cashDelta === null ||
        debtDelta === null || fees === null || fees < 0) {
      return {
        reason: 'A buy or sell journal event is missing its ticker, gross amount, cash movement, debt movement or fee evidence required for attribution.',
        warnings
      };
    }

    let positionFlow: number;
    let cashFlow: number;
    const debtItemFlow = -debtDelta;
    let itemKey = 'position:' + ticker;

    if (event.type === 'trade.buy') {
      // The buy cash movement includes the buy commission. Add it back to the
      // transfer so commission remains portfolio profit/cost, not a transfer.
      positionFlow = gross;
      cashFlow = cashDelta + fees;
    } else {
      // Sale fees include previously allocated buy commissions and sell fees.
      // netAmount identifies only proceeds after the sell-side commission.
      const netAmountSource = finiteNumber(event.netAmount);
      const netAmount = netAmountSource === null
        ? null
        : eventCurrency === currency
          ? netAmountSource
          : convertAmount?.(netAmountSource, eventCurrency, event.effectiveAt) ?? null;
      const tolerance = Math.max(0.02, gross * 1e-8);
      if (netAmount === null || netAmount < 0 || netAmount > gross + tolerance) {
        return {
          reason: 'A sale journal event is missing valid net proceeds; sale attribution is withheld.',
          warnings
        };
      }
      const sellFee = Math.max(0, gross - netAmount);
      if (fees + tolerance < sellFee ||
          Math.abs((cashDelta - debtDelta) - netAmount) > tolerance) {
        return {
          reason: 'A sale journal event does not reconcile net proceeds, cash and margin-debt movements; sale attribution is withheld.',
          warnings
        };
      }
      positionFlow = -gross;
      cashFlow = cashDelta + sellFee;
      if (isCashHoldingSale) itemKey = 'cash-holding:' + ticker;
    }

    if (isCashHoldingSale) {
      const quantityDelta = finiteNumber(event.cashHoldingQuantityDelta);
      if (event.type !== 'cash-holding.sell' || quantityDelta === null || quantityDelta >= 0) {
        return {
          reason: 'A cash-holding sale is missing a valid negative quantity movement; attribution is withheld.',
          warnings
        };
      }
      if (Math.abs(Math.abs(quantityDelta) - Number(event.quantity)) > 1e-8) {
        return {
          reason: 'A cash-holding sale quantity does not reconcile to its journal quantity; attribution is withheld.',
          warnings
        };
      }
    }

    const netInternalFlow = positionFlow + cashFlow + debtItemFlow;
    const tolerance = Math.max(0.02, gross * 1e-8);
    if (!Number.isFinite(netInternalFlow) || Math.abs(netInternalFlow) > tolerance) {
      return {
        reason: 'A buy or sell journal event does not reconcile across security, cash and margin-debt buckets; latest-period attribution is withheld.',
        warnings
      };
    }

    add(itemKey, event.effectiveAt, positionFlow, flowQuality);
    add(CASH_ITEM_KEY, event.effectiveAt, cashFlow, flowQuality);
    add(MARGIN_DEBT_ITEM_KEY, event.effectiveAt, debtItemFlow, flowQuality);
  }

  return { value: result, warnings: [...new Set(warnings)] };
}

function parseCashflowTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const timestamp = typeof value === 'number' && parsed < 1e12 ? parsed * 1000 : parsed;
  return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : null;
}

export function mapIncomeCostAdjustments(
  rows: readonly NonNullable<PortfolioState['cashflows']>[number][],
  events: readonly PortfolioTransactionEvent[],
  startAt: number,
  endAt: number,
  currency: string,
  convertAmount?: PerformanceHistoricalFxConverter
): AdapterResult<PerformanceAdjustment[]> {
  const adjustments: PerformanceAdjustment[] = [];
  const warnings: string[] = [];
  const stableBrokerObservations = new Map<string, string>();
  const matchedManualActivityIds = new Set<string>();
  const maxManualMatchTimeMs = 86_400_000;
  const manualMatchAmountTolerance = 0.01;

  const supportedCategories = new Set([
    'dividend', 'interest_income', 'commission', 'fee', 'tax', 'margin_interest', 'unclassified'
  ]);
  const eventCategory = (event: PortfolioTransactionEvent) =>
    event.cashflowCategory ?? (
      event.type === 'dividend' ? 'dividend' :
      event.type === 'interest.income' ? 'interest_income' :
      event.type === 'margin.interest' ? 'margin_interest' :
      event.type === 'fee' ? 'fee' : null
    );

  // Manual Cash Activity entries have already changed canonical cash/debt. When
  // the broker later reports the same movement, the provider row is the stronger
  // evidence for explanatory income/cost reporting; include it once, not twice.
  const manualActivity = events.flatMap(event => {
    if (!event || event.source !== 'manual-cash-activity' || event.actor?.type === 'broker' ||
        event.effectiveAt <= startAt || event.effectiveAt > endAt) return [];
    const category = eventCategory(event);
    if (!category || !supportedCategories.has(category) || category === 'unclassified') return [];
    const rawAmount = category === 'margin_interest'
      ? event.financingCost ?? event.marginDebtDelta ?? event.grossAmount
      : event.grossAmount ?? event.externalCashFlowAmount ?? event.cashDelta ?? event.fees;
    const amount = finiteNumber(rawAmount);
    const eventCurrency = currencyCode(event.currency);
    if (amount === null || !eventCurrency) return [];
    const cashDelta = finiteNumber(event.cashDelta);
    const expense = ['commission', 'fee', 'tax', 'margin_interest'].includes(category);
    const signedAmount = category === 'margin_interest'
      ? -Math.abs(amount)
      : cashDelta !== null
        ? Math.sign(cashDelta) * Math.abs(amount)
        : expense ? -Math.abs(amount) : Math.abs(amount);
    return [{
      event,
      category,
      amount: Math.abs(amount),
      currency: eventCurrency,
      signedAmount
    }];
  });

  const matchManualActivity = (
    eventType: PortfolioTransactionEventType,
    category: import('../../types/portfolioTransaction').CashflowCategory,
    signedAmount: number,
    timestamp: number,
    sourceCurrency: string | null
  ): { eventId?: string; reason?: string } => {
    if (!sourceCurrency) return {};
    const candidates = manualActivity
      .filter(candidate =>
        !matchedManualActivityIds.has(candidate.event.id) &&
        (candidate.event.type === eventType || candidate.category === category) &&
        candidate.currency === sourceCurrency &&
        Math.abs(candidate.amount - Math.abs(signedAmount)) <= manualMatchAmountTolerance &&
        Math.abs(candidate.event.effectiveAt - timestamp) <= maxManualMatchTimeMs
      )
      .map(candidate => ({
        candidate,
        timeDelta: Math.abs(candidate.event.effectiveAt - timestamp)
      }))
      .sort((left, right) =>
        left.timeDelta - right.timeDelta ||
        left.candidate.event.id.localeCompare(right.candidate.event.id)
      );
    if (candidates.length === 0) return {};
    const nearestDelta = candidates[0].timeDelta;
    const tied = candidates.filter(candidate => Math.abs(candidate.timeDelta - nearestDelta) <= 1e-9);
    if (tied.length > 1) {
      return {
        reason: 'A broker income/cost row ambiguously matches multiple manual Cash Activity postings; the summary is withheld until the records are reviewed.'
      };
    }
    const selected = candidates[0].candidate;
    if (selected.event.type !== eventType || selected.category !== category) {
      return {
        reason: 'A broker income/cost row conflicts with the category or event type of a matching manual Cash Activity posting.'
      };
    }
    if (Math.sign(selected.signedAmount) !== Math.sign(signedAmount)) {
      return {
        reason: 'A broker income/cost row has the opposite signed movement from a matching manual Cash Activity posting; the summary is withheld until the records are reviewed.'
      };
    }
    matchedManualActivityIds.add(selected.event.id);
    return { eventId: selected.event.id };
  };

  const append = (
    timestamp: number,
    category: import('../../types/portfolioTransaction').CashflowCategory,
    amountValue: unknown,
    sourceCurrency: unknown,
    quality: PerformanceAdjustment['quality'],
    refund = false
  ): string | null => {
    let type: PerformanceAdjustment['type'] | null = null;
    switch (category) {
      case 'dividend': type = 'dividend'; break;
      case 'interest_income': type = 'interestIncome'; break;
      case 'commission': type = 'commission'; break;
      case 'fee':
      case 'tax': type = 'fee'; break;
      case 'margin_interest': type = 'interest'; break;
      case 'unclassified':
        return 'A cashflow row in the reporting period could not be classified; income and costs are unavailable.';
      default:
        return null;
    }
    const amount = finiteNumber(amountValue);
    const rowCurrency = currencyCode(sourceCurrency);
    if (amount === null || !rowCurrency) {
      return 'An income or cost cashflow has an invalid amount or unknown currency.';
    }
    if (!convertAmount && rowCurrency !== currency) {
      return 'An income or cost cashflow has an invalid amount or a different/unknown currency.';
    }
    const reportingAmount = rowCurrency === currency
      ? amount
      : convertAmount?.(amount, rowCurrency, timestamp);
    if (reportingAmount === null || reportingAmount === undefined || !Number.isFinite(reportingAmount)) {
      return 'An income or cost cashflow is missing a complete exact-date historical FX rate.';
    }
    adjustments.push({ timestamp, type, amount: Math.abs(reportingAmount), currency, quality, ...(refund ? { refund: true } : {}) });
    if (quality === 'provisional') warnings.push('One or more income/cost rows are not verified Freedom broker-history records.');
    return null;
  };

  for (const row of rows) {
    const timestamp = parseCashflowTimestamp(row.date);
    const classification = classifyCashflow({ type: row.type, description: row.description, raw: row.raw || {} });
    if (timestamp === null) {
      if (supportedCategories.has(classification.category)) {
        return { reason: 'An income/cost cashflow is missing a verifiable timestamp.', warnings: [] };
      }
      continue;
    }
    if (timestamp <= startAt || timestamp > endAt) continue;
    if (!supportedCategories.has(classification.category)) continue;

    const classificationText = [row.type, row.description, ...Object.values(row.raw || {})].filter(Boolean).join(' ');
    const rowAmount = finiteNumber(row.amount);
    if (rowAmount === null) {
      return { reason: 'An income or cost cashflow has an invalid amount.', warnings: [] };
    }
    const signedAmount = normalizeClassifiedCashflowAmount(classification.category, rowAmount, classificationText);
    const sourceCurrency = currencyCode(row.currency);
    const rowId = typeof row.id === 'string' ? row.id.trim() : '';
    const fallbackIdentity = row.identityQuality === 'fallback' ||
      /^freedom-\d{4}-\d{2}-\d{2}\|/i.test(rowId) ||
      /^anonymous:/i.test(rowId);

    // A repeated provider operation ID is one observation when all normalized
    // facts agree. Conflicting facts under one stable ID make the income/cost
    // summary incomplete rather than allowing both revisions to be counted.
    if (rowId && !fallbackIdentity) {
      const observation = JSON.stringify([classification.category, signedAmount, sourceCurrency, timestamp]);
      const previous = stableBrokerObservations.get(rowId);
      if (previous !== undefined) {
        if (previous !== observation) {
          return {
            reason: 'The same stable broker cashflow ID contains conflicting facts; income and costs are unavailable until its revision is reconciled.',
            warnings: []
          };
        }
        continue;
      }
      stableBrokerObservations.set(rowId, observation);
    }

    const manualMatch = matchManualActivity(
      classification.eventType || 'fee',
      classification.category,
      signedAmount,
      timestamp,
      sourceCurrency
    );
    if (manualMatch.reason) return { reason: manualMatch.reason, warnings: [...new Set(warnings)] };

    const quality = row.identityQuality === 'fallback' || /^freedom-\d{4}-\d{2}-\d{2}\|/i.test(rowId)
      ? 'provisional'
      : rowId.startsWith('freedom-') ? 'current' : 'provisional';
    const refund = ['fee', 'commission', 'tax', 'margin_interest'].includes(classification.category) && signedAmount > 0;
    const reason = append(timestamp, classification.category, row.amount, row.currency, quality, refund);
    if (reason) return { reason, warnings: [...new Set(warnings)] };
  }

  // Broker journal copies are audit evidence; their financial presentation is
  // sourced from cashflows above. Matched manual copies are also omitted because
  // the broker row already represents the same external activity.
  for (const event of events) {
    if (!event || event.actor?.type === 'broker' || matchedManualActivityIds.has(event.id) ||
        event.effectiveAt <= startAt || event.effectiveAt > endAt) continue;
    if (!['dividend', 'interest.income', 'fee', 'margin.interest'].includes(event.type)) continue;
    const category = event.cashflowCategory ?? (
      event.type === 'dividend' ? 'dividend' :
      event.type === 'interest.income' ? 'interest_income' :
      event.type === 'margin.interest' ? 'margin_interest' : 'fee'
    );
    const amount = event.grossAmount ?? event.financingCost ?? event.fees ?? event.externalCashFlowAmount;
    const sourceCurrency = event.currency ?? (event.source === 'rollover' ? currency : undefined);
    const quality: PerformanceAdjustment['quality'] =
      event.source === 'manual-cash-activity' || (event.source === 'rollover' && Boolean(event.currency))
        ? 'current' : 'provisional';
    const reason = append(event.effectiveAt, category, amount, sourceCurrency, quality);
    if (reason) return { reason, warnings: [...new Set(warnings)] };
  }

  return { value: adjustments, warnings: [...new Set(warnings)] };
}
