import { describe, expect, it } from 'vitest';
import { createBlankPortfolioState } from '../portfolioDefaults';
import { reducePortfolioStoreCommand } from './portfolioStoreCommandReducer';

describe('portfolio store command reducers', () => {
  it('updates only the selected position target price without mutating the source state', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.positions.AAPL = {
      ticker: 'AAPL',
      shares: 2,
      currentPrice: 190,
      pt: 200,
      commBuy: 0,
      tranches: []
    };
    const next = reducePortfolioStoreCommand(state, {
      type: 'position-target-price.set',
      ticker: 'AAPL',
      targetPrice: 220
    });
    expect(next.positions.AAPL.pt).toBe(220);
    expect(state.positions.AAPL.pt).toBe(200);
    expect(next.positions).not.toBe(state.positions);
    expect(next.positions.AAPL.tranches).toBe(state.positions.AAPL.tranches);
  });

  it('keeps the same state when a target-price command references a missing position', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    expect(reducePortfolioStoreCommand(state, {
      type: 'position-target-price.set',
      ticker: 'MISSING',
      targetPrice: 10
    })).toBe(state);
  });

  it('applies rollover and transient pending-mutation commands immutably', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    const rollover = reducePortfolioStoreCommand(state, {
      type: 'rollover-timestamp.set',
      timestamp: 1_800_000_100_000
    });
    expect(rollover.lastRolloverTimestamp).toBe(1_800_000_100_000);
    expect(state.lastRolloverTimestamp).not.toBe(rollover.lastRolloverTimestamp);
    const pending = reducePortfolioStoreCommand(rollover, {
      type: 'pending-mutation.set',
      mutation: null
    });
    expect(pending).not.toBe(rollover);
    expect(pending.pendingMutation).toBeNull();
  });
});
