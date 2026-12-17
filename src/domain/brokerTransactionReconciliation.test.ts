import { describe, expect, it } from 'vitest';
import type { BrokerCashflow, BrokerExecution } from '../types/broker';
import type { ClosedTrade } from '../types/portfolio';
import { createPortfolioTransactionEvent } from './portfolioTransactionJournal';
import type { PortfolioTransactionEvent, PortfolioTransactionEventType } from '../types/portfolioTransaction';
import { getExecutionReconciliationFeedStatus, reconcileBrokerActivity } from './brokerTransactionReconciliation';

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
    id: 'cashflow-1', date: new Date(at).toISOString(), type: 'dividend',
    amount: 5, currency: 'USD', raw: {}, ...overrides
  };
}
function appEvent(
  type: PortfolioTransactionEventType,
  overrides: Partial<Parameters<typeof createPortfolioTransactionEvent>[0]> = {}
): PortfolioTransactionEvent {
  return createPortfolioTransactionEvent({
    type, effectiveAt: at, ticker: 'AAPL', quantity: 2, unitPrice: 100,
    currency: 'USD', fees: 1, feeCurrency: 'USD', ...overrides
  }, { actor: { type: 'user', id: 'investor-1' }, source: 'manual', eventId: `app-${type}`, recordedAt: at });
}
function reconcile(
  brokerExecutions: BrokerExecution[],
  appEvents: PortfolioTransactionEvent[],
  extra: Partial<Parameters<typeof reconcileBrokerActivity>[0]> = {}
) {
  return reconcileBrokerActivity({
    brokerExecutions,
    brokerCashflows: [],
    appEvents,
    executionStatus: 'complete',
    cashflowStatus: 'complete',
    appHistoryStatus: 'complete',
    now: at + 60_000,
    ...extra
  });
}


describe('absence-based finding qualification', () => {
  it('suppresses app-only execution claims while broker execution history is partial', () => {
    const report = reconcile([], [appEvent('trade.buy')], { executionStatus: 'partial' });

    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_missing_in_broker'
    }));
    expect(report.warnings).toContain(
      'Broker execution history is incomplete; absence-based findings are suppressed.'
    );
  });

  it('suppresses broker-only execution claims while app journal coverage is incomplete', () => {
    const report = reconcile([execution()], [], { appHistoryStatus: 'partial' });

    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_missing_in_app'
    }));
    expect(report.warnings).toContain(
      'App transaction journal coverage is incomplete; absence-based findings are suppressed.'
    );
  });

  it('suppresses app-only cashflow claims while broker cashflow history is partial', () => {
    const report = reconcile([], [
      appEvent('dividend', { externalCashFlowAmount: 5 })
    ], { cashflowStatus: 'partial' });

    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'cashflow_missing_in_broker'
    }));
  });

  it('suppresses broker-only cashflow claims while app journal coverage is incomplete', () => {
    const report = reconcile([], [], {
      brokerCashflows: [cashflow()],
      appHistoryStatus: 'partial'
    });

    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'cashflow_missing_in_app'
    }));
  });

  it('suppresses app-only execution claims when broker history contains an unclassifiable row', () => {
    const report = reconcile(
      [execution({ quantity: null })],
      [appEvent('trade.buy')]
    );

    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_unclassified'
    }));
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_missing_in_broker'
    }));
  });

  it('suppresses broker-only execution claims when app execution identity evidence is incomplete', () => {
    const report = reconcile(
      [execution()],
      [appEvent('trade.buy', { quantity: undefined })]
    );

    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_missing_in_app'
    }));
    expect(report.warnings).toContain(
      'App execution evidence is incomplete; absence-based findings are suppressed.'
    );
  });

  it('suppresses app-only cashflow claims when broker cashflow rows are unclassified', () => {
    const report = reconcile([], [
      appEvent('dividend', { externalCashFlowAmount: 5 })
    ], { brokerCashflows: [cashflow({ type: 'provider-specific-event' })] });

    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_unclassified'
    }));
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'cashflow_missing_in_broker'
    }));
  });

  it('suppresses broker-only cashflow claims when app amount evidence is missing', () => {
    const report = reconcile([], [
      appEvent('dividend', {
        externalCashFlowAmount: undefined,
        cashDelta: undefined,
        grossAmount: undefined,
        netAmount: undefined
      })
    ], { brokerCashflows: [cashflow()] });

    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'cashflow_missing_in_app'
    }));
  });

  it('retains observed mismatches as provisional findings when a feed is partial', () => {
    const report = reconcile(
      [execution({ quantity: 3 })],
      [appEvent('trade.buy')],
      { executionStatus: 'partial' }
    );

    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_quantity_mismatch',
      confidence: 'provisional'
    }));
  });
});

describe('broker execution feed readiness', () => {
  it.each([
    ['ready', 'complete'],
    ['loading', 'partial'],
    ['refreshing', 'partial'],
    ['stale', 'partial'],
    ['error', 'partial']
  ] as const)('treats %s as %s for reconciliation', (status, expected) => {
    expect(getExecutionReconciliationFeedStatus(status)).toBe(expected);
  });
});

