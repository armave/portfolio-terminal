import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortfolioStore } from './portfolioStore';
import {
  subscribeToActiveView,
  subscribeToPortfolioSelector,
  subscribeToPortfolioState
} from './portfolioSubscriptions';


const testStorage = new Map<string, string>();
const localStorageMock = {
  getItem: (key: string) => testStorage.get(key) ?? null,
  setItem: (key: string, value: string) => { testStorage.set(key, String(value)); },
  removeItem: (key: string) => { testStorage.delete(key); }
};

beforeEach(() => {
  testStorage.clear();
  vi.stubGlobal('localStorage', localStorageMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('portfolio subscription adapters', () => {
  it('replays the current snapshot and streams updates until unsubscribed', () => {
    const store = new PortfolioStore();
    store.setState({ balance: 75 });
    const listener = vi.fn();

    const unsubscribe = subscribeToPortfolioState(listener, store);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(store.getState());

    store.setState({ balance: 125 });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[1][0].balance).toBe(125);

    unsubscribe();
    store.setState({ balance: 250 });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('unsubscribes a portfolio listener when its initial snapshot replay throws', () => {
    const store = new PortfolioStore();
    const error = new Error('initial portfolio listener failed');
    const listener = vi.fn(() => { throw error; });

    expect(() => subscribeToPortfolioState(listener, store)).toThrow(error);
    expect(listener).toHaveBeenCalledTimes(1);

    store.setState({ balance: 125 });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes a selector listener when its initial replay throws', () => {
    const store = new PortfolioStore();
    const error = new Error('initial selector listener failed');
    const listener = vi.fn(() => { throw error; });

    expect(() => subscribeToPortfolioSelector(
      (state) => state.balance,
      listener,
      store
    )).toThrow(error);
    expect(listener).toHaveBeenCalledTimes(1);

    store.setState({ balance: 125 });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('notifies selectors only when the selected value changes', () => {
    const store = new PortfolioStore();
    const listener = vi.fn();
    const selectTickers = (state: ReturnType<typeof store.getState>) =>
      Object.keys(state.positions || {});
    const sameTickers = (previous: string[], next: string[]) =>
      previous.length === next.length && previous.every((ticker, index) => ticker === next[index]);

    const unsubscribe = subscribeToPortfolioSelector(selectTickers, listener, store, sameTickers);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith([]);

    store.setState({ balance: 100 });
    expect(listener).toHaveBeenCalledTimes(1);

    store.setState({
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 1,
          currentPrice: 100,
          pt: 110,
          commBuy: 0,
          tranches: [{ qty: 1, price: 90, date: '2026-10-01' }]
        }
      }
    });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith(['AAPL']);

    unsubscribe();
  });

  it('unsubscribes an active-desk listener when its initial replay throws', () => {
    const store = new PortfolioStore();
    const error = new Error('initial active-desk listener failed');
    const listener = vi.fn(() => { throw error; });

    expect(() => subscribeToActiveView(listener, store)).toThrow(error);
    expect(listener).toHaveBeenCalledTimes(1);

    store.setActiveView('BALANCE');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('replays and streams device-local active-desk changes independently', () => {
    const store = new PortfolioStore();
    const initialView = store.getState().activeView;
    const listener = vi.fn();

    const unsubscribe = subscribeToActiveView(listener, store);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(initialView);

    store.setActiveView('BALANCE');
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith('BALANCE');

    unsubscribe();
    store.setActiveView('SETTINGS');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('subscribes before reading the initial selector so an intervening state change is not lost', () => {
    const base = new PortfolioStore().getState();
    let current = base;
    let stateListener: ((state: typeof base) => void) | null = null;
    let mutateDuringFirstRead = true;
    const raceStore = {
      getState: () => {
        const observed = current;
        if (mutateDuringFirstRead) {
          mutateDuringFirstRead = false;
          current = { ...current, balance: 250 };
          stateListener?.(current);
        }
        return observed;
      },
      subscribe: (listener: (state: typeof base) => void) => {
        stateListener = listener;
        return () => { stateListener = null; };
      }
    };
    const listener = vi.fn();

    const unsubscribe = subscribeToPortfolioSelector(
      (state) => state.balance,
      listener,
      raceStore
    );

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(250);
    unsubscribe();
  });

  it('isolates a throwing active-desk subscriber from other listeners', () => {
    const store = new PortfolioStore();
    const broken = vi.fn(() => { throw new Error('subscriber failed'); });
    const healthy = vi.fn();
    const unsubscribeBroken = store.subscribeActiveView(broken);
    const unsubscribeHealthy = store.subscribeActiveView(healthy);

    store.setActiveView('BALANCE');

    expect(broken).toHaveBeenCalledWith('BALANCE');
    expect(healthy).toHaveBeenCalledWith('BALANCE');
    unsubscribeBroken();
    unsubscribeHealthy();
  });

});
