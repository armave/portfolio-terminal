import { describe, expect, it } from 'vitest';
import {
  buildPortfolioRiskSnapshot,
  createRiskStressShocks,
  selectRiskHistoryTargets,
  toRiskHistoricalSeries
} from './portfolioRiskSnapshot';
import { calculatePortfolioRiskSnapshot } from '../../domain/portfolioRisk';
import type { PortfolioState } from '../../types/portfolio';
import type { MarketHistoryResult } from '../../services/marketDataContracts';

const now = Date.UTC(2026, 11, 14, 12, 0, 0);

function makeState(overrides: Record<string, unknown> = {}): PortfolioState {
  return {
    positions: {
      AAPL: {
        ticker: 'AAPL',
        shares: 10,
        currentPrice: 100,
        pt: 120,
        commBuy: 0,
        quoteDetails: {
          currency: 'USD',
          exchange: 'NASDAQ',
          assetType: 'EQUITY',
          freshness: 'fresh',
          dataQuality: 'complete',
          sourceTimestamp: now - 60_000
        }
      }
    },
    cashCushion: { freeCash: 100, holdings: [] },
    balance: 200,
    brokerAccountInfo: {
      loaded: true,
      balances: [{ currency: 'USD', amount: 200, forecastIn: null, forecastOut: null, t2In: null, t2Out: null }],
      positions: [{ ticker: 'AAPL', currency: 'USD' }],
      status: 'current',
      provider: 'freedom-tradenet',
      quality: 'complete',
      snapshotQuality: 'complete',
      source: 'rest',
      observedAt: now - 60_000,
      receivedAt: now - 30_000
    },
    ...overrides
  } as unknown as PortfolioState;
}

