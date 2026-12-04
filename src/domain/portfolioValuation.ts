interface ValuationPositionLike {
  shares?: unknown;
  currentPrice?: unknown;
}

interface ValuationCashHoldingLike {
  shares?: unknown;
  currentPrice?: unknown;
  price?: unknown;
}

export interface PortfolioValuationInput {
  /** Signed broker/account cash balance: positive cash, negative margin debt. */
  signedAccountBalance?: unknown;
  /** App-tracked unallocated cash, kept separate from account debt. */
  freeCash?: unknown;
  marginPositions?: ValuationPositionLike[];
  cashHoldings?: ValuationCashHoldingLike[];
}

export interface PortfolioValuation {
  /** False when the signed account balance is missing or invalid. */
  accountBalanceAvailable: boolean;
  /** False when free cash is explicitly malformed or negative. */
  freeCashAvailable: boolean;
  cashBalance: number;
  marginDebt: number;
  marginHoldingsValue: number;
  cashHoldingsValue: number;
  totalHoldingsValue: number;
  equity: number;
  pricedHoldings: number;
  unpricedHoldings: number;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

export function getPositiveMarketPrice(...values: unknown[]): number | null {
  for (const value of values) {
    const price = finiteNumber(value);
    if (price !== null && price > 0) return price;
  }
  return null;
}

function marketValue(
  holding: ValuationPositionLike | ValuationCashHoldingLike,
  isCashHolding = false
): { value: number; priced: boolean; hasShares: boolean } {
  const shares = finiteNumber(holding?.shares);
  if (shares === null || shares <= 0) return { value: 0, priced: true, hasShares: false };
  const price = isCashHolding
    ? getPositiveMarketPrice(holding.currentPrice, (holding as ValuationCashHoldingLike).price)
    : getPositiveMarketPrice(holding.currentPrice);
  const calculatedValue = price === null ? null : shares * price;
  const priced = calculatedValue !== null && Number.isFinite(calculatedValue);
  return {
    value: priced ? calculatedValue : 0,
    priced,
    hasShares: true
  };
}

/**
 * Calculate current account cash and portfolio equity from tracked quantities
 * and their selected market-session prices. A signed account balance remains
 * separate from equity because the store uses it as cash/debt input for trades.
 */
export type PortfolioValuationReliability = 'current' | 'provisional' | 'incomplete';

export interface PortfolioValuationReliabilityInput {
  accountBalanceAvailable: boolean;
  /** False when an explicitly supplied free-cash amount is invalid. */
  freeCashAvailable?: boolean;
  accountBalanceStale?: boolean;
  unpricedHoldings: number;
  staleQuotes: number;
  delayedQuotes: number;
  unknownQuotes: number;
  unavailableQuotes: number;
}

/** Check a signed account balance without coercing blanks, booleans or null to zero. */
export function isValidSignedAccountBalance(value: unknown): boolean {
  return finiteNumber(value) !== null;
}

/** Missing free cash remains a legacy-compatible omission; explicit values must be finite and non-negative. */
export function isValidFreeCashInput(value: unknown): boolean {
  if (value === undefined) return true;
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0;
}

/** A missing/unloaded or explicitly unavailable broker snapshot cannot be labelled current. */
export function isBrokerAccountBalanceProvisional(input: {
  loaded?: boolean;
  status?: 'current' | 'stale' | 'unavailable';
  quality?: 'complete' | 'partial' | 'unknown';
  hasCurrentUsdBalance: boolean;
}): boolean {
  return input.loaded !== true ||
    input.status === 'stale' ||
    input.status === 'unavailable' ||
    input.quality === 'partial' ||
    input.quality === 'unknown' ||
    !input.hasCurrentUsdBalance;
}

/** Classify valuation confidence separately from its numeric estimate. */
export function getPortfolioValuationReliability(
  input: PortfolioValuationReliabilityInput
): PortfolioValuationReliability {
  if (!input.accountBalanceAvailable || input.freeCashAvailable === false || input.unpricedHoldings > 0) return 'incomplete';
  if (
    input.accountBalanceStale ||
    input.staleQuotes > 0 ||
    input.delayedQuotes > 0 ||
    input.unknownQuotes > 0 ||
    input.unavailableQuotes > 0
  ) return 'provisional';
  return 'current';
}

export function calculatePortfolioValuation(input: PortfolioValuationInput): PortfolioValuation {
  const parsedSignedBalance = finiteNumber(input.signedAccountBalance);
  const accountBalanceAvailable = parsedSignedBalance !== null;
  const signedBalance = parsedSignedBalance ?? 0;
  const parsedFreeCash = finiteNumber(input.freeCash);
  const freeCashAvailable = isValidFreeCashInput(input.freeCash);
  // Invalid free cash has a numeric fallback for compatibility only; callers
  // must use freeCashAvailable/reliability before presenting it as real cash.
  const freeCashValue = freeCashAvailable ? parsedFreeCash ?? 0 : 0;
  const cashBalance = Math.max(0, signedBalance) + Math.max(0, freeCashValue);
  const marginDebt = Math.max(0, -signedBalance);

  let marginHoldingsValue = 0;
  let cashHoldingsValue = 0;
  let pricedHoldings = 0;
  let unpricedHoldings = 0;

  for (const position of Array.isArray(input.marginPositions) ? input.marginPositions : []) {
    const result = marketValue(position);
    marginHoldingsValue += result.value;
    if (result.hasShares) result.priced ? pricedHoldings++ : unpricedHoldings++;
  }
  for (const holding of Array.isArray(input.cashHoldings) ? input.cashHoldings : []) {
    const result = marketValue(holding, true);
    cashHoldingsValue += result.value;
    if (result.hasShares) result.priced ? pricedHoldings++ : unpricedHoldings++;
  }

  const totalHoldingsValue = marginHoldingsValue + cashHoldingsValue;
  return {
    accountBalanceAvailable,
    freeCashAvailable,
    cashBalance,
    marginDebt,
    marginHoldingsValue,
    cashHoldingsValue,
    totalHoldingsValue,
    equity: cashBalance + totalHoldingsValue - marginDebt,
    pricedHoldings,
    unpricedHoldings
  };
}
