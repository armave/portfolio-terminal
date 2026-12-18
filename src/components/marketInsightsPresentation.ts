import type { YahooDeepStockData } from '../services/yahooDeepDataContracts';
import type { MarketEventsResult } from '../services/marketEvents';
import type { MarketHistoryResult, MarketPricePoint } from '../services/marketDataContracts';
import { applyMarketHistoryCorrectionsToResult } from '../services/marketHistoryCorrections';

export interface MarketInsightsFundamentalsViewModel {
  trailingPe: string;
  forwardPe: string;
  pegRatio: string | number;
  shortPercentOfFloat: string | number;
  profitMargin: string | number;
  returnOnEquity: string | number;
  priceToBook: string | number;
  totalDebt: string;
}

/** Prepare display strings without changing provider values or zero/missing semantics. */
export function createMarketInsightsFundamentalsViewModel(data: YahooDeepStockData): MarketInsightsFundamentalsViewModel {
  const valuation = data.valuation || {};
  const financialHealth = data.financialHealth || {};
  return {
    trailingPe: valuation.peTrailing ? Number(valuation.peTrailing).toFixed(2) : '—',
    forwardPe: valuation.peForward ? Number(valuation.peForward).toFixed(2) : '—',
    pegRatio: valuation.pegRatio ?? '—',
    shortPercentOfFloat: valuation.shortPercentOfFloat ?? '—',
    profitMargin: financialHealth.profitMargin ?? '—',
    returnOnEquity: financialHealth.returnOnEquity ?? '—',
    priceToBook: valuation.priceToBook ?? '—',
    totalDebt: financialHealth.totalDebt ? '$' + (financialHealth.totalDebt / 1e9).toFixed(2) + 'B' : '—'
  };
}

export interface MarketInsightsAnalystActionViewModel {
  firm: string | null;
  grade: string;
  action: string | null;
}

export interface MarketInsightsAnalystsViewModel {
  mean: string;
  high: string;
  low: string;
  consensus: string;
  recentActions: MarketInsightsAnalystActionViewModel[];
}

/** Prepare the same four most-recent actions and grade text used by the original tab. */
export function createMarketInsightsAnalystsViewModel(data: YahooDeepStockData): MarketInsightsAnalystsViewModel {
  const targets = data.analystTargets || {};
  const actions = data.upgradesDowngrades || [];
  return {
    mean: targets.mean ? Number(targets.mean).toFixed(2) : '—',
    high: targets.high ? Number(targets.high).toFixed(2) : '—',
    low: targets.low ? Number(targets.low).toFixed(2) : '—',
    consensus: targets.consensusRecommendation || '—',
    recentActions: actions.slice(0, 4).map(action => {
      let grade = '';
      if (action.fromGrade === action.toGrade) grade = action.toGrade ?? '';
      else if (action.fromGrade) grade = action.fromGrade + ' ➝ ' + (action.toGrade ?? '');
      else grade = action.toGrade ?? '';
      return { firm: action.firm, grade, action: action.action };
    })
  };
}

export interface MarketInsightsHistoryCorrectionDraft {
  timestamp: number;
  previous: MarketPricePoint;
  correctedPrice: string;
  reason: string;
}

export type MarketInsightsHistoryCorrectionApplication =
  ReturnType<typeof applyMarketHistoryCorrectionsToResult>;

export interface MarketInsightsCalendarViewModel {
  calendar: YahooDeepStockData['calendar'];
  earningsHistory: YahooDeepStockData['earningsHistory'];
  currentEvents: MarketEventsResult | null;
  eventsLoading: boolean;
  currentEventsError: string | null;
  currentHistory: MarketHistoryResult | null;
  historySymbol: string;
  historyCorrectionApplication: MarketInsightsHistoryCorrectionApplication | null;
  historyLoading: boolean;
  historyError: string | null;
  upcomingEarnings: MarketEventsResult['earnings'];
  upcomingDividends: MarketEventsResult['dividends'];
  corporateActions: MarketEventsResult['corporateActions'];
  recordedCorporateActionIds: ReadonlySet<string>;
  nextEarningsDate: string;
  latestHistory: MarketPricePoint[];
}
