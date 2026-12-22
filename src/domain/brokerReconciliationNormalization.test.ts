import { describe, expect, it } from 'vitest';
import type { BrokerCashflow, BrokerExecution } from '../types/broker';
import {
  hasExplicitSignedCashflowAmount,
  normalizeBrokerExecutions,
  normalizeBrokerCashflows,
  normalizeCashflow,
  normalizeExecution
} from './brokerReconciliationNormalization';
import { createPortfolioTransactionEvent } from './portfolioTransactionJournal';

const at = Date.parse('2026-11-06T10:00:00.000Z');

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
    id: 'cashflow-1', date: new Date(at).toISOString(), type: 'Dividend',
    amount: 5, currency: 'USD', raw: {}, ...overrides
  };
}

describe('broker reconciliation normalization stage', () => {
  it('normalizes stable execution facts without manufacturing missing amounts or timestamps', () => {
    const normalized = normalizeExecution(execution({ price: null as unknown as number, executedAt: '' }));
    expect(normalized).toMatchObject({
      ticker: 'AAPL',
      side: 'buy',
      quantity: 2,
      price: null,
      at: null
    });
  });

  it('normalizes withdrawal amounts using the existing broker cashflow sign convention', () => {
    expect(normalizeCashflow(cashflow({ type: 'Withdrawal', amount: 100 }))?.amount).toBe(-100);
  });

  it('detects whether an app cashflow explicitly carries its signed movement', () => {
    const explicit = createPortfolioTransactionEvent({
      type: 'cash.deposit',
      effectiveAt: at,
      currency: 'USD',
      externalCashFlowAmount: -100
    }, { actor: { type: 'user', id: 'investor-1' }, source: 'manual', eventId: 'deposit-1', recordedAt: at });
    const derivedOnly = createPortfolioTransactionEvent({
      type: 'dividend',
      effectiveAt: at,
      currency: 'USD',
      grossAmount: 10
    }, { actor: { type: 'user', id: 'investor-1' }, source: 'manual', eventId: 'dividend-1', recordedAt: at });

    expect(hasExplicitSignedCashflowAmount(explicit)).toBe(true);
    expect(hasExplicitSignedCashflowAmount(derivedOnly)).toBe(false);
  });

  it('deduplicates exact broker execution observations and excludes conflicting revisions', () => {
    const duplicate = normalizeBrokerExecutions({
      brokerExecutions: [execution(), execution()],
      appEvents: [],
      executionStatus: 'complete',
      cashflowStatus: 'complete',
      appHistoryStatus: 'complete'
    });
    expect(duplicate.uniqueBrokerRows).toHaveLength(1);
    expect(duplicate.findings).toContainEqual(expect.objectContaining({ type: 'duplicate_broker_execution' }));

    const conflict = normalizeBrokerExecutions({
      brokerExecutions: [execution(), execution({ commission: 2 })],
      appEvents: [],
      executionStatus: 'complete',
      cashflowStatus: 'complete',
      appHistoryStatus: 'complete'
    });
    expect(conflict.uniqueBrokerRows).toHaveLength(0);
    expect(conflict.findings).toContainEqual(expect.objectContaining({ type: 'execution_revision_conflict' }));
    expect(conflict.sourceDataIncomplete).toBe(true);
  });

  it('deduplicates broker cashflows after applying the same normalized sign convention', () => {
    const executions = normalizeBrokerExecutions({
      brokerExecutions: [],
      appEvents: [],
      executionStatus: 'complete',
      cashflowStatus: 'complete',
      appHistoryStatus: 'complete'
    });
    const cashflows = normalizeBrokerCashflows({
      brokerCashflows: [cashflow(), cashflow()],
      appEvents: [],
      cashflowStatus: 'complete',
      appHistoryStatus: 'complete'
    }, executions);

    expect(cashflows.brokerCashflows).toHaveLength(1);
    expect(cashflows.findings).toContainEqual(expect.objectContaining({ type: 'duplicate_broker_cashflow' }));
  });
});
