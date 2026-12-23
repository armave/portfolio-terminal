import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildHoldingsProjection,
  migrateLegacyHoldingsToPositions,
  migrateLegacyCloudHoldingsToPositions,
  PortfolioStore,
  subscribeToPortfolioState,
  subscribeToPortfolioSelector,
  subscribeToActiveView
} from './portfolioStore';
import type { CashStockHolding, ClosedTrade, Holding, PositionRecord } from '../types/portfolio';
import { buildClosedHistoryFeeAuditUpdate } from '../domain/closedHistoryFeeAudit';
import { createPortfolioTransactionEvent, inspectPortfolioTransactionJournalReplayCoverage, verifyPortfolioTransactionParity } from '../domain/portfolioTransactionJournal';
import { createPortfolioBackupSnapshot, normalizePortfolioBackup } from '../domain/portfolio';
import { replayPortfolioTransactionLots, verifyPortfolioTransactionLotParity } from '../domain/portfolioLotJournal';
import { normalizeFinnhubStockSplits, toPortfolioCorporateActionEvent } from '../services/corporateActions';
import { createMarketHistoryCorrectionEvent } from '../services/marketHistoryCorrections';
import type { PortfolioState } from '../types/portfolio';
import {
  activatePortfolioStorageScope,
  clearPortfolioStateRecoveryPersistence,
  clearSavedHistoryPersistence,
  flushSavedHistoryPersistence,
  loadSavedState,
  saveState
} from '../services/storage';

const sharedTestStorage = new Map<string, string>();
const sharedLocalStorage = {
  getItem: (key: string) => sharedTestStorage.get(key) ?? null,
  setItem: (key: string, value: string) => { sharedTestStorage.set(key, String(value)); },
  removeItem: (key: string) => { sharedTestStorage.delete(key); }
};

function createCashHoldingSplitFixture() {
  const acquiredAt = Date.parse('2019-01-02T09:30:00.000Z');
  const quoteDetails = {
    price: 500,
    currency: 'USD',
    provider: 'FINNHUB',
    sourceTimestamp: Date.parse('2020-08-28T20:00:00.000Z'),
    receivedAt: Date.now(),
    freshness: 'fresh' as const,
    dataQuality: 'complete' as const
  };
  const cashBuy = createPortfolioTransactionEvent({
    type: 'cash-holding.buy',
    effectiveAt: acquiredAt,
    ticker: 'AAPL',
    quantity: 10,
    cashHoldingQuantityDelta: 10,
    lotId: 'cash-aapl-lot-1',
    acquisitionDate: '2019-01-02',
    unitPrice: 100,
    grossAmount: 1_000,
    fees: 12,
    cashDelta: 0
  }, { eventId: 'cash-aapl-buy-event', source: 'cashholding-store-test' });
  const holding: CashStockHolding = {
    ticker: 'AAPL',
    shares: 10,
    averagePrice: 100,
    price: 500,
    currentPrice: 500,
    lots: [{
      lotId: 'cash-aapl-lot-1',
      qty: 10,
      price: 100,
      date: '2019-01-02',
      acquiredAt,
      buyCommission: 12
    }],
    quoteDetails
  };
  const brokerCashMirror = {
    ticker: 'AAPL',
    shares: 10,
    currentPrice: 500,
    quoteDetails
  };
  const action = normalizeFinnhubStockSplits([
    { symbol: 'AAPL', date: '2020-08-31', fromFactor: 1, toFactor: 4 }
  ], { symbol: 'AAPL', provider: 'Finnhub', receivedAt: Date.now() }).events[0];
  return { acquiredAt, cashBuy, holding, brokerCashMirror, action };
}

function createClosedHistoryFeeAuditImportFixture() {
  const sale = createPortfolioTransactionEvent({
    type: 'trade.sell',
    effectiveAt: Date.parse('2026-01-03T12:00:00.000Z'),
    ticker: 'AAPL',
    quantity: 10,
    positionQuantityDelta: -10
  }, { eventId: 'import-fee-sale-event', actor: { type: 'user', id: 'admin' }, source: 'portfolio-store' });
  const before: ClosedTrade = {
    id: 'import-closed-trade', transactionEventId: sale.id, ticker: 'AAPL', shares: 10,
    sellDate: '2026-01-03T12:00:00.000Z', feesAndCommissions: 3, totalCommissions: 3,
    marginInterest: 0, marginFee: 0, marginFeeAllocations: {}, netProfit: 97
  };
  const after: ClosedTrade = {
    ...before, feesAndCommissions: 4, totalCommissions: 4, marginInterest: 1, marginFee: 1,
    marginFeeAllocations: { 'import-cashflow-1': 0.6, 'import-cashflow-2': 0.4 },
    netProfit: 96, netRealizedGain: 96
  };
  const cashflows = [
    { id: 'import-cashflow-1', date: '2026-01-03', type: 'margin_interest', amount: 0.6 },
    { id: 'import-cashflow-2', date: '2026-01-03', type: 'margin_interest', amount: 0.4 }
  ];
  return { sale, before, after, cashflows };
}

beforeEach(async () => {
  vi.stubGlobal('localStorage', sharedLocalStorage);
  await activatePortfolioStorageScope('legacy');
  // PortfolioStore commits queue an account-scoped IndexedDB recovery mirror.
  // Clear that durable mirror and the closed-history rows between tests as well
  // as localStorage; otherwise a prior test's portfolio can seed the next store.
  await clearPortfolioStateRecoveryPersistence('legacy');
  await clearSavedHistoryPersistence();
  sharedTestStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});


describe('portfolio financial input integrity', () => {
  it('rejects malformed balance/free-cash imports and updates atomically', () => {
    const store = new PortfolioStore();
    const before = store.getState();

    expect(store.importState({ balance: 'N/A' as unknown as number })).toBe(false);
    expect(store.importState({
      cashCushion: { freeCash: 'N/A', holdings: [] } as unknown as PortfolioState['cashCushion']
    })).toBe(false);
    expect(store.setState({ balance: 'N/A' as unknown as number })).toBe(false);
    expect(store.setState({
      cashCushion: { freeCash: -1, holdings: [] }
    })).toBe(false);
    expect(store.getState()).toBe(before);
  });

  it('preserves malformed persisted balance and free cash as unavailable instead of normalizing them to zero', () => {
    expect(saveState({
      balance: 'N/A',
      cashCushion: { freeCash: 'N/A', holdings: [] }
    } as unknown as Record<string, unknown>)).toBe(true);

    const store = new PortfolioStore();
    const restored = store.getState();
    expect(restored.balance).toBe('N/A');
    expect(restored.cashCushion.freeCash).toBe('N/A');
    expect((restored.transactionEvents || []).every(event =>
      Number.isFinite(event.cashDelta ?? 0) && Number.isFinite(event.marginDebtDelta ?? 0)
    )).toBe(true);
    expect(store.setFreeCash(25)).toBe(false);
    expect(store.setCashBalance(25)).toBe(false);
    expect(store.setMarginDebt(25)).toBe(false);
    expect(store.applyRollover(100, 1, 1_800_000_000_000, false)).toBe(false);
    expect(store.getState().balance).toBe('N/A');
    expect(store.getState().cashCushion.freeCash).toBe('N/A');
  });
});

describe('portfolio derived-cache store updates', () => {
  it('updates cache-only fields through the scoped sidecar without writing the workspace snapshot', () => {
    const store = new PortfolioStore();
    const before = store.getState();
    const listener = vi.fn();
    store.subscribe(listener);
    listener.mockClear();

    expect(store.setDerivedCacheState({
      brokerNetAssetsHistory: [],
      performanceValuations: [],
      portfolioEquity: 500,
      portfolioEquityUpdatedAt: 1_800_000_000_000
    })).toBe(true);

    expect(store.getState()).not.toBe(before);
    expect(store.getState().portfolioEquity).toBe(500);
    expect(store.getState().lastUpdated).toBe(before.lastUpdated);
    expect(sharedTestStorage.has('portfolio_derived_cache_v1')).toBe(true);
    expect(sharedTestStorage.has('margin_portfolio_state_dynamic_v2')).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(store.setDerivedCacheState({
      brokerNetAssetsHistory: [],
      performanceValuations: [],
      portfolioEquity: 500,
      portfolioEquityUpdatedAt: 1_800_000_000_000
    })).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('publishes in-memory cache changes without persisting the sidecar when requested', () => {
    const store = new PortfolioStore();
    expect(store.setDerivedCacheState({
      brokerNetAssetsHistory: [],
      performanceValuations: [],
      portfolioEquity: 600
    }, false)).toBe(true);
    expect(store.getState().portfolioEquity).toBe(600);
    expect(sharedTestStorage.has('portfolio_derived_cache_v1')).toBe(false);
  });

  it('falls back to the complete local snapshot when sidecar persistence fails', () => {
    vi.stubGlobal('localStorage', {
      getItem: sharedLocalStorage.getItem,
      setItem: (key: string, value: string) => {
        if (key === 'portfolio_derived_cache_v1') throw new Error('sidecar quota');
        sharedTestStorage.set(key, String(value));
      },
      removeItem: sharedLocalStorage.removeItem
    });
    const store = new PortfolioStore();

    expect(store.setDerivedCacheState({
      brokerNetAssetsHistory: [],
      performanceValuations: [],
      portfolioEquity: 700
    })).toBe(true);

    expect(sharedTestStorage.has('portfolio_derived_cache_v1')).toBe(false);
    expect(sharedTestStorage.has('margin_portfolio_state_dynamic_v2')).toBe(true);
    const restored = loadSavedState<Partial<PortfolioState>>({});
    expect(restored.portfolioEquity).toBe(700);
    expect(restored.brokerNetAssetsHistory).toEqual([]);
  });

  it('keeps the previous cache snapshot when both sidecar and fallback writes fail', () => {
    const store = new PortfolioStore();
    const before = store.getState();
    const listener = vi.fn();
    store.subscribe(listener);
    vi.stubGlobal('localStorage', {
      getItem: sharedLocalStorage.getItem,
      setItem: () => { throw new Error('quota'); },
      removeItem: sharedLocalStorage.removeItem
    });

    expect(store.setDerivedCacheState({ portfolioEquity: 900 })).toBe(false);
    expect(store.getState()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('portfolio selector subscriptions', () => {
  it('replays selected values and ignores unrelated portfolio and quote updates', () => {
    const store = new PortfolioStore();
    store.importState({
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 2,
          currentPrice: 100,
          pt: 120,
          commBuy: 0,
          tranches: [{ qty: 2, price: 90, date: '2026-10-01' }]
        }
      }
    });

    const selectTickers = (state: ReturnType<typeof store.getState>) => Object.keys(state.positions || {});
    const areSameTickers = (previous: string[], next: string[]) =>
      previous.length === next.length && previous.every((ticker, index) => ticker === next[index]);
    const listener = vi.fn();
    const unsubscribe = subscribeToPortfolioSelector(selectTickers, listener, areSameTickers, store);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(['AAPL']);

    store.setState({ balance: 123 });
    store.setState({
      positions: {
        AAPL: {
          ...store.getState().positions.AAPL,
          currentPrice: 105
        }
      }
    });

    expect(listener).toHaveBeenCalledTimes(1);

    store.setState({
      positions: {
        ...store.getState().positions,
        MSFT: {
          ticker: 'MSFT',
          shares: 1,
          currentPrice: 200,
          pt: 220,
          commBuy: 0,
          tranches: [{ qty: 1, price: 180, date: '2026-10-02' }]
        }
      }
    });

    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith(['AAPL', 'MSFT']);

    unsubscribe();
    store.setState({ balance: 456 });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('supports primitive selectors for app-shell visibility flags', () => {
    const store = new PortfolioStore();
    const selectHasPositions = (state: ReturnType<typeof store.getState>) =>
      Object.keys(state.positions || {}).length > 0;
    const listener = vi.fn();
    const unsubscribe = subscribeToPortfolioSelector(selectHasPositions, listener, Object.is, store);

    expect(listener).toHaveBeenLastCalledWith(false);
    store.setState({ balance: 500 });
    expect(listener).toHaveBeenCalledTimes(1);

    store.setState({
      positions: {
        GOOGL: {
          ticker: 'GOOGL',
          shares: 1,
          currentPrice: 300,
          pt: 350,
          commBuy: 0,
          tranches: [{ qty: 1, price: 250, date: '2026-10-01' }]
        }
      }
    });

    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith(true);
    unsubscribe();
  });
});

describe('portfolio store snapshot subscriptions', () => {
  it('delivers the latest snapshot immediately and continues streaming updates', () => {
    const store = new PortfolioStore();
    store.setState({
      brokerExecutedTrades: [{ id: 'startup-trade', ticker: 'GOOGL', side: 'BUY' }] as any
    });
    const listener = vi.fn();
    const unsubscribe = subscribeToPortfolioState(listener, store);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(store.getState());
    expect(listener.mock.calls[0][0].brokerExecutedTrades).toEqual([
      expect.objectContaining({ id: 'startup-trade' })
    ]);

    store.setState({
      brokerExecutedTrades: [
        { id: 'startup-trade', ticker: 'GOOGL', side: 'BUY' },
        { id: 'startup-sell', ticker: 'GOOGL', side: 'SELL' }
      ] as any
    });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[1][0].brokerExecutedTrades).toHaveLength(2);

    unsubscribe();
    store.setState({ balance: 123 });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('logs failing subscribers without exposing exception details and still notifies other listeners', () => {
    const output = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const store = new PortfolioStore();
      const error = new Error('https://private.example/?token=secret AAPL $12,345 account-private');
      const failing = vi.fn(() => { throw error; });
      const healthy = vi.fn();
      store.subscribe(failing);
      store.subscribe(healthy);

      expect(store.setState({ balance: 321 })).toBe(true);
      expect(failing).toHaveBeenCalledOnce();
      expect(healthy).toHaveBeenCalledOnce();
      expect(output).toHaveBeenCalledOnce();
      const entry = String(output.mock.calls[0][0]);
      expect(entry).toContain('"category":"portfolio-store"');
      expect(entry).toContain('"errorClass":"generic-error"');
      for (const secret of ['private.example', 'token=secret', 'AAPL', '$12,345', 'account-private']) {
        expect(entry).not.toContain(secret);
      }
    } finally {
      output.mockRestore();
    }
  });

  it('logs active-view subscriber errors without serializing the exception', () => {
    const output = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const store = new PortfolioStore();
      store.subscribeActiveView(() => { throw new Error('private-account-session-token'); });
      store.setActiveView('BALANCE');
      expect(output).toHaveBeenCalledOnce();
      const entry = String(output.mock.calls[0][0]);
      expect(entry).toContain('"category":"portfolio-store"');
      expect(entry).not.toContain('private-account-session-token');
    } finally {
      output.mockRestore();
    }
  });

  it('uses safe diagnostics for persistence subscriber and device-view rollback failures', () => {
    const storeSource = readFileSync(new URL('./portfolioStore.ts', import.meta.url), 'utf8');
    expect(storeSource).toContain("logSafeDiagnostic('error', 'portfolio-store', error)");
    expect(storeSource).toContain("logSafeDiagnostic('error', 'browser-storage', error)");
    expect(storeSource).not.toContain("console.error('Could not restore the previous device desk");
  });
});


describe('device-local desk navigation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('updates the selected desk without normalizing or notifying portfolio subscribers', () => {
    const stored = new Map<string, string>();
    const setItem = vi.fn((key: string, value: string) => stored.set(key, String(value)));
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem,
      removeItem: (key: string) => stored.delete(key)
    });

    const store = new PortfolioStore();
    store.importState({
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 2,
          currentPrice: 190,
          pt: 210,
          commBuy: 0,
          tranches: [{ qty: 2, price: 180, date: '2026-10-01' }]
        }
      },
      activeView: 'SETTINGS'
    });

    const portfolioListener = vi.fn();
    const activeViewListener = vi.fn();
    const unsubscribePortfolio = store.subscribe(portfolioListener);
    const unsubscribeActiveView = store.subscribeActiveView(activeViewListener);
    const before = store.getState();
    setItem.mockClear();

    store.setActiveView('AAPL');

    expect(store.getState().activeView).toBe('AAPL');
    expect(store.getState().selectedTicker).toBe('AAPL');
    expect(store.getState().positions).toBe(before.positions);
    expect(store.getState().brokerAssumptions).toBe(before.brokerAssumptions);
    expect(portfolioListener).not.toHaveBeenCalled();
    expect(activeViewListener).toHaveBeenCalledTimes(1);
    expect(activeViewListener).toHaveBeenLastCalledWith('AAPL');
    expect(setItem.mock.calls).toEqual([['portfolio_active_view', 'AAPL']]);

    unsubscribePortfolio();
    unsubscribeActiveView();
  });

  it('avoids Combined with one Margin ticker across restore, updates and navigation', () => {
    const aapl: PositionRecord = {
      ticker: 'AAPL',
      shares: 2,
      currentPrice: 190,
      pt: 210,
      commBuy: 0,
      tranches: [{ qty: 2, price: 180, date: '2026-10-01' }]
    };
    const msft: PositionRecord = {
      ticker: 'MSFT',
      shares: 1,
      currentPrice: 400,
      pt: 440,
      commBuy: 0,
      tranches: [{ qty: 1, price: 400, date: '2026-10-01' }]
    };

    expect(saveState({ positions: { AAPL: aapl }, activeView: 'COMBINED' })).toBe(true);
    sharedLocalStorage.setItem('portfolio_active_view', 'COMBINED');
    const store = new PortfolioStore();

    // A stale device preference must not open the combined dashboard on startup.
    expect(store.getState().activeView).toBe('AAPL');
    expect(sharedLocalStorage.getItem('portfolio_active_view')).toBe('AAPL');

    // Combined remains available after a second active Margin ticker is added.
    expect(store.importState({
      positions: { AAPL: aapl, MSFT: msft },
      activeView: 'COMBINED'
    })).toBe(true);
    store.setActiveView('COMBINED');
    expect(store.getState().activeView).toBe('COMBINED');

    // Removing one ticker from a Combined workspace selects the remaining ticker.
    expect(store.importState({
      positions: { AAPL: aapl },
      activeView: 'COMBINED'
    })).toBe(true);
    expect(store.getState().activeView).toBe('AAPL');

    // Explicit attempts to navigate to Combined are normalized as well.
    store.setActiveView('COMBINED');
    expect(store.getState().activeView).toBe('AAPL');
    expect(sharedLocalStorage.getItem('portfolio_active_view')).toBe('AAPL');

    // Other workspace destinations remain available with one Margin ticker.
    store.setActiveView('BALANCE');
    expect(store.getState().activeView).toBe('BALANCE');

    // The empty-portfolio landing state remains available.
    sharedLocalStorage.setItem('portfolio_active_view', 'COMBINED');
    expect(store.importState({ positions: {}, activeView: 'COMBINED' })).toBe(true);
    expect(store.getState().activeView).toBe('COMBINED');
  });

  it('replays the current desk and reports later normalized view changes', () => {
    const store = new PortfolioStore();
    store.importState({
      positions: {
        MSFT: {
          ticker: 'MSFT',
          shares: 1,
          currentPrice: 400,
          pt: 440,
          commBuy: 0,
          tranches: [{ qty: 1, price: 400, date: '2026-10-01' }]
        }
      },
      activeView: 'MSFT'
    });

    const listener = vi.fn();
    const unsubscribe = subscribeToActiveView(listener, store);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith('MSFT');

    store.importState({ positions: {}, activeView: 'MSFT' });
    expect(listener.mock.calls.map(([view]) => view)).toEqual(['MSFT', 'COMBINED']);

    unsubscribe();
  });
});

describe('device-local active-view migration', () => {
  const riskTickerPosition: PositionRecord = {
    ticker: 'RISK',
    shares: 1,
    currentPrice: 100,
    pt: 110,
    commBuy: 0,
    tranches: [{ qty: 1, price: 90, date: '2026-12-01' }]
  };

  it.each(['device preference', 'saved snapshot'])('normalizes the retired Risk route to its only ticker without deleting that position', (source) => {
    expect(saveState({
      positions: { RISK: riskTickerPosition },
      activeView: 'RISK'
    })).toBe(true);

    if (source === 'device preference') {
      sharedLocalStorage.setItem('portfolio_active_view', 'RISK');
    }

    const store = new PortfolioStore();

    expect(store.getState().activeView).toBe('RISK');
    expect(store.getState().positions.RISK).toMatchObject({
      ticker: 'RISK',
      shares: 1,
      currentPrice: 100
    });
    expect(sharedLocalStorage.getItem('portfolio_active_view')).toBe('RISK');
  });
});

describe('canonical portfolio-state migration', () => {
  it('migrates legacy holdings into positions with weighted cost basis and stable dates', () => {
    const legacy: Holding[] = [{
      ticker: 'aapl',
      isMargin: true,
      currentPrice: 125,
      analystTarget: 150,
      tranches: [
        { id: 'old-1', shares: 2, entryPrice: 100, purchaseDate: '2026-01-03' },
        { id: 'old-2', shares: 3, entryPrice: 120, purchaseDate: '2026-01-05' }
      ]
    }];

    const positions = migrateLegacyHoldingsToPositions({}, legacy, '2026-10-16');

    expect(positions.AAPL).toMatchObject({
      ticker: 'AAPL',
      shares: 5,
      currentPrice: 125,
      pt: 150,
      commBuy: 0,
      startDate: '2026-01-03',
      tranches: [
        { qty: 2, price: 100, date: '2026-01-03' },
        { qty: 3, price: 120, date: '2026-01-05' }
      ]
    });
  });

  it('keeps canonical positions authoritative when legacy data has the same ticker', () => {
    const canonical: Record<string, PositionRecord> = {
      AAPL: {
        ticker: 'AAPL',
        shares: 7,
        currentPrice: 130,
        pt: 160,
        commBuy: 4,
        tranches: [{ qty: 7, price: 110, date: '2026-02-01', buyCommission: 4 }]
      }
    };
    const legacy: Holding[] = [{
      ticker: 'AAPL',
      isMargin: true,
      currentPrice: 99,
      analystTarget: 100,
      tranches: [{ id: 'legacy', shares: 2, entryPrice: 50, purchaseDate: '2025-01-01' }]
    }];

    const positions = migrateLegacyHoldingsToPositions(canonical, legacy, '2026-10-16');

    expect(positions).toEqual(canonical);
    expect(positions.AAPL.shares).toBe(7);
    expect(positions.AAPL.tranches).toHaveLength(1);
  });

  it('ignores legacy holdings without valid positive share and price lots', () => {
    const legacy: Holding[] = [
      { ticker: 'EMPTY', isMargin: true, tranches: [] },
      { ticker: 'BAD', isMargin: true, tranches: [{ id: 'bad', shares: 3, entryPrice: 0, purchaseDate: '2026-01-01' }] },
      { ticker: '   ', isMargin: true, tranches: [{ id: 'blank', shares: 1, entryPrice: 10, purchaseDate: '2026-01-01' }] }
    ];

    expect(migrateLegacyHoldingsToPositions({}, legacy, '2026-10-16')).toEqual({});
  });

  it('rebuilds the legacy holdings projection from canonical positions while preserving legacy metadata', () => {
    const positions: Record<string, PositionRecord> = {
      MSFT: {
        ticker: 'MSFT',
        shares: 4,
        currentPrice: 420,
        pt: 460,
        commBuy: 2,
        startDate: '2026-03-01',
        tranches: [
          { qty: 4, price: 400, date: '2026-03-01', buyCommission: 2 }
        ]
      }
    };
    const legacy: Holding[] = [{
      ticker: 'MSFT',
      isMargin: true,
      notes: 'Keep this user note',
      tranches: []
    }];

    expect(buildHoldingsProjection(positions, legacy, '2026-10-16')).toEqual([{
      ticker: 'MSFT',
      isMargin: true,
      notes: 'Keep this user note',
      tranches: [{
        id: 'MSFT-0',
        shares: 4,
        entryPrice: 400,
        purchaseDate: '2026-03-01',
        targetPrice: 460
      }],
      currentPrice: 420,
      analystTarget: 460
    }]);
  });

  it('normalizes legacy ticker metadata and preserves the first matching row', () => {
    const positions: Record<string, PositionRecord> = {
      AAPL: { ticker: 'AAPL', shares: 2, currentPrice: 190, pt: 210, commBuy: 0, tranches: [] },
      MSFT: { ticker: 'MSFT', shares: 3, currentPrice: 420, pt: 450, commBuy: 0, tranches: [] }
    };
    const legacy: Holding[] = [
      { ticker: ' aapl ', isMargin: false, notes: 'First AAPL row', tranches: [] },
      { ticker: 'AAPL', isMargin: true, notes: 'Duplicate AAPL row', tranches: [] },
      { ticker: 'msft', isMargin: false, notes: 'MSFT metadata', tranches: [] }
    ];

    const projection = buildHoldingsProjection(positions, legacy, '2026-10-16');

    expect(projection.map(({ ticker, notes, isMargin }) => ({ ticker, notes, isMargin }))).toEqual([
      { ticker: 'AAPL', notes: 'First AAPL row', isMargin: true },
      { ticker: 'MSFT', notes: 'MSFT metadata', isMargin: true }
    ]);
  });

  it('does not create compatibility holdings for an empty canonical positions map', () => {
    expect(buildHoldingsProjection({}, [], '2026-10-16')).toEqual([]);
  });
});


