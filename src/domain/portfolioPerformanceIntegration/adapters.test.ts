import { describe, expect, it } from 'vitest';
import type { PortfolioState } from '../../types/portfolio';
import type { PortfolioTransactionEvent, PortfolioTransactionEventType } from '../../types/portfolioTransaction';
import { createPortfolioTransactionEvent } from '../portfolioTransactionJournal';
import {
  mapAttributionItemFlows,
  mapExternalCashFlows,
  mapIncomeCostAdjustments
} from './adapters';

const START = Date.parse('2026-01-01T00:00:00.000Z');
const END = START + 24 * 60 * 60 * 1000;
const MID = START + 12 * 60 * 60 * 1000;
let eventSequence = 0;

function event(
  type: PortfolioTransactionEventType,
  overrides: Partial<Parameters<typeof createPortfolioTransactionEvent>[0]> = {},
  actor: 'user' | 'broker' = 'user',
  source = 'manual'
): PortfolioTransactionEvent {
  eventSequence += 1;
  return createPortfolioTransactionEvent(
    { type, effectiveAt: MID, currency: 'USD', ...overrides },
    {
      actor: { type: actor, id: 'performance-adapter-test' },
      source,
      eventId: 'performance-adapter-' + eventSequence,
      recordedAt: MID
    }
  );
}

function isFailure<T>(result: { value: T; warnings: string[] } | { reason: string; warnings: string[] }): result is { reason: string; warnings: string[] } {
  return 'reason' in result;
}

