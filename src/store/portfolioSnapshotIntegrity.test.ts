import { describe, expect, it } from 'vitest';
import {
  hasValidPortfolioImportShape,
  isPerformanceValuationSnapshot,
  isRecord
} from './portfolioSnapshotIntegrity';

describe('portfolio snapshot integrity guards', () => {
  it('accepts sparse legacy patches and well-formed canonical snapshots', () => {
    expect(hasValidPortfolioImportShape({})).toBe(true);
    expect(hasValidPortfolioImportShape({
      balance: -125,
      positions: {},
      closedTrades: [],
      cashCushion: { freeCash: 0, holdings: [] },
      transactionEvents: []
    })).toBe(true);
  });

  it('rejects malformed financial values and collection containers before replacement', () => {
    expect(hasValidPortfolioImportShape({ balance: 'N/A' })).toBe(false);
    expect(hasValidPortfolioImportShape({ cashCushion: { freeCash: -1, holdings: [] } })).toBe(false);
    expect(hasValidPortfolioImportShape({ positions: [] })).toBe(false);
    expect(hasValidPortfolioImportShape({ closedTrades: {} })).toBe(false);
    expect(hasValidPortfolioImportShape({ transactionEvents: {} })).toBe(false);
    expect(hasValidPortfolioImportShape({ brokerAccountInfo: { balances: [], positions: {} } })).toBe(false);
    expect(hasValidPortfolioImportShape({ guestPortfolioSnapshot: {} })).toBe(false);
  });

  it('validates persisted performance rows without normalizing incomplete rows', () => {
    const valid = {
      timestamp: 1_800_000_000_000,
      equity: 125,
      currency: 'USD',
      quality: 'current',
      cashflowHistoryComplete: true,
      items: [{ key: 'cash', value: 125 }]
    };
    expect(isPerformanceValuationSnapshot(valid)).toBe(true);
    expect(isPerformanceValuationSnapshot({ ...valid, items: [] })).toBe(false);
    expect(isPerformanceValuationSnapshot({ ...valid, currency: 'US' })).toBe(false);
    expect(isPerformanceValuationSnapshot({ ...valid, quality: 'unknown' })).toBe(false);
  });

  it('rejects array and null values at record guards', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
  });
});
