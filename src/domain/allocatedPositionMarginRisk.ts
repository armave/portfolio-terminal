import { resolveMarginPositionAllocationBasis } from './marginCostBasis';
import { hasUnresolvedBrokerPositionIntegrity, type MarginRiskInput } from './marginRisk';
import {
  getPortfolioValuationReliability,
  isBrokerAccountBalanceProvisional,
  isValidFreeCashInput,
  isValidSignedAccountBalance
} from './portfolioValuation';
import { getQuoteFreshness, summarizeQuoteFreshness } from '../utils/formatters';
import type { BoardState, BrokerAssumptions, PositionRecord } from '../types/portfolio';

function usableMarketPrice(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function getCashCushionValue(state: BoardState): number {
  const freeCashInput = state.cashCushion?.freeCash === undefined
    ? state.cashBalance
    : state.cashCushion.freeCash;
  if (!isValidFreeCashInput(freeCashInput)) return Number.NaN;
  const freeCash = Number(freeCashInput ?? 0);
  return freeCash + (state.cashCushion?.holdings || []).reduce((sum, holding) => {
    const shares = Number(holding.shares);
    const price = usableMarketPrice(holding.currentPrice) ?? usableMarketPrice(holding.price);
    return sum + (Number.isFinite(shares) && shares > 0 && price !== null ? shares * price : 0);
  }, 0);
}

/**
 * Build the exact allocated-position risk inputs used by the single-ticker
 * Margin header. AI review consumes this helper rather than maintaining a
 * second debt/cash allocation or risk-quality calculation.
 */
export function buildAllocatedPositionMarginRiskInput(
  state: BoardState,
  selectedTicker: string,
  assumptions: BrokerAssumptions,
  now: number,
  refreshIntervalMs: number
): MarginRiskInput | null {
  const position = state.positions?.[selectedTicker];
  if (!position) return null;

  const allocationBasis = resolveMarginPositionAllocationBasis(state.positions, selectedTicker);
  const weight = allocationBasis.selectedWeight ?? Number.NaN;
  const signedAccountBalance = isValidSignedAccountBalance(state.balance)
    ? Number(state.balance)
    : Number.NaN;
  const freeCashInput = state.cashCushion?.freeCash === undefined
    ? state.cashBalance
    : state.cashCushion.freeCash;
  const totalAccountDebt = Number.isFinite(signedAccountBalance)
    ? Math.max(0, -signedAccountBalance)
    : Number.NaN;
  const allocatedDebt = Number.isFinite(totalAccountDebt) && Number.isFinite(weight)
    ? totalAccountDebt * weight
    : Number.NaN;
  const freeCashBalance = isValidFreeCashInput(freeCashInput)
    ? Math.max(0, Number(freeCashInput ?? 0))
    : Number.NaN;
  const brokerCashBalance = Number.isFinite(signedAccountBalance)
    ? Math.max(0, signedAccountBalance)
    : Number.NaN;
  const cashCushionValue = getCashCushionValue(state);
  const cashHoldingsMarketValue = Number.isFinite(cashCushionValue) && Number.isFinite(freeCashBalance)
    ? Math.max(0, cashCushionValue - freeCashBalance)
    : Number.NaN;
  const allocatedCashBalance = Number.isFinite(weight) &&
    Number.isFinite(freeCashBalance) && Number.isFinite(brokerCashBalance)
    ? (freeCashBalance + brokerCashBalance) * weight
    : Number.NaN;
  const allocatedCashHoldingsValue = Number.isFinite(weight) && Number.isFinite(cashHoldingsMarketValue)
    ? cashHoldingsMarketValue * weight
    : Number.NaN;

  const marketPrice = usableMarketPrice(position.currentPrice);
  // This zero is only a conservative risk-calculation fallback. The separate
  // quality guard below keeps an unpriced position unavailable, not zero-valued.
  const currentMarketValue = marketPrice === null ? 0 : position.shares * marketPrice;
  const cashHoldings = state.cashCushion?.holdings || [];
  const cashUnpricedHoldingCount = cashHoldings.filter(holding => {
    const shares = Number(holding.shares);
    const price = usableMarketPrice(holding.currentPrice) ?? usableMarketPrice(holding.price);
    return Number.isFinite(shares) && shares > 0 && price === null;
  }).length;
  const positionUnpricedHoldingCount = (marketPrice === null ? 1 : 0) + cashUnpricedHoldingCount;
  const cashHoldingsForQuotes = cashHoldings
    .filter(holding => Number(holding.shares) > 0)
    .map(holding =>
      (usableMarketPrice(holding.currentPrice) ?? usableMarketPrice(holding.price)) === null
        ? { ...holding, quoteUpdatedAt: undefined, quoteSource: undefined, quoteDetails: undefined }
        : holding
    );
  const positionForQuotes: PositionRecord = marketPrice === null
    ? { ...position, quoteUpdatedAt: undefined, quoteSource: undefined, quoteDetails: undefined }
    : position;
  const quoteSummary = summarizeQuoteFreshness(
    [positionForQuotes, ...cashHoldingsForQuotes],
    now,
    refreshIntervalMs
  );
  const accountBalanceAvailable = isValidSignedAccountBalance(state.balance);
  const freeCashAvailable = isValidFreeCashInput(freeCashInput);
  const hasCurrentBrokerUsdBalance = state.brokerAccountInfo?.loaded === true &&
    Array.isArray(state.brokerAccountInfo.balances) &&
    state.brokerAccountInfo.balances.some(balance =>
      String(balance.currency ?? '').toUpperCase() === 'USD' &&
      isValidSignedAccountBalance(balance.amount)
    );
  const brokerBalanceIsStale = isBrokerAccountBalanceProvisional({
    loaded: state.brokerAccountInfo?.loaded,
    status: state.brokerAccountInfo?.status,
    quality: state.brokerAccountInfo?.quality,
    hasCurrentUsdBalance: hasCurrentBrokerUsdBalance
  });
  const valuationQuality = getPortfolioValuationReliability({
    accountBalanceAvailable,
    freeCashAvailable,
    accountBalanceStale: brokerBalanceIsStale,
    unpricedHoldings: positionUnpricedHoldingCount,
    staleQuotes: quoteSummary.stale,
    delayedQuotes: quoteSummary.delayed,
    unknownQuotes: quoteSummary.unknown,
    unavailableQuotes: quoteSummary.unavailable
  });
  const quality = allocationBasis.status !== 'complete' || !Number.isFinite(allocatedDebt)
    ? 'incomplete'
    : valuationQuality;
  const riskObservationValues: unknown[] = [
    state.brokerAccountInfo?.observedAt,
    position.quoteDetails?.sourceTimestamp,
    ...cashHoldingsForQuotes.map(holding => holding.quoteDetails?.sourceTimestamp)
  ];
  const observedAt = riskObservationValues.length > 0 &&
    riskObservationValues.every(value =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    )
    ? Math.min(...riskObservationValues as number[])
    : null;
  const riskReceiptValues: unknown[] = [
    ...(state.brokerAccountInfo?.loaded ? [state.brokerAccountInfo.receivedAt] : []),
    position.quoteUpdatedAt ?? position.quoteDetails?.receivedAt,
    ...cashHoldingsForQuotes.map(holding => holding.quoteUpdatedAt ?? holding.quoteDetails?.receivedAt)
  ];
  const receivedAt = riskReceiptValues.length > 0 &&
    riskReceiptValues.every(value =>
      typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    )
    ? Math.min(...riskReceiptValues as number[])
    : null;
  const freshness = quoteSummary.stale > 0
    ? 'stale'
    : quoteSummary.delayed > 0
      ? 'delayed'
      : quoteSummary.unknown > 0 || quoteSummary.unavailable > 0
        ? 'unknown'
        : 'fresh';
  const allocatedLongExposure = currentMarketValue + allocatedCashHoldingsValue;

  return {
    currency: 'USD',
    positionIntegrityComplete: !hasUnresolvedBrokerPositionIntegrity(state.brokerAccountInfo),
    longExposure: allocatedLongExposure,
    shortExposure: 0,
    cashBalance: allocatedCashBalance,
    marginDebt: allocatedDebt,
    eligibleCollateral: allocatedCashBalance,
    eligibleCollateralSource: 'configured-assumption',
    assumptions,
    accountEquityHealthReferenceRatio: state.portfolioSettings?.accountEquityHealthReferenceRatio,
    quality,
    freshness,
    observedAt,
    receivedAt,
    calculatedAt: now
  };
}
