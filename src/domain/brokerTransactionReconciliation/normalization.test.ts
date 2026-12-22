import { describe, expect, it } from 'vitest';
import type { BrokerCashflow, BrokerExecution } from '../../types/broker';
import type { ClosedTrade } from '../../types/portfolio';
import type { PortfolioTransactionEvent, PortfolioTransactionEventType } from '../../types/portfolioTransaction';
import { createPortfolioTransactionEvent } from '../portfolioTransactionJournal';
import {
  currency,
  eventAmount,
  eventSide,
  findUnresolvedCashAdjustmentReversals,
  hasSameKnownCurrency,
  normalizeCashflow,
  normalizeExecution,
  normalizeLegacyClosedSale,
  number,
  sameCashflowObservation,
  sameExecutionObservation,
  text,
  ticker,
  timestamp
} from '../brokerReconciliationNormalization';

const at = Date.parse('2026-11-06T10:00:00.000Z');
let eventSequence = 0;

function execution(overrides: Partial<BrokerExecution> = {}): BrokerExecution {
  return {
    id: 'exec-1',
    ticker: 'AAPL',
    side: 'BUY',
    quantity: 2,
    price: 100,
    currency: 'USD',
    executedAt: new Date(at).toISOString(),
    tradeValue: 200,
    profit: null,
    marginFee: null,
    commission: 1,
    commissionCurrency: 'USD',
    raw: {},
    ...overrides
  };
}

function cashflow(overrides: Partial<BrokerCashflow> = {}): BrokerCashflow {
  return {
    id: 'cashflow-1',
    date: new Date(at).toISOString(),
    type: 'dividend',
    amount: 5,
    currency: 'USD',
    raw: {},
    ...overrides
  };
}

function appEvent(
  type: PortfolioTransactionEventType,
  overrides: Partial<Parameters<typeof createPortfolioTransactionEvent>[0]> = {}
): PortfolioTransactionEvent {
  eventSequence += 1;
  return createPortfolioTransactionEvent(
    { type, effectiveAt: at, currency: 'USD', ...overrides },
    {
      actor: { type: 'user', id: 'normalization-test' },
      source: 'normalization-test',
      eventId: 'normalization-test-' + eventSequence,
      recordedAt: at
    }
  );
}

