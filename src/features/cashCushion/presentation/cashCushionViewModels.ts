import type { ActiveBrokerTranche, ActiveTrancheMix, ActiveTrancheType, CashStockHolding, PositionRecord } from '../../../types/portfolio';
import type { FreedomExecutedTradeLike } from '../../../domain/freedomPortfolio';
import { getActiveTrancheType, getActiveTranchesFromTrades, normalizeActiveTrancheMix } from '../../../domain/freedomPortfolio';
import { getAssignableActiveTrancheCashQuantity } from '../../../domain/activeTrancheGuestAssignment';
import { getActiveTrancheMarketPrice } from '../domain/cashCushionModel';
import { getGuestHoldingValuation, type GuestCashHolding } from '../../../domain/guestPortfolio';
import { calculateTargetUpsidePercent } from '../../quotes/sentiment';
import type { GuestAnalystTarget, GuestStockCardViewModel } from './cashCushionPresentation';

export const EMPTY_TRANCHE_MIXES: Record<string, ActiveTrancheMix> = {};
export const EMPTY_TRANCHE_TYPES: Record<string, ActiveTrancheType> = {};
export const EMPTY_GUEST_ASSIGNMENTS: Record<string, string> = {};

export function deriveCashCushionActiveTranches(input: {
  guestUserId?: string;
  guestTranches?: ActiveBrokerTranche[];
  executedTrades: FreedomExecutedTradeLike[];
  brokerAccountInfo: Parameters<typeof getActiveTranchesFromTrades>[1];
  activeTrancheGuestAssignments?: Record<string, string>;
  activeTrancheTypes?: Record<string, ActiveTrancheType>;
  activeTrancheMixes?: Record<string, ActiveTrancheMix>;
  cashHoldings: CashStockHolding[];
  positions: Record<string, PositionRecord>;
}) {
  const source = input.guestUserId
    ? input.guestTranches || []
    : getActiveTranchesFromTrades(input.executedTrades, input.brokerAccountInfo);
  const guestAssignments = input.guestUserId
    ? Object.fromEntries(source.map(tranche => [tranche.id, input.guestUserId as string]))
    : input.activeTrancheGuestAssignments || EMPTY_GUEST_ASSIGNMENTS;
  const types = input.guestUserId
    ? Object.fromEntries(source.map(tranche => [tranche.id, 'cash' as ActiveTrancheType]))
    : input.activeTrancheTypes || EMPTY_TRANCHE_TYPES;
  const mixes = input.guestUserId
    ? EMPTY_TRANCHE_MIXES
    : input.activeTrancheMixes || EMPTY_TRANCHE_MIXES;
  const tranches = source.map(tranche => {
    const latestPrice = getActiveTrancheMarketPrice(tranche, input.cashHoldings, input.positions);
    if (latestPrice === null || latestPrice === tranche.marketPrice) return tranche;
    return { ...tranche, marketPrice: latestPrice, marketValue: latestPrice * tranche.quantity };
  });
  return { source, guestAssignments, types, mixes, tranches };
}

export function deriveGuestAnalystTickerKey(holdings: ReadonlyArray<Pick<GuestCashHolding, 'ticker'>>): string {
  return [...new Set(holdings.map(holding => holding.ticker.trim().toUpperCase()))].sort().join('|');
}

export function buildGuestStockCardViewModels(input: {
  holdings: GuestCashHolding[];
  activeTranches: ActiveBrokerTranche[];
  guestAssignments: Record<string, string>;
  trancheTypes: Record<string, ActiveTrancheType>;
  trancheMixes: Record<string, ActiveTrancheMix>;
  guestUserId: string;
  analystTargets: Record<string, GuestAnalystTarget>;
}): GuestStockCardViewModel[] {
  return input.holdings.map(holding => {
    const valuation = getGuestHoldingValuation(holding);
    const relatedTranches = input.activeTranches
      .filter(tranche => input.guestAssignments[tranche.id] === input.guestUserId && tranche.ticker.toUpperCase() === holding.ticker)
      .map(tranche => {
        const trancheType = input.trancheTypes[tranche.id] || input.trancheTypes[holding.ticker] || 'cash';
        const mix = normalizeActiveTrancheMix(
          tranche.quantity,
          input.trancheMixes[tranche.id] || input.trancheMixes[holding.ticker]
        );
        const assignedShares = getAssignableActiveTrancheCashQuantity(trancheType, tranche.quantity, mix);
        return { ...tranche, trancheType, mix, assignedShares };
      })
      .filter(tranche => tranche.assignedShares > 0)
      .sort((a, b) => (b.purchasedAt ?? 0) - (a.purchasedAt ?? 0))
      .map(tranche => ({
        id: tranche.id,
        purchasedAt: tranche.purchasedAt,
        assignedShares: tranche.assignedShares,
        averagePrice: tranche.averagePrice
      }));
    const analystTarget = input.analystTargets[holding.ticker] || { status: 'loading' as const };
    const upside = (analystTarget.status === 'available' || analystTarget.status === 'stale') && analystTarget.targetPrice
      ? calculateTargetUpsidePercent(analystTarget.targetPrice, valuation.currentPrice ?? Number.NaN)
      : undefined;
    return { holding, valuation, relatedTranches, analystTarget, upside };
  });
}

export function summarizeCashCushionFundingMix(input: {
  activeTranches: ActiveBrokerTranche[];
  trancheTypes: Record<string, ActiveTrancheType>;
  trancheMixes: Record<string, ActiveTrancheMix>;
  defaultTrancheType?: 'cash' | 'margin';
}): { cashPercent: number; marginPercent: number } | null {
  let cashMarketValue = 0;
  let marginMarketValue = 0;
  let hasUnpricedActiveTranche = false;
  input.activeTranches.forEach(tranche => {
    if (!Number.isFinite(tranche.quantity) || tranche.quantity < 0) {
      hasUnpricedActiveTranche = true;
      return;
    }
    if (tranche.quantity === 0) return;
    if (
      tranche.marketValue === null || !Number.isFinite(tranche.marketValue) ||
      tranche.marketValue <= 0
    ) {
      hasUnpricedActiveTranche = true;
      return;
    }
    const type = getActiveTrancheType(
      input.trancheTypes,
      tranche.id,
      tranche.ticker,
      input.defaultTrancheType
    );
    const mix = normalizeActiveTrancheMix(
      tranche.quantity,
      input.trancheMixes[tranche.id] || input.trancheMixes[tranche.ticker]
    );
    const cashShares = getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
    const marginShares = Math.max(0, tranche.quantity - cashShares);
    cashMarketValue += tranche.marketValue * cashShares / tranche.quantity;
    marginMarketValue += tranche.marketValue * marginShares / tranche.quantity;
  });
  const totalMarketValue = cashMarketValue + marginMarketValue;
  return !hasUnpricedActiveTranche && Number.isFinite(totalMarketValue) &&
    totalMarketValue > 0 && cashMarketValue > 0 && marginMarketValue > 0
    ? {
      cashPercent: cashMarketValue / totalMarketValue * 100,
      marginPercent: marginMarketValue / totalMarketValue * 100
    }
    : null;
}
