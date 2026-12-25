import { describe, expect, it } from 'vitest';
import type { CloudSyncFailureDiagnosticInput } from './cloudWorkspaceSyncHelpers';
import {
  areCloudStatePayloadsEqual,
  buildCloudSyncFailureDiagnostic,
  buildCloudSyncStatus,
  canonicalCloudStateValue,
  classifyCloudSyncFailure,
  cloudStateFingerprint,
  hasAesGcmV2Envelope,
  isCloudRevisionNewer,
  isCloudRevisionUnchanged,
  isValidCloudRevision,
  resolveCloudWorkspaceConflict
} from './cloudWorkspaceConflictHelpers';

describe('cloud workspace conflict helpers', () => {
  it('uses stable key ordering, preserves array order, and ignores lastUpdated in snapshot identity', () => {
    const left = {
      balance: 500,
      positions: { AAPL: { ticker: 'AAPL', shares: 10 }, MSFT: { ticker: 'MSFT', shares: 2 } },
      lastUpdated: 100
    };
    const right = {
      positions: { MSFT: { shares: 2, ticker: 'MSFT' }, AAPL: { shares: 10, ticker: 'AAPL' } },
      balance: 500,
      lastUpdated: 900
    };
    expect(areCloudStatePayloadsEqual(left, right)).toBe(true);
    expect(cloudStateFingerprint(left)).toBe(cloudStateFingerprint(right));
    expect(canonicalCloudStateValue([1, 2])).not.toBe(canonicalCloudStateValue([2, 1]));
    expect(areCloudStatePayloadsEqual(left, { ...right, balance: 501 })).toBe(false);
  });

  it('validates revisions and AES-GCM envelope versions', () => {
    expect(isValidCloudRevision(0)).toBe(true);
    expect(isValidCloudRevision(12)).toBe(true);
    expect(isValidCloudRevision(-1)).toBe(false);
    expect(isValidCloudRevision(1.5)).toBe(false);
    expect(isValidCloudRevision('12')).toBe(false);
    expect(isCloudRevisionUnchanged(12, 12)).toBe(true);
    expect(isCloudRevisionUnchanged(12, 11)).toBe(false);
    expect(isCloudRevisionNewer(13, 12)).toBe(true);
    expect(isCloudRevisionNewer(12, 12)).toBe(false);
    expect(isCloudRevisionNewer(null, 12)).toBe(false);
    expect(hasAesGcmV2Envelope('aesgcm:v2:nonce:ciphertext')).toBe(true);
    expect(hasAesGcmV2Envelope('aesgcm:v1:nonce:ciphertext')).toBe(false);
    expect(hasAesGcmV2Envelope('aesgcm:v2:nonce')).toBe(false);
  });

  it('merges disjoint workspace metadata edits but rejects overlapping financial edits', () => {
    const base = { positions: { AAPL: { shares: 10 } }, balance: 500,
      activeView: 'AAPL', selectedTicker: 'AAPL', lastUpdated: 100 };
    const local = { ...base, positions: { AAPL: { shares: 12 } },
      balance: 450, activeView: 'BALANCE', lastUpdated: 150 };
    const remote = { ...base, selectedTicker: 'MSFT', lastUpdated: 160 };
    expect(resolveCloudWorkspaceConflict(base, local, remote)).toMatchObject({
      positions: { AAPL: { shares: 12 } }, balance: 450,
      activeView: 'BALANCE', selectedTicker: 'MSFT', lastUpdated: 160
    });
    expect(resolveCloudWorkspaceConflict(base, local, {
      ...base, positions: { AAPL: { shares: 8 } }, balance: 600
    })).toBeNull();
  });

  it('builds coarse, redacted diagnostics and status values', () => {
    const error = new Error('Transaction journal conflicts with the cloud payload.');
    expect(classifyCloudSyncFailure(error)).toBe('transaction-history-conflict');
    const pullInput: CloudSyncFailureDiagnosticInput = { operation: 'pull', error, observedRevision: 4 };
    expect(buildCloudSyncFailureDiagnostic(pullInput))
      .toEqual({ operation: 'pull', outcome: 'conflict', reason: 'transaction-history-conflict', observedRevision: 4 });
    expect(buildCloudSyncFailureDiagnostic({
      operation: 'push', error: new Error('private server detail'), httpStatus: 503,
      expectedRevision: 3, outcome: 'error'
    })).toEqual({
      operation: 'push', outcome: 'error', reason: 'http-server-error', httpStatus: 503, expectedRevision: 3
    });
    expect(buildCloudSyncStatus(true, true)).toBe('conflict');
    expect(buildCloudSyncStatus(false, true)).toBe('error');
    expect(buildCloudSyncStatus(false, false)).toBe('synced');
  });
});
