import type { CloudSyncDiagnostic, CloudSyncDiagnosticReason } from './cloudSyncDiagnostics';
import { reconcileCloudStateSnapshots } from './cloudSnapshotReconciliation';
import type { CloudStateRecord } from './cloudWorkspaceSyncHelpers';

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

/** Shared object guard for cloud workspace payloads. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function getCloudErrorMessage(value: unknown, fallback = 'Unknown error.'): string {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.message === 'string') return value.message;
  return fallback;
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