describe('legacy cloud snapshot migration safety', () => {
  it('normalizes prototype-sensitive legacy ticker keys without mutating object prototypes', () => {
    const store = new PortfolioStore();
    const importedPositions = JSON.parse(`{
      "__proto__": {
        "ticker": "__proto__", "shares": 1, "currentPrice": 10, "pt": 12, "commBuy": 0,
        "tranches": [{ "qty": 1, "price": 9, "date": "2026-10-01" }]
      },
      "constructor": {
        "ticker": "constructor", "shares": 2, "currentPrice": 20, "pt": 22, "commBuy": 0,
        "tranches": [{ "qty": 2, "price": 19, "date": "2026-10-02" }]
      }
    }`);

    expect(store.importState({ positions: importedPositions })).toBe(true);
    const positions = store.getState().positions;

    expect(Object.getPrototypeOf(positions)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(positions, '__PROTO__')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(positions, 'CONSTRUCTOR')).toBe(true);
    expect(positions.__PROTO__.ticker).toBe('__PROTO__');
    expect(positions.CONSTRUCTOR.ticker).toBe('CONSTRUCTOR');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
  const legacyHolding: Holding = {
    ticker: 'AAPL',
    isMargin: true,
    currentPrice: 130,
    analystTarget: 145,
    tranches: [{
      id: 'legacy-aapl',
      shares: 5,
      entryPrice: 100,
      purchaseDate: '2026-10-01'
    }]
  };

  it('migrates a legacy-only cloud snapshot when no canonical local position conflicts', () => {
    const result = migrateLegacyCloudHoldingsToPositions(
      { holdings: [legacyHolding] },
      { positions: {}, closedTrades: [] },
      '2026-10-16'
    );

    expect(result.positions?.AAPL).toMatchObject({
      ticker: 'AAPL',
      shares: 5,
      currentPrice: 130,
      tranches: [{ qty: 5, price: 100, date: '2026-10-01' }]
    });
  });

  it('preserves canonical local positions over legacy cloud holdings', () => {
    const localPosition: PositionRecord = {
      ticker: 'AAPL',
      shares: 2,
      currentPrice: 120,
      pt: 140,
      commBuy: 1,
      tranches: [{ qty: 2, price: 110, date: '2026-10-12' }]
    };
    const result = migrateLegacyCloudHoldingsToPositions(
      { holdings: [legacyHolding] },
      { positions: { AAPL: localPosition }, closedTrades: [] },
      '2026-10-16'
    );

    expect(result.positions?.AAPL).toEqual(localPosition);
  });

  it('does not resurrect a locally closed ticker from a stale legacy cloud snapshot', () => {
    const result = migrateLegacyCloudHoldingsToPositions(
      { holdings: [legacyHolding] },
      {
        positions: {},
        closedTrades: [{
          ticker: 'AAPL',
          shares: 5,
          exitDate: '2026-10-10',
          netProfit: 100
        }]
      },
      '2026-10-16'
    );

    expect(result.positions?.AAPL).toBeUndefined();
  });

  it('compares legacy rebuy dates against the latest normalized local close per ticker', () => {
    const reopenedAfterOlderExit = {
      ...legacyHolding,
      tranches: [{
        id: 'legacy-rebuy-too-early',
        shares: 2,
        entryPrice: 115,
        purchaseDate: '2026-10-11'
      }]
    };
    const reopenedAfterLatestExit = {
      ...legacyHolding,
      ticker: ' msft ',
      tranches: [{
        id: 'legacy-rebuy-after-latest-exit',
        shares: 3,
        entryPrice: 415,
        purchaseDate: '2026-10-14'
      }]
    };
    const result = migrateLegacyCloudHoldingsToPositions(
      { holdings: [reopenedAfterOlderExit, reopenedAfterLatestExit] },
      {
        positions: {},
        closedTrades: [
          { ticker: 'AAPL', shares: 5, exitDate: '2026-10-10', netProfit: 100 },
          { ticker: ' aapl ', shares: 2, closedAt: '2026-10-12T12:00:00Z', netProfit: 20 },
          { ticker: 'MSFT', shares: 1, sellDate: '2026-10-13', netProfit: 10 }
        ]
      },
      '2026-10-16'
    );

    expect(result.positions?.AAPL).toBeUndefined();
    expect(result.positions?.MSFT?.shares).toBe(3);
  });

  it('does not run legacy migration when the cloud explicitly contains canonical positions', () => {
    const result = migrateLegacyCloudHoldingsToPositions(
      { positions: {}, holdings: [legacyHolding] },
      { positions: {}, closedTrades: [] },
      '2026-10-16'
    );

    expect(result.positions).toEqual({});
  });

  it('allows a legacy holding purchased after the latest local exit', () => {
    const reopened = {
      ...legacyHolding,
      tranches: [{
        id: 'legacy-rebuy',
        shares: 3,
        entryPrice: 115,
        purchaseDate: '2026-10-12'
      }]
    };
    const result = migrateLegacyCloudHoldingsToPositions(
      { holdings: [reopened] },
      {
        positions: {},
        closedTrades: [{
          ticker: 'AAPL',
          shares: 5,
          exitDate: '2026-10-10',
          netProfit: 100
        }]
      },
      '2026-10-16'
    );

    expect(result.positions?.AAPL?.shares).toBe(3);
  });
});


describe('canonical trade lifecycle and persistence', () => {
  const stored = new Map<string, string>();
  const localStorageMock = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, String(value)); },
    removeItem: (key: string) => { stored.delete(key); }
  };

  afterEach(() => {
    stored.clear();
    vi.unstubAllGlobals();
  });

  it('restores a cached TradeNet account snapshot, including legacy records without status metadata', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const brokerAccountInfo = {
      loaded: true,
      balances: [{
        currency: 'USD',
        amount: 1250,
        forecastIn: 0,
        forecastOut: 0,
        t2In: 0,
        t2Out: 0
      }],
      positions: [{
        ticker: 'AAPL',
        name: 'Apple',
        quantity: 3,
        currency: 'USD',
        marketPrice: 190,
        marketValue: 570,
        averagePrice: 180,
        profitClose: 30,
        accountPositionId: 1
      }],
      receivedAt: 1761930000000
    };
    stored.set('margin_portfolio_state_dynamic_v2', JSON.stringify({
      positions: {},
      brokerAccountInfo,
      balance: 1250,
      cashCushion: { freeCash: 1250, holdings: [] }
    }));

    const state = new PortfolioStore().getState();

    expect(state.brokerAccountInfo).toEqual(brokerAccountInfo);
    expect(state.balance).toBe(1250);
    expect(state.cashCushion.freeCash).toBe(1250);
  });

  it('preserves malformed persisted cash inputs while filtering malformed position and cash-holding rows', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    stored.set('margin_portfolio_state_dynamic_v2', JSON.stringify({
      positions: {
        AAPL: null,
        MSFT: { ticker: 'MSFT', shares: 'not-a-number', currentPrice: 420 },
        NVDA: {
          ticker: 'nvda',
          shares: 2,
          currentPrice: 'invalid',
          pt: 'invalid',
          commBuy: 'invalid',
          tranches: 'not-an-array'
        }
      },
      cashCushion: {
        freeCash: 'invalid',
        holdings: [
          null,
          { ticker: '', shares: 2 },
          { ticker: 'TSLA', shares: 'invalid', currentPrice: 300 },
          { ticker: 'AMD', shares: 1, currentPrice: 100 }
        ]
      },
      balance: 'Infinity',
      realizedMarginCharged: 'NaN'
    }));

    const state = new PortfolioStore().getState();

    expect(state.balance).toBe('Infinity');
    expect(state.realizedMarginCharged).toBe(0);
    expect(state.positions.AAPL).toBeUndefined();
    expect(state.positions.MSFT).toBeUndefined();
    expect(state.positions.NVDA).toMatchObject({
      ticker: 'NVDA',
      shares: 2,
      currentPrice: 0,
      pt: 0,
      commBuy: 0,
      tranches: []
    });
    expect(state.holdings.map((holding) => holding.ticker)).toEqual(['NVDA']);
    expect(state.cashCushion.freeCash).toBe('invalid');
    expect(state.cashCushion.holdings).toEqual([
      expect.objectContaining({ ticker: 'AMD', shares: 1 })
    ]);
  });

  it('keeps legacy tranche quantities when hydrating persisted canonical positions', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    stored.set('margin_portfolio_state_dynamic_v2', JSON.stringify({
      positions: {
        GOOGL: {
          ticker: 'GOOGL',
          shares: 69,
          currentPrice: 423,
          pt: 353,
          commBuy: 0,
          tranches: [
            { id: 'legacy-shares', shares: 5, entryPrice: 282, purchaseDate: '2026-10-29' },
            { id: 'zero-qty-placeholder', qty: 0, shares: 14, price: 282, date: '2026-10-29' },
            { id: 'broker-quantity', quantity: 10, averagePrice: 328, entryDate: '2026-10-22' }
          ]
        }
      }
    }));

    const state = new PortfolioStore().getState();

    expect(state.positions.GOOGL.tranches).toMatchObject([
      { qty: 5, price: 282, date: '2026-10-29' },
      { qty: 14, price: 282, date: '2026-10-29' },
      { qty: 10, price: 328, date: '2026-10-22' }
    ]);
    expect(state.holdings[0].tranches.map((tranche) => tranche.shares)).toEqual([5, 14, 10]);
  });

  it('persists new cash/margin classifications through the durable store commit', () => {
    const store = new PortfolioStore();
    const types = { 'AAPL:operation-1': 'cash' as const, 'MSFT:operation-2': 'mix' as const };
    const mixes = { 'MSFT:operation-2': { cash: 3, margin: 2 } };

    expect(store.setState({ activeTrancheTypes: types, activeTrancheMixes: mixes })).toBe(true);
    const saved = JSON.parse(sharedTestStorage.get('margin_portfolio_state_dynamic_v2') || '{}');
    expect(saved.activeTrancheTypes).toEqual(types);
    expect(saved.activeTrancheMixes).toEqual(mixes);

    const restored = new PortfolioStore();
    expect(restored.getState().activeTrancheTypes).toEqual(types);
    expect(restored.getState().activeTrancheMixes).toEqual(mixes);
  });

  it('restores operation-level cash/margin classifications from persisted state', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    stored.set('margin_portfolio_state_dynamic_v2', JSON.stringify({
      positions: {},
      activeTrancheTypes: {
        'AAPL:1767261600000:buy-1': 'margin',
        'MSFT:1767265200000:buy-2': 'cash',
        'GOOGL:1767268800000:buy-3': 'mix'
      },
      activeTrancheMixes: {
        'GOOGL:1767268800000:buy-3': { cash: 3, margin: 2 }
      },
      activeTrancheGuestAssignments: {
        'MSFT:1767265200000:buy-2': 'guest-account-id',
        'GOOGL:1767268800000:buy-3': 'guest-account-id'
      },
      activeTrancheGuestAssignmentDetails: {
        'MSFT:1767265200000:buy-2': {
          assignmentId: 'assignment-msft', guestId: 'guest-account-id',
          assignedAt: 1767265200000, assignedQuantity: 4
        }
      },
      guestTrancheLedger: [{
        assignmentId: 'assignment-msft', trancheId: 'MSFT:1767265200000:buy-2',
        ticker: 'MSFT', name: 'Microsoft', assignedQuantity: 4, openQuantity: 2,
        averagePrice: 300, purchasedAt: 1767265200000, assignedAt: 1767265200000,
        updatedAt: 1767265200000, endedAt: null, status: 'active'
      }],
      cashCushion: { freeCash: 0, holdings: [] }
    }));

    const store = new PortfolioStore();

    expect(store.getState().activeTrancheTypes).toEqual({
      'AAPL:1767261600000:buy-1': 'margin',
      'MSFT:1767265200000:buy-2': 'cash',
      'GOOGL:1767268800000:buy-3': 'mix'
    });
    expect(store.getState().activeTrancheMixes).toEqual({
      'GOOGL:1767268800000:buy-3': { cash: 3, margin: 2 }
    });
    expect(store.getState().activeTrancheGuestAssignments).toEqual({
      'MSFT:1767265200000:buy-2': 'guest-account-id',
      'GOOGL:1767268800000:buy-3': 'guest-account-id'
    });
    expect(store.getState().activeTrancheGuestAssignmentDetails).toMatchObject({
      'MSFT:1767265200000:buy-2': {
        assignmentId: 'assignment-msft', guestId: 'guest-account-id', assignedQuantity: 4
      }
    });
    expect(store.getState().guestTrancheLedger).toMatchObject([{
      assignmentId: 'assignment-msft', status: 'active', openQuantity: 2
    }]);
  });

  it('normalizes unsupported active views without relying on render-time mutation', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();

    store.importState({ activeView: 'MISSING_TICKER' });
    expect(store.getState().activeView).toBe('COMBINED');

    store.importState({
      activeView: 'AAPL',
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 1,
          currentPrice: 100,
          pt: 110,
          commBuy: 0,
          tranches: [{ qty: 1, price: 100, date: '2026-10-01' }]
        }
      }
    });
    expect(store.getState().activeView).toBe('AAPL');

    store.importState({ activeView: 'GUEST_HISTORY' });
    expect(store.getState().activeView).toBe('GUEST_HISTORY');
  });

  it('uses the same default broker assumptions as the application settings', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    expect(store.getState().brokerAssumptions).toMatchObject({
      annualBorrowRate: 0.15,
      dayCountBasis: 365,
      rolloverHour: 4,
      rolloverMinute: 0,
      commissionPerShare: 0.012,
      commissionRatePct: 0.0012,
      commissionMin: 1.2
    });
  });

  it('normalizes legacy broker settings and gives the saved rules record precedence over the portfolio snapshot', () => {
    stored.set('margin_portfolio_state_dynamic_v2', JSON.stringify({
      brokerAssumptions: {
        annualBorrowRate: 0.2, dayCountBasis: 365, maintenanceEquityRatio: 0.3,
        rolloverHour: 4, rolloverMinute: 0, rolloverTimeZone: 'Asia/Yerevan',
        commissionPerShare: 0.04, commissionRatePct: 0.004, commissionMin: 4, stopOutRatio: 0
      }
    }));
    stored.set('tradernet_rules_v1', JSON.stringify({
      annualBorrowRate: 0.3, annualRate: '0.12', dayCountBasis: '360',
      dailyRolloverCutoffArmenia: '05:45', maintenanceEquityRatio: 0.4,
      maintenanceMarginRatio: '0.2', stopOutRatio: '0.01', commissionPerShare: 0.04,
      commPerShare: '0.02', commissionRatePct: 0.004, commVolumePct: '0.002',
      commissionMin: 4, minCommOrder: '2'
    }));
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    expect(store.getState().brokerAssumptions).toEqual({
      broker: 'Freedom Broker Armenia (Tradernet)', annualBorrowRate: 0.12, dayCountBasis: 360,
      rolloverHour: 5, rolloverMinute: 45, rolloverTimeZone: 'Asia/Yerevan',
      maintenanceEquityRatio: 0.2, stopOutRatio: 0.01, commissionMin: 2,
      commissionPerShare: 0.02, commissionRatePct: 0.002
    });
  });

  it('does not migrate stale holdings when persisted canonical positions are explicitly empty', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    stored.set('margin_portfolio_state_dynamic_v2', JSON.stringify({
      positions: {},
      holdings: [{
        ticker: 'AAPL',
        isMargin: true,
        currentPrice: 120,
        analystTarget: 130,
        tranches: [{
          id: 'stale-aapl',
          shares: 5,
          entryPrice: 100,
          purchaseDate: '2026-10-01'
        }]
      }],
      closedTrades: [{
        ticker: 'AAPL',
        shares: 5,
        exitDate: '2026-10-10',
        netProfit: 100
      }],
      balance: 0,
      cashCushion: { freeCash: 0, holdings: [] }
    }));

    const store = new PortfolioStore();
    expect(store.getState().positions.AAPL).toBeUndefined();
    expect(store.getState().holdings.some((holding) => holding.ticker === 'AAPL')).toBe(false);
  });

  it('migrates persisted legacy holdings when the positions field is genuinely absent', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    stored.set('margin_portfolio_state_dynamic_v2', JSON.stringify({
      holdings: [{
        ticker: 'MSFT',
        isMargin: true,
        currentPrice: 420,
        analystTarget: 460,
        tranches: [{
          id: 'legacy-msft',
          shares: 2,
          entryPrice: 400,
          purchaseDate: '2026-10-01'
        }]
      }],
      balance: -800,
      cashCushion: { freeCash: 0, holdings: [] }
    }));

    const store = new PortfolioStore();
    expect(store.getState().positions.MSFT).toMatchObject({
      shares: 2,
      tranches: [{ qty: 2, price: 400, date: '2026-10-01' }]
    });
  });

  it('preserves valid zero-valued broker assumptions', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();

    store.updateAssumptions({
      annualBorrowRate: 0,
      maintenanceEquityRatio: 0
    });

    expect(store.getState().brokerAssumptions).toMatchObject({
      annualBorrowRate: 0,
      maintenanceEquityRatio: 0
    });
  });

  it('does not charge margin interest when the configured annual rate is zero', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();

    store.updateAssumptions({ annualRate: 0, annualBorrowRate: 0 });
    store.buyStock('AAPL', 1, 100, '2026-10-15');
    store.setMarginDebt(110);
    store.sellStock('AAPL', 'ALL', 120, '2026-10-16');

    expect(store.getState().closedTrades[0].marginInterest).toBe(0);
  });

  it('commits rollover debt and accounting timestamp in one store update', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.setMarginDebt(100);
    const listener = vi.fn();
    store.subscribe(listener);

    store.applyRollover(101, 1, Date.parse('2026-10-16T00:00:00.000Z'), true);

    expect(store.getState().balance).toBe(-101);
    expect(store.getState().realizedMarginCharged).toBe(1);
    expect(store.getState().lastRolloverTimestamp).toBe(Date.parse('2026-10-16T00:00:00.000Z'));
    expect(listener).toHaveBeenCalledTimes(1);

    store.applyRollover(102, 1, Date.parse('2026-10-17T00:00:00.000Z'), false);
    expect(store.getState().balance).toBe(-102);
    expect(store.getState().realizedMarginCharged).toBe(1);

    const rolloverEvents = store.getState().transactionEvents?.filter((event) => event.type === 'margin.interest') || [];
    expect(rolloverEvents).toMatchObject([
      { grossAmount: 1, marginDebtDelta: 1, realizedMarginChargeDelta: 1 },
      { grossAmount: 1, marginDebtDelta: 1, realizedMarginChargeDelta: 0 }
    ]);
    expect(verifyPortfolioTransactionParity(store.getState().transactionEvents || [], store.getState()).matches).toBe(true);
    expect(inspectPortfolioTransactionJournalReplayCoverage(store.getState().transactionEvents || []).status).toBe('complete');
  });

  it('sets free cash without changing existing margin debt', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.setMarginDebt(587.81);

    store.setFreeCash(2500);

    expect(store.getState().cashCushion.freeCash).toBe(2500);
    expect(store.getState().cashBalance).toBe(2500);
    expect(store.getState().balance).toBe(-587.81);
  });

  it('rejects negative or non-finite free-cash values without changing state', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.setMarginDebt(500);
    const before = store.getState();

    expect(() => store.setFreeCash(-1)).toThrow('Free cash must be a finite non-negative amount.');
    expect(() => store.setFreeCash(Number.NaN)).toThrow('Free cash must be a finite non-negative amount.');
    expect(store.getState().balance).toBe(before.balance);
    expect(store.getState().cashCushion.freeCash).toBe(before.cashCushion.freeCash);
  });

  it('clears prior margin debt when a positive cash balance is entered', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();

    store.setMarginDebt(250);
    expect(store.getState().balance).toBe(-250);

    store.setCashBalance(500);
    expect(store.getState().balance).toBe(0);
    expect(store.getState().cashCushion.freeCash).toBe(500);
    expect(store.getState().cashBalance).toBe(500);

    store.setCashBalance(-125);
    expect(store.getState().balance).toBe(-125);
    expect(store.getState().cashCushion.freeCash).toBe(0);
    expect(store.getState().cashBalance).toBe(0);
  });


  it('rejects non-finite cash-balance inputs without changing committed state or storage', () => {
    const store = new PortfolioStore();
    expect(store.setCashBalance(500)).toBe(true);
    const previousState = store.getState();
    const previousSnapshot = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);

    expect(store.setCashBalance(Number.NaN)).toBe(false);
    expect(store.setCashBalance(Number.POSITIVE_INFINITY)).toBe(false);
    expect(store.setCashBalance(Number.NEGATIVE_INFINITY)).toBe(false);

    expect(store.getState()).toBe(previousState);
    expect(store.getState().cashCushion.freeCash).toBe(500);
    expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(previousSnapshot);
    expect(listener).not.toHaveBeenCalled();
  });

  it('ignores non-finite trade inputs without corrupting financial state', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.updateAssumptions({ commPerShare: 0, commVolumePct: 0, minCommOrder: 0, annualRate: 0, annualBorrowRate: 0 });
    store.setCashBalance(500);
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const before = store.getState();

    store.buyStock('MSFT', Number.POSITIVE_INFINITY, 100, '2026-10-15');
    store.buyStock('MSFT', 2, Number.NaN, '2026-10-15');
    store.sellStock('AAPL', 1, Number.POSITIVE_INFINITY, '2026-10-16');
    store.sellStock('AAPL', Number.NaN, 110, '2026-10-16');
    store.addCashStock('NVDA', Number.POSITIVE_INFINITY, 100);
    store.addCashStock('NVDA', 2, Number.NaN);
    store.updateTargetPrice('AAPL', Number.POSITIVE_INFINITY);

    expect(store.getState().positions).toEqual(before.positions);
    expect(store.getState().balance).toBe(before.balance);
    expect(store.getState().cashCushion).toEqual(before.cashCushion);
    expect(store.getState().closedTrades).toEqual(before.closedTrades);
  });

  it('uses free cash before borrowing and applies sale proceeds to debt before cash across FIFO tranches', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.updateAssumptions({ commPerShare: 0, commVolumePct: 0, minCommOrder: 0, annualRate: 0, annualBorrowRate: 0 });
    store.setCashBalance(250);

    store.buyStock('AAPL', 1, 100, '2026-10-14');
    expect(store.getState().cashCushion.freeCash).toBe(150);
    expect(store.getState().balance).toBe(0);

    store.buyStock('AAPL', 2, 100, '2026-10-15');
    expect(store.getState().cashCushion.freeCash).toBe(0);
    expect(store.getState().balance).toBe(-50);
    expect(store.getState().positions.AAPL.tranches).toHaveLength(2);

    store.sellStock('AAPL', 1, 120, '2026-10-16');
    expect(store.getState().positions.AAPL.tranches).toEqual([
      expect.objectContaining({ qty: 2, price: 100, date: '2026-10-15' })
    ]);
    expect(store.getState().balance).toBe(0);
    expect(store.getState().cashCushion.freeCash).toBe(70);

    store.sellStock('AAPL', 'ALL', 120, '2026-10-17');
    expect(store.getState().positions.AAPL).toBeUndefined();
    expect(store.getState().balance).toBe(0);
    expect(store.getState().cashCushion.freeCash).toBe(310);
  });

  it('allocates buy commissions from the FIFO tranche actually sold', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.updateAssumptions({
      commPerShare: 0,
      commissionPerShare: 0,
      commVolumePct: 0.01,
      commissionRatePct: 0.01,
      minCommOrder: 0,
      commissionMin: 0,
      annualRate: 0,
      annualBorrowRate: 0
    });
    store.setCashBalance(5_000);

    store.buyStock('AAPL', 1, 100, '2026-10-14');
    store.buyStock('AAPL', 1, 1_000, '2026-10-15');
    expect(store.getState().positions.AAPL?.tranches?.map((tranche) => tranche.buyCommission)).toEqual([1, 10]);

    store.sellStock('AAPL', 1, 200, '2026-10-16');

    expect(store.getState().closedTrades[0]?.commissions).toBe(3);
    expect(store.getState().positions.AAPL.commBuy).toBe(10);
    expect(store.getState().positions.AAPL.tranches).toEqual([
      expect.objectContaining({ qty: 1, price: 1_000, buyCommission: 10 })
    ]);
  });

  it('credits sale proceeds without deducting already-accrued margin interest twice', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();

    store.buyStock('AAPL', 1, 100, '2026-10-15');
    store.setMarginDebt(110);
    store.sellStock('AAPL', 'ALL', 120, '2026-10-16');

    // $120 proceeds - $1.20 sell commission - $110 debt = $8.80 free cash.
    // Accrued interest remains in the realized P&L record, not deducted twice.
    expect(store.getState().balance).toBe(0);
    expect(store.getState().cashCushion.freeCash).toBeCloseTo(8.8, 2);
    expect(store.getState().closedTrades[0].marginInterest).toBeGreaterThan(0);
  });

  it('allocates a one-shot position margin charge proportionally and never carries it into a later exit', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.updateAssumptions({
      commPerShare: 0,
      commVolumePct: 0,
      minCommOrder: 0,
      annualRate: 0,
      annualBorrowRate: 0
    });
    store.setCashBalance(1_000);
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const position = store.getState().positions.AAPL;
    store.setState({
      positions: {
        ...store.getState().positions,
        AAPL: { ...position, marginCharged: 10 }
      }
    });

    store.sellStock('AAPL', 1, 110, '2026-10-16');

    expect(store.getState().closedTrades[0].marginInterest).toBe(5);
    expect(store.getState().positions.AAPL.marginCharged).toBeUndefined();
    expect(store.getState().realizedMarginCharged).toBe(5);

    store.sellStock('AAPL', 'ALL', 110, '2026-10-17');

    expect(store.getState().closedTrades[0].marginInterest).toBe(0);
    expect(store.getState().realizedMarginCharged).toBe(5);
  });

  it('reconciles fractional partial exits using per-record cent rounding', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.updateAssumptions({
      commPerShare: 0,
      commVolumePct: 0,
      minCommOrder: 0,
      annualRate: 0,
      annualBorrowRate: 0
    });
    store.setCashBalance(100);
    store.buyStock('AAPL', 0.333, 10, '2026-10-15');

    store.sellStock('AAPL', 0.111, 12, '2026-10-16');

    expect(store.getState().closedTrades[0]).toMatchObject({
      shares: 0.111,
      grossProfit: 0.22,
      commissions: 0,
      marginInterest: 0,
      netProfit: 0.22
    });
    expect(store.getState().positions.AAPL.shares).toBeCloseTo(0.222, 10);
    expect(store.getState().positions.AAPL.tranches?.[0].qty).toBeCloseTo(0.222, 10);
    expect(store.getState().positions.AAPL.tranches?.[0].price).toBe(10);

    store.sellStock('AAPL', 'ALL', 12, '2026-10-17');

    expect(store.getState().closedTrades.map((trade) => trade.grossProfit)).toEqual([0.44, 0.22]);
    expect(store.getState().closedTrades.reduce((sum, trade) => sum + (trade.netProfit || 0), 0)).toBe(0.66);
    expect(store.getState().positions.AAPL).toBeUndefined();
  });

  it('applies proceeds from staged partial exits to margin debt before creating free cash', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.updateAssumptions({
      commPerShare: 0,
      commVolumePct: 0,
      minCommOrder: 0,
      annualRate: 0,
      annualBorrowRate: 0
    });
    store.buyStock('AAPL', 2, 100, '2026-10-15');

    expect(store.getState().balance).toBe(-200);

    store.sellStock('AAPL', 1, 110, '2026-10-16');

    expect(store.getState().balance).toBe(-90);
    expect(store.getState().cashCushion.freeCash).toBe(0);
    expect(store.getState().closedTrades[0].netProfit).toBe(10);

    store.sellStock('AAPL', 'ALL', 110, '2026-10-17');

    expect(store.getState().balance).toBe(0);
    expect(store.getState().cashCushion.freeCash).toBe(20);
    expect(store.getState().closedTrades.reduce((sum, trade) => sum + (trade.netProfit || 0), 0)).toBe(20);
  });

  it('returns to the combined desk after selling the final share of the active ticker', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.updateAssumptions({ commPerShare: 0, commVolumePct: 0, minCommOrder: 0, annualRate: 0, annualBorrowRate: 0 });

    store.buyStock('AAPL', 2, 100, '2026-10-15');
    expect(store.getState().activeView).toBe('AAPL');

    store.sellStock('AAPL', 'ALL', 110, '2026-10-16');

    expect(store.getState().positions.AAPL).toBeUndefined();
    expect(store.getState().activeView).toBe('COMBINED');
    expect(store.getState().selectedTicker).toBeNull();
  });

  it('refreshes guest LOTS tranche market values alongside Balance cash-holding quotes', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.importState({
      guestPortfolioSnapshot: {
        updatedAt: 1_000,
        tranches: [
          {
            id: 'AAPL:buy-1',
            ticker: 'AAPL',
            name: 'Apple',
            quantity: 2,
            marketPrice: 100,
            averagePrice: 90,
            marketValue: 200,
            purchasedAt: 100
          },
          {
            id: 'MSFT:buy-2',
            ticker: 'MSFT',
            name: 'Microsoft',
            quantity: 3,
            marketPrice: 200,
            averagePrice: 180,
            marketValue: 600,
            purchasedAt: 200
          }
        ]
      },
      cashCushion: {
        freeCash: 0,
        holdings: [{
          ticker: 'AAPL',
          shares: 2,
          price: 100,
          currentPrice: 100,
          averagePrice: 90,
          marketValue: 200
        }]
      }
    } as any);

    store.updateLiveQuote('AAPL', {
      price: 125,
      quoteSource: 'Yahoo',
      quoteUpdatedAt: 2_000,
      quoteDetails: { change: 5, changePercent: 4 },
      requestStartedAt: 1_900,
      requestSequence: 12
    });

    const state = store.getState();
    expect(state.cashCushion.holdings[0]).toMatchObject({
      ticker: 'AAPL',
      currentPrice: 125,
      price: 125,
      quoteDetails: { change: 5, changePercent: 4 }
    });
    expect(state.guestPortfolioSnapshot).toMatchObject({
      updatedAt: 1_000,
      tranches: [
        expect.objectContaining({
          id: 'AAPL:buy-1',
          marketPrice: 125,
          marketValue: 250,
          averagePrice: 90
        }),
        expect.objectContaining({
          id: 'MSFT:buy-2',
          marketPrice: 200,
          marketValue: 600
        })
      ]
    });
  });

  it('makes a new buy execution authoritative over an older live quote', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();

    store.buyStock('AAPL', 2, 100, '2026-10-15');
    store.updateLiveQuote('AAPL', {
      price: 110,
      quoteSource: 'Yahoo',
      quoteUpdatedAt: 123,
      quoteDetails: { change: 10 }
    });

    store.buyStock('AAPL', 1, 95, '2026-10-16');

    expect(store.getState().positions.AAPL).toMatchObject({
      shares: 3,
      currentPrice: 95,
      quoteSource: 'Trade input',
      quoteUpdatedAt: undefined,
      quoteDetails: undefined
    });

    const lastTradeAt = store.getState().positions.AAPL.lastTradeAt || Date.now();
    store.updateLiveQuote('AAPL', {
      price: 90,
      requestStartedAt: lastTradeAt - 1,
      quoteSource: 'Stale provider'
    });
    expect(store.getState().positions.AAPL.currentPrice).toBe(95);
  });

  it('ignores stale quote responses after a trade and never recreates a fully closed position', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();

    store.buyStock('AAPL', 5, 100, '2026-10-15');
    const lastTradeAt = store.getState().positions.AAPL.lastTradeAt || Date.now();

    store.updateLiveQuote('AAPL', {
      price: 90,
      requestStartedAt: lastTradeAt - 1
    });
    expect(store.getState().positions.AAPL.currentPrice).toBe(100);

    store.updateLiveQuote('AAPL', {
      price: 101,
      requestStartedAt: lastTradeAt + 1
    });
    expect(store.getState().positions.AAPL.currentPrice).toBe(101);

    store.updatePrice('AAPL', 105);
    const manualPriceAt = store.getState().positions.AAPL.lastTradeAt || Date.now();
    store.updateLiveQuote('AAPL', {
      price: 92,
      requestStartedAt: manualPriceAt - 1
    });
    expect(store.getState().positions.AAPL.currentPrice).toBe(105);

    store.sellStock('AAPL', 'ALL', 101, '2026-10-16');
    store.updateLiveQuote('AAPL', { price: 99 });

    expect(store.getState().positions.AAPL).toBeUndefined();
    expect(store.getState().holdings.some((holding) => holding.ticker === 'AAPL')).toBe(false);
  });

  it('adds cash holdings atomically and preserves a live quote when no manual price is supplied', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();

    expect(store.addCashHolding('msft', 2, 100)).toEqual({
      ticker: 'MSFT',
      shares: 2,
      price: 100
    });
    store.updateLiveQuote('MSFT', { price: 125, quoteSource: 'Yahoo' });

    store.addCashHolding('MSFT', 3, 0);

    expect(store.getState().cashCushion.holdings).toEqual([
      expect.objectContaining({
        ticker: 'MSFT',
        shares: 5,
        price: 125,
        currentPrice: 125
      })
    ]);
  });

  it('removes cash holdings through the store with case-insensitive ticker matching', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.addCashStock('MSFT', 2, 100);
    const listener = vi.fn();
    store.subscribe(listener);

    store.removeCashStock('msft');

    expect(store.getState().cashCushion.holdings).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('does not commit invalid tranche, cash-holding, or closed-trade removals', () => {
    const store = new PortfolioStore();
    store.importState({
      positions: {
        AAPL: {
          ticker: 'AAPL', shares: 2, currentPrice: 110, pt: 125, commBuy: 0,
          tranches: [
            { qty: 1, price: 100, date: '2026-10-01' },
            { qty: 1, price: 105, date: '2026-10-02' }
          ]
        }
      },
      cashCushion: { freeCash: 0, holdings: [{ ticker: 'MSFT', shares: 1, price: 20 }] },
      closedTrades: [{ ticker: 'AAPL', shares: 1, netProfit: 10 }]
    });
    const previousState = store.getState();
    const previousSnapshot = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);

    store.removeTranche('AAPL', 'MSFT-0');
    store.removeTranche('AAPL', 'AAPL-invalid');
    store.removeTranche('AAPL', 'AAPL-9');
    expect(store.removeCashStock('GOOG')).toBe(false);
    expect(store.removeCashStock(-1)).toBe(false);
    expect(store.removeCashStock(3)).toBe(false);
    store.deleteClosedTrade(-1);
    store.deleteClosedTrade(3);

    expect(store.getState()).toBe(previousState);
    expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(previousSnapshot);
    expect(listener).not.toHaveBeenCalled();

    store.removeTranche('AAPL', 'AAPL-0');
    expect(store.getState().positions.AAPL.shares).toBe(1);
    expect(store.getState().positions.AAPL.tranches).toHaveLength(1);

    store.deleteClosedTrade(0);
    expect(store.getState().closedTrades).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('sells cash-cushion shares atomically, paying debt before adding surplus cash', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.addCashStock('MSFT', 2, 100);
    store.updateAssumptions({ commPerShare: 0, commVolumePct: 0, minCommOrder: 1.2 });
    store.setMarginDebt(50);

    const result = store.sellCashHolding('msft', 1, 100);

    expect(result).toEqual({
      ticker: 'MSFT',
      sharesSold: 1,
      remainingShares: 1,
      netProceeds: 98.8,
      debtRepaid: 50,
      cashSurplus: 48.8
    });
    expect(store.getState().balance).toBe(0);
    expect(store.getState().cashCushion.freeCash).toBeCloseTo(48.8, 8);
    expect(store.getState().cashCushion.holdings).toEqual([
      expect.objectContaining({ ticker: 'MSFT', shares: 1 })
    ]);
    expect(store.getState().closedTrades).toHaveLength(0);
  });

  it('commits confirmed margin sales atomically while preserving closed-trade history', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.updateAssumptions({
      commPerShare: 0,
      commVolumePct: 0,
      minCommOrder: 0,
      annualRate: 0,
      annualBorrowRate: 0
    });
    store.buyStock('AAPL', 5, 100, '2026-10-01');
    const beforeSale = store.getState();
    const beforePosition = beforeSale.positions.AAPL;
    const beforeTranches = beforePosition.tranches?.map((tranche) => ({ ...tranche }));

    const partial = store.sellMarginPosition('aapl', 2, 120, Date.parse('2026-10-10'));
    expect(beforeSale.positions.AAPL).toBe(beforePosition);
    expect(beforePosition.tranches).toEqual(beforeTranches);
    expect(store.getState()).not.toBe(beforeSale);
    expect(partial).toMatchObject({
      ticker: 'AAPL',
      sharesSold: 2,
      remainingShares: 3,
      netProceeds: 240,
      debtRepaid: 240,
      cashSurplus: 0
    });
    expect(store.getState().positions.AAPL.shares).toBe(3);
    expect(store.getState().balance).toBe(-260);
    expect(store.getState().closedTrades).toHaveLength(1);

    const full = store.sellMarginPosition('AAPL', 3, 110, Date.parse('2026-10-16'));
    expect(full).toMatchObject({
      ticker: 'AAPL',
      sharesSold: 3,
      remainingShares: 0,
      netProceeds: 330,
      debtRepaid: 260,
      cashSurplus: 70
    });
    expect(store.getState().positions.AAPL).toBeUndefined();
    expect(store.getState().balance).toBe(0);
    expect(store.getState().cashCushion.freeCash).toBe(70);
    expect(store.getState().closedTrades).toHaveLength(2);
  });

  it('keeps terminal and AI-confirmed sales financially equivalent', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const terminalStore = new PortfolioStore();
    const aiStore = new PortfolioStore();
    const assumptions = {
      commPerShare: 0.012,
      commVolumePct: 0.0012,
      minCommOrder: 1.2,
      annualRate: 0.15,
      annualBorrowRate: 0.15,
      dayCountBasis: 365 as const
    };
    for (const store of [terminalStore, aiStore]) {
      store.updateAssumptions(assumptions);
      store.buyStock('AAPL', 2, 100, '2026-10-01');
      store.setMarginDebt(210);
      const currentPosition = store.getState().positions.AAPL;
      store.setState({
        positions: {
          ...store.getState().positions,
          AAPL: { ...currentPosition, marginCharged: 10 }
        }
      });
    }

    const closedAt = Date.parse('2026-10-10T12:00:00.000Z');
    terminalStore.sellStock('AAPL', 1, 120, '2026-10-10');
    const aiResult = aiStore.sellMarginPosition('AAPL', 1, 120, closedAt);

    expect(aiResult).toMatchObject({
      ticker: 'AAPL',
      sharesSold: 1,
      remainingShares: 1,
      netProceeds: 118.8,
      debtRepaid: 118.8,
      cashSurplus: 0
    });
    expect(aiStore.getState().balance).toBe(terminalStore.getState().balance);
    expect(aiStore.getState().cashCushion.freeCash).toBe(terminalStore.getState().cashCushion.freeCash);
    expect(aiStore.getState().positions.AAPL).toMatchObject({
      shares: 1,
      currentPrice: 100,
      commBuy: 0.6,
      tranches: [expect.objectContaining({ qty: 1, price: 100, buyCommission: 0.6 })]
    });
    expect(aiStore.getState().realizedMarginCharged).toBe(terminalStore.getState().realizedMarginCharged);
    expect(aiStore.getState().realizedMarginCharged).toBe(5);
    expect(aiStore.getState().positions.AAPL).not.toHaveProperty('marginCharged');
    expect(aiStore.getState().closedTrades[0]).toMatchObject({
      ticker: terminalStore.getState().closedTrades[0].ticker,
      shares: terminalStore.getState().closedTrades[0].shares,
      feesAndCommissions: terminalStore.getState().closedTrades[0].feesAndCommissions,
      marginInterest: terminalStore.getState().closedTrades[0].marginInterest,
      netProfit: terminalStore.getState().closedTrades[0].netProfit
    });
  });

  it('allocates buy commission FIFO and keeps confirmed-sale net P&L consistent', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.updateAssumptions({
      commPerShare: 0.012,
      commVolumePct: 0.0012,
      minCommOrder: 1.2,
      annualRate: 0,
      annualBorrowRate: 0
    });
    store.buyStock('AAPL', 2, 100, '2026-10-01');
    store.setMarginDebt(0);

    const result = store.sellMarginPosition('AAPL', 1, 120, Date.parse('2026-10-10'));

    expect(result).toMatchObject({
      sharesSold: 1,
      remainingShares: 1,
      netProceeds: 118.8,
      debtRepaid: 0,
      cashSurplus: 118.8
    });
    expect(store.getState().closedTrades[0]).toMatchObject({
      ticker: 'AAPL',
      shares: 1,
      netProfit: 18.2
    });
    expect(store.getState().closedTrades[0].feesAndCommissions).toBeCloseTo(1.8, 8);
    expect(store.getState().positions.AAPL.tranches).toEqual([
      expect.objectContaining({ qty: 1, price: 100, buyCommission: 0.6 })
    ]);
    expect(store.getState().positions.AAPL.commBuy).toBeCloseTo(0.6, 8);
  });

  it('blocks terminal and AI-confirmed sales when acquisition lots are missing, without mutating financial state', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.updateAssumptions({
      commPerShare: 0,
      commVolumePct: 0,
      minCommOrder: 0,
      annualRate: 0,
      annualBorrowRate: 0
    });
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const position = store.getState().positions.AAPL;
    store.setState({
      positions: {
        ...store.getState().positions,
        AAPL: { ...position, currentPrice: 500, tranches: [] }
      }
    });

    const before = store.getState();
    const beforeSnapshot = structuredClone(before);
    const listener = vi.fn();
    store.subscribe(listener);

    expect(() => store.sellStock('AAPL', 'ALL', 120, '2026-10-16'))
      .toThrow('Position has no cost-basis tranches');
    expect(() => store.sellMarginPosition('AAPL', 1, 120, Date.parse('2026-10-16')))
      .toThrow('Position has no cost-basis tranches');

    expect(store.getState()).toBe(before);
    expect(store.getState()).toEqual(beforeSnapshot);
    expect(store.getState().balance).toBe(beforeSnapshot.balance);
    expect(store.getState().cashCushion).toEqual(beforeSnapshot.cashCushion);
    expect(store.getState().closedTrades).toEqual(beforeSnapshot.closedTrades);
    expect(listener).not.toHaveBeenCalled();
  });

  it.each([
    {
      tranches: [{ qty: 1, price: 100 }],
      message: 'Recorded open shares (2) do not match tranche total (1)'
    },
    {
      tranches: [{ qty: 3, price: 100 }],
      message: 'Position tranche total (3) exceeds recorded open shares (2)'
    }
  ])('rejects sale when FIFO lots do not match the recorded share quantity', ({ tranches, message }) => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const position = store.getState().positions.AAPL;
    store.setState({
      positions: {
        ...store.getState().positions,
        AAPL: { ...position, tranches }
      }
    });
    const before = store.getState();
    const listener = vi.fn();
    store.subscribe(listener);

    expect(() => store.sellStock('AAPL', 1, 120, '2026-10-16')).toThrow(message);
    expect(store.getState()).toBe(before);
    expect(store.getState().positions.AAPL.shares).toBe(2);
    expect(store.getState().balance).toBe(before.balance);
    expect(store.getState().closedTrades).toEqual(before.closedTrades);
    expect(listener).not.toHaveBeenCalled();
  });

  it('rejects explicit lot commissions that exceed the recorded aggregate buy commission', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const position = store.getState().positions.AAPL;
    store.setState({
      positions: {
        ...store.getState().positions,
        AAPL: {
          ...position,
          commBuy: 0,
          tranches: [{ qty: 2, price: 100, buyCommission: 5 }]
        }
      }
    });
    const before = store.getState();

    expect(() => store.sellStock('AAPL', 1, 120, '2026-10-16'))
      .toThrow('Tranche entry commissions exceed the recorded position commission');
    expect(store.getState()).toBe(before);
    expect(store.getState().closedTrades).toHaveLength(0);
  });

  it('keeps legacy alias lots with trustworthy entry prices sellable', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const position = store.getState().positions.AAPL;
    store.setState({
      positions: {
        ...store.getState().positions,
        AAPL: {
          ...position,
          tranches: [{ shares: 2, entryPrice: 100, purchaseDate: '2026-10-15' } as any]
        }
      }
    });

    store.sellStock('AAPL', 1, 120, '2026-10-16');

    expect(store.getState().closedTrades[0]).toMatchObject({
      shares: 1,
      avgBuyPrice: 100,
      grossProfit: 20
    });
    expect(store.getState().positions.AAPL.tranches).toEqual([
      expect.objectContaining({ qty: 1, price: 100 })
    ]);
  });

  it('rejects invalid confirmed sale inputs without changing canonical state', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const before = store.getState();
    const listener = vi.fn();
    store.subscribe(listener);

    expect(store.sellMarginPosition('AAPL', 3, 120)).toBeNull();
    expect(store.sellMarginPosition('AAPL', 1, Number.NaN)).toBeNull();
    expect(store.getState()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });

  it('does not notify subscribers when a stale quote is rejected as a no-op', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');

    const before = store.getState();
    const listener = vi.fn();
    store.subscribe(listener);

    store.updateLiveQuote('AAPL', {
      price: 90,
      requestStartedAt: (before.positions.AAPL.lastTradeAt || Date.now()) - 1
    });

    expect(store.getState()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });

  it('refreshes freshness for an identical provider price while suppressing an exact duplicate observation', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const requestBase = Date.now() + 1_000;
    expect(store.updateLiveQuote('AAPL', {
      price: 110,
      quoteSource: 'Yahoo',
      quoteUpdatedAt: requestBase + 100,
      requestStartedAt: requestBase + 100,
      requestSequence: 1
    })).toBe(true);

    const beforeRefresh = store.getState();
    const listener = vi.fn();
    store.subscribe(listener);
    expect(store.updateLiveQuote('AAPL', {
      price: 110,
      quoteSource: 'Yahoo',
      quoteUpdatedAt: requestBase + 200,
      requestStartedAt: requestBase + 200,
      requestSequence: 2
    })).toBe(true);

    const refreshed = store.getState();
    expect(refreshed).not.toBe(beforeRefresh);
    expect(refreshed.positions.AAPL).toMatchObject({
      currentPrice: 110,
      quoteSource: 'Yahoo',
      quoteUpdatedAt: requestBase + 200,
      quoteRequestStartedAt: requestBase + 200,
      quoteRequestSequence: 2
    });
    expect(listener).toHaveBeenCalledOnce();

    expect(store.updateLiveQuote('AAPL', {
      price: 110,
      quoteSource: 'Yahoo',
      quoteUpdatedAt: requestBase + 200,
      requestStartedAt: requestBase + 200,
      requestSequence: 2
    })).toBe(false);
    expect(store.getState()).toBe(refreshed);
    expect(listener).toHaveBeenCalledOnce();
  });

  it('does not suppress an exact duplicate position quote while a guest projection is stale', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const requestAt = Date.now() + 1_000;

    expect(store.updateLiveQuote('AAPL', {
      price: 110,
      quoteSource: 'Yahoo',
      quoteUpdatedAt: requestAt,
      requestStartedAt: requestAt,
      requestSequence: 1
    })).toBe(true);

    store.setState({
      guestPortfolioSnapshot: {
        updatedAt: requestAt,
        tranches: [{
          id: 'guest-aapl',
          ticker: 'AAPL',
          name: 'Apple',
          quantity: 5,
          marketPrice: 100,
          averagePrice: 95,
          marketValue: 500,
          purchasedAt: requestAt
        }]
      }
    });

    expect(store.updateLiveQuote('AAPL', {
      price: 110,
      quoteSource: 'Yahoo',
      quoteUpdatedAt: requestAt,
      requestStartedAt: requestAt,
      requestSequence: 1
    })).toBe(true);
    expect(store.getState().guestPortfolioSnapshot?.tranches[0]).toMatchObject({
      marketPrice: 110,
      marketValue: 550
    });
  });

  it('keeps the newest quote request for positions and cash holdings when responses finish out of order', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();

    store.buyStock('AAPL', 2, 100, '2026-10-15');
    store.addCashStock('MSFT', 3, 200);
    store.setState({ cashStocks: [{ ticker: 'MSFT', shares: 3, currentPrice: 200 }] });
    const requestBase = Date.now() + 1000;

    store.updateLiveQuote('AAPL', { price: 110, requestStartedAt: requestBase + 200, quoteSource: 'Provider B' });
    store.updateLiveQuote('AAPL', { price: 105, requestStartedAt: requestBase + 100, quoteSource: 'Provider A' });
    expect(store.getState().positions.AAPL.currentPrice).toBe(110);
    expect(store.getState().positions.AAPL.quoteSource).toBe('Provider B');

    store.updateLiveQuote('MSFT', { price: 220, requestStartedAt: requestBase + 200, quoteSource: 'Provider B' });
    store.updateLiveQuote('MSFT', { price: 205, requestStartedAt: requestBase + 100, quoteSource: 'Provider A' });
    expect(store.getState().cashCushion.holdings.find((holding) => holding.ticker === 'MSFT')?.currentPrice).toBe(220);
  });

  it('returns whether the store actually accepted a quote update', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const requestStartedAt = Date.now() + 1_000;

    expect(store.updateLiveQuote('AAPL', {
      price: 110,
      requestStartedAt,
      quoteDetails: { sourceTimestamp: requestStartedAt, freshness: 'fresh' }
    })).toBe(true);
    expect(store.updateLiveQuote('AAPL', {
      price: 105,
      requestStartedAt: requestStartedAt - 1,
      quoteDetails: { sourceTimestamp: requestStartedAt - 1, freshness: 'fresh' }
    })).toBe(false);
  });

  it('preserves provider-reported daily movement when a WebSocket tick omits change fields', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    store.addCashStock('AAPL', 1, 100);
    const firstReceivedAt = Date.now() + 1_000;
    store.setState({
      cashStocks: [{ ticker: 'AAPL', shares: 1, currentPrice: 100 }],
      guestPortfolioSnapshot: {
        updatedAt: firstReceivedAt,
        tranches: [{
          id: 'AAPL:cash-1',
          ticker: 'AAPL',
          name: 'Apple',
          quantity: 1,
          marketPrice: 100,
          averagePrice: 90,
          marketValue: 100,
          purchasedAt: firstReceivedAt
        }]
      }
    });

    expect(store.updateLiveQuote('AAPL', {
      price: 100,
      quoteSource: 'Freedom TradeNet',
      quoteUpdatedAt: firstReceivedAt,
      requestStartedAt: firstReceivedAt,
      requestSequence: 100,
      quoteDetails: {
        transport: 'websocket',
        price: 100,
        previousClose: 102,
        change: -2,
        changePercent: -1.9607843137254901,
        freshness: 'fresh',
        sourceTimestamp: firstReceivedAt
      }
    })).toBe(true);

    const secondReceivedAt = firstReceivedAt + 1_000;
    expect(store.updateLiveQuote('AAPL', {
      price: 101,
      quoteSource: 'Freedom TradeNet',
      quoteUpdatedAt: secondReceivedAt,
      requestStartedAt: secondReceivedAt,
      requestSequence: 101,
      quoteDetails: {
        transport: 'websocket',
        price: 101,
        freshness: 'unknown',
        receivedAt: secondReceivedAt
      }
    })).toBe(true);

    const state = store.getState();
    expect(state.positions.AAPL).toMatchObject({
      currentPrice: 101,
      quoteDetails: {
        transport: 'websocket',
        price: 101,
        freshness: 'unknown',
        receivedAt: secondReceivedAt,
        previousClose: 102,
        change: -2,
        changePercent: -1.9607843137254901
      }
    });
    expect(state.positions.AAPL.quoteDetails?.sourceTimestamp).toBeUndefined();
    expect(state.cashCushion.holdings[0]).toMatchObject({
      currentPrice: 101,
      price: 101,
      quoteDetails: { change: -2, changePercent: -1.9607843137254901 }
    });
    expect(state.cashStocks?.[0]).toMatchObject({
      currentPrice: 101,
      quoteDetails: { change: -2, changePercent: -1.9607843137254901 }
    });
    expect(state.guestPortfolioSnapshot?.tranches[0]).toMatchObject({
      marketPrice: 101,
      marketValue: 101,
      quoteDetails: { change: -2, changePercent: -1.9607843137254901 }
    });
  });

  it('retains previous close as metadata without inferring movement after a market-date rollover', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const firstReceivedAt = Date.parse('2030-06-10T10:00:00-04:00');

    expect(store.updateLiveQuote('AAPL', {
      price: 110,
      quoteSource: 'Freedom TradeNet',
      quoteUpdatedAt: firstReceivedAt,
      requestStartedAt: firstReceivedAt,
      requestSequence: 200,
      quoteDetails: {
        transport: 'websocket',
        price: 110,
        previousClose: 100,
        change: 10,
        changePercent: 10,
        freshness: 'fresh',
        sourceTimestamp: firstReceivedAt,
        receivedAt: firstReceivedAt
      }
    })).toBe(true);

    const nextMarketDateReceivedAt = Date.parse('2030-06-11T10:00:00-04:00');
    expect(store.updateLiveQuote('AAPL', {
      price: 111,
      quoteSource: 'Freedom TradeNet',
      quoteUpdatedAt: nextMarketDateReceivedAt,
      requestStartedAt: nextMarketDateReceivedAt,
      requestSequence: 201,
      quoteDetails: {
        transport: 'websocket',
        price: 111,
        freshness: 'stale',
        sourceTimestamp: firstReceivedAt,
        receivedAt: nextMarketDateReceivedAt
      }
    })).toBe(true);

    const afterRollover = store.getState().positions.AAPL.quoteDetails;
    expect(afterRollover).not.toHaveProperty('previousClose');
    expect(afterRollover).not.toHaveProperty('change');
    expect(afterRollover).not.toHaveProperty('changePercent');
    expect(afterRollover).toMatchObject({
      transport: 'websocket',
      price: 111,
      freshness: 'stale',
      sourceTimestamp: firstReceivedAt,
      receivedAt: nextMarketDateReceivedAt
    });
    expect(afterRollover?.sourceTimestamp).toBe(firstReceivedAt);

    const refreshedAt = nextMarketDateReceivedAt + 1_000;
    expect(store.updateLiveQuote('AAPL', {
      price: 112,
      quoteSource: 'Freedom TradeNet',
      quoteUpdatedAt: refreshedAt,
      requestStartedAt: refreshedAt,
      requestSequence: 202,
      quoteDetails: {
        transport: 'websocket',
        price: 112,
        previousClose: 110,
        freshness: 'fresh',
        sourceTimestamp: refreshedAt,
        receivedAt: refreshedAt
      }
    })).toBe(true);

    expect(store.getState().positions.AAPL.quoteDetails).toMatchObject({
      price: 112,
      previousClose: 110
    });
    expect(store.getState().positions.AAPL.quoteDetails).not.toHaveProperty('change');
    expect(store.getState().positions.AAPL.quoteDetails).not.toHaveProperty('changePercent');
  });

  it('keeps the last provider-reported daily movement across midnight within one overnight trading date', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');

    const beforeMidnight = Date.parse('2030-06-10T23:30:00-04:00');
    expect(store.updateLiveQuote('AAPL', {
      price: 110,
      quoteSource: 'Freedom TradeNet',
      quoteUpdatedAt: beforeMidnight,
      requestStartedAt: beforeMidnight,
      requestSequence: 250,
      quoteDetails: {
        transport: 'websocket',
        price: 110,
        previousClose: 100,
        change: 10,
        changePercent: 10,
        freshness: 'fresh',
        sourceTimestamp: beforeMidnight,
        receivedAt: beforeMidnight
      }
    })).toBe(true);

    const afterMidnight = Date.parse('2030-06-11T00:30:00-04:00');
    expect(store.updateLiveQuote('AAPL', {
      price: 111,
      quoteSource: 'Freedom TradeNet',
      quoteUpdatedAt: afterMidnight,
      requestStartedAt: afterMidnight,
      requestSequence: 251,
      quoteDetails: {
        transport: 'websocket',
        price: 111,
        freshness: 'unknown',
        receivedAt: afterMidnight
      }
    })).toBe(true);

    expect(store.getState().positions.AAPL.quoteDetails).toMatchObject({
      price: 111,
      previousClose: 100,
      change: 10,
      changePercent: 10
    });
    expect(store.getState().positions.AAPL.quoteDetails?.sourceTimestamp).toBeUndefined();
    expect(store.getState().positions.AAPL.quoteDetails?.freshness).toBe('unknown');
  });

  it('does not carry an inferred daily move when quote session identity is unavailable', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');

    store.updateLiveQuote('AAPL', {
      price: 110,
      quoteSource: 'Freedom TradeNet',
      requestSequence: 300,
      quoteDetails: {
        price: 110,
        previousClose: 100,
        change: 10,
        changePercent: 10
      }
    });

    expect(store.updateLiveQuote('AAPL', {
      price: 111,
      quoteSource: 'Freedom TradeNet',
      requestSequence: 301,
      quoteDetails: { price: 111, freshness: 'unknown' }
    })).toBe(true);

    expect(store.getState().positions.AAPL.quoteDetails).not.toHaveProperty('change');
    expect(store.getState().positions.AAPL.quoteDetails).not.toHaveProperty('changePercent');
  });

  it('preserves last-known daily turnover across partial WebSocket ticks within the same session', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    store.addCashStock('AAPL', 1, 100);
    store.setState({
      cashStocks: [{ ticker: 'AAPL', shares: 1, currentPrice: 100 }]
    });
    const firstRequestStartedAt = Date.now() + 1_000;
    const firstSessionReceivedAt = Date.parse('2026-11-18T15:30:01-05:00');

    store.updateLiveQuote('AAPL', {
      price: 100,
      requestStartedAt: firstRequestStartedAt,
      quoteDetails: {
        transport: 'websocket',
        volumeValue: 9_100_000_000,
        currency: 'USD',
        lastTradeTime: '2026-11-18T15:30:00',
        serverTime: '2026-11-18 15:30:01.000',
        receivedAt: firstSessionReceivedAt
      }
    });

    store.updateLiveQuote('AAPL', {
      price: 101,
      requestStartedAt: firstRequestStartedAt + 1_000,
      quoteDetails: {
        transport: 'websocket',
        price: 101,
        freshness: 'unknown',
        receivedAt: firstSessionReceivedAt + 1_000,
        serverTime: '2026-11-18 15:30:02.000'
      }
    });

    const state = store.getState();
    expect(state.positions.AAPL.quoteDetails).toMatchObject({
      price: 101,
      volumeValue: 9_100_000_000,
      currency: 'USD',
      lastTradeTime: '2026-11-18T15:30:00',
      serverTime: '2026-11-18 15:30:02.000'
    });
    expect(state.cashCushion.holdings[0].quoteDetails).toMatchObject({
      volumeValue: 9_100_000_000,
      currency: 'USD'
    });
    expect(state.cashStocks?.[0].quoteDetails).toMatchObject({
      volumeValue: 9_100_000_000,
      currency: 'USD'
    });
  });

  it('clears daily turnover when the New York trading-date partition changes', () => {
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const firstRequestStartedAt = Date.now() + 1_000;
    const firstSessionReceivedAt = Date.parse('2026-12-13T20:59:59-05:00');

    store.updateLiveQuote('AAPL', {
      price: 100,
      requestStartedAt: firstRequestStartedAt,
      quoteDetails: {
        transport: 'websocket',
        volumeValue: 9_100_000_000,
        currency: 'USD',
        receivedAt: firstSessionReceivedAt,
        serverTime: '2026-12-13 20:59:59.000'
      }
    });

    store.updateLiveQuote('AAPL', {
      price: 101,
      requestStartedAt: firstRequestStartedAt + 2 * 60 * 1000,
      quoteDetails: {
        transport: 'websocket',
        price: 101,
        receivedAt: firstSessionReceivedAt + 2 * 60 * 1000,
        serverTime: '2026-12-13 21:01:59.000'
      }
    });

    expect(store.getState().positions.AAPL.quoteDetails).not.toHaveProperty('volumeValue');
    expect(store.getState().positions.AAPL.quoteDetails).toMatchObject({ currency: 'USD' });
  });

  it('rewrites the matching local ticker for every newly received WebSocket quote even when source time regresses', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();

    store.buyStock('AAPL', 2, 100, '2026-10-15');
    store.buyStock('MSFT', 3, 200, '2026-10-16');
    store.addCashStock('AAPL', 1, 100);
    store.setState({
      cashStocks: [
        { ticker: 'AAPL', shares: 1, currentPrice: 100 },
        { ticker: 'MSFT', shares: 2, currentPrice: 200 }
      ]
    });
    const listener = vi.fn();
    store.subscribe(listener);
    const firstReceivedAt = Date.now() + 1_000;
    const secondReceivedAt = firstReceivedAt + 1_000;

    expect(store.updateLiveQuote('AAPL', {
      price: 110,
      quoteSource: 'Freedom TradeNet',
      quoteUpdatedAt: firstReceivedAt,
      requestStartedAt: firstReceivedAt,
      requestSequence: 100,
      quoteDetails: {
        transport: 'websocket',
        sourceTimestamp: firstReceivedAt,
        freshness: 'fresh',
        bid: 109.9,
        ask: 110.1
      }
    })).toBe(true);

    // This q event arrived later, so its price and metadata must replace the
    // previously stored local quote even though its provider ltt regressed.
    expect(store.updateLiveQuote('AAPL', {
      price: 111.25,
      quoteSource: 'Freedom TradeNet',
      quoteUpdatedAt: secondReceivedAt,
      requestStartedAt: secondReceivedAt,
      requestSequence: 101,
      quoteDetails: {
        transport: 'websocket',
        sourceTimestamp: firstReceivedAt - 60_000,
        freshness: 'stale',
        bid: 111.2,
        ask: 111.3
      }
    })).toBe(true);

    const state = store.getState();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(state.positions.AAPL).toMatchObject({
      shares: 2,
      currentPrice: 111.25,
      quoteUpdatedAt: secondReceivedAt,
      quoteRequestStartedAt: secondReceivedAt,
      quoteRequestSequence: 101,
      quoteSource: 'Freedom TradeNet',
      tranches: [expect.objectContaining({ qty: 2, price: 100 })],
      quoteDetails: {
        transport: 'websocket',
        sourceTimestamp: firstReceivedAt - 60_000,
        freshness: 'stale',
        bid: 111.2,
        ask: 111.3
      }
    });
    expect(state.cashCushion.holdings.find((holding) => holding.ticker === 'AAPL'))
      .toMatchObject({ currentPrice: 111.25, price: 111.25 });
    expect(state.cashStocks?.find((holding) => holding.ticker === 'AAPL'))
      .toMatchObject({ currentPrice: 111.25, quoteUpdatedAt: secondReceivedAt });
    expect(state.positions.MSFT.currentPrice).toBe(200);
    expect(state.cashStocks?.find((holding) => holding.ticker === 'MSFT')?.currentPrice).toBe(200);
  });

  it('rejects an older market observation even when its request started later', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const requestStartedAt = Date.now() + 1_000;

    expect(store.updateLiveQuote('AAPL', {
      price: 110,
      requestStartedAt: requestStartedAt + 100,
      quoteDetails: { sourceTimestamp: requestStartedAt + 100, freshness: 'fresh' }
    })).toBe(true);
    const acceptedState = store.getState();

    expect(store.updateLiveQuote('AAPL', {
      price: 95,
      requestStartedAt: requestStartedAt + 200,
      quoteDetails: { sourceTimestamp: requestStartedAt + 50, freshness: 'stale' }
    })).toBe(false);
    expect(store.getState()).toBe(acceptedState);
    expect(store.getState().positions.AAPL).toMatchObject({
      currentPrice: 110,
      quoteDetails: { sourceTimestamp: requestStartedAt + 100 }
    });
  });

  it('accepts a later network quote even when its sequence is lower than a persisted sequence', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const requestBase = Date.now() + 1_000;

    store.updateLiveQuote('AAPL', {
      price: 110,
      requestStartedAt: requestBase + 200,
      requestSequence: 42,
      quoteSource: 'Older request'
    });
    store.updateLiveQuote('AAPL', {
      price: 115,
      requestStartedAt: requestBase + 300,
      requestSequence: 41,
      quoteSource: 'Newer request'
    });

    expect(store.getState().positions.AAPL).toMatchObject({
      currentPrice: 115,
      quoteSource: 'Newer request',
      quoteRequestStartedAt: requestBase + 300,
      quoteRequestSequence: 41
    });
  });

  it('rejects an earlier network quote even when its sequence is higher', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    const requestBase = Date.now() + 1_000;

    store.updateLiveQuote('AAPL', {
      price: 115,
      requestStartedAt: requestBase + 300,
      requestSequence: 41,
      quoteSource: 'Newer request'
    });
    store.updateLiveQuote('AAPL', {
      price: 110,
      requestStartedAt: requestBase + 200,
      requestSequence: 42,
      quoteSource: 'Older request'
    });

    expect(store.getState().positions.AAPL).toMatchObject({
      currentPrice: 115,
      quoteSource: 'Newer request',
      quoteRequestStartedAt: requestBase + 300,
      quoteRequestSequence: 41
    });
  });

  it('uses monotonic request sequence to reject out-of-order quotes started in the same millisecond', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.buyStock('AAPL', 2, 100, '2026-10-15');
    store.addCashStock('MSFT', 3, 200);
    const sameMillisecond = Date.now() + 5000;

    store.updateLiveQuote('AAPL', {
      price: 110,
      requestStartedAt: sameMillisecond,
      requestSequence: 42,
      quoteSource: 'Newer request'
    });
    store.updateLiveQuote('AAPL', {
      price: 105,
      requestStartedAt: sameMillisecond,
      requestSequence: 41,
      quoteSource: 'Older request'
    });
    expect(store.getState().positions.AAPL.currentPrice).toBe(110);
    expect(store.getState().positions.AAPL.quoteSource).toBe('Newer request');

    store.updateLiveQuote('MSFT', {
      price: 220,
      requestStartedAt: sameMillisecond,
      requestSequence: 42,
      quoteSource: 'Newer request'
    });
    store.updateLiveQuote('MSFT', {
      price: 205,
      requestStartedAt: sameMillisecond,
      requestSequence: 41,
      quoteSource: 'Older request'
    });
    expect(store.getState().cashCushion.holdings.find((holding) => holding.ticker === 'MSFT')?.currentPrice).toBe(220);
  });

  it('persists buys, partial sells, and full exits without resurrecting closed positions on reload', () => {
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();

    store.buyStock('aapl', 5, 100, '2026-10-01');
    const afterBuy = store.getState();
    expect(afterBuy.positions.AAPL.shares).toBe(5);
    expect(afterBuy.holdings.find((holding) => holding.ticker === 'AAPL')?.tranches)
      .toHaveLength(1);

    const afterBuyReload = new PortfolioStore().getState();
    expect(afterBuyReload.positions.AAPL.shares).toBe(5);
    expect(afterBuyReload.holdings.find((holding) => holding.ticker === 'AAPL')?.tranches)
      .toHaveLength(1);

    store.sellStock('AAPL', 2, 120, '2026-10-10');
    expect(store.getState().positions.AAPL.shares).toBe(3);
    expect(store.getState().positions.AAPL.tranches).toEqual([
      expect.objectContaining({ qty: 3, price: 100 })
    ]);
    expect(store.getState().closedTrades).toHaveLength(1);

    const afterPartialReload = new PortfolioStore().getState();
    expect(afterPartialReload.positions.AAPL.shares).toBe(3);
    expect(afterPartialReload.holdings.find((holding) => holding.ticker === 'AAPL')?.tranches)
      .toEqual([expect.objectContaining({ shares: 3, entryPrice: 100 })]);
    expect(afterPartialReload.closedTrades).toHaveLength(1);

    store.sellStock('AAPL', 'ALL', 130, '2026-10-16');
    expect(store.getState().positions.AAPL).toBeUndefined();
    expect(store.getState().holdings.some((holding) => holding.ticker === 'AAPL')).toBe(false);
    expect(store.getState().closedTrades).toHaveLength(2);

    const afterFullExitReload = new PortfolioStore().getState();
    expect(afterFullExitReload.positions.AAPL).toBeUndefined();
    expect(afterFullExitReload.holdings.some((holding) => holding.ticker === 'AAPL')).toBe(false);
    expect(afterFullExitReload.closedTrades).toHaveLength(2);

    // Repeated app/cloud synchronization may still pass a stale compatibility
    // snapshot. It must never turn that snapshot back into an active position.
    const reloadedStore = new PortfolioStore();
    reloadedStore.importState({
      holdings: [{
        ticker: 'AAPL',
        isMargin: true,
        currentPrice: 130,
        analystTarget: 110,
        tranches: [{
          id: 'stale-aapl',
          shares: 5,
          entryPrice: 100,
          purchaseDate: '2026-10-01'
        }]
      }]
    });
    expect(reloadedStore.getState().positions.AAPL).toBeUndefined();
    expect(reloadedStore.getState().holdings.some((holding) => holding.ticker === 'AAPL')).toBe(false);
    expect(reloadedStore.getState().closedTrades).toHaveLength(2);
  });
  it('can prepare a blank reset without persisting state before an atomic snapshot commit', () => {
    stored.set('portfolio_active_view', 'AAPL');
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    store.importState({ balance: -250, activeView: 'AAPL' });
    const previouslySavedState = stored.get('margin_portfolio_state_dynamic_v2');

    store.resetToBlankState(Date.parse('2026-10-31T00:00:00.000Z'), false);

    expect(store.getState().activeView).toBe('COMBINED');
    expect(store.getState().balance).toBe(0);
    expect(stored.get('portfolio_active_view')).toBe('COMBINED');
    expect(stored.get('margin_portfolio_state_dynamic_v2')).toBe(previouslySavedState);
  });

  it('restores the prior device desk when a reset cannot persist its portfolio snapshot', () => {
    const store = new PortfolioStore();
    store.importState({
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 2,
          currentPrice: 110,
          pt: 125,
          commBuy: 1,
          tranches: [{ qty: 2, price: 100, date: '2026-10-01' }]
        }
      }
    });
    store.setActiveView('AAPL');

    const committedState = store.getState();
    const committedSnapshot = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);

    vi.stubGlobal('localStorage', {
      getItem: (key: string) => sharedTestStorage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key === 'margin_portfolio_state_dynamic_v2') {
          throw new Error('quota exceeded');
        }
        sharedTestStorage.set(key, String(value));
      },
      removeItem: (key: string) => { sharedTestStorage.delete(key); }
    });

    expect(store.resetToBlankState(Date.parse('2026-10-31T00:00:00.000Z'))).toBe(false);

    expect(store.getState()).toBe(committedState);
    expect(store.getState().positions.AAPL?.shares).toBe(2);
    expect(store.getState().transactionEvents).toEqual(committedState.transactionEvents);
    expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(committedSnapshot);
    expect(sharedTestStorage.get('portfolio_active_view')).toBe('AAPL');
    expect(listener).not.toHaveBeenCalled();
  });

  it('resets portfolio-owned and broker-history state while retaining account settings', () => {
    stored.set('portfolio_active_view', 'AAPL');
    vi.stubGlobal('localStorage', localStorageMock);
    const store = new PortfolioStore();
    const originalRules = { ...store.getState().brokerAssumptions, annualBorrowRate: 0.12 };
    store.importState({
      positions: {
        AAPL: {
          ticker: 'AAPL', shares: 2, currentPrice: 110, pt: 125, commBuy: 1,
          tranches: [{ qty: 2, price: 100, date: '2026-10-01' }]
        }
      },
      balance: -250,
      cashCushion: { freeCash: 500, holdings: [{ ticker: 'MSFT', shares: 2, price: 20, currentPrice: 20 }] },
      closedTrades: [{ ticker: 'AAPL', shares: 1, netProfit: 10 }],
      brokerExecutedTrades: [{
        id: 'trade-1', ticker: 'AAPL', side: 'SELL', quantity: 1, price: 110,
        currency: 'USD', executedAt: '2026-10-10T10:00:00Z', tradeValue: 110,
        profit: 10, marginFee: null, commission: null, commissionCurrency: 'USD', raw: {}
      }],
      cashflows: [{ id: 'fee-1', date: '2026-10-01', type: 'interest', amount: -1 }],
      activeTrancheTypes: { AAPL: 'margin' } as any,
      activeTrancheMixes: { AAPL: { cashShares: 1, marginShares: 1 } } as any,
      activeTrancheGuestAssignments: { AAPL: 'guest-1' },
      guestPortfolioSnapshot: { updatedAt: 1, tranches: [] },
      brokerAccountInfo: { loaded: true, balances: [], positions: [], status: 'current', receivedAt: 1 },
      portfolioEquity: 250,
      portfolioEquityUpdatedAt: 1,
      cashStocks: [{ ticker: 'NVDA', shares: 1, price: 100 }] as any,
      tranches: [{ qty: 1, price: 100, date: '2026-10-01' }],
      closedHistory: [{ ticker: 'AAPL', shares: 1, netProfit: 10 }],
      selectedTicker: 'AAPL',
      apiKeys: { finnhub: 'keep-provider-setting' } as any,
      brokerAssumptions: originalRules,
      gatewaySecret: 'keep-active-session-secret'
    });
    expect(store.getState().activeView).toBe('AAPL');

    store.resetToBlankState(Date.parse('2026-10-31T00:00:00.000Z'));

    const state = store.getState();
    expect(state.activeView).toBe('COMBINED');
    expect(stored.get('portfolio_active_view')).toBe('COMBINED');
    expect(state.positions).toEqual({});
    expect(state.holdings).toEqual([]);
    expect(state.cashCushion).toEqual({ freeCash: 0, holdings: [] });
    expect(state.balance).toBe(0);
    expect(state.closedTrades).toEqual([]);
    expect(state.brokerExecutedTrades).toEqual([]);
    expect(state.cashflows).toEqual([]);
    expect(state.closedHistory).toEqual([]);
    expect(state.activeTrancheTypes).toEqual({});
    expect(state.activeTrancheMixes).toEqual({});
    expect(state.activeTrancheGuestAssignments).toEqual({});
    expect(state.guestPortfolioSnapshot).toBeUndefined();
    expect(state.brokerAccountInfo).toBeUndefined();
    expect(state.portfolioEquity).toBeUndefined();
    expect(state.portfolioEquityUpdatedAt).toBeUndefined();
    expect(state.cashStocks).toEqual([]);
    expect(state.tranches).toEqual([]);
    expect(state.selectedTicker).toBeNull();
    expect(state.apiKeys).toEqual({ finnhub: 'keep-provider-setting' });
    expect(state.brokerAssumptions.annualBorrowRate).toBe(0.12);
    expect(state.gatewaySecret).toBe('keep-active-session-secret');
  });
});


