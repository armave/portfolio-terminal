import { describe, expect, it } from 'vitest';
import { createBlankPortfolioState } from '../portfolioDefaults';
import {
  preparePositionSale,
  reducePositionBuy,
  reducePositionEdit,
  reducePositionSale,
  reducePositionTargetPrice,
  reducePositionTrancheRemoval
} from './positionCommands';

describe('position command reducers', () => {
  it('records a buy immutably and settles cost against free cash before debt', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.cashCushion.freeCash = 1_000;
    const next = reducePositionBuy(state, {
      ticker: 'AAPL',
      shares: 2,
      price: 100,
      purchaseDate: '2026-01-02',
      buyCommission: 1.5,
      lotId: 'lot-aapl-1',
      lastTradeAt: 1_800_000_100_000
    });

    expect(next.positions.AAPL.shares).toBe(2);
    expect(next.positions.AAPL.tranches).toEqual([{
      qty: 2,
      price: 100,
      date: '2026-01-02',
      buyCommission: 1.5,
      lotId: 'lot-aapl-1'
    }]);
    expect(next.cashCushion.freeCash).toBe(798.5);
    expect(next.balance).toBe(0);
    expect(state.positions.AAPL).toBeUndefined();
    expect(state.cashCushion.freeCash).toBe(1_000);
  });

  it('leaves the original position unchanged when deleting one tranche', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.positions.AAPL = {
      ticker: 'AAPL',
      shares: 5,
      currentPrice: 100,
      pt: 120,
      commBuy: 2,
      tranches: [
        { qty: 2, price: 90, date: '2026-01-01' },
        { qty: 3, price: 100, date: '2026-01-02' }
      ]
    };

    const next = reducePositionTrancheRemoval(state, { ticker: 'AAPL', trancheIndex: 0 });
    expect(next.positions.AAPL.shares).toBe(3);
    expect(next.positions.AAPL.tranches).toHaveLength(1);
    expect(state.positions.AAPL.tranches).toHaveLength(2);
  });

  it('reduces a FIFO sale to a deterministic state transition and journal draft', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.positions.AAPL = {
      ticker: 'AAPL',
      shares: 10,
      currentPrice: 100,
      pt: 120,
      commBuy: 1,
      startDate: '2026-01-02',
      tranches: [{
        qty: 10,
        price: 100,
        date: '2026-01-02',
        lotId: 'lot-aapl-1',
        buyCommission: 1
      }]
    };
    const payload = {
      ticker: 'AAPL',
      sharesToSell: 5,
      sellPrice: 120,
      date: '2026-02-02',
      closedAt: 1_800_000_200_000,
      closedTradeId: 'AAPL-closed-1',
      fallbackTimestamp: 1_800_000_200_000
    };
    const prepared = preparePositionSale(state, payload);

    expect(prepared).not.toBeNull();
    expect(prepared?.state.positions.AAPL.shares).toBe(5);
    expect(prepared?.state.closedTrades[0].shares).toBe(5);
    expect(prepared?.event.type).toBe('trade.sell');
    expect(reducePositionSale(state, payload)).toEqual(prepared?.state);
    expect(state.positions.AAPL.shares).toBe(10);
  });

  it('edits tracked position commission metadata immutably', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.positions.AAPL = {
      ticker: 'AAPL', shares: 2, currentPrice: 100, pt: 120, commBuy: 1, tranches: []
    };
    const next = reducePositionEdit(state, {
      ticker: 'AAPL',
      changes: { commBuy: 2.5, tranches: [{ qty: 2, price: 95, buyCommission: 2.5 }] }
    });
    expect(next.positions.AAPL.commBuy).toBe(2.5);
    expect(next.positions.AAPL.tranches?.[0].buyCommission).toBe(2.5);
    expect(state.positions.AAPL.commBuy).toBe(1);
    expect(reducePositionEdit(state, { ticker: 'MISSING', changes: { commBuy: 3 } })).toBe(state);
  });

  it('updates only the target price and preserves missing-position no-ops', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.positions.AAPL = {
      ticker: 'AAPL',
      shares: 1,
      currentPrice: 100,
      pt: 110,
      commBuy: 0,
      tranches: []
    };

    const next = reducePositionTargetPrice(state, { ticker: 'AAPL', targetPrice: 125 });
    expect(next.positions.AAPL.pt).toBe(125);
    expect(state.positions.AAPL.pt).toBe(110);
    expect(reducePositionTargetPrice(state, { ticker: 'MISSING', targetPrice: 50 })).toBe(state);
  });
});
