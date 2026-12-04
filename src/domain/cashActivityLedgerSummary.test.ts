import { describe, expect, it } from 'vitest';
import {
  filterAndSummarizeCashActivityRows,
  type CashActivityLedgerSummaryRow
} from './cashActivityLedgerSummary';

type Row = CashActivityLedgerSummaryRow;

function row(overrides: Partial<Row> & Pick<Row, 'id'>): Row {
  return {
    id: overrides.id,
    timestamp: 1_800_000_000_000,
    category: 'deposit',
    amount: 100,
    currency: 'USD',
    signedCash: 100,
    source: 'TradeNet',
    quality: 'verified',
    searchText: 'deposit broker verified',
    ...overrides
  };
}

describe('Cash Activity single-pass filtering and summaries', () => {
  it('preserves verified USD, debt-only interest, and native-currency summary contracts', () => {
    const rows = [
      row({ id: 'usd-in', signedCash: 100 }),
      row({ id: 'usd-out', category: 'withdrawal', amount: 40, signedCash: -40 }),
      row({ id: 'margin-cash', category: 'margin_interest', amount: 5, signedCash: -5 }),
      row({
        id: 'margin-debt',
        category: 'margin_interest',
        amount: 2,
        signedCash: 0,
        signedDebt: 2,
        debtOnly: true
      }),
      row({ id: 'eur-in', currency: 'EUR', amount: 25, signedCash: 25 }),
      row({ id: 'eur-out', currency: 'EUR', amount: 10, signedCash: -10 }),
      row({ id: 'provisional', quality: 'provisional', currency: undefined, amount: null, timestamp: null, signedCash: null }),
      row({ id: 'reservation', category: 'order_reservation', quality: 'provisional', signedCash: null })
    ];

    const result = filterAndSummarizeCashActivityRows(rows, {
      search: '',
      categoryFilter: 'all',
      periodFilter: 'all',
      sourceFilter: 'all',
      qualityFilter: 'all',
      now: 1_800_000_000_000
    });

    expect(result.filteredRows).toHaveLength(8);
    expect(result.knownInflows).toBe(100);
    expect(result.knownOutflows).toBe(45);
    expect(result.hasVerifiedUsdCashActivity).toBe(true);
    expect(result.marginInterest).toBe(7);
    expect(result.verifiedCurrencySummaries).toEqual([
      { currency: 'EUR', inflows: 25, outflows: 10, netMovement: 15, count: 2 }
    ]);
    expect(result.excludedCount).toBe(2);
    expect(result.provisionalCount).toBe(2);
    expect(result.missingAmountCount).toBe(1);
    expect(result.missingDateCount).toBe(1);
    expect(result.missingCurrencyCount).toBe(1);
    expect(result.orderReservationCount).toBe(1);
    expect(result.otherCurrencyCount).toBe(2);
  });

  it('applies all filters before aggregating and searches the precomputed localized index', () => {
    const rows = [
      row({ id: 'eur-dividend', category: 'dividend', currency: 'EUR', signedCash: 12, searchText: 'dividend дивиденд eur tradenet verified' }),
      row({ id: 'usd-deposit', category: 'deposit', signedCash: 50, searchText: 'deposit usd tradenet verified' }),
      row({ id: 'app-dividend', category: 'dividend', source: 'App', currency: 'EUR', signedCash: 8, searchText: 'dividend дивиденд eur app verified' })
    ];

    const result = filterAndSummarizeCashActivityRows(rows, {
      search: 'дивиденд',
      categoryFilter: 'dividend',
      periodFilter: 'all',
      sourceFilter: 'TradeNet',
      qualityFilter: 'verified',
      now: 1_800_000_000_000
    });

    expect(result.filteredRows.map(item => item.id)).toEqual(['eur-dividend']);
    expect(result.verifiedCurrencySummaries).toEqual([
      { currency: 'EUR', inflows: 12, outflows: 0, netMovement: 12, count: 1 }
    ]);
    expect(result.knownInflows).toBe(0);
    expect(result.hasVerifiedUsdCashActivity).toBe(false);
  });

  it('retains zero-valued verified movements as evidence', () => {
    const result = filterAndSummarizeCashActivityRows([
      row({ id: 'zero', currency: 'GBP', amount: 0, signedCash: 0, timestamp: 0 })
    ], {
      search: '',
      categoryFilter: 'all',
      periodFilter: 'all',
      sourceFilter: 'all',
      qualityFilter: 'all',
      now: 1_800_000_000_000
    });

    expect(result.verifiedCurrencySummaries).toEqual([
      { currency: 'GBP', inflows: 0, outflows: 0, netMovement: 0, count: 1 }
    ]);
  });
  it('preserves date-only period boundaries while retaining timestamp precision for timed rows', () => {
    const now = Date.UTC(2027, 0, 15, 12);
    const rows = [
      row({ id: 'date-only-start', timestamp: Date.UTC(2026, 11, 16), dateOnly: true }),
      row({ id: 'timed-before-cutoff', timestamp: Date.UTC(2026, 11, 16, 11) }),
      row({ id: 'timed-after-cutoff', timestamp: Date.UTC(2026, 11, 16, 13) })
    ];

    const result = filterAndSummarizeCashActivityRows(rows, {
      search: '',
      categoryFilter: 'all',
      periodFilter: '30',
      sourceFilter: 'all',
      qualityFilter: 'all',
      now
    });

    expect(result.filteredRows.map(item => item.id)).toEqual([
      'date-only-start',
      'timed-after-cutoff'
    ]);
  });

});
