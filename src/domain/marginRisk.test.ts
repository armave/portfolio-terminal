import { describe, expect, it } from 'vitest';
import { DEFAULT_BROKER_ASSUMPTIONS } from './brokerAssumptions';
import {
  ACCOUNT_EQUITY_HEALTH_REFERENCE,
  calculateMarginRiskMetrics,
  calculateMarginRiskSnapshot,
  calculateMarginRiskStressScenarios,
  hasUnresolvedBrokerPositionIntegrity,
  getMarginRiskLevel
} from './marginRisk';
import type { BrokerAssumptions } from '../types/portfolio';

function assumptions(overrides: Partial<BrokerAssumptions> = {}): BrokerAssumptions {
  return { ...DEFAULT_BROKER_ASSUMPTIONS, ...overrides };
}
function riskInput(overrides: Partial<Parameters<typeof calculateMarginRiskSnapshot>[0]> = {}) {
  return {
    currency: 'USD',
    longExposure: 1_000,
    shortExposure: 0,
    cashBalance: 100,
    marginDebt: 500,
    eligibleCollateral: 100,
    eligibleCollateralSource: 'broker' as const,
    assumptions: DEFAULT_BROKER_ASSUMPTIONS,
    quality: 'current' as const,
    freshness: 'fresh' as const,
    observedAt: Date.UTC(2026, 10, 8, 7, 0),
    receivedAt: Date.UTC(2026, 10, 8, 7, 0, 30),
    calculatedAt: Date.UTC(2026, 10, 8, 7, 1),
    brokerRequirements: {
      currency: 'USD',
      initialMarginRequired: 450,
      maintenanceMarginRequired: 120,
      concentrationAddOn: 10,
      observedAt: Date.UTC(2026, 10, 8, 7, 0)
    },
    ...overrides
  };
}

