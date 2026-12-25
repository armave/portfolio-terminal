import { describe, expect, it } from 'vitest';
import type { BrokerExecution } from '../types/broker';
import { createPortfolioTransactionEvent } from './portfolioTransactionJournal';
import { normalizeBrokerExecutions } from './brokerReconciliationNormalization';
import { matchBrokerBuyExecutions } from './brokerExecutionBuyMatching';
import { matchBrokerSellExecutions } from './brokerExecutionSellMatching';

const at = Date.parse('2026-11-06T10:00:00.000Z');
const options = {
  timeTolerance: 300_000,
  maxTimingDifference: 86_400_000,
  quantityTolerance: 1e-6,
  amountTolerance: 0.01,
  priceTolerance: 0.01
};

function execution(id: string, side: 'BUY' | 'SELL'): BrokerExecution {
  return {
    id, ticker: 'AAPL', side, quantity: 2, price: 100, currency: 'USD',
    executedAt: new Date(at).toISOString(), tradeValue: 200, profit: null,
    marginFee: null, commission: 1, commissionCurrency: 'USD', raw: {}
  };
}

function trade(type: 'trade.buy' | 'trade.sell') {
  return createPortfolioTransactionEvent({
    type, effectiveAt: at, ticker: 'AAPL', quantity: 2, unitPrice: 100,
    currency: 'USD', fees: 1, feeCurrency: 'USD'
  }, { actor: { type: 'user' }, source: 'manual', eventId: type, recordedAt: at });
}

function normalized() {
  return normalizeBrokerExecutions({
    brokerExecutions: [execution('buy-fill', 'BUY'), execution('sell-fill', 'SELL')],
    appEvents: [trade('trade.buy'), trade('trade.sell')],
    executionStatus: 'complete',
    cashflowStatus: 'complete',
    appHistoryStatus: 'complete'
  });
}

describe('side-specific broker execution matching', () => {
  it('matches buy fills without consuming sell evidence', () => {
    const result = matchBrokerBuyExecutions(normalized(), options);
    expect(result.matchedExecutionCount).toBe(1);
    expect(result.matchedLegacyClosedSaleCount).toBe(0);
    expect(result.findings).toEqual([]);
  });

  it('matches sell fills without consuming buy evidence', () => {
    const result = matchBrokerSellExecutions(normalized(), options);
    expect(result.matchedExecutionCount).toBe(1);
    expect(result.matchedLegacyClosedSaleCount).toBe(0);
    expect(result.findings).toEqual([]);
  });
});
