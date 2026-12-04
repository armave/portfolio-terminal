export interface CashActivityLedgerSummaryRow {
  id: string;
  timestamp: number | null;
  dateOnly?: boolean;
  category: string;
  amount: number | null;
  currency?: string;
  signedCash: number | null;
  signedDebt?: number | null;
  source: string;
  quality: 'verified' | 'provisional' | 'unclassified';
  debtOnly?: boolean;
  legacyManual?: boolean;
  searchText: string;
}

export interface CashActivityLedgerFilters {
  search: string;
  categoryFilter: string;
  periodFilter: string;
  sourceFilter: string;
  qualityFilter: string;
  now: number;
}

export interface CashActivityLedgerSummary<T extends CashActivityLedgerSummaryRow> {
  filteredRows: T[];
  knownInflows: number;
  knownOutflows: number;
  verifiedCurrencySummaries: Array<{
    currency: string;
    inflows: number;
    outflows: number;
    netMovement: number;
    count: number;
  }>;
  marginInterest: number;
  otherCurrencyCount: number;
  excludedCount: number;
  unclassifiedCount: number;
  provisionalCount: number;
  missingAmountCount: number;
  missingDateCount: number;
  missingCurrencyCount: number;
  orderReservationCount: number;
  hasVerifiedUsdCashActivity: boolean;
  verifiedUsdCount: number;
}

/**
 * Filters the read-only ledger and derives every filtered-history summary in
 * the same pass. It deliberately does not convert currencies or infer missing
 * cash movements; current account balances remain owned by PortfolioState.
 */
export function filterAndSummarizeCashActivityRows<T extends CashActivityLedgerSummaryRow>(
  rows: readonly T[],
  filters: CashActivityLedgerFilters
): CashActivityLedgerSummary<T> {
  const startAt = filters.periodFilter === '30'
    ? filters.now - 30 * 86_400_000
    : filters.periodFilter === '90'
      ? filters.now - 90 * 86_400_000
      : filters.periodFilter === 'year'
        ? new Date(new Date(filters.now).getFullYear(), 0, 1).getTime()
        : null;
  const periodStartDate = startAt === null ? null : new Date(startAt);
  const query = filters.search.trim().toLowerCase();
  const filteredRows: T[] = [];
  const currencies = new Map<string, {
    currency: string;
    inflows: number;
    outflows: number;
    netMovement: number;
    count: number;
  }>();

  let knownInflows = 0;
  let knownOutflows = 0;
  let marginInterest = 0;
  let otherCurrencyCount = 0;
  let excludedCount = 0;
  let unclassifiedCount = 0;
  let provisionalCount = 0;
  let missingAmountCount = 0;
  let missingDateCount = 0;
  let missingCurrencyCount = 0;
  let orderReservationCount = 0;
  let verifiedUsdCount = 0;

  for (const row of rows) {
    if (filters.categoryFilter !== 'all' && row.category !== filters.categoryFilter) continue;
    if (filters.sourceFilter !== 'all' && row.source !== filters.sourceFilter) continue;
    if (filters.qualityFilter !== 'all' && row.quality !== filters.qualityFilter) continue;
    if (startAt !== null) {
      if (row.timestamp === null) continue;
      const rowPeriodStart = row.dateOnly && periodStartDate
        ? Date.UTC(periodStartDate.getFullYear(), periodStartDate.getMonth(), periodStartDate.getDate())
        : startAt;
      if (row.timestamp < rowPeriodStart) continue;
    }
    if (query && !row.searchText.includes(query)) continue;

    filteredRows.push(row);

    const currency = typeof row.currency === 'string' ? row.currency.trim().toUpperCase() : '';
    const hasCompleteCashEvidence = row.amount !== null &&
      row.timestamp !== null &&
      (row.debtOnly
        ? row.signedDebt !== null && row.signedDebt !== undefined
        : row.signedCash !== null);

    if (
      row.quality === 'verified' &&
      currency === 'USD' &&
      !row.debtOnly &&
      row.amount !== null &&
      row.timestamp !== null &&
      row.signedCash !== null
    ) {
      verifiedUsdCount += 1;
      knownInflows += Math.max(0, row.signedCash);
      knownOutflows += Math.max(0, -row.signedCash);
    }

    if (
      row.quality === 'verified' &&
      row.category === 'margin_interest' &&
      currency === 'USD' &&
      row.amount !== null &&
      row.timestamp !== null &&
      (row.debtOnly
        ? row.signedDebt !== null && row.signedDebt !== undefined
        : row.signedCash !== null)
    ) {
      marginInterest += row.debtOnly ? row.amount : -row.signedCash!;
    }

    if (row.currency && currency !== 'USD') otherCurrencyCount += 1;

    if (
      row.quality === 'verified' &&
      row.debtOnly !== true &&
      /^[A-Z]{3}$/.test(currency) &&
      typeof row.amount === 'number' && Number.isFinite(row.amount) &&
      typeof row.timestamp === 'number' && Number.isFinite(row.timestamp) &&
      typeof row.signedCash === 'number' && Number.isFinite(row.signedCash)
    ) {
      const summary = currencies.get(currency) || {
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
      currencies.set(currency, summary);
    }

    if (
      row.quality !== 'verified' ||
      row.amount === null ||
      !row.currency ||
      row.timestamp === null ||
      !hasCompleteCashEvidence
    ) excludedCount += 1;
    if (row.quality === 'unclassified') unclassifiedCount += 1;
    if (row.quality === 'provisional') provisionalCount += 1;
    if (row.amount === null) missingAmountCount += 1;
    if (row.timestamp === null) missingDateCount += 1;
    if (!row.currency) missingCurrencyCount += 1;
    if (row.category === 'order_reservation') orderReservationCount += 1;
  }

  return {
    filteredRows,
    knownInflows,
    knownOutflows,
    verifiedCurrencySummaries: Array.from(currencies.values())
      .filter(summary => summary.currency !== 'USD')
      .sort((left, right) => left.currency.localeCompare(right.currency)),
    marginInterest,
    otherCurrencyCount,
    excludedCount,
    unclassifiedCount,
    provisionalCount,
    missingAmountCount,
    missingDateCount,
    missingCurrencyCount,
    orderReservationCount,
    hasVerifiedUsdCashActivity: verifiedUsdCount > 0,
    verifiedUsdCount
  };
}