describe('atomic portfolio-store persistence', () => {
  const values = new Map<string, string>();
  let storageQuotaBytes = Number.POSITIVE_INFINITY;
  const storageMock = {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { values.set(key, String(value)); }),
    removeItem: vi.fn((key: string) => { values.delete(key); })
  };

  beforeEach(() => {
    values.clear();
    storageQuotaBytes = Number.POSITIVE_INFINITY;
    storageMock.getItem.mockClear();
    storageMock.setItem.mockClear();
    storageMock.removeItem.mockClear();
    storageMock.setItem.mockImplementation((key, value) => {
      const next = new Map(values);
      next.set(key, String(value));
      const usedBytes = Array.from(next.values()).reduce((total, item) => total + item.length * 2, 0);
      if (usedBytes > storageQuotaBytes) {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      }
      values.set(key, String(value));
    });
    vi.stubGlobal('localStorage', storageMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects generic closed-history writes before state, storage or subscribers change', () => {
    const store = new PortfolioStore();
    expect(store.setState({ balance: -100 })).toBe(true);
    const previousState = store.getState();
    const previousSnapshot = values.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);
    const candidateRows = [{
      id: 'generic-write-must-not-append',
      ticker: 'AAPL',
      shares: 1,
      netProfit: 10
    }] as ClosedTrade[];

    expect(store.setState({ closedTrades: candidateRows })).toBe(false);
    expect(store.getState()).toBe(previousState);
    expect(values.get('margin_portfolio_state_dynamic_v2')).toBe(previousSnapshot);
    expect(listener).not.toHaveBeenCalled();

    expect(store.setState({ balance: -999, closedTrades: candidateRows })).toBe(false);
    expect(store.getState()).toBe(previousState);
    expect(store.getState().balance).toBe(-100);
    expect(values.get('margin_portfolio_state_dynamic_v2')).toBe(previousSnapshot);
    expect(listener).not.toHaveBeenCalled();
  });

  it('does not publish an authoritative cloud snapshot when localStorage and IndexedDB recovery both fail', async () => {
    const store = new PortfolioStore();
    const previous = store.getState();
    const persistenceError = vi.fn();
    store.subscribePersistenceErrors(persistenceError);
    vi.stubGlobal('indexedDB', undefined);
    storageMock.setItem.mockImplementation(() => {
      throw new Error('quota exceeded');
    });

    try {
      const cloudSnapshot = {
        ...previous,
        balance: -625,
        activeView: 'AAPL'
      };
      await expect(store.replaceFromAuthoritativeCloudSnapshotWithRecovery(cloudSnapshot)).resolves.toBe(false);
      expect(store.getState()).toBe(previous);
      expect(store.getState().balance).toBe(previous.balance);
      expect(persistenceError).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('imports a large backup through the same store boundary within a 5 MiB mobile storage quota', () => {
    const store = new PortfolioStore();
    storageQuotaBytes = 5 * 1024 * 1024;
    const brokerBalances = Array.from({ length: 20_000 }, (_, index) => ({
      currency: 'USD',
      balanceType: 'cash',
      amount: 12_345.67 + index,
      source: 'synthetic-backup-test',
      note: 'Repeated provider account-balance evidence retained with the imported snapshot.'
    }));

    expect(store.importState({
      brokerAccountInfo: {
        loaded: true,
        balances: brokerBalances,
        positions: []
      } as unknown as PortfolioState['brokerAccountInfo']
    })).toBe(true);

    const persisted = values.get('margin_portfolio_state_dynamic_v2');
    expect(persisted?.startsWith('pt-state-lzss-v1:')).toBe(true);
    expect((persisted?.length ?? Infinity) * 2).toBeLessThan(storageQuotaBytes);
    expect(store.getState().brokerAccountInfo?.balances).toHaveLength(20_000);
    expect(store.getState().brokerAccountInfo?.balances[19_999]).toMatchObject({
      currency: 'USD',
      amount: 32_344.67,
      source: 'synthetic-backup-test'
    });
  });

  it('retains the previous snapshot and suppresses subscribers when the state write fails', () => {
    const store = new PortfolioStore();
    store.setState({ balance: -100 }, false);
    const previous = store.getState();
    const portfolioListener = vi.fn();
    const activeViewListener = vi.fn();
    const persistenceErrorListener = vi.fn();
    store.subscribe(portfolioListener);
    store.subscribeActiveView(activeViewListener);
    store.subscribePersistenceErrors(persistenceErrorListener);

    storageMock.setItem.mockImplementation(() => { throw new Error('quota exceeded'); });

    expect(store.setState({ balance: -500, activeView: 'AAPL' })).toBe(false);
    expect(store.getState()).toBe(previous);
    expect(store.getState().balance).toBe(-100);
    expect(store.getState().activeView).not.toBe('AAPL');
    expect(portfolioListener).not.toHaveBeenCalled();
    expect(activeViewListener).not.toHaveBeenCalled();
    expect(persistenceErrorListener).toHaveBeenCalledTimes(1);
    expect(persistenceErrorListener).toHaveBeenCalledWith(
      'Could not save portfolio changes. The current portfolio remains open; export a backup before reloading.'
    );
  });

  it('only restores a snapshot reference previously committed by this store', () => {
    const store = new PortfolioStore();
    const previous = store.getState();
    expect(store.setState({ balance: -100 })).toBe(true);
    expect(store.getState().balance).toBe(-100);

    expect(store.restoreInMemorySnapshot(previous)).toBe(true);
    expect(store.getState().balance).toBe(0);
    expect(store.restoreInMemorySnapshot({ ...previous })).toBe(false);
  });

  it('writes the candidate snapshot before publishing it to subscribers', () => {
    const store = new PortfolioStore();
    const listener = vi.fn((state) => {
      const saved = JSON.parse(values.get('margin_portfolio_state_dynamic_v2') || '{}');
      expect(saved.balance).toBe(state.balance);
    });
    store.subscribe(listener);

    expect(store.setState({ balance: -725 })).toBe(true);
    expect(store.getState().balance).toBe(-725);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(values.has('margin_portfolio_state_dynamic_v2')).toBe(true);
  });

  it('continues to publish explicitly non-persistent updates without touching storage', () => {
    const store = new PortfolioStore();
    const listener = vi.fn();
    store.subscribe(listener);
    storageMock.setItem.mockClear();

    expect(store.setState({ balance: -250 }, false)).toBe(true);
    expect(store.getState().balance).toBe(-250);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(storageMock.setItem).not.toHaveBeenCalled();
  });

  it('recovers cleanly after a failed storage commit', () => {
    const store = new PortfolioStore();
    const listener = vi.fn();
    store.subscribe(listener);

    storageMock.setItem.mockImplementation(() => {
      throw new Error('temporary quota failure');
    });
    expect(store.setState({ balance: -200 })).toBe(false);
    expect(store.getState().balance).toBe(0);
    expect(listener).not.toHaveBeenCalled();

    storageMock.setItem.mockImplementation((key, value) => {
      values.set(key, String(value));
    });
    expect(store.setState({ balance: -300 })).toBe(true);
    expect(store.getState().balance).toBe(-300);
    expect(JSON.parse(values.get('margin_portfolio_state_dynamic_v2') || '{}').balance).toBe(-300);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('returns failed commits for debt, rollover, and broker-assumption mutations', () => {
    const store = new PortfolioStore();
    store.setState({
      balance: -100,
      lastRolloverTimestamp: Date.parse('2026-11-02T00:00:00.000Z')
    }, false);
    const previous = store.getState();
    storageMock.setItem.mockImplementation(() => {
      throw new Error('quota exceeded');
    });

    expect(store.setMarginDebt(500)).toBe(false);
    expect(store.setLastRolloverTimestamp(Date.now())).toBe(false);
    expect(store.applyRollover(550, 50, Date.now(), true)).toBe(false);
    expect(store.updateAssumptions({ annualBorrowRate: 0.2 })).toBe(false);
    expect(store.getState()).toBe(previous);
    expect(store.getState().balance).toBe(-100);
  });

  it('rolls back the portfolio snapshot when broker rules cannot be saved', () => {
    const store = new PortfolioStore();
    expect(store.updateAssumptions({ annualBorrowRate: 0.12 })).toBe(true);
    const previousState = store.getState();
    const previousPortfolioSnapshot = values.get('margin_portfolio_state_dynamic_v2');
    const previousBrokerRules = values.get('tradernet_rules_v1');
    const listener = vi.fn();
    const persistenceErrorListener = vi.fn();
    store.subscribe(listener);
    store.subscribePersistenceErrors(persistenceErrorListener);

    storageMock.setItem.mockImplementation((key, value) => {
      if (key === 'tradernet_rules_v1') throw new Error('broker rules quota exceeded');
      values.set(key, String(value));
    });

    expect(store.updateAssumptions({ annualBorrowRate: 0.2 })).toBe(false);
    expect(store.getState()).toBe(previousState);
    expect(values.get('margin_portfolio_state_dynamic_v2')).toBe(previousPortfolioSnapshot);
    expect(values.get('tradernet_rules_v1')).toBe(previousBrokerRules);
    expect(listener).not.toHaveBeenCalled();
    expect(persistenceErrorListener).toHaveBeenCalledTimes(1);
  });

  it('publishes compact portfolio state even when the legacy local history fallback is full', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const store = new PortfolioStore();
    store.setState({ balance: -100 }, false);
    const listener = vi.fn();
    const persistenceErrorListener = vi.fn();
    store.subscribe(listener);
    store.subscribePersistenceErrors(persistenceErrorListener);

    storageMock.setItem.mockImplementation((key, value) => {
      if (key === 'portfolio_closed_history_v1') throw new Error('history quota exceeded');
      values.set(key, String(value));
    });

    expect(store.setState({
      balance: -300,
      brokerExecutedTrades: [{ id: 'new-execution', ticker: 'AAPL', side: 'BUY' }] as any
    })).toBe(true);
    await flushSavedHistoryPersistence();

    expect(store.getState().balance).toBe(-300);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(persistenceErrorListener).not.toHaveBeenCalled();
    expect(JSON.parse(values.get('margin_portfolio_state_dynamic_v2')!).balance).toBe(-300);
    expect(values.has('portfolio_closed_history_v1')).toBe(false);
  });
});

describe('portfolio store subscriber failure isolation', () => {
  it('publishes pending confirmation state as transient without writing a portfolio snapshot', () => {
    const setItem = vi.spyOn(sharedLocalStorage, 'setItem');
    const store = new PortfolioStore();
    const listener = vi.fn();
    store.subscribe(listener);
    setItem.mockClear();

    store.setPendingMutation(null);

    expect(setItem).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][1]).toBe('derived');
    setItem.mockRestore();
  });

  it('continues notifying state subscribers when an earlier subscriber throws', () => {
    const store = new PortfolioStore();
    const error = new Error('broken state subscriber');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const laterSubscriber = vi.fn();

    store.subscribe(() => {
      throw error;
    });
    store.subscribe(laterSubscriber);

    try {
      expect(store.setState({ balance: -125 })).toBe(true);
      expect(store.getState().balance).toBe(-125);
      expect(laterSubscriber).toHaveBeenCalledTimes(1);
      expect(laterSubscriber).toHaveBeenCalledWith(store.getState(), 'durable');
      expect(consoleError).toHaveBeenCalledOnce();
      expect(JSON.parse(String(consoleError.mock.calls[0][0]))).toEqual({
        type: 'client_diagnostic',
        category: 'portfolio-store',
        errorClass: 'generic-error'
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it('continues notifying active-view subscribers when an earlier subscriber throws', () => {
    const store = new PortfolioStore();
    const error = new Error('broken active-view subscriber');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const laterSubscriber = vi.fn();

    store.subscribeActiveView(() => {
      throw error;
    });
    store.subscribeActiveView(laterSubscriber);

    try {
      expect(() => store.setActiveView('SETTINGS')).not.toThrow();
      expect(store.getState().activeView).toBe('SETTINGS');
      expect(laterSubscriber).toHaveBeenCalledTimes(1);
      expect(laterSubscriber).toHaveBeenCalledWith('SETTINGS');
      expect(consoleError).toHaveBeenCalledOnce();
      expect(JSON.parse(String(consoleError.mock.calls[0][0]))).toEqual({
        type: 'client_diagnostic',
        category: 'portfolio-store',
        errorClass: 'generic-error'
      });
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('portfolio import boundary validation', () => {
  it('rejects malformed top-level containers without replacing the committed portfolio', () => {
    const store = new PortfolioStore();
    store.importState({
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 2,
          currentPrice: 190,
          pt: 210,
          commBuy: 1,
          tranches: [{ qty: 2, price: 180, date: '2026-10-01' }]
        }
      },
      balance: -250,
      closedTrades: [{ ticker: 'MSFT', shares: 1, netProfit: 20 }]
    });

    const previousState = store.getState();
    const previousSnapshot = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);

    const malformedImports: unknown[] = [
      null,
      [],
      { positions: null },
      { positions: [] },
      { positions: undefined },
      { cashCushion: null },
      { cashCushion: undefined },
      { closedTrades: undefined },
      { apiKeys: undefined },
      { brokerAssumptions: undefined },
      { cashCushion: { holdings: {} } },
      { closedTrades: {} },
      { brokerExecutedTrades: {} },
      { cashflows: {} },
      { apiKeys: [] },
      { guestPortfolioSnapshot: { updatedAt: 1, tranches: {} } },
      { brokerAccountInfo: { balances: {}, positions: [] } }
    ];

    for (const malformed of malformedImports) {
      expect(store.importState(malformed as Partial<import('../types/portfolio').PortfolioState>)).toBe(false);
      expect(store.getState()).toBe(previousState);
      expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(previousSnapshot);
    }

    expect(store.getState().positions.AAPL.shares).toBe(2);
    expect(store.getState().closedTrades).toEqual([
      { ticker: 'MSFT', shares: 1, netProfit: 20 }
    ]);
    expect(listener).not.toHaveBeenCalled();
  });



  it('rejects duplicate journal identities during import without mutating state, storage or subscribers', () => {
    const store = new PortfolioStore();
    expect(store.importState({ balance: -250 })).toBe(true);
    const previousState = store.getState();
    const previousSnapshot = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);

    const eventAt = Date.parse('2026-11-16T09:00:00.000Z');
    const duplicateIdFirst = createPortfolioTransactionEvent({
      type: 'cash.adjustment',
      effectiveAt: eventAt,
      cashDelta: 100
    }, { eventId: 'import-duplicate-event-id', idempotencyKey: 'import-duplicate-id-key-a' });
    const duplicateIdSecond = createPortfolioTransactionEvent({
      type: 'cash.adjustment',
      effectiveAt: eventAt + 1,
      cashDelta: 125
    }, { eventId: 'import-duplicate-event-id', idempotencyKey: 'import-duplicate-id-key-b' });
    const duplicateKeyFirst = createPortfolioTransactionEvent({
      type: 'cash.adjustment',
      effectiveAt: eventAt,
      cashDelta: 50
    }, { eventId: 'import-duplicate-key-event-a', idempotencyKey: 'import-duplicate-key' });
    const duplicateKeySecond = createPortfolioTransactionEvent({
      type: 'cash.adjustment',
      effectiveAt: eventAt + 1,
      cashDelta: 75
    }, { eventId: 'import-duplicate-key-event-b', idempotencyKey: 'import-duplicate-key' });

    for (const transactionEvents of [
      [duplicateIdFirst, duplicateIdSecond],
      [duplicateKeyFirst, duplicateKeySecond]
    ]) {
      expect(store.importState({
        balance: -900,
        transactionEvents
      })).toBe(false);
      expect(store.getState()).toBe(previousState);
      expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(previousSnapshot);
    }

    expect(store.getState().balance).toBe(-250);
    expect(store.getState().transactionEvents).toEqual(previousState.transactionEvents);
    expect(listener).not.toHaveBeenCalled();
  });

  it('accepts and restores fee corrections when sale, cashflow and canonical snapshots agree', () => {
    const store = new PortfolioStore();
    const { sale, before, after, cashflows } = createClosedHistoryFeeAuditImportFixture();
    expect(store.importState({ transactionEvents: [sale], closedTrades: [before], cashflows })).toBe(true);

    const audit = buildClosedHistoryFeeAuditUpdate(
      store.getState().transactionEvents || [], [before], [after], cashflows, 1_800_000_000_000
    );
    expect(audit.appendedCount).toBe(1);
    expect(store.importState({
      transactionEvents: audit.transactionEvents,
      closedTrades: audit.closedTrades,
      cashflows
    })).toBe(true);

    const correction = store.getState().transactionEvents?.find(event => event.historyFeeCorrection);
    expect(correction).toBeDefined();
    expect(inspectPortfolioTransactionJournalReplayCoverage(store.getState().transactionEvents || [])
      .findings.find(finding => finding.eventId === correction?.id))
      .toMatchObject({ disposition: 'audit-only' });

    const restored = new PortfolioStore();
    expect(inspectPortfolioTransactionJournalReplayCoverage(restored.getState().transactionEvents || [])
      .findings.find(finding => finding.eventId === correction?.id))
      .toMatchObject({ disposition: 'audit-only' });
  });

  it('rejects fee-correction restore when the canonical closed-trade row is missing', () => {
    const { sale, before, after, cashflows } = createClosedHistoryFeeAuditImportFixture();
    const audit = buildClosedHistoryFeeAuditUpdate([sale], [before], [after], cashflows, 1_800_000_000_000);
    expect(audit.appendedCount).toBe(1);

    const store = new PortfolioStore();
    const previousState = store.getState();
    const previousSnapshot = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);

    expect(store.importState({
      transactionEvents: audit.transactionEvents,
      closedTrades: [],
      cashflows
    })).toBe(false);
    expect(store.getState()).toBe(previousState);
    expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(previousSnapshot);
    expect(listener).not.toHaveBeenCalled();
  });

  it('preserves archived fee-correction history when importing an explicitly reset workspace', () => {
    const store = new PortfolioStore();
    const { sale, before, after, cashflows } = createClosedHistoryFeeAuditImportFixture();
    expect(store.importState({ transactionEvents: [sale], closedTrades: [before], cashflows })).toBe(true);
    const audit = buildClosedHistoryFeeAuditUpdate(
      store.getState().transactionEvents || [], [before], [after], cashflows, 1_800_000_000_000
    );
    expect(audit.appendedCount).toBe(1);
    expect(store.importState({
      transactionEvents: audit.transactionEvents,
      closedTrades: audit.closedTrades,
      cashflows
    })).toBe(true);

    expect(store.resetToBlankState(1_800_000_000_100, false, { recordedAt: 1_800_000_000_100 })).toBe(true);
    expect(store.getState().closedTrades).toEqual([]);
    expect(store.getState().cashflows).toEqual([]);
    expect(store.getState().transactionEvents?.some(event => event.historyFeeCorrection)).toBe(true);

    expect(store.importState({ closedTrades: [], cashflows: [] })).toBe(true);
  });

  it('rejects restored fee corrections with broken revision links before committing any portfolio data', () => {
    const store = new PortfolioStore();
    const { sale, before, after, cashflows } = createClosedHistoryFeeAuditImportFixture();
    expect(store.importState({ transactionEvents: [sale], closedTrades: [before], cashflows })).toBe(true);

    const audit = buildClosedHistoryFeeAuditUpdate(
      store.getState().transactionEvents || [], [before], [after], cashflows, 1_800_000_000_000
    );
    expect(audit.appendedCount).toBe(1);
    const validCorrection = audit.transactionEvents.find(event => event.historyFeeCorrection);
    expect(validCorrection).toBeDefined();
    const brokenCorrection = {
      ...validCorrection!,
      id: 'broken-import-fee-correction',
      historyFeeCorrection: {
        ...validCorrection!.historyFeeCorrection!,
        revisionOfEventId: 'missing-prior-correction'
      }
    };

    const previousState = store.getState();
    const previousSnapshot = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);

    expect(store.importState({
      transactionEvents: [brokenCorrection],
      closedTrades: audit.closedTrades,
      cashflows
    })).toBe(false);
    expect(store.getState()).toBe(previousState);
    expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(previousSnapshot);
    expect(listener).not.toHaveBeenCalled();
  });

  it('rejects fee-correction imports whose allocations refer to missing source cashflows', () => {
    const store = new PortfolioStore();
    const { sale, before, after, cashflows } = createClosedHistoryFeeAuditImportFixture();
    expect(store.importState({ transactionEvents: [sale], closedTrades: [before], cashflows })).toBe(true);
    const audit = buildClosedHistoryFeeAuditUpdate(
      store.getState().transactionEvents || [], [before], [after], cashflows, 1_800_000_000_000
    );
    const validCorrection = audit.transactionEvents.find(event => event.historyFeeCorrection)!;
    const brokenCorrection = {
      ...validCorrection,
      id: 'missing-cashflow-import-correction',
      historyFeeCorrection: {
        ...validCorrection.historyFeeCorrection!,
        after: {
          ...validCorrection.historyFeeCorrection!.after,
          cashflowAllocations: [{ cashflowId: 'missing-cashflow', amount: 1 }]
        }
      }
    };

    const previousState = store.getState();
    expect(store.importState({
      transactionEvents: [brokenCorrection],
      closedTrades: audit.closedTrades,
      cashflows
    })).toBe(false);
    expect(store.getState()).toBe(previousState);
  });

  it('continues to support valid partial imports without clearing omitted portfolio fields', () => {
    const store = new PortfolioStore();
    store.importState({
      positions: {
        GOOGL: {
          ticker: 'GOOGL',
          shares: 3,
          currentPrice: 300,
          pt: 350,
          commBuy: 0,
          tranches: [{ qty: 3, price: 280, date: '2026-10-02' }]
        }
      },
      closedTrades: [{ ticker: 'AAPL', shares: 1, netProfit: 15 }]
    });

    expect(store.importState({ balance: -75 })).toBe(true);

    expect(store.getState().balance).toBe(-75);
    expect(store.getState().positions.GOOGL.shares).toBe(3);
    expect(store.getState().closedTrades).toEqual([
      { ticker: 'AAPL', shares: 1, netProfit: 15 }
    ]);
  });
});

describe('explicit workspace replacement', () => {
  beforeEach(() => {
    sharedTestStorage.clear();
    vi.stubGlobal('localStorage', sharedLocalStorage);
  });

  it('replaces the prior journal instead of merging history from another workspace', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 1, 100, '2026-11-01')).toBe(true);
    expect(store.getState().transactionEvents).toHaveLength(1);

    const prior = store.getState();
    const replacement: PortfolioState = {
      ...prior,
      positions: {},
      cashCushion: { freeCash: 0, holdings: [] },
      cashBalance: 0,
      balance: 0,
      closedTrades: [],
      closedHistory: [],
      brokerExecutedTrades: [],
      cashflows: [],
      transactionEvents: [],
      corporateActionEvents: [],
      marketHistoryCorrections: []
    };

    expect(store.replaceWorkspace(replacement, false)).toBe(true);
    expect(store.getState().positions).toEqual({});
    expect(store.getState().transactionEvents).toEqual([]);
    expect(store.getState().corporateActionEvents).toEqual([]);
    expect(store.getState().marketHistoryCorrections).toEqual([]);
  });
});



describe('confirmed cloud snapshot replacement', () => {
  beforeEach(() => {
    sharedTestStorage.clear();
    vi.stubGlobal('localStorage', sharedLocalStorage);
  });

  it('replaces a conflicting local journal only through the confirmed cloud-pull boundary', () => {
    const store = new PortfolioStore();
    const localEvent = createPortfolioTransactionEvent({
      type: 'portfolio.reset',
      effectiveAt: 1_000,
      note: 'Local event'
    }, { eventId: 'shared-cloud-conflict-event', recordedAt: 1_001 });
    const cloudEvent = createPortfolioTransactionEvent({
      type: 'portfolio.reset',
      effectiveAt: 2_000,
      note: 'Cloud event'
    }, { eventId: 'shared-cloud-conflict-event', recordedAt: 2_001 });

    expect(store.importState({ transactionEvents: [localEvent] })).toBe(true);
    expect(store.importState({ transactionEvents: [cloudEvent] })).toBe(false);
    expect(store.getState().transactionEvents).toEqual([localEvent]);

    const previousBalance = store.getState().balance;
    const replacement: PortfolioState = {
      ...store.getState(),
      positions: {},
      balance: previousBalance,
      transactionEvents: [cloudEvent]
    };
    expect(store.replaceFromConfirmedCloudPull(replacement)).toBe(true);
    expect(store.getState().transactionEvents).toEqual([cloudEvent]);
    expect(store.getState().balance).toBe(previousBalance);
  });

  it('replaces a conflicting local journal with an authoritative cloud journal', () => {
    const store = new PortfolioStore();
    const localEvent = createPortfolioTransactionEvent({
      type: 'portfolio.reset',
      effectiveAt: 1_000,
      note: 'Local event'
    }, { eventId: 'authoritative-cloud-conflict-event', recordedAt: 1_001 });
    const cloudEvent = createPortfolioTransactionEvent({
      type: 'portfolio.reset',
      effectiveAt: 2_000,
      note: 'Cloud event'
    }, { eventId: 'authoritative-cloud-conflict-event', recordedAt: 2_001 });

    expect(store.importState({ transactionEvents: [localEvent] })).toBe(true);
    const cloudSnapshot = {
      ...store.getState(),
      positions: {},
      transactionEvents: [cloudEvent]
    };

    expect(store.replaceFromAuthoritativeCloudSnapshot(cloudSnapshot)).toBe(true);
    expect(store.getState().transactionEvents).toEqual([cloudEvent]);
  });
  it('keeps credentials device-local during same-workspace cloud adoption only', async () => {
    const store = new PortfolioStore();
    const localApiKeys = {
      finnhub: 'local-finnhub',
      gemini: 'local-gemini',
      gistToken: 'local-github-pat'
    };
    const legacyCloudApiKeys = {
      finnhub: 'cloud-finnhub',
      gemini: 'cloud-gemini',
      gistToken: 'cloud-github-pat'
    };
    const localGatewaySecret = 'local-device-gateway-secret';

    expect(store.importState({
      apiKeys: localApiKeys,
      gatewaySecret: localGatewaySecret
    } as Partial<PortfolioState>)).toBe(true);

    const cloudSnapshot = (): PortfolioState => ({
      ...store.getState(),
      positions: {},
      apiKeys: legacyCloudApiKeys,
      gatewaySecret: 'legacy-cloud-gateway-secret'
    });

    expect(store.replaceFromAuthoritativeCloudSnapshot(cloudSnapshot())).toBe(true);
    expect(store.getState().apiKeys).toEqual(localApiKeys);
    expect(store.getState().gatewaySecret).toBe(localGatewaySecret);

    expect(store.replaceFromConfirmedCloudPull(cloudSnapshot())).toBe(true);
    expect(store.getState().apiKeys).toEqual(localApiKeys);
    expect(store.getState().gatewaySecret).toBe(localGatewaySecret);

    await expect(
      store.replaceFromAuthoritativeCloudSnapshotWithRecovery(cloudSnapshot())
    ).resolves.toBe(true);
    expect(store.getState().apiKeys).toEqual(localApiKeys);
    expect(store.getState().gatewaySecret).toBe(localGatewaySecret);

    expect(store.replaceWorkspace({
      ...store.getState(),
      apiKeys: {},
      gatewaySecret: ''
    }, false)).toBe(true);
    expect(store.getState().apiKeys).toEqual({});
    expect(store.getState().gatewaySecret).toBe('');
  });
});

describe('portfolio transaction journal integration', () => {
  beforeEach(() => {
    sharedTestStorage.clear();
    vi.stubGlobal('localStorage', sharedLocalStorage);
  });

  it('merges older backup and cloud journals without removing locally committed events', () => {
    const store = new PortfolioStore();
    const localEvent = createPortfolioTransactionEvent({
      type: 'portfolio.reset',
      effectiveAt: 2_000,
      note: 'Local reset'
    }, { eventId: 'local-reset-event', recordedAt: 2_001 });
    const olderRestoredEvent = createPortfolioTransactionEvent({
      type: 'portfolio.reset',
      effectiveAt: 1_000,
      note: 'Earlier backup reset'
    }, { eventId: 'backup-reset-event', recordedAt: 1_001 });

    // Keep financial fields unchanged so import normalization does not append
    // legitimate reconciliation events to this journal-merge-only fixture.
    expect(store.importState({ activeView: 'SETTINGS', transactionEvents: [localEvent] })).toBe(true);
    expect(store.importState({ activeView: 'COMBINED', transactionEvents: [olderRestoredEvent] })).toBe(true);
    expect(store.getState().activeView).toBe('COMBINED');
    expect(store.getState().transactionEvents?.map((event) => event.id)).toEqual([
      'backup-reset-event',
      'local-reset-event'
    ]);

    // Legacy backups without a journal may replace the snapshot, but never erase
    // financial events already committed on this device.
    expect(store.importState({ activeView: 'SETTINGS' })).toBe(true);
    const expectedIds = ['backup-reset-event', 'local-reset-event'];
    expect(store.getState().activeView).toBe('SETTINGS');
    expect(store.getState().transactionEvents?.map((event) => event.id)).toEqual(expectedIds);

    const persisted = JSON.parse(sharedTestStorage.get('margin_portfolio_state_dynamic_v2') || '{}');
    expect(persisted.transactionEvents.map((event: { id: string }) => event.id)).toEqual(expectedIds);
    const reloaded = new PortfolioStore();
    expect(reloaded.getState().activeView).toBe('SETTINGS');
    expect(reloaded.getState().transactionEvents?.map((event) => event.id)).toEqual(expectedIds);
  });

  it('restores transaction, closed-history, cash-lot, corporate-action and market-correction evidence across backup export and reload', () => {
    const store = new PortfolioStore();
    const { cashBuy, holding, action } = createCashHoldingSplitFixture();
    const { sale, before } = createClosedHistoryFeeAuditImportFixture();
    const positionBuy = createPortfolioTransactionEvent({
      type: 'trade.buy',
      effectiveAt: Date.parse('2026-01-01T12:00:00.000Z'),
      ticker: 'AAPL',
      quantity: 10,
      positionQuantityDelta: 10,
      lotId: 'backup-aapl-position-lot',
      acquisitionDate: '2026-01-01',
      unitPrice: 100,
      grossAmount: 1_000,
      fees: 3,
      cashDelta: 0
    }, { eventId: 'backup-aapl-position-buy-event', source: 'portfolio-store-test' });
    const actionEvent = toPortfolioCorporateActionEvent(
      action,
      'applied',
      Date.parse('2026-11-10T10:00:00.000Z'),
      'Verified app-owned cash-holding split.'
    );
    const correctionAt = Date.parse('2026-11-16T12:00:00.000Z');
    const marketCorrection = createMarketHistoryCorrectionEvent({
      symbol: 'AAPL',
      interval: '1D',
      timestamp: correctionAt,
      provider: 'FINNHUB',
      receivedAt: correctionAt + 100,
      recordedAt: correctionAt + 200,
      previous: { timestamp: correctionAt, price: 100 },
      corrected: { timestamp: correctionAt, price: 101 },
      reason: 'Backup restore fixture correction.'
    });
    const backup = createPortfolioBackupSnapshot({
      ...store.getState(),
      balance: 0,
      cashCushion: { freeCash: 0, holdings: [holding] },
      closedTrades: [before],
      transactionEvents: [cashBuy, positionBuy, sale],
      corporateActionEvents: [actionEvent],
      marketHistoryCorrections: [marketCorrection],
      gatewaySecret: 'never-export-this-secret'
    });
    const imported = normalizePortfolioBackup(backup, Date.parse('2026-11-17T09:00:00.000Z'));

    expect(backup).not.toHaveProperty('gatewaySecret');
    expect(store.importState(imported as unknown as Partial<PortfolioState>)).toBe(true);

    const persisted = JSON.parse(sharedTestStorage.get('margin_portfolio_state_dynamic_v2') || '{}');
    const committedEvents = store.getState().transactionEvents || [];
    expect(persisted.transactionEvents).toEqual(committedEvents);
    expect(persisted.transactionEvents.map((event: { id: string }) => event.id))
      .toEqual(expect.arrayContaining([cashBuy.id, positionBuy.id, sale.id]));
    expect(persisted.corporateActionEvents).toEqual([actionEvent]);
    expect(persisted.marketHistoryCorrections).toEqual([marketCorrection]);
    expect(persisted.closedTrades).toMatchObject([{
      id: before.id,
      transactionEventId: sale.id,
      ticker: before.ticker,
      shares: before.shares,
      feesAndCommissions: before.feesAndCommissions,
      netProfit: before.netProfit
    }]);
    expect(persisted.cashCushion).toMatchObject({
      freeCash: 0,
      holdings: [{ ticker: 'AAPL', shares: 10, lots: [{ lotId: 'cash-aapl-lot-1', qty: 10, price: 100 }] }]
    });

    const reloaded = new PortfolioStore();
    expect(reloaded.getState().transactionEvents).toEqual(persisted.transactionEvents);
    expect(reloaded.getState().corporateActionEvents).toEqual([actionEvent]);
    expect(reloaded.getState().marketHistoryCorrections).toEqual([marketCorrection]);
    expect(reloaded.getState().transactionEvents?.map((event) => event.id))
      .toEqual(expect.arrayContaining([cashBuy.id, positionBuy.id, sale.id]));
    expect(reloaded.getState().closedTrades).toMatchObject([{
      id: before.id,
      transactionEventId: sale.id,
      netProfit: before.netProfit
    }]);
    expect(reloaded.getState().cashCushion.holdings).toMatchObject([
      { ticker: 'AAPL', shares: 10, lots: [{ lotId: 'cash-aapl-lot-1', qty: 10, price: 100 }] }
    ]);
  });

  it('keeps the active snapshot, journals, persisted backup and subscribers unchanged when an imported backup cannot be persisted', () => {
    const store = new PortfolioStore();
    const priorEvent = createPortfolioTransactionEvent({
      type: 'cash.adjustment',
      effectiveAt: Date.parse('2026-11-16T10:00:00.000Z'),
      cashDelta: 50,
      note: 'Existing local cash adjustment.'
    }, { eventId: 'backup-restore-local-event' });
    expect(store.importState({ balance: -50, transactionEvents: [priorEvent] })).toBe(true);

    const previousState = store.getState();
    const previousSnapshot = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);

    const incomingEvent = createPortfolioTransactionEvent({
      type: 'cash.adjustment',
      effectiveAt: Date.parse('2026-11-17T08:00:00.000Z'),
      cashDelta: 125,
      note: 'Incoming backup cash adjustment.'
    }, { eventId: 'backup-restore-incoming-event' });
    const imported = normalizePortfolioBackup(createPortfolioBackupSnapshot({
      ...previousState,
      balance: -900,
      transactionEvents: [incomingEvent]
    }), Date.parse('2026-11-17T09:00:00.000Z'));

    vi.stubGlobal('localStorage', {
      getItem: (key: string) => sharedTestStorage.get(key) ?? null,
      setItem: () => { throw new Error('quota exceeded during backup import'); },
      removeItem: (key: string) => { sharedTestStorage.delete(key); }
    });

    expect(store.importState(imported as unknown as Partial<PortfolioState>)).toBe(false);
    expect(store.getState()).toBe(previousState);
    expect(store.getState().balance).toBe(-50);
    expect(store.getState().transactionEvents).toEqual(previousState.transactionEvents);
    expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(previousSnapshot);
    expect(listener).not.toHaveBeenCalled();
  });

  it('rejects a conflicting restored event without replacing or persisting local state', () => {
    const store = new PortfolioStore();
    const committedEvent = createPortfolioTransactionEvent({
      type: 'portfolio.reset',
      effectiveAt: 3_000,
      note: 'Original event'
    }, { eventId: 'shared-reset-event', recordedAt: 3_001 });
    expect(store.importState({ balance: -200, transactionEvents: [committedEvent] })).toBe(true);

    const previousState = store.getState();
    const previousSnapshot = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);

    const conflictingEvent = { ...committedEvent, note: 'Conflicting restored event' };
    expect(store.importState({
      balance: -900,
      transactionEvents: [conflictingEvent]
    })).toBe(false);

    expect(store.getState()).toBe(previousState);
    expect(store.getState().balance).toBe(-200);
    expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(previousSnapshot);
    expect(listener).not.toHaveBeenCalled();
  });

  it('retains the append-only transaction journal across reset and browser reload', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 1, 100, '2026-11-10')).toBe(true);
    const committedEvents = store.getState().transactionEvents || [];
    expect(committedEvents).toHaveLength(1);

    expect(store.resetToBlankState(Date.parse('2026-11-11T00:00:00.000Z'))).toBe(true);
    const resetState = store.getState();
    expect(resetState.positions).toEqual({});
    expect(resetState.transactionEvents?.slice(0, committedEvents.length)).toEqual(committedEvents);
    expect(resetState.transactionEvents?.[resetState.transactionEvents.length - 1]).toMatchObject({ type: 'portfolio.reset' });

    const reloaded = new PortfolioStore();
    expect(reloaded.getState().positions).toEqual({});
    expect(reloaded.getState().transactionEvents).toEqual(resetState.transactionEvents);
  });

  it('persists purchase events atomically with canonical positions and deduplicates retries after reload', () => {
    const store = new PortfolioStore();
    expect(store.getState().transactionEvents).toEqual([]);

    const context = {
      idempotencyKey: 'terminal-buy-2026-11-06-001',
      source: 'terminal' as const,
      actor: { type: 'user' as const, id: 'user-7' }
    };
    expect(store.buyStock('aapl', 2, 100, '2026-11-06', undefined, context)).toBe(true);

    const committed = store.getState();
    expect(committed.positions.AAPL.shares).toBe(2);
    expect(committed.transactionEvents).toHaveLength(1);
    expect(committed.transactionEvents?.[0]).toMatchObject({
      type: 'trade.buy',
      ticker: 'AAPL',
      quantity: 2,
      unitPrice: 100,
      grossAmount: 200,
      idempotencyKey: context.idempotencyKey,
      actor: { type: 'user', id: 'user-7' },
      source: 'terminal'
    });

    const saved = JSON.parse(sharedTestStorage.get('margin_portfolio_state_dynamic_v2') || '{}');
    expect(saved.positions.AAPL.shares).toBe(2);
    expect(saved.transactionEvents).toHaveLength(1);

    const reloaded = new PortfolioStore();
    const beforeRetry = reloaded.getState();
    expect(reloaded.buyStock('AAPL', 2, 100, '2026-11-06', undefined, context)).toBe(true);
    expect(reloaded.getState()).toBe(beforeRetry);
    expect(reloaded.getState().positions.AAPL.shares).toBe(2);
    expect(reloaded.getState().transactionEvents).toHaveLength(1);

    // Reusing a key for a different command must be rejected, not treated as a retry.
    expect(reloaded.buyStock('AAPL', 3, 100, '2026-11-06', undefined, context)).toBe(false);
    expect(reloaded.getState().positions.AAPL.shares).toBe(2);
    expect(reloaded.getState().transactionEvents).toHaveLength(1);
  });

  it('records AI-confirmed sale attribution and deduplicates a retry with a later wall-clock time', () => {
    const store = new PortfolioStore();
    store.updateAssumptions({
      commPerShare: 0,
      commissionPerShare: 0,
      commVolumePct: 0,
      commissionRatePct: 0,
      minCommOrder: 0,
      commissionMin: 0,
      annualRate: 0,
      annualBorrowRate: 0
    });
    expect(store.buyStock('AAPL', 2, 100, '2026-11-01')).toBe(true);

    const context = {
      idempotencyKey: 'ai-action:request-17',
      actor: { type: 'ai' as const },
      source: 'ai-confirmed'
    };
    const first = store.sellMarginPosition('AAPL', 1, 120, Date.parse('2026-11-06T09:00:00Z'), context);
    expect(first).not.toBeNull();
    const committedEventCount = store.getState().transactionEvents?.length ?? 0;

    const retry = store.sellMarginPosition('AAPL', 1, 120, Date.parse('2026-11-06T09:05:00Z'), context);

    expect(retry).toEqual(first);
    expect(store.getState().positions.AAPL.shares).toBe(1);
    expect(store.getState().transactionEvents).toHaveLength(committedEventCount);
    expect(store.getState().transactionEvents?.find((event) => event.idempotencyKey === context.idempotencyKey))
      .toMatchObject({
        type: 'trade.sell',
        actor: { type: 'ai' },
        source: 'ai-confirmed'
      });
  });

  it('records sale proceeds, commissions, financing allocation, and realized P&L', () => {
    const store = new PortfolioStore();
    store.updateAssumptions({
      commPerShare: 0,
      commissionPerShare: 0,
      commVolumePct: 0,
      commissionRatePct: 0,
      minCommOrder: 0,
      commissionMin: 0,
      annualRate: 0,
      annualBorrowRate: 0
    });
    expect(store.setCashBalance(5_000)).toBe(true);
    expect(store.buyStock('AAPL', 2, 100, '2026-11-01')).toBe(true);
    const buyEvent = store.getState().transactionEvents?.find((item) => item.type === 'trade.buy');
    expect(buyEvent).toMatchObject({
      type: 'trade.buy',
      lotId: expect.any(String),
      acquisitionDate: '2026-11-01',
      quantity: 2,
      positionQuantityDelta: 2
    });
    expect(store.getState().positions.AAPL.tranches?.[0]?.lotId).toBe(buyEvent?.lotId);

    const saleContext = {
      idempotencyKey: 'terminal-sale-2026-11-06-001',
      source: 'terminal' as const
    };
    expect(store.sellStock('AAPL', 1, 120, '2026-11-06', saleContext)).toBe(true);

    const event = store.getState().transactionEvents?.find((item) =>
      item.idempotencyKey === saleContext.idempotencyKey
    );
    expect(event).toMatchObject({
      type: 'trade.sell',
      ticker: 'AAPL',
      quantity: 1,
      unitPrice: 120,
      grossAmount: 120,
      fees: 0,
      financingCost: 0,
      netAmount: 120,
      realizedPnl: 20,
      cashDelta: 120,
      marginDebtDelta: 0
    });
    expect(event).toMatchObject({
      lotAllocations: [{
        lotId: buyEvent?.lotId,
        identity: 'stable',
        quantity: 1,
        acquisitionPrice: 100,
        acquisitionDate: '2026-11-01',
        buyCommissionAllocated: 0,
        sellPrice: 120,
        sellCommissionAllocated: 0,
        financingCostAllocated: 0,
        realizedPnl: 20
      }]
    });
    expect(event?.realizedPnl).toBe(store.getState().closedTrades[0].netProfit);
    expect(store.getState().closedTrades[0].transactionEventId).toBe(event?.id);
    const restored = new PortfolioStore().getState();
    expect(restored.closedTrades?.[0]?.transactionEventId).toBe(event?.id);
    expect(store.getState().positions.AAPL.shares).toBe(1);
  });


  it('journals cash-holding additions and deduplicates a repeated command after reload', () => {
    const store = new PortfolioStore();
    const context = {
      idempotencyKey: 'cash-holding-add-001',
      source: 'terminal-cash-desk' as const
    };

    expect(store.addCashHolding('nvda', 3, 120, context)).toEqual({
      ticker: 'NVDA',
      shares: 3,
      price: 120
    });
    expect(store.getState().cashCushion.holdings).toEqual([
      expect.objectContaining({ ticker: 'NVDA', shares: 3, price: 120 })
    ]);
    expect(store.getState().transactionEvents).toHaveLength(1);
    expect(store.getState().transactionEvents?.[0]).toMatchObject({
      type: 'cash-holding.buy',
      ticker: 'NVDA',
      quantity: 3,
      unitPrice: 120,
      grossAmount: 360,
      cashDelta: 0,
      idempotencyKey: context.idempotencyKey
    });

    const reloaded = new PortfolioStore();
    expect(reloaded.addCashHolding('NVDA', 3, 120, context)).toEqual({
      ticker: 'NVDA',
      shares: 3,
      price: 120
    });
    expect(reloaded.getState().cashCushion.holdings[0].shares).toBe(3);
    expect(reloaded.getState().transactionEvents).toHaveLength(1);
    expect(reloaded.addCashHolding('NVDA', 4, 120, context)).toBeNull();
    expect(reloaded.getState().cashCushion.holdings[0].shares).toBe(3);
  });

  it('journals cash-holding sales with debt-first settlement and idempotent replay', () => {
    const store = new PortfolioStore();
    store.updateAssumptions({
      commPerShare: 0,
      commissionPerShare: 0,
      commVolumePct: 0,
      commissionRatePct: 0,
      minCommOrder: 0,
      commissionMin: 0
    });
    expect(store.setMarginDebt(10)).toBe(true);
    expect(store.addCashHolding('NVDA', 3, 15)).not.toBeNull();

    const context = { idempotencyKey: 'cash-holding-sale-001' };
    const result = store.sellCashHolding('NVDA', 2, 20, context);
    expect(result).toEqual({
      ticker: 'NVDA',
      sharesSold: 2,
      remainingShares: 1,
      netProceeds: 40,
      debtRepaid: 10,
      cashSurplus: 30
    });
    const event = store.getState().transactionEvents?.find((item) =>
      item.idempotencyKey === context.idempotencyKey
    );
    expect(event).toMatchObject({
      type: 'cash-holding.sell',
      ticker: 'NVDA',
      quantity: 2,
      unitPrice: 20,
      grossAmount: 40,
      fees: 0,
      netAmount: 40,
      cashDelta: 30,
      marginDebtDelta: -10
    });

    const reloaded = new PortfolioStore();
    expect(reloaded.sellCashHolding('NVDA', 2, 20, context)).toEqual(result);
    expect(reloaded.getState().cashCushion.holdings[0].shares).toBe(1);
    expect(reloaded.getState().cashCushion.freeCash).toBe(30);
    expect(reloaded.getState().balance).toBe(0);
    expect(reloaded.getState().transactionEvents?.filter((item) => item.idempotencyKey === context.idempotencyKey)).toHaveLength(1);
    expect(reloaded.sellCashHolding('NVDA', 2, 21, context)).toBeNull();
  });


  it('weights app-recorded cash lots and realizes FIFO cost basis across partial sales', () => {
    const store = new PortfolioStore();
    store.updateAssumptions({
      commPerShare: 0,
      commissionPerShare: 0,
      commVolumePct: 0,
      commissionRatePct: 0,
      minCommOrder: 0,
      commissionMin: 0
    });
    const firstAt = Date.parse('2026-11-01T09:00:00.000Z');
    const secondAt = Date.parse('2026-11-02T09:00:00.000Z');
    expect(store.addCashHolding('NVDA', 2, 100, {
      eventId: 'cash-buy-one',
      effectiveAt: firstAt
    })).not.toBeNull();
    expect(store.addCashHolding('NVDA', 3, 120, {
      eventId: 'cash-buy-two',
      effectiveAt: secondAt
    })).not.toBeNull();
    expect(store.getState().cashCushion.holdings[0]).toMatchObject({
      ticker: 'NVDA',
      shares: 5,
      averagePrice: 112,
      lots: [
        { lotId: 'cash-lot-cash-buy-one', qty: 2, price: 100, buyCommission: 0 },
        { lotId: 'cash-lot-cash-buy-two', qty: 3, price: 120, buyCommission: 0 }
      ]
    });

    const result = store.sellCashHolding('NVDA', 3, 130, {
      eventId: 'cash-sale-partial',
      effectiveAt: Date.parse('2026-11-03T09:00:00.000Z')
    });
    expect(result).toMatchObject({ sharesSold: 3, remainingShares: 2, netProceeds: 390 });
    const sale = store.getState().transactionEvents?.find((event) => event.id === 'cash-sale-partial');
    expect(sale).toMatchObject({
      type: 'cash-holding.sell',
      quantity: 3,
      cashHoldingQuantityDelta: -3,
      realizedPnl: 70,
      lotAllocations: [
        expect.objectContaining({ lotId: 'cash-lot-cash-buy-one', quantity: 2, acquisitionPrice: 100, realizedPnl: 60 }),
        expect.objectContaining({ lotId: 'cash-lot-cash-buy-two', quantity: 1, acquisitionPrice: 120, realizedPnl: 10 })
      ]
    });

    const holding = store.getState().cashCushion.holdings[0];
    expect(holding).toMatchObject({
      ticker: 'NVDA',
      shares: 2,
      averagePrice: 120,
      lots: [{ lotId: 'cash-lot-cash-buy-two', qty: 2, price: 120 }]
    });
    const events = store.getState().transactionEvents || [];
    const replay = replayPortfolioTransactionLots(events);
    expect(replay.status).toBe('complete');
    expect(replay.cashHoldingOpenLots).toMatchObject([{ lotId: 'cash-lot-cash-buy-two', openQuantity: 2 }]);
    expect(replay.cashHoldingSales).toMatchObject([{ eventId: 'cash-sale-partial', soldCostBasis: 320, realizedPnl: 70 }]);
    expect(verifyPortfolioTransactionLotParity(events, { cashHoldings: [holding] }))
      .toMatchObject({ status: 'complete', matches: true, discrepancies: [], issues: [] });

    const restored = new PortfolioStore().getState();
    expect(restored.cashCushion.holdings[0]).toMatchObject({
      shares: 2,
      averagePrice: 120,
      lots: [{ lotId: 'cash-lot-cash-buy-two', qty: 2 }]
    });
  });

  it('does not treat a broker average price as app-owned lot cost basis when selling a legacy holding', () => {
    const store = new PortfolioStore();
    expect(store.importState({
      cashCushion: {
        freeCash: 0,
        holdings: [{ ticker: 'NVDA', shares: 3, price: 20, currentPrice: 20, averagePrice: 15 }]
      }
    })).toBe(true);
    store.updateAssumptions({
      commPerShare: 0,
      commissionPerShare: 0,
      commVolumePct: 0,
      commissionRatePct: 0,
      minCommOrder: 0,
      commissionMin: 0
    });

    const result = store.sellCashHolding('NVDA', 1, 20);
    expect(result).toMatchObject({ sharesSold: 1, remainingShares: 2, netProceeds: 20 });
    const sale = store.getState().transactionEvents?.find((event) => event.type === 'cash-holding.sell');
    expect(sale?.lotAllocations).toBeUndefined();
    expect(sale?.realizedPnl).toBeUndefined();
    expect(sale?.note).toContain('cost basis and realized P&L remain unavailable');
    expect(store.getState().cashCushion.holdings[0]).toMatchObject({
      ticker: 'NVDA',
      shares: 2,
      averagePrice: null
    });

    const replay = replayPortfolioTransactionLots(store.getState().transactionEvents || []);
    expect(replay.status).toBe('incomplete');
    expect(replay.cashHoldingOpenLots).toEqual([]);
    expect(replay.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: expect.stringContaining('Cash-holding quantity changed without exact') }),
      expect.objectContaining({ reason: expect.stringContaining('Sale event has no exact FIFO lot allocations') })
    ]));
  });

  it('deduplicates a confirmed cash-holding removal after the holding is gone', () => {
    const store = new PortfolioStore();
    expect(store.addCashHolding('NVDA', 3, 120)).not.toBeNull();
    const context = {
      idempotencyKey: 'ai-action:remove-cash-1',
      actor: { type: 'ai' as const },
      source: 'ai-confirmed'
    };

    expect(store.removeCashStock('NVDA', context)).toBe(true);
    expect(store.getState().cashCushion.holdings).toHaveLength(0);
    const eventCount = store.getState().transactionEvents?.length ?? 0;

    const reloaded = new PortfolioStore();
    expect(reloaded.removeCashStock('NVDA', context)).toBe(true);
    expect(reloaded.getState().cashCushion.holdings).toHaveLength(0);
    expect(reloaded.getState().transactionEvents).toHaveLength(eventCount);
    expect(reloaded.getState().transactionEvents?.find((event) => event.idempotencyKey === context.idempotencyKey))
      .toMatchObject({
        type: 'cash-holding.adjustment',
        actor: { type: 'ai' },
        source: 'ai-confirmed'
      });
    expect(reloaded.removeCashStock('NVDA', {
      ...context,
      idempotencyKey: context.idempotencyKey
    })).toBe(true);
  });

  it('journals tranche removal as a tracking correction without pretending it was a sale', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 2, 100, '2026-11-01')).toBe(true);
    const beforeEvents = store.getState().transactionEvents?.length || 0;

    expect(store.removeTranche('AAPL', 'AAPL-0')).toBe(true);
    expect(store.getState().positions.AAPL).toBeUndefined();
    const correction = store.getState().transactionEvents?.[beforeEvents];
    expect(correction).toMatchObject({
      type: 'position.adjustment',
      ticker: 'AAPL',
      quantity: 2,
      unitPrice: 100
    });
    expect(correction?.cashDelta).toBeUndefined();
    expect(correction?.netAmount).toBeUndefined();
    expect(correction?.note).toContain('no sale proceeds');
  });

  it('journals cash-holding removal without inventing proceeds', () => {
    const store = new PortfolioStore();
    expect(store.addCashHolding('NVDA', 4, 120)).not.toBeNull();
    const beforeEvents = store.getState().transactionEvents?.length || 0;

    expect(store.removeCashStock('NVDA')).toBe(true);
    expect(store.getState().cashCushion.holdings).toEqual([]);
    const correction = store.getState().transactionEvents?.[beforeEvents];
    expect(correction).toMatchObject({
      type: 'cash-holding.adjustment',
      ticker: 'NVDA',
      quantity: 4
    });
    expect(correction?.cashDelta).toBeUndefined();
    expect(correction?.netAmount).toBeUndefined();
  });

  it('preserves the append-only journal and records a reset marker', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 1, 100, '2026-11-01')).toBe(true);
    const previousEvents = store.getState().transactionEvents || [];
    const resetAt = Date.parse('2026-11-06T10:00:00.000Z');

    expect(store.resetToBlankState(resetAt)).toBe(true);
    expect(store.getState().positions).toEqual({});
    expect(store.getState().cashCushion.holdings).toEqual([]);
    expect(store.getState().transactionEvents).toHaveLength(previousEvents.length + 1);
    expect(store.getState().transactionEvents?.slice(0, previousEvents.length)).toEqual(previousEvents);
    expect(store.getState().transactionEvents?.at(-1)).toMatchObject({
      type: 'portfolio.reset',
      effectiveAt: resetAt,
      actor: { type: 'user' }
    });
    const saved = JSON.parse(sharedTestStorage.get('margin_portfolio_state_dynamic_v2') || '{}');
    expect(saved.transactionEvents).toHaveLength(previousEvents.length + 1);
  });

  it('does not infer an execution price from a quote when cash-holding shares are added without a manual price', () => {
    const store = new PortfolioStore();
    expect(store.addCashHolding('NVDA', 2, 120)).not.toBeNull();
    expect(store.addCashHolding('NVDA', 1)).not.toBeNull();

    const event = store.getState().transactionEvents?.at(-1);
    expect(event).toMatchObject({
      type: 'cash-holding.buy',
      ticker: 'NVDA',
      quantity: 1
    });
    expect(event?.unitPrice).toBeUndefined();
    expect(event?.grossAmount).toBeUndefined();
    expect(event?.note).toContain('without an execution price');
  });


  it('records deletion of closed-trade display history without deleting transaction evidence', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 2, 100, '2026-11-01')).toBe(true);
    expect(store.sellStock('AAPL', 'ALL', 120, '2026-11-06')).toBe(true);
    const originalEventCount = store.getState().transactionEvents?.length || 0;
    const closedTradeId = store.getState().closedTrades[0].id;

    expect(store.deleteClosedTrade(0)).toBe(true);
    expect(store.getState().closedTrades).toHaveLength(0);
    expect(store.getState().transactionEvents).toHaveLength(originalEventCount + 1);
    expect(store.getState().transactionEvents?.at(-1)).toMatchObject({
      type: 'history.correction',
      ticker: 'AAPL'
    });
    expect(store.getState().transactionEvents?.at(-1)?.note).toContain(String(closedTradeId));
    expect(store.getState().transactionEvents?.some((event) => event.type === 'trade.sell')).toBe(true);
    expect(store.getState().positions.AAPL).toBeUndefined();
  });


  it('records explicit actor and source for manual and confirmed cash/debt adjustments', () => {
    const store = new PortfolioStore();
    expect(store.setCashBalance(250)).toBe(true);
    expect(store.setMarginDebt(50, {
      actor: { type: 'ai' },
      source: 'ai-confirmed',
      idempotencyKey: 'ai-margin-adjustment-01'
    })).toBe(true);
    expect(store.setFreeCash(75)).toBe(true);

    const events = store.getState().transactionEvents || [];
    expect(events.filter((event) => event.type === 'cash.adjustment')).toMatchObject([
      { actor: { type: 'user' }, source: 'manual-cash-adjustment', cashDelta: 250 },
      { actor: { type: 'user' }, source: 'manual-cash-adjustment', cashDelta: -175 }
    ]);
    expect(events.find((event) => event.type === 'margin.adjustment')).toMatchObject({
      actor: { type: 'ai' },
      source: 'ai-confirmed',
      marginDebtDelta: 50,
      idempotencyKey: 'ai-margin-adjustment-01'
    });
    expect(verifyPortfolioTransactionParity(events, store.getState()).matches).toBe(true);
  });

  it('journals imported broker executions and cashflows without posting them twice, then reconciles canonical baselines', () => {
    const store = new PortfolioStore();
    const execution = {
      id: 'freedom-exec-500',
      ticker: 'GOOGL',
      side: 'BUY',
      quantity: 2,
      price: 100,
      currency: 'USD',
      executedAt: '2026-11-01T10:00:00.000Z',
      tradeValue: 200,
      commission: 1,
      profit: null,
      marginFee: null,
      commissionCurrency: 'USD',
      raw: {}
    };
    const cashflow = {
      id: 'freedom-dividend-500',
      date: '2026-11-02T10:00:00.000Z',
      type: 'Dividend',
      amount: 15,
      currency: 'USD',
      description: 'Quarterly dividend',
      raw: {}
    };
    const additionalCashflows = [
      { id: 'freedom-deposit-501', date: '2026-11-03', type: 'Deposit', amount: 100, currency: 'USD', description: 'External deposit' },
      { id: 'freedom-withdrawal-502', date: '2026-11-04', type: 'Withdrawal', amount: -20, currency: 'USD', description: 'External withdrawal' },
      { id: 'freedom-transfer-503', date: '2026-11-05', type: 'Transfer', amount: -30, currency: 'USD', description: 'Cash transfer' },
      { id: 'freedom-fee-504', date: '2026-11-06', type: 'Commission', amount: -1.5, currency: 'USD', description: 'Execution commission' },
      { id: 'freedom-interest-505', date: '2026-11-07', type: 'Margin Interest', amount: -2, currency: 'USD', description: 'Borrowing interest' },
      { id: 'freedom-action-506', date: '2026-11-08', type: 'Corporate Action', amount: 8, currency: 'USD', description: 'Cash in lieu stock split' }
    ];
    const imported = {
      positions: {
        GOOGL: {
          ticker: 'GOOGL',
          shares: 5,
          currentPrice: 110,
          pt: 120,
          commBuy: 0,
          tranches: [{ qty: 5, price: 100, date: '2026-10-01' }]
        }
      },
      balance: -75,
      cashCushion: {
        freeCash: 40,
        holdings: [{ ticker: 'MSFT', shares: 3, price: 50 }]
      },
      brokerExecutedTrades: [execution],
      cashflows: [cashflow, ...additionalCashflows]
    } as any;

    expect(store.importState(imported)).toBe(true);
    const events = store.getState().transactionEvents || [];
    const brokerExecution = events.find((event) => event.type === 'broker.execution');
    const brokerCashflow = events.find((event) => event.type === 'dividend');
    expect(brokerExecution).toMatchObject({
      externalReferenceId: execution.id,
      ticker: 'GOOGL',
      quantity: 2,
      unitPrice: 100,
      source: 'freedom-tradenet'
    });
    expect(brokerExecution?.positionQuantityDelta).toBeUndefined();
    expect(brokerCashflow).toMatchObject({
      externalReferenceId: cashflow.id,
      externalCashFlowAmount: 15,
      currency: 'USD'
    });
    expect(brokerCashflow?.cashDelta).toBeUndefined();
    const evidenceTypes = [
      'cash.deposit',
      'cash.withdrawal',
      'cash.transfer',
      'fee',
      'margin.interest',
      'corporate-action'
    ];
    const additionalEvents = additionalCashflows.map((row) =>
      events.find((event) => event.externalReferenceId === row.id)
    );
    expect(additionalEvents.map((event) => event?.type)).toEqual(evidenceTypes);
    expect(additionalEvents.map((event) => event?.externalCashFlowAmount)).toEqual([100, -20, -30, -1.5, -2, 8]);
    for (const event of additionalEvents) {
      expect(event).toMatchObject({ actor: { type: 'broker' }, source: 'freedom-tradenet-cashflow' });
      expect(event?.cashDelta).toBeUndefined();
      expect(event?.marginDebtDelta).toBeUndefined();
      expect(event?.positionQuantityDelta).toBeUndefined();
      expect(event?.realizedPnl).toBeUndefined();
    }
    expect(additionalEvents[3]?.fees).toBe(1.5);
    expect(additionalEvents[4]?.financingCost).toBe(2);

    // Imported broker flows are evidence only: they must not be applied on top
    // of the broker-refreshed canonical cash/debt snapshot.
    expect(store.getState().cashCushion?.freeCash).toBe(40);
    expect(store.getState().balance).toBe(-75);
    expect(store.getState().positions.GOOGL?.shares).toBe(5);
    expect(store.getState().transactionEvents?.filter((event) =>
      evidenceTypes.includes(event.type)
    )).toHaveLength(evidenceTypes.length);

    const reconciliation = events.filter((event) => event.type === 'portfolio.reconciliation');
    expect(reconciliation.length).toBeGreaterThanOrEqual(4);
    expect(verifyPortfolioTransactionParity(events, store.getState()).matches).toBe(true);

    const beforeReplay = events.length;
    expect(store.importState(imported)).toBe(true);
    expect(store.getState().transactionEvents).toHaveLength(beforeReplay);

    expect(store.importState({
      brokerExecutedTrades: [{ ...execution, commission: 1.5 }]
    })).toBe(true);
    const revisions = store.getState().transactionEvents?.filter((event) =>
      event.type === 'broker.execution' && event.externalReferenceId === execution.id
    ) || [];
    expect(revisions).toHaveLength(2);
    expect(revisions[1].relatedEventId).toBe(revisions[0].id);
    expect(revisions[1].fees).toBe(1.5);
    expect(verifyPortfolioTransactionParity(store.getState().transactionEvents || [], store.getState()).matches).toBe(true);
  });

  it('journals direct position, cash-holding, free-cash and debt edits as observed reconciliation deltas', () => {
    const store = new PortfolioStore();
    expect(store.setState({
      positions: {
        NVDA: {
          ticker: 'NVDA',
          shares: 4,
          currentPrice: 120,
          pt: 130,
          commBuy: 0,
          tranches: [{ qty: 4, price: 100, date: '2026-11-01' }]
        }
      },
      balance: -123,
      cashCushion: {
        freeCash: 45,
        holdings: [{ ticker: 'MSFT', shares: 2, price: 50 }]
      },
      realizedMarginCharged: 7
    })).toBe(true);

    const events = store.getState().transactionEvents || [];
    const reconciliations = events.filter((event) => event.type === 'portfolio.reconciliation');
    expect(reconciliations).toHaveLength(6);
    expect(reconciliations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ticker: 'NVDA',
        positionQuantityDelta: 4,
        actor: { type: 'system' },
        source: 'canonical-snapshot-reconciliation'
      }),
      expect.objectContaining({
        ticker: 'MSFT',
        cashHoldingQuantityDelta: 2,
        actor: { type: 'system' },
        source: 'canonical-snapshot-reconciliation'
      }),
      expect.objectContaining({
        cashDelta: 45,
        actor: { type: 'system' },
        source: 'canonical-snapshot-reconciliation'
      }),
      expect.objectContaining({
        marginDebtDelta: 123,
        actor: { type: 'system' },
        source: 'canonical-snapshot-reconciliation'
      }),
      expect.objectContaining({
        realizedMarginChargeDelta: 7,
        actor: { type: 'system' },
        source: 'canonical-snapshot-reconciliation'
      }),
      expect.objectContaining({
        ticker: 'NVDA',
        actor: { type: 'system' },
        source: 'canonical-snapshot-detail-reconciliation',
        note: expect.stringContaining('acquisitionLots')
      })
    ]));
    for (const event of reconciliations) {
      expect(event.realizedPnl).toBeUndefined();
      expect(event.netAmount).toBeUndefined();
      expect(event.fees).toBeUndefined();
    }
    expect(verifyPortfolioTransactionParity(events, store.getState()).matches).toBe(true);
  });

  it('records same-quantity accounting detail changes during backup import when no new command event explains them', () => {
    const source = new PortfolioStore();
    expect(source.buyStock('AAPL', 2, 100, '2026-11-17')).toBe(true);
    const store = new PortfolioStore();
    expect(store.importState(source.getState())).toBe(true);

    const before = store.getState();
    const previousEventCount = before.transactionEvents?.length ?? 0;
    const position = before.positions.AAPL;
    expect(store.importState({
      positions: {
        ...before.positions,
        AAPL: {
          ...position,
          commBuy: position.commBuy + 0.5,
          tranches: (position.tranches || []).map((tranche) => ({
            ...tranche,
            buyCommission: (tranche.buyCommission || 0) + 0.5
          }))
        }
      }
    })).toBe(true);

    const detailEvent = (store.getState().transactionEvents || []).slice(previousEventCount).find((event) =>
      event.type === 'portfolio.reconciliation' &&
      event.source === 'canonical-import-detail-reconciliation' &&
      event.ticker === 'AAPL'
    );
    expect(detailEvent?.note).toContain('buyCommissionTotal');
    expect(detailEvent?.note).toContain('acquisitionLots');
    expect(inspectPortfolioTransactionJournalReplayCoverage(store.getState().transactionEvents || [])
      .findings.find((finding) => finding.eventId === detailEvent?.id)
    ).toMatchObject({ disposition: 'incomplete' });
  });

  it('does not mark backup-imported lots incomplete when a new trade event explains the imported position', () => {
    const source = new PortfolioStore();
    expect(source.buyStock('AAPL', 2, 100, '2026-11-17')).toBe(true);
    const sourceState = source.getState();
    const store = new PortfolioStore();

    expect(store.importState(sourceState)).toBe(true);

    expect(store.getState().transactionEvents?.some((event) =>
      event.source === 'canonical-import-detail-reconciliation'
    )).toBe(false);
    expect(store.getState().transactionEvents).toEqual(sourceState.transactionEvents);
    expect(verifyPortfolioTransactionParity(
      store.getState().transactionEvents || [],
      store.getState()
    ).matches).toBe(true);
  });

  it('keeps an unexplained old-lot rewrite visible when the same import contains a valid new trade', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 2, 100, '2026-11-10')).toBe(true);

    const backupSource = new PortfolioStore();
    expect(backupSource.importState(store.getState())).toBe(true);
    expect(backupSource.buyStock('AAPL', 1, 200, '2026-11-17')).toBe(true);
    const backedUp = backupSource.getState();
    const position = backedUp.positions.AAPL;
    const beforeEventCount = store.getState().transactionEvents?.length ?? 0;

    expect(store.importState({
      ...backedUp,
      positions: {
        ...backedUp.positions,
        AAPL: {
          ...position,
          tranches: (position.tranches || []).map((tranche, index) =>
            index === 0 ? { ...tranche, price: tranche.price + 1 } : tranche
          )
        }
      }
    })).toBe(true);

    const detailEvent = (store.getState().transactionEvents || []).slice(beforeEventCount).find((event) =>
      event.type === 'portfolio.reconciliation' &&
      event.source === 'canonical-import-detail-reconciliation' &&
      event.ticker === 'AAPL'
    );
    expect(detailEvent?.note).toContain('acquisitionLots');
    expect(inspectPortfolioTransactionJournalReplayCoverage(store.getState().transactionEvents || [])
      .findings.find((finding) => finding.eventId === detailEvent?.id)
    ).toMatchObject({ disposition: 'incomplete' });
  });

  it('keeps an unexplained cash-holding average-cost change visible beside a valid imported buy', () => {
    const store = new PortfolioStore();
    expect(store.addCashHolding('MSFT', 1, 100, {
      eventId: 'cash-buy-before-import',
      effectiveAt: Date.parse('2026-11-10T12:00:00.000Z')
    })).toMatchObject({ ticker: 'MSFT', shares: 1 });

    const backupSource = new PortfolioStore();
    expect(backupSource.importState(store.getState())).toBe(true);
    expect(backupSource.addCashHolding('MSFT', 1, 200, {
      eventId: 'cash-buy-imported',
      effectiveAt: Date.parse('2026-11-17T12:00:00.000Z')
    })).toMatchObject({ ticker: 'MSFT', shares: 1 });
    const backedUp = backupSource.getState();
    const beforeEventCount = store.getState().transactionEvents?.length ?? 0;

    expect(store.importState({
      ...backedUp,
      cashCushion: {
        ...backedUp.cashCushion,
        holdings: backedUp.cashCushion.holdings.map((holding) => ({
          ...holding,
          averagePrice: Number(holding.averagePrice) + 10
        }))
      }
    })).toBe(true);

    const detailEvent = (store.getState().transactionEvents || []).slice(beforeEventCount).find((event) =>
      event.type === 'portfolio.reconciliation' &&
      event.source === 'canonical-import-detail-reconciliation' &&
      event.ticker === 'MSFT'
    );
    expect(detailEvent?.note).toContain('averageCost');
    expect(inspectPortfolioTransactionJournalReplayCoverage(store.getState().transactionEvents || [])
      .findings.find((finding) => finding.eventId === detailEvent?.id)
    ).toMatchObject({ disposition: 'incomplete' });
  });

  it('records same-quantity detail changes from an explicitly confirmed same-workspace cloud pull', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 2, 100, '2026-11-17')).toBe(true);
    const current = store.getState();
    const beforeEventCount = current.transactionEvents?.length ?? 0;
    const position = current.positions.AAPL;

    expect(store.replaceFromConfirmedCloudPull({
      ...current,
      positions: {
        ...current.positions,
        AAPL: {
          ...position,
          tranches: (position.tranches || []).map((tranche) => ({
            ...tranche,
            price: tranche.price + 1
          }))
        }
      }
    })).toBe(true);

    const detailEvent = (store.getState().transactionEvents || []).slice(beforeEventCount).find((event) =>
      event.type === 'portfolio.reconciliation' &&
      event.source === 'confirmed-cloud-pull-detail-reconciliation' &&
      event.ticker === 'AAPL'
    );
    expect(detailEvent?.note).toContain('acquisitionLots');
    expect(inspectPortfolioTransactionJournalReplayCoverage(store.getState().transactionEvents || [])
      .findings.find((finding) => finding.eventId === detailEvent?.id)
    ).toMatchObject({ disposition: 'incomplete' });
  });

  it('records same-quantity position lot and commission changes as incomplete reconciliation evidence', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 2, 100, '2026-11-17')).toBe(true);
    const before = store.getState();
    const position = before.positions.AAPL;
    const previousEventCount = before.transactionEvents?.length ?? 0;
    const nextPosition = {
      ...position,
      commBuy: position.commBuy + 1,
      tranches: (position.tranches || []).map((tranche) => ({
        ...tranche,
        buyCommission: (tranche.buyCommission || 0) + 1
      }))
    };

    expect(store.setState({
      positions: { ...before.positions, AAPL: nextPosition }
    })).toBe(true);

    const events = store.getState().transactionEvents || [];
    const detailEvent = events.slice(previousEventCount).find((event) =>
      event.type === 'portfolio.reconciliation' &&
      event.source === 'canonical-snapshot-detail-reconciliation' &&
      event.ticker === 'AAPL'
    );
    expect(detailEvent).toMatchObject({
      type: 'portfolio.reconciliation',
      ticker: 'AAPL',
      actor: { type: 'system' },
      source: 'canonical-snapshot-detail-reconciliation'
    });
    expect(detailEvent?.note).toContain('buyCommissionTotal');
    expect(detailEvent?.note).toContain('acquisitionLots');
    expect(detailEvent?.positionQuantityDelta).toBeUndefined();
    expect(detailEvent?.fees).toBeUndefined();
    expect(detailEvent?.realizedPnl).toBeUndefined();
    expect(inspectPortfolioTransactionJournalReplayCoverage(events).findings.find(
      (finding) => finding.eventId === detailEvent?.id
    )).toMatchObject({ disposition: 'incomplete' });
    expect(verifyPortfolioTransactionParity(events, store.getState()).matches).toBe(true);
  });

  it('does not suppress a new detail mutation merely because an old transaction already matches its candidate snapshot', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 2, 100, '2026-11-17')).toBe(true);

    const first = store.getState();
    const firstPosition = first.positions.AAPL;
    expect(store.setState({
      positions: {
        ...first.positions,
        AAPL: {
          ...firstPosition,
          tranches: (firstPosition.tranches || []).map((tranche) => ({
            ...tranche,
            price: tranche.price + 1
          }))
        }
      }
    })).toBe(true);

    const beforeRestoreEventCount = store.getState().transactionEvents?.length ?? 0;
    const second = store.getState();
    const secondPosition = second.positions.AAPL;
    expect(store.setState({
      positions: {
        ...second.positions,
        AAPL: {
          ...secondPosition,
          tranches: (secondPosition.tranches || []).map((tranche) => ({
            ...tranche,
            price: tranche.price - 1
          }))
        }
      }
    })).toBe(true);

    const newAudit = (store.getState().transactionEvents || []).slice(beforeRestoreEventCount).find((event) =>
      event.type === 'portfolio.reconciliation' &&
      event.source === 'canonical-snapshot-detail-reconciliation' &&
      event.ticker === 'AAPL'
    );
    expect(newAudit?.note).toContain('acquisitionLots');
    expect(inspectPortfolioTransactionJournalReplayCoverage(store.getState().transactionEvents || [])
      .findings.find((finding) => finding.eventId === newAudit?.id)
    ).toMatchObject({ disposition: 'incomplete' });
  });

  it('records same-quantity cash-holding lot and average-cost changes without inventing a sale', () => {
    const store = new PortfolioStore();
    expect(store.addCashHolding('MSFT', 2, 100)).toMatchObject({ ticker: 'MSFT', shares: 2 });
    const before = store.getState();
    const holding = before.cashCushion.holdings[0];
    const previousEventCount = before.transactionEvents?.length ?? 0;
    const nextHolding = {
      ...holding,
      averagePrice: 95,
      lots: (holding.lots || []).map((lot) => ({ ...lot, price: 95 }))
    };

    expect(store.setState({
      cashCushion: {
        ...before.cashCushion,
        holdings: [nextHolding]
      }
    })).toBe(true);

    const events = store.getState().transactionEvents || [];
    const detailEvent = events.slice(previousEventCount).find((event) =>
      event.type === 'portfolio.reconciliation' &&
      event.source === 'canonical-snapshot-detail-reconciliation' &&
      event.ticker === 'MSFT'
    );
    expect(detailEvent).toMatchObject({
      type: 'portfolio.reconciliation',
      ticker: 'MSFT',
      actor: { type: 'system' },
      source: 'canonical-snapshot-detail-reconciliation'
    });
    expect(detailEvent?.note).toContain('acquisitionLots');
    expect(detailEvent?.note).toContain('averageCost');
    expect(detailEvent?.cashHoldingQuantityDelta).toBeUndefined();
    expect(detailEvent?.netAmount).toBeUndefined();
    expect(detailEvent?.realizedPnl).toBeUndefined();
    expect(inspectPortfolioTransactionJournalReplayCoverage(events).findings.find(
      (finding) => finding.eventId === detailEvent?.id
    )).toMatchObject({ disposition: 'incomplete' });
    expect(verifyPortfolioTransactionParity(events, store.getState()).matches).toBe(true);
  });

  it('records open broker-fee allocation changes made by Closed History Sync separately from closed-trade corrections', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 2, 100, '2026-11-17')).toBe(true);
    const before = store.getState();
    const previousEventCount = before.transactionEvents?.length ?? 0;
    const position = before.positions.AAPL;
    const nextPositions = {
      ...before.positions,
      AAPL: {
        ...position,
        brokerMarginFeeAllocations: { 'open-fee-cashflow-1': 0.75 },
        brokerMarginFee: 0.75
      }
    };

    expect(store.commitClosedHistoryFeeSync(
      { positions: nextPositions },
      before.closedTrades || [],
      before.transactionEvents || [],
      true
    )).toBe(true);

    const events = store.getState().transactionEvents || [];
    const detailEvent = events.slice(previousEventCount).find((event) =>
      event.type === 'portfolio.reconciliation' &&
      event.source === 'closed-history-sync-detail-reconciliation' &&
      event.ticker === 'AAPL'
    );
    expect(detailEvent).toBeDefined();
    expect(detailEvent?.note).toContain('openBrokerFeeAllocations');
    expect(detailEvent?.note).toContain('openBrokerFeeTotal');
    expect(detailEvent?.fees).toBeUndefined();
    expect(detailEvent?.realizedPnl).toBeUndefined();
    expect(inspectPortfolioTransactionJournalReplayCoverage(events).findings.find(
      (finding) => finding.eventId === detailEvent?.id
    )).toMatchObject({ disposition: 'incomplete' });
    expect(store.getState().positions.AAPL.brokerMarginFeeAllocations).toEqual({
      'open-fee-cashflow-1': 0.75
    });
  });

  it('keeps Closed History Sync open-fee detail and its audit event atomic when persistence fails', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 2, 100, '2026-11-17')).toBe(true);
    const before = store.getState();
    const persistedBefore = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);
    const position = before.positions.AAPL;
    const nextPositions = {
      ...before.positions,
      AAPL: {
        ...position,
        brokerMarginFeeAllocations: { 'open-fee-cashflow-2': 0.5 },
        brokerMarginFee: 0.5
      }
    };
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => sharedTestStorage.get(key) ?? null,
      setItem: () => { throw new Error('quota exceeded'); },
      removeItem: (key: string) => { sharedTestStorage.delete(key); }
    });

    expect(store.commitClosedHistoryFeeSync(
      { positions: nextPositions },
      before.closedTrades || [],
      before.transactionEvents || [],
      true
    )).toBe(false);

    expect(store.getState()).toBe(before);
    expect(store.getState().transactionEvents).toEqual(before.transactionEvents);
    expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(persistedBefore);
    expect(listener).not.toHaveBeenCalled();
  });

  it('does not classify quote or target-price refreshes as accounting-detail mutations', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 2, 100, '2026-11-17')).toBe(true);
    const before = store.getState();
    const detailEventsBefore = (before.transactionEvents || []).filter((event) =>
      event.source === 'canonical-snapshot-detail-reconciliation'
    ).length;
    const position = before.positions.AAPL;

    expect(store.setState({
      positions: {
        ...before.positions,
        AAPL: {
          ...position,
          currentPrice: 125,
          pt: 140
        }
      }
    })).toBe(true);

    const detailEventsAfter = (store.getState().transactionEvents || []).filter((event) =>
      event.source === 'canonical-snapshot-detail-reconciliation'
    ).length;
    expect(detailEventsAfter).toBe(detailEventsBefore);
  });

  it('keeps accounting-detail changes and their incomplete audit event atomic when persistence fails', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 2, 100, '2026-11-17')).toBe(true);
    const before = store.getState();
    const persistedBefore = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);
    const position = before.positions.AAPL;
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => sharedTestStorage.get(key) ?? null,
      setItem: () => { throw new Error('quota exceeded'); },
      removeItem: (key: string) => { sharedTestStorage.delete(key); }
    });

    expect(store.setState({
      positions: {
        ...before.positions,
        AAPL: {
          ...position,
          commBuy: position.commBuy + 1,
          tranches: (position.tranches || []).map((tranche) => ({
            ...tranche,
            buyCommission: (tranche.buyCommission || 0) + 1
          }))
        }
      }
    })).toBe(false);

    expect(store.getState()).toBe(before);
    expect(store.getState().transactionEvents).toEqual(before.transactionEvents);
    expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(persistedBefore);
    expect(listener).not.toHaveBeenCalled();
  });

  it('does not publish a financial mutation or append its event when persistence fails', () => {
    const failingStorage = {
      getItem: (key: string) => sharedTestStorage.get(key) ?? null,
      setItem: () => { throw new Error('quota exceeded'); },
      removeItem: (key: string) => { sharedTestStorage.delete(key); }
    };
    vi.stubGlobal('localStorage', failingStorage);

    const store = new PortfolioStore();
    store.setState({ balance: -25 }, false);
    const before = store.getState();
    const listener = vi.fn();
    store.subscribe(listener);

    expect(store.buyStock('MSFT', 1, 100, '2026-11-06', undefined, {
      idempotencyKey: 'failed-buy-1'
    })).toBe(false);
    expect(store.getState()).toBe(before);
    expect(store.getState().positions.MSFT).toBeUndefined();
    expect(store.getState().transactionEvents).toEqual(before.transactionEvents);
    expect(listener).not.toHaveBeenCalled();
  });

  it('makes automatic rollover idempotent for the same timestamp', () => {
    const store = new PortfolioStore();
    const timestamp = Date.parse('2026-11-06T00:00:00.000Z');
    expect(store.applyRollover(105, 5, timestamp, true)).toBe(true);
    const afterFirst = store.getState();

    expect(store.applyRollover(105, 5, timestamp, true)).toBe(true);
    expect(store.getState()).toBe(afterFirst);
    expect(store.getState().transactionEvents?.filter((event) => event.type === 'margin.interest')).toHaveLength(1);

    expect(store.applyRollover(106, 6, timestamp, true)).toBe(false);
    expect(store.getState()).toBe(afterFirst);
  });


  it('prevents generic state patches and older backup imports from replacing committed audit history', () => {
    const store = new PortfolioStore();
    expect(store.buyStock('AAPL', 1, 100, '2026-11-01')).toBe(true);
    const originalEvents = store.getState().transactionEvents || [];
    const originalState = store.getState();

    expect(store.setState({ transactionEvents: [] } as any)).toBe(false);
    expect(store.getState().transactionEvents).toEqual(originalEvents);

    expect(store.importState({ transactionEvents: [] })).toBe(true);
    expect(store.getState().transactionEvents).toEqual(originalEvents);

    const importedEvent = {
      ...originalEvents[0],
      id: 'imported-event-2',
      idempotencyKey: undefined,
      requestFingerprint: undefined,
      type: 'cash.adjustment' as const,
      lotId: undefined,
      acquisitionDate: undefined,
      lotAllocations: undefined,
      ticker: undefined,
      quantity: undefined,
      unitPrice: undefined,
      grossAmount: 25,
      fees: undefined,
      cashDelta: 25,
      marginDebtDelta: undefined,
      note: 'Imported cash adjustment'
    };
    expect(store.importState({ transactionEvents: [importedEvent] })).toBe(true);
    expect(store.getState().transactionEvents).toHaveLength(3);
    expect(store.getState().transactionEvents?.[0]).toEqual(originalEvents[0]);
    expect(store.getState().transactionEvents?.[1]).toMatchObject({
      id: 'imported-event-2',
      type: 'cash.adjustment',
      cashDelta: 25
    });
    expect(store.getState().transactionEvents?.[2]).toMatchObject({
      type: 'portfolio.reconciliation',
      cashDelta: -25
    });

    const committed = store.getState();
    expect(store.importState({
      transactionEvents: [{ ...originalEvents[0], quantity: 99 }]
    })).toBe(false);
    expect(store.getState()).toBe(committed);
    expect(store.getState()).not.toBe(originalState);
  });

  it('rejects malformed imported transaction events without replacing current state', () => {
    const store = new PortfolioStore();
    const before = store.getState();
    expect(store.importState({
      transactionEvents: [{ id: 'bad-event', schemaVersion: 9 }]
    } as any)).toBe(false);
    expect(store.getState()).toBe(before);
  });
  it('applies a verified split once, preserves basis, and restores the action journal', () => {
    const store = new PortfolioStore();
    store.importState({
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 10,
          currentPrice: 500,
          pt: 600,
          commBuy: 12,
          startDate: '2019-01-02',
          tranches: [{ qty: 10, price: 100, date: '2019-01-02', buyCommission: 12 }],
          quoteDetails: {
            price: 500,
            provider: 'FINNHUB',
            sourceTimestamp: Date.parse('2020-08-28T20:00:00Z'),
            receivedAt: Date.now(),
            freshness: 'fresh',
            dataQuality: 'complete',
            currency: 'USD'
          }
        }
      }
    });
    const action = normalizeFinnhubStockSplits([
      { symbol: 'AAPL', date: '2020-08-31', fromFactor: 1, toFactor: 4 }
    ], { symbol: 'AAPL', provider: 'Finnhub', receivedAt: Date.now() }).events[0];
    const cashBefore = store.getState().cashCushion.freeCash;
    const balanceBefore = store.getState().balance;
    const recordedAt = Date.parse('2026-11-08T10:00:00Z');

    const applied = store.applyCorporateActionSplit(action, recordedAt);
    expect(applied).toMatchObject({ status: 'applied', sourceId: action.sourceId });
    const state = store.getState();
    expect(state.positions.AAPL).toMatchObject({
      shares: 40,
      currentPrice: 125,
      pt: 150,
      tranches: [{ qty: 40, price: 25, buyCommission: 12 }],
      quoteDetails: { freshness: 'stale', dataQuality: 'partial' }
    });
    expect(state.cashCushion.freeCash).toBe(cashBefore);
    expect(state.balance).toBe(balanceBefore);
    expect(state.transactionEvents?.filter(event => event.type === 'corporate-action')).toHaveLength(1);
    expect(state.corporateActionEvents).toHaveLength(1);
    expect(verifyPortfolioTransactionParity(state.transactionEvents || [], state).matches).toBe(true);

    const reloaded = new PortfolioStore();
    expect(reloaded.getState().corporateActionEvents).toEqual(state.corporateActionEvents);
    const duplicate = reloaded.applyCorporateActionSplit(action, recordedAt + 1);
    expect(duplicate?.status).toBe('applied');
    expect(reloaded.getState().positions.AAPL.shares).toBe(40);
    expect(reloaded.getState().transactionEvents?.filter(event => event.type === 'corporate-action')).toHaveLength(1);

    const conflictingRevision = {
      ...action,
      toFactor: 7,
      sharesAfterPerShareBefore: 7
    };
    expect(reloaded.applyCorporateActionSplit(conflictingRevision, recordedAt + 2)).toBeNull();
    expect(reloaded.getState().positions.AAPL.shares).toBe(40);
    expect(reloaded.getState().corporateActionEvents).toEqual(state.corporateActionEvents);
  });

  it('rejects changed evidence when a corporate-action source ID is reused', () => {
    const store = new PortfolioStore();
    const action = normalizeFinnhubStockSplits([
      { symbol: 'AAPL', date: '2020-08-31', fromFactor: 1, toFactor: 4 }
    ], { symbol: 'AAPL', provider: 'Finnhub', receivedAt: Date.now() }).events[0];

    const recorded = store.recordCorporateActionEvidence(action);
    expect(recorded).toMatchObject({ status: 'review_required', sourceId: action.sourceId });
    const before = store.getState().corporateActionEvents;

    const conflictingRevision = {
      ...action,
      toFactor: 7,
      sharesAfterPerShareBefore: 7
    };
    expect(store.recordCorporateActionEvidence(conflictingRevision)).toBeNull();
    expect(store.getState().corporateActionEvents).toEqual(before);
  });

  it('withholds split adjustment while broker position integrity is unresolved', () => {
    const store = new PortfolioStore();
    const brokerSnapshot = {
      loaded: true,
      balances: [],
      positions: [],
      status: 'current',
      quality: 'partial',
      snapshotQuality: 'partial',
      positionIntegrityIssues: [{
        ticker: 'AAPL',
        code: 'short_position_side_unverified',
        source: 'account_snapshot'
      }],
      receivedAt: Date.now()
    } as unknown as NonNullable<PortfolioState['brokerAccountInfo']>;
    store.importState({
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 10,
          currentPrice: 500,
          pt: 600,
          commBuy: 0,
          tranches: [{ qty: 10, price: 100, date: '2019-01-02' }],
          quoteDetails: {
            price: 500,
            provider: 'FINNHUB',
            sourceTimestamp: Date.parse('2020-08-28T20:00:00Z'),
            receivedAt: Date.now(),
            freshness: 'fresh',
            dataQuality: 'complete',
            currency: 'USD'
          }
        }
      },
      brokerAccountInfo: brokerSnapshot
    });
    const before = store.getState().positions.AAPL;
    const action = normalizeFinnhubStockSplits([
      { symbol: 'AAPL', date: '2020-08-31', fromFactor: 1, toFactor: 4 }
    ], { symbol: 'AAPL', provider: 'Finnhub', receivedAt: Date.now() }).events[0];

    expect(store.applyCorporateActionSplit(action)).toMatchObject({
      status: 'review_required',
      note: 'Broker position integrity is unresolved for this ticker. Resolve the position-side or execution discrepancy before applying a corporate action.'
    });
    expect(store.getState().positions.AAPL).toEqual(before);
    expect(store.getState().transactionEvents?.filter(event => event.type === 'corporate-action')).toHaveLength(0);
  });

  it('withholds split adjustment when the latest broker snapshot is stale', () => {
    const store = new PortfolioStore();
    const brokerSnapshot = {
      loaded: true,
      balances: [],
      positions: [],
      status: 'stale',
      quality: 'complete',
      snapshotQuality: 'complete',
      receivedAt: Date.now()
    } as unknown as NonNullable<PortfolioState['brokerAccountInfo']>;
    store.importState({
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 10,
          currentPrice: 500,
          pt: 600,
          commBuy: 0,
          tranches: [{ qty: 10, price: 100, date: '2019-01-02' }],
          quoteDetails: {
            price: 500,
            provider: 'FINNHUB',
            sourceTimestamp: Date.parse('2020-08-28T20:00:00Z'),
            receivedAt: Date.now(),
            freshness: 'fresh',
            dataQuality: 'complete',
            currency: 'USD'
          }
        }
      },
      brokerAccountInfo: brokerSnapshot
    });
    const before = store.getState().positions.AAPL;
    const action = normalizeFinnhubStockSplits([
      { symbol: 'AAPL', date: '2020-08-31', fromFactor: 1, toFactor: 4 }
    ], { symbol: 'AAPL', provider: 'Finnhub', receivedAt: Date.now() }).events[0];

    expect(store.applyCorporateActionSplit(action)).toMatchObject({
      status: 'review_required',
      note: 'The latest broker position snapshot is stale or incomplete. Refresh and verify it before applying the split.'
    });
    expect(store.getState().positions.AAPL).toEqual(before);
  });

  it('does not partially apply a split when matching cash holdings lack dated lots', () => {
    const store = new PortfolioStore();
    store.importState({
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 10,
          currentPrice: 500,
          pt: 600,
          commBuy: 0,
          tranches: [{ qty: 10, price: 100, date: '2019-01-02' }],
          quoteDetails: {
            price: 500,
            provider: 'FINNHUB',
            sourceTimestamp: Date.parse('2020-08-28T20:00:00Z'),
            receivedAt: Date.now(),
            freshness: 'fresh',
            dataQuality: 'complete',
            currency: 'USD'
          }
        }
      },
      cashCushion: {
        freeCash: 0,
        holdings: [{ ticker: 'AAPL', shares: 2, averagePrice: 90 }]
      }
    });
    const before = store.getState().positions.AAPL;
    const action = normalizeFinnhubStockSplits([
      { symbol: 'AAPL', date: '2020-08-31', fromFactor: 1, toFactor: 4 }
    ], { symbol: 'AAPL', provider: 'Finnhub', receivedAt: Date.now() }).events[0];

    expect(store.applyCorporateActionSplit(action)).toMatchObject({
      status: 'review_required',
      note: 'A margin position and cash holding both exist for this ticker. The split was not partially applied to only one ledger.'
    });
    expect(store.getState().positions.AAPL).toEqual(before);
    expect(store.getState().cashCushion.holdings).toHaveLength(1);
    expect(store.getState().transactionEvents?.filter(event => event.type === 'corporate-action')).toHaveLength(0);
  });

  it('applies a verified split to fully journaled app-owned cash lots and restores it idempotently', () => {
    const store = new PortfolioStore();
    const { acquiredAt, cashBuy, holding, brokerCashMirror, action } = createCashHoldingSplitFixture();
    expect(store.importState({
      transactionEvents: [cashBuy],
      cashCushion: { freeCash: 250, holdings: [holding] },
      cashStocks: [brokerCashMirror]
    } as any)).toBe(true);

    const cashBefore = store.getState().cashCushion.freeCash;
    const recordedAt = Date.parse('2026-11-16T12:00:00.000Z');
    const applied = store.applyCorporateActionSplit(action, recordedAt);
    expect(applied).toMatchObject({ status: 'applied', sourceId: action.sourceId });

    const state = store.getState();
    expect(state.cashCushion.holdings[0]).toMatchObject({
      ticker: 'AAPL',
      shares: 40,
      averagePrice: 25,
      price: 125,
      currentPrice: 125,
      lots: [{
        lotId: 'cash-aapl-lot-1',
        qty: 40,
        price: 25,
        date: '2019-01-02',
        acquiredAt,
        buyCommission: 12
      }],
      quoteDetails: { price: 125, freshness: 'stale', dataQuality: 'partial' }
    });
    expect(state.cashStocks?.[0]).toMatchObject({
      ticker: 'AAPL',
      shares: 40,
      currentPrice: 125
    });
    expect(state.cashCushion.freeCash).toBe(cashBefore);
    const splitEvent = state.transactionEvents?.find(event =>
      event.type === 'corporate-action' && event.externalReferenceId === action.sourceId
    );
    expect(splitEvent).toMatchObject({
      type: 'corporate-action',
      cashHoldingQuantityDelta: 30,
      corporateActionMultiplier: 4,
      corporateActionLotAdjustments: [{
        ledger: 'cash-holding',
        lotId: 'cash-aapl-lot-1',
        quantityBefore: 10,
        quantityAfter: 40,
        priceBefore: 100,
        priceAfter: 25,
        acquisitionDate: '2019-01-02',
        acquiredAt,
        openBuyCommission: 12
      }]
    });
    expect(inspectPortfolioTransactionJournalReplayCoverage(state.transactionEvents || [])
      .findings.find(finding => finding.eventId === splitEvent?.id))
      .toMatchObject({ disposition: 'replayable' });
    expect(verifyPortfolioTransactionParity(state.transactionEvents || [], state).matches).toBe(true);
    expect(verifyPortfolioTransactionLotParity(state.transactionEvents || [], {
      positions: state.positions,
      closedTrades: state.closedTrades,
      cashHoldings: state.cashCushion.holdings
    })).toMatchObject({ status: 'complete', matches: true, discrepancies: [], issues: [] });

    const reloaded = new PortfolioStore();
    expect(reloaded.getState().cashCushion.holdings[0]).toMatchObject({ shares: 40 });
    expect(reloaded.getState().corporateActionEvents).toEqual(state.corporateActionEvents);
    expect(reloaded.applyCorporateActionSplit(action, recordedAt + 1)?.status).toBe('applied');
    expect(reloaded.getState().cashCushion.holdings[0].shares).toBe(40);
    expect(reloaded.getState().transactionEvents?.filter(event =>
      event.type === 'corporate-action' && event.externalReferenceId === action.sourceId
    )).toHaveLength(1);
  });

  it('withholds a cash-holding split when broker compatibility shares disagree with app lots', () => {
    const store = new PortfolioStore();
    const { cashBuy, holding, brokerCashMirror, action } = createCashHoldingSplitFixture();
    expect(store.importState({
      transactionEvents: [cashBuy],
      cashCushion: { freeCash: 250, holdings: [holding] },
      cashStocks: [{ ...brokerCashMirror, shares: 9 }]
    } as any)).toBe(true);
    const previousHolding = store.getState().cashCushion.holdings[0];

    expect(store.applyCorporateActionSplit(action)).toMatchObject({ status: 'review_required' });
    expect(store.getState().cashCushion.holdings[0]).toEqual(previousHolding);
    expect(store.getState().cashStocks?.[0].shares).toBe(9);
    expect(store.getState().transactionEvents?.filter(event => event.type === 'corporate-action')).toHaveLength(0);
  });

  it('withholds a cash-holding split when its current lots do not match the immutable journal', () => {
    const store = new PortfolioStore();
    const { cashBuy, holding, action } = createCashHoldingSplitFixture();
    expect(store.importState({
      transactionEvents: [cashBuy],
      cashCushion: {
        freeCash: 250,
        holdings: [{
          ...holding,
          lots: [{ ...holding.lots![0], qty: 9 }]
        }]
      }
    } as any)).toBe(true);
    const previousHolding = store.getState().cashCushion.holdings[0];

    expect(store.applyCorporateActionSplit(action)).toMatchObject({ status: 'review_required' });
    expect(store.getState().cashCushion.holdings[0]).toEqual(previousHolding);
    expect(store.getState().transactionEvents?.filter(event => event.type === 'corporate-action')).toHaveLength(0);
  });

  it('persists a review-required action without changing a mixed pre/post-action position', () => {
    const store = new PortfolioStore();
    store.importState({
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 10,
          currentPrice: 100,
          pt: 120,
          commBuy: 0,
          tranches: [
            { qty: 5, price: 100, date: '2019-01-02' },
            { qty: 5, price: 100, date: '2021-01-02' }
          ]
        }
      }
    });
    const before = store.getState().positions.AAPL;
    const action = normalizeFinnhubStockSplits([
      { symbol: 'AAPL', date: '2020-08-31', fromFactor: 1, toFactor: 4 }
    ], { symbol: 'AAPL', provider: 'Finnhub', receivedAt: Date.now() }).events[0];
    const recorded = store.applyCorporateActionSplit(action);
    expect(recorded).toMatchObject({ status: 'review_required' });
    expect(store.getState().positions.AAPL).toEqual(before);
    expect(store.getState().corporateActionEvents).toHaveLength(1);
    expect(store.getState().transactionEvents?.filter(event => event.type === 'corporate-action')).toHaveLength(0);
  });

  it('persists history correction before/after evidence and merges an older backup idempotently', () => {
    const timestamp = 1_793_966_400_000;
    const event = createMarketHistoryCorrectionEvent({
      symbol: 'AAPL',
      interval: '1D',
      timestamp,
      provider: 'FINNHUB',
      receivedAt: timestamp + 10,
      recordedAt: timestamp + 20,
      previous: { timestamp, price: 100 },
      corrected: { timestamp, price: 101 },
      reason: 'Verified closing-price correction.'
    });
    const store = new PortfolioStore();
    expect(store.recordMarketHistoryCorrection(event)).toEqual(event);
    const state = store.getState();
    expect(state.marketHistoryCorrections).toEqual([event]);

    const restored = new PortfolioStore();
    expect(restored.getState().marketHistoryCorrections).toEqual([event]);
    expect(restored.importState({ marketHistoryCorrections: [event] })).toBe(true);
    expect(restored.getState().marketHistoryCorrections).toHaveLength(1);
  });

});

