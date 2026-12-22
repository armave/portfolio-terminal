import { describe, expect, it } from 'vitest';
import {
  buildCashActivityRows,
  categoryLabel,
  type CashActivityRowsInput
} from './cashActivityRows';
import type { PortfolioTransactionEvent } from '../../types/portfolioTransaction';

function event(overrides: Partial<PortfolioTransactionEvent> = {}): PortfolioTransactionEvent {
  const base: PortfolioTransactionEvent = {
    id: 'event-1',
    schemaVersion: 1,
    type: 'cash.deposit',
    actor: { type: 'system' },
    source: 'account-adjustment',
    effectiveAt: Date.UTC(2026, 11, 21, 10),
    recordedAt: Date.UTC(2026, 11, 21, 10),
    currency: 'USD',
    grossAmount: 50,
    cashDelta: 50
  };
  return {
    ...base,
    ...overrides,
    actor: overrides.actor ?? base.actor
  };
}

function snapshot(
  cashflows: NonNullable<CashActivityRowsInput['cashflows']> = [],
  transactionEvents: NonNullable<CashActivityRowsInput['transactionEvents']> = []
): CashActivityRowsInput {
  return { cashflows, transactionEvents };
}

describe('Cash Activity row projection', () => {
  it('normalizes provider rows while preserving signed amounts, date precision, and safe evidence', () => {
    const rows = buildCashActivityRows(snapshot([{
      id: 'freedom-100',
      date: '2026-12-21',
      type: 'Deposit',
      amount: 125.5,
      currency: 'usd',
      identityQuality: 'provider',
      raw: { sum: '125.50', account_id: 'must-not-be-projected' }
    }]), 'en');

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'broker:freedom-100',
      timestamp: Date.UTC(2026, 11, 21),
      dateOnly: true,
      category: 'deposit',
      description: 'Deposit',
      amount: 125.5,
      reportedAmount: 125.5,
      signedCash: 125.5,
      currency: 'USD',
      identityQuality: 'provider',
      providerReference: '100',
      source: 'TradeNet',
      quality: 'verified'
    });
    expect(rows[0].evidenceFields).toContainEqual({
      kind: 'raw', label: 'provider_operation_id', value: '100'
    });
    expect(rows[0].searchText).toContain('125.50');
    expect(rows[0].searchText).not.toContain('account_id');
  });

  it('retains fallback identities as provisional even when the cash direction is known', () => {
    const rows = buildCashActivityRows(snapshot([{
      id: 'freedom-2026-12-21|commission|-9.50000000|usd|service fee',
      date: '2026-12-21',
      type: 'Commission',
      amount: -9.5,
      currency: 'USD',
      identityQuality: 'fallback',
      raw: { sum: '-9.50' }
    }]), 'en');

    expect(rows[0]).toMatchObject({
      category: 'commission',
      amount: 9.5,
      reportedAmount: -9.5,
      signedCash: -9.5,
      identityQuality: 'fallback',
      quality: 'provisional'
    });
  });

  it('does not infer trade direction when legacy identity and signed source evidence are incomplete', () => {
    const rows = buildCashActivityRows(snapshot([{
      id: 'freedom-unmatched-trade',
      date: '2026-12-21T10:00:00Z',
      type: 'TRADE-712663259-USD',
      description: 'Buy 2 META.US (trade #712663259)',
      amount: -600,
      currency: 'USD',
      identityQuality: 'provider',
      raw: {}
    }]), 'en');

    expect(rows[0]).toMatchObject({
      category: 'trade',
      reportedAmount: -600,
      signedCash: null,
      quality: 'provisional'
    });
  });

  it('keeps malformed amounts unavailable rather than coercing them to zero', () => {
    const rows = buildCashActivityRows(snapshot([{
      id: 'freedom-101',
      date: '2026-12-21',
      type: 'Deposit',
      amount: Number.NaN,
      currency: 'USD',
      identityQuality: 'provider',
      raw: { sum: 'not-a-number' }
    }]), 'en');

    expect(rows[0]).toMatchObject({
      amount: null,
      reportedAmount: null,
      signedCash: null
    });
  });

  it('excludes broker journal copies and retains manual app history as provisional evidence', () => {
    const rows = buildCashActivityRows(snapshot([], [
      event({
        id: 'broker-copy',
        actor: { type: 'broker' },
        source: 'broker-cashflow'
      }),
      event({
        id: 'manual-cash',
        actor: { type: 'user' },
        source: 'manual-cash-activity',
        note: 'Historical cash note'
      })
    ]), 'en');

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'app:manual-cash',
      source: 'App',
      identityQuality: 'app',
      quality: 'provisional',
      legacyManual: true,
      description: 'Historical cash note'
    });
  });

  it('keeps debt-only margin interest separate from available cash movement', () => {
    const rows = buildCashActivityRows(snapshot([], [
      event({
        id: 'margin-interest',
        type: 'margin.interest',
        source: 'system-margin-interest',
        financingCost: 4.25,
        grossAmount: undefined,
        cashDelta: 0,
        marginDebtDelta: 4.25
      })
    ]), 'en');

    expect(rows[0]).toMatchObject({
      category: 'margin_interest',
      amount: 4.25,
      signedCash: 0,
      signedDebt: 4.25,
      debtOnly: true,
      quality: 'verified'
    });
  });

  it('sorts newest rows first with a stable ID tie-break and uses the supplied locale', () => {
    const rows = buildCashActivityRows(snapshot([
      { id: 'freedom-z', date: '2026-12-20', type: 'Deposit', amount: 1, currency: 'USD', identityQuality: 'provider', raw: { sum: '1' } },
      { id: 'freedom-b', date: '2026-12-21', type: 'Deposit', amount: 2, currency: 'USD', identityQuality: 'provider', raw: { sum: '2' } },
      { id: 'freedom-a', date: '2026-12-21', type: 'Deposit', amount: 3, currency: 'USD', identityQuality: 'provider', raw: { sum: '3' } }
    ]), 'en');

    expect(rows.map(row => row.id)).toEqual([
      'broker:freedom-a', 'broker:freedom-b', 'broker:freedom-z'
    ]);
    expect(categoryLabel('order_reservation', 'en')).toBe('Order reservation');
    expect(rows.every(row => row.searchText === row.searchText.toLowerCase())).toBe(true);
  });
});
