import { describe, expect, it } from 'vitest';
import type { PortfolioState } from '../types/portfolio';
import {
  getCloudErrorMessage,
  isRecord,
  prepareCloudStateSnapshot
} from './cloudWorkspaceSyncHelpers';

describe('cloud workspace payload helpers', () => {
  it('retains shared sync primitive exports for compatibility', () => {
    expect(isRecord({ value: 1 })).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(getCloudErrorMessage(new Error('sync error'))).toBe('sync error');
    expect(getCloudErrorMessage({ message: 'remote error' })).toBe('remote error');
  });

  it('removes device-only and independently revisioned payloads while retaining approved closed-trade fields', () => {
    const snapshot = prepareCloudStateSnapshot({
      gatewaySecret: 'gateway-secret',
      apiKeys: { finnhub: 'provider-secret' },
      marginBalance: 10,
      brokerExecutedTrades: [{ id: 'history-only' }],
      cashflows: [{ id: 'cashflow-only' }],
      closedHistory: [{ id: 'legacy-history-only' }],
      closedTrades: [{
        id: 'closed-1',
        transactionEventId: 'sale-event-42',
        ticker: 'AAPL',
        shares: 2,
        avgBuyPrice: 100,
        sellPrice: 120,
        grossProfit: 40,
        netProfit: 38.8,
        raw: { providerPayload: 'must-not-sync' }
      }]
    });

    expect(snapshot).not.toHaveProperty('gatewaySecret');
    expect(snapshot).not.toHaveProperty('apiKeys');
    expect(snapshot).not.toHaveProperty('marginBalance');
    expect(snapshot).not.toHaveProperty('brokerExecutedTrades');
    expect(snapshot).not.toHaveProperty('cashflows');
    expect(snapshot).not.toHaveProperty('closedHistory');
    expect(snapshot).not.toHaveProperty('brokerNetAssetsHistory');
    expect(snapshot).not.toHaveProperty('performanceValuations');
    expect(snapshot).not.toHaveProperty('portfolioEquity');
    expect(snapshot).not.toHaveProperty('portfolioEquityUpdatedAt');
    expect(snapshot.closedTrades).toEqual([expect.objectContaining({
      id: 'closed-1',
      transactionEventId: 'sale-event-42',
      ticker: 'AAPL',
      shares: 2,
      grossProfit: 40,
      netProfit: 38.8
    })]);
    expect((snapshot.closedTrades as Array<Record<string, unknown>>)[0]).not.toHaveProperty('raw');
  });

  it('excludes cache-only valuation and quote metadata from encrypted cloud snapshots', () => {
    const source = {
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 2,
          currentPrice: 190,
          pt: 210,
          commBuy: 0,
          quoteDetails: { currency: 'USD' }
        }
      },
      cashCushion: {
        freeCash: 100,
        holdings: [{ ticker: 'MSFT', shares: 1, averagePrice: 90, price: 120, currentPrice: 120 }]
      },
      holdings: [{ ticker: 'AAPL', isMargin: false, tranches: [], currentPrice: 190, analystTarget: 220 }],
      brokerNetAssetsHistory: [],
      performanceValuations: [],
      portfolioEquity: 500,
      portfolioEquityUpdatedAt: 1_800_000_000_000
    } as unknown as PortfolioState;
    const snapshot = prepareCloudStateSnapshot(source);
    const positions = snapshot.positions as Record<string, Record<string, unknown>>;
    const cashHoldings = (snapshot.cashCushion as { holdings: Array<Record<string, unknown>> }).holdings;

    expect(snapshot).not.toHaveProperty('brokerNetAssetsHistory');
    expect(snapshot).not.toHaveProperty('performanceValuations');
    expect(snapshot).not.toHaveProperty('portfolioEquity');
    expect(snapshot).not.toHaveProperty('portfolioEquityUpdatedAt');
    expect(positions.AAPL).not.toHaveProperty('currentPrice');
    expect(positions.AAPL).not.toHaveProperty('quoteDetails');
    expect(cashHoldings[0]).not.toHaveProperty('currentPrice');
    expect(cashHoldings[0].averagePrice).toBe(90);
    expect((snapshot.holdings as Array<Record<string, unknown>>)[0].analystTarget).toBe(220);
    expect((snapshot.holdings as Array<Record<string, unknown>>)[0]).not.toHaveProperty('currentPrice');
    expect(source.positions?.AAPL.currentPrice).toBe(190);
  });
});
