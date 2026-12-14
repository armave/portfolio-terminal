import {
  calculatePortfolioValuation,
  getPortfolioValuationReliability,
  isValidFreeCashInput,
  isValidSignedAccountBalance
} from '../../domain/portfolioValuation';
import type {
  PortfolioRiskSnapshot,
  RiskHistoricalSeriesInput,
  RiskPositionInput,
  StressShockInput
} from '../../domain/portfolioRisk';
import type { CashStockHolding, PortfolioState, PositionRecord } from '../../types/portfolio';
import type { MarketHistoryResult } from '../../services/marketDataContracts';
import { DEFAULT_ADMIN_REFRESH_INTERVAL_MS } from '../../services/portfolioAutoRefresh';
import { getQuoteFreshness } from '../../utils/formatters';

export interface RiskHistoryTarget {
  ticker: string;
  currency: string;
  exchange: string | null;
  assetType: string | null;
  marketValue: number;
}

export type PortfolioRiskSnapshotBuild =
  | {
      status: 'ready';
      snapshot: PortfolioRiskSnapshot;
      quoteCount: number;
      warnings: string[];
    }
  | {
      status: 'unavailable';
      reason: string;
      warnings: string[];
    };

function unavailable(reason: string, warnings: string[] = []): PortfolioRiskSnapshotBuild {
  return { status: 'unavailable', reason, warnings };
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function currencyCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

function validTimestamp(value: unknown, maximum: number): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= maximum
    ? value
    : null;
}

function resolveBrokerCurrencyByTicker(
  positions: readonly { ticker?: string; currency?: string }[]
): Map<string, string> | null {
  const currencies = new Map<string, string>();
  for (const row of positions) {
    const ticker = typeof row?.ticker === 'string' ? row.ticker.trim().toUpperCase() : '';
    const currency = currencyCode(row?.currency);
    if (!ticker || !currency) continue;
    const existing = currencies.get(ticker);
    if (existing && existing !== currency) return null;
    currencies.set(ticker, currency);
  }
  return currencies;
}

function resolveQuoteCurrency(
  ticker: string,
  quoteDetails: { currency?: string } | undefined,
  brokerCurrencyByTicker: ReadonlyMap<string, string>
): string | null {
  const quoteCurrency = currencyCode(quoteDetails?.currency);
  const brokerCurrency = brokerCurrencyByTicker.get(ticker.toUpperCase()) || null;
  if (quoteCurrency && brokerCurrency && quoteCurrency !== brokerCurrency) return null;
  return quoteCurrency || brokerCurrency;
}

type RiskQuoteHolding =
  | Pick<PositionRecord, 'quoteUpdatedAt' | 'quoteSource' | 'quoteDetails'>
  | Pick<CashStockHolding, 'quoteUpdatedAt' | 'quoteSource' | 'quoteDetails'>;

function quoteFreshness(
  holding: RiskQuoteHolding,
  calculatedAt: number,
  refreshIntervalMs: number
): RiskPositionInput['freshness'] {
  const normalizedInterval = Number.isFinite(refreshIntervalMs) && refreshIntervalMs > 0
    ? refreshIntervalMs
    : DEFAULT_ADMIN_REFRESH_INTERVAL_MS;
  const freshness = getQuoteFreshness(holding, calculatedAt, normalizedInterval);
  if (freshness === 'fresh' || freshness === 'stale' || freshness === 'delayed') return freshness;
  return 'unknown';
}

function quoteQuality(
  holding: RiskQuoteHolding,
  freshness: RiskPositionInput['freshness']
): RiskPositionInput['quality'] {
  const details = holding.quoteDetails;
  return freshness === 'fresh' &&
    details?.dataQuality === 'complete' &&
    validTimestamp(details.sourceTimestamp, Number.MAX_SAFE_INTEGER) !== null
    ? 'current'
    : 'provisional';
}

function positionObservation(
  details: { sourceTimestamp?: number } | undefined,
  calculatedAt: number
): number | null {
  if (details?.sourceTimestamp === undefined || details.sourceTimestamp === null) return null;
  return validTimestamp(details.sourceTimestamp, calculatedAt);
}

/**
 * Adapt the accepted portfolio snapshot into the existing pure risk contract.
 *
 * The account currency comes from the broker snapshot. Signed balance and free
 * cash keep their existing portfolio-valuation semantics. Broker account IDs,
 * eligible collateral and margin requirements are intentionally not invented:
 * account-specific margin results remain unavailable until those facts exist.
 */
