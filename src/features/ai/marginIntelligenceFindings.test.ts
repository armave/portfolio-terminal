import { describe, expect, it } from 'vitest';
import { buildMarginReviewFindings } from './marginIntelligenceFindings';

interface FindingTestPosition {
  ticker: string;
  appMarginShares: number;
  appCashShares: number;
  appTotalShares: number;
  brokerReportedShares: number | null;
  entryLotShares: number;
  quantityReconciliation: {
    appMarginSharesMatchEntryLots: boolean;
    appTotalSharesMatchBroker: boolean | null;
    status: string;
  };
}

interface FindingTestContext {
  focusTicker: null;
  focusPosition: null;
  account: {
    brokerSnapshotCompleteness: string;
    valuation: Record<string, unknown>;
    marginRisk: Record<string, unknown>;
  };
  otherOpenPositions: FindingTestPosition[];
}

function baseContext(): FindingTestContext {
  return {
    focusTicker: null,
    account: {
      brokerSnapshotCompleteness: 'complete',
      valuation: {
        accountBalanceAvailable: true,
        freeCashAvailable: true,
        pricedHoldings: 2,
        unpricedHoldings: 0,
        portfolioExposureCompleteness: 'complete',
        reliability: 'current'
      },
      marginRisk: {
        status: 'available',
        quality: 'current',
        maintenanceState: 'above-maintenance',
        stopOutState: 'above-stop-out',
        eligibleCollateralSource: 'broker'
      }
    },
    focusPosition: null,
    otherOpenPositions: [{
      ticker: 'AAPL',
      appMarginShares: 10,
      appCashShares: 0,
      appTotalShares: 10,
      brokerReportedShares: 0,
      entryLotShares: 10,
      quantityReconciliation: {
        appMarginSharesMatchEntryLots: true,
        appTotalSharesMatchBroker: false,
        status: 'discrepancy'
      }
    }]
  };
}

