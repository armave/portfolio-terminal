import { describe, expect, it } from 'vitest';
import { createBlankPortfolioState } from '../../store/portfolioDefaults';
import type { BoardState } from '../../types/portfolio';
import type { BrokerPosition } from '../../types/broker';
import { buildMarginReviewContext } from './marginIntelligenceContext';

describe('margin review portfolio context', () => {
  const now = Date.UTC(2026, 10, 11, 8, 0, 0);

  function brokerRow(ticker: string, quantity: unknown): BrokerPosition {
    return {
      ticker,
      name: ticker,
      quantity: quantity as number,
      currency: 'USD',
      marketPrice: null,
      marketValue: null,
      averagePrice: null,
      profitClose: null,
      accountPositionId: 1,
      direction: 'long' as const
    };
  }

  function setCompleteBrokerSnapshot(snapshot: BoardState, positions: BrokerPosition[]) {
    snapshot.brokerAccountInfo = {
      loaded: true,
      balances: [],
      positions,
      status: 'current',
      provider: 'freedom-tradenet',
      quality: 'complete',
      snapshotQuality: 'complete',
      source: 'rest',
      receivedAt: now,
      observedAt: now
    };
  }

  function setPosition(snapshot: BoardState, ticker = 'GOOGL', shares = 3) {
    snapshot.positions = {
      [ticker]: {
        ticker,
        shares,
        currentPrice: 200,
        pt: 250,
        commBuy: 3,
        quoteSource: 'Example',
        quoteUpdatedAt: now,
        quoteDetails: { sourceTimestamp: now, freshness: 'fresh' },
        tranches: [{ qty: shares, price: 100, date: '2026-01-01', buyCommission: 1 }]
      }
    };
  }

  it('builds an empty context without inventing a focus position', () => {
    const snapshot = createBlankPortfolioState(now);
    const result = buildMarginReviewContext(snapshot, null, now, 60_000);

    expect(result.allPositions).toEqual([]);
    expect(result.focusPosition).toBeNull();
    expect(result.portfolioContext.focusPosition).toBeNull();
    expect(result.priorityTickers).toEqual([]);
    expect(result.portfolioContext.asOf).toBe(new Date(now).toISOString());
    expect(result.portfolioContext.account.brokerSnapshotCompleteness).toBe('unavailable');
  });

  it('marks malformed free cash incomplete and withholds account equity from the AI context', () => {
    const snapshot = createBlankPortfolioState(now);
    snapshot.balance = 100;
    snapshot.cashCushion = {
      freeCash: 'not-available' as unknown as number,
      holdings: []
    };

    const result = buildMarginReviewContext(snapshot, null, now, 60_000);
    expect(result.portfolioContext.account.valuation).toMatchObject({
      accountBalanceAvailable: true,
      freeCashAvailable: false,
      equity: null,
      equityPct: null,
      grossAssets: null,
      reliability: 'incomplete'
    });
  });

  it('builds position-specific valuation and share-reconciliation evidence', () => {
    const snapshot = createBlankPortfolioState(now);
    snapshot.balance = 1_000;
    snapshot.cashCushion = {
      freeCash: 10,
      holdings: [{
        ticker: 'GOOGL',
        shares: 2,
        price: 150,
        currentPrice: 150,
        quoteSource: 'Example',
        quoteUpdatedAt: now,
        quoteDetails: { sourceTimestamp: now, freshness: 'fresh' }
      }]
    };
    setPosition(snapshot);

    const result = buildMarginReviewContext(snapshot, 'googl.us', now, 60_000);
    const focusPosition = result.portfolioContext.focusPosition;

    expect(result.focusPosition?.ticker).toBe('GOOGL');
    expect(result.priorityTickers).toEqual(['GOOGL']);
    expect(focusPosition).toMatchObject({
      ticker: 'GOOGL',
      appMarginShares: 3,
      appCashShares: 2,
      appTotalShares: 5,
      entryLotShares: 3,
      quantityReconciliation: {
        appMarginSharesMatchEntryLots: true,
        appTotalSharesMatchBroker: null,
        status: 'broker quantity unavailable'
      },
      marketPrice: 200,
      marketValue: 600,
      averageEntryPrice: 100,
      unrealizedGrossPnl: 300,
      marginMarketValueWeightPct: 100
    });
    expect(result.portfolioContext).toMatchObject({
      asOf: new Date(now).toISOString(),
      focusTicker: 'googl.us',
      account: {
        brokerSnapshotStatus: 'not-loaded',
        brokerSnapshotCompleteness: 'unavailable',
        valuation: { reliability: 'provisional', portfolioExposureCompleteness: 'complete' }
      }
    });
  });

  it('includes the exact selected-ticker allocated risk estimate in the review identity', () => {
    const snapshot = createBlankPortfolioState(now);
    snapshot.balance = -200;
    snapshot.cashCushion = { freeCash: 10, holdings: [] };
    setPosition(snapshot);

    const positionReview = buildMarginReviewContext(snapshot, 'GOOGL', now, 60_000);
    expect(positionReview.portfolioContext.allocatedPositionRisk).toMatchObject({
      status: 'provisional',
      quality: 'provisional',
      riskLevel: 'Elevated',
      eligibleCollateralSource: 'configured-assumption'
    });
    expect(positionReview.snapshotIdentity.allocatedPositionRisk)
      .toEqual(positionReview.portfolioContext.allocatedPositionRisk);

    const portfolioReview = buildMarginReviewContext(snapshot, null, now, 60_000);
    expect(portfolioReview.portfolioContext.allocatedPositionRisk).toBeNull();
  });

  it('does not infer an app-versus-lot discrepancy when entry-lot evidence is absent or incomplete', () => {
    const missing = createBlankPortfolioState(now);
    missing.balance = 1_000;
    setPosition(missing);
    missing.positions.GOOGL.tranches = [];
    const missingResult = buildMarginReviewContext(missing, null, now, 60_000);
    expect(missingResult.portfolioContext.otherOpenPositions[0]).toMatchObject({
      entryLotShares: null,
      quantityReconciliation: {
        appMarginSharesMatchEntryLots: null,
        status: 'broker quantity unavailable'
      },
      averageEntryPrice: null,
      unrealizedGrossPnl: null,
      entryLots: []
    });

    const partial = createBlankPortfolioState(now);
    partial.balance = 1_000;
    setPosition(partial);
    partial.positions.GOOGL.tranches = [{
      qty: 'invalid' as unknown as number,
      price: 50,
      date: '2026-02-01'
    }];
    const partialResult = buildMarginReviewContext(partial, null, now, 60_000);
    expect(partialResult.portfolioContext.otherOpenPositions[0]).toMatchObject({
      entryLotShares: null,
      quantityReconciliation: { appMarginSharesMatchEntryLots: null },
      entryLots: []
    });
  });

  it('preserves an explicit broker zero as valid evidence and reports a genuine discrepancy', () => {
    const snapshot = createBlankPortfolioState(now);
    snapshot.balance = 1_000;
    setPosition(snapshot);
    setCompleteBrokerSnapshot(snapshot, [brokerRow('GOOGL.US', 0)]);

    const result = buildMarginReviewContext(snapshot, null, now, 60_000);
    expect(result.portfolioContext.account.brokerSnapshotCompleteness).toBe('complete');
    expect(result.portfolioContext.otherOpenPositions[0]).toMatchObject({
      appTotalShares: 3,
      brokerReportedShares: 0,
      quantityReconciliation: {
        appTotalSharesMatchBroker: false,
        status: 'discrepancy'
      }
    });
  });

  it('aggregates multiple matching broker rows only when every quantity is valid', () => {
    const valid = createBlankPortfolioState(now);
    valid.balance = 1_000;
    setPosition(valid);
    setCompleteBrokerSnapshot(valid, [
      brokerRow('GOOGL.US', 1),
      brokerRow('GOOGL', 2)
    ]);
    const validResult = buildMarginReviewContext(valid, null, now, 60_000);
    expect(validResult.portfolioContext.otherOpenPositions[0]).toMatchObject({
      brokerReportedShares: 3,
      quantityReconciliation: {
        appTotalSharesMatchBroker: true,
        status: 'matched'
      }
    });

    const malformed = createBlankPortfolioState(now);
    malformed.balance = 1_000;
    setPosition(malformed);
    setCompleteBrokerSnapshot(malformed, [
      brokerRow('GOOGL.US', 1),
      brokerRow('GOOGL', 'not-a-number')
    ]);
    const malformedResult = buildMarginReviewContext(malformed, null, now, 60_000);
    expect(malformedResult.portfolioContext.account.brokerSnapshotCompleteness).toBe('partial');
    expect(malformedResult.portfolioContext.otherOpenPositions[0]).toMatchObject({
      brokerReportedShares: null,
      quantityReconciliation: {
        appTotalSharesMatchBroker: null,
        status: 'broker quantity unavailable'
      }
    });
  });

  it('excludes explicit non-USD broker rows from the USD quantity completeness and aggregation scope', () => {
    const snapshot = createBlankPortfolioState(now);
    snapshot.balance = 1_000;
    setPosition(snapshot);
    setCompleteBrokerSnapshot(snapshot, [
      brokerRow('GOOGL.US', 3),
      { ...brokerRow('GOOGL', undefined), currency: 'EUR' }
    ]);

    const result = buildMarginReviewContext(snapshot, null, now, 60_000);
    expect(result.portfolioContext.account.brokerSnapshotCompleteness).toBe('complete');
    expect(result.portfolioContext.otherOpenPositions[0]).toMatchObject({
      brokerReportedShares: 3,
      quantityReconciliation: {
        appTotalSharesMatchBroker: true,
        status: 'matched'
      }
    });
  });

  it('marks a missing broker quantity as an incomplete snapshot rather than an explicit zero', () => {
    const snapshot = createBlankPortfolioState(now);
    snapshot.balance = 1_000;
    setPosition(snapshot);
    setCompleteBrokerSnapshot(snapshot, [brokerRow('GOOGL.US', undefined)]);

    const result = buildMarginReviewContext(snapshot, null, now, 60_000);
    expect(result.portfolioContext.account.brokerSnapshotCompleteness).toBe('partial');
    expect(result.portfolioContext.otherOpenPositions[0]).toMatchObject({
      brokerReportedShares: null,
      quantityReconciliation: {
        appTotalSharesMatchBroker: null,
        status: 'broker quantity unavailable'
      }
    });
  });

  it('does not use unsupported short broker rows as positive long-share evidence', () => {
    const snapshot = createBlankPortfolioState(now);
    snapshot.balance = 1_000;
    setPosition(snapshot);
    const shortRow = {
      ...brokerRow('GOOGL.US', 3),
      direction: 'short' as const
    };
    setCompleteBrokerSnapshot(snapshot, [shortRow]);

    const result = buildMarginReviewContext(snapshot, null, now, 60_000);
    expect(result.portfolioContext.account.brokerSnapshotCompleteness).toBe('partial');
    expect(result.portfolioContext.otherOpenPositions[0]).toMatchObject({
      brokerReportedShares: null,
      quantityReconciliation: {
        appTotalSharesMatchBroker: null,
        status: 'broker quantity unavailable'
      }
    });
  });

  it('does not confirm a mismatch from an incomplete or stale broker snapshot', () => {
    const snapshot = createBlankPortfolioState(now);
    snapshot.balance = 1_000;
    setPosition(snapshot);
    setCompleteBrokerSnapshot(snapshot, [brokerRow('GOOGL.US', 0)]);
    snapshot.brokerAccountInfo!.quality = 'partial';

    const result = buildMarginReviewContext(snapshot, null, now, 60_000);
    expect(result.portfolioContext.account.brokerSnapshotCompleteness).toBe('partial');
    expect(result.portfolioContext.otherOpenPositions[0]).toMatchObject({
      brokerReportedShares: null,
      quantityReconciliation: {
        appTotalSharesMatchBroker: null,
        status: 'broker quantity unavailable'
      }
    });
  });

  it('withholds portfolio exposure when a cash holding quantity is missing or malformed', () => {
    const snapshot = createBlankPortfolioState(now);
    snapshot.balance = 1_000;
    snapshot.cashCushion = {
      freeCash: 100,
      holdings: [{
        ticker: 'UNKNOWN-SHARES',
        shares: 'invalid' as unknown as number,
        price: 50,
        currentPrice: 50
      }]
    };

    const result = buildMarginReviewContext(snapshot, null, now, 60_000);
    expect(result.portfolioContext.account.valuation).toMatchObject({
      accountBalanceAvailable: true,
      freeCashAvailable: true,
      equity: null,
      grossAssets: null,
      portfolioHoldingsExposureValue: null,
      unpricedHoldings: 0,
      portfolioExposureCompleteness: 'incomplete',
      reliability: 'incomplete'
    });
    expect(result.portfolioContext.account.marginRisk).toMatchObject({
      status: 'unavailable',
      reason: 'Margin-risk inputs are incomplete.'
    });
  });

  it('withholds total exposure, equity and all margin weights when positive holdings are unpriced', () => {
    const snapshot = createBlankPortfolioState(now);
    snapshot.balance = 1_000;
    snapshot.cashCushion = {
      freeCash: 100,
      holdings: [{
        ticker: 'CASH-ETF',
        shares: 1,
        price: null as unknown as number,
        currentPrice: null as unknown as number
      }]
    };
    snapshot.positions = {
      AAPL: {
        ticker: 'AAPL',
        shares: 2,
        pt: 0,
        commBuy: 0,
        currentPrice: 100,
        quoteSource: 'Example',
        quoteUpdatedAt: now,
        quoteDetails: { sourceTimestamp: now, freshness: 'fresh' },
        tranches: [{ qty: 2, price: 80, date: '2026-01-01' }]
      },
      MSFT: {
        ticker: 'MSFT',
        shares: 1,
        pt: 0,
        commBuy: 0,
        currentPrice: null as unknown as number,
        quoteSource: 'Example',
        quoteUpdatedAt: now,
        quoteDetails: { sourceTimestamp: now, freshness: 'unknown' },
        tranches: [{ qty: 1, price: 200, date: '2026-01-01' }]
      }
    };

    const result = buildMarginReviewContext(snapshot, null, now, 60_000);
    expect(result.portfolioContext.account.valuation).toMatchObject({
      accountBalanceAvailable: true,
      freeCashAvailable: true,
      equity: null,
      grossAssets: null,
      equityPct: null,
      portfolioHoldingsExposureValue: null,
      pricedHoldings: 1,
      unpricedHoldings: 2,
      holdingsCount: 3,
      marginExposureCompleteness: 'incomplete',
      portfolioExposureCompleteness: 'incomplete',
      reliability: 'incomplete'
    });
    expect(result.portfolioContext.otherOpenPositions.every(position =>
      position.marginMarketValueWeightPct === null
    )).toBe(true);
    expect(result.portfolioContext.account.marginRisk).toMatchObject({
      status: 'unavailable',
      reason: 'Margin-risk inputs are incomplete.'
    });
  });
});