export function buildPortfolioRiskSnapshot(
  state: Pick<PortfolioState, 'positions' | 'cashCushion' | 'balance' | 'brokerAccountInfo'>,
  calculatedAt = Date.now(),
  refreshIntervalMs = DEFAULT_ADMIN_REFRESH_INTERVAL_MS
): PortfolioRiskSnapshotBuild {
  if (!Number.isSafeInteger(calculatedAt) || calculatedAt <= 0) {
    return unavailable('A valid calculation time is required.');
  }

  const account = state.brokerAccountInfo;
  if (!account?.loaded || account.status === 'unavailable' || !Array.isArray(account.balances)) {
    return unavailable('A loaded broker balance snapshot is required before portfolio risk can be calculated.');
  }
  if (
    account.quality === 'partial' ||
    account.quality === 'empty' ||
    account.snapshotQuality === 'partial' ||
    account.snapshotQuality === 'empty' ||
    (account.positionIntegrityIssues?.length ?? 0) > 0 ||
    (account.lastRefreshIssue?.positionIntegrityIssues?.length ?? 0) > 0
  ) {
    return unavailable('The broker account snapshot has unresolved position or completeness issues.');
  }
  if (!isValidSignedAccountBalance(state.balance)) {
    return unavailable('The signed account balance is missing or invalid.');
  }
  if (!isValidFreeCashInput(state.cashCushion?.freeCash)) {
    return unavailable('Available free cash is missing or invalid.');
  }

  const balanceCurrencies = account.balances.map(row => currencyCode(row?.currency));
  if (balanceCurrencies.length === 0 || balanceCurrencies.some(value => value === null)) {
    return unavailable('The broker snapshot does not provide a valid balance currency.');
  }
  const uniqueBalanceCurrencies = new Set(balanceCurrencies as string[]);
  if (uniqueBalanceCurrencies.size !== 1) {
    return unavailable('Multiple broker balance currencies are present. Cash and debt cannot be allocated across them without an explicit currency contract.');
  }
  const balanceCurrency = balanceCurrencies[0] as string;

  const brokerCurrencyByTicker = resolveBrokerCurrencyByTicker(account.positions || []);
  if (!brokerCurrencyByTicker) {
    return unavailable('Broker position currency evidence conflicts for at least one ticker.');
  }

  const appPositions = Object.values(state.positions || {});
  const cashHoldings = state.cashCushion?.holdings || [];
  const positions: RiskPositionInput[] = [];
  let staleQuotes = 0;
  let delayedQuotes = 0;
  let unknownQuotes = 0;
  const warnings: string[] = [];

  for (const position of appPositions) {
    if (!position || typeof position.ticker !== 'string' || !position.ticker.trim()) {
      return unavailable('A canonical Margin position has an invalid ticker.');
    }
    const ticker = position.ticker.trim().toUpperCase();
    const quantity = finiteNumber(position.shares);
    if (quantity === null) return unavailable('A Margin position has an invalid share quantity: ' + ticker + '.');
    if (quantity === 0) continue;
    if (quantity < 0) return unavailable('Short positions are not represented by the current canonical Margin position model: ' + ticker + '.');
    const price = finiteNumber(position.currentPrice);
    if (price === null || price <= 0) return unavailable('A usable current price is unavailable for ' + ticker + '.');
    const currency = resolveQuoteCurrency(ticker, position.quoteDetails, brokerCurrencyByTicker);
    if (!currency) return unavailable('The quote currency is missing or conflicts with broker currency evidence for ' + ticker + '.');
    const freshness = quoteFreshness(position, calculatedAt, refreshIntervalMs);
    const quality = quoteQuality(position, freshness);
    const observedAt = positionObservation(position.quoteDetails, calculatedAt);
    if (freshness === 'stale') staleQuotes += 1;
    else if (freshness === 'delayed' || freshness === 'indicative') delayedQuotes += 1;
    else if (freshness === 'unknown') unknownQuotes += 1;
    if (quality === 'provisional') warnings.push(ticker + ' uses provisional or unverified quote data.');

    positions.push({
      id: 'margin:' + ticker,
      ticker,
      quantity,
      price,
      currency,
      quality,
      freshness,
      observedAt,
      exchange: position.quoteDetails?.exchange || null,
      sector: typeof position.quoteDetails?.sector === 'string' ? position.quoteDetails.sector : null,
      assetType: position.quoteDetails?.assetType || null,
      brokerId: account.provider || null,
      accountId: null
    });
  }

  const valuationCashHoldings: Array<{ ticker: string; shares: number; currentPrice?: number; price?: number }> = [];
  for (const holding of cashHoldings) {
    if (!holding || typeof holding.ticker !== 'string' || !holding.ticker.trim()) {
      return unavailable('A cash holding has an invalid ticker.');
    }
    const ticker = holding.ticker.trim().toUpperCase();
    const quantity = finiteNumber(holding.shares);
    if (quantity === null) return unavailable('A cash holding has an invalid share quantity: ' + ticker + '.');
    if (quantity === 0) continue;
    if (quantity < 0) return unavailable('A cash holding has a negative share quantity: ' + ticker + '.');
    const currentPrice = finiteNumber(holding.currentPrice);
    const fallbackPrice = finiteNumber(holding.price);
    const price = currentPrice !== null && currentPrice > 0 ? currentPrice : fallbackPrice;
    if (price === null || price <= 0) return unavailable('A usable current price is unavailable for cash holding ' + ticker + '.');
    const currency = resolveQuoteCurrency(ticker, holding.quoteDetails, brokerCurrencyByTicker);
    if (!currency) return unavailable('The quote currency is missing or conflicts with broker currency evidence for cash holding ' + ticker + '.');
    const freshness = quoteFreshness(holding, calculatedAt, refreshIntervalMs);
    const quality = quoteQuality(holding, freshness);
    const observedAt = positionObservation(holding.quoteDetails, calculatedAt);
    if (freshness === 'stale') staleQuotes += 1;
    else if (freshness === 'delayed' || freshness === 'indicative') delayedQuotes += 1;
    else if (freshness === 'unknown') unknownQuotes += 1;
    if (quality === 'provisional') warnings.push(ticker + ' uses provisional or unverified quote data.');

    positions.push({
      id: 'cash:' + ticker,
      ticker,
      quantity,
      price,
      currency,
      quality,
      freshness,
      observedAt,
      exchange: holding.quoteDetails?.exchange || null,
      sector: typeof holding.quoteDetails?.sector === 'string' ? holding.quoteDetails.sector : null,
      assetType: holding.quoteDetails?.assetType || null,
      brokerId: account.provider || null,
      accountId: null
    });
    valuationCashHoldings.push({
      ticker,
      shares: quantity,
      currentPrice: finiteNumber(holding.currentPrice) ?? undefined,
      price: finiteNumber(holding.price) ?? undefined
    });
  }

  const valuation = calculatePortfolioValuation({
    signedAccountBalance: state.balance,
    freeCash: state.cashCushion.freeCash,
    marginPositions: appPositions.filter(position => Number(position.shares) > 0),
    cashHoldings: valuationCashHoldings
  });
  if (
    !valuation.accountBalanceAvailable ||
    !valuation.freeCashAvailable ||
    valuation.unpricedHoldings > 0 ||
    !Number.isFinite(valuation.equity)
  ) {
    return unavailable('Portfolio valuation is incomplete. Missing or invalid financial values are not replaced with zero.');
  }

  const brokerObservedAt = validTimestamp(account.observedAt, calculatedAt);
  const accountIsCurrent = account.status === 'current' &&
    account.quality === 'complete' &&
    brokerObservedAt !== null;
  const accountFreshness: RiskPositionInput['freshness'] = account.status === 'stale'
    ? 'stale'
    : accountIsCurrent ? 'fresh' : 'unknown';
  const accountQuality: RiskPositionInput['quality'] = accountIsCurrent ? 'current' : 'provisional';
  const reliability = getPortfolioValuationReliability({
    accountBalanceAvailable: valuation.accountBalanceAvailable,
    freeCashAvailable: valuation.freeCashAvailable,
    accountBalanceStale: !accountIsCurrent,
    unpricedHoldings: valuation.unpricedHoldings,
    staleQuotes,
    delayedQuotes,
    unknownQuotes,
    unavailableQuotes: 0
  });
  if (reliability === 'incomplete') {
    return unavailable('The portfolio valuation is incomplete because one or more required inputs are unavailable.');
  }
  if (!accountIsCurrent) warnings.push('The broker balance is cached, stale or missing a verifiable observation time.');

  const snapshot: PortfolioRiskSnapshot = {
    calculatedAt,
    positions,
    capital: [{
      currency: balanceCurrency,
      cash: valuation.cashBalance,
      debt: valuation.marginDebt,
      eligibleCollateral: null,
      eligibleCollateralSource: 'unknown',
      quality: accountQuality,
      freshness: accountFreshness,
      observedAt: brokerObservedAt,
      brokerId: account.provider || null,
      accountId: null
    }],
    // Broker account IDs, collateral and requirements are not present in the
    // active portfolio contract, so account-specific broker margin is withheld.
    brokerAssumptions: [],
    brokerRequirements: []
  };

  return {
    status: 'ready',
    snapshot,
    quoteCount: positions.length,
    warnings: [...new Set(warnings)]
  };
}

