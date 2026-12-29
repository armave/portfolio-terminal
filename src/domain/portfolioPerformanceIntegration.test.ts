import { describe, expect, it } from 'vitest';
import { appendDailyPerformanceValuation, capturePortfolioPerformanceValuation, isPortfolioPerformanceValuationSnapshot } from './portfolioPerformanceCapture';
import { buildPortfolioPerformanceReport } from './portfolioPerformanceIntegration';
import type { PortfolioState, PortfolioPerformanceValuationSnapshot } from '../types/portfolio';
import type { HistoricalFxRateBatch } from '../services/historicalFxRateContracts';

const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.parse('2026-01-01T12:00:00.000Z');

function makeState(overrides: Partial<PortfolioState> = {}): PortfolioState {
  return {
    positions: {
      GOOGL: {
        ticker: 'GOOGL', shares: 2, currentPrice: 100, pt: 90, commBuy: 1,
        quoteDetails: { currency: 'USD', freshness: 'fresh', sourceTimestamp: BASE, provider: 'test' },
        tranches: [{ qty: 2, price: 90, date: '2026-01-01' }]
      }
    },
    cashCushion: { freeCash: 100, holdings: [] },
    balance: 0,
    portfolioEquity: 300,
    realizedMarginCharged: 0,
    activeView: 'COMBINED',
    closedTrades: [],
    cashflows: [],
    transactionEvents: [],
    brokerAccountInfo: {
      loaded: true,
      balances: [{ currency: 'USD', amount: 0, forecastIn: 0, forecastOut: 0, t2In: 0, t2Out: 0 }],
      positions: [{ ticker: 'GOOGL', name: 'Alphabet', quantity: 2, currency: 'USD', marketPrice: 100, marketValue: 200, averagePrice: 90, profitClose: 20, accountPositionId: 1 }],
      status: 'current',
      provider: 'freedom-tradenet',
      quality: 'complete',
      observedAt: BASE,
      receivedAt: BASE,
      warnings: []
    },
    brokerAssumptions: {
      broker: 'Freedom', annualBorrowRate: 0.15, dayCountBasis: 365,
      rolloverHour: 4, rolloverMinute: 0, rolloverTimeZone: 'Asia/Yerevan',
      maintenanceEquityRatio: 0.25, stopOutRatio: 0.5,
      commissionMin: 0, commissionPerShare: 0, commissionRatePct: 0
    },
    cashBalance: 100,
    holdings: [],
    apiKeys: {},
    ...overrides
  };
}

function snapshot(
  timestamp: number,
  equity: number,
  cashflowHistoryComplete = true,
  items: Array<{ key: string; value: number }> = [
    { key: 'position:GOOGL', value: equity - 100 },
    { key: 'cash', value: 100 },
    { key: 'margin-debt', value: 0 }
  ],
  quality: 'current' | 'provisional' = 'current'
): PortfolioPerformanceValuationSnapshot {
  return {
    timestamp, equity, currency: 'USD', quality, cashflowHistoryComplete,
    items, pricedHoldings: 1, unpricedHoldings: 0,
    provider: 'freedom-tradenet', brokerObservedAt: timestamp, brokerReceivedAt: timestamp
  };
}

describe('capturePortfolioPerformanceValuation', () => {
  it('captures account-currency equity and reconciling attribution buckets', () => {
    const result = capturePortfolioPerformanceValuation(makeState(), BASE, true);
    expect(result).not.toBeNull();
    expect(result).toMatchObject({
      timestamp: BASE, equity: 200, currency: 'USD', quality: 'current',
      source: 'broker', cashflowHistoryComplete: true
    });
    // The locally saved free cash and local quote are deliberately not added:
    // TradeNet reports zero free cash and a $200 position market value.
    expect(result?.items.reduce((sum, item) => sum + item.value, 0)).toBeCloseTo(200, 10);
  });

  it('uses signed broker free cash plus broker market values without adding local cash', () => {
    const initial = makeState();
    const brokerInfo = initial.brokerAccountInfo!;
    const result = capturePortfolioPerformanceValuation(makeState({
      balance: -125,
      cashCushion: { freeCash: 9_999, holdings: [] },
      brokerAccountInfo: {
        ...brokerInfo,
        balances: [{ ...brokerInfo.balances[0], amount: -125 }],
        positions: [
          { ...brokerInfo.positions[0], marketValue: 750 },
          { ...brokerInfo.positions[0], ticker: 'MSFT', quantity: 1, marketValue: 300 }
        ]
      }
    }), BASE, true);

    expect(result).toMatchObject({
      source: 'broker',
      equity: 925,
      currency: 'USD'
    });
    expect(result?.items).toEqual(expect.arrayContaining([
      { key: 'position:GOOGL', value: 750 },
      { key: 'position:MSFT', value: 300 },
      { key: 'cash', value: 0 },
      { key: 'margin-debt', value: -125 }
    ]));
    expect(result?.items.reduce((sum, item) => sum + item.value, 0)).toBe(925);
  });

  it('marks unverifiable quotes and stale account snapshots provisional', () => {
    const result = capturePortfolioPerformanceValuation(makeState({
      brokerAccountInfo: {
        ...makeState().brokerAccountInfo!,
        status: 'stale'
      }
    }), BASE, true);
    expect(result).toMatchObject({ source: 'broker', quality: 'provisional', equity: 200 });
  });

  it('refuses malformed local free cash when broker market values are unavailable for fallback', () => {
    const brokerInfo = makeState().brokerAccountInfo!;
    const withoutBrokerMarketValue = {
      ...brokerInfo,
      positions: brokerInfo.positions.map(position => ({ ...position, marketValue: null }))
    };
    expect(capturePortfolioPerformanceValuation(makeState({
      brokerAccountInfo: withoutBrokerMarketValue,
      cashCushion: { freeCash: 'N/A', holdings: [] } as unknown as PortfolioState['cashCushion']
    }), BASE, true)).toBeNull();
    expect(capturePortfolioPerformanceValuation(makeState({
      brokerAccountInfo: withoutBrokerMarketValue,
      cashCushion: { freeCash: -1, holdings: [] }
    }), BASE, true)).toBeNull();
  });

  it('uses broker market values without local quote dependencies and labels the estimate fallback', () => {
    const appFallbackForMixedCurrencies = capturePortfolioPerformanceValuation(makeState({
      brokerAccountInfo: { ...makeState().brokerAccountInfo!, balances: [
        { currency: 'USD', amount: 0, forecastIn: 0, forecastOut: 0, t2In: 0, t2Out: 0 },
        { currency: 'AMD', amount: 0, forecastIn: 0, forecastOut: 0, t2In: 0, t2Out: 0 }
      ] }
    }), BASE, true);
    expect(appFallbackForMixedCurrencies).toMatchObject({ source: 'app-derived', equity: 300 });

    const brokerIgnoresLocalCurrencyQuote = capturePortfolioPerformanceValuation(makeState({
      positions: { GOOGL: { ...makeState().positions.GOOGL, quoteDetails: { currency: 'AMD' } } }
    }), BASE, true);
    expect(brokerIgnoresLocalCurrencyQuote).toMatchObject({ source: 'broker', equity: 200 });

    const appFallbackForAmbiguousCash = capturePortfolioPerformanceValuation(makeState({
      brokerAccountInfo: { ...makeState().brokerAccountInfo!, balances: [
        { currency: 'USD', amount: 0, forecastIn: 0, forecastOut: 0, t2In: 0, t2Out: 0 },
        { currency: '', amount: 0, forecastIn: 0, forecastOut: 0, t2In: 0, t2Out: 0 }
      ] }
    }), BASE, true);
    expect(appFallbackForAmbiguousCash).toMatchObject({ source: 'app-derived', equity: 300 });

    const brokerIgnoresUnpricedLocalQuote = capturePortfolioPerformanceValuation(makeState({
      positions: { GOOGL: { ...makeState().positions.GOOGL, currentPrice: 0 } }
    }), BASE, true);
    expect(brokerIgnoresUnpricedLocalQuote).toMatchObject({ source: 'broker', equity: 200 });
  });
});

