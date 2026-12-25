import type { AuthUser, GuestPortfolioPublication } from './api';
import { getAssignableActiveTrancheCashQuantity } from '../domain/activeTrancheGuestAssignment';
import { calculateBrokerExecutionMetrics, normalizeExecutionTicker } from '../domain/brokerExecutionMetrics';
import { buildClosedTradeGuestLedgerUpserts, resolveClosedTradeOperationDate } from '../domain/closedTradeGuestAssignments';
import type { ClosedTradeGuestLedgerUpsert } from '../domain/closedTradeGuestAssignments';
import { attributeClosedTradeExecutions } from '../domain/closedTradeAttribution';
import { normalizeActiveTrancheMix } from '../domain/freedomPortfolio';
import { createLegacyGuestTrancheAssignmentId } from '../domain/guestTrancheAssignmentIds';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import type {
  ActiveBrokerTranche,
  ActiveTrancheGuestAssignmentDetail,
  ActiveTrancheType,
  ClosedTrade,
  ClosedTradeAllocation,
  GuestTrancheLedgerRecord,
  PortfolioState
} from '../types/portfolio';

export interface LegacyGuestAssignmentNormalization {
  assignmentDetails: Record<string, ActiveTrancheGuestAssignmentDetail>;
  migrated: boolean;
}

/** Backfill durable IDs for legacy active cash assignments without inventing purchase dates. */
export function normalizeLegacyActiveTrancheGuestAssignments(
  current: Pick<
    PortfolioState,
    | 'activeTrancheGuestAssignments'
    | 'activeTrancheGuestAssignmentDetails'
    | 'activeTrancheTypes'
    | 'activeTrancheMixes'
  >,
  activeTranches: readonly ActiveBrokerTranche[],
  updatedAt: number
): LegacyGuestAssignmentNormalization {
  const assignments = current.activeTrancheGuestAssignments || {};
  const assignmentDetails: Record<string, ActiveTrancheGuestAssignmentDetail> = {
    ...(current.activeTrancheGuestAssignmentDetails || {})
  };
  let migratedLegacyAssignments = false;

  // Backfill IDs for still-open assignments created before the durable ledger.
  // The actual assignment date is unknown, so use the first successful backfill
  // time rather than mislabeling the purchase date as the assignment date.
  // Closed historical quantities are not reconstructed because the old state
  // never stored enough information to do so reliably.
  for (const tranche of activeTranches) {
    const guestId = assignments[tranche.id];
    if (!guestId) continue;
    // Existing guest links represent legacy/explicit cash-backed allocations.
    const type = current.activeTrancheTypes?.[tranche.id] ||
      current.activeTrancheTypes?.[tranche.ticker] || 'cash';
    const mix = normalizeActiveTrancheMix(
      tranche.quantity,
      current.activeTrancheMixes?.[tranche.id] || current.activeTrancheMixes?.[tranche.ticker]
    );
    const assignedQuantity = getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
    if (!Number.isFinite(assignedQuantity) || assignedQuantity <= 0) continue;
    const existing = assignmentDetails[tranche.id];
    if (existing?.guestId === guestId && existing.assignmentId) continue;
    assignmentDetails[tranche.id] = {
      assignmentId: createLegacyGuestTrancheAssignmentId(guestId, tranche.id),
      guestId,
      assignedAt: updatedAt,
      assignedQuantity
    };
    migratedLegacyAssignments = true;
  }

  return { assignmentDetails, migrated: migratedLegacyAssignments };
}