describe('application-owned Margin Intelligence findings', () => {
  it('creates a stable broker discrepancy finding from a complete snapshot, including an explicit zero quantity', () => {
    const findings = buildMarginReviewFindings(baseContext());
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      id: 'broker-quantity-discrepancy:AAPL',
      category: 'broker-quantity-discrepancy',
      ticker: 'AAPL',
      priority: 'medium',
      title: 'Complete broker snapshot differs from app total shares',
      evidenceRefs: [
        'positions:AAPL.appTotalShares',
        'positions:AAPL.brokerReportedShares',
        'positions:AAPL.quantityReconciliation.appTotalSharesMatchBroker'
      ]
    });
    expect(findings[0].evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ref: 'positions:AAPL.brokerReportedShares',
        label: 'Broker-reported shares',
        value: '0 shares'
      })
    ]));
  });

  it('does not infer a broker discrepancy from stale, partial, empty or unknown snapshots', () => {
    for (const completeness of ['stale', 'partial', 'empty', 'unknown', 'unavailable']) {
      const context = baseContext();
      context.account.brokerSnapshotCompleteness = completeness;
      expect(buildMarginReviewFindings(context)).toEqual([]);
    }
  });

  it('requires both numeric comparison values even if a malformed context claims mismatch', () => {
    const context = baseContext();
    context.otherOpenPositions[0].brokerReportedShares = null;
    expect(buildMarginReviewFindings(context)).toEqual([]);
  });

  it('does not use Gemini-supplied priority or finding text because the application assigns all presentation fields', () => {
    const findings = buildMarginReviewFindings(baseContext());
    expect(findings.map(({ id, category, priority, title, detail, nextCheck }) => ({
      id, category, priority, title, detail, nextCheck
    }))).toEqual([{
      id: 'broker-quantity-discrepancy:AAPL',
      category: 'broker-quantity-discrepancy',
      priority: 'medium',
      title: 'Complete broker snapshot differs from app total shares',
      detail: 'The complete current broker snapshot reports a different account-wide quantity than the app margin plus cash holdings.',
      nextCheck: 'Compare the current broker position rows with the app margin and cash holdings before changing any records.'
    }]);
  });

  it('reports an app margin-versus-entry-lot discrepancy separately from broker quantity reconciliation', () => {
    const context = baseContext();
    context.account.brokerSnapshotCompleteness = 'partial';
    context.otherOpenPositions[0].appMarginShares = 11;
    context.otherOpenPositions[0].entryLotShares = 10;
    context.otherOpenPositions[0].quantityReconciliation.appMarginSharesMatchEntryLots = false;
    context.otherOpenPositions[0].brokerReportedShares = null;
    expect(buildMarginReviewFindings(context).map(item => item.id))
      .toEqual(['entry-lot-quantity-discrepancy:AAPL']);
  });

  it('surfaces unpriced holdings as incomplete exposure and does not invent totals or allocation thresholds', () => {
    const context = baseContext();
    context.account.brokerSnapshotCompleteness = 'partial';
    context.otherOpenPositions[0].quantityReconciliation.appTotalSharesMatchBroker = null;
    context.account.valuation = {
      accountBalanceAvailable: true,
      freeCashAvailable: true,
      pricedHoldings: 2,
      unpricedHoldings: 1,
      unpricedHoldingTickers: ['MSFT'],
      portfolioExposureCompleteness: 'incomplete',
      reliability: 'incomplete',
      equity: null,
      portfolioHoldingsExposureValue: null
    };
    const findings = buildMarginReviewFindings(context);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      id: 'unpriced-holdings:PORTFOLIO',
      category: 'unpriced-holdings',
      ticker: 'PORTFOLIO',
      priority: 'medium'
    });
    expect(findings[0].detail).toContain('positive-quantity holdings without usable market prices');
    expect(findings[0].detail).toContain('MSFT');
    expect(findings[0].evidenceRefs).toContain('account.valuation.unpricedHoldings');
  });

  it('reports incomplete aggregate exposure even when the valuation cannot count an unknown quantity as unpriced', () => {
    const context = baseContext();
    context.account.valuation = {
      accountBalanceAvailable: true,
      freeCashAvailable: true,
      pricedHoldings: 0,
      unpricedHoldings: 0,
      portfolioExposureCompleteness: 'incomplete',
      reliability: 'incomplete',
      equity: null,
      portfolioHoldingsExposureValue: null
    };
    const findings = buildMarginReviewFindings(context);
    expect(findings.map(item => item.id)).toContain('account-equity-unavailable:PORTFOLIO');
    expect(findings.find(item => item.id === 'account-equity-unavailable:PORTFOLIO')?.detail)
      .toContain('cannot verify complete account equity and portfolio exposure');
  });

  it('uses only existing margin-risk breach states and keeps the broker-estimate disclaimer', () => {
    const context = baseContext();
    context.account.marginRisk = {
      status: 'provisional',
      quality: 'provisional',
      maintenanceState: 'maintenance-breach',
      stopOutState: 'stop-out-breach',
      eligibleCollateralSource: 'configured-assumption',
      maintenanceBuffer: -10,
      stopOutBuffer: -20
    };
    const findings = buildMarginReviewFindings(context);
    expect(findings.map(item => item.id)).toEqual([
      'stop-out-estimate-breach:PORTFOLIO',
      'maintenance-estimate-breach:PORTFOLIO',
      'broker-quantity-discrepancy:AAPL'
    ]);
    expect(findings[0].detail).toContain('not a broker liquidation result');
    expect(findings[1].detail).toContain('not a broker margin-call or liquidation determination');
    expect(findings.map(item => item.priority)).toEqual(['medium', 'medium', 'medium']);
    context.account.marginRisk.status = 'available';
    context.account.marginRisk.quality = 'current';
    const currentQualityFindings = buildMarginReviewFindings(context);
    expect(currentQualityFindings.slice(0, 2).map(item => item.priority)).toEqual(['high', 'high']);
    expect(currentQualityFindings[2].priority).toBe('medium');
  });

  it('limits a position review to its selected ticker while retaining other positions only as context', () => {
    const portfolio = baseContext();
    const focus = portfolio.otherOpenPositions[0];
    const context = {
      ...portfolio,
      focusTicker: 'AAPL',
      focusPosition: focus,
      otherOpenPositions: [{
        ...focus,
        ticker: 'MSFT',
        appMarginShares: 5,
        appCashShares: 0,
        appTotalShares: 5,
        brokerReportedShares: 4,
        entryLotShares: 5,
        quantityReconciliation: {
          appMarginSharesMatchEntryLots: true,
          appTotalSharesMatchBroker: false,
          status: 'discrepancy'
        }
      }]
    };
    expect(buildMarginReviewFindings(context).map(item => item.id))
      .toEqual(['broker-quantity-discrepancy:AAPL']);
  });

  it('returns no findings when no application eligibility predicate is met', () => {
    const context = baseContext();
    context.account.brokerSnapshotCompleteness = 'partial';
    context.otherOpenPositions[0].quantityReconciliation.appTotalSharesMatchBroker = null;
    expect(buildMarginReviewFindings(context)).toEqual([]);
  });

  it('caps deterministic output at three findings with stable priority and category ordering', () => {
    const context = baseContext();
    context.account.marginRisk = {
      status: 'available',
      maintenanceState: 'maintenance-breach',
      stopOutState: 'stop-out-breach',
      eligibleCollateralSource: 'broker'
    };
    context.account.valuation.unpricedHoldings = 2;
    context.account.valuation.pricedHoldings = 2;
    context.account.valuation.portfolioExposureCompleteness = 'incomplete';
    const findings = buildMarginReviewFindings(context);
    expect(findings).toHaveLength(3);
    expect(findings.map(item => item.id)).toEqual([
      'stop-out-estimate-breach:PORTFOLIO',
      'maintenance-estimate-breach:PORTFOLIO',
      'broker-quantity-discrepancy:AAPL'
    ]);
  });
});