describe('broker reconciliation evidence normalization', () => {
  it('normalizes shared text, currency, ticker, number and timestamp values conservatively', () => {
    expect(text('  AAPL  ')).toBe('AAPL');
    expect(text(undefined)).toBe('');
    expect(currency(' usd ')).toBe('USD');
    expect(currency(null)).toBe('');
    expect(hasSameKnownCurrency('usd', 'USD')).toBe(true);
    expect(hasSameKnownCurrency(undefined, 'USD')).toBe(false);
    expect(ticker('aapl.us')).toBe('AAPL');
    expect(number('12.5')).toBe(12.5);
    expect(number('')).toBeNull();
    expect(number(Number.NaN)).toBeNull();
    expect(timestamp(1_800_000_000)).toBe(1_800_000_000_000);
    expect(timestamp(1_800_000_000_000)).toBe(1_800_000_000_000);
    expect(timestamp('2026-11-06T10:00:00.000Z')).toBe(at);
    expect(timestamp(100)).toBeNull();
  });

  it('normalizes broker fills while rejecting incomplete or unsupported execution identity', () => {
    expect(normalizeExecution(execution({
      id: 'fill-1',
      ticker: ' aapl.us ',
      side: ' purchase '
    }))).toMatchObject({
      id: 'fill-1',
      ticker: 'AAPL',
      side: 'buy',
      quantity: 2,
      price: 100,
      currency: 'USD',
      fee: 1,
      feeCurrency: 'USD',
      at
    });

    expect(normalizeExecution(execution({ quantity: null }))).toBeNull();
    expect(normalizeExecution(execution({ side: 'unknown' }))).toBeNull();
    expect(normalizeExecution(execution({ ticker: '  ' }))).toBeNull();
    expect(normalizeExecution(execution({ executedAt: null }))).toMatchObject({ at: null });
  });

  it('keeps legacy closed-sale normalization sale-only and requires source price and date', () => {
    const valid = {
      id: 'closed-sale-1',
      ticker: 'aapl.us',
      shares: 2,
      sellPrice: 110,
      sellDate: '2026-11-06'
    } as unknown as ClosedTrade;
    expect(normalizeLegacyClosedSale(valid, 0)).toMatchObject({
      id: 'closed-sale-1',
      ticker: 'AAPL',
      quantity: 2,
      price: 110,
      at: Date.parse('2026-11-06'),
      dateOnly: true
    });

    expect(normalizeLegacyClosedSale({ ...valid, sellPrice: null } as unknown as ClosedTrade, 0)).toBeNull();
    expect(normalizeLegacyClosedSale({ ...valid, sellDate: null } as unknown as ClosedTrade, 0)).toBeNull();
  });

  it('classifies supported broker cashflows and leaves unknown provider rows unclassified', () => {
    expect(normalizeCashflow(cashflow({ id: 'dividend-1', currency: 'usd' }))).toMatchObject({
      id: 'dividend-1',
      type: 'dividend',
      category: 'dividend',
      amount: 5,
      currency: 'USD',
      at
    });
    expect(normalizeCashflow(cashflow({ type: 'provider-specific-event' }))).toBeNull();
    expect(normalizeCashflow(cashflow({ amount: Number.NaN }))).toBeNull();
  });

  it('normalizes explicit TradeNet agent-fee reversal codes as positive commission credits', () => {
    for (const typeCode of ['agent_fee_reverted', 'agent_fee_annual_reverted']) {
      const typeCodeName = typeCode.replace(/_/g, ' ');
      expect(normalizeCashflow(cashflow({
        id: `fee-reversal-${typeCode}`,
        type: 'Agent fee',
        amount: 6.25,
        raw: { type_code: typeCode, type_code_name: typeCodeName }
      }))).toMatchObject({
        type: 'fee',
        category: 'commission',
        amount: 6.25,
        currency: 'USD',
        at
      });
    }

    expect(normalizeCashflow(cashflow({
      id: 'ordinary-agent-fee',
      type: 'Agent fee',
      amount: 6.25,
      raw: { type_code: 'agent_fee', type_code_name: 'Agent fee' }
    }))).toMatchObject({
      type: 'fee',
      category: 'commission',
      amount: -6.25
    });
  });

  it('compares normalized observations without relying on array order or provider IDs', () => {
    const leftExecution = normalizeExecution(execution({ id: 'fill-left' }));
    const rightExecution = normalizeExecution(execution({ id: 'fill-right' }));
    const changedExecution = normalizeExecution(execution({ id: 'fill-right', commission: 2 }));
    expect(leftExecution).not.toBeNull();
    expect(rightExecution).not.toBeNull();
    expect(sameExecutionObservation(leftExecution!, rightExecution!)).toBe(true);
    expect(sameExecutionObservation(leftExecution!, changedExecution!)).toBe(false);

    const leftCashflow = normalizeCashflow(cashflow({ id: 'cash-left' }));
    const rightCashflow = normalizeCashflow(cashflow({ id: 'cash-right' }));
    const changedCashflow = normalizeCashflow(cashflow({ id: 'cash-right', amount: 6 }));
    expect(leftCashflow).not.toBeNull();
    expect(rightCashflow).not.toBeNull();
    expect(sameCashflowObservation(leftCashflow!, rightCashflow!)).toBe(true);
    expect(sameCashflowObservation(leftCashflow!, changedCashflow!)).toBe(false);
  });

  it('uses event-specific amounts and retains linked cash-adjustment reversals as unresolved evidence', () => {
    const cashEvent = appEvent('cash.deposit', { externalCashFlowAmount: 12 });
    const interestEvent = appEvent('margin.interest', {
      financingCost: 4,
      marginDebtDelta: 5,
      grossAmount: 6,
      cashDelta: -7
    });
    expect(eventAmount(cashEvent)).toBe(12);
    expect(eventAmount(interestEvent)).toBe(4);
    expect(eventSide(appEvent('trade.buy'))).toBe('buy');
    expect(eventSide(appEvent('cash.deposit'))).toBeNull();

    const original = appEvent('cash.adjustment', { grossAmount: 10, cashDelta: 10 });
    const correctionB = appEvent('correction', { relatedEventId: original.id });
    const correctionA = appEvent('correction', { relatedEventId: original.id });
    const unrelated = appEvent('correction', { relatedEventId: 'missing-original' });
    const result = findUnresolvedCashAdjustmentReversals([
      correctionB, unrelated, original, correctionA
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].original.id).toBe(original.id);
    expect(result[0].corrections.map(item => item.id)).toEqual(
      [correctionA.id, correctionB.id].sort()
    );
  });
});