describe('calculateMarginRiskSnapshot', () => {
  it('keeps provider observation separate from the successful client receipt time', () => {
    const observedAt = Date.UTC(2026, 10, 8, 6, 55);
    const receivedAt = Date.UTC(2026, 10, 8, 6, 56);
    const result = calculateMarginRiskSnapshot(riskInput({
      observedAt,
      receivedAt,
      freshness: 'delayed'
    }));
    expect(result.status).toBe('provisional');
    if (result.status === 'unavailable') return;
    expect(result.value.observedAt).toBe(observedAt);
    expect(result.value.receivedAt).toBe(receivedAt);
    expect(result.value.freshness).toBe('delayed');
    expect(calculateMarginRiskSnapshot(riskInput({
      receivedAt: Date.UTC(2026, 10, 8, 7, 2)
    })).status).toBe('unavailable');
  });

  it('keeps long assets, short liabilities, cash and margin debt separate', () => {
    const result = calculateMarginRiskSnapshot(riskInput({
      longExposure: 1_000, shortExposure: 300, cashBalance: 400, marginDebt: 200,
      eligibleCollateral: 250
    }));
    expect(result.status).toBe('provisional');
    if (result.status === 'unavailable') return;
    expect(result.value.assets).toBe(1_400);
    expect(result.value.grossExposure).toBe(1_300);
    expect(result.value.netExposure).toBe(700);
    expect(result.value.equity).toBe(900);
    expect(result.value.eligibleCollateral).toBe(250);
    expect(result.value.collateralCoverageRatio).toBe(1.25);
    expect(result.warnings.some(item => item.includes('Short borrow fees and availability costs are unavailable'))).toBe(true);
  });

  it('does not count short liabilities as positive assets in the equity-ratio denominator', () => {
    const result = calculateMarginRiskSnapshot(riskInput({
      longExposure: 100, shortExposure: 100, cashBalance: 100, marginDebt: 0,
      eligibleCollateral: 100
    }));
    expect(result.status).toBe('provisional');
    if (result.status === 'unavailable') return;
    expect(result.value.assets).toBe(200);
    expect(result.value.equity).toBe(100);
    expect(result.value.equityRatio).toBe(0.5);
    expect(result.value.grossExposure).toBe(200);
  });

  it('uses broker-reported maintenance and initial requirements separately from concentration add-ons', () => {
    const result = calculateMarginRiskSnapshot(riskInput());
    expect(result.status).toBe('available');
    if (result.status === 'unavailable') return;
    expect(result.value.initialMarginRequirement).toEqual({ amount: 450, source: 'broker' });
    expect(result.value.maintenanceMarginRequirement).toEqual({ amount: 120, source: 'broker' });
    expect(result.value.concentrationAddOn).toEqual({ amount: 10, source: 'broker' });
    expect(result.value.totalMaintenanceRequirement).toBe(130);
    expect(result.value.maintenanceBuffer).toBe(470);
  });

  it('does not apply the long-only maintenance ratio to short exposure when broker requirements are missing', () => {
    const result = calculateMarginRiskSnapshot(riskInput({
      shortExposure: 400,
      brokerRequirements: null
    }));
    expect(result.status).toBe('provisional');
    if (result.status === 'unavailable') return;
    expect(result.value.maintenanceMarginRequirement).toEqual({ amount: null, source: 'unavailable' });
    expect(result.value.baseMaintenanceBuffer).toBeNull();
    expect(result.value.maintenanceBuffer).toBeNull();
    expect(result.value.maintenanceState).toBe('unknown');
    expect(result.value.riskLevel).toBe('Elevated');
    expect(result.warnings.some(item => item.includes('short-position maintenance requirement was not reported'))).toBe(true);
  });

  it('does not turn missing initial margin or concentration add-ons into zero', () => {
    const result = calculateMarginRiskSnapshot(riskInput({ brokerRequirements: null }));
    expect(result.status).toBe('provisional');
    if (result.status === 'unavailable') return;
    expect(result.value.initialMarginRequirement).toEqual({ amount: null, source: 'unavailable' });
    expect(result.value.concentrationAddOn).toEqual({ amount: null, source: 'unavailable' });
    expect(result.value.totalMaintenanceRequirement).toBeNull();
    expect(result.value.maintenanceBuffer).toBeNull();
    expect(result.value.maintenanceState).toBe('unknown');
    expect(result.value.showMarginCall).toBe(false);
    expect(result.value.marginCallValue).toBeNull();
    expect(Number.isFinite(result.value.baseMaintenanceBuffer)).toBe(true);
    expect(result.warnings.some(item => item.includes('Initial margin requirement is unavailable'))).toBe(true);
    expect(result.warnings.some(item => item.includes('Concentration add-on is unavailable'))).toBe(true);
  });

  it('requires eligible collateral for short exposure even when there is no margin debit', () => {
    const result = calculateMarginRiskSnapshot(riskInput({
      marginDebt: 0,
      shortExposure: 100,
      eligibleCollateral: null,
      brokerRequirements: null
    }));
    expect(result.status).toBe('unavailable');
    if (result.status !== 'unavailable') return;
    expect(result.reason).toContain('eligible collateral is unknown');
  });

  it('fails closed when broker position direction or execution history is unresolved', () => {
    const result = calculateMarginRiskSnapshot(riskInput({ positionIntegrityComplete: false }));
    expect(result.status).toBe('unavailable');
    if (result.status !== 'unavailable') return;
    expect(result.reason).toContain('position integrity needs review');
  });

  it('detects broker issue arrays, last-refresh issues, and signed/unknown positions', () => {
    expect(hasUnresolvedBrokerPositionIntegrity({
      positions: [{ ticker: 'AAA', quantity: 10, direction: 'long', rawSide: 'L' }],
      quality: 'complete',
      snapshotQuality: 'complete'
    })).toBe(false);
    expect(hasUnresolvedBrokerPositionIntegrity({
      positionIntegrityIssues: [{ ticker: 'AAA', code: 'unmatched_sell_quantity' }]
    })).toBe(true);
    expect(hasUnresolvedBrokerPositionIntegrity({
      lastRefreshIssue: { positionIntegrityIssues: [{ ticker: 'AAA', code: 'short_execution_unsupported' }] }
    })).toBe(true);
    expect(hasUnresolvedBrokerPositionIntegrity({
      positions: [{ ticker: 'AAA', quantity: 10, direction: 'unknown', rawSide: 'S' }]
    })).toBe(true);
    expect(hasUnresolvedBrokerPositionIntegrity({
      positions: [{ ticker: 'AAA', quantity: -10, direction: 'unknown' }]
    })).toBe(true);
    expect(hasUnresolvedBrokerPositionIntegrity({
      positions: [{ ticker: 'AAA', quantity: 10, direction: 'short', rawSide: 'short' }]
    })).toBe(true);
    expect(hasUnresolvedBrokerPositionIntegrity({ quality: 'partial', positions: [] })).toBe(true);
    expect(hasUnresolvedBrokerPositionIntegrity({ snapshotQuality: 'partial', positions: [] })).toBe(true);
    expect(hasUnresolvedBrokerPositionIntegrity({ quality: 'unknown', positions: [] })).toBe(true);
    expect(hasUnresolvedBrokerPositionIntegrity({ snapshotQuality: 'unknown', positions: [] })).toBe(true);
    expect(hasUnresolvedBrokerPositionIntegrity({
      lastRefreshIssue: { quality: 'unknown', positionIntegrityIssues: [] }
    })).toBe(true);
  });

  it('applies an explicit collateral haircut before calculating collateral coverage', () => {
    const result = calculateMarginRiskSnapshot(riskInput({
      marginDebt: 400,
      eligibleCollateral: null,
      eligibleCollateralSource: 'broker',
      collateralBeforeHaircut: 1_000,
      collateralHaircutPct: 0.2
    }));
    expect(result.status).toBe('available');
    if (result.status === 'unavailable') return;
    expect(result.value.collateralBeforeHaircut).toBe(1_000);
    expect(result.value.collateralHaircutPct).toBe(0.2);
    expect(result.value.collateralHaircutAmount).toBe(200);
    expect(result.value.eligibleCollateral).toBe(800);
    expect(result.value.collateralCoverageRatio).toBe(2);
  });

  it('rejects conflicting gross collateral and haircut-adjusted eligible collateral', () => {
    expect(calculateMarginRiskSnapshot(riskInput({
      eligibleCollateral: 750,
      collateralBeforeHaircut: 1_000,
      collateralHaircutPct: 0.2
    })).status).toBe('unavailable');
  });

  it('deducts margin debt exactly once from equity', () => {
    const lowerDebt = calculateMarginRiskSnapshot(riskInput({ marginDebt: 200 }));
    const higherDebt = calculateMarginRiskSnapshot(riskInput({ marginDebt: 300 }));
    expect(lowerDebt.status).not.toBe('unavailable');
    expect(higherDebt.status).not.toBe('unavailable');
    if (lowerDebt.status === 'unavailable' || higherDebt.status === 'unavailable') return;
    expect(lowerDebt.value.equity - higherDebt.value.equity).toBe(100);
    expect(lowerDebt.value.assets).toBe(higherDebt.value.assets);
  });

  it('reports a definite maintenance breach even when the concentration add-on is unknown', () => {
    const result = calculateMarginRiskSnapshot(riskInput({
      longExposure: 100,
      cashBalance: 0,
      marginDebt: 100,
      eligibleCollateral: 0,
      brokerRequirements: null
    }));
    expect(result.status).toBe('provisional');
    if (result.status === 'unavailable') return;
    expect(result.value.baseMaintenanceBuffer).toBeLessThan(0);
    expect(result.value.maintenanceBuffer).toBeNull();
    expect(result.value.maintenanceState).toBe('maintenance-breach');
    expect(result.value.showMarginCall).toBe(true);
  });

  it('marks configured collateral and stale market inputs provisional', () => {
    const result = calculateMarginRiskSnapshot(riskInput({
      eligibleCollateralSource: 'configured-assumption',
      freshness: 'stale',
      observedAt: null
    }));
    expect(result.status).toBe('provisional');
    if (result.status === 'unavailable') return;
    expect(result.value.quality).toBe('provisional');
    expect(result.warnings.some(item => item.includes('configured assumption'))).toBe(true);
    expect(result.warnings.some(item => item.includes('freshness cannot be confirmed'))).toBe(true);
  });

  it('fails closed when collateral is unknown while margin debt exists', () => {
    const result = calculateMarginRiskSnapshot(riskInput({ eligibleCollateral: null }));
    expect(result.status).toBe('unavailable');
    if (result.status !== 'unavailable') return;
    expect(result.reason).toContain('eligible collateral is unknown');
  });

  it('rejects currency mismatches and invalid financial inputs', () => {
    expect(calculateMarginRiskSnapshot(riskInput({
      brokerRequirements: { ...riskInput().brokerRequirements!, currency: 'AMD' }
    })).status).toBe('unavailable');
    expect(calculateMarginRiskSnapshot(riskInput({ shortExposure: -1 })).status).toBe('unavailable');
    expect(calculateMarginRiskSnapshot(riskInput({ marginDebt: Number.NaN })).status).toBe('unavailable');
    expect(calculateMarginRiskSnapshot(riskInput({ assumptions: assumptions({ maintenanceEquityRatio: 1 }) })).status).toBe('unavailable');
    expect(calculateMarginRiskSnapshot(riskInput({ observedAt: Date.UTC(2026, 10, 9) })).status).toBe('unavailable');
  });

  it('estimates a long-only price trigger only when configured maintenance assumptions and add-ons are explicit', () => {
    const configuredRequirements = {
      currency: 'USD',
      initialMarginRequired: 450,
      maintenanceMarginRequired: null,
      concentrationAddOn: 0,
      concentrationAddOnSource: 'configured-assumption' as const,
      observedAt: Date.UTC(2026, 10, 8, 7, 0)
    };
    const longOnly = calculateMarginRiskSnapshot(riskInput({
      shortExposure: 0, brokerRequirements: configuredRequirements
    }));
    const mixed = calculateMarginRiskSnapshot(riskInput({
      shortExposure: 200, brokerRequirements: configuredRequirements
    }));
    expect(longOnly.status).toBe('provisional');
    expect(mixed.status).toBe('provisional');
    if (longOnly.status === 'unavailable' || mixed.status === 'unavailable') return;
    expect(longOnly.value.marginCallValue).not.toBeNull();
    expect(longOnly.value.concentrationAddOn.source).toBe('configured-assumption');
    expect(mixed.value.marginCallValue).toBeNull();
    expect(mixed.value.marginCallBufferPct).toBeNull();
  });
});

