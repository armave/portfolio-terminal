import { describe, expect, it } from 'vitest';
import { createBlankPortfolioState } from '../portfolioDefaults';
import {
  prepareLiveQuoteCommand,
  reduceLiveQuoteCommand,
  reduceDerivedCacheUpdate,
  reducePortfolioSnapshotPatch
} from './marketAndDerivedCommands';

describe('market and derived command reducers', () => {
  it('merges broker snapshots without replacing unrelated app-owned lots', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.positions.AAPL = {
      ticker: 'AAPL',
      shares: 2,
      currentPrice: 100,
      pt: 120,
      commBuy: 1,
      tranches: [{ qty: 2, price: 90, date: '2026-01-02' }]
    };
    const brokerAccountInfo = {
      loaded: true,
      balances: [{ currency: 'USD', amount: 500, forecastIn: null, forecastOut: null, t2In: null, t2Out: null }],
      positions: [],
      receivedAt: 1_800_000_100_000
    };
    const next = reducePortfolioSnapshotPatch(state, { brokerAccountInfo });

    expect(next.brokerAccountInfo).toEqual(brokerAccountInfo);
    expect(next.positions).toBe(state.positions);
    expect(next.positions.AAPL.tranches).toBe(state.positions.AAPL.tranches);
  });

  it('routes position and commission snapshot patches through the position reducer', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.positions.AAPL = {
      ticker: 'AAPL', shares: 2, currentPrice: 100, pt: 120, commBuy: 1, tranches: []
    };
    const patchedPositions = {
      ...state.positions,
      AAPL: { ...state.positions.AAPL, commBuy: 3 }
    };
    const next = reducePortfolioSnapshotPatch(state, { positions: patchedPositions });
    expect(next.positions.AAPL.commBuy).toBe(3);
    expect(state.positions.AAPL.commBuy).toBe(1);
  });

  it('updates derived cache fields without mutating the canonical state', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    const valuations = [{
      timestamp: 1_800_000_000_000,
      equity: 1_000,
      currency: 'USD',
      quality: 'current' as const,
      source: 'broker' as const,
      cashflowHistoryComplete: true,
      items: [],
      pricedHoldings: 0,
      unpricedHoldings: 0,
      provider: 'TradeNet',
      brokerObservedAt: 1_800_000_000_000,
      brokerReceivedAt: 1_800_000_000_000
    }];
    const next = reduceDerivedCacheUpdate(state, { performanceValuations: valuations });

    expect(next.performanceValuations).toEqual(valuations);
    expect(next.positions).toBe(state.positions);
    expect(state.performanceValuations).toEqual([]);
  });

  it('delegates live quote acceptance and preserves request metadata semantics', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.positions.AAPL = {
      ticker: 'AAPL',
      shares: 1,
      currentPrice: 100,
      pt: 120,
      commBuy: 0,
      tranches: []
    };
    const result = prepareLiveQuoteCommand(state, {
      ticker: 'AAPL',
      quote: { price: 105, quoteSource: 'unit-test' },
      receivedAt: 1_800_000_100_000
    });

    expect(result.accepted).toBe(true);
    expect(result.state.positions.AAPL.currentPrice).toBe(105);
    expect(reduceLiveQuoteCommand(state, {
      ticker: 'AAPL', quote: { price: 105, quoteSource: 'unit-test' }, receivedAt: 1_800_000_100_000
    })).toEqual(result.state);
    expect(state.positions.AAPL.currentPrice).toBe(100);
  });
});
