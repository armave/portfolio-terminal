import { describe, expect, it } from 'vitest';
import type { PortfolioState } from '../../types/portfolio';
import { subscribeToPortfolioSelector } from '../../store/portfolioSubscriptions';
import {
  areBrokerReconciliationPortfolioSelectionsEqual,
  areTradesDeskPortfolioSelectionsEqual,
  selectBrokerReconciliationPortfolioState,
  selectTradesDeskPortfolioState
} from './tradesDeskStateSelectors';

function makePortfolioState(overrides: Record<string, unknown> = {}): PortfolioState {
  return {
    brokerExecutedTrades: [{ id: 'execution-1' }],
    positions: { AAPL: { ticker: 'AAPL', shares: 10, currentPrice: 100 } },
    cashflows: [],
    transactionEvents: [],
    closedTrades: [],
    activeTrancheTypes: {},
    activeTrancheMixes: {},
    activeTrancheGuestAssignments: {},
    activeTrancheGuestAssignmentDetails: {},
    closedTradeAllocations: {},
    cashCushion: { holdings: [] },
    brokerAccountInfo: null,
    ...overrides
  } as unknown as PortfolioState;
}

describe('Trades desk portfolio subscriptions', () => {
  it('ignores high-frequency position, cash-holding, broker-snapshot and journal updates once executions exist', () => {
    const initialState = makePortfolioState();
    const initial = selectTradesDeskPortfolioState(initialState);
    const updated = selectTradesDeskPortfolioState(makePortfolioState({
      brokerExecutedTrades: initialState.brokerExecutedTrades,
      positions: { MSFT: { ticker: 'MSFT', shares: 4, currentPrice: 420 } },
      cashCushion: { holdings: [{ ticker: 'NVDA', shares: 2 }] } as unknown as PortfolioState['cashCushion'],
      brokerAccountInfo: { loaded: true, positions: [] } as unknown as PortfolioState['brokerAccountInfo'],
      transactionEvents: [{ id: 'journal-update' }] as unknown as PortfolioState['transactionEvents']
    }));

    expect(initial.positionsForAllocation).toBe(initialState.positions);
    expect(areTradesDeskPortfolioSelectionsEqual(initial, updated)).toBe(true);
  });

  it('retains canonical positions as an allocator input until broker executions are available', () => {
    const firstPositions = { AAPL: { ticker: 'AAPL', shares: 10 } };
    const first = selectTradesDeskPortfolioState(makePortfolioState({
      brokerExecutedTrades: [],
      positions: firstPositions
    }));
    const next = selectTradesDeskPortfolioState(makePortfolioState({
      brokerExecutedTrades: [],
      positions: { AAPL: { ticker: 'AAPL', shares: 12 } }
    }));

    expect(first.positionsForAllocation).toBe(firstPositions);
    expect(areTradesDeskPortfolioSelectionsEqual(first, next)).toBe(false);
  });

  it('continues to notify the main desk for fee, execution and closed-history inputs', () => {
    const first = selectTradesDeskPortfolioState(makePortfolioState());
    const changed = selectTradesDeskPortfolioState(makePortfolioState({
      cashflows: [{ id: 'cashflow-1' }] as unknown as PortfolioState['cashflows']
    }));

    expect(areTradesDeskPortfolioSelectionsEqual(first, changed)).toBe(false);
  });

  it('suppresses quote-only store notifications but publishes the latest selection on real history changes', () => {
    let currentState = makePortfolioState();
    const listeners = new Set<(state: PortfolioState) => void>();
    const store = {
      getState: () => currentState,
      subscribe: (listener: (state: PortfolioState) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      }
    };
    const observed: ReturnType<typeof selectTradesDeskPortfolioState>[] = [];
    const unsubscribe = subscribeToPortfolioSelector(
      selectTradesDeskPortfolioState,
      (selection) => observed.push(selection),
      store,
      areTradesDeskPortfolioSelectionsEqual
    );

    expect(observed).toHaveLength(1);
    const brokerExecutions = currentState.brokerExecutedTrades;
    currentState = makePortfolioState({
      brokerExecutedTrades: brokerExecutions,
      positions: { MSFT: { ticker: 'MSFT', shares: 6, currentPrice: 450 } }
    });
    listeners.forEach(listener => listener(currentState));
    expect(observed).toHaveLength(1);

    currentState = makePortfolioState({
      brokerExecutedTrades: brokerExecutions,
      positions: { MSFT: { ticker: 'MSFT', shares: 6, currentPrice: 450 } },
      closedTrades: [{ id: 'closed-1' }] as unknown as PortfolioState['closedTrades']
    });
    listeners.forEach(listener => listener(currentState));
    expect(observed).toHaveLength(2);
    expect(observed[1].positionsForAllocation).toBe(currentState.positions);

    unsubscribe();
  });
});

describe('on-demand broker reconciliation subscriptions', () => {
  it('retains all canonical evidence inputs in its own selection', () => {
    const state = makePortfolioState();
    const initial = selectBrokerReconciliationPortfolioState(state);
    const changed = selectBrokerReconciliationPortfolioState(makePortfolioState({
      positions: { MSFT: { ticker: 'MSFT', shares: 2 } },
      transactionEvents: [{ id: 'review-event' }] as unknown as PortfolioState['transactionEvents']
    }));

    expect(initial.positions).toBe(state.positions);
    expect(initial.transactionEvents).toBe(state.transactionEvents);
    expect(areBrokerReconciliationPortfolioSelectionsEqual(initial, changed)).toBe(false);
  });
});
