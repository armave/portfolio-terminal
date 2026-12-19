import { describe, expect, it } from 'vitest';
import { summarizeVerifiedCashMovementsByCurrency } from './cashActivityCurrencySummary';
import { filterAndSummarizeCashActivityRows, type CashActivityViewSummaryRow } from './cashActivityViewSummary';

function row(overrides: Partial<CashActivityViewSummaryRow> & Pick<CashActivityViewSummaryRow, 'category'>): CashActivityViewSummaryRow {
  const defaults: CashActivityViewSummaryRow = {
    category: overrides.category,
    currency: 'USD',
    quality: 'verified',
    amount: 10,
    timestamp: 1,
    signedCash: 10
  };
  return {
    ...defaults,
    ...overrides,
    category: overrides.category,
    currency: Object.prototype.hasOwnProperty.call(overrides, 'currency') ? overrides.currency : defaults.currency,
    quality: overrides.quality ?? defaults.quality,
    amount: overrides.amount === undefined ? defaults.amount : overrides.amount,
    timestamp: overrides.timestamp === undefined ? defaults.timestamp : overrides.timestamp,
    signedCash: overrides.signedCash === undefined ? defaults.signedCash : overrides.signedCash
  };
}

describe('Cash Activity single-pass filtering and summaries', () => {
  it('normalizes currency before separating USD from native-currency summaries', () => {
    const result = filterAndSummarizeCashActivityRows([
      row({ category: 'deposit', currency: ' usd ', amount: 15, timestamp: 0, signedCash: 15 })
    ], () => true);

    expect(result.summary.usdMovementCount).toBe(1);
    expect(result.summary.usdInflows).toBe(15);
    expect(result.summary.usdOutflows).toBe(0);
    expect(result.summary.verifiedCurrencySummaries).toEqual([
      { currency: 'USD', inflows: 15, outflows: 0, netMovement: 15, count: 1 }
    ]);
  });

  it('filters once and preserves full-filter USD, margin-interest and native-currency semantics', () => {
    const sourceRows = [
      row({ category: 'deposit', currency: 'USD', amount: 100, signedCash: 100 }),
      row({ category: 'withdrawal', currency: 'USD', amount: 30, signedCash: -30, timestamp: 2 }),
      row({ category: 'deposit', currency: 'EUR', amount: 40, signedCash: 40, timestamp: 3 }),
      row({ category: 'margin_interest', amount: 5, signedCash: 0, signedDebt: 5, debtOnly: true, timestamp: 4 }),
      row({ category: 'margin_interest', amount: 10, signedCash: -10, timestamp: 5 }),
      row({ category: 'deposit', quality: 'provisional', amount: 20, signedCash: 20, timestamp: 6 }),
      row({ category: 'order_reservation', quality: 'provisional', currency: undefined, amount: null, signedCash: null, timestamp: null })
    ];
    let predicateCalls = 0;

    const result = filterAndSummarizeCashActivityRows(sourceRows, (candidate) => {
      predicateCalls += 1;
      return candidate.category !== 'order_reservation';
    });

    expect(predicateCalls).toBe(sourceRows.length);
    expect(result.filteredRows.map(candidate => candidate.category)).toEqual([
      'deposit', 'withdrawal', 'deposit', 'margin_interest', 'margin_interest', 'deposit'
    ]);
    expect(result.summary).toMatchObject({
      usdMovementCount: 3,
      usdInflows: 100,
      usdOutflows: 40,
      marginInterest: 15,
      otherCurrencyCount: 1,
      excludedCount: 1,
      unclassifiedCount: 0,
      provisionalCount: 1,
      missingAmountCount: 0,
      missingDateCount: 0,
      missingCurrencyCount: 0,
      orderReservationCount: 0
    });
    expect(result.summary.verifiedCurrencySummaries).toEqual([
      { currency: 'EUR', inflows: 40, outflows: 0, netMovement: 40, count: 1 },
      { currency: 'USD', inflows: 100, outflows: 40, netMovement: 60, count: 3 }
    ]);
  });

  it('retains verified zero movements and excludes incomplete native-currency evidence', () => {
    const sourceRows = [
      row({ category: 'deposit', currency: 'GBP', amount: 0, timestamp: 0, signedCash: 0 }),
      row({ category: 'deposit', currency: 'EUR', amount: null, timestamp: 1, signedCash: 10 }),
      row({ category: 'deposit', currency: 'EUR', amount: 10, timestamp: null, signedCash: 10 }),
      row({ category: 'deposit', currency: 'EUR', amount: 10, timestamp: 2, signedCash: null }),
      row({ category: 'deposit', currency: 'EU', amount: 10, timestamp: 3, signedCash: 10 })
    ];

    const result = filterAndSummarizeCashActivityRows(sourceRows, () => true);
    expect(result.summary.verifiedCurrencySummaries).toEqual([
      { currency: 'GBP', inflows: 0, outflows: 0, netMovement: 0, count: 1 }
    ]);
    expect(result.summary.usdMovementCount).toBe(0);
  });

  it('handles large histories without repeating row predicates or restricting totals to the visible page', () => {
    const sourceRows = Array.from({ length: 10_000 }, (_, index) => row({
      category: index % 19 === 0 ? 'margin_interest' : 'deposit',
      currency: index % 3 === 0 ? 'USD' : 'EUR',
      quality: index % 5 === 0 ? 'provisional' : 'verified',
      amount: 10,
      timestamp: index,
      signedCash: index % 2 === 0 ? 10 : -10,
      signedDebt: 3,
      debtOnly: index % 17 === 0
    }));
    let predicateCalls = 0;
    const result = filterAndSummarizeCashActivityRows(sourceRows, (candidate) => {
      predicateCalls += 1;
      return candidate.timestamp !== 9_999;
    });
    const expectedRows = sourceRows.filter(candidate => candidate.timestamp !== 9_999);
    expect(predicateCalls).toBe(10_000);
    expect(result.filteredRows).toHaveLength(9_999);
    expect(result.summary.usdMovementCount).toBe(expectedRows.filter(candidate =>
      candidate.quality === 'verified' && candidate.currency === 'USD' &&
      !candidate.debtOnly && candidate.amount !== null &&
      candidate.timestamp !== null && candidate.signedCash !== null
    ).length);
    expect(result.summary.verifiedCurrencySummaries).toEqual(
      summarizeVerifiedCashMovementsByCurrency(expectedRows)
    );
    const expectedMarginInterest = expectedRows
      .filter(candidate =>
        candidate.quality === 'verified' && candidate.category === 'margin_interest' &&
        candidate.currency === 'USD' && candidate.amount !== null &&
        candidate.timestamp !== null &&
        (candidate.debtOnly
          ? candidate.signedDebt !== null && candidate.signedDebt !== undefined
          : candidate.signedCash !== null)
      )
      .reduce((sum, candidate) => sum + (candidate.debtOnly ? candidate.amount! : -candidate.signedCash!), 0);
    expect(result.summary.marginInterest).toBe(expectedMarginInterest);
  });
});