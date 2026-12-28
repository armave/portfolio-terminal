import { describe, expect, it, vi } from 'vitest';
import { applyPulledCloudState, reconcilePulledCloudState } from './pullReconciliation';

describe('cloud pull reconciliation', () => {
  it('uses the remote snapshot when edit protection is disabled', () => {
    const remote = { balance: 90 };
    expect(reconcilePulledCloudState(null, null, remote)).toEqual({
      state: remote, preservedLocalChanges: false
    });
  });
  it('rejects overlapping local and remote changes rather than selecting a side', () => {
    expect(reconcilePulledCloudState({ balance: 100 }, { balance: 110 }, { balance: 120 })).toBeNull();
  });
  it('preserves the authoritative apply callback signature and session guard', async () => {
    const callback = vi.fn(async () => { });
    const session = vi.fn(() => true);
    const result = await applyPulledCloudState({
      state: { balance: 100 }, handlers: { pullCloudAndRewriteLocal: callback, cloudAuthoritative: true },
      saveState: vi.fn(() => true), isCurrentSession: session, onApplyFailure: vi.fn()
    });
    expect(callback).toHaveBeenCalledWith({ balance: 100 }, false, true, session);
    expect(result).toBe(true);
  });
  it('refuses to continue when local persistence rejects the snapshot', async () => {
    await expect(applyPulledCloudState({
      state: { balance: 100 }, handlers: {}, saveState: () => false,
      isCurrentSession: () => true, onApplyFailure: vi.fn()
    })).rejects.toThrow('could not be saved to this device');
  });

  it('requires a current local snapshot when a merge baseline exists', () => {
    expect(reconcilePulledCloudState({ balance: 100 }, null, { balance: 120 })).toBeNull();
  });

  it('uses the ordinary apply callback and returns false after a session switch', async () => {
    const callback = vi.fn(async () => { });
    const session = vi.fn(() => false);
    const state = { balance: 100 };
    const result = await applyPulledCloudState({
      state, handlers: { pullCloudAndRewriteLocal: callback },
      saveState: vi.fn(() => true), isCurrentSession: session, onApplyFailure: vi.fn()
    });
    expect(callback).toHaveBeenCalledWith(state, false);
    expect(result).toBe(false);
  });

  it('reports callback failures before propagating them', async () => {
    const error = new Error('local apply failed');
    const callback = vi.fn(async () => { throw error; });
    const onApplyFailure = vi.fn();
    await expect(applyPulledCloudState({
      state: { balance: 100 }, handlers: { pullCloudAndRewriteLocal: callback },
      saveState: vi.fn(() => true), isCurrentSession: () => true, onApplyFailure
    })).rejects.toThrow('local apply failed');
    expect(onApplyFailure).toHaveBeenCalledWith(error);
  });
});
