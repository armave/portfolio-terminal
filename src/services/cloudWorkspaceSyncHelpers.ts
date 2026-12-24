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

type CloudSyncOperation = 'pull' | 'push' | 'reconcile';
type CloudSyncOutcome = 'success' | 'conflict' | 'error';

export interface CloudSyncFailureDiagnosticInput {
  operation: CloudSyncOperation;
  error: unknown;
  httpStatus?: number;
  expectedRevision?: number;
  observedRevision?: number;
  outcome?: CloudSyncOutcome;
}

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

/** Stable serialization used only for equality/fingerprints; array order remains significant. */
export function canonicalCloudStateValue(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalCloudStateValue).join(',') + ']';
  if (isRecord(value)) {
    return '{' + Object.keys(value).sort().map((key) =>
      JSON.stringify(key) + ':' + canonicalCloudStateValue(value[key])
    ).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

export function cloudStateFingerprint(snapshot: CloudStateRecord): string {
  const fingerprintState = { ...snapshot };
  delete fingerprintState.lastUpdated;
  return canonicalCloudStateValue(fingerprintState);
}

export function areCloudStatePayloadsEqual(left: CloudStateRecord, right: CloudStateRecord): boolean {
  return cloudStateFingerprint(left) === cloudStateFingerprint(right);
}

/** Delegate the protected-field policy and allowlisted metadata merge to its existing pure owner. */
export function resolveCloudWorkspaceConflict(
  base: CloudStateRecord,
  local: CloudStateRecord,
  remote: CloudStateRecord
): CloudStateRecord | null {
  return reconcileCloudStateSnapshots(base, local, remote);
}

export function isValidCloudRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

export function isCloudRevisionUnchanged(left: unknown, right: unknown): boolean {
  return isValidCloudRevision(left) && isValidCloudRevision(right) && left === right;
}

export function isCloudRevisionNewer(observed: unknown, accepted: unknown): boolean {
  return isValidCloudRevision(observed) && isValidCloudRevision(accepted) && observed > accepted;
}

export function hasAesGcmV2Envelope(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('aesgcm:v2:')) return false;
  const parts = value.slice('aesgcm:v2:'.length).split(':');
  return parts.length === 2 && Boolean(parts[0]) && Boolean(parts[1]);
}

export function classifyCloudSyncFailure(error: unknown, httpStatus?: number): CloudSyncDiagnosticReason {
  if (httpStatus === 401) return 'http-unauthorized';
  if (httpStatus === 403) return 'http-forbidden';
  if (typeof httpStatus === 'number' && httpStatus >= 500) return 'http-server-error';
  if (typeof httpStatus === 'number' && httpStatus >= 400) return 'http-error';
  const name = error && typeof error === 'object' && 'name' in error
    ? String((error as { name?: unknown }).name || '')
    : '';
  const message = getCloudErrorMessage(error).toLowerCase();
  if (
    name === 'AbortError' || name === 'TimeoutError' ||
    message.includes('timed out') || message.includes('timeout')
  ) return 'timeout';
  if (
    name === 'OperationError' || name === 'DataError' ||
    message.includes('decrypt') || message.includes('cipher') || message.includes('encryption')
  ) return 'decryption-failed';
  if (message.includes('transaction journal') || message.includes('transaction event') || message.includes('history conflicts')) {
    return 'transaction-history-conflict';
  }
  if (message.includes('could not be saved') || message.includes('storage availability') || message.includes('local storage')) {
    return 'local-storage-failed';
  }
  if (message.includes('invalid') || message.includes('malformed') || message.includes('could not be parsed')) {
    return 'invalid-payload';
  }
  if (error instanceof TypeError) return 'network';
  return 'unknown';
}

export function buildCloudSyncFailureDiagnostic(
  input: CloudSyncFailureDiagnosticInput
): Omit<CloudSyncDiagnostic, 'timestamp'> {
  const reason = classifyCloudSyncFailure(input.error, input.httpStatus);
  const outcome = input.outcome ??
    (input.operation === 'pull' && reason === 'transaction-history-conflict' ? 'conflict' : 'error');
  return {
    operation: input.operation,
    outcome,
    reason,
    ...(input.httpStatus === undefined ? {} : { httpStatus: input.httpStatus }),
    ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
    ...(input.observedRevision === undefined ? {} : { observedRevision: input.observedRevision })
  };
}

export function buildCloudSyncStatus(
  conflictLatched: boolean,
  failed: boolean
): 'synced' | 'error' | 'conflict' {
  if (conflictLatched) return 'conflict';
  return failed ? 'error' : 'synced';
}