describe('broker position integrity persistence', () => {
  it('retains signed broker evidence and integrity issues across local reload', () => {
    const store = new PortfolioStore();
    const brokerAccountInfo = {
      loaded: true,
      receivedAt: 1_800_000_000_000,
      status: 'stale',
      quality: 'partial',
      snapshotQuality: 'partial',
      balances: [],
      positions: [{
        ticker: 'GOOGL.US',
        name: 'Alphabet',
        quantity: -2,
        currency: 'USD',
        marketPrice: 290,
        marketValue: -580,
        averagePrice: 300,
        profitClose: null,
        accountPositionId: 42,
        direction: 'unknown',
        rawQuantity: -2,
        rawSide: 'S',
        instrumentId: 'security-42',
        raw: { i: 'GOOGL.US', q: -2, position_side: 'S' }
      }],
      positionIntegrityIssues: [{
        ticker: 'GOOGL',
        code: 'negative_quantity_sign_unverified',
        source: 'account_snapshot',
        rawQuantity: -2,
        rawSide: 'S',
        instrumentId: 'security-42',
        raw: { i: 'GOOGL.US', q: -2, position_side: 'S' }
      }]
    };

    expect(store.importState({ brokerAccountInfo } as any)).toBe(true);

    const reloaded = new PortfolioStore().getState().brokerAccountInfo;
    expect(reloaded).toMatchObject({
      quality: 'partial',
      snapshotQuality: 'partial',
      positions: [{ quantity: -2, direction: 'unknown', rawQuantity: -2, rawSide: 'S', instrumentId: 'security-42' }],
      positionIntegrityIssues: [{
        ticker: 'GOOGL',
        code: 'negative_quantity_sign_unverified',
        rawQuantity: -2,
        rawSide: 'S',
        instrumentId: 'security-42'
      }]
    });
  });
});


