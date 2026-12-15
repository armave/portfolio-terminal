import { DEFAULT_BROKER_ASSUMPTIONS, FREEDOM_BROKER_TIME_ZONE, normalizeBrokerAssumptions } from './brokerAssumptions';
import { normalizePortfolioSettings } from './portfolioSettings';
import { getRolloverTimestampForLocalDate, getZonedDateParts, shiftCalendarDate } from './rolloverCalendar';
import { validateSaleCostBasisTranches } from './saleCostBasis';
import { isPortfolioTransactionEventList } from './portfolioTransactionJournal';
import { isPortfolioCorporateActionEventList } from '../services/corporateActions';
import type { PortfolioCorporateActionEvent } from '../types/corporateAction';
import { isMarketHistoryCorrectionEventList } from '../services/marketHistoryCorrections';
import type { MarketHistoryCorrectionEvent } from '../types/marketHistory';

export interface TradeTranche {
  qty: number;
  shares?: number;
  price: number;
  date?: string;
  acquiredAt?: number;
  buyCommission?: number;
  [key: string]: unknown;
}

/** Collect active tranches from the canonical positions map. */
export function collectOpenPositionTranches<T extends { qty: number; price: number }>(
  positions: Record<string, { tranches?: T[] } | null | undefined>
): T[] {
  return Object.values(positions || {}).flatMap((position) =>
    Array.isArray(position?.tranches) ? position.tranches : []
  );
}

export interface MarginPosition {
  ticker: string;
  shares: number;
  tranches: TradeTranche[];
  commBuy: number;
  marginCharged?: number;
  startDate?: string;
  [key: string]: unknown;
}

interface ClosedTrade {
  id?: string;
  transactionEventId?: string;
  ticker: string;
  date?: number | string;
  shares?: number;
  avgBuyPrice?: number;
  entryPrice?: number;
  sellPrice?: number;
  exitPrice?: number;
  buyDate?: string;
  purchaseDate?: string;
  sellDate?: string;
  exitDate?: string;
  closedAt?: number | string;
  grossProfit?: number;
  commissions?: number;
  feesAndCommissions?: number;
  totalCommissions?: number;
  marginInterest?: number;
  marginFee?: number;
  marginFeeAllocations?: Record<string, number>;
  netProfit?: number;
  netRealizedGain?: number;
  holdingDays?: number;
}

/** Legacy/backup portfolio shape. The live application contract is defined in src/types/portfolio.ts. */
export interface LegacyPortfolioState {
  activeView: string;
  balance: number;
  settings?: { marginRate?: number;[key: string]: unknown };
  realizedMarginCharged: number;
  startDate: string;
  lastRolloverTimestamp: number;
  lastUpdated: number;
  cashCushion: {
    freeCash: number;
    holdings: unknown[];
    [key: string]: unknown;
  };
  closedTrades: ClosedTrade[];
  corporateActionEvents?: PortfolioCorporateActionEvent[];
  marketHistoryCorrections?: MarketHistoryCorrectionEvent[];
  quoteSymbols: Record<string, unknown>;
  positions: Record<string, MarginPosition>;
  [key: string]: unknown;
}

export interface CommissionConfig {
  commPerShare: number;
  commVolumePct: number;
  minCommOrder: number;
}

/** Accepted broker-settings aliases used to build one validated commission contract. */
export interface CommissionRuleSource {
  commPerShare?: number;
  commissionPerShare?: number;
  commVolumePct?: number;
  commissionRatePct?: number;
  minCommOrder?: number;
  commissionMin?: number;
}

export function resolveCommissionConfig(rules: CommissionRuleSource): CommissionConfig {
  return {
    commPerShare: Number(rules.commPerShare ?? rules.commissionPerShare ?? DEFAULT_BROKER_ASSUMPTIONS.commissionPerShare),
    commVolumePct: Number(rules.commVolumePct ?? rules.commissionRatePct ?? DEFAULT_BROKER_ASSUMPTIONS.commissionRatePct),
    minCommOrder: Number(rules.minCommOrder ?? rules.commissionMin ?? DEFAULT_BROKER_ASSUMPTIONS.commissionMin)
  };
}

/** Supported options for deterministic portfolio-level financing calculations. */
export interface MarginInterestOptions {
  dailyRate?: number;
  annualRate?: number;
  annualBorrowRate?: number;
  dayCountBasis?: number;
  marginUtilizationRatio?: number;
  marginRatio?: number;
  utilizationRatio?: number;
  marginDebt?: number;
  totalDebt?: number;
  balance?: number;
  days?: number;
  daysHeld?: number;
  holdingDays?: number;
  now?: Date | string | number;
  rolloverHour?: number;
  rolloverMinute?: number;
  rolloverTimeZone?: string;
}

/** Canonical and legacy tranche fields accepted at the margin-interest boundary. */
export interface MarginInterestTranche {
  qty?: number;
  shares?: number;
  price?: number;
  entryPrice?: number;
  date?: string | number | Date;
  purchaseDate?: string | number | Date;
  entryDate?: string | number | Date;
  days?: number;
  daysHeld?: number;
  holdingDays?: number;
}

/** Legacy single-lot and canonical multi-lot shapes accepted by margin-interest calculations. */
export interface MarginInterestPosition extends MarginInterestOptions, MarginInterestTranche {
  tranches?: MarginInterestTranche[];
}

export interface ClosedTradeResult {
  position: MarginPosition;
  trade: ClosedTrade | null;
  marginFee: number;
}

/** Reject invalid broker fee assumptions instead of silently understating trading costs. */
function validateCommissionConfig(rules: CommissionConfig): void {
  if (!rules || ![rules.commPerShare, rules.commVolumePct, rules.minCommOrder].every(Number.isFinite) ||
      rules.commPerShare < 0 || rules.commVolumePct < 0 || rules.minCommOrder < 0) {
    throw new RangeError('Commission configuration must contain finite, non-negative rates and minimums.');
  }
}

export function calculateCommission(
  shares: number,
  totalVal: number,
  rules: CommissionConfig
): number {
  // A zero/invalid quantity remains a no-op for legacy callers, but a
  // positive transaction with an invalid proceeds value must not look free.
  if (!Number.isFinite(shares) || shares <= 0) return 0;
  if (!Number.isFinite(totalVal) || totalVal < 0) {
    throw new RangeError('Commission transaction value must be finite and non-negative.');
  }
  validateCommissionConfig(rules);
  const { commPerShare, commVolumePct, minCommOrder } = rules;
  return Math.max(minCommOrder, (commPerShare * shares) + (commVolumePct * totalVal));
}

/** Calculate execution commissions independently so each tranche retains its ticket minimum. */
export function calculateTrancheCommissions(
  tranches: Array<{ qty?: number; shares?: number; price: number }>,
  rules: CommissionConfig
): number {
  return tranches.reduce((total, tranche) => {
    const shares = Number(tranche.qty ?? tranche.shares);
    const price = Number(tranche.price);
    if (!Number.isFinite(shares) || shares <= 0 || !Number.isFinite(price) || price <= 0) {
      throw new RangeError('Each commission tranche must have a positive finite quantity and price.');
    }
    return total + calculateCommission(shares, shares * price, rules);
  }, 0);
}

/**
 * Returns Armenia's local date and time parts regardless of the host machine's timezone.
 * Armenia is UTC+04:00 and does not currently observe daylight saving time.
 */
function getBrokerClockParts(date: Date, timeZone = FREEDOM_BROKER_TIME_ZONE) {
  return getZonedDateParts(date, timeZone);
}

/**
 * Calculates overnight rollover cycles between a past purchase date and current time.
 */