export function selectRiskHistoryTargets(
  snapshot: PortfolioRiskSnapshot,
  maximum = 8
): RiskHistoryTarget[] {
  const limit = Number.isFinite(maximum) ? Math.max(1, Math.min(12, Math.floor(maximum))) : 8;
  const grouped = new Map<string, RiskHistoryTarget & { conflicted: boolean }>();
  for (const position of snapshot.positions) {
    const existing = grouped.get(position.ticker);
    const marketValue = Math.abs(position.quantity * position.price);
    if (!existing) {
      grouped.set(position.ticker, {
        ticker: position.ticker,
        currency: position.currency,
        exchange: position.exchange || null,
        assetType: position.assetType || null,
        marketValue,
        conflicted: false
      });
      continue;
    }
    if (existing.currency !== position.currency) existing.conflicted = true;
    if (existing.exchange && position.exchange && existing.exchange !== position.exchange) existing.exchange = null;
    if (existing.assetType && position.assetType && existing.assetType !== position.assetType) existing.assetType = null;
    existing.marketValue += marketValue;
  }

  // Rank only within each currency. A nominal EUR market value is not comparable
  // to a USD value, so the bounded request set is selected round-robin by currency.
  const byCurrency = new Map<string, RiskHistoryTarget[]>();
  for (const item of grouped.values()) {
    if (item.conflicted) continue;
    const bucket = byCurrency.get(item.currency) || [];
    bucket.push(item);
    byCurrency.set(item.currency, bucket);
  }
  const buckets = [...byCurrency.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, items]) => ({
      currency,
      items: items.sort((left, right) =>
        right.marketValue - left.marketValue || left.ticker.localeCompare(right.ticker)
      )
    }));
  const selected: RiskHistoryTarget[] = [];
  for (let rank = 0; selected.length < limit; rank += 1) {
    let added = false;
    for (const bucket of buckets) {
      const item = bucket.items[rank];
      if (!item) continue;
      selected.push(item);
      added = true;
      if (selected.length === limit) break;
    }
    if (!added) break;
  }
  return selected;
}