describe('reconcileBrokerActivity', () => {
  it('matches an execution by normalized ticker, side, quantity, price, currency and timestamp', () => {
    const report = reconcile([execution({ ticker: 'AAPL.US' })], [appEvent('trade.buy')]);
    expect(report.status).toBe('matched');
    expect(report.matchedExecutionCount).toBe(1);
    expect(report.findings).toEqual([]);
  });

  it('leaves equally ranked app fallback candidates ambiguous instead of using recordedAt or input order', () => {
    const makeAppEvent = (eventId: string, recordedAt: number) => createPortfolioTransactionEvent({
      type: 'trade.buy',
      effectiveAt: at,
      ticker: 'AAPL',
      quantity: 2,
      unitPrice: 100,
      currency: 'USD',
      fees: 1,
      feeCurrency: 'USD'
    }, {
      actor: { type: 'user', id: 'investor-1' },
      source: 'manual',
      eventId,
      recordedAt
    });
    const first = makeAppEvent('app-trade-a', at);
    const second = makeAppEvent('app-trade-b', at + 10_000);

    for (const appEvents of [[first, second], [second, first]]) {
      const report = reconcile([execution()], appEvents);
      expect(report.status).toBe('partial');
      expect(report.matchedExecutionCount).toBe(0);
      expect(report.findings).toContainEqual(expect.objectContaining({
        type: 'execution_match_ambiguous',
        confidence: 'provisional',
        brokerReferences: ['exec-1'],
        appEventIds: ['app-trade-a', 'app-trade-b']
      }));
      expect(report.warnings).toContain(
        'A broker execution has multiple equally strong app fallback candidates; manual review is required.'
      );
    }
  });

  it('keeps equally plausible broker executions competing for one app event ambiguous in either input order', () => {
    const first = execution({ id: 'exec-a' });
    const second = execution({ id: 'exec-b' });
    const app = appEvent('trade.buy');

    const reports = [
      reconcile([first, second], [app]),
      reconcile([second, first], [app])
    ];
    for (const report of reports) {
      expect(report.status).toBe('partial');
      expect(report.matchedExecutionCount).toBe(0);
      expect(report.findings).toContainEqual(expect.objectContaining({
        type: 'execution_match_ambiguous',
        confidence: 'provisional',
        brokerReferences: ['exec-a', 'exec-b'],
        appEventIds: ['app-trade.buy']
      }));
      expect(report.findings.some(finding =>
        finding.type === 'execution_missing_in_app' || finding.type === 'execution_missing_in_broker'
      )).toBe(false);
    }
    expect(reports[0].findings.map(finding => finding.id).sort())
      .toEqual(reports[1].findings.map(finding => finding.id).sort());
  });

  it('uses an exact provider execution reference to resolve otherwise competing broker rows', () => {
    const app = appEvent('trade.buy', { externalReferenceId: 'exec-a' });
    const report = reconcile([
      execution({ id: 'exec-b' }),
      execution({ id: 'exec-a' })
    ], [app]);

    expect(report.matchedExecutionCount).toBe(1);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_missing_in_app',
      brokerReferences: ['exec-b']
    }));
    expect(report.findings.some(finding => finding.type === 'execution_match_ambiguous')).toBe(false);
  });

  it('reports execution currency differences only when the provider fill ID proves identity', () => {
    const exactMatch = reconcile([
      execution({ id: 'exec-currency', currency: 'USD', price: 100 })
    ], [
      appEvent('trade.buy', {
        externalReferenceId: 'exec-currency',
        currency: 'EUR',
        unitPrice: 100
      })
    ]);

    expect(exactMatch.matchedExecutionCount).toBe(1);
    expect(exactMatch.findings).toContainEqual(expect.objectContaining({
      type: 'execution_currency_mismatch',
      brokerCurrency: 'USD',
      appCurrency: 'EUR',
      brokerReferences: ['exec-currency'],
      appEventIds: ['app-trade.buy']
    }));
    expect(exactMatch.findings.some(finding => finding.type === 'execution_price_mismatch')).toBe(false);

    const fallbackOnly = reconcile([
      execution({ id: 'exec-fallback-currency', currency: 'USD' })
    ], [appEvent('trade.buy', { currency: 'EUR' })]);
    expect(fallbackOnly.matchedExecutionCount).toBe(0);
    expect(fallbackOnly.findings.some(finding => finding.type === 'execution_currency_mismatch')).toBe(false);
  });

  it('does not let a different provider execution ID claim an app event with a stable reference', () => {
    const app = appEvent('trade.buy', { externalReferenceId: 'provider-fill-expected' });
    const report = reconcile([
      execution({ id: 'nearby-fill-same-ticker' })
    ], [app]);

    expect(report.matchedExecutionCount).toBe(0);
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'execution_missing_in_app',
        brokerReferences: ['nearby-fill-same-ticker']
      }),
      expect.objectContaining({
        type: 'execution_missing_in_broker',
        appEventIds: ['app-trade.buy']
      })
    ]));
    expect(report.findings.some(finding => finding.type === 'execution_match_ambiguous')).toBe(false);
  });

  it('does not use a timestamp-free broker row for fallback matching or infer an absence from it', () => {
    const report = reconcile(
      [execution({ id: '', executedAt: null })],
      [appEvent('trade.buy')]
    );

    expect(report.status).toBe('partial');
    expect(report.matchedExecutionCount).toBe(0);
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_missing_in_app'
    }));
  });

  it('surfaces missing execution values instead of treating them as verified matches', () => {
    const broker = execution({
      id: 'exec-incomplete',
      price: null,
      commission: null,
      currency: '',
      executedAt: null
    });
    const app = createPortfolioTransactionEvent({
      type: 'trade.buy',
      effectiveAt: at,
      ticker: 'AAPL',
      externalReferenceId: 'exec-incomplete'
    }, {
      actor: { type: 'user' },
      source: 'manual',
      eventId: 'app-trade.buy',
      recordedAt: at
    });
    const report = reconcile([broker], [app]);

    expect(report.status).toBe('partial');
    expect(report.matchedExecutionCount).toBe(1);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_data_incomplete',
      confidence: 'provisional',
      brokerReferences: ['exec-incomplete'],
      appEventIds: ['app-trade.buy'],
      missingFields: expect.arrayContaining([
        'App execution quantity',
        'Broker execution price',
        'App execution price',
        'Broker execution timestamp',
        'Broker execution currency',
        'App transaction currency',
        'Broker execution commission',
        'App transaction commission'
      ])
    }));
    expect(report.findings.some(finding =>
      finding.type === 'execution_quantity_mismatch' ||
      finding.type === 'execution_price_mismatch' || finding.type === 'execution_fee_mismatch'
    )).toBe(false);
  });

  it('reports commission differences without converting currencies or changing inputs', () => {
    const broker = execution({ commission: 1.5 });
    const app = appEvent('trade.buy');
    const beforeBroker = structuredClone(broker);
    const beforeApp = structuredClone(app);
    const report = reconcile([broker], [app]);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_fee_mismatch', brokerValue: 1.5, appValue: 1,
      brokerReferences: ['exec-1'], appEventIds: ['app-trade.buy']
    }));
    expect(broker).toEqual(beforeBroker);
    expect(app).toEqual(beforeApp);
  });

  it('reports quantity and price differences against a same-instrument app trade', () => {
    const report = reconcile(
      [execution({ quantity: 3, price: 101 })],
      [appEvent('trade.buy')]
    );
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'execution_quantity_mismatch', brokerValue: 3, appValue: 2 }),
      expect.objectContaining({ type: 'execution_price_mismatch', brokerValue: 101, appValue: 100 })
    ]));
  });

  it('does not compare fee amounts when a missing fee currency resolves to a different trade currency', () => {
    const missingBrokerFeeCurrency = reconcile(
      [execution({ commission: 1.5, commissionCurrency: '' })],
      [appEvent('trade.buy', { fees: 1, feeCurrency: 'EUR' })]
    );
    expect(missingBrokerFeeCurrency.findings).toContainEqual(expect.objectContaining({
      type: 'execution_fee_currency_mismatch'
    }));
    expect(missingBrokerFeeCurrency.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_fee_mismatch'
    }));

    const missingAppFeeCurrency = reconcile(
      [execution({ commission: 1.5, commissionCurrency: 'EUR' })],
      [appEvent('trade.buy', { fees: 1, feeCurrency: undefined, currency: 'USD' })]
    );
    expect(missingAppFeeCurrency.findings).toContainEqual(expect.objectContaining({
      type: 'execution_fee_currency_mismatch'
    }));
    expect(missingAppFeeCurrency.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_fee_mismatch'
    }));
  });

  it('reports execution fee currency differences without attempting FX conversion', () => {
    const report = reconcile(
      [execution({ commission: 1, commissionCurrency: 'USD' })],
      [appEvent('trade.buy', { fees: 1, feeCurrency: 'EUR' })]
    );
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_fee_currency_mismatch',
      currency: 'USD'
    }));
  });

  it('does not compare broker sell commission to the app sell event total-cost field', () => {
    const report = reconcile(
      [execution({ side: 'SELL', commission: 1 })],
      [appEvent('trade.sell', { fees: 8 })]
    );
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_fee_mismatch'
    }));
  });

  it('does not flag intraday broker fills against date-only app trade records on the same day', () => {
    const dateOnly = createPortfolioTransactionEvent({
      type: 'trade.buy',
      effectiveAt: Date.parse('2026-11-06T00:00:00.000Z'),
      ticker: 'AAPL', quantity: 2, unitPrice: 100, currency: 'USD', fees: 1
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-date-only', recordedAt: at });
    const report = reconcile(
      [execution({ executedAt: '2026-11-06T15:30:00.000Z' })],
      [dateOnly]
    );
    expect(report.findings).toEqual([]);
    expect(report.matchedExecutionCount).toBe(1);
  });

  it('classifies timestamp differences beyond the normal tolerance as timing findings', () => {
    const report = reconcile(
      [execution({ executedAt: new Date(at + 60 * 60_000).toISOString() })],
      [appEvent('trade.buy')]
    );
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_timing_difference',
      difference: 60 * 60_000
    }));
  });

  it('aggregates multiple broker partial fills against one app transaction', () => {
    const report = reconcile([
      execution({ id: 'fill-1', orderId: 'order-1', quantity: 0.75, price: 100, commission: 0.4 }),
      execution({ id: 'fill-2', orderId: 'order-1', quantity: 1.25, price: 100, commission: 0.6 })
    ], [appEvent('trade.buy')]);
    expect(report.matchedExecutionCount).toBe(2);
    expect(report.findings).toEqual([]);
    expect(report.status).toBe('matched');
  });

  it('does not aggregate same-symbol fills from different broker orders', () => {
    const report = reconcile([
      execution({ id: 'fill-order-a', orderId: 'order-A', quantity: 0.75, price: 100 }),
      execution({ id: 'fill-order-b', orderId: 'order-B', quantity: 1.25, price: 100 })
    ], [appEvent('trade.buy')]);

    expect(report.matchedExecutionCount).toBe(0);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_match_ambiguous',
      confidence: 'provisional',
      brokerReferences: ['fill-order-a', 'fill-order-b'],
      appEventIds: ['app-trade.buy']
    }));
    expect(report.findings.some(finding =>
      finding.type === 'execution_missing_in_app' || finding.type === 'execution_missing_in_broker'
    )).toBe(false);
  });

  it('leaves partial-fill matching unresolved when parent order identity is missing', () => {
    const report = reconcile([
      execution({ id: 'fill-unlinked-1', quantity: 0.75, price: 100 }),
      execution({ id: 'fill-unlinked-2', quantity: 1.25, price: 100 })
    ], [appEvent('trade.buy')]);

    expect(report.matchedExecutionCount).toBe(0);
    expect(report.status).toBe('partial');
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_match_ambiguous',
      confidence: 'provisional',
      brokerReferences: ['fill-unlinked-1', 'fill-unlinked-2'],
      appEventIds: ['app-trade.buy']
    }));
    expect(report.findings.some(finding =>
      finding.type === 'execution_missing_in_app' || finding.type === 'execution_missing_in_broker'
    )).toBe(false);
  });

  it('reports multiple matching broker order groups as ambiguous instead of selecting one', () => {
    const report = reconcile([
      execution({ id: 'order-a-fill-1', orderId: 'order-A', quantity: 1, price: 100 }),
      execution({ id: 'order-a-fill-2', orderId: 'order-A', quantity: 1, price: 100 }),
      execution({ id: 'order-b-fill-1', orderId: 'order-B', quantity: 1, price: 100 }),
      execution({ id: 'order-b-fill-2', orderId: 'order-B', quantity: 1, price: 100 })
    ], [appEvent('trade.buy')]);

    expect(report.status).toBe('partial');
    expect(report.matchedExecutionCount).toBe(0);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_match_ambiguous',
      appEventIds: ['app-trade.buy'],
      brokerReferences: expect.arrayContaining(['order-a-fill-1', 'order-a-fill-2', 'order-b-fill-1', 'order-b-fill-2']),
      confidence: 'provisional'
    }));
  });

  it('surfaces missing values on a matched partial-fill group without substituting zero', () => {
    const app = appEvent('trade.buy');
    const report = reconcile([
      execution({ id: 'partial-incomplete-1', orderId: 'order-1', quantity: 0.75, price: null }),
      execution({ id: 'partial-incomplete-2', orderId: 'order-1', quantity: 1.25, price: 100 })
    ], [app]);

    expect(report.matchedExecutionCount).toBe(2);
    expect(report.status).toBe('partial');
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_data_incomplete',
      confidence: 'provisional',
      brokerReferences: ['partial-incomplete-1', 'partial-incomplete-2'],
      appEventIds: ['app-trade.buy'],
      missingFields: ['Broker execution price']
    }));
    expect(report.findings.some(finding => finding.type === 'execution_price_mismatch')).toBe(false);
  });

  it('uses a stable app order reference to resolve matching partial-fill groups', () => {
    const app = appEvent('trade.buy', { externalOrderReferenceId: 'order-b' });
    const report = reconcile([
      execution({ id: 'order-a-fill-1', orderId: 'order-a', quantity: 1 }),
      execution({ id: 'order-b-fill-1', orderId: 'order-b', quantity: 1 }),
      execution({ id: 'order-a-fill-2', orderId: 'order-a', quantity: 1 }),
      execution({ id: 'order-b-fill-2', orderId: 'order-b', quantity: 1 })
    ], [app]);

    expect(report.matchedExecutionCount).toBe(2);
    expect(report.findings.filter(finding => finding.type === 'execution_match_ambiguous')).toEqual([]);
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'execution_missing_in_app',
        brokerReferences: ['order-a-fill-1']
      }),
      expect.objectContaining({
        type: 'execution_missing_in_app',
        brokerReferences: ['order-a-fill-2']
      })
    ]));
  });

  it('detects duplicate broker execution identifiers', () => {
    const report = reconcile(
      [execution(), execution({ quantity: 2 })],
      [appEvent('trade.buy')]
    );
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'duplicate_broker_execution',
      brokerReferences: ['exec-1']
    }));
  });

  it('suppresses unmatched execution findings while PT-02 journal coverage is incomplete', () => {
    const report = reconcile(
      [execution({ id: 'unmatched' })],
      [],
      { appHistoryStatus: 'partial' }
    );
    expect(report.status).toBe('partial');
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_missing_in_app'
    }));
    expect(report.warnings).toContain(
      'App transaction journal coverage is incomplete; absence-based findings are suppressed.'
    );
  });

  it('matches app-authored dividends to broker cashflows while excluding broker import audit events', () => {
    const brokerCashflow: BrokerCashflow = {
      id: 'div-1', date: new Date(at).toISOString(), type: 'Dividend',
      amount: 15, currency: 'USD', description: 'Quarterly dividend', raw: {}
    };
    const importedAudit = createPortfolioTransactionEvent({
      type: 'dividend', effectiveAt: at, currency: 'USD',
      externalCashFlowAmount: 15, externalReferenceId: 'div-1'
    }, { actor: { type: 'broker' }, source: 'freedom-tradenet-cashflow', eventId: 'broker-div-1', recordedAt: at });
    const appDividend = createPortfolioTransactionEvent({
      type: 'dividend', effectiveAt: at, currency: 'USD', externalCashFlowAmount: 15
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-div-1', recordedAt: at });
    const report = reconcile([], [importedAudit, appDividend], { brokerCashflows: [brokerCashflow] });
    expect(report.matchedCashflowCount).toBe(1);
    expect(report.findings).toEqual([]);
  });

  it('keeps unknown broker cashflow categories unclassified instead of matching app balance adjustments', () => {
    const brokerCashflow: BrokerCashflow = {
      id: 'provider-unknown-activity',
      date: new Date(at).toISOString(),
      type: 'Other',
      amount: 25,
      currency: 'USD',
      description: 'Provider-specific account activity',
      raw: {}
    };
    const appAdjustment = createPortfolioTransactionEvent({
      type: 'cash.adjustment',
      effectiveAt: at,
      currency: 'USD',
      cashDelta: 25
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-cash-adjustment', recordedAt: at });

    const report = reconcile([], [appAdjustment], { brokerCashflows: [brokerCashflow] });

    expect(report.status).toBe('partial');
    expect(report.matchedCashflowCount).toBe(0);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_unclassified',
      brokerReferences: ['provider-unknown-activity'],
      confidence: 'provisional'
    }));
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'cashflow_missing_in_broker'
    }));
  });

  it('keeps linked cash-adjustment reversals provisional instead of double-counting either side', () => {
    const original = createPortfolioTransactionEvent({
      type: 'cash.adjustment',
      effectiveAt: at,
      currency: 'USD',
      cashDelta: 25
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-cash-adjustment-original', recordedAt: at });
    const correction = createPortfolioTransactionEvent({
      type: 'correction',
      effectiveAt: at + 1_000,
      currency: 'USD',
      cashDelta: -25,
      relatedEventId: original.id
    }, { actor: { type: 'user' }, source: 'transaction-reversal', eventId: 'app-cash-adjustment-reversal', recordedAt: at + 1_000 });
    const brokerCashflows = [
      cashflow({ id: 'broker-adjustment-original', type: 'Cash Adjustment', amount: 25, description: 'Balance adjustment' }),
      cashflow({ id: 'broker-adjustment-reversal', date: new Date(at + 1_000).toISOString(), type: 'Cash Adjustment', amount: -25, description: 'Balance adjustment reversal' })
    ];
    const reports = [
      reconcile([], [original, correction], { brokerCashflows }),
      reconcile([], [correction, original], { brokerCashflows: [...brokerCashflows].reverse() })
    ];

    for (const report of reports) {
      expect(report.status).toBe('partial');
      expect(report.appCashflowCount).toBe(2);
      expect(report.brokerCashflowCount).toBe(2);
      expect(report.matchedCashflowCount).toBe(0);
      expect(report.findings).toContainEqual(expect.objectContaining({
        id: 'cashflow-reversal-unresolved:app-cash-adjustment-original',
        type: 'cashflow_unclassified',
        confidence: 'provisional',
        brokerReferences: [],
        appEventIds: ['app-cash-adjustment-original', 'app-cash-adjustment-reversal']
      }));
      expect(report.findings.some(finding =>
        finding.type === 'cashflow_missing_in_app' || finding.type === 'cashflow_missing_in_broker'
      )).toBe(false);
      expect(report.warnings).toContain(
        'App cashflow evidence is incomplete; absence-based findings are suppressed.'
      );
    }
    expect(reports[0].findings).toEqual(reports[1].findings);
  });

  it('keeps malformed linked cash-adjustment reversals provisional instead of trusting the correction amount', () => {
    const original = createPortfolioTransactionEvent({
      type: 'cash.adjustment',
      effectiveAt: at,
      currency: 'USD',
      cashDelta: 25
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-cash-adjustment-inconsistent', recordedAt: at });
    const correction = createPortfolioTransactionEvent({
      type: 'correction',
      effectiveAt: at + 1_000,
      currency: 'USD',
      cashDelta: -24,
      relatedEventId: original.id
    }, { actor: { type: 'user' }, source: 'transaction-reversal', eventId: 'app-cash-adjustment-inconsistent-correction', recordedAt: at + 1_000 });

    const report = reconcile([], [original, correction], {
      brokerCashflows: [cashflow({ type: 'Cash Adjustment', amount: 25, description: 'Balance adjustment' })]
    });

    expect(report.status).toBe('partial');
    expect(report.matchedCashflowCount).toBe(0);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_unclassified',
      appEventIds: ['app-cash-adjustment-inconsistent', 'app-cash-adjustment-inconsistent-correction'],
      confidence: 'provisional'
    }));
    expect(report.findings.some(finding =>
      finding.type === 'cashflow_missing_in_app' || finding.type === 'cashflow_missing_in_broker'
    )).toBe(false);
  });

  it('matches a broker cash adjustment only when the provider explicitly labels an adjustment', () => {
    const brokerCashflow: BrokerCashflow = {
      id: 'provider-cash-adjustment',
      date: new Date(at).toISOString(),
      type: 'Cash Adjustment',
      amount: 25,
      currency: 'USD',
      description: 'Balance adjustment',
      raw: {}
    };
    const appAdjustment = createPortfolioTransactionEvent({
      type: 'cash.adjustment',
      effectiveAt: at,
      currency: 'USD',
      cashDelta: 25
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-explicit-cash-adjustment', recordedAt: at });

    const report = reconcile([], [appAdjustment], { brokerCashflows: [brokerCashflow] });

    expect(report.status).toBe('matched');
    expect(report.matchedCashflowCount).toBe(1);
    expect(report.findings).toEqual([]);
  });

  it('normalizes positive broker withdrawal magnitudes to negative account movement', () => {
    const brokerCashflow: BrokerCashflow = {
      id: 'withdraw-positive-magnitude',
      date: new Date(at).toISOString(),
      type: 'Withdrawal',
      amount: 100,
      currency: 'USD',
      raw: {}
    };
    const appWithdrawal = createPortfolioTransactionEvent({
      type: 'cash.withdrawal',
      effectiveAt: at,
      currency: 'USD',
      externalCashFlowAmount: -100
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-withdrawal-signed', recordedAt: at });

    const report = reconcile([], [appWithdrawal], { brokerCashflows: [brokerCashflow] });
    expect(report.matchedCashflowCount).toBe(1);
    expect(report.findings).toEqual([]);
  });

  it('keeps explicitly labelled margin adjustments unclassified instead of matching them as interest', () => {
    const providerAdjustment = cashflow({
      id: 'provider-margin-adjustment',
      type: 'Margin Adjustment',
      amount: -25,
      description: 'Adjustment to margin balance'
    });
    const appInterest = createPortfolioTransactionEvent({
      type: 'margin.interest',
      effectiveAt: at,
      currency: 'USD',
      externalCashFlowAmount: -25,
      financingCost: 25
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-margin-interest', recordedAt: at });

    const report = reconcile([], [appInterest], { brokerCashflows: [providerAdjustment] });

    expect(report.status).toBe('partial');
    expect(report.matchedCashflowCount).toBe(0);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_unclassified',
      brokerReferences: ['provider-margin-adjustment'],
      confidence: 'provisional'
    }));
    expect(report.findings).not.toContainEqual(expect.objectContaining({ type: 'cashflow_amount_mismatch' }));
    expect(report.findings).not.toContainEqual(expect.objectContaining({ type: 'cashflow_missing_in_app' }));
    expect(report.findings).not.toContainEqual(expect.objectContaining({ type: 'cashflow_missing_in_broker' }));
    expect(report.warnings).toContain('Broker cashflow evidence is incomplete; absence-based findings are suppressed.');
  });
  it('keeps a margin-call label unclassified instead of treating any margin wording as interest', () => {
    const providerMarginCall = cashflow({
      id: 'provider-margin-call',
      type: 'Margin Call',
      amount: -25,
      description: 'Maintenance margin call'
    });
    const appInterest = createPortfolioTransactionEvent({
      type: 'margin.interest', effectiveAt: at, currency: 'USD',
      externalCashFlowAmount: -25, financingCost: 25
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-margin-call-interest', recordedAt: at });
    const report = reconcile([], [appInterest], { brokerCashflows: [providerMarginCall] });

    expect(report.status).toBe('partial');
    expect(report.matchedCashflowCount).toBe(0);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_unclassified', brokerReferences: ['provider-margin-call'], confidence: 'provisional'
    }));
    expect(report.findings.some(finding => finding.type === 'cashflow_missing_in_app' || finding.type === 'cashflow_missing_in_broker')).toBe(false);
  });

  it('matches an explicitly labelled margin fee as margin interest', () => {
    const providerMarginFee = cashflow({ id: 'provider-margin-fee', type: 'Margin Fee', amount: -25 });
    const appInterest = createPortfolioTransactionEvent({
      type: 'margin.interest', effectiveAt: at, currency: 'USD',
      externalCashFlowAmount: -25, financingCost: 25
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-explicit-margin-fee', recordedAt: at });
    const report = reconcile([], [appInterest], { brokerCashflows: [providerMarginFee] });

    expect(report.status).toBe('matched');
    expect(report.matchedCashflowCount).toBe(1);
    expect(report.findings).toEqual([]);
  });
  it('reports cashflow amount mismatches against a same-currency app event', () => {
    const brokerCashflow: BrokerCashflow = {
      id: 'fee-amount-1', date: new Date(at).toISOString(), type: 'Fee',
      amount: -7, currency: 'USD', description: 'Account fee', raw: {}
    };
    const appFee = createPortfolioTransactionEvent({
      type: 'fee', effectiveAt: at, currency: 'USD', fees: 5
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-fee-amount', recordedAt: at });
    const report = reconcile([], [appFee], { brokerCashflows: [brokerCashflow] });
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_amount_mismatch',
      brokerValue: -7,
      appValue: 5,
      appEventIds: ['app-fee-amount']
    }));
  });

  it('classifies cashflow category mismatches separately from missing rows', () => {
    const brokerCashflow: BrokerCashflow = {
      id: 'cash-type-1', date: new Date(at).toISOString(), type: 'Dividend',
      amount: 15, currency: 'USD', description: 'Quarterly dividend', raw: {}
    };
    const appAdjustment = createPortfolioTransactionEvent({
      type: 'cash.adjustment', effectiveAt: at, currency: 'USD', externalCashFlowAmount: 15
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-adjustment', recordedAt: at });
    const report = reconcile([], [appAdjustment], { brokerCashflows: [brokerCashflow] });
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_type_mismatch',
      appEventIds: ['app-adjustment']
    }));
  });


  it('detects a signed-direction mismatch for credited interest', () => {
    const brokerInterest = cashflow({
      id: 'interest-flow-1', type: 'Interest income', amount: 5,
      description: 'Credited interest'
    });
    const appInterest = createPortfolioTransactionEvent({
      type: 'interest.income', cashflowCategory: 'interest_income', effectiveAt: at,
      currency: 'USD', grossAmount: 5, cashDelta: -5
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-interest-1', recordedAt: at });
    const report = reconcile([], [appInterest], { brokerCashflows: [brokerInterest] });
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_direction_mismatch',
      appEventIds: ['app-interest-1'],
      brokerReferences: ['interest-flow-1']
    }));
    expect(report.matchedCashflowCount).toBe(0);
  });

  it('reports a category mismatch even when both cashflows share the fee event type', () => {
    const brokerTax = cashflow({
      id: 'tax-cashflow-1', type: 'Tax withheld', amount: -4, description: 'Withholding tax'
    });
    const appCommission = createPortfolioTransactionEvent({
      type: 'fee', cashflowCategory: 'commission', effectiveAt: at, currency: 'USD',
      grossAmount: 4, fees: 4, externalCashFlowAmount: -4
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-commission-1', recordedAt: at });
    const report = reconcile([], [appCommission], { brokerCashflows: [brokerTax] });
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_type_mismatch', appEventIds: ['app-commission-1'], brokerReferences: ['tax-cashflow-1']
    }));
  });

  it('leaves equally close app cashflow candidates ambiguous and independent of input order', () => {
    const brokerCashflow: BrokerCashflow = {
      id: 'ambiguous-fee-1', date: new Date(at).toISOString(), type: 'Fee',
      amount: -5, currency: 'USD', description: 'Account fee', raw: {}
    };
    const appFee = (id: string) => createPortfolioTransactionEvent({
      type: 'fee', effectiveAt: at, currency: 'USD', fees: 5
    }, { actor: { type: 'user' }, source: 'manual', eventId: id, recordedAt: at });

    for (const appEvents of [
      [appFee('app-fee-a'), appFee('app-fee-b')],
      [appFee('app-fee-b'), appFee('app-fee-a')]
    ]) {
      const report = reconcile([], appEvents, { brokerCashflows: [brokerCashflow] });
      expect(report.status).toBe('partial');
      expect(report.matchedCashflowCount).toBe(0);
      expect(report.findings).toContainEqual(expect.objectContaining({
        type: 'cashflow_match_ambiguous',
        confidence: 'provisional',
        brokerReferences: ['ambiguous-fee-1'],
        appEventIds: ['app-fee-a', 'app-fee-b']
      }));
      expect(report.findings.some(finding =>
        finding.type === 'cashflow_missing_in_app' || finding.type === 'cashflow_missing_in_broker'
      )).toBe(false);
    }
  });

  it('keeps multiple broker rows from claiming app events already implicated in an ambiguity', () => {
    const brokerCashflow = (id: string): BrokerCashflow => ({
      id, date: new Date(at).toISOString(), type: 'Fee',
      amount: -5, currency: 'USD', description: 'Account fee', raw: {}
    });
    const appFee = (id: string) => createPortfolioTransactionEvent({
      type: 'fee', effectiveAt: at, currency: 'USD', fees: 5
    }, { actor: { type: 'user' }, source: 'manual', eventId: id, recordedAt: at });
    const brokerRows = [brokerCashflow('broker-fee-a'), brokerCashflow('broker-fee-b')];
    const appRows = [appFee('app-fee-a'), appFee('app-fee-b')];

    for (const brokerCashflows of [brokerRows, [...brokerRows].reverse()]) {
      for (const appEvents of [appRows, [...appRows].reverse()]) {
        const report = reconcile([], appEvents, { brokerCashflows });
        const ambiguousFindings = report.findings.filter(finding => finding.type === 'cashflow_match_ambiguous');
        expect(ambiguousFindings.map(finding => finding.brokerReferences[0]).sort())
          .toEqual(['broker-fee-a', 'broker-fee-b']);
        expect(ambiguousFindings.every(finding => finding.appEventIds.join('|') === 'app-fee-a|app-fee-b')).toBe(true);
        expect(report.matchedCashflowCount).toBe(0);
        expect(report.findings.some(finding =>
          finding.type === 'cashflow_missing_in_app' || finding.type === 'cashflow_missing_in_broker'
        )).toBe(false);
      }
    }
  });

  it('does not pair a currency mismatch across dates outside the matching window', () => {
    const brokerCashflow: BrokerCashflow = {
      id: 'old-fee-usd', date: new Date(at).toISOString(), type: 'Fee',
      amount: -5, currency: 'USD', description: 'Account fee', raw: {}
    };
    const appFee = createPortfolioTransactionEvent({
      type: 'fee', effectiveAt: at - 3 * 24 * 60 * 60 * 1000,
      currency: 'EUR', fees: 5
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'old-app-fee', recordedAt: at });

    const report = reconcile([], [appFee], { brokerCashflows: [brokerCashflow] });
    expect(report.matchedCashflowCount).toBe(0);
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'cashflow_missing_in_app', brokerReferences: ['old-fee-usd'] }),
      expect.objectContaining({ type: 'cashflow_missing_in_broker', appEventIds: ['old-app-fee'] })
    ]));
    expect(report.findings.some(finding => finding.type === 'cashflow_currency_mismatch')).toBe(false);
  });

  it('does not match broker cashflows when their currency is missing', () => {
    const brokerCashflow = cashflow({
      id: 'fee-missing-broker-currency',
      type: 'Fee',
      amount: -5,
      currency: ''
    });
    const appFee = createPortfolioTransactionEvent({
      type: 'fee',
      effectiveAt: at,
      currency: 'USD',
      externalCashFlowAmount: -5,
      fees: 5
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-fee-usd', recordedAt: at });

    const report = reconcile([], [appFee], { brokerCashflows: [brokerCashflow] });

    expect(report.status).toBe('partial');
    expect(report.matchedCashflowCount).toBe(0);
    expect(report.warnings).toContain(
      'One or more broker cashflows lack a verifiable currency; affected rows were excluded from matching.'
    );
    expect(report.findings.some(finding =>
      finding.type === 'cashflow_missing_in_app' || finding.type === 'cashflow_missing_in_broker'
    )).toBe(false);
    expect(report.findings.some(finding =>
      finding.type === 'cashflow_amount_mismatch' || finding.type === 'cashflow_type_mismatch'
    )).toBe(false);
  });

  it('does not match app cashflows when their currency is missing', () => {
    const brokerCashflow = cashflow({
      id: 'fee-broker-usd',
      type: 'Fee',
      amount: -5,
      currency: 'USD'
    });
    const appFee = createPortfolioTransactionEvent({
      type: 'fee',
      effectiveAt: at,
      externalCashFlowAmount: -5,
      fees: 5
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-fee-no-currency', recordedAt: at });

    const report = reconcile([], [appFee], { brokerCashflows: [brokerCashflow] });

    expect(report.status).toBe('partial');
    expect(report.matchedCashflowCount).toBe(0);
    expect(report.warnings).toContain(
      'One or more app cashflow events lack a usable amount or currency; matching is provisional.'
    );
    expect(report.findings.some(finding =>
      finding.type === 'cashflow_missing_in_app' || finding.type === 'cashflow_missing_in_broker'
    )).toBe(false);
    expect(report.findings.some(finding => finding.type === 'cashflow_currency_mismatch')).toBe(false);
  });

  it('does not match broker cashflows when their timestamp is missing', () => {
    const brokerCashflow = cashflow({
      id: 'fee-missing-broker-date',
      type: 'Fee',
      amount: -5,
      currency: 'USD',
      date: ''
    });
    const appFee = createPortfolioTransactionEvent({
      type: 'fee',
      effectiveAt: at,
      currency: 'USD',
      externalCashFlowAmount: -5,
      fees: 5
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-fee-timestamped', recordedAt: at });

    const report = reconcile([], [appFee], { brokerCashflows: [brokerCashflow] });

    expect(report.status).toBe('partial');
    expect(report.brokerCashflowCount).toBe(1);
    expect(report.matchedCashflowCount).toBe(0);
    expect(report.warnings).toContain(
      'One or more broker cashflows lack a verifiable timestamp; affected rows were excluded from matching.'
    );
    expect(report.findings.some(finding =>
      finding.type === 'cashflow_missing_in_app' || finding.type === 'cashflow_missing_in_broker'
    )).toBe(false);
    expect(report.findings.some(finding =>
      finding.type === 'cashflow_amount_mismatch' ||
      finding.type === 'cashflow_type_mismatch' ||
      finding.type === 'cashflow_currency_mismatch'
    )).toBe(false);
  });

  it('does not treat a missing app cashflow amount as zero during currency comparison', () => {
    const brokerCashflow: BrokerCashflow = {
      id: 'zero-fee-usd', date: new Date(at).toISOString(), type: 'Fee',
      amount: 0, currency: 'USD', description: 'Account fee', raw: {}
    };
    const appFeeWithoutAmount = createPortfolioTransactionEvent({
      type: 'fee', effectiveAt: at, currency: 'EUR'
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'fee-without-amount', recordedAt: at });

    const report = reconcile([], [appFeeWithoutAmount], { brokerCashflows: [brokerCashflow] });
    expect(report.matchedCashflowCount).toBe(0);
    expect(report.status).toBe('partial');
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'cashflow_missing_in_broker'
    }));
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'cashflow_missing_in_app'
    }));
    expect(report.warnings).toContain(
      'One or more app cashflow events lack a usable amount or currency; matching is provisional.'
    );
    expect(report.findings.some(finding => finding.type === 'cashflow_currency_mismatch')).toBe(false);
  });

  it('reports cashflow currency mismatches without attempting FX conversion', () => {
    const brokerCashflow: BrokerCashflow = {
      id: 'fee-1', date: new Date(at).toISOString(), type: 'Fee',
      amount: -5, currency: 'USD', description: 'Account fee', raw: {}
    };
    const appFee = createPortfolioTransactionEvent({
      type: 'fee', effectiveAt: at, currency: 'EUR', fees: 5
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-fee', recordedAt: at });
    const report = reconcile([], [appFee], { brokerCashflows: [brokerCashflow] });
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_currency_mismatch',
      brokerValue: -5,
      appEventIds: ['app-fee']
    }));
  });

  it('counts all received broker execution rows before normalization and duplicate filtering', () => {
    const report = reconcile([
      execution({ id: 'valid-source-fill' }),
      execution({ id: 'unclassified-source-fill', side: 'Unknown' }),
      execution({ id: 'conflicting-source-fill', quantity: 2 }),
      execution({ id: 'conflicting-source-fill', quantity: 3 })
    ], []);

    expect(report.brokerExecutionCount).toBe(4);
    expect(report.matchedExecutionCount).toBe(0);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_unclassified',
      brokerReferences: ['unclassified-source-fill']
    }));
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_revision_conflict',
      brokerReferences: ['conflicting-source-fill']
    }));
  });

  it('surfaces broker execution rows that cannot be normalized instead of silently dropping them', () => {
    const report = reconcile(
      [execution({ side: 'Unknown' })],
      [appEvent('trade.buy')]
    );

    expect(report.status).toBe('partial');
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'execution_unclassified',
      brokerReferences: ['exec-1'],
      confidence: 'provisional'
    }));
    expect(report.warnings).toContain(
      'One or more broker execution rows could not be classified; affected rows were excluded from matching.'
    );
  });

  it('distinguishes exact duplicate executions from conflicting revisions with the same broker ID', () => {
    const duplicate = reconcile(
      [execution(), execution()],
      [appEvent('trade.buy')]
    );
    expect(duplicate.findings).toContainEqual(expect.objectContaining({
      type: 'duplicate_broker_execution',
      brokerReferences: ['exec-1']
    }));

    const conflictReports = [
      reconcile([execution(), execution({ commission: 2 })], [appEvent('trade.buy')]),
      reconcile([execution({ commission: 2 }), execution()], [appEvent('trade.buy')])
    ];
    for (const conflict of conflictReports) {
      expect(conflict.status).toBe('partial');
      expect(conflict.findings).toContainEqual(expect.objectContaining({
        type: 'execution_revision_conflict',
        brokerReferences: ['exec-1'],
        brokerValue: null,
        appValue: null,
        confidence: 'provisional'
      }));
    }
    expect(conflictReports[0].findings.map(finding => finding.id).sort())
      .toEqual(conflictReports[1].findings.map(finding => finding.id).sort());
  });

  it('orders conflicting duplicate executions deterministically regardless of broker row order', () => {
    const rows = [
      execution({
        ticker: 'MSFT',
        side: 'SELL',
        commission: 2,
        executedAt: new Date(at + 60_000).toISOString()
      }),
      execution({
        ticker: 'AAPL',
        side: 'BUY',
        commission: 1,
        executedAt: new Date(at).toISOString()
      })
    ];

    const forward = reconcile(rows, []);
    const reverse = reconcile([...rows].reverse(), []);

    expect(forward.findings).toEqual(reverse.findings);
    expect(forward.findings).toContainEqual(expect.objectContaining({
      type: 'execution_revision_conflict',
      brokerReferences: ['exec-1'],
      subject: 'AAPL BUY'
    }));
  });

  it('counts all received broker cashflow rows before classification and duplicate filtering', () => {
    const report = reconcile([], [], {
      brokerCashflows: [
        cashflow({ id: 'source-dividend', type: 'Dividend' }),
        cashflow({ id: 'source-unknown', type: 'Other' }),
        cashflow({ id: 'source-invalid-amount', type: 'Deposit', amount: Number.NaN }),
        cashflow({ id: 'source-duplicate', type: 'Dividend' }),
        cashflow({ id: 'source-duplicate', type: 'Dividend' })
      ]
    });

    expect(report.brokerCashflowCount).toBe(5);
    expect(report.matchedCashflowCount).toBe(0);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_unclassified', brokerReferences: ['source-unknown']
    }));
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_unclassified', brokerReferences: ['source-invalid-amount']
    }));
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'duplicate_broker_cashflow', brokerReferences: ['source-duplicate']
    }));
  });

  it('surfaces broker cashflow rows with unusable amounts instead of silently dropping them', () => {
    const report = reconcile([], [], {
      brokerCashflows: [{
        id: 'cashflow-invalid',
        date: new Date(at).toISOString(),
        type: 'Deposit',
        amount: Number.NaN,
        currency: 'USD',
        raw: {}
      }]
    });
    expect(report.status).toBe('partial');
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_unclassified',
      brokerReferences: ['cashflow-invalid'],
      confidence: 'provisional'
    }));
  });

  it('distinguishes duplicate cashflows from conflicting revisions with the same broker ID', () => {
    const row: BrokerCashflow = {
      id: 'cashflow-duplicate',
      date: new Date(at).toISOString(),
      type: 'Dividend',
      amount: 15,
      currency: 'USD',
      raw: {}
    };
    const duplicate = reconcile([], [], { brokerCashflows: [row, { ...row }] });
    expect(duplicate.findings).toContainEqual(expect.objectContaining({
      type: 'duplicate_broker_cashflow',
      brokerReferences: ['cashflow-duplicate']
    }));

    const conflict = reconcile([], [], { brokerCashflows: [row, { ...row, amount: 25 }] });
    expect(conflict.status).toBe('partial');
    expect(conflict.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_revision_conflict',
      brokerReferences: ['cashflow-duplicate'],
      confidence: 'provisional'
    }));
  });

  it('reports opposite signed cash movements instead of matching equal magnitudes', () => {
    const brokerCashflow: BrokerCashflow = {
      id: 'deposit-direction-1',
      date: new Date(at).toISOString(),
      type: 'Deposit',
      amount: 100,
      currency: 'USD',
      raw: {}
    };
    const appDeposit = createPortfolioTransactionEvent({
      type: 'cash.deposit',
      effectiveAt: at,
      currency: 'USD',
      externalCashFlowAmount: -100
    }, { actor: { type: 'user' }, source: 'manual', eventId: 'app-deposit-direction', recordedAt: at });

    const report = reconcile([], [appDeposit], { brokerCashflows: [brokerCashflow] });
    expect(report.matchedCashflowCount).toBe(0);
    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_direction_mismatch',
      brokerValue: 100,
      appValue: -100,
      brokerReferences: ['deposit-direction-1'],
      appEventIds: ['app-deposit-direction']
    }));
  });

  it('does not treat incomplete broker feeds as authoritative absence evidence', () => {
    const report = reconcile([], [appEvent('trade.buy')], {
      executionStatus: 'partial',
      cashflowStatus: 'unavailable'
    });
    expect(report.status).toBe('partial');
    expect(report.findings.every(finding => finding.confidence === 'provisional')).toBe(true);
  });
});