export function getAccruedRolloverCycles(purchaseDateStr?: string, now: Date = new Date()): number {
  if (!purchaseDateStr) return 0;

  const parts = purchaseDateStr.split(/[-/]/);
  if (parts.length < 3) return 0;

  const pYear = parseInt(parts[0], 10);
  const pMonth = parseInt(parts[1], 10) - 1;
  const pDay = parseInt(parts[2], 10);

  if (![pYear, pMonth, pDay].every(Number.isFinite) || pMonth < 0 || pMonth > 11 || pDay < 1 || pDay > 31) return 0;

  // Date.UTC normalizes impossible dates (for example, February 31) into the
  // following month. Reject them instead of accruing interest from another date.
  const parsedPurchaseDate = new Date(Date.UTC(pYear, pMonth, pDay));
  if (parsedPurchaseDate.getUTCFullYear() !== pYear || parsedPurchaseDate.getUTCMonth() !== pMonth || parsedPurchaseDate.getUTCDate() !== pDay) return 0;

  const localNow = getBrokerClockParts(now);
  const purchaseDay = parsedPurchaseDate.getTime();
  const currentDay = Date.UTC(localNow.year, localNow.month - 1, localNow.day);
  const diffDays = Math.round((currentDay - purchaseDay) / 86_400_000);
  if (diffDays <= 0) return 0;

  // The cutoff is sourced from the same broker assumptions used by daily accrual.
  const { rolloverHour, rolloverMinute } = DEFAULT_BROKER_ASSUMPTIONS;
  const hasPassedTodayCutoff = localNow.hour > rolloverHour ||
    (localNow.hour === rolloverHour && localNow.minute >= rolloverMinute);
  return hasPassedTodayCutoff ? diffDays : Math.max(0, diffDays - 1);
}

/**
 * Calculates accrued margin interest using daily compounding.
 * Supports numeric principal, tranche arrays, and canonical/legacy position objects.
 */
export function calculateMarginInterest(
  tranchesOrDebt: number | MarginInterestTranche[] | MarginInterestPosition,
  paramsOrDailyRate?: number | MarginInterestOptions,
  maybeDays?: number
): number {
  if (typeof tranchesOrDebt === 'number') {
    const principal = tranchesOrDebt;
    let dailyRate = 0;
    let marginRatio = 1;
    let days = 0;

    if (typeof paramsOrDailyRate === 'number') {
      dailyRate = paramsOrDailyRate;
      days = Number(maybeDays) || 0;
    } else if (paramsOrDailyRate && typeof paramsOrDailyRate === 'object') {
      const opts = paramsOrDailyRate;
      if (typeof opts.dailyRate === 'number') {
        dailyRate = opts.dailyRate;
      } else if (typeof opts.annualRate === 'number') {
        dailyRate = opts.annualRate / (Number(opts.dayCountBasis) || DEFAULT_BROKER_ASSUMPTIONS.dayCountBasis);
      } else if (typeof opts.annualBorrowRate === 'number') {
        dailyRate = opts.annualBorrowRate / (Number(opts.dayCountBasis) || DEFAULT_BROKER_ASSUMPTIONS.dayCountBasis);
      }

      if (typeof opts.marginUtilizationRatio === 'number') {
        marginRatio = opts.marginUtilizationRatio;
      } else if (typeof opts.marginRatio === 'number') {
        marginRatio = opts.marginRatio;
      } else if (typeof opts.utilizationRatio === 'number') {
        marginRatio = opts.utilizationRatio;
      } else if (typeof opts.marginDebt === 'number') {
        const debt = Math.abs(opts.marginDebt);
        if (typeof opts.totalDebt === 'number' && opts.totalDebt > 0) {
          marginRatio = debt / opts.totalDebt;
        } else if (principal > 0) {
          marginRatio = debt / principal;
        }
      }

      days = Number(maybeDays ?? opts.days ?? opts.daysHeld ?? opts.holdingDays) || 0;
    }

    if (!Number.isFinite(principal) || !Number.isFinite(dailyRate) ||
        !Number.isFinite(days) || !Number.isFinite(marginRatio) ||
        principal <= 0 || dailyRate <= 0 || days <= 0 || marginRatio < 0) return 0;
    return principal * marginRatio * (Math.pow(1 + dailyRate, days) - 1);
  }

  let tranches: MarginInterestTranche[] = [];
  const stateObj: MarginInterestPosition = Array.isArray(tranchesOrDebt)
    ? {}
    : tranchesOrDebt as MarginInterestPosition;

  if (Array.isArray(tranchesOrDebt)) {
    tranches = tranchesOrDebt;
  } else if (Array.isArray(stateObj.tranches)) {
    tranches = stateObj.tranches;
    // An initialized but empty tranche array must not hide a valid legacy
    // single-lot position. Only fall back when the object has its own entry
    // price, so we never infer cost basis from a live quote.
    if (
      tranches.length === 0 &&
      (stateObj.shares || stateObj.qty) &&
      (stateObj.price || stateObj.entryPrice)
    ) {
      tranches = [stateObj];
    }
  } else if (stateObj.shares || stateObj.qty) {
    tranches = [stateObj];
  }

  if (tranches.length === 0) return 0;

  // Merge options: parameters passed in 2nd argument take precedence over properties on state object.
  const passedOpts: MarginInterestOptions =
    typeof paramsOrDailyRate === 'object' && paramsOrDailyRate !== null
      ? paramsOrDailyRate
      : {};
  const options: MarginInterestPosition = { ...stateObj, ...passedOpts };

  let dailyRate = 0;
  if (typeof paramsOrDailyRate === 'number') {
    dailyRate = paramsOrDailyRate;
  } else if (typeof options.dailyRate === 'number') {
    dailyRate = options.dailyRate;
  } else if (typeof options.annualRate === 'number') {
    const basis = Number(options.dayCountBasis) || DEFAULT_BROKER_ASSUMPTIONS.dayCountBasis;
    dailyRate = options.annualRate / basis;
  } else if (typeof options.annualBorrowRate === 'number') {
    const basis = Number(options.dayCountBasis) || DEFAULT_BROKER_ASSUMPTIONS.dayCountBasis;
    dailyRate = options.annualBorrowRate / basis;
  }

  if (!Number.isFinite(dailyRate) || dailyRate <= 0) return 0;

  const totalInvested = tranches.reduce((sum, tranche) => {
    const quantity = Number(tranche.qty ?? tranche.shares ?? 0) || 0;
    const price = Number(tranche.price ?? tranche.entryPrice ?? 0) || 0;
    return sum + quantity * price;
  }, 0);

  let marginRatio = 1;
  const ratioCandidate =
    options.marginUtilizationRatio ?? options.marginRatio ?? options.utilizationRatio;

  if (typeof ratioCandidate === 'number') {
    if (!Number.isFinite(ratioCandidate) || ratioCandidate < 0) return 0;
    marginRatio = ratioCandidate;
  } else if (options.marginDebt !== undefined || options.totalDebt !== undefined ||
      (typeof options.balance === 'number' && options.balance < 0)) {
    // marginDebt may be a position's allocated share of portfolio debt. Prefer
    // it over totalDebt so a position-level calculation doesn't charge the
    // entire portfolio debt against every position.
    const debt = Math.abs(Number(options.marginDebt ?? options.totalDebt ?? options.balance) || 0);
    if (totalInvested > 0) {
      marginRatio = debt / totalInvested;
    }
  }

  const explicitDays =
    maybeDays !== undefined
      ? Number(maybeDays)
      : passedOpts.days !== undefined
        ? Number(passedOpts.days)
        : passedOpts.daysHeld !== undefined
          ? Number(passedOpts.daysHeld)
          : passedOpts.holdingDays !== undefined
            ? Number(passedOpts.holdingDays)
            : null;

  const now = options.now instanceof Date
    ? options.now
    : options.now !== undefined
      ? new Date(options.now)
      : new Date();
  if (!Number.isFinite(now.getTime())) return 0;

  let totalInterest = 0;
  const timeZone = options.rolloverTimeZone || DEFAULT_BROKER_ASSUMPTIONS.rolloverTimeZone;
  let localNowParts: ReturnType<typeof getBrokerClockParts> | undefined;
  for (const tranche of tranches) {
    const quantity = Number(tranche.qty ?? tranche.shares ?? 0) || 0;
    const price = Number(tranche.price ?? tranche.entryPrice ?? 0) || 0;
    const trancheCost = quantity * price;
    if (trancheCost <= 0) continue;

    let days = 0;
    if (explicitDays !== null && Number.isFinite(explicitDays)) {
      days = Math.max(0, explicitDays);
    } else if (typeof tranche.days === 'number') {
      days = Math.max(0, tranche.days);
    } else if (typeof tranche.daysHeld === 'number') {
      days = Math.max(0, tranche.daysHeld);
    } else if (typeof tranche.holdingDays === 'number') {
      days = Math.max(0, tranche.holdingDays);
    } else {
      const rawDate = tranche.date ?? tranche.purchaseDate ?? tranche.entryDate;
      let trancheTimestamp: number;
      if (rawDate instanceof Date) {
        trancheTimestamp = rawDate.getTime();
      } else if (typeof rawDate === 'number') {
        trancheTimestamp = rawDate;
      } else {
        trancheTimestamp = resolveTradeDateTimestamp(rawDate, now.getTime());
      }
      if (!Number.isFinite(trancheTimestamp)) trancheTimestamp = now.getTime();

      const localTranche = getBrokerClockParts(new Date(trancheTimestamp), timeZone);
      const localNow = localNowParts ?? (localNowParts = getBrokerClockParts(now, timeZone));
      const trancheDay = Date.UTC(localTranche.year, localTranche.month - 1, localTranche.day);
      const nowDay = Date.UTC(localNow.year, localNow.month - 1, localNow.day);
      const elapsedCalendarDays = Math.max(0, Math.round((nowDay - trancheDay) / 86_400_000));
      const configuredHour = Number(options.rolloverHour);
      const configuredMinute = Number(options.rolloverMinute);
      const rolloverHour = Number.isInteger(configuredHour) && configuredHour >= 0 && configuredHour <= 23
        ? configuredHour
        : DEFAULT_BROKER_ASSUMPTIONS.rolloverHour;
      const rolloverMinute = Number.isInteger(configuredMinute) && configuredMinute >= 0 && configuredMinute <= 59
        ? configuredMinute
        : DEFAULT_BROKER_ASSUMPTIONS.rolloverMinute;
      const localMinutes = localNow.hour * 60 + localNow.minute;
      const cutoffMinutes = rolloverHour * 60 + rolloverMinute;
      days = Math.max(0, elapsedCalendarDays - (localMinutes < cutoffMinutes ? 1 : 0));
    }

    totalInterest += trancheCost * marginRatio * (Math.pow(1 + dailyRate, days) - 1);
  }

  return totalInterest;
}