describe('appendDailyPerformanceValuation', () => {
  it('stores one point per UTC day and upgrades provisional coverage when full history arrives', () => {
    const first = snapshot(BASE, 300, false, undefined, 'provisional');
    const nextDay = snapshot(BASE + DAY, 320);
    const upgradedSameDay = snapshot(BASE + 2 * 60 * 60 * 1000, 305, true);
    const withFirst = appendDailyPerformanceValuation([], first);
    const refreshed = appendDailyPerformanceValuation(
      withFirst,
      snapshot(BASE + 30 * 60 * 1000, 310, false, undefined, 'provisional')
    );
    expect(refreshed).toMatchObject([
      { timestamp: BASE + 30 * 60 * 1000, equity: 310, quality: 'provisional', cashflowHistoryComplete: false }
    ]);
    const withUpgrade = appendDailyPerformanceValuation(refreshed, upgradedSameDay);
    expect(withUpgrade).toHaveLength(1);
    expect(withUpgrade[0]).toMatchObject({ cashflowHistoryComplete: true, equity: 305 });
    expect(appendDailyPerformanceValuation(withUpgrade, nextDay)).toHaveLength(2);
  });

  it('refreshes same-day observations without downgrading verified quality or cashflow coverage', () => {
    const first = snapshot(BASE, 300, false, undefined, 'provisional');
    const laterSameQuality = snapshot(BASE + 6 * 60 * 60 * 1000, 310, false, undefined, 'provisional');
    const upgraded = snapshot(BASE + 8 * 60 * 60 * 1000, 315, true, undefined, 'current');
    const withFirst = appendDailyPerformanceValuation([], first);
    const refreshed = appendDailyPerformanceValuation(withFirst, laterSameQuality);
    expect(refreshed).toMatchObject([
      { timestamp: laterSameQuality.timestamp, equity: 310, quality: 'provisional', cashflowHistoryComplete: false }
    ]);
    const withUpgrade = appendDailyPerformanceValuation(refreshed, upgraded);
    expect(withUpgrade).toMatchObject([
      { timestamp: upgraded.timestamp, equity: 315, quality: 'current', cashflowHistoryComplete: true }
    ]);

    const downgraded = snapshot(BASE + 10 * 60 * 60 * 1000, 320, false, undefined, 'provisional');
    expect(appendDailyPerformanceValuation(withUpgrade, downgraded)).toEqual(withUpgrade);
    const older = snapshot(BASE + 7 * 60 * 60 * 1000, 330, true, undefined, 'current');
    expect(appendDailyPerformanceValuation(withUpgrade, older)).toEqual(withUpgrade);
  });

  it('upgrades same-day app estimates to broker data and never downgrades broker evidence', () => {
    const appEstimate = { ...snapshot(BASE, 300), source: 'app-derived' as const };
    const brokerValue = { ...snapshot(BASE + 2 * 60 * 60 * 1000, 200), source: 'broker' as const };
    const appFirst = appendDailyPerformanceValuation([], appEstimate);
    const brokerUpgrade = appendDailyPerformanceValuation(appFirst, brokerValue);
    expect(brokerUpgrade).toHaveLength(1);
    expect(brokerUpgrade[0]).toMatchObject({ source: 'broker', equity: 200 });

    const laterFallback = {
      ...snapshot(BASE + 4 * 60 * 60 * 1000, 350),
      source: 'app-derived' as const
    };
    expect(appendDailyPerformanceValuation(brokerUpgrade, laterFallback)).toEqual(brokerUpgrade);
  });

  it('bounds retained daily history', () => {
    let values: PortfolioPerformanceValuationSnapshot[] = [];
    for (let day = 0; day < 5; day += 1) {
      values = appendDailyPerformanceValuation(values, snapshot(BASE + day * DAY, 300 + day), 3);
    }
    expect(values).toHaveLength(3);
    expect(values[0].timestamp).toBe(BASE + 2 * DAY);
  });

  it('validates persisted snapshot rows before using them', () => {
    expect(isPortfolioPerformanceValuationSnapshot(snapshot(BASE, 300))).toBe(true);
    expect(isPortfolioPerformanceValuationSnapshot({ ...snapshot(BASE, 300), items: [] })).toBe(false);
  });
});

