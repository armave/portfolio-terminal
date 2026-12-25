import type { PortfolioState } from '../types/portfolio';
import { stripPortfolioDerivedCacheFields } from '../domain/portfolioDerivedCache';
import { reconcileCloudStateSnapshots } from './cloudSnapshotReconciliation';
import type { CloudSyncDiagnostic, CloudSyncDiagnosticReason } from './cloudSyncDiagnostics';

export interface CloudStateRecord {
  transactionEvents?: PortfolioState['transactionEvents'];
  positions?: Record<string, { shares?: number | string }>;
  cashCushion?: { freeCash?: number | string; holdings?: Array<{ ticker: string; shares: number | string }> };
  balance?: number | string;
  [key: string]: unknown;
}

export type CloudStateInput = PortfolioState | CloudStateRecord;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function describeLargestCloudStateFields(state: CloudStateRecord): string {
  const encoder = new TextEncoder();
  return Object.entries(state)
    .map(([name, value]) => {
      const serialized = JSON.stringify(value);
      return { name, bytes: encoder.encode(serialized ?? 'null').byteLength };
    })
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 5)
    .map(({ name, bytes }) => name + ' (' + (bytes / 1024 / 1024).toFixed(2) + ' MB)')
    .join(', ') || 'unavailable';
}

export function getCloudErrorMessage(value: unknown, fallback = 'Unknown error.'): string {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.message === 'string') return value.message;
  return fallback;
}

export function toCloudStateRecord(value?: CloudStateInput): CloudStateRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return { ...value };
}

/** Remove device-only and independently revisioned data before a portfolio write. */
export function prepareCloudStateSnapshot(value?: CloudStateInput): CloudStateRecord {
  const snapshot = stripPortfolioDerivedCacheFields(toCloudStateRecord(value));
  delete snapshot.gatewaySecret;
  delete snapshot.apiKeys;
  delete snapshot.marginBalance;
  delete snapshot.brokerExecutedTrades;
  delete snapshot.cashflows;
  if (Array.isArray(snapshot.closedTrades)) {
    snapshot.closedTrades = snapshot.closedTrades.map((closedTradeValue: unknown) => {
      const trade = isRecord(closedTradeValue) ? closedTradeValue : {};
      return {
        id: trade.id,
        transactionEventId: trade.transactionEventId,
        ticker: trade.ticker,
        shares: trade.shares,
        avgBuyPrice: trade.avgBuyPrice,
        entryPrice: trade.entryPrice,
        sellPrice: trade.sellPrice,
        exitPrice: trade.exitPrice,
        buyDate: trade.buyDate,
        purchaseDate: trade.purchaseDate,
        sellDate: trade.sellDate,
        exitDate: trade.exitDate,
        date: trade.date,
        closedAt: trade.closedAt,
        grossProfit: trade.grossProfit,
        commissions: trade.commissions,
        feesAndCommissions: trade.feesAndCommissions,
        totalCommissions: trade.totalCommissions,
        marginInterest: trade.marginInterest,
        marginFee: trade.marginFee,
        marginFeeAllocations: trade.marginFeeAllocations,
        netProfit: trade.netProfit,
        netRealizedGain: trade.netRealizedGain,
        holdingDays: trade.holdingDays
      };
    });
  }
  delete snapshot.closedHistory;
  return JSON.parse(JSON.stringify(snapshot)) as CloudStateRecord;
}


/** Conflict, revision, fingerprint, and diagnostic policy lives in its focused owner. */
export {
  areCloudStatePayloadsEqual,
  buildCloudSyncFailureDiagnostic,
  buildCloudSyncStatus,
  classifyCloudSyncFailure,
  cloudStateFingerprint,
  hasAesGcmV2Envelope,
  isCloudRevisionNewer,
  isCloudRevisionUnchanged,
  resolveCloudWorkspaceConflict,
  isValidCloudRevision
} from './cloudWorkspaceConflictHelpers';

/** Conflict, revision, fingerprint, and diagnostic policy lives in its focused owner. */
export {
  areCloudStatePayloadsEqual,
  buildCloudSyncFailureDiagnostic,
  buildCloudSyncStatus,
  canonicalCloudStateValue,
  classifyCloudSyncFailure,
  cloudStateFingerprint,
  hasAesGcmV2Envelope,
  isCloudRevisionNewer,
  isCloudRevisionUnchanged,
  resolveCloudWorkspaceConflict,
  isValidCloudRevision
} from './cloudWorkspaceConflictHelpers';
