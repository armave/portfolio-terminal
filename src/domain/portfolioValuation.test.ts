import { describe, expect, it } from 'vitest';
import {
  calculatePortfolioValuation,
  getPortfolioValuationReliability,
  isBrokerAccountBalanceProvisional,
  getPositiveMarketPrice
} from './portfolioValuation';

describe('getPositiveMarketPrice', () => {
  it('uses the first finite positive price and falls back past zero or invalid values', () => {
    expect(getPositiveMarketPrice(125, 100)).toBe(125);
    expect(getPositiveMarketPrice(0, 100)).toBe(100);
    expect(getPositiveMarketPrice('invalid', '100')).toBe(100);
    expect(getPositiveMarketPrice(null, undefined, 75)).toBe(75);
    expect(getPositiveMarketPrice(-1, Number.NaN, 0)).toBeNull();
    expect(getPositiveMarketPrice(true, '   ', [], {})).toBeNull();
  });
});

describe('calculatePortfolioValuation', () => {
  it('calculates cash and total equity separately using current extended-hours prices', () => {
    const result = calculatePortfolioValuation({
      signedAccountBalance: -1200,
      freeCash: 250,
      marginPositions: [{ shares: 10, currentPrice: 105 }],
      cashHoldings: [{ shares: 2, currentPrice: 55, price: 50 }]
    });

    expect(result).toEqual({
      accountBalanceAvailable: true,
      freeCashAvailable: true,
      cashBalance: 250,
      marginDebt: 1200,
      marginHoldingsValue: 1050,
      cashHoldingsValue: 110,
      totalHoldingsValue: 1160,
      equity: 210,
      pricedHoldings: 2,
      unpricedHoldings: 0
    });
  });

  it('uses positive account cash and fallback cash-holding prices without treating cash as debt', () => {
    const result = calculatePortfolioValuation({
      signedAccountBalance: 500,
      freeCash: 100,
      marginPositions: [{ shares: 2, currentPrice: 10 }],
      cashHoldings: [{ shares: 3, price: 20 }]
    });

    expect(result.cashBalance).toBe(600);
    expect(result.marginDebt).toBe(0);
    expect(result.equity).toBe(680);
  });

  it('does not invent values for missing or invalid prices and reports unpriced holdings', () => {
    const result = calculatePortfolioValuation({
      signedAccountBalance: -50,
      freeCash: 20,
      marginPositions: [{ shares: 3, currentPrice: Number.NaN }],
      cashHoldings: [{ shares: 2, currentPrice: 0, price: -1 }]
    });

    expect(result.equity).toBe(-30);
    expect(result.pricedHoldings).toBe(0);
    expect(result.unpricedHoldings).toBe(2);
  });

  it('ignores malformed cash and non-positive quantities safely', () => {
    const result = calculatePortfolioValuation({
      signedAccountBalance: Number.NaN,
      freeCash: 'invalid',
      marginPositions: [{ shares: -3, currentPrice: 20 }, { shares: 2, currentPrice: 0 }],
      cashHoldings: []
    });

    expect(result.accountBalanceAvailable).toBe(false);
    expect(result.cashBalance).toBe(0);
    expect(result.marginDebt).toBe(0);
    expect(result.equity).toBe(0);
    expect(result.unpricedHoldings).toBe(1);
  });

  it.each([null, '', '   ', 'N/A', true, Number.NaN, Number.POSITIVE_INFINITY, -1])(
    'marks explicitly invalid free cash %j unavailable instead of treating it as cash',
    (freeCash) => {
      const result = calculatePortfolioValuation({
        signedAccountBalance: 100,
        freeCash,
        marginPositions: [],
        cashHoldings: []
      });
      expect(result.freeCashAvailable).toBe(false);
      expect(getPortfolioValuationReliability({
        accountBalanceAvailable: result.accountBalanceAvailable,
        freeCashAvailable: result.freeCashAvailable,
        unpricedHoldings: result.unpricedHoldings,
        staleQuotes: 0,
        delayedQuotes: 0,
        unknownQuotes: 0,
        unavailableQuotes: 0
      })).toBe('incomplete');
    }
  );

  it('keeps an omitted legacy free-cash field distinct from an explicitly malformed value', () => {
    expect(calculatePortfolioValuation({ signedAccountBalance: 10 }).freeCashAvailable).toBe(true);
    expect(calculatePortfolioValuation({ signedAccountBalance: 10, freeCash: '0' }).freeCashAvailable).toBe(true);
    expect(calculatePortfolioValuation({ signedAccountBalance: 10, freeCash: null }).freeCashAvailable).toBe(false);
  });

  it('marks a missing account balance unavailable while retaining a finite calculation fallback', () => {
    const result = calculatePortfolioValuation({
      signedAccountBalance: undefined,
      freeCash: 100,
      marginPositions: [],
      cashHoldings: []
    });

    expect(result.accountBalanceAvailable).toBe(false);
    expect(result.cashBalance).toBe(100);
    expect(result.equity).toBe(100);
  });

  it('does not coerce booleans or blank strings into balances, prices, or share quantities', () => {
    const result = calculatePortfolioValuation({
      signedAccountBalance: true,
      freeCash: '   ',
      marginPositions: [{ shares: true, currentPrice: true }, { shares: 1e308, currentPrice: 1e308 }],
      cashHoldings: [{ shares: 2, currentPrice: '   ', price: false }]
    });
    expect(result).toEqual({
      accountBalanceAvailable: false, freeCashAvailable: false, cashBalance: 0, marginDebt: 0,
      marginHoldingsValue: 0, cashHoldingsValue: 0, totalHoldingsValue: 0,
      equity: 0, pricedHoldings: 0, unpricedHoldings: 2
    });
  });
});

