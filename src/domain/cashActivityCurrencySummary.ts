export interface CashActivityCurrencySummaryInput {
  currency?: string;
  quality: 'verified' | 'provisional' | 'unclassified';
  amount: number | null;
  timestamp: number | null;
  signedCash: number | null;
  debtOnly?: boolean;
}

export interface CashActivityCurrencySummary {
  currency: string;
  inflows: number;
  outflows: number;
  netMovement: number;
  count: number;
}

export type CashActivityCurrencySummaryAccumulator = Map<string, CashActivityCurrencySummary>;

export type CashActivityMovementExclusionReason =
  | 'not-verified' | 'debt-only' | 'currency-unavailable'
  | 'amount-unavailable' | 'date-unavailable' | 'cash-direction-unavailable';

export interface CashActivityMovementEligibility {
  eligible: boolean;
  currency: string | null;
  reasons: CashActivityMovementExclusionReason[];
}

/** One fail-closed eligibility contract shared by row disclosures and both cash summaries. */
export function resolveCashActivityMovementEligibility(
  row: CashActivityCurrencySummaryInput
): CashActivityMovementEligibility {
  const currency = typeof row.currency === 'string' ? row.currency.trim().toUpperCase() : '';
  const reasons: CashActivityMovementExclusionReason[] = [];
  if (row.quality !== 'verified') reasons.push('not-verified');
  if (row.debtOnly === true) reasons.push('debt-only');
  if (!/^[A-Z]{3}$/.test(currency)) reasons.push('currency-unavailable');
  if (typeof row.amount !== 'number' || !Number.isFinite(row.amount)) reasons.push('amount-unavailable');
  if (typeof row.timestamp !== 'number' || !Number.isFinite(row.timestamp)) reasons.push('date-unavailable');
  if (typeof row.signedCash !== 'number' || !Number.isFinite(row.signedCash)) reasons.push('cash-direction-unavailable');
  return {
    eligible: reasons.length === 0,
    currency: /^[A-Z]{3}$/.test(currency) ? currency : null,
    reasons
  };
}

export function createCashActivityCurrencySummaryAccumulator(): CashActivityCurrencySummaryAccumulator {
  return new Map();
}

/** Add one row using the same fail-closed eligibility contract used by the ledger. */
export function accumulateVerifiedCashMovementCurrencySummary(
  summaries: CashActivityCurrencySummaryAccumulator,
  row: CashActivityCurrencySummaryInput
): void {
  const eligibility = resolveCashActivityMovementEligibility(row);
  if (!eligibility.eligible || !eligibility.currency) return;
  const currency = eligibility.currency;

  const summary = summaries.get(currency) || {
    currency,
    inflows: 0,
    outflows: 0,
    netMovement: 0,
    count: 0
  };
  summary.inflows += Math.max(0, row.signedCash!);
  summary.outflows += Math.max(0, -row.signedCash!);
  summary.netMovement = summary.inflows - summary.outflows;
  summary.count += 1;
  summaries.set(currency, summary);
}

export function finalizeVerifiedCashMovementCurrencySummary(
  summaries: CashActivityCurrencySummaryAccumulator
): CashActivityCurrencySummary[] {
  return Array.from(summaries.values()).sort((left, right) =>
    left.currency.localeCompare(right.currency)
  );
}

/**
 * Summarize only complete, verified, settled cash movements.
 * Each currency remains independent; this function performs no FX conversion.
 */
export function summarizeVerifiedCashMovementsByCurrency(
  rows: readonly CashActivityCurrencySummaryInput[]
): CashActivityCurrencySummary[] {
  const summaries = createCashActivityCurrencySummaryAccumulator();
  for (const row of rows) {
    accumulateVerifiedCashMovementCurrencySummary(summaries, row);
  }
  return finalizeVerifiedCashMovementCurrencySummary(summaries);
}