describe('buildPortfolioPerformanceReport', () => {
  it('withholds returns when the measurement window mixes broker and app-derived valuations', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [
        { ...snapshot(BASE, 1_000), source: 'app-derived' },
        { ...snapshot(BASE + DAY, 1_000), source: 'broker' }
      ],
      transactionEvents: [],
      cashflows: []
    });

    expect(report).toMatchObject({ status: 'unavailable', source: 'mixed' });
    expect(report.reason).toContain('cannot mix broker-reported valuations with app-derived fallback estimates');
    expect(report.timeWeighted).toBeUndefined();
  });

  it('adapts verified deposit events and daily valuation snapshots into TWR, XIRR and account attribution', () => {
    const start = BASE;
    const end = BASE + DAY;
    const state = {
      performanceValuations: [
        snapshot(start, 1000, true, [
          { key: 'position:GOOGL', value: 800 }, { key: 'cash', value: 200 }, { key: 'margin-debt', value: 0 }
        ]),
        snapshot(end, 1200, true, [
          { key: 'position:GOOGL', value: 900 }, { key: 'cash', value: 300 }, { key: 'margin-debt', value: 0 }
        ])
      ],
      transactionEvents: [{
        id: 'deposit-1', schemaVersion: 1, type: 'cash.deposit',
        actor: { type: 'broker' }, source: 'freedom-tradenet-cashflow',
        effectiveAt: start + DAY / 2, recordedAt: start + DAY / 2,
        currency: 'USD', externalCashFlowAmount: 100, grossAmount: 100,
        externalReferenceId: 'cashflow-1'
      }, {
        id: 'manual-interest-1', schemaVersion: 1, type: 'interest.income',
        cashflowCategory: 'interest_income',
        actor: { type: 'user' }, source: 'manual-cash-activity',
        effectiveAt: start + DAY / 4, recordedAt: start + DAY / 4,
        currency: 'USD', grossAmount: 0.5, cashDelta: 0.5
      }],
      cashflows: [{
        id: 'freedom-commission-1', date: new Date(start + DAY / 2).toISOString(),
        type: 'Commission', amount: -2, currency: 'USD',
        description: 'Broker commission', raw: { operation_type: 'Commission' }
      }, {
        id: 'freedom-commission-refund-1', date: new Date(start + DAY / 2 + 1000).toISOString(),
        type: 'Commission', amount: 0.5, currency: 'USD',
        description: 'Commission refund', raw: { operation_type: 'Commission refund' }
      }, {
        id: 'freedom-interest-1', date: new Date(start + DAY / 3).toISOString(),
        type: 'Interest income', amount: 1.5, currency: 'USD',
        description: 'Credited interest', raw: { operation_type: 'Interest income' }
      }]
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>;

    const report = buildPortfolioPerformanceReport(state);
    expect(report.status).toBe('available');
    expect(report.currency).toBe('USD');
    expect(report.timeWeighted?.status).toBe('available');
    if (report.timeWeighted && report.timeWeighted.status !== 'unavailable') {
      expect(report.timeWeighted.value.totalReturn).toBeCloseTo(100 / 1050, 12);
    }
    expect(report.incomeCosts?.status).toBe('available');
    if (report.incomeCosts && report.incomeCosts.status !== 'unavailable') {
      expect(report.incomeCosts.value.commissions).toBe(1.5);
      expect(report.incomeCosts.value.interestIncome).toBe(2);
    }
    expect(report.latestAttribution?.status).toBe('available');
    if (report.latestAttribution && report.latestAttribution.status !== 'unavailable') {
      expect(report.latestAttribution.value.items.find(item => item.key === 'position:GOOGL')?.profit).toBeCloseTo(100, 8);
      expect(report.latestAttribution.value.items.find(item => item.key === 'cash')?.profit).toBeCloseTo(0, 8);
    }
  });

  it('attributes manual buys from signed cash/debt movements and marks legacy currency metadata provisional', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [
        snapshot(BASE, 1000, true, [
          { key: 'position:GOOGL', value: 0 },
          { key: 'cash', value: 1000 },
          { key: 'margin-debt', value: 0 }
        ]),
        snapshot(BASE + DAY, 999, true, [
          { key: 'position:GOOGL', value: 200 },
          { key: 'cash', value: 799 },
          { key: 'margin-debt', value: 0 }
        ])
      ],
      transactionEvents: [{
        id: 'manual-buy-1', schemaVersion: 1, type: 'trade.buy',
        actor: { type: 'user' }, source: 'manual',
        effectiveAt: BASE + DAY / 2, recordedAt: BASE + DAY / 2,
        ticker: 'GOOGL', quantity: 2, grossAmount: 200, fees: 1,
        cashDelta: -201, marginDebtDelta: 0
      }],
      cashflows: []
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(report.status).toBe('provisional');
    expect(report.latestAttribution?.status).toBe('provisional');
    if (report.latestAttribution && report.latestAttribution.status !== 'unavailable') {
      expect(report.latestAttribution.value.profit).toBeCloseTo(-1, 8);
      expect(report.latestAttribution.value.items.find(item => item.key === 'position:GOOGL')?.profit).toBeCloseTo(0, 8);
      expect(report.latestAttribution.value.items.find(item => item.key === 'cash')?.profit).toBeCloseTo(-1, 8);
    }
    expect(report.warnings.some(warning => warning.includes('predate explicit currency metadata'))).toBe(true);
  });

  it('does not double-count allocated buy commission when attributing a margin-position sale', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [
        snapshot(BASE, 999, true, [
          { key: 'position:GOOGL', value: 200 },
          { key: 'cash', value: 799 },
          { key: 'margin-debt', value: 0 }
        ]),
        snapshot(BASE + DAY, 998, true, [
          { key: 'position:GOOGL', value: 100 },
          { key: 'cash', value: 898 },
          { key: 'margin-debt', value: 0 }
        ])
      ],
      transactionEvents: [{
        id: 'manual-sale-1', schemaVersion: 1, type: 'trade.sell',
        actor: { type: 'user' }, source: 'manual',
        effectiveAt: BASE + DAY / 2, recordedAt: BASE + DAY / 2,
        ticker: 'GOOGL', quantity: 1, grossAmount: 100, fees: 6,
        cashDelta: 99, marginDebtDelta: 0, netAmount: 99, realizedPnl: 4
      }],
      cashflows: []
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(report.status).toBe('provisional');
    expect(report.latestAttribution?.status).toBe('provisional');
    if (report.latestAttribution && report.latestAttribution.status !== 'unavailable') {
      expect(report.latestAttribution.value.profit).toBeCloseTo(-1, 8);
      expect(report.latestAttribution.value.items.find(item => item.key === 'position:GOOGL')?.profit).toBeCloseTo(0, 8);
      expect(report.latestAttribution.value.items.find(item => item.key === 'cash')?.profit).toBeCloseTo(-1, 8);
    }
  });

  it('attributes cash-holding sales when net proceeds reconcile and keeps unmodeled cash-holding buys unavailable', () => {
    const saleReport = buildPortfolioPerformanceReport({
      performanceValuations: [
        snapshot(BASE, 1000, true, [
          { key: 'cash-holding:VTI', value: 200 },
          { key: 'cash', value: 800 },
          { key: 'margin-debt', value: 0 }
        ]),
        snapshot(BASE + DAY, 999, true, [
          { key: 'cash-holding:VTI', value: 100 },
          { key: 'cash', value: 899 },
          { key: 'margin-debt', value: 0 }
        ])
      ],
      transactionEvents: [{
        id: 'cash-holding-sale-1', schemaVersion: 1, type: 'cash-holding.sell',
        actor: { type: 'user' }, source: 'manual-cash-holding',
        effectiveAt: BASE + DAY / 2, recordedAt: BASE + DAY / 2,
        ticker: 'VTI', quantity: 1, cashHoldingQuantityDelta: -1,
        grossAmount: 100, fees: 1, netAmount: 99, cashDelta: 99, marginDebtDelta: 0
      }],
      cashflows: []
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(saleReport.latestAttribution?.status).toBe('provisional');
    if (saleReport.latestAttribution && saleReport.latestAttribution.status !== 'unavailable') {
      expect(saleReport.latestAttribution.value.items.find(item => item.key === 'cash-holding:VTI')?.profit).toBeCloseTo(0, 8);
      expect(saleReport.latestAttribution.value.items.find(item => item.key === 'cash')?.profit).toBeCloseTo(-1, 8);
    }

    const buyReport = buildPortfolioPerformanceReport({
      performanceValuations: [
        snapshot(BASE, 1000, true),
        snapshot(BASE + DAY, 1200, true)
      ],
      transactionEvents: [{
        id: 'cash-holding-buy-1', schemaVersion: 1, type: 'cash-holding.buy',
        actor: { type: 'user' }, source: 'manual-cash-holding',
        effectiveAt: BASE + DAY / 2, recordedAt: BASE + DAY / 2,
        ticker: 'VTI', quantity: 2, cashHoldingQuantityDelta: 2,
        grossAmount: 200, cashDelta: 0
      }],
      cashflows: []
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);
    expect(buyReport.status).toBe('unavailable');
    expect(buyReport.reason).toContain('cannot yet be classified');
  });

  it('withholds performance for cash-holding tracking changes without modeled settlements', () => {
    const removal = buildPortfolioPerformanceReport({
      performanceValuations: [
        snapshot(BASE, 1000, true, [
          { key: 'cash-holding:VTI', value: 200 },
          { key: 'cash', value: 800 },
          { key: 'margin-debt', value: 0 }
        ]),
        snapshot(BASE + DAY, 800, true, [
          { key: 'cash', value: 800 },
          { key: 'margin-debt', value: 0 }
        ])
      ],
      transactionEvents: [{
        id: 'cash-holding-remove-1', schemaVersion: 1, type: 'cash-holding.adjustment',
        actor: { type: 'user' }, source: 'manual-cash-holding-correction',
        effectiveAt: BASE + DAY / 2, recordedAt: BASE + DAY / 2,
        ticker: 'VTI', quantity: 2, cashHoldingQuantityDelta: -2
      }],
      cashflows: []
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(removal.status).toBe('unavailable');
    expect(removal.reason).toContain('cannot yet be classified');

    // An addition without a price has no grossAmount. It must still be rejected
    // because its later quote would otherwise look like investment profit.
    const unpricedAddition = buildPortfolioPerformanceReport({
      performanceValuations: [
        snapshot(BASE, 1000, true, [
          { key: 'cash', value: 1000 },
          { key: 'margin-debt', value: 0 }
        ]),
        snapshot(BASE + DAY, 1200, true, [
          { key: 'cash-holding:VTI', value: 200 },
          { key: 'cash', value: 1000 },
          { key: 'margin-debt', value: 0 }
        ])
      ],
      transactionEvents: [{
        id: 'cash-holding-unpriced-add-1', schemaVersion: 1, type: 'cash-holding.buy',
        actor: { type: 'user' }, source: 'manual-cash-holding',
        effectiveAt: BASE + DAY / 2, recordedAt: BASE + DAY / 2,
        ticker: 'VTI', quantity: 2, cashHoldingQuantityDelta: 2, cashDelta: 0
      }],
      cashflows: []
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(unpricedAddition.status).toBe('unavailable');
    expect(unpricedAddition.reason).toContain('cannot yet be classified');
  });

  it('rejects corrected or conflicting broker cashflow revisions instead of counting both versions', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [
        snapshot(BASE, 1000, true),
        snapshot(BASE + DAY, 1100, true)
      ],
      transactionEvents: [
        {
          id: 'deposit-original', schemaVersion: 1, type: 'cash.deposit',
          actor: { type: 'broker' }, source: 'freedom-tradenet-cashflow',
          effectiveAt: BASE + DAY / 3, recordedAt: BASE + DAY / 2,
          currency: 'USD', externalCashFlowAmount: 50, externalReferenceId: 'cashflow-1',
          requestFingerprint: 'cashflow-v1-original'
        },
        {
          id: 'deposit-correction', schemaVersion: 1, type: 'cash.deposit',
          actor: { type: 'broker' }, source: 'freedom-tradenet-cashflow',
          effectiveAt: BASE + DAY / 3, recordedAt: BASE + DAY / 2,
          currency: 'USD', externalCashFlowAmount: 60, externalReferenceId: 'cashflow-1',
          requestFingerprint: 'cashflow-v1-corrected'
        }
      ],
      cashflows: []
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(report.status).toBe('unavailable');
    expect(report.reason).toContain('corrected or conflicting source record');
  });

  it('marks non-Freedom income/cost rows provisional rather than presenting them as verified broker history', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(BASE, 1000), snapshot(BASE + DAY, 1100)],
      transactionEvents: [],
      cashflows: [{
        id: 'imported-fee-1', date: new Date(BASE + DAY / 2).toISOString(),
        type: 'Commission', amount: -2, currency: 'USD', description: 'Imported commission'
      }]
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(report.incomeCosts?.status).toBe('provisional');
    expect(report.status).toBe('provisional');
    expect(report.warnings.some(warning => warning.includes('not verified Freedom broker-history records'))).toBe(true);
  });

  it('does not treat trade settlements or order reservations as income/cost adjustments', () => {
    const timestamp = BASE + DAY / 2;
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(BASE, 1000, true), snapshot(BASE + DAY, 1000, true)],
      transactionEvents: [],
      cashflows: [{
        id: 'freedom-trade-712663259', date: new Date(timestamp).toISOString(),
        type: 'Last', amount: -2820, currency: 'USD',
        description: 'Sell 3 META.US (trade #712663259)',
        raw: { type_code: 'trade', type_code_name: 'Last', sum: '-2820', tradeId: '712663259' }
      }, {
        id: 'freedom-block-122789779', date: new Date(timestamp).toISOString(),
        type: 'Block', amount: -1500, currency: 'USD',
        description: 'Debiting funds under order 73781598',
        raw: { type_code: 'block', type_code_name: 'Block', sum: '-1500' }
      }, {
        id: 'freedom-unblock-122789780', date: new Date(timestamp).toISOString(),
        type: 'Unblock', amount: 1500, currency: 'USD',
        description: 'Debiting funds under order 73781598',
        raw: { type_code: 'unblock', type_code_name: 'Unblock', sum: '1500' }
      }]
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(report.status).toBe('available');
    expect(report.timeWeighted?.status).toBe('available');
    if (report.incomeCosts && report.incomeCosts.status !== 'unavailable') {
      expect(report.incomeCosts.value).toMatchObject({
        dividends: 0, interestIncome: 0, fees: 0, commissions: 0, interest: 0, netIncomeAndCosts: 0
      });
    } else {
      throw new Error('Income/cost summary should remain available with no qualifying income/cost rows.');
    }
    if (report.timeWeighted && report.timeWeighted.status !== 'unavailable') {
      expect(report.timeWeighted.value.totalReturn).toBeCloseTo(0, 12);
    }
  });

  it('does not produce performance without verified cashflow history coverage', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(BASE, 1000, false), snapshot(BASE + DAY, 1100, false)],
      transactionEvents: [], cashflows: []
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);
    expect(report.status).toBe('unavailable');
    expect(report.reason).toContain('cashflow-history baseline');
  });

  it.each([undefined, null, '', ' ', false])(
    'does not treat a cash transfer with missing or malformed amount %s as zero',
    (amount) => {
      const report = buildPortfolioPerformanceReport({
        performanceValuations: [snapshot(BASE, 1000), snapshot(BASE + DAY, 1100)],
        transactionEvents: [{
          id: 'cash-transfer-without-amount', schemaVersion: 1, type: 'cash.transfer',
          actor: { type: 'user' }, source: 'manual-cash-activity',
          effectiveAt: BASE + DAY / 2, recordedAt: BASE + DAY / 2,
          currency: 'USD', cashDelta: amount as unknown as number
        }],
        cashflows: []
      } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

      expect(report.status).toBe('unavailable');
      expect(report.reason).toBe("A cash transfer or balance adjustment is missing a valid amount; performance is unavailable until its source evidence is repaired.");
    }
  );

  it('refuses ambiguous adjustments and mixed-currency external flows', () => {
    const baseState = {
      performanceValuations: [snapshot(BASE, 1000), snapshot(BASE + DAY, 1100)],
      transactionEvents: [],
      cashflows: []
    };
    const ambiguous = buildPortfolioPerformanceReport({
      ...baseState,
      transactionEvents: [{
        id: 'unknown-adjustment', schemaVersion: 1, type: 'cash.adjustment',
        actor: { type: 'broker' }, source: 'freedom-tradenet-cashflow',
        effectiveAt: BASE + DAY / 2, recordedAt: BASE + DAY / 2,
        currency: 'USD', externalCashFlowAmount: -50, grossAmount: 50
      }]
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);
    expect(ambiguous.status).toBe('unavailable');
    expect(ambiguous.reason).toContain('cannot yet be classified');
    const mixed = buildPortfolioPerformanceReport({
      ...baseState,
      transactionEvents: [{
        id: 'amd-deposit', schemaVersion: 1, type: 'cash.deposit',
        actor: { type: 'broker' }, source: 'freedom-tradenet-cashflow',
        effectiveAt: BASE + DAY / 2, recordedAt: BASE + DAY / 2,
        currency: 'AMD', externalCashFlowAmount: 50
      }]
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);
    expect(mixed.status).toBe('unavailable');
    expect(mixed.reason).toContain('Historical FX coverage is incomplete');
  });

  it('converts foreign-currency external flows and income costs only with exact same-date USD-base rates', () => {
    const timestamp = BASE + DAY / 2;
    const state = {
      performanceValuations: [snapshot(BASE, 1000), snapshot(BASE + DAY, 1100)],
      transactionEvents: [{
        id: 'amd-deposit', schemaVersion: 1, type: 'cash.deposit',
        actor: { type: 'broker' }, source: 'freedom-tradenet-cashflow',
        effectiveAt: timestamp, recordedAt: timestamp,
        currency: 'AMD', externalCashFlowAmount: 50,
        externalReferenceId: 'cashflow-amd-1'
      }],
      cashflows: [{
        id: 'freedom-dividend-eur-1',
        date: new Date(timestamp).toISOString(),
        type: 'Dividend',
        amount: 9.2,
        currency: 'EUR',
        description: 'Foreign-currency dividend',
        raw: { operation_type: 'Dividend' }
      }]
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>;

    const withoutRates = buildPortfolioPerformanceReport(state);
    expect(withoutRates.status).toBe('unavailable');
    expect(withoutRates.historicalFxRequests).toEqual([{
      baseCurrency: 'USD',
      currencies: ['AMD', 'EUR'],
      requestedDate: '2026-01-02'
    }]);

    const receivedAt = timestamp + 1_000;
    const batch: HistoricalFxRateBatch = {
      provider: 'TRADENET',
      baseCurrency: 'USD',
      requestedDate: '2026-01-02',
      requestedSource: null,
      receivedAt,
      quality: 'complete',
      issues: [],
      rates: [{
        baseCurrency: 'USD', quoteCurrency: 'AMD', direction: 'BASE_TO_QUOTE',
        requestedDate: '2026-01-02', effectiveDate: '2026-01-02', rate: 500,
        sources: ['CBR'], sourceTitles: ['Central Bank of Armenia'], receivedAt,
        status: 'available', quality: 'complete', freshness: 'same-date',
        carriedForward: false, issues: []
      }, {
        baseCurrency: 'USD', quoteCurrency: 'EUR', direction: 'BASE_TO_QUOTE',
        requestedDate: '2026-01-02', effectiveDate: '2026-01-02', rate: 0.92,
        sources: ['ECB'], sourceTitles: ['European Central Bank'], receivedAt,
        status: 'available', quality: 'complete', freshness: 'same-date',
        carriedForward: false, issues: []
      }]
    };
    const report = buildPortfolioPerformanceReport(state, [batch]);
    expect(report.status).not.toBe('unavailable');
    expect(report.currency).toBe('USD');
    expect(report.timeWeighted?.status).not.toBe('unavailable');
    expect(report.incomeCosts?.status).toBe('available');
    if (report.incomeCosts && report.incomeCosts.status !== 'unavailable') {
      expect(report.incomeCosts.value.dividends).toBeCloseTo(10, 10);
    }
    expect(report.historicalFxRequests).toBeUndefined();
  });

  it('counts one broker income row when the same dividend was already posted manually', () => {
    const timestamp = BASE + DAY / 2;
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(BASE, 1000), snapshot(BASE + DAY, 1010)],
      transactionEvents: [{
        id: 'manual-dividend-1', schemaVersion: 1, type: 'dividend',
        cashflowCategory: 'dividend', actor: { type: 'user' }, source: 'manual-cash-activity',
        effectiveAt: timestamp, recordedAt: timestamp, currency: 'USD',
        grossAmount: 5, cashDelta: 5
      }],
      cashflows: [{
        id: 'freedom-dividend-1', date: new Date(timestamp).toISOString(),
        type: 'Dividend', amount: 5, currency: 'USD',
        description: 'Quarterly dividend', raw: { operation_type: 'Dividend' }
      }]
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(report.incomeCosts?.status).toBe('available');
    if (report.incomeCosts && report.incomeCosts.status !== 'unavailable') {
      expect(report.incomeCosts.value.dividends).toBe(5);
    }
  });

  it('counts an identical stable broker cashflow ID only once', () => {
    const timestamp = BASE + DAY / 2;
    const row = {
      id: 'freedom-dividend-duplicate', date: new Date(timestamp).toISOString(),
      type: 'Dividend', amount: 5, currency: 'USD',
      description: 'Quarterly dividend', raw: { operation_type: 'Dividend' }
    };
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(BASE, 1000), snapshot(BASE + DAY, 1010)],
      transactionEvents: [],
      cashflows: [row, { ...row }]
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(report.incomeCosts?.status).toBe('available');
    if (report.incomeCosts && report.incomeCosts.status !== 'unavailable') {
      expect(report.incomeCosts.value.dividends).toBe(5);
    }
  });


  it('withholds income and cost totals when broker and manual activity directions conflict', () => {
    const timestamp = BASE + DAY / 2;
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(BASE, 1000), snapshot(BASE + DAY, 995)],
      transactionEvents: [{
        id: 'manual-commission-outflow', schemaVersion: 1, type: 'fee',
        cashflowCategory: 'commission', actor: { type: 'user' },
        source: 'manual-cash-activity', effectiveAt: timestamp, recordedAt: timestamp,
        currency: 'USD', grossAmount: 5, cashDelta: -5
      }],
      cashflows: [{
        id: 'freedom-commission-refund', date: new Date(timestamp).toISOString(),
        type: 'Commission', amount: 5, currency: 'USD',
        description: 'Commission refund', raw: { operation_type: 'Commission refund' }
      }]
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(report.incomeCosts).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('opposite signed movement')
    });
  });


  it('withholds income and cost totals when one stable broker cashflow ID has conflicting facts', () => {
    const timestamp = BASE + DAY / 2;
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(BASE, 1000), snapshot(BASE + DAY, 1010)],
      transactionEvents: [],
      cashflows: [
        {
          id: 'freedom-dividend-conflict', date: new Date(timestamp).toISOString(),
          type: 'Dividend', amount: 5, currency: 'USD',
          description: 'Quarterly dividend', raw: { operation_type: 'Dividend' }
        },
        {
          id: 'freedom-dividend-conflict', date: new Date(timestamp).toISOString(),
          type: 'Dividend', amount: 6, currency: 'USD',
          description: 'Revised quarterly dividend', raw: { operation_type: 'Dividend' }
        }
      ]
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(report.incomeCosts).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('conflicting facts')
    });
  });

  it('withholds income and cost totals when a broker row ambiguously matches multiple manual postings', () => {
    const timestamp = BASE + DAY / 2;
    const manualDividend = (id: string) => ({
      id, schemaVersion: 1, type: 'dividend' as const,
      cashflowCategory: 'dividend' as const, actor: { type: 'user' as const },
      source: 'manual-cash-activity', effectiveAt: timestamp, recordedAt: timestamp,
      currency: 'USD', grossAmount: 5, cashDelta: 5
    });
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(BASE, 1000), snapshot(BASE + DAY, 1010)],
      transactionEvents: [manualDividend('manual-dividend-a'), manualDividend('manual-dividend-b')],
      cashflows: [{
        id: 'freedom-dividend-ambiguous', date: new Date(timestamp).toISOString(),
        type: 'Dividend', amount: 5, currency: 'USD',
        description: 'Quarterly dividend', raw: { operation_type: 'Dividend' }
      }]
    } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

    expect(report.incomeCosts).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('ambiguous')
    });
  });


  it.each([null, '', ' ', false])(
    'does not coerce malformed broker income/cost amount %s to zero',
    (amount) => {
      const report = buildPortfolioPerformanceReport({
        performanceValuations: [snapshot(BASE, 1000), snapshot(BASE + DAY, 1010)],
        transactionEvents: [],
        cashflows: [{
          id: 'freedom-invalid-dividend', date: new Date(BASE + DAY / 2).toISOString(),
          type: 'Dividend', amount: amount as unknown as number, currency: 'USD',
          description: 'Quarterly dividend', raw: { operation_type: 'Dividend' }
        }]
      } as unknown as Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>);

      expect(report.incomeCosts).toMatchObject({
        status: 'unavailable',
        reason: expect.stringContaining('invalid amount')
      });
    }
  );

  it('exposes latest source coverage without converting receipt time into observation time', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [
        snapshot(BASE, 300, true, undefined, 'current'),
        {
          ...snapshot(BASE + DAY, 320, true, undefined, 'provisional'),
          pricedHoldings: 1,
          unpricedHoldings: 0,
          provider: 'freedom-tradenet',
          brokerObservedAt: null,
          brokerReceivedAt: BASE + DAY
        }
      ],
      transactionEvents: [],
      cashflows: []
    });
    expect(report.sourceCoverage).toMatchObject({
      pricedHoldings: 1,
      unpricedHoldings: 0,
      provider: 'freedom-tradenet',
      brokerObservedAt: null,
      brokerReceivedAt: BASE + DAY,
      cashflowHistoryComplete: true,
      currentObservations: 1,
      provisionalObservations: 1
    });
  });

  it('explains history readiness without making an incomplete performance report available', () => {
    const noBaseline = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(BASE, 300, false, undefined, 'provisional')],
      transactionEvents: [],
      cashflows: []
    });
    expect(noBaseline.status).toBe('unavailable');
    expect(noBaseline.historyReadiness).toEqual({
      storedObservations: 1,
      completeCashflowBaselinePresent: false,
      provisionalObservations: 1,
      brokerObservationCount: 0
    });
    expect(noBaseline.timeWeighted).toBeUndefined();

    const baselinePresent = buildPortfolioPerformanceReport({
      performanceValuations: [
        snapshot(BASE, 300, true, undefined, 'current'),
        snapshot(BASE + DAY, 320, false, undefined, 'provisional')
      ],
      transactionEvents: [],
      cashflows: []
    });
    expect(baselinePresent.status).toBe('unavailable');
    expect(baselinePresent.historyReadiness).toMatchObject({
      storedObservations: 2,
      completeCashflowBaselinePresent: true,
      provisionalObservations: 1
    });
    expect(baselinePresent.profit).toBeUndefined();
  });

});