describe('base maintenance buffer percentage', () => {
  it('reports the base cushion as a percentage of assets when concentration add-on is unknown', () => {
    const input = riskInput({
      shortExposure: 0,
      brokerRequirements: {
        currency: 'USD',
        initialMarginRequired: 450,
        maintenanceMarginRequired: 100,
        concentrationAddOn: null,
        observedAt: Date.UTC(2026, 10, 8, 7, 0)
      }
    });
    const result = calculateMarginRiskSnapshot(input);
    expect(result.status).toBe('provisional');
    if (result.status === 'unavailable') return;
    expect(result.value.baseMaintenanceBuffer).toBeCloseTo(result.value.equity - 100);
    expect(result.value.baseMaintenanceBufferPct).toBeCloseTo(
      (result.value.baseMaintenanceBuffer! / result.value.assets) * 100
    );
    expect(result.value.maintenanceBufferPct).toBeNull();
  });
});

describe('legacy margin metrics adapter', () => {
  it('preserves the long-only calculation contract for existing consumers', () => {
    const metrics = calculateMarginRiskMetrics(500, 1_000, 100, DEFAULT_BROKER_ASSUMPTIONS);
    expect(metrics.assets).toBe(1_100);
    expect(metrics.equity).toBe(600);
    expect(metrics.equityRatio).toBeCloseTo(600 / 1_100);
    expect(metrics.marginCallAssetsRequired).toBeCloseTo(500 / 0.9);
    expect(metrics.showMarginCall).toBe(false);
    expect(metrics.showStopOut).toBe(false);
  });

  it('reports a maintenance call at exact threshold equality', () => {
    const rules = assumptions({ maintenanceEquityRatio: 0.1, stopOutRatio: 0 });
    const metrics = calculateMarginRiskMetrics(90, 95, 5, rules);
    expect(metrics.assets).toBe(100);
    expect(metrics.marginCallAssetsRequired).toBe(100);
    expect(metrics.marginCallBufferPct).toBe(0);
    expect(metrics.showMarginCall).toBe(true);
    expect(metrics.showStopOut).toBe(false);
  });

  it('reports stop-out when total assets reach or fall below the stop-out requirement', () => {
    const metrics = calculateMarginRiskMetrics(1_000, 800, 100, DEFAULT_BROKER_ASSUMPTIONS);
    expect(metrics.assets).toBe(900);
    expect(metrics.equity).toBe(-100);
    expect(metrics.showMarginCall).toBe(true);
    expect(metrics.showStopOut).toBe(true);
  });

  it('does not claim a margin trigger when debt is absent', () => {
    const metrics = calculateMarginRiskMetrics(0, 1_000, 100, DEFAULT_BROKER_ASSUMPTIONS);
    expect(metrics.equityRatio).toBe(1);
    expect(metrics.showMarginCall).toBe(false);
    expect(metrics.showStopOut).toBe(false);
  });
});

