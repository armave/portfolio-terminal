import { calculateMarginRiskSnapshot, hasUnresolvedBrokerPositionIntegrity } from '../../domain/marginRisk';
import { calculatePortfolioValuation } from '../../domain/portfolioValuation';
import {
  normalizeMarginReviewTicker,
  reconcileMarginReviewShares,
  sumMarginReviewCashShares
} from './marginIntelligence';
import { buildAllocatedPositionMarginRiskInput } from '../../domain/allocatedPositionMarginRisk';
import { DEFAULT_ADMIN_REFRESH_INTERVAL_MS } from '../../services/portfolioAutoRefresh';
import { getQuoteFreshness } from '../../utils/formatters';
import type { BoardState, PositionRecord } from '../../types/portfolio';

/** Build the evidence snapshot used by Margin Intelligence without coupling it to the app shell. */
function finiteReviewNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

type BrokerSnapshotCompleteness = 'complete' | 'partial' | 'empty' | 'stale' | 'unavailable' | 'unknown';

function getBrokerSnapshotCompleteness(
  broker: BoardState['brokerAccountInfo'],
  positionIntegrityComplete: boolean
): BrokerSnapshotCompleteness {
  if (!broker || broker.loaded !== true || broker.status === 'unavailable') return 'unavailable';
  if (broker.status === 'stale') return 'stale';
  if (broker.quality === 'partial' || broker.quality === 'unknown' ||
      broker.snapshotQuality === 'partial' || broker.snapshotQuality === 'unknown' ||
      !positionIntegrityComplete) return 'partial';
  if (broker.quality === 'empty' || broker.snapshotQuality === 'empty') return 'empty';
  if (!Array.isArray(broker.positions)) return 'unknown';
  const brokerRowsComplete = broker.positions.every(position => {
    if (!position || typeof position.currency !== 'string' || !position.currency.trim()) return false;
    // The review reconciles the existing USD account scope only. Explicitly
    // non-USD rows are excluded, not converted or used to qualify USD evidence.
    if (position.currency.trim().toUpperCase() !== 'USD') return true;
    if (typeof position.ticker !== 'string' || !normalizeMarginReviewTicker(position.ticker)) return false;
    const quantity = finiteReviewNumber(position.quantity);
    return quantity !== null && quantity >= 0 &&
      position.direction !== 'short' && position.direction !== 'unknown';
  });
  if (!brokerRowsComplete) return 'partial';
  if (
    broker.status === 'current' &&
    broker.quality === 'complete' &&
    (broker.snapshotQuality === undefined || broker.snapshotQuality === 'complete')
  ) return 'complete';
  return 'unknown';
}

