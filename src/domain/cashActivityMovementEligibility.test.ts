import { describe, expect, it } from 'vitest';
import { resolveCashActivityMovementEligibility } from './cashActivityCurrencySummary';

describe('Cash Activity movement eligibility', () => {
  it('retains genuine zero movements and normalizes valid currency codes', () => {
    expect(resolveCashActivityMovementEligibility({
      currency: ' usd ', quality: 'verified', amount: 0, timestamp: 0, signedCash: 0
    })).toEqual({ eligible: true, currency: 'USD', reasons: [] });
  });

  it('returns every fail-closed reason without coercing unavailable fields to zero', () => {
    expect(resolveCashActivityMovementEligibility({
      currency: '', quality: 'provisional', amount: null, timestamp: null, signedCash: null, debtOnly: true
    }).reasons).toEqual([
      'not-verified', 'debt-only', 'currency-unavailable',
      'amount-unavailable', 'date-unavailable', 'cash-direction-unavailable'
    ]);
  });

  it('rejects malformed numeric evidence and non-currency identifiers', () => {
    const result = resolveCashActivityMovementEligibility({
      currency: 'US', quality: 'verified',
      amount: Number.NaN, timestamp: Number.POSITIVE_INFINITY, signedCash: Number.NaN
    });
    expect(result.eligible).toBe(false);
    expect(result.reasons).toEqual([
      'currency-unavailable', 'amount-unavailable', 'date-unavailable', 'cash-direction-unavailable'
    ]);
  });
});
