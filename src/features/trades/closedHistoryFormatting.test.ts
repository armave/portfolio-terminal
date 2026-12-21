import { describe, expect, it } from 'vitest';
import { formatClosedTradeMoney, formatClosedTradePrice, formatClosedTradeQuantity, formatClosedTradeTimestamp, getClosedTradeDate, getClosedTradeDurationDays } from './closedHistoryFormatting';
import type { ClosedHistoryTradeLike } from './closedHistoryRows';

describe('closed history formatting', () => {
  it('preserves unavailable display states instead of inventing numeric values', () => {
    expect(formatClosedTradePrice(null, 'USD')).toBe('—');
    expect(formatClosedTradePrice(false, 'USD')).toBe('—');
    expect(formatClosedTradePrice(0, 'USD')).toBe('—');
    expect(formatClosedTradeQuantity(null)).toBe('—');
    expect(formatClosedTradeMoney(null, 'USD')).toBe('—');
    expect(formatClosedTradeTimestamp(null)).toBe('—');
  });

  it('retains date and duration parsing for closed-trade records', () => {
    const trade = { exitDate: '2026-12-10T12:00:00Z', buyDate: '2026-12-09T12:00:00Z', sellDate: '2026-12-10T12:00:00Z' } as ClosedHistoryTradeLike;
    expect(getClosedTradeDate(trade)).toBeInstanceOf(Date);
    expect(getClosedTradeDurationDays(trade)).toBe(1);
  });
});