export function buildMarginReviewContext(
  snapshot: BoardState,
  requestedTicker: string | null,
  now = Date.now(),
  refreshIntervalMs = DEFAULT_ADMIN_REFRESH_INTERVAL_MS
) {
  const allPositions = Object.values(snapshot.positions || {}).filter(
    (position): position is PositionRecord => Boolean(position && (finiteReviewNumber(position.shares) ?? 0) > 0)
  ).sort((a, b) => a.ticker.localeCompare(b.ticker));
  const focusPosition = requestedTicker
    ? allPositions.find(position => normalizeMarginReviewTicker(position.ticker) === normalizeMarginReviewTicker(requestedTicker))
    : null;
  const brokerPositions = snapshot.brokerAccountInfo?.positions || [];
  const cashHoldings = snapshot.cashCushion?.holdings || [];
  const positionIntegrityComplete = !hasUnresolvedBrokerPositionIntegrity(snapshot.brokerAccountInfo);
  const brokerSnapshotCompleteness = getBrokerSnapshotCompleteness(
    snapshot.brokerAccountInfo,
    positionIntegrityComplete
  );
  const summarizePosition = (position: PositionRecord) => {
    const sourceTranches = Array.isArray(position.tranches) ? position.tranches : [];
    const tranches = sourceTranches.filter(tranche =>
      finiteReviewNumber(tranche.qty) !== null && finiteReviewNumber(tranche.qty)! > 0 &&
      finiteReviewNumber(tranche.price) !== null && finiteReviewNumber(tranche.price)! > 0
    );
    const hasCompleteEntryLots = sourceTranches.length > 0 &&
      tranches.length === sourceTranches.length;
    const summedLotShares = hasCompleteEntryLots
      ? tranches.reduce((total, tranche) => total + finiteReviewNumber(tranche.qty)!, 0)
      : Number.NaN;
    const lotShares = Number.isFinite(summedLotShares) ? summedLotShares : null;
    const entryCost = lotShares === null
      ? null
      : tranches.reduce((total, tranche) =>
        total + finiteReviewNumber(tranche.qty)! * finiteReviewNumber(tranche.price)!, 0);
    const averageEntryPrice = lotShares !== null && lotShares > 0 &&
      entryCost !== null && Number.isFinite(entryCost)
      ? entryCost / lotShares
      : null;
    const observedPrice = finiteReviewNumber(position.currentPrice);
    const marketPrice = observedPrice !== null && observedPrice > 0 ? observedPrice : null;
    const appShares = finiteReviewNumber(position.shares) ?? 0;
    const normalizedTicker = normalizeMarginReviewTicker(position.ticker);
    const matchingBrokerPositions = brokerPositions.filter(item =>
      typeof item.currency === 'string' &&
      item.currency.trim().toUpperCase() === 'USD' &&
      normalizeMarginReviewTicker(item.ticker) === normalizedTicker
    );
    let brokerShares: number | null = null;
    if (brokerSnapshotCompleteness === 'complete' && matchingBrokerPositions.length > 0) {
      let aggregatedShares = 0;
      let complete = true;
      for (const item of matchingBrokerPositions) {
        // Only normalized, non-negative long/unspecified quantities are supported.
        // Negative/unknown-side rows are integrity evidence, never zero-share rows.
        if (item.direction === 'short' || item.direction === 'unknown') {
          complete = false;
          break;
        }
        const quantity = finiteReviewNumber(item.quantity);
        if (quantity === null || quantity < 0) {
          complete = false;
          break;
        }
        aggregatedShares += quantity;
        if (!Number.isFinite(aggregatedShares)) {
          complete = false;
          break;
        }
      }
      if (complete) brokerShares = aggregatedShares;
    }
    const appCashShares = sumMarginReviewCashShares(normalizedTicker, cashHoldings);
    const shareReconciliation = reconcileMarginReviewShares({
      appMarginShares: appShares,
      appCashShares,
      brokerReportedShares: brokerShares,
      entryLotShares: lotShares
    });
    const targetPrice = finiteReviewNumber(position.pt);
    const calculatedLotPnl = marketPrice !== null && lotShares !== null &&
      entryCost !== null && Number.isFinite(entryCost)
      ? tranches.reduce((total, tranche) =>
        total + (marketPrice - finiteReviewNumber(tranche.price)!) * finiteReviewNumber(tranche.qty)!, 0)
      : null;
    const lotBasedPnl = calculatedLotPnl !== null && Number.isFinite(calculatedLotPnl)
      ? calculatedLotPnl
      : null;
    return {
      ticker: position.ticker,
      appMarginShares: appShares,
      appCashShares,
      appTotalShares: shareReconciliation.appTotalShares,
      brokerReportedShares: brokerShares,
      entryLotShares: lotShares,
      quantityReconciliation: {
        appMarginSharesMatchEntryLots: shareReconciliation.appMarginSharesMatchEntryLots,
        appTotalSharesMatchBroker: shareReconciliation.appTotalSharesMatchBroker,
        status: shareReconciliation.status
      },
      marketPrice,
      quoteSource: position.quoteSource || null,
      quoteUpdatedAt: position.quoteUpdatedAt || null,
      quoteFreshness: getQuoteFreshness(position, now, refreshIntervalMs),
      quoteSourceTimestamp: position.quoteDetails?.sourceTimestamp || null,
      targetOrActiveSellLimit: targetPrice !== null && targetPrice > 0 ? targetPrice : null,
      marketValue: marketPrice === null || !Number.isFinite(appShares * marketPrice) ? null : appShares * marketPrice,
      entryLots: hasCompleteEntryLots ? tranches.slice(-8).map(tranche => ({
        shares: finiteReviewNumber(tranche.qty)!,
        entryPrice: finiteReviewNumber(tranche.price)!,
        purchaseDate: tranche.date || null,
        buyCommission: finiteReviewNumber(tranche.buyCommission) ?? 0
      })) : [],
      averageEntryPrice,
      unrealizedGrossPnl: lotBasedPnl,
      unrealizedGrossPnlBasis: lotBasedPnl === null
        ? 'unavailable: valid entry lots or market price missing'
        : 'sum of open-lot P&L; excludes commissions, fees, and interest',
      holdingStartDate: position.startDate || null,
      recordedBuyCommission: Number(position.commBuy || 0)
    };
  };
  const summarizedPositions = allPositions.map(summarizePosition);
  const summedMarginExposure = summarizedPositions.reduce((sum, position) => sum + (position.marketValue ?? 0), 0);
  const marginExposureComplete = summarizedPositions.every(position => position.marketValue !== null) &&
    Number.isFinite(summedMarginExposure);
  const totalMarginMarketValue = marginExposureComplete ? summedMarginExposure : null;
  const positionsWithWeight = summarizedPositions.map(position => ({
    ...position,
    marginMarketValueWeightPct: totalMarginMarketValue !== null && totalMarginMarketValue > 0 && position.marketValue !== null
      ? position.marketValue / totalMarginMarketValue * 100
      : null
  }));
  const positionsByTicker = new Map(positionsWithWeight.map(position => [normalizeMarginReviewTicker(position.ticker), position]));
  const marginPositions = allPositions.map(position => ({
    ...position,
    currentPrice: finiteReviewNumber(position.currentPrice),
    shares: finiteReviewNumber(position.shares)
  }));
  const valuation = calculatePortfolioValuation({
    signedAccountBalance: snapshot.balance,
    freeCash: snapshot.cashCushion?.freeCash,
    marginPositions,
    cashHoldings
  });
  const cashExposureComplete = cashHoldings.every(holding => {
    const shares = finiteReviewNumber(holding.shares);
    if (shares === null || shares < 0) return false;
    if (shares === 0) return true;
    const currentPrice = finiteReviewNumber(holding.currentPrice);
    const price = currentPrice !== null && currentPrice > 0 ? currentPrice : finiteReviewNumber(holding.price);
    return price !== null && price > 0 && Number.isFinite(shares * price);
  }) && Number.isFinite(valuation.cashHoldingsValue);
  const unpricedHoldingTickers = [...new Set([
    ...summarizedPositions.filter(position => position.marketValue === null).map(position => normalizeMarginReviewTicker(position.ticker)),
    ...cashHoldings.filter(holding => {
      const shares = finiteReviewNumber(holding.shares);
      if (shares === null || shares <= 0) return false;
      const currentPrice = finiteReviewNumber(holding.currentPrice);
      const price = currentPrice !== null && currentPrice > 0 ? currentPrice : finiteReviewNumber(holding.price);
      return price === null || price <= 0 || !Number.isFinite(shares * price);
    }).map(holding => normalizeMarginReviewTicker(holding.ticker))
  ])].filter(Boolean).sort();
  const portfolioExposureComplete = valuation.unpricedHoldings === 0 &&
    marginExposureComplete && cashExposureComplete &&
    Number.isFinite(valuation.totalHoldingsValue);
  const grossAssets = valuation.totalHoldingsValue + valuation.cashBalance;
  const equityAvailable = valuation.accountBalanceAvailable &&
    valuation.freeCashAvailable && portfolioExposureComplete &&
    Number.isFinite(grossAssets) &&
    Number.isFinite(valuation.equity);
  const equityPct = equityAvailable && grossAssets > 0
    ? valuation.equity / grossAssets * 100
    : null;
  const assumptions = snapshot.brokerAssumptions;
  const brokerSnapshotStatus = snapshot.brokerAccountInfo?.status ||
    (snapshot.brokerAccountInfo?.loaded ? 'loaded' : 'not-loaded');
  const riskHoldings = [...allPositions, ...cashHoldings.filter(holding => (finiteReviewNumber(holding.shares) ?? 0) > 0)];
  const riskQuoteStatuses = riskHoldings.map(position => getQuoteFreshness(position, now, refreshIntervalMs));
  const quotesProvisional = riskQuoteStatuses.some(status => status !== 'fresh');
  const riskFreshness = riskQuoteStatuses.includes('stale') ? 'stale'
    : riskQuoteStatuses.includes('delayed') ? 'delayed'
      : quotesProvisional ? 'unknown' : 'fresh';
  const valuationReliability = !valuation.accountBalanceAvailable ||
    !valuation.freeCashAvailable || !portfolioExposureComplete ||
    !Number.isFinite(grossAssets) || !Number.isFinite(valuation.equity)
    ? 'incomplete'
    : brokerSnapshotCompleteness !== 'complete' || quotesProvisional ? 'provisional' : 'current';
  const riskObservationValues: unknown[] = [
    snapshot.brokerAccountInfo?.observedAt,
    ...riskHoldings.map(position => position.quoteDetails?.sourceTimestamp)
  ];
  const riskObservedAt = riskObservationValues.length > 0 &&
    riskObservationValues.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
    ? Math.min(...riskObservationValues as number[])
    : null;
  const marginRisk = assumptions
    ? calculateMarginRiskSnapshot({
      currency: 'USD',
      positionIntegrityComplete,
      longExposure: valuation.totalHoldingsValue,
      shortExposure: 0,
      cashBalance: valuation.cashBalance,
      marginDebt: valuation.marginDebt,
      // The current client snapshot has no broker-confirmed eligible-collateral field.
      // Account cash is used only as a configured assumption and remains provisional.
      eligibleCollateral: valuation.cashBalance,
      eligibleCollateralSource: 'configured-assumption',
      assumptions,
      quality: valuationReliability,
      freshness: riskFreshness,
      observedAt: riskObservedAt,
      calculatedAt: now
    })
    : null;
  const account = {
    reportingCurrency: 'USD',
    brokerSnapshotStatus,
    brokerSnapshotCompleteness,
    brokerSnapshotQuality: snapshot.brokerAccountInfo?.quality || snapshot.brokerAccountInfo?.snapshotQuality || 'unknown',
    brokerSnapshotReceivedAt: snapshot.brokerAccountInfo?.receivedAt || null,
    positionIntegrityComplete,
    balance: finiteReviewNumber(snapshot.balance),
    cashBalance: finiteReviewNumber(snapshot.cashBalance),
    freeCash: finiteReviewNumber(snapshot.cashCushion?.freeCash),
    realizedMarginCharged: finiteReviewNumber(snapshot.realizedMarginCharged),
    brokerAssumptions: assumptions || null,
    valuation: {
      accountBalanceAvailable: valuation.accountBalanceAvailable,
      freeCashAvailable: valuation.freeCashAvailable,
      equity: equityAvailable ? valuation.equity : null,
      grossAssets: equityAvailable ? grossAssets : null,
      equityPct,
      marginDebt: valuation.marginDebt,
      marginHoldingsValue: marginExposureComplete ? valuation.marginHoldingsValue : null,
      cashHoldingsValue: cashExposureComplete ? valuation.cashHoldingsValue : null,
      portfolioHoldingsExposureValue: portfolioExposureComplete ? valuation.totalHoldingsValue : null,
      pricedHoldings: valuation.pricedHoldings,
      unpricedHoldings: valuation.unpricedHoldings,
      holdingsCount: valuation.pricedHoldings + valuation.unpricedHoldings,
      unpricedHoldingTickers,
      marginExposureCompleteness: marginExposureComplete ? 'complete' : 'incomplete',
      portfolioExposureCompleteness: portfolioExposureComplete ? 'complete' : 'incomplete',
      reliability: valuationReliability
    },
    marginRisk: marginRisk && assumptions ? marginRisk.status === 'unavailable' ? {
      status: 'unavailable',
      reason: marginRisk.reason,
      warnings: marginRisk.warnings
    } : {
      status: marginRisk.status,
      quality: marginRisk.quality,
      observedAt: marginRisk.value.observedAt,
      freshness: marginRisk.value.freshness,
      calculatedAt: marginRisk.value.calculatedAt,
      equityRatioPct: marginRisk.value.equityRatio === null ? null : marginRisk.value.equityRatio * 100,
      maintenanceEquityRatioPct: assumptions.maintenanceEquityRatio * 100,
      stopOutRatioPct: assumptions.stopOutRatio * 100,
      eligibleCollateral: marginRisk.value.eligibleCollateral,
      eligibleCollateralSource: marginRisk.value.eligibleCollateralSource,
      initialMarginRequirement: marginRisk.value.initialMarginRequirement,
      maintenanceMarginRequirement: marginRisk.value.maintenanceMarginRequirement,
      concentrationAddOn: marginRisk.value.concentrationAddOn,
      maintenanceBuffer: marginRisk.value.maintenanceBuffer,
      maintenanceState: marginRisk.value.maintenanceState,
      stopOutBuffer: marginRisk.value.stopOutBuffer,
      marginCallBufferPct: marginRisk.value.marginCallBufferPct,
      stopOutBufferPct: marginRisk.value.stopOutBufferPctOfLongExposure,
      stopOutState: marginRisk.value.stopOutState,
      riskLevel: marginRisk.value.riskLevel,
      dailyBorrowCostEstimate: marginRisk.value.dailyInterestCost,
      annualBorrowCostEstimate: marginRisk.value.annualInterestCost,
      annualBorrowRatePct: assumptions.annualBorrowRate * 100,
      dayCountBasis: assumptions.dayCountBasis,
      warnings: marginRisk.warnings,
      qualification: marginRisk.value.disclaimer
    } : null
  };
  // Reuse the exact single-ticker risk inputs displayed by the Margin header.
  // Keep the result in snapshot identity so changes to allocation, quote quality,
  // cash/debt inputs or risk assumptions invalidate a saved review.
  const focusPositionKey = focusPosition
    ? Object.entries(snapshot.positions || {}).find(([, position]) => position === focusPosition)?.[0] || focusPosition.ticker
    : null;
  const allocatedPositionRiskInput = focusPosition && focusPositionKey && assumptions
    ? buildAllocatedPositionMarginRiskInput(snapshot, focusPositionKey, assumptions, now, refreshIntervalMs)
    : null;
  const allocatedPositionRiskCalculation = allocatedPositionRiskInput
    ? calculateMarginRiskSnapshot(allocatedPositionRiskInput)
    : null;
  const allocatedPositionRisk = allocatedPositionRiskCalculation === null
    ? null
    : allocatedPositionRiskCalculation.status === 'unavailable'
      ? {
        status: 'unavailable',
        reason: allocatedPositionRiskCalculation.reason
      }
      : {
        status: allocatedPositionRiskCalculation.status,
        quality: allocatedPositionRiskCalculation.value.quality,
        riskLevel: allocatedPositionRiskCalculation.value.riskLevel,
        observedAt: allocatedPositionRiskCalculation.value.observedAt,
        freshness: allocatedPositionRiskCalculation.value.freshness,
        equityRatioPct: allocatedPositionRiskCalculation.value.equityRatio === null
          ? null
          : allocatedPositionRiskCalculation.value.equityRatio * 100,
        eligibleCollateralSource: allocatedPositionRiskCalculation.value.eligibleCollateralSource,
        maintenanceState: allocatedPositionRiskCalculation.value.maintenanceState,
        maintenanceBuffer: allocatedPositionRiskCalculation.value.maintenanceBuffer,
        stopOutState: allocatedPositionRiskCalculation.value.stopOutState,
        stopOutBuffer: allocatedPositionRiskCalculation.value.stopOutBuffer
      };
  const identity = {
    focusTicker: requestedTicker,
    allocatedPositionRisk,
    account,
    focusPosition: focusPosition ? positionsByTicker.get(normalizeMarginReviewTicker(focusPosition.ticker)) : null,
    otherOpenPositions: positionsWithWeight.filter(position =>
      !requestedTicker || normalizeMarginReviewTicker(position.ticker) !== normalizeMarginReviewTicker(requestedTicker)
    )
  };
  const portfolioContext = {
    asOf: new Date(now).toISOString(),
    ...identity
  };
  const priorityTickers = [...positionsWithWeight]
    .sort((a, b) => (b.marketValue || 0) - (a.marketValue || 0) || a.ticker.localeCompare(b.ticker))
    .map(position => position.ticker);

  return { allPositions, focusPosition, portfolioContext, snapshotIdentity: identity, priorityTickers };
}

