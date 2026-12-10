import {
  accumulateVerifiedCashMovementCurrencySummary,
  createCashActivityCurrencySummaryAccumulator,
  finalizeVerifiedCashMovementCurrencySummary,
  type CashActivityCurrencySummary,
  type CashActivityCurrencySummaryInput,
  resolveCashActivityMovementEligibility
} from './cashActivityCurrencySummary';

export interface CashActivityViewSummaryRow extends CashActivityCurrencySummaryInput {
  category: string;
  signedDebt?: number | null;
}

export interface CashActivityViewSummary {
  usdMovementCount: number;
  usdInflows: number;
  usdOutflows: number;
  verifiedCurrencySummaries: CashActivityCurrencySummary[];
  marginInterest: number;
  otherCurrencyCount: number;
  excludedCount: number;
  unclassifiedCount: number;
  provisionalCount: number;
  missingAmountCount: number;
  missingDateCount: number;
  missingCurrencyCount: number;
  orderReservationCount: number;
}

export interface CashActivityViewResult<T> {
  filteredRows: T[];
  summary: CashActivityViewSummary;
}

/**
 * Filters history and derives every full-filter summary in the same pass.
 * The caller owns filter semantics; this helper owns only deterministic
 * aggregation and never changes or normalizes a source row.
 */
export function filterAndSummarizeCashActivityRows<T extends CashActivityViewSummaryRow>(
  rows: readonly T[],
  includeRow: (row: T) => boolean
): CashActivityViewResult<T> {
  const filteredRows: T[] = [];
  const currencyAccumulator = createCashActivityCurrencySummaryAccumulator();

  let usdMovementCount = 0;
  let usdInflows = 0;
  let usdOutflows = 0;
  let marginInterest = 0;
  let otherCurrencyCount = 0;
  let excludedCount = 0;
  let unclassifiedCount = 0;
  let provisionalCount = 0;
  let missingAmountCount = 0;
  let missingDateCount = 0;
  let missingCurrencyCount = 0;
  let orderReservationCount = 0;

  for (const row of rows) {
    if (!includeRow(row)) continue;
    filteredRows.push(row);

    const movementEligibility = resolveCashActivityMovementEligibility(row);
    if (movementEligibility.eligible && movementEligibility.currency === 'USD') {
      usdMovementCount += 1;
      usdInflows += Math.max(0, row.signedCash!);
      usdOutflows += Math.max(0, -row.signedCash!);
    }

    if (
      row.quality === 'verified' &&
      row.category === 'margin_interest' &&
      row.currency === 'USD' &&
      row.amount !== null &&
      row.timestamp !== null &&
      (row.debtOnly
        ? row.signedDebt !== null && row.signedDebt !== undefined
        : row.signedCash !== null)
    ) {
      marginInterest += row.debtOnly ? row.amount : -row.signedCash!;
    }

    if (row.currency && row.currency !== 'USD') otherCurrencyCount += 1;
    if (
      row.quality !== 'verified' ||
      row.amount === null ||
      !row.currency ||
      row.timestamp === null ||
      (row.debtOnly
        ? row.signedDebt === null || row.signedDebt === undefined
        : row.signedCash === null)
    ) excludedCount += 1;

    if (row.quality === 'unclassified') unclassifiedCount += 1;
    if (row.quality === 'provisional') provisionalCount += 1;
    if (row.amount === null) missingAmountCount += 1;
    if (row.timestamp === null) missingDateCount += 1;
    if (!row.currency) missingCurrencyCount += 1;
    if (row.category === 'order_reservation') orderReservationCount += 1;

    accumulateVerifiedCashMovementCurrencySummary(currencyAccumulator, row);
  }

  return {
    filteredRows,
    summary: {
      usdMovementCount,
      usdInflows,
      usdOutflows,
      verifiedCurrencySummaries: finalizeVerifiedCashMovementCurrencySummary(currencyAccumulator),
      marginInterest,
      otherCurrencyCount,
      excludedCount,
      unclassifiedCount,
      provisionalCount,
      missingAmountCount,
      missingDateCount,
      missingCurrencyCount,
      orderReservationCount
    }
  };
}