describe('buildPortfolioRiskSnapshot', () => {
  it('adapts canonical positions and signed cash/debt without mutating portfolio state', () => {
    const state = makeState();
    const before = JSON.stringify(state);
    const built = buildPortfolioRiskSnapshot(state, now);
    expect(built.status).toBe('ready');
    if (built.status !== 'ready') return;
    expect(built.snapshot.positions).toMatchObject([
      { id: 'margin:AAPL', ticker: 'AAPL', quantity: 10, price: 100, currency: 'USD', freshness: 'fresh', observedAt: now - 60_000 }
    ]);
    expect(built.snapshot.capital[0]).toMatchObject({
      currency: 'USD', cash: 300, debt: 0, eligibleCollateral: null, eligibleCollateralSource: 'unknown'
    });
    const report = calculatePortfolioRiskSnapshot(built.snapshot);
    expect(report.status).toBe('available');
    if (report.status === 'unavailable') return;
    expect(report.value.portfolio.status).toBe('available');
    if (report.value.portfolio.status === 'unavailable') return;
    expect(report.value.portfolio.value).toMatchObject({
      currency: 'USD', longExposure: 1_000, grossExposure: 1_000, cash: 300, debt: 0, equity: 1_300
    });
    expect(JSON.stringify(state)).toBe(before);
  });

  it('uses the documented positive-price fallback for cash holdings when currentPrice is zero', () => {
    const state = makeState({
      cashCushion: {
        freeCash: 0,
        holdings: [{
          ticker: 'MSFT',
          shares: 2,
          currentPrice: 0,
          price: 50,
          quoteDetails: {
            currency: 'USD',
            exchange: 'NASDAQ',
            assetType: 'EQUITY',
            freshness: 'fresh',
            dataQuality: 'complete',
            sourceTimestamp: now - 60_000
          }
        }]
      }
    });
    const built = buildPortfolioRiskSnapshot(state, now);
    expect(built.status).toBe('ready');
    if (built.status !== 'ready') return;
    expect(built.snapshot.positions).toContainEqual(expect.objectContaining({
      id: 'cash:MSFT',
      ticker: 'MSFT',
      quantity: 2,
      price: 50
    }));
  });

  it('marks an old provider observation stale even when the client received it recently', () => {
    const state = makeState({
      positions: {
        AAPL: {
          ...makeState().positions.AAPL,
          quoteUpdatedAt: now,
          quoteDetails: {
            ...makeState().positions.AAPL.quoteDetails,
            freshness: 'fresh',
            sourceTimestamp: now - 10 * 60_000
          }
        }
      }
    });
    const built = buildPortfolioRiskSnapshot(state, now, 60_000);
    expect(built.status).toBe('ready');
    if (built.status !== 'ready') return;
    expect(built.snapshot.positions[0].freshness).toBe('stale');
    expect(built.snapshot.positions[0].quality).toBe('provisional');
    expect(calculatePortfolioRiskSnapshot(built.snapshot).status).toBe('provisional');
  });

  it('preserves last-known-good but explicitly provisional broker and quote observations', () => {
    const state = makeState({
      brokerAccountInfo: {
        ...makeState().brokerAccountInfo,
        status: 'stale',
        quality: 'complete'
      },
      positions: {
        AAPL: {
          ...makeState().positions.AAPL,
          quoteDetails: { ...makeState().positions.AAPL.quoteDetails, freshness: 'stale' }
        }
      }
    });
    const built = buildPortfolioRiskSnapshot(state, now);
    expect(built.status).toBe('ready');
    if (built.status !== 'ready') return;
    expect(built.snapshot.capital[0].quality).toBe('provisional');
    expect(built.snapshot.positions[0].quality).toBe('provisional');
    expect(built.snapshot.positions[0].freshness).toBe('stale');
    expect(calculatePortfolioRiskSnapshot(built.snapshot).status).toBe('provisional');
  });

  it('rejects incomplete or empty broker account observations', () => {
    const state = makeState({
      brokerAccountInfo: {
        ...makeState().brokerAccountInfo,
        quality: 'empty',
        snapshotQuality: 'empty'
      }
    });
    expect(buildPortfolioRiskSnapshot(state, now).status).toBe('unavailable');
  });

  it('does not manufacture currency when broker and quote currency evidence are absent', () => {
    const state = makeState({
      brokerAccountInfo: {
        ...makeState().brokerAccountInfo,
        balances: [{ currency: '', amount: 200 }]
      },
      positions: {
        AAPL: {
          ...makeState().positions.AAPL,
          quoteDetails: { freshness: 'fresh', sourceTimestamp: now - 60_000 }
        }
      }
    });
    expect(buildPortfolioRiskSnapshot(state, now)).toMatchObject({
      status: 'unavailable',
      reason: 'The broker snapshot does not provide a valid balance currency.'
    });
  });

  it('rejects quote currencies that conflict with broker instrument currency', () => {
    const state = makeState({
      positions: {
        AAPL: {
          ...makeState().positions.AAPL,
          quoteDetails: { ...makeState().positions.AAPL.quoteDetails, currency: 'EUR' }
        }
      }
    });
    expect(buildPortfolioRiskSnapshot(state, now)).toMatchObject({
      status: 'unavailable',
      reason: 'The quote currency is missing or conflicts with broker currency evidence for AAPL.'
    });
  });

  it('withholds consolidated calculations for multiple broker balance currencies', () => {
    const state = makeState({
      brokerAccountInfo: {
        ...makeState().brokerAccountInfo,
        balances: [
          { currency: 'USD', amount: 200 },
          { currency: 'EUR', amount: 0 }
        ]
      }
    });
    expect(buildPortfolioRiskSnapshot(state, now)).toMatchObject({
      status: 'unavailable'
    });
  });

  it('withholds broker-specific margin risk when the account identity is not part of the accepted snapshot', () => {
    const state = makeState({ balance: -500 });
    const built = buildPortfolioRiskSnapshot(state, now);
    expect(built.status).toBe('ready');
    if (built.status !== 'ready') return;
    const report = calculatePortfolioRiskSnapshot(built.snapshot);
    expect(report.status).toBe('provisional');
    if (report.status === 'unavailable') return;
    expect(report.value.portfolio.status).toBe('provisional');
    if (report.value.portfolio.status === 'unavailable') return;
    expect(report.value.portfolio.value.debt).toBe(500);
    expect(report.value.marginByAccount.status).toBe('unavailable');
  });

  it('selects the largest holdings for bounded historical requests and excludes currency conflicts', () => {
    const built = buildPortfolioRiskSnapshot(makeState(), now);
    expect(built.status).toBe('ready');
    if (built.status !== 'ready') return;
    const snapshot = {
      ...built.snapshot,
      positions: [
        ...built.snapshot.positions,
        { ...built.snapshot.positions[0], id: 'margin:MSFT', ticker: 'MSFT', quantity: 5, price: 100 },
        { ...built.snapshot.positions[0], id: 'cash:AAPL-EUR', ticker: 'AAPL', quantity: 2, price: 90, currency: 'EUR' },
        { ...built.snapshot.positions[0], id: 'margin:NVDA', ticker: 'NVDA', quantity: 4, price: 100 }
      ]
    };
    expect(selectRiskHistoryTargets(snapshot, 2).map(item => item.ticker)).toEqual(['MSFT', 'NVDA']);
  });

  it('ranks history candidates within currency and selects bounded targets round-robin', () => {
    const built = buildPortfolioRiskSnapshot(makeState(), now);
    expect(built.status).toBe('ready');
    if (built.status !== 'ready') return;
    const snapshot = {
      ...built.snapshot,
      positions: [
        ...built.snapshot.positions,
        { ...built.snapshot.positions[0], id: 'margin:EUR1', ticker: 'EUR1', quantity: 10_000, price: 100, currency: 'EUR' },
        { ...built.snapshot.positions[0], id: 'margin:EUR2', ticker: 'EUR2', quantity: 5_000, price: 100, currency: 'EUR' },
        { ...built.snapshot.positions[0], id: 'margin:USD2', ticker: 'USD2', quantity: 1, price: 100, currency: 'USD' }
      ]
    };
    const selected = selectRiskHistoryTargets(snapshot, 3);
    expect(selected.map(item => item.currency)).toEqual(['EUR', 'USD', 'EUR']);
    expect(selected.map(item => item.ticker)).toEqual(['EUR1', 'AAPL', 'EUR2']);
  });

  it('maps normalized market-history points without using receipt time as observation time', () => {
    const result: MarketHistoryResult = {
      points: [{ timestamp: now - 86_400_000, price: 10 }, { timestamp: now, price: 11 }],
      observedAt: now,
      freshness: 'fresh',
      session: 'CLOSED',
      delayClass: 'live',
      quality: 'complete',
      issues: [],
      provider: 'FINNHUB',
      receivedAt: now + 1_000
    };
    expect(toRiskHistoricalSeries('AAPL', 'USD', result)).toMatchObject({
      ticker: 'AAPL',
      currency: 'USD',
      observedAt: now,
      points: [{ timestamp: now - 86_400_000, close: 10 }, { timestamp: now, close: 11 }]
    });
  });

  it('creates deterministic per-holding stress inputs and rejects out-of-range shocks', () => {
    const built = buildPortfolioRiskSnapshot(makeState(), now);
    expect(built.status).toBe('ready');
    if (built.status !== 'ready') return;
    expect(createRiskStressShocks(built.snapshot, -10, { AAPL: '-25' })).toEqual([
      { ticker: 'AAPL', priceShock: -0.25 }
    ]);
    expect(createRiskStressShocks(built.snapshot, -101)).toBeNull();
    expect(createRiskStressShocks(built.snapshot, -10, { AAPL: '1001' })).toBeNull();

    const multiHoldingSnapshot = {
      ...built.snapshot,
      positions: [
        ...built.snapshot.positions,
        { ...built.snapshot.positions[0], id: 'cash:MSFT', ticker: 'MSFT' }
      ]
    };
    // A malformed override must not silently omit one holding from the scenario.
    expect(createRiskStressShocks(multiHoldingSnapshot, -10, { AAPL: '-5', MSFT: '1001' })).toBeNull();
  });
});