describe('portfolio performance source adapters', () => {
  it('maps verified deposits and withdrawals into external flows with signed type semantics', () => {
    const deposit = event('cash.deposit', {
      externalCashFlowAmount: 100,
      externalReferenceId: 'deposit-1'
    }, 'broker', 'freedom-tradenet-cashflow');
    const withdrawal = event('cash.withdrawal', {
      externalCashFlowAmount: -25,
      externalReferenceId: 'withdrawal-1'
    }, 'broker', 'freedom-tradenet-cashflow');

    const result = mapExternalCashFlows([deposit, withdrawal], START, END, 'USD');
    expect(isFailure(result)).toBe(false);
    if (!isFailure(result)) {
      expect(result.value).toEqual([
        { timestamp: MID, amount: 100, type: 'contribution', currency: 'USD', quality: 'current' },
        { timestamp: MID, amount: 25, type: 'withdrawal', currency: 'USD', quality: 'current' }
      ]);
    }
  });

  it('withholds performance flows when unsupported adjustments or currencies cannot be verified', () => {
    const missingAdjustment = event('cash.adjustment', {
      grossAmount: undefined,
      externalCashFlowAmount: undefined,
      cashDelta: undefined
    });
    const missingAmount = mapExternalCashFlows([missingAdjustment], START, END, 'USD');
    expect(isFailure(missingAmount)).toBe(true);
    if (isFailure(missingAmount)) {
      expect(missingAmount.reason).toContain('missing a valid amount');
    }

    const foreignDeposit = event('cash.deposit', {
      externalCashFlowAmount: 100,
      currency: 'AMD'
    }, 'broker', 'freedom-tradenet-cashflow');
    const foreignCurrency = mapExternalCashFlows([foreignDeposit], START, END, 'USD');
    expect(isFailure(foreignCurrency)).toBe(true);
    if (isFailure(foreignCurrency)) {
      expect(foreignCurrency.reason).toContain('different or unknown currency');
    }
  });

  it('preserves the legacy mixed-currency rejection when no historical FX converter is supplied', () => {
    const foreignBuy = event('trade.buy', {
      ticker: 'ACME',
      quantity: 1,
      grossAmount: 100,
      fees: 1,
      cashDelta: -101,
      marginDebtDelta: 0,
      currency: 'EUR'
    });
    const tradeResult = mapAttributionItemFlows([foreignBuy], [], START, END, 'USD');
    expect(isFailure(tradeResult)).toBe(true);
    if (isFailure(tradeResult)) {
      expect(tradeResult.reason).toContain('different or unknown currency');
    }

    const incomeResult = mapIncomeCostAdjustments([{
      id: 'foreign-dividend',
      date: new Date(MID).toISOString(),
      type: 'Dividend',
      amount: 1,
      currency: 'EUR',
      raw: { operation_type: 'Dividend' }
    }], [], START, END, 'USD');
    expect(isFailure(incomeResult)).toBe(true);
    if (isFailure(incomeResult)) {
      expect(incomeResult.reason).toContain('different/unknown currency');
    }
  });

  it('reconciles buy-side attribution movements without converting internal transfers into external flows', () => {
    const buy = event('trade.buy', {
      ticker: 'AAPL',
      quantity: 2,
      grossAmount: 200,
      fees: 1,
      cashDelta: -201,
      marginDebtDelta: 0,
      feeCurrency: 'USD'
    });
    const result = mapAttributionItemFlows([buy], [], START, END, 'USD');
    expect(isFailure(result)).toBe(false);
    if (!isFailure(result)) {
      expect(result.value.get('position:AAPL')).toEqual([
        { timestamp: MID, amount: 200, type: 'contribution', currency: 'USD', quality: 'current' }
      ]);
      expect(result.value.get('cash')).toEqual([
        { timestamp: MID, amount: -200, type: 'withdrawal', currency: 'USD', quality: 'current' }
      ]);
      expect(result.value.has('margin-debt')).toBe(false);
    }
  });

  it('converts quote-currency trade values while preserving USD account cash and debt movements', () => {
    const buy = event('trade.buy', {
      ticker: 'ACME',
      quantity: 1,
      grossAmount: 92,
      fees: 0.92,
      currency: 'EUR',
      feeCurrency: 'EUR',
      cashDelta: -100.5,
      marginDebtDelta: 0.5
    });
    const convert = (amount: number, sourceCurrency: string) =>
      sourceCurrency === 'EUR' ? amount / 0.92 : sourceCurrency === 'USD' ? amount : null;
    const result = mapAttributionItemFlows(
      [buy], [], START, END, 'USD',
      (amount, sourceCurrency) => convert(amount, sourceCurrency)
    );
    expect(isFailure(result)).toBe(false);
    if (!isFailure(result)) {
      expect(result.value.get('position:ACME')).toEqual([
        { timestamp: MID, amount: 100, type: 'contribution', currency: 'USD', quality: 'current' }
      ]);
      expect(result.value.get('cash')).toEqual([
        { timestamp: MID, amount: -99.5, type: 'withdrawal', currency: 'USD', quality: 'current' }
      ]);
      expect(result.value.get('margin-debt')).toEqual([
        { timestamp: MID, amount: -0.5, type: 'withdrawal', currency: 'USD', quality: 'current' }
      ]);
    }
  });

  it('marks legacy trade currency metadata provisional and rejects unreconciled signed movements', () => {
    const legacyBuy = event('trade.buy', {
      ticker: 'AAPL',
      quantity: 2,
      grossAmount: 200,
      fees: 1,
      cashDelta: -201,
      marginDebtDelta: 0,
      currency: undefined,
      feeCurrency: undefined
    });
    const provisional = mapAttributionItemFlows([legacyBuy], [], START, END, 'USD');
    expect(isFailure(provisional)).toBe(false);
    if (!isFailure(provisional)) {
      expect(provisional.value.get('position:AAPL')?.[0].quality).toBe('provisional');
      expect(provisional.warnings).toContain(
        'One or more trade journal events predate explicit currency metadata; attribution is provisional.'
      );
    }

    const inconsistentBuy = event('trade.buy', {
      ticker: 'AAPL',
      quantity: 2,
      grossAmount: 200,
      fees: 1,
      cashDelta: -180,
      marginDebtDelta: 0
    });
    const rejected = mapAttributionItemFlows([inconsistentBuy], [], START, END, 'USD');
    expect(isFailure(rejected)).toBe(true);
    if (isFailure(rejected)) {
      expect(rejected.reason).toContain('does not reconcile across security, cash and margin-debt buckets');
    }
  });

  it('reports sourced commission summaries and rejects cashflows without a verifiable timestamp', () => {
    const rows: NonNullable<PortfolioState['cashflows']> = [{
      id: 'freedom-commission-1',
      date: new Date(MID).toISOString(),
      type: 'Commission',
      amount: -2,
      currency: 'USD',
      description: 'Broker commission',
      raw: { operation_type: 'Commission' }
    }];
    const result = mapIncomeCostAdjustments(rows, [], START, END, 'USD');
    expect(isFailure(result)).toBe(false);
    if (!isFailure(result)) {
      expect(result.value).toEqual([{
        timestamp: MID,
        type: 'commission',
        amount: 2,
        currency: 'USD',
        quality: 'current'
      }]);
    }

    const unbounded = mapIncomeCostAdjustments([{
      ...rows[0],
      date: ''
    }], [], START, END, 'USD');
    expect(isFailure(unbounded)).toBe(true);
    if (isFailure(unbounded)) {
      expect(unbounded.reason).toContain('missing a verifiable timestamp');
    }
  });
});
