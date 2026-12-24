import { describe, expect, it } from 'vitest';
import { createBlankPortfolioState } from '../portfolioDefaults';
import {
  prepareCashHoldingAdd,
  reduceCashHoldingAdd,
  prepareCashHoldingSale,
  reduceCashHoldingSale,
  reduceCashCushionStatePatch,
  reduceCashHoldingRemoval
} from './cashCushionCommands';

describe('cash-cushion command reducers', () => {
  it('adds an app-owned acquisition lot without changing free cash', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    const prepared = prepareCashHoldingAdd(state, {
      ticker: 'AAPL',
      shares: 4,
      manualPrice: 25,
      effectiveAt: 1_800_000_000_000,
      acquisitionDate: '2026-01-02',
      eventId: 'cash-buy-1'
    });

    expect(prepared?.state.cashCushion.holdings[0]).toMatchObject({
      ticker: 'AAPL',
      shares: 4,
      averagePrice: 25,
      lots: [{
        lotId: 'cash-lot-cash-buy-1',
        qty: 4,
        price: 25,
        buyCommission: 0
      }]
    });
    expect(prepared?.state.cashCushion.freeCash).toBe(0);
    expect(reduceCashHoldingAdd(state, {
      ticker: 'AAPL', shares: 4, manualPrice: 25,
      effectiveAt: 1_800_000_000_000, acquisitionDate: '2026-01-02', eventId: 'cash-buy-1'
    })).toEqual(prepared?.state);
    expect(prepared?.event.cashDelta).toBe(0);
    expect(state.cashCushion.holdings).toHaveLength(0);
  });

  it('removes a cash holding without fabricating sale proceeds', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.cashCushion.holdings = [{ ticker: 'MSFT', shares: 3 }];
    const next = reduceCashHoldingRemoval(state, {
      ticker: 'MSFT',
      targetIndex: 0,
      quantity: 3,
      effectiveAt: 1_800_000_000_000
    });

    expect(next.cashCushion.holdings).toEqual([]);
    expect(next.cashCushion.freeCash).toBe(0);
    expect(state.cashCushion.holdings).toHaveLength(1);
  });

  it('sells covered app lots with FIFO allocation and a separate cash settlement', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.cashCushion.holdings = [{
      ticker: 'AAPL',
      shares: 10,
      averagePrice: 10,
      lots: [{
        lotId: 'cash-lot-1',
        qty: 10,
        price: 10,
        date: '2026-01-02',
        acquiredAt: 1_800_000_000_000,
        buyCommission: 0
      }]
    }];

    const prepared = prepareCashHoldingSale(state, {
      ticker: 'AAPL',
      sharesToSell: 4,
      sellPrice: 12,
      effectiveAt: 1_800_000_100_000
    });
    expect(prepared).not.toBeNull();
    expect(prepared?.state.cashCushion.holdings[0].shares).toBe(6);
    expect(prepared?.event.type).toBe('cash-holding.sell');
    expect(prepared?.event.lotAllocations).toBeDefined();
    expect(reduceCashHoldingSale(state, {
      ticker: 'AAPL', sharesToSell: 4, sellPrice: 12, effectiveAt: 1_800_000_100_000
    })).toEqual(prepared?.state);
    expect(state.cashCushion.holdings[0].shares).toBe(10);
  });

  it('routes cash funding and guest-assignment fields through an immutable patch', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    const assignments = { 'tranche-1': 'guest-1' };
    const next = reduceCashCushionStatePatch(state, {
      activeTrancheGuestAssignments: assignments,
      activeTrancheTypes: { 'tranche-1': 'cash' },
      closedTradeAllocations: {
        'trade-1': { fundingType: 'cash', cashQuantity: 1, marginQuantity: 0 }
      }
    });

    expect(next.activeTrancheGuestAssignments).toEqual(assignments);
    expect(next.activeTrancheTypes?.['tranche-1']).toBe('cash');
    expect(next.closedTradeAllocations?.['trade-1'].cashQuantity).toBe(1);
    expect(state.activeTrancheGuestAssignments).toEqual({});
  });
});