export function calculateProjectedDebt(principal: number, dailyRate: number, days: number): number {
  const inputs = [principal, dailyRate, days].map(Number);
  if (!inputs.every(Number.isFinite)) return 0;
  const [rawPrincipal, rawRate, rawDays] = inputs;
  const p = Math.abs(rawPrincipal);
  const r = Math.max(0, rawRate);
  const d = Math.max(0, rawDays);
  // The live rollover ledger rounds the debt to cents after each daily
  // rollover. Apply the same rounding per full cycle so projections do not
  // drift from the amount that will actually be charged.
  const fullDays = Math.floor(d);
  const fractionalDay = d - fullDays;
  let projected = p;
  for (let day = 0; day < fullDays; day++) {
    projected = Number((projected * (1 + r)).toFixed(2));
    if (!Number.isFinite(projected)) return 0;
  }
  if (fractionalDay > 0) {
    projected *= Math.pow(1 + r, fractionalDay);
  }
  return Number.isFinite(projected) ? Number(projected.toFixed(2)) : 0;
}

/** Project the signed broker account balance, compounding only negative margin debt. */
export function calculateProjectedAccountBalance(
  signedBalance: number, dailyRate: number, days: number
): number {
  if (![signedBalance, dailyRate, days].every(Number.isFinite)) return 0;
  const balance = Number(signedBalance);
  if (balance < 0) return -calculateProjectedDebt(Math.abs(balance), dailyRate, days);
  return Number(balance.toFixed(2));
}

/** Calculate account cash after selling the selected position and settling margin debt. */
export function calculateProjectedAccountBalanceAfterSale(
  signedBalance: number,
  freeCash: number,
  netSaleProceeds: number,
  dailyRate: number,
  days: number
): number {
  const inputs = [signedBalance, freeCash, netSaleProceeds, dailyRate, days].map(Number);
  if (!inputs.every(Number.isFinite)) return 0;
  const [balance, cash, proceeds, rate, elapsedDays] = inputs;
  return Number((
    calculateProjectedAccountBalance(balance, rate, elapsedDays) + cash + proceeds
  ).toFixed(2));
}

export function calculateAccruedFees(
  totalComms: number,
  marginCharged: number,
  additionalMargin: number
): number {
  const finiteOrZero = (value: number) => Number.isFinite(Number(value)) ? Number(value) : 0;
  const comms = finiteOrZero(totalComms);
  const charged = finiteOrZero(marginCharged);
  const addl = finiteOrZero(additionalMargin);
  const total = comms + charged + addl;
  return Number.isFinite(total) ? Number(total.toFixed(2)) : 0;
}

const MIN_BREAKEVEN_REMAINING_BALANCE_USD = -450;

export interface BreakevenBalanceConstraint {
  signedBalance: number;
  freeCash: number;
  netSaleProceeds: number;
  /** Configurable app planning floor in USD; absent retains the historic −$450 default. */
  minimumRemainingBalanceUsd?: number;
}

export const MAX_POST_SALE_BALANCE_FLOOR_SEARCH_DAYS = 3650;

export type PostSaleBalanceFloorHorizon =
  | { status: 'unavailable' }
  | { status: 'already-below'; currentBalanceUsd: number }
  | { status: 'breach'; currentBalanceUsd: number; breachBalanceUsd: number; days: number }
  | { status: 'not-reached'; currentBalanceUsd: number };

/**
 * Find when a hypothetical sale at target price no longer leaves the configured
 * minimum account balance. This is independent of net-P&L breakeven.
 *
 * The floor is inclusive: a balance equal to the floor is still allowed. The
 * reported day is the first calendar day whose projected post-sale balance is
 * strictly below the floor, using the same daily cent rounding as projected debt.
 */
