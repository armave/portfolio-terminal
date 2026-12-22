import {
  buildPerformanceSeries,
  calculateMoneyWeightedReturn,
  calculatePeriodAttribution,
  calculateTimeWeightedReturn,
  summarizePerformanceIncomeAndCosts,
  type PerformanceValuationPoint,
  type PerformanceCalculation,
  type PeriodAttribution,
  type MoneyWeightedPerformance,
  type TimeWeightedPerformance,
  type PerformanceSeries,
  type PerformanceIncomeCostSummary
} from './portfolioPerformance';
import { getPortfolioPerformanceValuationSource, isPortfolioPerformanceValuationSnapshot } from './portfolioPerformanceCapture';
import type { PortfolioPerformanceValuationSnapshot, PortfolioState } from '../types/portfolio';
import {
  mapAttributionItemFlows,
  mapExternalCashFlows,
  mapIncomeCostAdjustments
} from './portfolioPerformanceIntegration/adapters';

export interface PortfolioPerformanceReport {
  status: 'available' | 'provisional' | 'unavailable';
  source?: 'broker' | 'app-derived' | 'mixed';
  reason?: string;
  quality?: 'current' | 'provisional';
  currency?: string;
  startAt?: number;
  endAt?: number;
  observationCount: number;
  historyReadiness: {
    storedObservations: number;
    completeCashflowBaselinePresent: boolean;
    provisionalObservations: number;
  };
  sourceCoverage?: {
    valuationSource: 'broker' | 'app-derived';
    pricedHoldings: number;
    unpricedHoldings: number;
    provider: string;
    brokerObservedAt: number | null;
    brokerReceivedAt: number | null;
    cashflowHistoryComplete: boolean;
    currentObservations: number;
    provisionalObservations: number;
  };
  profit?: number;
  timeWeighted?: PerformanceCalculation<TimeWeightedPerformance>;
  moneyWeighted?: PerformanceCalculation<MoneyWeightedPerformance>;
  monthlySeries?: PerformanceCalculation<PerformanceSeries>;
  incomeCosts?: PerformanceCalculation<PerformanceIncomeCostSummary>;
  latestAttribution?: PerformanceCalculation<PeriodAttribution>;
  warnings: string[];
}

function resolveValuationSource(
  snapshots: readonly PortfolioPerformanceValuationSnapshot[]
): 'broker' | 'app-derived' | 'mixed' | undefined {
  const sources = new Set(snapshots.map(getPortfolioPerformanceValuationSource));
  if (sources.size > 1) return 'mixed';
  return sources.values().next().value;
}