export function buildClosedTradeGuestLedgerUpsertsForState(
  current: Pick<
    PortfolioState,
    | 'closedTrades'
    | 'closedTradeAllocations'
    | 'brokerExecutedTrades'
    | 'activeTrancheTypes'
    | 'activeTrancheMixes'
    | 'activeTrancheGuestAssignments'
    | 'activeTrancheGuestAssignmentDetails'
  >,
  updatedAt: number
): ClosedTradeGuestLedgerUpsert[] {
    const appTradeSources = (current.closedTrades || []).map((trade: ClosedTrade, index: number) => {
      const rawTicker = String(trade?.ticker || '').trim();
      const ticker = rawTicker.toUpperCase().replace(/\.US$/i, '');
      const fallback = String(trade?.closedAt ?? trade?.exitDate ?? trade?.date ?? index);
      const shares = Math.abs(Number(trade?.shares) || 0);
      const averagePriceValue = Number(trade?.avgBuyPrice ?? trade?.entryPrice);
      const sellPriceValue = Number(trade?.sellPrice ?? trade?.exitPrice);
      const directSaleValueRaw = trade?.sellValue ?? trade?.exitValue ?? trade?.proceeds;
      const directSaleValue = directSaleValueRaw === null || directSaleValueRaw === undefined || directSaleValueRaw === ''
        ? NaN : Number(directSaleValueRaw);
      const saleValue = Number.isFinite(directSaleValue) && directSaleValue > 0
        ? directSaleValue
        : Number.isFinite(sellPriceValue) && sellPriceValue > 0 && shares > 0
          ? sellPriceValue * shares : null;
      const grossProfit = trade?.grossProfit == null ? NaN : Number(trade.grossProfit);
      const commissions = Number(trade?.commissions ?? trade?.feesAndCommissions ?? trade?.totalCommissions);
      const marginInterest = Number(trade?.marginInterest);
      const storedNetProfit = trade?.netProfit ?? trade?.netRealizedGain;
      const derivedNetProfit = Number.isFinite(grossProfit) && Number.isFinite(commissions)
        ? grossProfit - commissions - (Number.isFinite(marginInterest) ? marginInterest : 0)
        : NaN;
      const netProfit = storedNetProfit != null && Number.isFinite(Number(storedNetProfit))
        ? Number(storedNetProfit) : Number.isFinite(derivedNetProfit) ? derivedNetProfit : null;
      return {
        allocationKey: 'app:' + String(trade?.id || `${rawTicker || 'trade'}:${fallback}`),
        ticker,
        name: String(trade?.name || ticker),
        quantity: shares,
        averagePrice: Number.isFinite(averagePriceValue) && averagePriceValue > 0 ? averagePriceValue : null,
        purchasedAt: trade?.buyDate ?? trade?.purchaseDate ?? null,
        // Keep the exact precedence used by ClosedHistoryDesk: exitDate,
        // sellDate, closedAt, then date. Never use the guest assignment time.
        operationAt: resolveClosedTradeOperationDate(trade),
        value: saleValue,
        netProfit
      };
    });

    const brokerExecutions = current.brokerExecutedTrades || [];
    // Match ClosedHistoryDesk's sell-only fallback index when a broker row
    // has no execution ID; using the all-executions index would break override
    // lookup whenever buy executions are interleaved.
    const brokerSellExecutions = brokerExecutions.filter((trade) =>
      ['sell', 's', 'sale', 'sold', '2'].includes(String(trade?.side ?? '').toLowerCase())
    );
    const brokerAttributions = attributeClosedTradeExecutions(brokerExecutions, {
      trancheTypes: current.activeTrancheTypes,
      trancheMixes: current.activeTrancheMixes,
      guestAssignments: current.activeTrancheGuestAssignments,
      guestAssignmentDetails: current.activeTrancheGuestAssignmentDetails
    });
    const brokerTradeMetrics = calculateBrokerExecutionMetrics(brokerExecutions);
    const brokerSaleRows = brokerSellExecutions
      .map((trade: FreedomExecutedTrade, index: number) => {
        const legacyTrade = trade as unknown as Record<string, unknown>;
        const legacyDate = typeof legacyTrade.date === 'string' || typeof legacyTrade.date === 'number'
          ? legacyTrade.date
          : null;
        const ticker = normalizeExecutionTicker(trade?.ticker);
        const quantity = Math.abs(Number(trade?.quantity ?? legacyTrade.shares ?? 0));
        if (!ticker || !Number.isFinite(quantity) || quantity <= 0) return null;

        const attribution = brokerAttributions.get(trade);
        const rawGuestMetrics = attribution?.guestMetrics || {};
        const metrics = brokerTradeMetrics.get(trade);
        const commissionCurrency = String(trade?.commissionCurrency ?? trade?.currency ?? '').trim().toUpperCase();
        const commissionCurrencyIsUsd = commissionCurrency === '' || commissionCurrency === 'USD';
        const rawSellCommission = !commissionCurrencyIsUsd ||
          legacyTrade.commission === null || legacyTrade.commission === undefined || legacyTrade.commission === ''
          ? NaN : Math.abs(Number(legacyTrade.commission));
        const sellCommission = Number.isFinite(rawSellCommission) ? rawSellCommission : null;
        const buyCommission = metrics?.buyCommission ?? null;
        const commissionsComplete = sellCommission !== null && buyCommission !== null;
        const commissions = Number(((sellCommission ?? 0) + (buyCommission ?? 0)).toFixed(2));
        const allocatedMarginFee = Object.values((trade?.marginFeeAllocations || {}) as Record<string, number>)
          .reduce((sum, amount) => sum + (Number(amount) || 0), 0);
        const marginFee = Number((trade?.marginFeeAllocations && typeof trade.marginFeeAllocations === 'object')
          ? allocatedMarginFee : trade?.marginFee ?? 0) || 0;
        const fees = Number(Math.abs(marginFee).toFixed(2));
        const totalFees = Number((commissions + fees).toFixed(2));
        const netProfit = trade?.profit == null || !commissionsComplete
          ? null : Number((Number(trade.profit) - totalFees).toFixed(2));
        const rawTime = Date.parse(String(trade?.executedAt ?? legacyDate ?? ''));
        const tradeCurrency = String(trade?.currency ?? '').trim().toUpperCase();
        const currencyIsUsd = tradeCurrency === '' || tradeCurrency === 'USD';
        const directTradeValue = Number(trade?.tradeValue);
        const sellPrice = Math.abs(Number(trade?.price ?? legacyTrade.executionPrice ?? 0));
        const saleValue = !currencyIsUsd ? null
          : Number.isFinite(directTradeValue) && directTradeValue > 0
            ? directTradeValue
            : sellPrice > 0 ? sellPrice * quantity : null;
        // Allocate each execution's proceeds and net result to the guest shares
        // actually matched to that execution before same-ticker sells are grouped.
        const guestMetrics = Object.fromEntries(Object.entries(rawGuestMetrics).map(([guestId, metric]) => {
          const shareRatio = quantity > 0 ? Math.min(1, metric.quantity / quantity) : 0;
          return [guestId, {
            ...metric,
            value: saleValue === null ? null : saleValue * shareRatio,
            netProfit: netProfit === null ? null : netProfit * shareRatio
          }];
        }));
        return {
          allocationKey: 'broker:' + String(trade?.id ?? ('tradenet-' + index)),
          ticker,
          name: String(legacyTrade.name || ticker),
          quantity,
          averagePrice: attribution?.averagePrice ?? null,
          purchasedAt: attribution?.purchasedAt ?? null,
          operationAt: Number.isFinite(rawTime) ? rawTime : trade?.executedAt ?? legacyDate,
          value: saleValue,
          netProfit,
          guestMetrics,
          time: Number.isFinite(rawTime) ? rawTime : null
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((a, b) => (a.time ?? 0) - (b.time ?? 0));

    // Closed History groups adjacent same-ticker sells within one hour. Mirror
    // that row identity and aggregate values so the LOTS ledger matches the
    // exact displayed and editable trade row.
    const brokerSellSources: Array<{
      allocationKey: string;
      ticker: string;
      name: string;
      quantity: number;
      averagePrice: number | null;
      purchasedAt: number | null;
      operationAt: number | string | null;
      value: number | null;
      netProfit: number | null;
      guestMetrics: Record<string, {
        quantity: number;
        averagePrice: number | null;
        purchasedAt: number | null;
        assignedAt: number | null;
        value: number | null;
        netProfit: number | null;
      }>;
      time: number | null;
    }> = [];
    for (const row of brokerSaleRows) {
      const previous = brokerSellSources[brokerSellSources.length - 1];
      if (previous && row.ticker === previous.ticker &&
          row.time !== null && previous.time !== null &&
          row.time - previous.time <= 60 * 60 * 1000) {
        const previousQuantity = previous.quantity;
        const totalQuantity = previousQuantity + row.quantity;
        previous.averagePrice = previous.averagePrice !== null && row.averagePrice !== null && totalQuantity > 0
          ? (previous.averagePrice * previousQuantity + row.averagePrice * row.quantity) / totalQuantity
          : null;
        previous.purchasedAt = previous.purchasedAt !== null && row.purchasedAt !== null
          ? Math.min(previous.purchasedAt, row.purchasedAt) : null;
        previous.netProfit = previous.netProfit !== null && row.netProfit !== null
          ? Number((previous.netProfit + row.netProfit).toFixed(2)) : null;
        previous.value = previous.value !== null && row.value !== null
          ? previous.value + row.value : null;
        previous.operationAt = row.operationAt;
        for (const [guestId, metric] of Object.entries(row.guestMetrics)) {
          const existing = previous.guestMetrics[guestId];
          if (!existing) {
            previous.guestMetrics[guestId] = metric;
          } else {
            const guestQuantity = existing.quantity + metric.quantity;
            existing.averagePrice = existing.averagePrice !== null && metric.averagePrice !== null && guestQuantity > 0
              ? (existing.averagePrice * existing.quantity + metric.averagePrice * metric.quantity) / guestQuantity
              : null;
            existing.purchasedAt = existing.purchasedAt !== null && metric.purchasedAt !== null
              ? Math.min(existing.purchasedAt, metric.purchasedAt) : null;
            existing.assignedAt = existing.assignedAt !== null && metric.assignedAt !== null
              ? Math.min(existing.assignedAt, metric.assignedAt)
              : existing.assignedAt ?? metric.assignedAt;
            existing.value = existing.value !== null && metric.value !== null
              ? existing.value + metric.value : null;
            existing.netProfit = existing.netProfit !== null && metric.netProfit !== null
              ? Number((existing.netProfit + metric.netProfit).toFixed(2)) : null;
            existing.quantity = guestQuantity;
          }
        }
        previous.quantity = totalQuantity;
        previous.time = row.time;
      } else {
        brokerSellSources.push({ ...row, guestMetrics: { ...row.guestMetrics } });
      }
    }


    return buildClosedTradeGuestLedgerUpserts(
      current.closedTradeAllocations || {},
      [...appTradeSources, ...brokerSellSources],
      updatedAt
    );
}

export function getActiveTrancheGuestCashQuantity(
  tranche: ActiveBrokerTranche,
  current: Pick<PortfolioState, 'activeTrancheTypes' | 'activeTrancheMixes'>
): number {
  const type = current.activeTrancheTypes?.[tranche.id] ||
    current.activeTrancheTypes?.[tranche.ticker] || 'cash';
  const mix = normalizeActiveTrancheMix(
    tranche.quantity,
    current.activeTrancheMixes?.[tranche.id] || current.activeTrancheMixes?.[tranche.ticker]
  );
  return getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
}

export function buildClosedTradeAllocationUpdate(
  previousAllocation: ClosedTradeAllocation | undefined,
  fundingType: ActiveTrancheType,
  cashQuantity: number,
  marginQuantity: number,
  guestId: string,
  getNow: () => number
): ClosedTradeAllocation {
  const historyByGuest = new Map<string, { guestId: string; assignedQuantity: number; assignedAt: number }>();
  for (const item of Array.isArray(previousAllocation?.guestAssignments) ? previousAllocation.guestAssignments : []) {
    const previousId = String(item?.guestId || '').trim();
    const previousQuantity = Number(item?.assignedQuantity);
    const previousAssignedAt = Number(item?.assignedAt);
    if (!previousId || !Number.isFinite(previousQuantity) || previousQuantity <= 0) continue;
    historyByGuest.set(previousId, {
      guestId: previousId,
      assignedQuantity: previousQuantity,
      assignedAt: Number.isFinite(previousAssignedAt) && previousAssignedAt > 0 ? previousAssignedAt : getNow()
    });
  }
  const previousGuestId = String(previousAllocation?.guestId || '').trim();
  const previousCashQuantity = Number(previousAllocation?.cashQuantity);
  if (previousGuestId && Number.isFinite(previousCashQuantity) && previousCashQuantity > 0) {
    const previousHistory = historyByGuest.get(previousGuestId);
    historyByGuest.set(previousGuestId, {
      guestId: previousGuestId,
      assignedQuantity: previousCashQuantity,
      assignedAt: previousHistory?.assignedAt ||
        (Number(previousAllocation?.assignedAt) > 0 ? Number(previousAllocation?.assignedAt) : getNow())
    });
  }
  const now = getNow();
  if (guestId) {
    const previousHistory = historyByGuest.get(guestId);
    historyByGuest.set(guestId, {
      guestId,
      assignedQuantity: cashQuantity,
      assignedAt: previousHistory?.assignedAt || now
    });
  }
  const guestAssignments = Array.from(historyByGuest.values());
  const currentGuestAssignment = guestId
    ? guestAssignments.find((item) => item.guestId === guestId)
    : undefined;
  return {
    fundingType,
    cashQuantity,
    marginQuantity,
    ...(guestId ? { guestId, assignedAt: currentGuestAssignment?.assignedAt || now } : {}),
    ...(guestAssignments.length ? { guestAssignments } : {})
  };
}

export function buildGuestPortfolioPublications(
  guests: readonly AuthUser[],
  activeTranches: readonly ActiveBrokerTranche[],
  current: Pick<
    PortfolioState,
    | 'activeTrancheGuestAssignments'
    | 'activeTrancheGuestAssignmentDetails'
    | 'activeTrancheTypes'
    | 'activeTrancheMixes'
  >,
  closedTradeLedgerUpserts: readonly ClosedTradeGuestLedgerUpsert[],
  updatedAt: number
): GuestPortfolioPublication[] {
  return guests.map((guest) => {
      const ledgerUpserts: GuestTrancheLedgerRecord[] = [
        ...activeTranches.flatMap((tranche) => {
          if (current.activeTrancheGuestAssignments?.[tranche.id] !== guest.id) return [];
          const detail = current.activeTrancheGuestAssignmentDetails?.[tranche.id];
          if (!detail || detail.guestId !== guest.id || !detail.assignmentId) return [];
          const type = current.activeTrancheTypes?.[tranche.id] ||
            current.activeTrancheTypes?.[tranche.ticker] || 'cash';
          const mix = normalizeActiveTrancheMix(
            tranche.quantity,
            current.activeTrancheMixes?.[tranche.id] || current.activeTrancheMixes?.[tranche.ticker]
          );
          const openQuantity = getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
          if (!Number.isFinite(openQuantity) || openQuantity <= 0) return [];
          return [{
            assignmentId: detail.assignmentId,
            trancheId: tranche.id,
            ticker: tranche.ticker,
            name: tranche.name,
            assignedQuantity: Math.max(detail.assignedQuantity, openQuantity),
            openQuantity,
            averagePrice: tranche.averagePrice,
            purchasedAt: tranche.purchasedAt,
            operationAt: tranche.purchasedAt,
            value: tranche.marketPrice === null ? null : tranche.marketPrice * openQuantity,
            assignedAt: detail.assignedAt,
            updatedAt,
            endedAt: null,
            status: 'active' as const
          }];
        }),
        ...closedTradeLedgerUpserts
          .filter((item) => item.guestId === guest.id)
          .map((item) => item.record)
      ];
      const retainedAssignmentIds = Object.entries(current.activeTrancheGuestAssignmentDetails || {})
        .filter(([trancheId, detail]) =>
          detail.guestId === guest.id && current.activeTrancheGuestAssignments?.[trancheId] === guest.id
        )
        .map(([, detail]) => detail.assignmentId);
      const snapshotTranches = activeTranches.flatMap((tranche) => {
        if (current.activeTrancheGuestAssignments?.[tranche.id] !== guest.id) return [];
        const type = current.activeTrancheTypes?.[tranche.id] ||
          current.activeTrancheTypes?.[tranche.ticker] || 'cash';
        const mix = normalizeActiveTrancheMix(
          tranche.quantity,
          current.activeTrancheMixes?.[tranche.id] || current.activeTrancheMixes?.[tranche.ticker]
        );
        const assignedQuantity = getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
        if (!Number.isFinite(assignedQuantity) || assignedQuantity <= 0) return [];
        return [{
          id: tranche.id,
          ticker: tranche.ticker,
          name: tranche.name,
          quantity: assignedQuantity,
          averagePrice: tranche.averagePrice,
          marketPrice: tranche.marketPrice,
          marketValue: tranche.marketPrice === null ? null : tranche.marketPrice * assignedQuantity,
          purchasedAt: tranche.purchasedAt
        }];
      });
      return {
        guestId: guest.id,
        snapshot: { updatedAt, tranches: snapshotTranches },
        ledgerUpserts,
        retainedAssignmentIds
      };
    });
}
