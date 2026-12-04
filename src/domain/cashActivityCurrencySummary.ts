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

export function createCashActivityCurrencySummaryAccumulator(): CashActivityCurrencySummaryAccumulator {
  return new Map();
}

/** Add one row using the same fail-closed eligibility contract used by the ledger. */
export function accumulateVerifiedCashMovementCurrencySummary(
  summaries: CashActivityCurrencySummaryAccumulator,
  row: CashActivityCurrencySummaryInput
): void {
  const currency = typeof row.currency === 'string' ? row.currency.trim().toUpperCase() : '';
  if (
    row.quality !== 'verified' ||
    row.debtOnly === true ||
    !/^[A-Z]{3}$/.test(currency) ||
    typeof row.amount !== 'number' || !Number.isFinite(row.amount) ||
    typeof row.timestamp !== 'number' || !Number.isFinite(row.timestamp) ||
    typeof row.signedCash !== 'number' || !Number.isFinite(row.signedCash)
  ) return;

  const summary = summaries.get(currency) || {
    currency,
    inflows: 0,
    outflows: 0,
    netMovement: 0,
    count: 0
  };
  summary.inflows += Math.max(0, row.signedCash);
  summary.outflows += Math.max(0, -row.signedCash);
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
