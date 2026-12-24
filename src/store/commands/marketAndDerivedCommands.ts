import type { PortfolioState } from '../../types/portfolio';
import {
  applyPortfolioLiveQuote,
  type PortfolioLiveQuoteInput,
  type PortfolioLiveQuoteResult
} from '../portfolioLiveQuoteMutation';
import { reducePositionStatePatch, type PositionStatePatchPayload } from './positionCommands';

type BrokerSnapshotPatch = Partial<Pick<
  PortfolioState,
  | 'brokerAccountInfo'
  | 'brokerExecutedTrades'
  | 'cashStocks'
  | 'guestPortfolioSnapshot'
  | 'guestTrancheLedger'
  | 'brokerNetAssetsHistory'
  | 'performanceValuations'
  | 'portfolioEquity'
  | 'portfolioEquityUpdatedAt'
>>;

const POSITION_STATE_KEYS = new Set<keyof PortfolioState>([
  'positions',
  'holdings',
  'tranches',
  'startDate'
]);

const MARKET_AND_DERIVED_KEYS = new Set<keyof PortfolioState>([
  'brokerAccountInfo',
  'brokerExecutedTrades',
  'cashStocks',
  'guestPortfolioSnapshot',
  'guestTrancheLedger',
  'brokerNetAssetsHistory',
  'performanceValuations',
  'portfolioEquity',
  'portfolioEquityUpdatedAt'
]);

/** Merge broker-owned observations and market-derived projections immutably. */
export function reduceBrokerSnapshotMerge(
  state: PortfolioState,
  patch: BrokerSnapshotPatch
): PortfolioState {
  return { ...state, ...patch };
}

/**
 * Apply a public store snapshot patch while routing broker/market observations
 * through their dedicated boundary. This preserves the existing shallow-merge
 * semantics used by setState and its broker snapshot consumers.
 */
export function reducePortfolioSnapshotPatch(
  state: PortfolioState,
  patch: Partial<PortfolioState>
): PortfolioState {
  const positionPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => POSITION_STATE_KEYS.has(key as keyof PortfolioState))
  ) as PositionStatePatchPayload;
  const generalPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) =>
      !POSITION_STATE_KEYS.has(key as keyof PortfolioState) &&
      !MARKET_AND_DERIVED_KEYS.has(key as keyof PortfolioState)
    )
  ) as Partial<PortfolioState>;
  const marketPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => MARKET_AND_DERIVED_KEYS.has(key as keyof PortfolioState))
  ) as BrokerSnapshotPatch;
  const withPositions = reducePositionStatePatch(state, positionPatch);
  return reduceBrokerSnapshotMerge({ ...withPositions, ...generalPatch }, marketPatch);
}

export type DerivedCachePatch = Partial<Pick<
  PortfolioState,
  'brokerNetAssetsHistory' | 'performanceValuations' | 'portfolioEquity' | 'portfolioEquityUpdatedAt'
>>;

/** Update cache-only valuation/history fields without normalizing other state. */
export function reduceDerivedCacheUpdate(
  state: PortfolioState,
  patch: DerivedCachePatch
): PortfolioState {
  return { ...state, ...patch };
}

export interface LiveQuoteCommandPayload {
  ticker: string;
  quote: PortfolioLiveQuoteInput;
  receivedAt: number;
}

/** Pure live-quote command result; publication and persistence stay in PortfolioStore. */
export function prepareLiveQuoteCommand(
  state: PortfolioState,
  payload: LiveQuoteCommandPayload
): PortfolioLiveQuoteResult {
  return applyPortfolioLiveQuote(state, payload.ticker, payload.quote, payload.receivedAt);
}

/** State-only reducer facade for consumers that do not need acceptance metadata. */
export function reduceLiveQuoteCommand(
  state: PortfolioState,
  payload: LiveQuoteCommandPayload
): PortfolioState {
  return prepareLiveQuoteCommand(state, payload).state;
}