describe('audit-only broker reconciliation review records', () => {
  beforeEach(() => {
    sharedTestStorage.clear();
    vi.stubGlobal('localStorage', sharedLocalStorage);
  });

  it('appends an idempotent review event without changing financial state', () => {
    const store = new PortfolioStore();
    expect(store.setFreeCash(250)).toBe(true);
    expect(store.buyStock('AAPL', 1, 50, '2026-11-08')).toBe(true);
    const before = store.getState();
    const financialBefore = {
      positions: before.positions,
      cashBalance: before.cashBalance,
      balance: before.balance,
      cashCushion: before.cashCushion,
      closedTrades: before.closedTrades
    };

    expect(store.recordReconciliationReview(
      'activity',
      'finding-42',
      'execution_fee_mismatch',
      'AAPL',
      'Compared the broker fee reference with the saved execution evidence.'
    )).toBe(true);

    const after = store.getState();
    const review = after.transactionEvents?.at(-1);
    expect(review).toMatchObject({
      type: 'portfolio.reconciliation',
      actor: { type: 'user' },
      source: 'broker-reconciliation-review',
      idempotencyKey: 'reconciliation-review:activity:finding-42',
      note: 'Reviewed activity finding finding-42 (execution_fee_mismatch) for AAPL. Reason: Compared the broker fee reference with the saved execution evidence.'
    });
    expect(review?.positionQuantityDelta).toBeUndefined();
    expect(review?.cashHoldingQuantityDelta).toBeUndefined();
    expect(review?.cashDelta).toBeUndefined();
    expect(review?.marginDebtDelta).toBeUndefined();
    expect({
      positions: after.positions,
      cashBalance: after.cashBalance,
      balance: after.balance,
      cashCushion: after.cashCushion,
      closedTrades: after.closedTrades
    }).toEqual(financialBefore);
    const coverage = inspectPortfolioTransactionJournalReplayCoverage(after.transactionEvents || []);
    expect(coverage.status).toBe('complete');
    expect(coverage.auditOnlyCount).toBe(1);

    const eventCount = after.transactionEvents?.length ?? 0;
    expect(store.recordReconciliationReview(
      'activity',
      'finding-42',
      'execution_fee_mismatch',
      'AAPL',
      'Compared the broker fee reference with the saved execution evidence.'
    )).toBe(true);
    expect(store.getState().transactionEvents).toHaveLength(eventCount);

    // A finding's stable review key cannot be silently reused for a different reason.
    expect(store.recordReconciliationReview(
      'activity',
      'finding-42',
      'execution_fee_mismatch',
      'AAPL',
      'A different review reason.'
    )).toBe(false);
    expect(store.getState().transactionEvents).toHaveLength(eventCount);
    expect(store.recordReconciliationReview('quote', 'finding-42', 'price_mismatch', 'AAPL', 'Checked the quote.')).toBe(true);
  });

  it('rejects malformed or oversized review input without changing the journal', () => {
    const store = new PortfolioStore();
    const before = store.getState();
    expect(store.recordReconciliationReview('activity', '', 'mismatch', 'AAPL', 'Reason')).toBe(false);
    expect(store.recordReconciliationReview('activity', 'id', 'mismatch', 'AAPL', '     ')).toBe(false);
    expect(store.recordReconciliationReview('activity', 'id', 'mismatch', 'AAPL', 'x'.repeat(241))).toBe(false);
    expect(store.getState()).toBe(before);
  });
});