export function calculatePostSaleBalanceFloorHorizon(
  constraint: BreakevenBalanceConstraint,
  dailyRate: number,
  maxDays = MAX_POST_SALE_BALANCE_FLOOR_SEARCH_DAYS
): PostSaleBalanceFloorHorizon {
  const {
    signedBalance,
    freeCash,
    netSaleProceeds,
    minimumRemainingBalanceUsd = MIN_BREAKEVEN_REMAINING_BALANCE_USD
  } = constraint;

  if (
    ![signedBalance, freeCash, netSaleProceeds, minimumRemainingBalanceUsd, dailyRate, maxDays].every(Number.isFinite) ||
    freeCash < 0 ||
    dailyRate < 0 ||
    !Number.isInteger(maxDays) ||
    maxDays < 0
  ) {
    return { status: 'unavailable' };
  }

  const currentBalanceUsd = calculateProjectedAccountBalanceAfterSale(
    signedBalance,
    freeCash,
    netSaleProceeds,
    dailyRate,
    0
  );
  if (!Number.isFinite(currentBalanceUsd)) return { status: 'unavailable' };
  if (currentBalanceUsd < minimumRemainingBalanceUsd) {
    return { status: 'already-below', currentBalanceUsd };
  }
  if (signedBalance >= 0 || dailyRate === 0 || maxDays === 0) {
    return { status: 'not-reached', currentBalanceUsd };
  }

  let projectedDebt = Math.abs(signedBalance);
  for (let day = 1; day <= maxDays; day++) {
    const nextDebt = Number((projectedDebt * (1 + dailyRate)).toFixed(2));
    if (!Number.isFinite(nextDebt) || nextDebt <= 0) return { status: 'unavailable' };
    if (nextDebt === projectedDebt) break;

    const projectedBalanceUsd = Number((-nextDebt + freeCash + netSaleProceeds).toFixed(2));
    if (!Number.isFinite(projectedBalanceUsd)) return { status: 'unavailable' };
    if (projectedBalanceUsd < minimumRemainingBalanceUsd) {
      return {
        status: 'breach',
        currentBalanceUsd,
        breachBalanceUsd: projectedBalanceUsd,
        days: day
      };
    }
    projectedDebt = nextDebt;
  }

  return { status: 'not-reached', currentBalanceUsd };
}

/** Require the hypothetical post-sale account balance to stay at or above the breakeven floor. */
function meetsBreakevenBalanceFloor(
  constraint: BreakevenBalanceConstraint | undefined,
  dailyRate: number,
  days: number
): boolean {
  if (!constraint) return true;
  const { signedBalance, freeCash, netSaleProceeds } = constraint;
  const minimumRemainingBalanceUsd = constraint.minimumRemainingBalanceUsd ?? MIN_BREAKEVEN_REMAINING_BALANCE_USD;
  if (![signedBalance, freeCash, netSaleProceeds, dailyRate, days, minimumRemainingBalanceUsd].every(Number.isFinite) ||
      freeCash < 0 || dailyRate < 0 || days < 0) return false;
  const remainingBalance = calculateProjectedAccountBalanceAfterSale(
    signedBalance,
    freeCash,
    netSaleProceeds,
    dailyRate,
    days
  );
  return Number.isFinite(remainingBalance) && remainingBalance >= minimumRemainingBalanceUsd;
}

/** Find the first projected breakeven day while applying daily cent rounding once per day. */
export function findProjectionBreakevenDay(
  gross: number,
  totalComms: number,
  marginCharged: number,
  debt: number,
  dailyRate: number,
  maxDays: number,
  balanceConstraint?: BreakevenBalanceConstraint
): number | undefined {
  const principal = Math.abs(debt);
  const todayNet = Number((gross - calculateAccruedFees(totalComms, marginCharged, 0)).toFixed(2));
  if (todayNet <= 0) return meetsBreakevenBalanceFloor(balanceConstraint, dailyRate, 0) ? 0 : undefined;
  if (debt <= 0 || dailyRate <= 0) return undefined;

  let projectedDebt = principal;
  for (let day = 1; day <= maxDays; day++) {
    projectedDebt = Number((projectedDebt * (1 + dailyRate)).toFixed(2));
    if (!Number.isFinite(projectedDebt)) return undefined;
    const projectedFees = calculateAccruedFees(
      totalComms,
      marginCharged,
      projectedDebt - principal
    );
    if (Number((gross - projectedFees).toFixed(2)) <= 0) {
      return meetsBreakevenBalanceFloor(balanceConstraint, dailyRate, day) ? day : undefined;
    }
  }
  return undefined;
}

export function calculateBreakevenDays(
  netTargetProfit: number,
  totalDebt: number,
  dailyRate: number,
  balanceConstraint?: BreakevenBalanceConstraint
): number | null {
  if (![netTargetProfit, totalDebt, dailyRate].every(Number.isFinite)) return null;
  if (netTargetProfit <= 0 || totalDebt === 0) {
    return meetsBreakevenBalanceFloor(balanceConstraint, dailyRate, 0) ? 0 : null;
  }
  if (totalDebt < 0 || dailyRate < 0) return null;
  // Positive interest coverage is impossible without a positive daily rate.
  if (dailyRate === 0) return null;

  // Search the same cent-rounded daily ledger used by projected debt. A closed
  // form logarithm can be off by a day because each rollover rounds to cents.
  const principal = Number(totalDebt.toFixed(2));
  let projected = principal;
  for (let day = 1; day <= 1_000_000; day++) {
    const next = Number((projected * (1 + dailyRate)).toFixed(2));
    if (!Number.isFinite(next) || next <= 0) return null;
    const remainingNet = Number((netTargetProfit - (next - principal)).toFixed(2));
    // Both target net and same-day post-sale balance must satisfy the breakeven rule.
    if (remainingNet <= 0) {
      return meetsBreakevenBalanceFloor(balanceConstraint, dailyRate, day) ? day : null;
    }
    // Cent rounding can make very small balances stationary indefinitely.
    if (next === projected) return null;
    projected = next;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function validateOptionalPortfolioAmount(
  record: Record<string, unknown>,
  field: string,
  label: string,
  nonNegative = false,
  source: 'state' | 'backup' = 'state'
): void {
  if (!Object.hasOwn(record, field) || record[field] === undefined) return;
  const raw = record[field];
  const invalidType = (typeof raw !== 'number' && typeof raw !== 'string') ||
    (typeof raw === 'string' && raw.trim() === '');
  const parsed = invalidType ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed) || (nonNegative && parsed < 0)) {
    throw new Error(
      `Invalid ${label} in portfolio ${source}: expected a finite ${nonNegative ? 'non-negative ' : ''}number.`
    );
  }
}

function optionalFiniteNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function optionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function optionalDateValue(value: unknown): number | string | undefined {
  if (typeof value === 'string') return value.trim() ? value : undefined;
  return optionalFiniteNumber(value);
}

function normalizeOptionalClosedTradeNumber(
  record: Record<string, unknown>,
  field: string,
  strict = false
): number | undefined {
  if (!Object.hasOwn(record, field) || record[field] === undefined ||
      record[field] === null || record[field] === '') return undefined;
  const raw = record[field];
  if ((typeof raw !== 'number' && typeof raw !== 'string') ||
      (typeof raw === 'string' && !raw.trim())) {
    if (strict) throw new Error(`Invalid closed trade ${field}: expected a finite number.`);
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    if (strict) throw new Error(`Invalid closed trade ${field}: expected a finite number.`);
    return undefined;
  }
  return value;
}

function normalizeOptionalClosedTradeMarginAllocations(
  record: Record<string, unknown>,
  strict = false
): Record<string, number> | undefined {
  if (!Object.hasOwn(record, 'marginFeeAllocations') ||
      record.marginFeeAllocations === undefined || record.marginFeeAllocations === null) return undefined;
  if (!isRecord(record.marginFeeAllocations)) {
    if (strict) throw new Error('Invalid closed trade marginFeeAllocations: expected an object.');
    return undefined;
  }
  const result: Record<string, number> = {};
  for (const [id, rawAmount] of Object.entries(record.marginFeeAllocations)) {
    if (!id.trim()) {
      if (strict) throw new Error('Invalid closed trade marginFeeAllocations: allocation IDs must be non-empty.');
      return undefined;
    }
    const amount = normalizeOptionalClosedTradeNumber(
      { 'marginFeeAllocations amount': rawAmount },
      'marginFeeAllocations amount',
      strict
    );
    if (amount === undefined) {
      if (strict) throw new Error('Invalid closed trade marginFeeAllocations: each amount must be finite.');
      return undefined;
    }
    result[id] = amount;
  }
  return result;
}

