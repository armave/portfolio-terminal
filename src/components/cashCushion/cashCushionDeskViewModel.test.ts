import { describe, expect, it } from 'vitest';
import type { CashHoldingLike } from '../../features/cashCushion';
import {
  buildCashCushionHoldingTableRows,
  getCashCushionPositionIntegrityMessage
} from './cashCushionDeskViewModel';

describe('Cash Cushion desk view-model helpers', () => {
  it('derives quote-backed market value, P/L and daily movement for visible rows', () => {
    const holding = {
      ticker: 'AAPL',
      shares: 2,
      currentPrice: 100,
      price: 100,
      averagePrice: 80,
      quoteDetails: {
        currency: 'USD',
        change: 1,
        changePercent: 1
      }
    } as CashHoldingLike;

    const rows = buildCashCushionHoldingTableRows({
      visibleDisplayTableRows: [
        { type: 'group', key: 'group-guest-a', label: 'Guest A' },
        { type: 'holding', key: 'holding-guest-a-AAPL', holding }
      ],
      stocksTotal: 200,
      unpricedHoldingCount: 0,
      guestAnalystTargets: {},
      activeTranches: [],
      activeTrancheTypes: {},
      activeTrancheMixes: {},
      refreshIntervalMs: 60_000
    });

    expect(rows[0]).toEqual({ type: 'group', key: 'group-guest-a', label: 'Guest A' });
    const holdingRow = rows[1];
    expect(holdingRow.type).toBe('holding');
    if (holdingRow.type !== 'holding') throw new Error('Expected a holding row.');
    expect(holdingRow.metrics).toMatchObject({
      shares: 2,
      marketValue: 200,
      unrealizedPnl: 40,
      unrealizedPnlPercent: 25,
      allocation: 100
    });
    expect(holdingRow.dailyPnl).toBe(2);
    expect(holdingRow.direction).toBe('bullish');
    expect(holdingRow.badgeText).toBe('1.00%');
  });

  it('keeps unavailable market metrics null when a holding has no usable quote', () => {
    const holding = {
      ticker: 'TSLA',
      shares: 3,
      currentPrice: null,
      price: undefined,
      averagePrice: 100
    } as unknown as CashHoldingLike;
    const rows = buildCashCushionHoldingTableRows({
      visibleDisplayTableRows: [{ type: 'holding', key: 'holding-guest-TSLA', holding }],
      stocksTotal: 0,
      unpricedHoldingCount: 1,
      guestAnalystTargets: {},
      activeTranches: [],
      activeTrancheTypes: {},
      activeTrancheMixes: {},
      refreshIntervalMs: 60_000
    });
    const holdingRow = rows[0];
    expect(holdingRow.type).toBe('holding');
    if (holdingRow.type !== 'holding') throw new Error('Expected a holding row.');
    expect(holdingRow.metrics.marketValue).toBeNull();
    expect(holdingRow.metrics.unrealizedPnl).toBeNull();
    expect(holdingRow.metrics.allocation).toBeNull();
    expect(holdingRow.dailyPnl).toBeNull();
    expect(holdingRow.hasDailyPnl).toBe(false);
  });

  it('maps known broker integrity codes and keeps an explicit fallback', () => {
    expect(getCashCushionPositionIntegrityMessage('short_execution_unsupported'))
      .toBe('A sell-short execution was detected; short positions are not yet supported.');
    expect(getCashCushionPositionIntegrityMessage('unknown_execution_side'))
      .toBe('An execution has an unknown side; its position effect cannot be safely classified.');
    expect(getCashCushionPositionIntegrityMessage('new_unrecognized_code'))
      .toBe('Some broker position data could not be classified safely.');
  });
});