describe('auditable balance adjustment reversals', () => {
  beforeEach(() => {
    sharedTestStorage.clear();
    vi.stubGlobal('localStorage', sharedLocalStorage);
  });

  it('reverses a free-cash adjustment with one immutable linked correction event', () => {
    const store = new PortfolioStore();
    expect(store.setFreeCash(500)).toBe(true);
    const original = store.getState().transactionEvents?.at(-1);
    expect(original).toMatchObject({ type: 'cash.adjustment', cashDelta: 500 });
    const originalCount = store.getState().transactionEvents?.length;

    expect(store.reverseBalanceAdjustment(original!.id, 'Duplicate manual cash entry')).toBe(true);
    const afterReversal = store.getState();
    const reversal = afterReversal.transactionEvents?.at(-1);

    expect(afterReversal.cashCushion.freeCash).toBe(0);
    expect(afterReversal.cashBalance).toBe(0);
    expect(reversal).toMatchObject({
      type: 'correction',
      relatedEventId: original!.id,
      cashDelta: -500,
      note: `Reversal of balance adjustment ${original!.id}: Duplicate manual cash entry`,
      actor: { type: 'user' },
      source: 'transaction-reversal'
    });
    expect(afterReversal.transactionEvents).toHaveLength((originalCount || 0) + 1);
    expect(inspectPortfolioTransactionJournalReplayCoverage(afterReversal.transactionEvents || []).status).toBe('complete');
    expect(verifyPortfolioTransactionParity(afterReversal.transactionEvents || [], afterReversal))
      .toEqual({ matches: true, discrepancies: [] });

    // A repeat is idempotent and does not append a second correction or notify
    // listeners with a new snapshot.
    expect(store.reverseBalanceAdjustment(original!.id, 'Duplicate manual cash entry')).toBe(true);
    expect(store.getState()).toBe(afterReversal);
    expect(store.getState().transactionEvents).toHaveLength((originalCount || 0) + 1);
    expect(store.reverseBalanceAdjustment(original!.id, 'Different reason')).toBe(false);
  });

  it('reverses margin-debt adjustments and preserves the signed balance convention', () => {
    const store = new PortfolioStore();
    expect(store.setMarginDebt(75)).toBe(true);
    const original = store.getState().transactionEvents?.at(-1);

    expect(store.reverseBalanceAdjustment(original!.id, 'Incorrect debt entry')).toBe(true);
    expect(store.getState().balance).toBe(0);
    expect(store.getState().transactionEvents?.at(-1)).toMatchObject({
      type: 'correction',
      relatedEventId: original!.id,
      marginDebtDelta: -75
    });
    expect(verifyPortfolioTransactionParity(store.getState().transactionEvents || [], store.getState()))
      .toEqual({ matches: true, discrepancies: [] });
  });

  it('rejects unsupported trade reversals and prevents a reversal from creating negative cash', async () => {
    const tradeStore = new PortfolioStore();
    expect(tradeStore.buyStock('AAPL', 1, 100, '2026-11-08')).toBe(true);
    const tradeEvent = tradeStore.getState().transactionEvents?.at(-1);
    const tradeSnapshot = tradeStore.getState();
    expect(tradeStore.reverseBalanceAdjustment(tradeEvent!.id, 'Incorrect trade')).toBe(false);
    expect(tradeStore.getState()).toBe(tradeSnapshot);

    // Use an isolated persisted snapshot for the cash scenario; PortfolioStore
    // intentionally reloads the previous instance's committed local snapshot.
    sharedTestStorage.clear();
    await clearPortfolioStateRecoveryPersistence('legacy');
    const cashStore = new PortfolioStore();
    expect(cashStore.setFreeCash(100)).toBe(true);
    const originalCashEvent = cashStore.getState().transactionEvents?.at(-1);
    expect(cashStore.setFreeCash(20)).toBe(true);
    const beforeRejectedReversal = cashStore.getState();

    // The original +100 entry has since been mostly consumed. Reversing it
    // would take free cash below zero, so no state or journal write is allowed.
    expect(cashStore.reverseBalanceAdjustment(originalCashEvent!.id, 'Undo original cash funding')).toBe(false);
    expect(cashStore.getState()).toBe(beforeRejectedReversal);
    expect(cashStore.getState().transactionEvents).toHaveLength(2);
  });

  it.each([
    'trade.buy',
    'trade.sell',
    'cash-holding.buy',
    'cash-holding.sell',
    'cash-holding.adjustment',
    'position.adjustment',
    'history.correction',
    'corporate-action',
    'margin.interest',
    'cash.deposit',
    'cash.withdrawal',
    'cash.transfer',
    'dividend',
    'fee',
    'broker.execution',
    'portfolio.reconciliation',
    'portfolio.reset',
    'correction'
  ] as const)('rejects %s reversal without mutating the committed snapshot or journal', (type) => {
    sharedTestStorage.clear();
    const store = new PortfolioStore();
    const original = createPortfolioTransactionEvent({
      type,
      effectiveAt: Date.parse('2026-11-17T08:00:00.000Z'),
      ticker: 'AAPL'
    }, { eventId: 'unsupported-reversal-' + type });
    expect(store.importState({ transactionEvents: [original] })).toBe(true);

    const before = store.getState();
    const persistedBefore = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);

    expect(store.reverseBalanceAdjustment(original.id, 'Unsupported inverse semantics')).toBe(false);
    expect(store.getState()).toBe(before);
    expect(store.getState().transactionEvents).toEqual([original]);
    expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(persistedBefore);
    expect(listener).not.toHaveBeenCalled();
  });

  it('does not publish or append a reversal when the snapshot commit fails', () => {
    const store = new PortfolioStore();
    expect(store.setFreeCash(500)).toBe(true);
    const original = store.getState().transactionEvents?.at(-1);
    const before = store.getState();
    const failingStorage = {
      getItem: (key: string) => sharedTestStorage.get(key) ?? null,
      setItem: () => { throw new Error('quota exceeded'); },
      removeItem: (key: string) => { sharedTestStorage.delete(key); }
    };
    const listener = vi.fn();
    store.subscribe(listener);
    vi.stubGlobal('localStorage', failingStorage);

    expect(store.reverseBalanceAdjustment(original!.id, 'Cannot commit reversal')).toBe(false);
    expect(store.getState()).toBe(before);
    expect(store.getState().cashCushion.freeCash).toBe(500);
    expect(store.getState().transactionEvents).toEqual(before.transactionEvents);
    expect(listener).not.toHaveBeenCalled();
  });

  it('rejects missing originals, unsupported history corrections and invalid reasons', () => {
    const store = new PortfolioStore();
    expect(store.reverseBalanceAdjustment('missing-event', 'A valid reason')).toBe(false);
    expect(store.reverseBalanceAdjustment('missing-event', '   ')).toBe(false);
    expect(store.reverseBalanceAdjustment('missing-event', 'x'.repeat(501))).toBe(false);
    expect(store.buyStock('AAPL', 1, 100, '2026-11-08')).toBe(true);
    const tradeId = store.getState().transactionEvents?.at(-1)?.id;
    expect(store.reverseBalanceAdjustment(tradeId!, 'Trade reversal is not supported')).toBe(false);
  });
});