describe('getPortfolioValuationReliability', () => {
  const current = {
    accountBalanceAvailable: true,
    unpricedHoldings: 0,
    staleQuotes: 0,
    delayedQuotes: 0,
    unknownQuotes: 0,
    unavailableQuotes: 0
  };

  it('classifies verified current quotes as current', () => {
    expect(getPortfolioValuationReliability(current)).toBe('current');
  });

  it('classifies missing, stale and unavailable broker snapshots as provisional', () => {
    expect(isBrokerAccountBalanceProvisional({ hasCurrentUsdBalance: false })).toBe(true);
    expect(isBrokerAccountBalanceProvisional({
      loaded: true, status: 'unavailable', quality: 'complete', hasCurrentUsdBalance: true
    })).toBe(true);
    expect(isBrokerAccountBalanceProvisional({
      loaded: true, status: 'current', quality: 'partial', hasCurrentUsdBalance: true
    })).toBe(true);
    expect(isBrokerAccountBalanceProvisional({
      loaded: true, status: 'current', quality: 'complete', hasCurrentUsdBalance: true
    })).toBe(false);
    expect(isBrokerAccountBalanceProvisional({
      loaded: true, status: 'current', quality: 'empty', hasCurrentUsdBalance: true
    })).toBe(true);
    expect(isBrokerAccountBalanceProvisional({
      loaded: true, hasCurrentUsdBalance: true
    })).toBe(true);
    expect(isBrokerAccountBalanceProvisional({
      loaded: true, status: 'current', hasCurrentUsdBalance: true
    })).toBe(true);
  });

  it('classifies a retained stale broker balance as provisional', () => {
    expect(getPortfolioValuationReliability({ ...current, accountBalanceStale: true })).toBe('provisional');
  });

  it.each([
    ['stale', { staleQuotes: 1 }],
    ['delayed', { delayedQuotes: 1 }],
    ['unknown timestamp', { unknownQuotes: 1 }],
    ['unavailable quote', { unavailableQuotes: 1 }]
  ])('classifies %s observations as provisional', (_label, override) => {
    expect(getPortfolioValuationReliability({ ...current, ...override })).toBe('provisional');
  });

  it('classifies missing balances or unpriced holdings as incomplete', () => {
    expect(getPortfolioValuationReliability({ ...current, accountBalanceAvailable: false })).toBe('incomplete');
    expect(getPortfolioValuationReliability({ ...current, freeCashAvailable: false })).toBe('incomplete');
    expect(getPortfolioValuationReliability({ ...current, unpricedHoldings: 1, staleQuotes: 1 })).toBe('incomplete');
  });
});