describe('account equity health status', () => {
  it('does not report a stop-out breach for an empty debt-free account', () => {
    const result = calculateMarginRiskSnapshot(riskInput({
      longExposure: 0,
      shortExposure: 0,
      cashBalance: 0,
      marginDebt: 0,
      eligibleCollateral: 0,
      brokerRequirements: null
    }));
    expect(result.status).not.toBe('unavailable');
    if (result.status === 'unavailable') return;
    expect(result.value.stopOutState).toBe('unknown');
    expect(result.value.showStopOut).toBe(false);
  });

  it('promotes long-only broker maintenance and concentration breaches to margin-call risk', () => {
    const observedAt = Date.UTC(2026, 10, 8, 7, 0);
    const brokerMaintenanceBreach = calculateMarginRiskSnapshot(riskInput({
      longExposure: 1_000,
      cashBalance: 0,
      marginDebt: 100,
      eligibleCollateral: 100,
      brokerRequirements: {
        currency: 'USD',
        initialMarginRequired: 100,
        maintenanceMarginRequired: 950,
        concentrationAddOn: 0,
        observedAt
      }
    }));
    const concentrationBreach = calculateMarginRiskSnapshot(riskInput({
      longExposure: 1_000,
      cashBalance: 0,
      marginDebt: 100,
      eligibleCollateral: 100,
      brokerRequirements: {
        currency: 'USD',
        initialMarginRequired: 100,
        maintenanceMarginRequired: 800,
        concentrationAddOn: 200,
        observedAt
      }
    }));

    for (const result of [brokerMaintenanceBreach, concentrationBreach]) {
      expect(result.status).toBe('available');
      if (result.status === 'unavailable') continue;
      expect(result.value.maintenanceState).toBe('maintenance-breach');
      expect(result.value.riskLevel).toBe('Margin-call level');
      expect(result.value.showMarginCall).toBe(true);
      expect(result.value.showStopOut).toBe(false);
    }
  });

  it('matches the 40% reference shown on the account-health meter', () => {
    expect(ACCOUNT_EQUITY_HEALTH_REFERENCE).toBe(0.4);
    expect(getMarginRiskLevel(0.2618, DEFAULT_BROKER_ASSUMPTIONS)).toBe('Elevated');
    expect(getMarginRiskLevel(0.3999, DEFAULT_BROKER_ASSUMPTIONS)).toBe('Elevated');
    expect(getMarginRiskLevel(0.4, DEFAULT_BROKER_ASSUMPTIONS)).toBe('Healthy');
    expect(getMarginRiskLevel(0.35, DEFAULT_BROKER_ASSUMPTIONS, 0.30)).toBe('Healthy');
    expect(getMarginRiskLevel(0.35, DEFAULT_BROKER_ASSUMPTIONS, 0.40)).toBe('Elevated');
  });

  it('applies the configured health reference to the full margin-risk calculation', () => {
    const defaultResult = calculateMarginRiskSnapshot(riskInput());
    const customResult = calculateMarginRiskSnapshot(riskInput({ accountEquityHealthReferenceRatio: 0.60 }));
    expect(defaultResult.status).toBe('available');
    expect(customResult.status).toBe('available');
    if (defaultResult.status !== 'unavailable') expect(defaultResult.value.riskLevel).toBe('Healthy');
    if (customResult.status !== 'unavailable') expect(customResult.value.riskLevel).toBe('Elevated');
    expect(calculateMarginRiskSnapshot(riskInput({ accountEquityHealthReferenceRatio: 0 }))).toMatchObject({ status: 'unavailable' });
  });

  it('keeps maintenance-call and stop-out states more severe than elevated', () => {
    expect(getMarginRiskLevel(0.1, DEFAULT_BROKER_ASSUMPTIONS)).toBe('Margin-call level');
    expect(getMarginRiskLevel(0, DEFAULT_BROKER_ASSUMPTIONS)).toBe('Stop-out level');
    expect(getMarginRiskLevel(-0.05, DEFAULT_BROKER_ASSUMPTIONS)).toBe('Stop-out level');
  });
});