function normalizeOptionalClosedTradeDate(
  record: Record<string, unknown>,
  strict = false
): number | string | undefined {
  if (!Object.hasOwn(record, 'date') || record.date === undefined ||
      record.date === null || record.date === '') return undefined;
  const value = record.date;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Date.parse(value))) return value;
  if (strict) throw new Error('Invalid closed trade date: expected a finite timestamp or valid date string.');
  return undefined;
}

/** Resolve legacy/canonical tranche aliases into the quantity and price used by portfolio calculations. */
export function normalizePortfolioTranche(tranche: Record<string, unknown>): TradeTranche {
  const firstPositive = (...values: unknown[]): number => {
    for (const value of values) {
      if (value === null || value === undefined || value === '' || typeof value === 'boolean') continue;
      const numeric = Number(value);
      if (Number.isFinite(numeric) && numeric > 0) return numeric;
    }
    return 0;
  };
  const date = [tranche.date, tranche.purchaseDate, tranche.entryDate]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0);

  return {
    ...tranche,
    qty: firstPositive(tranche.qty, tranche.shares, tranche.quantity),
    price: firstPositive(tranche.price, tranche.entryPrice, tranche.averagePrice),
    ...(date ? { date } : {})
  } as TradeTranche;
}

export function createBlankState(now = Date.now()): LegacyPortfolioState {
  return {
    activeView: 'COMBINED',
    balance: 0,
    realizedMarginCharged: 0,
    startDate: new Date(now).toISOString().split('T')[0],
    lastRolloverTimestamp: now,
    lastUpdated: now,
    cashCushion: {
      freeCash: 0,
      holdings: []
    },
    closedTrades: [],
    quoteSymbols: {},
    positions: {},
    activeTrancheGuestAssignments: {},
    activeTrancheGuestAssignmentDetails: {},
    guestTrancheLedger: [],
    corporateActionEvents: [],
    marketHistoryCorrections: []
  };
}

export function normalizePortfolioState(candidate: unknown, now = Date.now()): LegacyPortfolioState {
  if (!isRecord(candidate)) throw new Error('Portfolio state must be an object.');
  validateOptionalPortfolioAmount(candidate, 'balance', 'balance');
  if (Object.hasOwn(candidate, 'cashCushion') && candidate.cashCushion !== undefined && !isRecord(candidate.cashCushion)) {
    throw new Error('Invalid cash cushion in portfolio state: expected an object.');
  }
  if (isRecord(candidate.cashCushion)) {
    validateOptionalPortfolioAmount(candidate.cashCushion, 'freeCash', 'free cash', true);
  }

  // Never let imported or legacy state inject runtime credentials. These are
  // managed separately from portfolio data and must not survive normalization.
  const {
    marginBalance: _legacyMarginBalance,
    gatewaySecret: _gatewaySecret,
    ...candidateState
  } = candidate;

  const blankState = createBlankState(now);
  if (Object.hasOwn(candidate, 'corporateActionEvents') &&
      !isPortfolioCorporateActionEventList(candidate.corporateActionEvents)) {
    throw new Error('Portfolio corporate-action history is malformed.');
  }
  if (Object.hasOwn(candidate, 'marketHistoryCorrections') &&
      !isMarketHistoryCorrectionEventList(candidate.marketHistoryCorrections)) {
    throw new Error('Portfolio history-correction journal is malformed.');
  }
  const sourceCashCushion = isRecord(candidate.cashCushion) ? candidate.cashCushion : {};
  const hasCanonicalPositions = Object.prototype.hasOwnProperty.call(candidate, 'positions');
  const positions: Record<string, unknown> = isRecord(candidate.positions) ? candidate.positions : {};
  // Explicitly importing a legacy-only backup is a user-requested replacement,
  // so migrate its old holdings schema only when no canonical positions field exists.
  if (!hasCanonicalPositions && Array.isArray(candidate.holdings)) {
    candidate.holdings.filter(isRecord).forEach((holding) => {
      const ticker = String(holding.ticker || '').trim().toUpperCase();
      if (!ticker || Object.prototype.hasOwnProperty.call(positions, ticker)) return;

      const tranches = (Array.isArray(holding.tranches) ? holding.tranches : [])
        .filter(isRecord)
        .map(normalizePortfolioTranche)
        .filter((tranche) => tranche.qty > 0 && tranche.price > 0);
      const shares = tranches.reduce((total, tranche) => total + tranche.qty, 0);
      if (shares <= 0) return;

      const costBasis = tranches.reduce((total, tranche) => total + tranche.qty * tranche.price, 0);
      const averagePrice = costBasis / shares;
      const startDate = tranches.map((tranche) => tranche.date).filter(Boolean).sort()[0];
      positions[ticker] = {
        ticker,
        shares,
        currentPrice: finiteNumber(holding.currentPrice, averagePrice),
        pt: finiteNumber(holding.analystTarget, Number((averagePrice * 1.1).toFixed(2))),
        commBuy: finiteNumber(holding.commBuy, 0),
        startDate,
        tranches
      };
    });
  }
  const normalizedPositions: Record<string, MarginPosition> = {};

  Object.entries(positions).forEach(([ticker, position]) => {
    if (!isRecord(position)) return;
    const tranches = Array.isArray(position.tranches)
      ? position.tranches.filter(isRecord).map(normalizePortfolioTranche)
      : [];
    // Define the property explicitly: imported JSON can contain a ticker key
    // named "__proto__", and assignment to that key on a plain object changes
    // its prototype instead of preserving the position as an enumerable entry.
    Object.defineProperty(normalizedPositions, ticker, {
      configurable: true,
      enumerable: true,
      writable: true,
      value: {
        ...position,
        ticker: typeof position.ticker === 'string' ? position.ticker : ticker,
        shares: finiteNumber(position.shares, 0),
        tranches,
        commBuy: finiteNumber(position.commBuy, 0),
        marginCharged: finiteNumber(position.marginCharged, 0)
      }
    });
  });

  const sourceTimestamp = Number(candidate.lastRolloverTimestamp);
  const closedTrades: ClosedTrade[] = Array.isArray(candidate.closedTrades)
    ? candidate.closedTrades.filter(isRecord).map((trade) => {
      const normalized: ClosedTrade = {
        ticker: typeof trade.ticker === 'string' ? trade.ticker : ''
      };
      const date = normalizeOptionalClosedTradeDate(trade);
      const shares = normalizeOptionalClosedTradeNumber(trade, 'shares');
      const holdingDays = normalizeOptionalClosedTradeNumber(trade, 'holdingDays');
      const feesAndCommissions = normalizeOptionalClosedTradeNumber(trade, 'feesAndCommissions');
      const netProfit = normalizeOptionalClosedTradeNumber(trade, 'netProfit');
      if (date !== undefined) normalized.date = date;
      if (shares !== undefined) normalized.shares = shares;
      if (holdingDays !== undefined) normalized.holdingDays = holdingDays;
      if (feesAndCommissions !== undefined) normalized.feesAndCommissions = feesAndCommissions;
      if (netProfit !== undefined) normalized.netProfit = netProfit;
      const id = optionalNonEmptyString(trade.id);
      const transactionEventId = optionalNonEmptyString(trade.transactionEventId);
      if (id) normalized.id = id;
      if (transactionEventId) normalized.transactionEventId = transactionEventId;
      for (const field of ['buyDate', 'purchaseDate', 'sellDate', 'exitDate'] as const) {
        const value = optionalNonEmptyString(trade[field]);
        if (value) normalized[field] = value;
      }
      const closedAt = optionalDateValue(trade.closedAt);
      if (closedAt !== undefined) normalized.closedAt = closedAt;
      for (const field of [
        'avgBuyPrice', 'entryPrice', 'sellPrice', 'exitPrice', 'grossProfit',
        'commissions', 'totalCommissions', 'marginInterest', 'marginFee', 'netRealizedGain'
      ] as const) {
        const value = normalizeOptionalClosedTradeNumber(trade, field);
        if (value !== undefined) normalized[field] = value;
      }
      const marginFeeAllocations = normalizeOptionalClosedTradeMarginAllocations(trade);
      if (marginFeeAllocations !== undefined) normalized.marginFeeAllocations = marginFeeAllocations;
      return normalized;
    })
    : [];
  return {
    ...blankState,
    ...candidateState,
    activeView: typeof candidate.activeView === 'string' ? candidate.activeView : blankState.activeView,
    balance: finiteNumber(candidate.balance, blankState.balance),
    realizedMarginCharged: finiteNumber(candidate.realizedMarginCharged, blankState.realizedMarginCharged),
    lastUpdated: finiteNumber(candidate.lastUpdated, blankState.lastUpdated),
    cashCushion: {
      ...blankState.cashCushion,
      ...sourceCashCushion,
      freeCash: finiteNumber(sourceCashCushion.freeCash, 0),
      holdings: Array.isArray(sourceCashCushion.holdings) ? sourceCashCushion.holdings : []
    },
    closedTrades,
    positions: normalizedPositions,
    corporateActionEvents: Array.isArray(candidate.corporateActionEvents)
      ? candidate.corporateActionEvents
      : [],
    marketHistoryCorrections: Array.isArray(candidate.marketHistoryCorrections)
      ? candidate.marketHistoryCorrections
      : [],
    quoteSymbols: isRecord(candidate.quoteSymbols) ? candidate.quoteSymbols : {},
    lastRolloverTimestamp: Number.isFinite(sourceTimestamp) && sourceTimestamp > 0 ? sourceTimestamp : now,
    startDate: typeof candidate.startDate === 'string' && candidate.startDate
      ? candidate.startDate
      : blankState.startDate,
    portfolioSettings: normalizePortfolioSettings(candidate.portfolioSettings)
  };
}

