import { formatUSD } from '../../../utils/formatters';
import { getAppLanguage, translateText } from '../../../services/i18n';
import type { QuoteDetails, CashStockHolding, ActiveBrokerTranche } from '../../../types/portfolio';
import type { GuestCashHolding, GuestHoldingValuation } from '../../../domain/guestPortfolio';
import type { CashHoldingDisplayMetrics } from '../domain/cashCushionModel';
import type { SentimentDirection } from '../../quotes/sentiment';

export interface GuestAnalystTarget {
  status: 'loading' | 'available' | 'stale' | 'unavailable';
  targetPrice?: number;
  analystCount?: number;
}

interface GuestStockRelatedTranche {
  id: string;
  purchasedAt: number | null;
  assignedShares: number;
  averagePrice: number | null;
}

export interface GuestStockCardViewModel {
  holding: GuestCashHolding;
  valuation: GuestHoldingValuation;
  relatedTranches: GuestStockRelatedTranche[];
  analystTarget: GuestAnalystTarget;
  upside?: number;
}

export type CashHoldingLike = CashStockHolding | GuestCashHolding;

interface CashHoldingRelatedTranche {
  tranche: ActiveBrokerTranche;
  cashShares: number;
  marginShares: number;
}

export type CashHoldingTableRenderRow =
  | { type: 'group'; key: string; label: string }
  | {
      type: 'holding';
      key: string;
      holding: CashHoldingLike;
      metrics: CashHoldingDisplayMetrics;
      dailyPnl: number | null;
      hasDailyPnl: boolean;
      hasTotalPnl: boolean;
      analystTarget?: GuestAnalystTarget;
      hasAnalystTarget: boolean;
      relatedTranches: CashHoldingRelatedTranche[];
      quoteMeta: string;
      direction: SentimentDirection;
      badgeText: string;
      hasAveragePrice: boolean;
      hasMarketComparison: boolean;
    };

/** Display-only quote movement/range text shared by cash-holding presentations. */
export function renderDailyQuoteSubtext(details?: QuoteDetails | null) {
  if (!details || typeof details !== 'object') return null;

  const hasChange = Number.isFinite(details.change) && Number.isFinite(details.changePercent);
  const hasRange = Number.isFinite(details.high) && Number.isFinite(details.low);
  if (!hasChange && !hasRange) return null;

  const parts: string[] = [];
  let colorClass = 'text-slate-400';

  if (hasChange && details.change !== undefined && details.changePercent !== undefined) {
    const sign = details.change >= 0 ? '+' : '−';
    parts.push(`${sign}${formatUSD(Math.abs(details.change))}`);
    colorClass = details.change > 0
      ? 'text-emerald-400'
      : details.change < 0
        ? 'text-rose-400'
        : 'text-slate-400';
  }

  if (hasRange) {
    parts.push(
      `${translateText('High', getAppLanguage())} ${formatUSD(details.high)} / ${translateText('Low', getAppLanguage())}`
    );
  }

  return (
    <span class={`mt-0.5 block text-[10px] font-normal tabular-nums ${colorClass}`}>
      {translateText('Day:', getAppLanguage())} {parts.join(' · ')}
    </span>
  );
}
