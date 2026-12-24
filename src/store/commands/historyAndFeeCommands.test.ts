import { describe, expect, it } from 'vitest';
import { createBlankPortfolioState } from '../portfolioDefaults';
import {
  prepareClosedTradeDeletion,
  reduceClosedTradeDeletion,
  reduceBalanceAdjustmentReversal,
  prepareReconciliationReview,
  reduceClosedHistoryFeeSync
} from './historyAndFeeCommands';

describe('history and fee command reducers', () => {
  it('commits broker fee-sync projections as one immutable snapshot', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    const closedTrades = [{
      id: 'closed-1',
      ticker: 'AAPL',
      shares: 1,
      feesAndCommissions: 1,
      marginInterest: 0,
      marginFee: 0,
      netProfit: 9
    }];
    const next = reduceClosedHistoryFeeSync(state, {
      changes: { brokerExecutedTrades: [] },
      closedTrades,
      transactionEvents: []
    });

    expect(next.closedTrades).toEqual(closedTrades);
    expect(next).not.toBe(state);
    expect(state.closedTrades).toEqual([]);
  });

  it('deletes a closed-history row without rewriting the append-only journal', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    const event = {
      id: 'sale-event',
      ticker: 'AAPL',
      type: 'trade.sell',
      schemaVersion: 1,
      actor: { type: 'user' },
      source: 'unit-test',
      effectiveAt: 1_800_000_000_000,
      recordedAt: 1_800_000_000_000
    } as const;
    state.transactionEvents = [event];
    state.closedTrades = [{ id: 'closed-1', transactionEventId: event.id, ticker: 'AAPL', shares: 1 }];
    const prepared = prepareClosedTradeDeletion(state, {
      index: 0,
      tradeId: 'closed-1',
      ticker: 'AAPL',
      quantity: 1,
      effectiveAt: 1_800_000_100_000
    });

    expect(prepared?.state.closedTrades).toEqual([]);
    expect(reduceClosedTradeDeletion(state, {
      index: 0, tradeId: 'closed-1', ticker: 'AAPL', quantity: 1,
      effectiveAt: 1_800_000_100_000
    })).toEqual(prepared?.state);
    expect(prepared?.state.transactionEvents).toBe(state.transactionEvents);
    expect(prepared?.event.type).toBe('history.correction');
    expect(state.closedTrades).toHaveLength(1);
  });

  it('reverses an eligible balance adjustment immutably without removing its source event', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    state.cashCushion.freeCash = 10;
    state.cashBalance = 10;
    state.transactionEvents = [{
      id: 'cash-adjustment-1',
      type: 'cash.adjustment',
      schemaVersion: 1,
      actor: { type: 'user' },
      source: 'unit-test',
      effectiveAt: 1_800_000_000_000,
      recordedAt: 1_800_000_000_000,
      cashDelta: 10
    }];
    const next = reduceBalanceAdjustmentReversal(state, {
      originalEventId: 'cash-adjustment-1',
      reason: 'Corrected duplicate deposit.',
      effectiveAt: 1_800_000_100_000
    });
    expect(next.cashCushion.freeCash).toBe(0);
    expect(next.transactionEvents).toBe(state.transactionEvents);
    expect(state.cashCushion.freeCash).toBe(10);
  });

  it('creates an audit-only review event without changing portfolio values', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    const prepared = prepareReconciliationReview(state, {
      section: 'activity',
      findingId: 'finding-1',
      findingType: 'cashflow-mismatch',
      subject: 'AAPL',
      reason: 'Reviewed against the broker report.',
      effectiveAt: 1_800_000_100_000
    });

    expect(prepared.state.positions).toBe(state.positions);
    expect(prepared.state.balance).toBe(state.balance);
    expect(prepared.event.type).toBe('portfolio.reconciliation');
  });
});