/**
 * Creates a backup snapshot without mutating the live application state.
 * Secrets and legacy derived fields must never be included in exported backups.
 */
export function createPortfolioBackupSnapshot<T extends object>(state: T): Partial<T> {
  const snapshot = { ...state } as Record<string, unknown>;
  delete snapshot.gatewaySecret;
  delete snapshot.apiKeys;
  delete snapshot.marginBalance;
  return snapshot as Partial<T>;
}

export function normalizePortfolioBackup(candidate: unknown, now = Date.now()): LegacyPortfolioState {
  if (!isRecord(candidate)) throw new Error('Portfolio backup must be an object.');
  let candidateRecord: Record<string, unknown> = candidate;
  if (candidateRecord.format === 'portfolio-terminal-backup') {
    if (candidateRecord.schemaVersion !== 1) {
      throw new Error('Unsupported portfolio backup schema version.');
    }
    if (typeof candidateRecord.exportedAt !== 'string' || !Number.isFinite(Date.parse(candidateRecord.exportedAt))) {
      throw new Error('Invalid portfolio backup export timestamp.');
    }
    if (!isRecord(candidateRecord.snapshot)) {
      throw new Error('Invalid portfolio backup envelope snapshot.');
    }
    candidateRecord = candidateRecord.snapshot as Record<string, unknown>;
  }
  const recognizedFields = ['positions', 'holdings', 'balance', 'cashCushion', 'closedTrades', 'activeView', 'startDate', 'transactionEvents', 'corporateActionEvents', 'marketHistoryCorrections', 'portfolioSettings'];
  if (!recognizedFields.some(field => Object.hasOwn(candidateRecord, field))) {
    throw new Error('File does not contain a recognized portfolio backup.');
  }

  // Validate top-level container shapes before normalization. A present but
  // malformed canonical positions field suppresses legacy holdings migration;
  // silently turning it into {} would make an import appear successful while
  // discarding the user's positions.
  if (Object.hasOwn(candidateRecord, 'positions') && !isRecord(candidateRecord.positions)) {
    throw new Error('Invalid positions in portfolio backup: expected an object keyed by ticker.');
  }
  if (Object.hasOwn(candidateRecord, 'holdings') && !Array.isArray(candidateRecord.holdings)) {
    throw new Error('Invalid holdings in portfolio backup: expected an array.');
  }
  if (Object.hasOwn(candidateRecord, 'cashCushion') && !isRecord(candidateRecord.cashCushion)) {
    throw new Error('Invalid cashCushion in portfolio backup: expected an object.');
  }
  validateOptionalPortfolioAmount(candidateRecord, 'balance', 'balance', false, 'backup');
  if (isRecord(candidateRecord.cashCushion)) {
    validateOptionalPortfolioAmount(candidateRecord.cashCushion, 'freeCash', 'free cash', true, 'backup');
  }
  if (Object.hasOwn(candidateRecord, 'closedTrades')) {
    if (!Array.isArray(candidateRecord.closedTrades)) {
      throw new Error('Invalid closedTrades in portfolio backup: expected an array.');
    }
    if (!candidateRecord.closedTrades.every(isRecord)) {
      throw new Error('Invalid closedTrades in portfolio backup: each history row must be an object.');
    }
    for (const [index, trade] of candidateRecord.closedTrades.entries()) {
      try {
        normalizeOptionalClosedTradeDate(trade, true);
        normalizeOptionalClosedTradeMarginAllocations(trade, true);
        for (const field of [
          'shares', 'holdingDays', 'feesAndCommissions', 'netProfit',
          'avgBuyPrice', 'entryPrice', 'sellPrice', 'exitPrice', 'grossProfit',
          'commissions', 'totalCommissions', 'marginInterest', 'marginFee', 'netRealizedGain'
        ]) {
          normalizeOptionalClosedTradeNumber(trade, field, true);
        }
        if (Object.hasOwn(trade, 'closedAt') && trade.closedAt !== null &&
            trade.closedAt !== undefined && trade.closedAt !== '') {
          const closedAt = optionalDateValue(trade.closedAt);
          if (closedAt === undefined ||
              (typeof closedAt === 'string' && !Number.isFinite(Date.parse(closedAt)))) {
            throw new Error('Invalid closedAt: expected a finite timestamp or valid date string.');
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'invalid field';
        throw new Error(`Invalid closedTrades row ${index + 1} in portfolio backup: ${message}`);
      }
    }
  }

  if (Object.hasOwn(candidateRecord, 'transactionEvents') && !isPortfolioTransactionEventList(candidateRecord.transactionEvents)) {
    throw new Error('Invalid transactionEvents in portfolio backup: expected a valid versioned transaction event array.');
  }
  if (Object.hasOwn(candidateRecord, 'corporateActionEvents') &&
      !isPortfolioCorporateActionEventList(candidateRecord.corporateActionEvents)) {
    throw new Error('Invalid corporateActionEvents in portfolio backup: expected a valid sourced action-event array.');
  }
  if (Object.hasOwn(candidateRecord, 'marketHistoryCorrections') &&
      !isMarketHistoryCorrectionEventList(candidateRecord.marketHistoryCorrections)) {
    throw new Error('Invalid marketHistoryCorrections in portfolio backup: expected a valid before/after correction array.');
  }

  // Backups are user-supplied data. Do not silently coerce invalid financial
  // quantities to zero or accept negative shares/prices, which can corrupt
  // position valuation and realized-trade calculations after import.
  const validateNonNegativeField = (
    record: Record<string, unknown>,
    field: string,
    label: string,
    strictlyPositive = false
  ) => {
    if (!Object.hasOwn(record, field)) return;
    const rawValue = record[field];
    if (
      rawValue === null ||
      typeof rawValue === 'boolean' ||
      (typeof rawValue !== 'number' && typeof rawValue !== 'string') ||
      (typeof rawValue === 'string' && !rawValue.trim())
    ) {
      throw new Error(`Invalid ${label} in portfolio backup: expected a ${strictlyPositive ? 'positive' : 'non-negative'} finite number.`);
    }
    const value = Number(rawValue);
    if (!Number.isFinite(value) || (strictlyPositive ? value <= 0 : value < 0)) {
      throw new Error(`Invalid ${label} in portfolio backup: expected a ${strictlyPositive ? 'positive' : 'non-negative'} finite number.`);
    }
  };

  if (isRecord(candidateRecord.positions)) {
    for (const [ticker, rawPosition] of Object.entries(candidateRecord.positions)) {
      if (!isRecord(rawPosition)) {
        throw new Error(`Invalid position "${ticker}" in portfolio backup.`);
      }
      for (const field of ['shares', 'currentPrice', 'pt', 'commBuy', 'marginCharged'] as const) {
        validateNonNegativeField(rawPosition, field, `${ticker} ${field}`);
      }
      if (Array.isArray(rawPosition.tranches)) {
        let trancheShares = 0;
        rawPosition.tranches.forEach((rawTranche, index) => {
          if (!isRecord(rawTranche)) {
            throw new Error(`Invalid tranche ${index + 1} for ${ticker} in portfolio backup.`);
          }
          // Validate the same legacy aliases that normalizePortfolioTranche
          // accepts. A missing canonical qty must not turn the total into NaN,
          // because NaN would make the share-total comparison fail open.
          const trancheQuantity = rawTranche.qty ?? rawTranche.shares ?? rawTranche.quantity;
          const tranchePrice = rawTranche.price ?? rawTranche.entryPrice ?? rawTranche.averagePrice;
          validateNonNegativeField({ value: trancheQuantity }, 'value', `${ticker} tranche quantity`, true);
          validateNonNegativeField({ value: tranchePrice }, 'value', `${ticker} tranche price`, true);
          validateNonNegativeField(rawTranche, 'buyCommission', `${ticker} tranche commission`);
          trancheShares += Number(trancheQuantity);
        });

        // Canonical positions use both the aggregate share count and FIFO lots.
        // If both are present, they must describe the same quantity; otherwise
        // a sale can invent fallback lots or silently scale down imported lots.
        if (rawPosition.tranches.length > 0 && Object.hasOwn(rawPosition, 'shares')) {
          const shares = Number(rawPosition.shares);
          const tolerance = Math.max(1e-8, Math.abs(shares) * 1e-8);
          if (Math.abs(trancheShares - shares) > tolerance) {
            throw new Error(
              `Invalid ${ticker} position in portfolio backup: share count (${shares}) does not match tranche total (${trancheShares}).`
            );
          }
        }
      }
    }
  }

  const backupState = { ...candidateRecord };
  // Provider API keys belong to this browser profile, not to an imported portfolio.
  delete backupState.apiKeys;
  delete backupState.gatewaySecret;
  delete backupState.marginBalance;
  return normalizePortfolioState(backupState, now);
}

export function resolveSaleQuantity(availableShares: number, requestedShares: number | null): number {
  if (!Number.isFinite(availableShares) || availableShares <= 0) {
    throw new Error('Position has no valid shares to sell.');
  }
  if (requestedShares === null) return availableShares;
  if (!Number.isFinite(requestedShares) || requestedShares <= 0) {
    throw new Error('Sell quantity must be greater than zero.');
  }
  if (requestedShares - availableShares > 1e-8) {
    throw new Error(`Cannot sell ${requestedShares} shares; only ${availableShares} are available.`);
  }
  return Math.min(availableShares, requestedShares);
}

const newYorkTradeDateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

function getNewYorkTradeDateParts(timestamp: number): {
  year: number;
  month: number;
  day: number;
  key: string;
} | null {
  if (!Number.isFinite(timestamp)) return null;
  const values = new Map(
    newYorkTradeDateFormatter.formatToParts(new Date(timestamp))
      .map(part => [part.type, part.value])
  );
  const year = Number(values.get('year'));
  const month = Number(values.get('month'));
  const day = Number(values.get('day'));
  if (![year, month, day].every(Number.isInteger) || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  return {
    year,
    month,
    day,
    key: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  };
}

function resolveUtcNoonTradeDateTimestamp(year: number, month: number, day: number): number | undefined {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day) ||
      month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const timestamp = Date.UTC(year, month - 1, day, 12);
  const parsedDate = new Date(timestamp);
  return parsedDate.getUTCFullYear() === year &&
    parsedDate.getUTCMonth() === month - 1 &&
    parsedDate.getUTCDate() === day
    ? timestamp
    : undefined;
}

export function resolveTradeDateTimestamp(value: unknown, fallbackTimestamp = Date.now()): number {
  if (typeof value !== 'string' || !value.trim()) return fallbackTimestamp;
  const normalizedValue = value.trim();
  const isoDate = normalizedValue.match(/^(\\d{4})-(\\d{2})-(\\d{2})$/);
  if (isoDate) {
    const timestamp = resolveUtcNoonTradeDateTimestamp(
      Number(isoDate[1]),
      Number(isoDate[2]),
      Number(isoDate[3])
    );
    return timestamp ?? fallbackTimestamp;
  }

  const shortDate = normalizedValue.match(/^(\\d{1,2})\\s+([a-z]{3,})(?:\\s+(\\d{4}))?$/i);
  if (shortDate) {
    const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const month = monthNames.indexOf(shortDate[2].slice(0, 3).toLowerCase()) + 1;
    const day = Number(shortDate[1]);
    const fallbackDate = getNewYorkTradeDateParts(fallbackTimestamp);
    let year = shortDate[3] ? Number(shortDate[3]) : fallbackDate?.year;
    if (!Number.isInteger(year) || month < 1) return fallbackTimestamp;

    let timestamp = resolveUtcNoonTradeDateTimestamp(year as number, month, day);
    if (timestamp === undefined) return fallbackTimestamp;

    // An omitted year means the latest occurrence on or before the New York
    // market date, not a comparison against the current instant or host timezone.
    if (!shortDate[3] && fallbackDate) {
      const candidateKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (candidateKey > fallbackDate.key) {
        year = (year as number) - 1;
        timestamp = resolveUtcNoonTradeDateTimestamp(year, month, day);
      }
    }
    return timestamp ?? fallbackTimestamp;
  }

  const parsed = Date.parse(normalizedValue);
  return Number.isFinite(parsed) ? parsed : fallbackTimestamp;
}
function resolveTrancheAcquiredAt(tranche: TradeTranche, fallbackDate: string | undefined, now: number): number {
  const acquiredAt = Number(tranche.acquiredAt);
  if (Number.isFinite(acquiredAt) && acquiredAt > 0) return acquiredAt;
  return resolveTradeDateTimestamp(tranche.date || fallbackDate, now);
}

export function realizeClosedTrade(
  position: MarginPosition,
  ticker: string,
  shares: number,
  sellPrice: number,
  sellCommission: number,
  closedAt: number
): ClosedTradeResult {
  if (!Number.isFinite(position.shares) || position.shares <= 0 ||
      !Number.isFinite(shares) || shares <= 0 || shares - position.shares > 1e-8) {
    throw new Error('Closed share quantity must be positive and no greater than the open position.');
  }
  if (!Number.isFinite(sellPrice) || sellPrice <= 0) {
    throw new Error('Sale price must be a finite positive number.');
  }
  if (!Number.isFinite(sellCommission) || sellCommission < 0) {
    throw new Error('Sale commission must be a finite non-negative number.');
  }
  if (!Number.isFinite(closedAt)) {
    throw new Error('Close timestamp must be finite.');
  }

  const originalShares = Number(position.shares);
  const rawCommission = Number(position.commBuy);
  const validatedCostBasis = validateSaleCostBasisTranches(
    position.tranches,
    originalShares,
    rawCommission,
    ticker
  );
  const normalizedCommission = validatedCostBasis.aggregateBuyCommission;
  const lots = validatedCostBasis.tranches.map((tranche) => ({
    ...tranche,
    buyCommission: tranche.buyCommission ?? 0
  })) as TradeTranche[];
  const rawMarginCharged = position.marginCharged === undefined ? 0 : Number(position.marginCharged);
  if (!Number.isFinite(rawMarginCharged) || rawMarginCharged < 0) {
    throw new Error('Position financing charges must be finite and non-negative.');
  }

  const lotBuyCommissions = lots.reduce((total, tranche) => total + Math.max(0, Number(tranche.buyCommission) || 0), 0);
  const unassignedBuyCommission = Math.max(0, normalizedCommission - lotBuyCommissions);
  const closedLots: { qty: number; cost: number; buyCommission: number; acquiredAt: number }[] = [];
  let remainingToClose = shares;

  lots.forEach(tranche => {
    if (remainingToClose <= 0) return;
    const closedQty = Math.min(tranche.qty, remainingToClose);
    if (closedQty <= 0) return;

    const trancheCommission = Math.max(0, Number(tranche.buyCommission) || 0);
    const legacyCommissionShare = originalShares > 0 ? (unassignedBuyCommission / originalShares) * closedQty : 0;
    closedLots.push({
      qty: closedQty,
      cost: closedQty * tranche.price,
      buyCommission: (trancheCommission * (closedQty / tranche.qty)) + legacyCommissionShare,
      acquiredAt: resolveTrancheAcquiredAt(tranche, position.startDate, closedAt)
    });
    tranche.buyCommission = Math.max(0, trancheCommission * (1 - (closedQty / tranche.qty)));
    tranche.qty -= closedQty;
    remainingToClose -= closedQty;
  });

  const closedShares = shares - remainingToClose;
  const remainingLots = lots.filter(tranche => tranche.qty > 1e-8);
  const costBasis = closedLots.reduce((total, lot) => total + lot.cost, 0);
  const buyCommission = closedLots.reduce((total, lot) => total + lot.buyCommission, 0);
  const durationWeightedMs = closedLots.reduce(
    (total, lot) => total + (Math.max(0, closedAt - lot.acquiredAt) * lot.qty),
    0
  );
  const holdingDays = closedShares > 0
    ? Math.floor(durationWeightedMs / closedShares / 86400000)
    : 0;
  const marginFee = originalShares > 0
    ? rawMarginCharged * (closedShares / originalShares)
    : 0;
  const feesAndCommissions = buyCommission + sellCommission + marginFee;
  const trade = closedShares > 0
    ? {
      ticker,
      date: closedAt,
      shares: closedShares,
      holdingDays,
      feesAndCommissions,
      netProfit: (closedShares * sellPrice) - costBasis - feesAndCommissions
    }
    : null;

  return {
    position: {
      ...position,
      shares: Math.max(0, originalShares - closedShares),
      tranches: remainingLots,
      commBuy: Math.max(0, normalizedCommission - buyCommission),
      marginCharged: Math.max(0, rawMarginCharged - marginFee)
    },
    trade,
    marginFee
  };
}

export interface RolloverState {
  balance: number;
  lastRolloverTimestamp?: number;
  brokerAssumptions?: {
    annualRate?: number | string;
    annualBorrowRate?: number | string;
    dayCountBasis?: number | string;
    rolloverHour?: number;
    rolloverMinute?: number;
  };
  settings?: {
    marginRate?: number | string;
  };
}

export function processRollovers(state: RolloverState | null | undefined): boolean {
  if (!state || typeof state !== 'object') return false;

  if (!state.lastRolloverTimestamp) {
    state.lastRolloverTimestamp = Date.now();
    return false;
  }

  const rules = state.brokerAssumptions || {};
  const normalizedRules = normalizeBrokerAssumptions(rules);
  const configuredRate = Number(
    rules.annualRate ?? rules.annualBorrowRate ?? state.settings?.marginRate ?? normalizedRules.annualBorrowRate
  );
  // Corrupted cloud/imported settings must never turn debt into Infinity.
  // Match the supported broker-settings range; invalid rates accrue no interest.
  const annualRate = Number.isFinite(configuredRate) && configuredRate >= 0 && configuredRate <= 1
    ? configuredRate
    : 0;
  const configuredDayCount = normalizedRules.dayCountBasis;
  const dayCountBasis = [360, 365].includes(configuredDayCount)
    ? configuredDayCount
    : DEFAULT_BROKER_ASSUMPTIONS.dayCountBasis;
  const dailyRate = annualRate / dayCountBasis;
  const configuredHour = normalizedRules.rolloverHour;
  const configuredMinute = normalizedRules.rolloverMinute;
  const rolloverHour = typeof configuredHour === 'number' &&
    Number.isInteger(configuredHour) && configuredHour >= 0 && configuredHour <= 23
    ? configuredHour
    : DEFAULT_BROKER_ASSUMPTIONS.rolloverHour;
  const rolloverMinute = typeof configuredMinute === 'number' &&
    Number.isInteger(configuredMinute) && configuredMinute >= 0 && configuredMinute <= 59
    ? configuredMinute
    : DEFAULT_BROKER_ASSUMPTIONS.rolloverMinute;
  const timeZone = normalizedRules.rolloverTimeZone;
  const now = new Date();
  const lastTimestamp = Number(state.lastRolloverTimestamp);
  const lastDate = new Date(lastTimestamp);
  if (!Number.isFinite(lastTimestamp) || lastTimestamp <= 0 || !Number.isFinite(lastDate.getTime())) {
    state.lastRolloverTimestamp = now.getTime();
    return false;
  }

  const lastParts = getBrokerClockParts(lastDate, timeZone);
  let nextDate = { year: lastParts.year, month: lastParts.month, day: lastParts.day };
  let boundary = getRolloverTimestampForLocalDate(
    nextDate.year, nextDate.month, nextDate.day, rolloverHour, rolloverMinute, timeZone
  );

  // If the stored timestamp is at or after today's cutoff, start with tomorrow's local date.
  if (boundary <= lastTimestamp) {
    nextDate = shiftCalendarDate(nextDate.year, nextDate.month, nextDate.day, 1);
    boundary = getRolloverTimestampForLocalDate(
      nextDate.year, nextDate.month, nextDate.day, rolloverHour, rolloverMinute, timeZone
    );
  }

  let rolloversApplied = 0;
  let totalDeducted = 0;
  let lastProcessedBoundary = lastTimestamp;

  while (boundary <= now.getTime()) {
    if (state.balance < 0 && dailyRate > 0) {
      const before = Math.abs(Number(state.balance) || 0);
      const after = Number((before * (1 + dailyRate)).toFixed(2));
      state.balance = -after;
      totalDeducted += after - before;
    }
    rolloversApplied++;
    lastProcessedBoundary = boundary;
    nextDate = shiftCalendarDate(nextDate.year, nextDate.month, nextDate.day, 1);
    boundary = getRolloverTimestampForLocalDate(
      nextDate.year, nextDate.month, nextDate.day, rolloverHour, rolloverMinute, timeZone
    );
  }

  if (rolloversApplied > 0) {
    // Persist the actual last cutoff, not the time of this sync, so later
    // pulls cannot skip or double-count a rollover.
    state.lastRolloverTimestamp = lastProcessedBoundary;
    console.info('[System]: Missed scheduled margin rollovers processed.');
    return true;
  }
  return false;
}