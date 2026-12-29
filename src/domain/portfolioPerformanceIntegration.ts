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
import type {
  BrokerNetAssetsObservation,
  PortfolioPerformanceValuationSnapshot,
  PortfolioState
} from '../types/portfolio';
import { getBrokerReportCutTimestamp, isBrokerNetAssetsObservation } from './brokerNetAssetsHistory';
import {
  collectPerformanceHistoricalFxRequests,
  createPerformanceHistoricalFxConverter,
  getMissingPerformanceHistoricalFxRequests,
  type PerformanceHistoricalFxRequest
} from './portfolioPerformanceIntegration/historicalFx';
import type { HistoricalFxRateBatch } from '../services/historicalFxRateContracts';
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
    brokerObservationCount: number;
  };
  sourceCoverage?: {
    valuationSource: 'broker' | 'app-derived';
    pricedHoldings?: number;
    unpricedHoldings?: number;
    brokerObservationCount?: number;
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
  /** Missing exact-date USD-to-quote FX batches required by this report. */
  historicalFxRequests?: PerformanceHistoricalFxRequest[];
}

function resolveValuationSource(
  snapshots: readonly PortfolioPerformanceValuationSnapshot[]
): 'broker' | 'app-derived' | 'mixed' | undefined {
  const sources = new Set(snapshots.map(getPortfolioPerformanceValuationSource));
  if (sources.size > 1) return 'mixed';
  return sources.values().next().value;
}

type BrokerPerformanceObservation = {
  observation: BrokerNetAssetsObservation;
  timestamp: number;
};

function toBrokerPerformanceObservations(
  observations: readonly BrokerNetAssetsObservation[]
): BrokerPerformanceObservation[] {
  const result: BrokerPerformanceObservation[] = [];
  for (const observation of observations) {
    const timestamp = getBrokerReportCutTimestamp(observation.reportDate);
    if (timestamp !== null) result.push({ observation, timestamp });
  }
  return result;
}

function buildBrokerSourceCoverage(
  observations: readonly BrokerNetAssetsObservation[],
  cashflowHistoryComplete: boolean,
  usableObservations: readonly BrokerPerformanceObservation[] = toBrokerPerformanceObservations(observations)
): NonNullable<PortfolioPerformanceReport['sourceCoverage']> {
  const latestObservation = observations[observations.length - 1];
  return {
    valuationSource: 'broker',
    provider: 'tradenet-broker-report',
    brokerObservationCount: observations.length,
    brokerObservedAt: latestObservation ? getBrokerReportCutTimestamp(latestObservation.reportDate) : null,
    brokerReceivedAt: latestObservation?.receivedAt ?? null,
    cashflowHistoryComplete,
    currentObservations: usableObservations.length,
    provisionalObservations: 0
  };
}