describe('legacy closed-sale reconciliation fallback', () => {
  const closedSale = (overrides: Partial<ClosedTrade> = {}): ClosedTrade => ({
    id: 'closed-sale-1',
    ticker: 'AAPL',
    shares: 2,
    avgBuyPrice: 90,
    sellPrice: 110,
    buyDate: '2026-11-05',
    sellDate: '2026-11-06',
    date: at,
    grossProfit: 40,
    commissions: 1,
    marginInterest: 0,
    netProfit: 39,
    ...overrides
  });

  it('matches a legacy app closed-sale summary to an exact same-day broker sell', () => {
    const report = reconcile(
      [execution({
        id: 'legacy-sell-fill',
        side: 'SELL',
        quantity: 2,
        price: 110,
        executedAt: '2026-11-06T15:30:00.000Z'
      })],
      [],
      { legacyClosedTrades: [closedSale()], appHistoryStatus: 'partial' }
    );

    expect(report.status).toBe('partial');
    expect(report.appExecutionCount).toBe(0);
    expect(report.legacyClosedSaleCount).toBe(1);
    expect(report.matchedLegacyClosedSaleCount).toBe(1);
    expect(report.matchedLegacyExecutionCount).toBe(1);
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_missing_in_app',
      brokerReferences: ['legacy-sell-fill']
    }));
  });

  it('aggregates partial broker sell fills only when their total quantity and weighted price match one legacy sale', () => {
    const report = reconcile([
      execution({ id: 'legacy-partial-1', side: 'SELL', quantity: 0.75, price: 100 }),
      execution({ id: 'legacy-partial-2', side: 'SELL', quantity: 1.25, price: 100, executedAt: new Date(at + 60_000).toISOString() })
    ], [], {
      legacyClosedTrades: [closedSale({ sellPrice: 100 })],
      appHistoryStatus: 'partial'
    });

    expect(report.matchedLegacyClosedSaleCount).toBe(1);
    expect(report.matchedLegacyExecutionCount).toBe(2);
    expect(report.findings).toEqual([]);
  });

  it('does not infer a historical buy execution from a closed sale average entry price', () => {
    const report = reconcile(
      [execution({ id: 'historical-buy', side: 'BUY', quantity: 2, price: 90 })],
      [],
      { legacyClosedTrades: [closedSale()], appHistoryStatus: 'partial' }
    );

    expect(report.matchedLegacyClosedSaleCount).toBe(0);
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_missing_in_app',
      brokerReferences: ['historical-buy']
    }));
  });

  it('does not match a legacy sale when broker sale price differs', () => {
    const report = reconcile(
      [execution({ id: 'different-price', side: 'SELL', quantity: 2, price: 111 })],
      [],
      { legacyClosedTrades: [closedSale()], appHistoryStatus: 'partial' }
    );

    expect(report.matchedLegacyClosedSaleCount).toBe(0);
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'execution_missing_in_app',
      brokerReferences: ['different-price']
    }));
  });

  it('leaves duplicate exact broker candidates unmatched when the legacy sale cannot identify one uniquely', () => {
    const report = reconcile([
      execution({ id: 'ambiguous-1', side: 'SELL', quantity: 2, price: 110 }),
      execution({ id: 'ambiguous-2', side: 'SELL', quantity: 2, price: 110 })
    ], [], {
      legacyClosedTrades: [closedSale()],
      appHistoryStatus: 'partial'
    });

    expect(report.matchedLegacyClosedSaleCount).toBe(0);
    expect(report.matchedLegacyExecutionCount).toBe(0);
  });

  it('matches manually capitalized margin interest using financing cost instead of zero cash movement', () => {
    const providerMarginFee = cashflow({ id: 'provider-manual-margin-fee', type: 'Margin Fee', amount: -25 });
    const manualInterest = createPortfolioTransactionEvent({
      type: 'margin.interest', cashflowCategory: 'margin_interest',
      effectiveAt: at, currency: 'USD', grossAmount: 25, cashDelta: 0,
      marginDebtDelta: 25, financingCost: 25, realizedMarginChargeDelta: 0
    }, { actor: { type: 'user', id: 'investor-1' }, source: 'manual-cash-activity',
      eventId: 'app-manual-margin-interest', recordedAt: at });

    const report = reconcile([], [manualInterest], { brokerCashflows: [providerMarginFee] });
    expect(report.matchedCashflowCount).toBe(1);
    expect(report.findings).toEqual([]);
  });


  it('rejects boolean broker cashflow amounts instead of normalizing them to zero', () => {
    const malformed = cashflow({ type: 'Dividend', amount: false as unknown as number });
    const report = reconcile([], [], { brokerCashflows: [malformed] });

    expect(report.findings).toContainEqual(expect.objectContaining({
      type: 'cashflow_unclassified',
      brokerReferences: ['cashflow-1'],
      confidence: 'provisional'
    }));
    expect(report.findings).not.toContainEqual(expect.objectContaining({
      type: 'cashflow_missing_in_app',
      brokerValue: 0
    }));
  });

});
