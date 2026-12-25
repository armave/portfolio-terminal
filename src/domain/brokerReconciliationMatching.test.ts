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


type JournalCashflowEvent = Parameters<typeof normalizeBrokerExecutions>[0]['appEvents'][number];

function cashEvent(
  id: string,
  type: 'cash.deposit' | 'cash.withdrawal',
  amount: number,
  options: { currency?: string; cashflowCategory?: 'deposit' | 'withdrawal' } = {}
): JournalCashflowEvent {
  return createPortfolioTransactionEvent({
    type,
    effectiveAt: at,
    currency: options.currency ?? 'USD',
    externalCashFlowAmount: amount,
    ...(options.cashflowCategory ? { cashflowCategory: options.cashflowCategory } : {})
  }, {
    actor: { type: 'user', id: 'investor-1' },
    source: 'manual',
    eventId: id,
    recordedAt: at
  });
}

function reconcileCashflows(
  brokerCashflows: readonly BrokerCashflow[],
  appEvents: readonly JournalCashflowEvent[],
  statuses: {
    cashflowStatus?: 'complete' | 'partial' | 'unavailable';
    appHistoryStatus?: 'complete' | 'partial' | 'unavailable';
  } = {}
) {
  const cashflowStatus = statuses.cashflowStatus ?? 'complete';
  const appHistoryStatus = statuses.appHistoryStatus ?? 'complete';
  const prior = matchBrokerExecutions(normalizeBrokerExecutions({
    brokerExecutions: [],
    appEvents,
    executionStatus: 'complete',
    cashflowStatus,
    appHistoryStatus
  }), executionOptions);
  const normalized = normalizeBrokerCashflows({
    brokerCashflows,
    appEvents,
    cashflowStatus,
    appHistoryStatus
  }, prior);
  return matchBrokerCashflows(normalized, {
    maxTimingDifference: 24 * 60 * 60 * 1000,
    amountTolerance: 0.01
  });
}

describe('broker cashflow matching edge cases', () => {
  it('matches equal-signed cashflow evidence without creating a discrepancy', () => {
    const result = reconcileCashflows(
      [cashflow()],
      [cashEvent('app-deposit', 'cash.deposit', 100)]
    );

    expect(result.matchedCashflowCount).toBe(1);
    expect(result.findings).toEqual([]);
    expect(result.confidence).toBe('confirmed');
  });

  it('keeps equally strong opposite-sign fallback candidates ambiguous', () => {
    const result = reconcileCashflows(
      [cashflow()],
      [
        cashEvent('app-deposit-a', 'cash.deposit', -100),
        cashEvent('app-deposit-b', 'cash.deposit', -100)
      ]
    );

    expect(result.matchedCashflowCount).toBe(0);
    expect(result.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_match_ambiguous',
      confidence: 'provisional',
      appEventIds: ['app-deposit-a', 'app-deposit-b']
    }));
    expect(result.confidence).toBe('provisional');
    expect(result.sourceDataIncomplete).toBe(true);
  });

  it('reports cashflow type and category mismatches without selecting them as exact matches', () => {
    const typeMismatch = reconcileCashflows(
      [cashflow()],
      [cashEvent('app-withdrawal', 'cash.withdrawal', 100)]
    );
    const categoryMismatch = reconcileCashflows(
      [cashflow()],
      [cashEvent('app-misclassified-deposit', 'cash.deposit', 100, {
        cashflowCategory: 'withdrawal'
      })]
    );

    expect(typeMismatch.matchedCashflowCount).toBe(0);
    expect(typeMismatch.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_type_mismatch',
      brokerReferences: ['cashflow-1'],
      appEventIds: ['app-withdrawal']
    }));
    expect(categoryMismatch.matchedCashflowCount).toBe(0);
    expect(categoryMismatch.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_type_mismatch',
      appEventIds: ['app-misclassified-deposit']
    }));
  });

  it('reports amount differences and never treats another currency as an FX match', () => {
    const amountMismatch = reconcileCashflows(
      [cashflow()],
      [cashEvent('app-deposit', 'cash.deposit', 125)]
    );
    const currencyMismatch = reconcileCashflows(
      [cashflow()],
      [cashEvent('app-deposit-eur', 'cash.deposit', 100, { currency: 'EUR' })]
    );

    expect(amountMismatch.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_amount_mismatch',
      brokerValue: 100,
      appValue: 125,
      difference: -25
    }));
    expect(currencyMismatch.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_currency_mismatch',
      brokerValue: 100,
      appValue: 100,
      brokerCurrency: undefined,
      appCurrency: undefined
    }));
    expect(currencyMismatch.matchedCashflowCount).toBe(0);
  });

  it('does not match or infer absence when a broker timestamp is unavailable', () => {
    const result = reconcileCashflows(
      [cashflow({ date: 'not-a-date' })],
      [cashEvent('app-deposit', 'cash.deposit', 100)]
    );

    expect(result.matchedCashflowCount).toBe(0);
    expect(result.sourceDataIncomplete).toBe(true);
    expect(result.findings).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'cashflow_missing_in_app' }),
      expect.objectContaining({ type: 'cashflow_missing_in_broker' })
    ]));
  });

  it('reports unmatched rows only when both histories provide complete absence evidence', () => {
    const missingApp = reconcileCashflows([cashflow()], []);
    const missingBroker = reconcileCashflows([], [
      cashEvent('app-deposit', 'cash.deposit', 100)
    ]);
    const partialBrokerHistory = reconcileCashflows([cashflow()], [], {
      cashflowStatus: 'partial',
      appHistoryStatus: 'partial'
    });

    expect(missingApp.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_missing_in_app',
      brokerReferences: ['cashflow-1']
    }));
    expect(missingBroker.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_missing_in_broker',
      appEventIds: ['app-deposit']
    }));
    expect(partialBrokerHistory.findings).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'cashflow_missing_in_app' }),
      expect.objectContaining({ type: 'cashflow_missing_in_broker' })
    ]));
    expect(partialBrokerHistory.confidence).toBe('provisional');
  });
});