export function buildPortfolioPerformanceReport(
  state: Pick<PortfolioState, 'performanceValuations' | 'transactionEvents' | 'cashflows' | 'brokerNetAssetsHistory'>,
  historicalFxBatches: readonly HistoricalFxRateBatch[] = []
): PortfolioPerformanceReport {
  const snapshots = (state.performanceValuations || [])
    .filter(isPortfolioPerformanceValuationSnapshot)
    .slice()
    .sort((a, b) => a.timestamp - b.timestamp);
  const brokerObservations = (state.brokerNetAssetsHistory || [])
    .filter(isBrokerNetAssetsObservation)
    .slice()
    .sort((left, right) => left.timestamp - right.timestamp);
  const historyReadiness = {
    storedObservations: snapshots.length,
    completeCashflowBaselinePresent: snapshots.some(snapshot => snapshot.cashflowHistoryComplete),
    provisionalObservations: snapshots.filter(snapshot => snapshot.quality === 'provisional').length,
    brokerObservationCount: brokerObservations.length
  };
  const historySource = resolveValuationSource(snapshots);
  const completeCashflowBaseline = snapshots
    .filter(snapshot => snapshot.cashflowHistoryComplete)
    .sort((left, right) => left.timestamp - right.timestamp)[0];

  // Two or more validated TradeNet reports take precedence as a pure broker
  // series. The baseline remains separate evidence: broker reports do not prove
  // that cashflow history is complete. Their persisted timestamps are date keys,
  // so compare against the actual DST-aware New York end-of-day cut instead.
  const brokerPerformanceObservations = toBrokerPerformanceObservations(brokerObservations);
  if (brokerObservations.length >= 2) {
    const usableBrokerObservations = completeCashflowBaseline
      ? brokerPerformanceObservations.filter(observation => observation.timestamp >= completeCashflowBaseline.timestamp)
      : [];
    if (!completeCashflowBaseline) {
      return {
        status: 'unavailable',
        source: 'broker',
        reason: 'A complete broker cashflow-history baseline is required before cash-flow-adjusted performance can be calculated.',
        observationCount: brokerObservations.length,
        historyReadiness,
        sourceCoverage: buildBrokerSourceCoverage(brokerObservations, false, []),
        warnings: []
      };
    }
    if (usableBrokerObservations.length < 2) {
      return {
        status: 'unavailable',
        source: 'broker',
        reason: 'At least two broker Net Assets observations after the verified cashflow baseline are required.',
        observationCount: usableBrokerObservations.length,
        historyReadiness,
        sourceCoverage: buildBrokerSourceCoverage(brokerObservations, true, usableBrokerObservations),
        warnings: []
      };
    }

    const currency = 'USD';
    const valuations: PerformanceValuationPoint[] = usableBrokerObservations.map(({ observation, timestamp }) => ({
      timestamp,
      equity: observation.netAssets,
      currency,
      quality: 'current',
      periodDate: observation.reportDate
    }));
    const startAt = valuations[0].timestamp;
    const endAt = valuations[valuations.length - 1].timestamp;
    const requiredFxRequests = collectPerformanceHistoricalFxRequests(
      state.transactionEvents || [],
      state.cashflows || [],
      startAt,
      endAt,
      false
    );
    const missingFxRequests = getMissingPerformanceHistoricalFxRequests(requiredFxRequests, historicalFxBatches);
    if (missingFxRequests.length > 0) {
      return {
        status: 'unavailable',
        source: 'broker',
        reason: 'Historical FX coverage is incomplete. Every foreign-currency flow requires a complete, source-provenanced rate effective on the exact UTC event date.',
        observationCount: usableBrokerObservations.length,
        historyReadiness,
        sourceCoverage: buildBrokerSourceCoverage(brokerObservations, true, usableBrokerObservations),
        warnings: [],
        historicalFxRequests: missingFxRequests
      };
    }
    const convertToUsd = createPerformanceHistoricalFxConverter(historicalFxBatches);
    const externalFlowResult = mapExternalCashFlows(
      state.transactionEvents || [],
      startAt,
      endAt,
      currency,
      convertToUsd
    );
    if ('reason' in externalFlowResult) {
      return {
        status: 'unavailable',
        source: 'broker',
        reason: externalFlowResult.reason,
        observationCount: usableBrokerObservations.length,
        historyReadiness,
        sourceCoverage: buildBrokerSourceCoverage(brokerObservations, true, usableBrokerObservations),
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
        source: 'broker',
        reason: timeWeighted.reason,
        observationCount: usableBrokerObservations.length,
        historyReadiness,
        sourceCoverage: buildBrokerSourceCoverage(brokerObservations, true, usableBrokerObservations),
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
      currency,
      convertToUsd
    );
    const incomeCosts = 'reason' in incomeCostResult
      ? { status: 'unavailable' as const, reason: incomeCostResult.reason, warnings: [] }
      : summarizePerformanceIncomeAndCosts(incomeCostResult.value, currency);
    if (incomeCosts.status !== 'unavailable' && 'warnings' in incomeCostResult) {
      incomeCosts.warnings.push(...incomeCostResult.warnings);
    }
    const sourceCoverage = buildBrokerSourceCoverage(
      brokerObservations,
      true,
      usableBrokerObservations
    );
    const warnings = [
      ...externalFlowResult.warnings,
      ...timeWeighted.warnings,
      ...(moneyWeighted.status === 'unavailable' ? [moneyWeighted.reason] : moneyWeighted.warnings),
      ...(incomeCosts.status === 'unavailable' ? [incomeCosts.reason] : incomeCosts.warnings)
    ];
    const status = timeWeighted.status === 'provisional' ||
      moneyWeighted.status === 'provisional' ||
      (incomeCosts.status !== 'unavailable' && incomeCosts.status === 'provisional')
      ? 'provisional'
      : 'available';

    return {
      status,
      source: 'broker',
      quality: status === 'available' ? 'current' : 'provisional',
      currency,
      startAt,
      endAt,
      observationCount: usableBrokerObservations.length,
      historyReadiness,
      sourceCoverage,
      profit: timeWeighted.value.periods.reduce((sum, period) => sum + period.profit, 0),
      timeWeighted,
      moneyWeighted,
      monthlySeries,
      incomeCosts,
      warnings: [...new Set(warnings)]
    };
  }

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
  if (currency !== 'USD') {
    return {
      status: 'unavailable',
      source: usableSource,
      reason: 'Portfolio performance reporting is currently USD-only; non-USD valuation observations are not converted.',
      observationCount: usableSnapshots.length,
      historyReadiness,
      warnings: []
    };
  }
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
    provisionalObservations: usableSnapshots.filter(snapshot => snapshot.quality === 'provisional').length,
    brokerObservationCount: brokerObservations.length
  };

  const valuations: PerformanceValuationPoint[] = usableSnapshots.map(snapshot => ({
    timestamp: snapshot.timestamp,
    equity: snapshot.equity,
    currency: snapshot.currency,
    quality: snapshot.quality
  }));
  const startAt = valuations[0].timestamp;
  const endAt = valuations[valuations.length - 1].timestamp;
  const requiredFxRequests = collectPerformanceHistoricalFxRequests(
    state.transactionEvents || [],
    state.cashflows || [],
    startAt,
    endAt,
    true
  );
  const missingFxRequests = getMissingPerformanceHistoricalFxRequests(requiredFxRequests, historicalFxBatches);
  if (missingFxRequests.length > 0) {
    return {
      status: 'unavailable',
      source: usableSource,
      reason: 'Historical FX coverage is incomplete. Every foreign-currency flow requires a complete, source-provenanced rate effective on the exact UTC event date.',
      observationCount: usableSnapshots.length,
      historyReadiness,
      sourceCoverage,
      warnings: [],
      historicalFxRequests: missingFxRequests
    };
  }
  const convertToUsd = createPerformanceHistoricalFxConverter(historicalFxBatches);
  const externalFlowResult = mapExternalCashFlows(
    state.transactionEvents || [],
    startAt,
    endAt,
    currency,
    convertToUsd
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
    currency,
    convertToUsd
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
    currency,
    convertToUsd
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