describe('margin risk price shock sensitivity', () => {
  it('recalculates equity and configured buffers after uniform long-exposure shocks', () => {
    const input = riskInput({ longExposure: 1_000, cashBalance: 100, marginDebt: 500 });
    const snapshot = calculateMarginRiskSnapshot(input);
    expect(snapshot.status).toBe('available');
    if (snapshot.status === 'unavailable') return;

    const rules = assumptions({ maintenanceEquityRatio: 0.25, stopOutRatio: 0.1 });
    const result = calculateMarginRiskStressScenarios(snapshot.value, rules, [0.1, 0.5]);
    expect(result.status).toBe('available');
    if (result.status !== 'available') return;

    expect(result.scenarios[0]).toEqual({
      declinePct: 0.1,
      assets: 1_000,
      equity: 500,
      equityRatio: 0.5,
      maintenanceBuffer: 250,
      stopOutBuffer: 400,
      riskLevel: 'Healthy'
    });
    expect(result.scenarios[1].assets).toBe(600);
    expect(result.scenarios[1].equity).toBe(100);
    expect(result.scenarios[1].equityRatio).toBeCloseTo(1 / 6);
    expect(result.scenarios[1].maintenanceBuffer).toBe(-50);
    expect(result.scenarios[1].stopOutBuffer).toBe(40);
    expect(result.scenarios[1].riskLevel).toBe('Margin-call level');
  });

  it('does not apply long-only shock assumptions when short exposure is present', () => {
    const snapshot = calculateMarginRiskSnapshot(riskInput({ shortExposure: 100 }));
    expect(snapshot.status).toBe('provisional');
    if (snapshot.status === 'unavailable') return;
    const result = calculateMarginRiskStressScenarios(snapshot.value, DEFAULT_BROKER_ASSUMPTIONS);
    expect(result.status).toBe('unavailable');
    if (result.status === 'unavailable') expect(result.reason).toContain('short exposure');
  });

  it('rejects invalid shock ranges rather than returning misleading scenarios', () => {
    const snapshot = calculateMarginRiskSnapshot(riskInput());
    expect(snapshot.status).toBe('available');
    if (snapshot.status === 'unavailable') return;
    expect(calculateMarginRiskStressScenarios(snapshot.value, DEFAULT_BROKER_ASSUMPTIONS, [-0.1])).toMatchObject({ status: 'unavailable' });
    expect(calculateMarginRiskStressScenarios(snapshot.value, DEFAULT_BROKER_ASSUMPTIONS, [1])).toMatchObject({ status: 'unavailable' });
    expect(calculateMarginRiskStressScenarios(snapshot.value, DEFAULT_BROKER_ASSUMPTIONS, [Number.NaN])).toMatchObject({ status: 'unavailable' });
  });
});