export function buildPortfolioPerformanceReport(
  state: Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows'>
): PortfolioPerformanceReport {
  const snapshots = (state.performanceValuations || [])
    .filter(isPortfolioPerformanceValuationSnapshot)
    .slice()
    .sort((a, b) => a.timestamp - b.timestamp);
  const historyReadiness = {
    storedObservations: snapshots.length,
    completeCashflowBaselinePresent: snapshots.some(snapshot => snapshot.cashflowHistoryComplete),
    provisionalObservations: snapshots.filter(snapshot => snapshot.quality === 'provisional').length
  };
  const historySource = resolveValuationSource(snapshots);

  if (snapshots.length < 2) {
    return {
      status: 'unavailable',
      source: historySource,
      reason: 'Portfolio valuation history is being collected. At least two daily observations are required.',
      observationCount: snapshots.length,
      historyReadiness,
      warnings: []
    };
  }

  const firstComplete = snapshots.findIndex(snapshot => snapshot.cashflowHistoryComplete);
  if (firstComplete < 0) {
    return {
      status: 'unavailable',
      source: historySource,
      reason: 'A complete broker cashflow-history baseline is required before cash-flow-adjusted performance can be calculated.',
      observationCount: snapshots.length,
      historyReadiness,
      warnings: []
    };
  }

  const usableSnapshots = snapshots.slice(firstComplete);
  const usableSource = resolveValuationSource(usableSnapshots);
  if (usableSnapshots.length < 2 || usableSnapshots.some(snapshot => !snapshot.cashflowHistoryComplete)) {
    return {
      status: 'unavailable',
      source: usableSource,
      reason: 'The valuation history does not contain two observations with continuous, verified cashflow coverage.',
      observationCount: snapshots.length,
      historyReadiness,
      warnings: []
    };
  }

  if (usableSource === 'mixed') {
    return {
      status: 'unavailable',
      source: 'mixed',
      reason: 'Performance returns cannot mix broker-reported valuations with app-derived fallback estimates. Select a period containing one valuation source only.',
      observationCount: usableSnapshots.length,
      historyReadiness,
      warnings: []
    };
  }

  const currency = usableSnapshots[0].currency;
  if (usableSnapshots.some(snapshot => snapshot.currency !== currency)) {
    return {
      status: 'unavailable',
      source: usableSource,
      reason: 'Portfolio valuation history contains mixed currencies. Historical FX conversion is not enabled.',
      observationCount: usableSnapshots.length,
      historyReadiness,
      warnings: []
    };
  }

  const valuationSourceForCoverage: 'broker' | 'app-derived' =
    usableSource === 'broker' ? 'broker' : 'app-derived';
  const sourceCoverage = {
    valuationSource: valuationSourceForCoverage,
    pricedHoldings: usableSnapshots[usableSnapshots.length - 1].pricedHoldings,
    unpricedHoldings: usableSnapshots[usableSnapshots.length - 1].unpricedHoldings,
    provider: usableSnapshots[usableSnapshots.length - 1].provider,
    brokerObservedAt: usableSnapshots[usableSnapshots.length - 1].brokerObservedAt,
    brokerReceivedAt: usableSnapshots[usableSnapshots.length - 1].brokerReceivedAt,
    cashflowHistoryComplete: usableSnapshots[usableSnapshots.length - 1].cashflowHistoryComplete,
    currentObservations: usableSnapshots.filter(snapshot => snapshot.quality === 'current').length,
    provisionalObservations: usableSnapshots.filter(snapshot => snapshot.quality === 'provisional').length
  };

  const valuations: PerformanceValuationPoint[] = usableSnapshots.map(snapshot => ({
    timestamp: snapshot.timestamp,
    equity: snapshot.equity,
    currency: snapshot.currency,
    quality: snapshot.quality
  }));
  const startAt = valuations[0].timestamp;
  const endAt = valuations[valuations.length - 1].timestamp;
  const externalFlowResult = mapExternalCashFlows(
    state.transactionEvents || [],
    startAt,
    endAt,
    currency
  );
  if ('reason' in externalFlowResult) {
    return {
      status: 'unavailable',
      source: usableSource,
      reason: externalFlowResult.reason,
      observationCount: usableSnapshots.length,
      historyReadiness,
      warnings: externalFlowResult.warnings
    };
  }

  const input = { valuations, externalCashFlows: externalFlowResult.value };
  const timeWeighted = calculateTimeWeightedReturn(input);
  const moneyWeighted = calculateMoneyWeightedReturn(input);
  const monthlySeries = buildPerformanceSeries(input, 'monthly');
  if (timeWeighted.status === 'unavailable') {
    return {
      status: 'unavailable',
      source: usableSource,
      reason: timeWeighted.reason,
      observationCount: usableSnapshots.length,
      historyReadiness,
      timeWeighted,
      moneyWeighted,
      monthlySeries,
      warnings: [...externalFlowResult.warnings, ...timeWeighted.warnings]
    };
  }

  const incomeCostResult = mapIncomeCostAdjustments(
    state.cashflows || [],
    state.transactionEvents || [],
    startAt,
    endAt,
    currency
  );
  const incomeCosts = 'reason' in incomeCostResult
    ? { status: 'unavailable' as const, reason: incomeCostResult.reason, warnings: [] }
    : summarizePerformanceIncomeAndCosts(incomeCostResult.value, currency);
  if (incomeCosts.status !== 'unavailable' && 'warnings' in incomeCostResult) {
    incomeCosts.warnings.push(...incomeCostResult.warnings);
  }

  const latestStart = usableSnapshots[usableSnapshots.length - 2];
  const latestEnd = usableSnapshots[usableSnapshots.length - 1];
  const periodFlows = externalFlowResult.value.filter(flow =>
    flow.timestamp > latestStart.timestamp && flow.timestamp <= latestEnd.timestamp
  );
  const allItemKeys = new Set([
    ...latestStart.items.map(item => item.key),
    ...latestEnd.items.map(item => item.key)
  ]);
  const startItems = new Map(latestStart.items.map(item => [item.key, item.value]));
  const endItems = new Map(latestEnd.items.map(item => [item.key, item.value]));
  const quality = latestStart.quality === 'provisional' || latestEnd.quality === 'provisional'
    ? 'provisional'
    : 'current';
  const attributionFlowResult = mapAttributionItemFlows(
    state.transactionEvents || [],
    periodFlows,
    latestStart.timestamp,
    latestEnd.timestamp,
    currency
  );
  const latestAttribution = 'reason' in attributionFlowResult
    ? { status: 'unavailable' as const, reason: attributionFlowResult.reason, warnings: [] }
    : calculatePeriodAttribution({
    startAt: latestStart.timestamp,
    endAt: latestEnd.timestamp,
    currency,
    startPortfolioValue: latestStart.equity,
    endPortfolioValue: latestEnd.equity,
    quality,
    externalCashFlows: periodFlows,
    items: [...allItemKeys].map(key => ({
      key,
      currency,
      startValue: startItems.get(key) ?? 0,
      endValue: endItems.get(key) ?? 0,
      quality,
      flows: attributionFlowResult.value.get(key) || []
    })),
    tolerance: 0.05
  });

  const profit = timeWeighted.value.periods.reduce((sum, period) => sum + period.profit, 0);
  const warnings = [
    ...externalFlowResult.warnings,
    ...('reason' in attributionFlowResult ? [] : attributionFlowResult.warnings),
    ...timeWeighted.warnings,
    ...(moneyWeighted.status === 'unavailable' ? [moneyWeighted.reason] : moneyWeighted.warnings),
    ...(incomeCosts.status === 'unavailable' ? [incomeCosts.reason] : incomeCosts.warnings),
    ...(latestAttribution.status === 'unavailable' ? [latestAttribution.reason] : latestAttribution.warnings)
  ];
  const status = timeWeighted.status === 'provisional' ||
    (moneyWeighted.status !== 'unavailable' && moneyWeighted.status === 'provisional') ||
    (latestAttribution.status !== 'unavailable' && latestAttribution.status === 'provisional') ||
    (incomeCosts.status !== 'unavailable' && incomeCosts.status === 'provisional')
    ? 'provisional'
    : 'available';

  return {
    status,
    source: usableSource,
    quality: status === 'available' ? 'current' : 'provisional',
    currency,
    startAt,
    endAt,
    observationCount: usableSnapshots.length,
    historyReadiness,
    sourceCoverage,
    profit,
    timeWeighted,
    moneyWeighted,
    monthlySeries,
    incomeCosts,
    latestAttribution,
    warnings: [...new Set(warnings)]
  };
}