describe('broker Net Assets performance valuations', () => {
  function brokerObservation(timestamp: number, netAssets: number): import('../types/portfolio').BrokerNetAssetsObservation {
    const reportDate = new Date(timestamp).toISOString().slice(0, 10);
    const reportTimestamp = Date.parse(reportDate + 'T00:00:00.000Z');
    return {
      reportDate,
      timestamp: reportTimestamp,
      netAssets,
      currency: 'USD',
      source: 'tradenet-broker-report',
      reportType: 'account_at_end',
      timePeriod: '23:59:59',
      receivedAt: reportTimestamp + 1_000
    };
  }

  it('uses only broker-report observations for TWR and MWR when a complete cashflow baseline exists', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [
        { ...snapshot(BASE, 1_000), source: 'app-derived', cashflowHistoryComplete: true },
        { ...snapshot(BASE + DAY, 1_010), source: 'broker', cashflowHistoryComplete: true }
      ],
      brokerNetAssetsHistory: [
        brokerObservation(BASE + 2 * DAY, 1_100),
        brokerObservation(BASE + 367 * DAY, 1_210)
      ],
      transactionEvents: [],
      cashflows: []
    });

    expect(report).toMatchObject({
      status: 'available',
      source: 'broker',
      currency: 'USD',
      observationCount: 2,
      historyReadiness: {
        storedObservations: 2,
        completeCashflowBaselinePresent: true,
        brokerObservationCount: 2
      },
      sourceCoverage: {
        valuationSource: 'broker',
        provider: 'tradenet-broker-report',
        brokerObservationCount: 2,
        currentObservations: 2,
        provisionalObservations: 0,
        cashflowHistoryComplete: true
      }
    });
    expect(report.timeWeighted?.status).toBe('available');
    expect(report.moneyWeighted?.status).toBe('available');
    if (report.timeWeighted?.status === 'available') {
      expect(report.timeWeighted.value.totalReturn).toBeCloseTo(0.1, 10);
    }
    if (report.moneyWeighted?.status === 'available') {
      expect(report.moneyWeighted.value.annualizedReturn).toBeGreaterThan(0);
    }
  });

  it('uses the New York report cut for same-day baselines and external cashflows across DST', () => {
    const baselineAt = Date.parse('2026-03-09T16:00:00.000Z');
    const flowAt = Date.parse('2026-03-10T15:00:00.000Z');
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(baselineAt, 1_000, true)],
      brokerNetAssetsHistory: [
        brokerObservation(Date.parse('2026-03-09T12:00:00.000Z'), 1_000),
        brokerObservation(Date.parse('2026-03-10T12:00:00.000Z'), 1_200)
      ],
      transactionEvents: [{
        id: 'broker-deposit-dst-day',
        schemaVersion: 1,
        type: 'cash.deposit',
        actor: { type: 'broker' },
        source: 'freedom-tradenet-cashflow',
        effectiveAt: flowAt,
        recordedAt: flowAt,
        currency: 'USD',
        externalCashFlowAmount: 100,
        grossAmount: 100,
        externalReferenceId: 'broker-deposit-dst-day'
      }],
      cashflows: []
    });

    const expectedStart = Date.parse('2026-03-10T03:59:59.000Z');
    const expectedEnd = Date.parse('2026-03-11T03:59:59.000Z');
    expect(report).toMatchObject({
      status: 'available',
      source: 'broker',
      startAt: expectedStart,
      endAt: expectedEnd,
      observationCount: 2
    });
    expect(report.sourceCoverage?.brokerObservedAt).toBe(expectedEnd);
    expect(report.timeWeighted?.status).toBe('available');
    if (report.timeWeighted?.status === 'available') {
      const expectedWeightedFlow = 100 * (expectedEnd - flowAt) / (expectedEnd - expectedStart);
      const expectedDietzReturn = 100 / (1_000 + expectedWeightedFlow);
      expect(report.timeWeighted.value.periods[0].externalFlow).toBe(100);
      expect(report.timeWeighted.value.periods[0].weightedExternalFlow).toBeCloseTo(expectedWeightedFlow, 10);
      expect(report.timeWeighted.value.totalReturn).toBeCloseTo(expectedDietzReturn, 10);
    }
  });

  it('groups broker monthly returns by the New York report date at month end', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(Date.parse('2026-03-30T16:00:00.000Z'), 1_000, true)],
      brokerNetAssetsHistory: [
        brokerObservation(Date.parse('2026-03-30T12:00:00.000Z'), 1_000),
        brokerObservation(Date.parse('2026-03-31T12:00:00.000Z'), 1_100),
        brokerObservation(Date.parse('2026-04-01T12:00:00.000Z'), 1_210)
      ],
      transactionEvents: [],
      cashflows: []
    });

    expect(report.monthlySeries?.status).toBe('available');
    if (report.monthlySeries?.status === 'available') {
      expect(report.monthlySeries.value.points.map(point => point.period)).toEqual(['2026-03', '2026-04']);
    }
  });

  it('does not calculate returns from broker reports without a verified cashflow baseline', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [snapshot(BASE, 1_000, false)],
      brokerNetAssetsHistory: [
        brokerObservation(BASE + DAY, 1_100),
        brokerObservation(BASE + 2 * DAY, 1_200)
      ],
      transactionEvents: [],
      cashflows: []
    });

    expect(report).toMatchObject({
      status: 'unavailable',
      source: 'broker',
      observationCount: 2,
      historyReadiness: {
        storedObservations: 1,
        completeCashflowBaselinePresent: false,
        brokerObservationCount: 2
      },
      sourceCoverage: {
        valuationSource: 'broker',
        brokerObservationCount: 2,
        currentObservations: 0,
        cashflowHistoryComplete: false
      }
    });
    expect(report.timeWeighted).toBeUndefined();
    expect(report.moneyWeighted).toBeUndefined();
  });

  it('retains performanceValuations fallback and mixed-source rejection with fewer than two broker reports', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [
        { ...snapshot(BASE, 1_000), source: 'app-derived' },
        { ...snapshot(BASE + DAY, 1_100), source: 'broker' }
      ],
      brokerNetAssetsHistory: [brokerObservation(BASE + 2 * DAY, 1_200)],
      transactionEvents: [],
      cashflows: []
    });

    expect(report).toMatchObject({
      status: 'unavailable',
      source: 'mixed',
      historyReadiness: { brokerObservationCount: 1 }
    });
    expect(report.reason).toContain('cannot mix broker-reported valuations with app-derived fallback estimates');
    expect(report.timeWeighted).toBeUndefined();
  });

  it('keeps the single-source performanceValuations fallback when fewer than two broker reports exist', () => {
    const report = buildPortfolioPerformanceReport({
      performanceValuations: [
        { ...snapshot(BASE, 1_000), source: 'app-derived' },
        { ...snapshot(BASE + 365 * DAY, 1_100), source: 'app-derived' }
      ],
      brokerNetAssetsHistory: [brokerObservation(BASE + 366 * DAY, 1_200)],
      transactionEvents: [],
      cashflows: []
    });

    expect(report).toMatchObject({
      status: 'available',
      source: 'app-derived',
      observationCount: 2,
      historyReadiness: { brokerObservationCount: 1 },
      sourceCoverage: {
        valuationSource: 'app-derived',
        brokerObservationCount: 1
      }
    });
    expect(report.timeWeighted?.status).toBe('available');
  });
});
