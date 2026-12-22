import { describe, expect, it } from 'vitest';
import type { BrokerCashflow, BrokerExecution } from '../types/broker';
import { createPortfolioTransactionEvent } from './portfolioTransactionJournal';
import {
  normalizeBrokerExecutions,
  normalizeBrokerCashflows
} from './brokerReconciliationNormalization';
import {
  matchBrokerExecutions,
  matchBrokerCashflows
} from './brokerReconciliationMatching';

const at = Date.parse('2026-11-06T10:00:00.000Z');
const executionOptions = {
  timeTolerance: 5 * 60 * 1000,
  maxTimingDifference: 24 * 60 * 60 * 1000,
  quantityTolerance: 1e-6,
  amountTolerance: 0.01,
  priceTolerance: 0.01
};

function execution(overrides: Partial<BrokerExecution> = {}): BrokerExecution {
  return {
    id: 'exec-1', ticker: 'AAPL', side: 'BUY', quantity: 2, price: 100,
    currency: 'USD', executedAt: new Date(at).toISOString(), tradeValue: 200,
    profit: null, marginFee: null, commission: 1, commissionCurrency: 'USD',
    raw: {}, ...overrides
  };
}

function cashflow(overrides: Partial<BrokerCashflow> = {}): BrokerCashflow {
  return {
    id: 'cashflow-1', date: new Date(at).toISOString(), type: 'Deposit',
    amount: 100, currency: 'USD', raw: {}, ...overrides
  };
}

describe('broker reconciliation matching stages', () => {
  it('aggregates fills only within the same explicit provider order', () => {
    const appTrade = createPortfolioTransactionEvent({
      type: 'trade.buy',
      effectiveAt: at,
      ticker: 'AAPL',
      quantity: 2,
      unitPrice: 100,
      currency: 'USD',
      fees: 2,
      feeCurrency: 'USD',
      externalOrderReferenceId: 'order-1'
    }, { actor: { type: 'user', id: 'investor-1' }, source: 'manual', eventId: 'app-buy', recordedAt: at });
    const normalized = normalizeBrokerExecutions({
      brokerExecutions: [
        execution({ id: 'fill-1', orderId: 'order-1', quantity: 0.75, commission: 1 }),
        execution({ id: 'fill-2', orderId: 'order-1', quantity: 1.25, commission: 1, executedAt: new Date(at + 60_000).toISOString() })
      ],
      appEvents: [appTrade],
      executionStatus: 'complete',
      cashflowStatus: 'complete',
      appHistoryStatus: 'complete'
    });

    const matched = matchBrokerExecutions(normalized, executionOptions);
    expect(matched.matchedExecutionCount).toBe(2);
    expect(matched.matchedLegacyExecutionCount).toBe(0);
    expect(matched.findings).toEqual([]);
  });

  it('classifies opposite signed cash movements rather than matching equal magnitudes', () => {
    const appDeposit = createPortfolioTransactionEvent({
      type: 'cash.deposit',
      effectiveAt: at,
      currency: 'USD',
      externalCashFlowAmount: -100
    }, { actor: { type: 'user', id: 'investor-1' }, source: 'manual', eventId: 'app-deposit', recordedAt: at });
    const normalizedExecutions = normalizeBrokerExecutions({
      brokerExecutions: [],
      appEvents: [appDeposit],
      executionStatus: 'complete',
      cashflowStatus: 'complete',
      appHistoryStatus: 'complete'
    });
    const executionMatches = matchBrokerExecutions(normalizedExecutions, executionOptions);
    const normalizedCashflows = normalizeBrokerCashflows({
      brokerCashflows: [cashflow()],
      appEvents: [appDeposit],
      cashflowStatus: 'complete',
      appHistoryStatus: 'complete'
    }, executionMatches);

    const matched = matchBrokerCashflows(normalizedCashflows, {
      maxTimingDifference: 24 * 60 * 60 * 1000,
      amountTolerance: 0.01
    });
    expect(matched.matchedCashflowCount).toBe(0);
    expect(matched.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_direction_mismatch',
      brokerValue: 100,
      appValue: -100,
      brokerReferences: ['cashflow-1'],
      appEventIds: ['app-deposit']
    }));
  });
});
