import { describe, expect, it, vi } from 'vitest';
import { createCloudWorkspaceSyncState } from './sharedState';
import { handleFailedCloudPull } from './pullFailureHandling';

describe('cloud pull failure handling', () => {
  it('preserves local data and reports an error without clearing the fallback', () => {
    const toast = vi.fn();
    const report = vi.fn();
    const state = { balance: 25 };
    const result = handleFailedCloudPull({
      error: new Error('request failed'), currentSecret: 'secret', state, handlers: {},
      sharedState: createCloudWorkspaceSyncState(), diagnosticHttpStatus: 503,
      diagnosticObservedRevision: undefined, isCurrentSession: () => true,
      loadSavedState: (fallback) => fallback, showToast: toast,
      logAppMessage: vi.fn(), reportResult: report
    });
    expect(result).toEqual(state);
    expect(toast).toHaveBeenCalledWith('Cloud sync failed', 'error');
    expect(report).toHaveBeenCalledWith(false);
  });

it('returns the saved local fallback without surfacing an obsolete-session failure', () => {
    const toast = vi.fn();
    const log = vi.fn();
    const report = vi.fn();
    const state = { balance: 25 };
    const loadSavedState = vi.fn((fallback) => fallback);
    const result = handleFailedCloudPull({
      error: new Error('late request failure'), currentSecret: 'old-secret', state,
      handlers: {}, sharedState: createCloudWorkspaceSyncState(),
      diagnosticHttpStatus: 503, diagnosticObservedRevision: 7,
      isCurrentSession: () => false, loadSavedState, showToast: toast,
      logAppMessage: log, reportResult: report
    });
    expect(result).toEqual(state);
    expect(loadSavedState).toHaveBeenCalledWith(state);
    expect(toast).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(false);
  });
});
