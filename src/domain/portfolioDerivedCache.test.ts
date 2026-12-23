import { describe, expect, it } from 'vitest';
import type { PortfolioState } from '../types/portfolio';
import {
  applyPortfolioDerivedCache,
  extractPortfolioDerivedCache,
  parsePortfolioDerivedCache,
  stripPortfolioDerivedCacheFields
} from './portfolioDerivedCache';

function createState(): Partial<PortfolioState> {
  return {
    positions: {
      AAPL: {
        ticker: 'AAPL',
        shares: 2,
        currentPrice: 190,
        pt: 210,
        commBuy: 0,
        quoteSource: 'Freedom TradeNet',
        quoteUpdatedAt: 1_800_000_000_000,
        quoteDetails: { currency: 'USD', sourceTimestamp: 1_800_000_000_000 }
      }
    },
    cashCushion: {
      freeCash: 100,
      holdings: [{
        ticker: 'MSFT',
        shares: 1,
        averagePrice: 90,
        price: 120,
        currentPrice: 120,
        quoteSource: 'Yahoo'
      }]
    },
    cashStocks: [{ ticker: 'MSFT', shares: 1, currentPrice: 120, quoteSource: 'Yahoo' }],
    holdings: [{ ticker: 'AAPL', isMargin: true, tranches: [], currentPrice: 190, analystTarget: 220 }],
    brokerNetAssetsHistory: [{
      reportDate: '2026-12-22',
      timestamp: Date.UTC(2026, 11, 22),
      netAssets: 12345,
      currency: 'USD',
      source: 'tradenet-broker-report',
      reportType: 'account_at_end',
      timePeriod: '23:59:59',
      receivedAt: Date.UTC(2026, 11, 23)
    }],
    performanceValuations: [{
      timestamp: Date.UTC(2026, 11, 22),
      equity: 12345,
      currency: 'USD',
      quality: 'current',
      source: 'broker',
      cashflowHistoryComplete: true,
      items: [],
      pricedHoldings: 0,
      unpricedHoldings: 0,
      provider: 'freedom-tradenet',
      brokerObservedAt: Date.UTC(2026, 11, 22),
      brokerReceivedAt: Date.UTC(2026, 11, 23)
    }],
    portfolioEquity: 12345,
    portfolioEquityUpdatedAt: Date.UTC(2026, 11, 23)
  };
}

describe('portfolio derived cache', () => {
  it('extracts and strips cache-only data without mutating the portfolio ledger', () => {
    const state = createState();
    const extracted = extractPortfolioDerivedCache(state, 1_800_000_000_000);
    const stripped = stripPortfolioDerivedCacheFields(state);
    expect(stripped).not.toHaveProperty('brokerNetAssetsHistory');
    expect(stripped).not.toHaveProperty('performanceValuations');
    expect(stripped).not.toHaveProperty('portfolioEquity');
    expect((stripped.positions as PortfolioState['positions']).AAPL).not.toHaveProperty('currentPrice');
    expect((stripped.positions as PortfolioState['positions']).AAPL).not.toHaveProperty('quoteDetails');
    expect((stripped.cashCushion as PortfolioState['cashCushion']).holdings[0]).not.toHaveProperty('currentPrice');
    expect((stripped.cashCushion as PortfolioState['cashCushion']).holdings[0].averagePrice).toBe(90);
    expect((stripped.holdings as PortfolioState['holdings'])[0].analystTarget).toBe(220);
    expect((state.positions as PortfolioState['positions']).AAPL.currentPrice).toBe(190);
    expect(extracted.positions.AAPL.currentPrice).toBe(190);
    expect(extracted.brokerNetAssetsHistory?.[0].netAssets).toBe(12345);
  });

  it('restores current sidecar values over compact snapshots and preserves legacy embedded values when newer', () => {
    const state = createState();
    const cache = parsePortfolioDerivedCache(extractPortfolioDerivedCache(state, 2_000));
    expect(cache).not.toBeNull();

    const compact = stripPortfolioDerivedCacheFields(state);
    const restored = applyPortfolioDerivedCache(compact, cache as NonNullable<typeof cache>, {
      lastUpdated: 1_900
    });
    expect((restored.positions as PortfolioState['positions']).AAPL.currentPrice).toBe(190);
    expect(restored.portfolioEquity).toBe(12345);
    expect(restored.brokerNetAssetsHistory).toHaveLength(1);

    const newerInline = {
      ...state,
      positions: {
        ...state.positions,
        AAPL: { ...state.positions?.AAPL, currentPrice: 195 }
      },
      portfolioEquity: 12400,
      lastUpdated: 2_100
    };
    const legacyNewer = applyPortfolioDerivedCache(newerInline, cache as NonNullable<typeof cache>, newerInline as Partial<PortfolioState>);
    expect((legacyNewer.positions as PortfolioState['positions']).AAPL.currentPrice).toBe(195);
    expect(legacyNewer.portfolioEquity).toBe(12400);
  });

  it('rejects malformed or unknown cache versions', () => {
    expect(parsePortfolioDerivedCache({ version: 2, updatedAt: 10 })).toBeNull();
    expect(parsePortfolioDerivedCache({ version: 1, updatedAt: 10, positions: {}, cashHoldings: [], cashStocks: [], legacyHoldings: [] })).toBeNull();
  });
});
