import { describe, expect, it } from 'vitest';
import { summarizeVerifiedCashMovementsByCurrency } from './cashActivityCurrencySummary';

describe('verified Cash Activity native-currency summaries', () => {
  it('groups eligible movements by currency and never nets unlike currencies', () => {
    const result = summarizeVerifiedCashMovementsByCurrency([
      { currency: 'EUR', quality: 'verified', amount: 100, timestamp: 10, signedCash: 100 },
      { currency: 'eur', quality: 'verified', amount: 25, timestamp: 20, signedCash: -25 },
      { currency: 'RUB', quality: 'verified', amount: 2000, timestamp: 30, signedCash: -2000 },
      { currency: 'USD', quality: 'verified', amount: 40, timestamp: 40, signedCash: 40 }
    ]);

    expect(result).toEqual([
      { currency: 'EUR', inflows: 100, outflows: 25, netMovement: 75, count: 2 },
      { currency: 'RUB', inflows: 0, outflows: 2000, netMovement: -2000, count: 1 },
      { currency: 'USD', inflows: 40, outflows: 0, netMovement: 40, count: 1 }
    ]);
  });

  it('excludes provisional, unclassified, debt-only, malformed and incomplete rows', () => {
    const result = summarizeVerifiedCashMovementsByCurrency([
      { currency: 'EUR', quality: 'provisional', amount: 50, timestamp: 1, signedCash: 50 },
      { currency: 'EUR', quality: 'unclassified', amount: 50, timestamp: 1, signedCash: 50 },
      { currency: 'EUR', quality: 'verified', amount: 50, timestamp: 1, signedCash: 50, debtOnly: true },
      { currency: 'EUR', quality: 'verified', amount: null, timestamp: 1, signedCash: 50 },
      { currency: 'EUR', quality: 'verified', amount: 50, timestamp: null, signedCash: 50 },
      { currency: 'EUR', quality: 'verified', amount: 50, timestamp: 1, signedCash: null },
      { currency: 'EU', quality: 'verified', amount: 50, timestamp: 1, signedCash: 50 },
      { currency: 'EUR', quality: 'verified', amount: Number.NaN, timestamp: 1, signedCash: 50 },
      { currency: 'EUR', quality: 'verified', amount: 50, timestamp: 1, signedCash: Number.POSITIVE_INFINITY }
    ]);

    expect(result).toEqual([]);
  });

  it('retains a genuine zero movement as evidence rather than treating it as missing', () => {
    expect(summarizeVerifiedCashMovementsByCurrency([
      { currency: 'GBP', quality: 'verified', amount: 0, timestamp: 0, signedCash: 0 }
    ])).toEqual([
      { currency: 'GBP', inflows: 0, outflows: 0, netMovement: 0, count: 1 }
    ]);
  });

  it('localizes the new native-currency summary labels in Russian', async () => {
    const { translateText } = await import('../services/i18n');
    const labels = [
      'Verified movements in other currencies',
      'Amounts remain in native currency; no FX conversion or cross-currency netting is applied.',
      'Inflows',
      'Outflows',
      'Net movement',
      'verified movements'
    ];
    for (const label of labels) {
      expect(translateText(label, 'ru'), label).not.toBe(label);
    }
  });
});