describe('cash and margin setter idempotency contract', () => {
  it('deduplicates identical free-cash commands and rejects conflicting reuse of their key', () => {
    const store = new PortfolioStore();
    const effectiveAt = Date.parse('2026-11-17T08:00:00.000Z');
    const recordedAt = effectiveAt + 250;
    const context = {
      idempotencyKey: 'cash-free-set-2026-11-17-01',
      actor: { type: 'user' as const },
      source: 'manual-cash-adjustment-test',
      effectiveAt,
      recordedAt
    };

    expect(store.setFreeCash(250, context)).toBe(true);
    const committed = store.getState();
    const event = committed.transactionEvents?.at(-1);
    expect(event).toMatchObject({
      type: 'cash.adjustment',
      idempotencyKey: context.idempotencyKey,
      actor: context.actor,
      source: context.source,
      effectiveAt,
      recordedAt,
      cashDelta: 250
    });
    const listener = vi.fn();
    store.subscribe(listener);

    expect(store.setFreeCash(250, context)).toBe(true);
    expect(store.getState()).toBe(committed);
    expect(store.getState().transactionEvents).toHaveLength(1);
    expect(listener).not.toHaveBeenCalled();

    expect(store.setFreeCash(300, context)).toBe(false);
    expect(store.getState()).toBe(committed);
    expect(store.getState().transactionEvents).toHaveLength(1);
    expect(listener).not.toHaveBeenCalled();
  });

  it('deduplicates cash-balance commands across debt settlement without replaying balance deltas', () => {
    const store = new PortfolioStore();
    const effectiveAt = Date.parse('2026-11-17T08:10:00.000Z');
    const context = {
      idempotencyKey: 'cash-balance-set-2026-11-17-01',
      actor: { type: 'user' as const },
      source: 'manual-cash-balance-test',
      effectiveAt,
      recordedAt: effectiveAt + 500
    };

    expect(store.setCashBalance(-125, context)).toBe(true);
    const committed = store.getState();
    expect(committed.balance).toBe(-125);
    expect(committed.cashCushion.freeCash).toBe(0);
    expect(committed.transactionEvents?.at(-1)).toMatchObject({
      type: 'cash.adjustment',
      idempotencyKey: context.idempotencyKey,
      actor: context.actor,
      source: context.source,
      effectiveAt,
      recordedAt: effectiveAt + 500,
      cashDelta: 0,
      marginDebtDelta: 125
    });

    expect(store.setCashBalance(-125, context)).toBe(true);
    expect(store.getState()).toBe(committed);
    expect(store.getState().transactionEvents).toHaveLength(1);

    expect(store.setCashBalance(-80, context)).toBe(false);
    expect(store.getState()).toBe(committed);
    expect(store.getState().transactionEvents).toHaveLength(1);
  });

  it('deduplicates margin-debt commands and preserves explicit actor/source metadata', () => {
    const store = new PortfolioStore();
    const effectiveAt = Date.parse('2026-11-17T08:20:00.000Z');
    const context = {
      idempotencyKey: 'margin-debt-set-2026-11-17-01',
      actor: { type: 'ai' as const },
      source: 'ai-confirmed-margin-adjustment-test',
      effectiveAt,
      recordedAt: effectiveAt + 750
    };

    expect(store.setMarginDebt(75, context)).toBe(true);
    const committed = store.getState();
    expect(committed.balance).toBe(-75);
    expect(committed.transactionEvents?.at(-1)).toMatchObject({
      type: 'margin.adjustment',
      idempotencyKey: context.idempotencyKey,
      actor: context.actor,
      source: context.source,
      effectiveAt,
      recordedAt: effectiveAt + 750,
      marginDebtDelta: 75
    });

    expect(store.setMarginDebt(75, context)).toBe(true);
    expect(store.getState()).toBe(committed);
    expect(store.getState().transactionEvents).toHaveLength(1);

    expect(store.setMarginDebt(100, context)).toBe(false);
    expect(store.getState()).toBe(committed);
    expect(store.getState().transactionEvents).toHaveLength(1);
  });

  it('keeps all three balance commands atomic when local snapshot persistence fails', () => {
    const store = new PortfolioStore();
    const before = store.getState();
    const persistedBefore = sharedTestStorage.get('margin_portfolio_state_dynamic_v2');
    const listener = vi.fn();
    store.subscribe(listener);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => sharedTestStorage.get(key) ?? null,
      setItem: () => { throw new Error('quota exceeded'); },
      removeItem: (key: string) => { sharedTestStorage.delete(key); }
    });

    expect(store.setFreeCash(100, { idempotencyKey: 'failed-free-cash-01' })).toBe(false);
    expect(store.setCashBalance(-100, { idempotencyKey: 'failed-cash-balance-01' })).toBe(false);
    expect(store.setMarginDebt(50, { idempotencyKey: 'failed-margin-debt-01' })).toBe(false);

    expect(store.getState()).toBe(before);
    expect(store.getState().transactionEvents).toEqual(before.transactionEvents);
    expect(sharedTestStorage.get('margin_portfolio_state_dynamic_v2')).toBe(persistedBefore);
    expect(listener).not.toHaveBeenCalled();
  });
});
