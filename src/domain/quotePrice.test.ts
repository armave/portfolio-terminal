import { describe, expect, it } from 'vitest';
import { getUsableMarketPrice } from './quotePrice';

describe('getUsableMarketPrice', () => {
  it('keeps missing, invalid, zero and negative quotes unavailable', () => {
    for (const value of [null, undefined, '', 'not-a-price', 0, -1, false, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(getUsableMarketPrice(value), String(value)).toBeNull();
    }
  });

  it('accepts finite positive numeric strings and numbers without rounding', () => {
    expect(getUsableMarketPrice('12.3456')).toBe(12.3456);
    expect(getUsableMarketPrice(0.0001)).toBe(0.0001);
  });
});