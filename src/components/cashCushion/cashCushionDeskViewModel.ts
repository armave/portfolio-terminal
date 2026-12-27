import { getActiveTrancheType, normalizeActiveTrancheMix } from '../../domain/freedomPortfolio';
import { getAssignableActiveTrancheCashQuantity } from '../../domain/activeTrancheGuestAssignment';
import { formatQuoteMetadata } from '../../utils/formatters';
import { sentimentLabel, type SentimentDirection } from '../../features/quotes/sentiment';
import { getCashHoldingDisplayMetrics } from '../../features/cashCushion';
import type {
  ActiveBrokerTranche,
  ActiveTrancheMix,
  ActiveTrancheType
} from '../../types/portfolio';
import type {
  CashHoldingLike,
  CashHoldingTableRenderRow,
  GuestAnalystTarget
} from '../../features/cashCushion';

type VisibleCashHoldingRow =
  | { type: 'group'; key: string; label: string }
  | { type: 'holding'; key: string; holding: CashHoldingLike };

interface BuildCashCushionHoldingTableRowsInput {
  visibleDisplayTableRows: VisibleCashHoldingRow[];
  stocksTotal: number;
  unpricedHoldingCount: number;
  guestAnalystTargets: Record<string, GuestAnalystTarget>;
  activeTranches: ActiveBrokerTranche[];
  activeTrancheTypes: Record<string, ActiveTrancheType>;
  activeTrancheMixes: Record<string, ActiveTrancheMix>;
  defaultActiveTrancheType?: 'cash' | 'margin';
  refreshIntervalMs: number;
}

/** Build display-only metrics for the currently visible cash-holding rows. */
export function buildCashCushionHoldingTableRows(
  input: BuildCashCushionHoldingTableRowsInput
): CashHoldingTableRenderRow[] {
  const {
    visibleDisplayTableRows,
    stocksTotal,
    unpricedHoldingCount,
    guestAnalystTargets,
    activeTranches,
    activeTrancheTypes,
    activeTrancheMixes,
    defaultActiveTrancheType,
    refreshIntervalMs
  } = input;

  return visibleDisplayTableRows.map((row): CashHoldingTableRenderRow => {
    if (row.type === 'group') return row;
    const holding = row.holding;
    const metrics = getCashHoldingDisplayMetrics(holding, stocksTotal, unpricedHoldingCount);
    const dailyChange = holding.quoteDetails?.change;
    const dailyPnl = holding.quoteDetails?.currency === 'USD' &&
      typeof dailyChange === 'number' && Number.isFinite(dailyChange)
      ? dailyChange * metrics.shares
      : null;
    const hasDailyPnl = dailyPnl !== null && Number.isFinite(dailyPnl);
    const hasTotalPnl = metrics.unrealizedPnl !== null;
    const analystTarget = guestAnalystTargets[holding.ticker.trim().toUpperCase()];
    const hasAnalystTarget = analystTarget?.status === 'available' &&
      typeof analystTarget.targetPrice === 'number' && Number.isFinite(analystTarget.targetPrice) &&
      analystTarget.targetPrice > 0;
    const relatedTranches = activeTranches
      .filter((tranche) => tranche.ticker.trim().toUpperCase() === holding.ticker.trim().toUpperCase())
      .map((tranche) => {
        const type = getActiveTrancheType(activeTrancheTypes, tranche.id, tranche.ticker, defaultActiveTrancheType);
        const mix = normalizeActiveTrancheMix(tranche.quantity, activeTrancheMixes[tranche.id] || activeTrancheMixes[tranche.ticker]);
        const cashShares = getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
        return { tranche, cashShares, marginShares: Math.max(0, tranche.quantity - cashShares) };
      });
    const quoteMeta = formatQuoteMetadata(holding, refreshIntervalMs);
    const hasChange = typeof holding.quoteDetails?.change === 'number' && Number.isFinite(holding.quoteDetails.change);
    const hasChangePercent = typeof holding.quoteDetails?.changePercent === 'number' && Number.isFinite(holding.quoteDetails?.changePercent);
    const direction: SentimentDirection = hasChange
      ? holding.quoteDetails!.change! > 0
        ? 'bullish'
        : holding.quoteDetails!.change! < 0
          ? 'bearish'
          : 'neutral'
      : 'unknown';
    const badgeText = hasChange && hasChangePercent
      ? `${holding.quoteDetails!.changePercent!.toFixed(2)}%`
      : sentimentLabel(direction);
    return {
      ...row, metrics, dailyPnl, hasDailyPnl, hasTotalPnl, analystTarget, hasAnalystTarget,
      relatedTranches, quoteMeta, direction, badgeText,
      hasAveragePrice: metrics.averagePrice !== null,
      hasMarketComparison: metrics.unrealizedPnl !== null && metrics.unrealizedPnlPercent !== null
    };
  });
}

/** Human-readable explanation for a broker position-integrity issue code. */
export function getCashCushionPositionIntegrityMessage(code: string): string {
  const messages: Record<string, string> = {
    negative_quantity_sign_unverified: 'Broker reported a negative position quantity; its long/short sign convention is unverified.',
    short_position_side_unverified: 'Broker position side indicates a short position; short valuation is not yet supported.',
    unrecognized_position_side: 'Broker position side is not recognized; the position was not applied.',
    short_execution_unsupported: 'A sell-short execution was detected; short positions are not yet supported.',
    short_cover_unsupported: 'A buy-to-cover execution was detected; short positions are not yet supported.',
    unmatched_sell_quantity: 'A sell execution exceeds the known long purchase history; short or incomplete history cannot be distinguished.',
    unknown_execution_side: 'An execution has an unknown side; its position effect cannot be safely classified.',
    invalid_execution: 'A broker execution has no verifiable instrument identifier.',
    invalid_broker_position: 'A broker position has invalid quantity or instrument details.'
  };
  return messages[code] || 'Some broker position data could not be classified safely.';
}