export function toRiskHistoricalSeries(
  ticker: string,
  currency: string,
  result: MarketHistoryResult
): RiskHistoricalSeriesInput {
  return {
    ticker,
    currency,
    points: result.points.map(point => ({ timestamp: point.timestamp, close: point.price })),
    quality: result.quality,
    freshness: result.freshness,
    observedAt: result.observedAt
  };
}

export function createRiskStressShocks(
  snapshot: PortfolioRiskSnapshot,
  marketShockPercent: number,
  overrides: Readonly<Record<string, string>> = {}
): StressShockInput[] | null {
  if (!Number.isFinite(marketShockPercent) || marketShockPercent < -100 || marketShockPercent > 1_000) {
    return null;
  }
  const tickers = [...new Set(snapshot.positions.map(position => position.ticker))].sort();
  if (tickers.length === 0) return [];
  const shocks: StressShockInput[] = [];
  for (const ticker of tickers) {
    const rawOverride = overrides[ticker];
    const override = rawOverride === undefined || rawOverride.trim() === ''
      ? marketShockPercent
      : Number(rawOverride);
    // Reject the entire scenario when any holding override is invalid. Silently
    // dropping one holding would produce a misleading partial-portfolio stress.
    if (!Number.isFinite(override) || override < -100 || override > 1_000) return null;
    shocks.push({ ticker, priceShock: override / 100 });
  }
  return shocks;
}
