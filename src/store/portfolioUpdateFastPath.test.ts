import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortfolioStore } from './portfolioStore';
import * as portfolioStateNormalization from './portfolioStateNormalization';
import * as portfolioUpdateFastPath from './portfolioUpdateFastPath';
import type { PositionRecord } from '../types/portfolio';

const values = new Map<string, string>();
const storage = {
  getItem: vi.fn((key: string) => values.get(key) ?? null),
  setItem: vi.fn((key: string, value: string) => { values.set(key, String(value)); }),
  removeItem: vi.fn((key: string) => { values.delete(key); })
};

beforeEach(() => {
  values.clear();
  vi.clearAllMocks();
  vi.stubGlobal('localStorage', storage);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createStoreWithPosition(): PortfolioStore {
  const store = new PortfolioStore();
  const position: PositionRecord = {
    ticker: 'AAPL',
    shares: 2,
    currentPrice: 100,
    pt: 125,
    commBuy: 1,
    tranches: [{ qty: 2, price: 80, date: '2026-01-05' }]
  };
  expect(store.setState({
    positions: { AAPL: position },
    cashCushion: { freeCash: 50, holdings: [] }
  }, false)).toBe(true);
  return store;
}

describe('PortfolioStore volatile update fast path', () => {
  it('applies quote-only ticks without full normalization or synchronous storage reads', () => {
    const store = createStoreWithPosition();
    storage.getItem.mockClear();
    const normalize = vi.spyOn(portfolioStateNormalization, 'normalizePortfolioState');
    const previousEvents = store.getState().transactionEvents;

    expect(store.updateLiveQuote('AAPL', {
      price: 110,
      quoteSource: 'Yahoo',
      quoteUpdatedAt: 1_800_000_000_000,
      requestStartedAt: 1_799_999_999_000,
      requestSequence: 12
    })).toBe(true);

    const current = store.getState();
    expect(current.positions.AAPL).toMatchObject({
      shares: 2,
      currentPrice: 110,
      pt: 125,
      commBuy: 1,
      tranches: [{ qty: 2, price: 80 }]
    });
    expect(current.holdings.find(holding => holding.ticker === 'AAPL')?.currentPrice).toBe(110);
    expect(current.holdings.find(holding => holding.ticker === 'AAPL')?.tranches[0].entryPrice).toBe(80);
    expect(current.transactionEvents).toBe(previousEvents);
    expect(normalize).not.toHaveBeenCalled();
    expect(storage.getItem).not.toHaveBeenCalled();
  });

  it('uses the fast path for a display-only derived selection', () => {
    const store = createStoreWithPosition();
    const previous = store.getState();
    const originalFastPath = portfolioUpdateFastPath.canUsePortfolioUpdateFastPath;
    vi.spyOn(portfolioUpdateFastPath, 'canUsePortfolioUpdateFastPath').mockImplementation((before, after, source) => {
      const result = originalFastPath(before, after, source);
      if (source === 'derived' && !result) {
        const ignored = new Set(['activeView', 'selectedTicker', 'performanceValuations', 'portfolioEquity', 'portfolioEquityUpdatedAt']);
        const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
        const changed = [...keys].filter(key => !ignored.has(key) &&
          (!Object.prototype.hasOwnProperty.call(before, key) ||
            !Object.prototype.hasOwnProperty.call(after, key) ||
            !Object.is((before as unknown as Record<string, unknown>)[key], (after as unknown as Record<string, unknown>)[key])));
        throw new Error(`Derived fast path rejected candidate; changed top-level fields: ${changed.join(', ') || 'unknown'}`);
      }
      return result;
    });
    const normalize = vi.spyOn(portfolioStateNormalization, 'normalizePortfolioState');

    expect(store.setDerivedState({ selectedTicker: 'AAPL' }, false)).toBe(true);

    expect(store.getState().selectedTicker).toBe('AAPL');
    expect(store.getState().positions).toBe(previous.positions);
    expect(store.getState().balance).toBe(previous.balance);
    expect(store.getState().transactionEvents).toBe(previous.transactionEvents);
    expect(normalize).not.toHaveBeenCalled();
  });

  it('falls back to full normalization when a derived update changes an accounting-bearing field', () => {
    const store = createStoreWithPosition();
    const normalize = vi.spyOn(portfolioStateNormalization, 'normalizePortfolioState');

    expect(store.setState({ balance: -250 }, false, 'derived')).toBe(true);

    expect(store.getState().balance).toBe(-250);
    expect(normalize).toHaveBeenCalledTimes(1);
  });
});
