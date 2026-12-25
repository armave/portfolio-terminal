import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PortfolioState } from '../types/portfolio';
import { PortfolioStore } from './portfolioStore';

const harness = vi.hoisted(() => ({
  initialized: false,
  value: undefined as unknown,
  cleanup: null as (() => void) | null
}));

vi.mock('preact/hooks', () => ({
  useRef: (initial: unknown) => ({ current: initial }),
  useState: (initial: unknown) => {
    if (!harness.initialized) {
      harness.value = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      harness.initialized = true;
    }
    return [harness.value, (next: unknown) => { harness.value = next; }];
  },
  useEffect: (effect: () => void | (() => void)) => {
    harness.cleanup?.();
    harness.cleanup = effect() ?? null;
  }
}));

import {
  useActiveViewFromStore,
  usePortfolioFromStore,
  usePortfolioSelectorFromStore
} from './portfolioSubscriptions';

const localStorageMock = {
  getItem: (_key: string) => null,
  setItem: (_key: string, _value: string) => undefined,
  removeItem: (_key: string) => undefined
};

function resetHarness(): void {
  harness.cleanup?.();
  harness.cleanup = null;
  harness.initialized = false;
  harness.value = undefined;
}

beforeEach(() => {
  vi.stubGlobal('localStorage', localStorageMock);
  resetHarness();
});
afterEach(() => {
  resetHarness();
  vi.unstubAllGlobals();
});

describe('portfolio subscription hook adapters', () => {
  it('selects a portfolio slice and updates only when its selected value changes', () => {
    const store = new PortfolioStore();
    const selector = (state: PortfolioState) => state.balance;
    expect(usePortfolioSelectorFromStore(selector, Object.is, store)).toBe(store.getState().balance);
    expect(harness.value).toBe(store.getState().balance);

    store.setState({ balance: 150 });
    expect(harness.value).toBe(150);
    store.setState({ balance: 150 });
    expect(harness.value).toBe(150);
  });

  it('subscribes to complete portfolio snapshots and publishes a copied state', () => {
    const store = new PortfolioStore();
    usePortfolioFromStore(store);
    const initial = harness.value as PortfolioState;
    store.setState({ balance: 225 });
    expect(harness.value).not.toBe(initial);
    expect((harness.value as PortfolioState).balance).toBe(225);
  });

  it('subscribes to the active desk independently from portfolio updates', () => {
    const store = new PortfolioStore();
    expect(useActiveViewFromStore(store)).toBe(store.getState().activeView);
    store.setActiveView('BALANCE');
    expect(harness.value).toBe('BALANCE');
    store.setState({ balance: 500 });
    expect(harness.value).toBe('BALANCE');
  });

  it('cleans up the previous subscription when the hook effect is replaced', () => {
    const first = new PortfolioStore();
    const second = new PortfolioStore();
    usePortfolioFromStore(first);
    const firstValue = harness.value;
    usePortfolioFromStore(second);
    second.setState({ balance: 375 });
    expect((harness.value as PortfolioState).balance).toBe(375);
    first.setState({ balance: 900 });
    expect(harness.value).not.toBe(first.getState());
    expect(harness.value).not.toBe(firstValue);
  });
});
