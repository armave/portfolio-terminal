import { describe, expect, it, vi } from 'vitest';
import {
  clearCloudWorkspaceSyncState,
  createClosedHistoryMigrationMarker,
  createCloudStateSnapshotPreparer,
  createCloudWorkspaceSyncState
} from './sharedState';
import type { CloudSyncTransport } from './transport';

function createStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); })
  };
}

describe('cloud workspace shared sync state', () => {
  it('preserves legacy history only for the active credential until migration is confirmed', () => {
    const storage = createStorage();
    const state = createCloudWorkspaceSyncState();
    const transport = { getLocalStorage: () => storage } as unknown as CloudSyncTransport;
    const getSecret = vi.fn((): string => 'account-a');
    const prepare = createCloudStateSnapshotPreparer(state, getSecret, transport);
    state.legacyHistoryPreservationPending = {
      secret: 'account-a',
      history: { brokerExecutedTrades: [{ id: 'fill-1' }], cashflows: [{ id: 'cash-1' }] }
    };

    expect(prepare({ balance: 100 })).toMatchObject({
      balance: 100,
      brokerExecutedTrades: [{ id: 'fill-1' }],
      cashflows: [{ id: 'cash-1' }]
    });

    getSecret.mockReturnValue('account-b');
    expect(prepare({ balance: 100 })).toMatchObject({ balance: 100 });
    expect(prepare({ balance: 100 })).not.toHaveProperty('brokerExecutedTrades');

    getSecret.mockReturnValue('account-a');
    storage.values.set('closed_history_cloud_migrated_v1', '1');
    expect(prepare({ balance: 100 })).not.toHaveProperty('brokerExecutedTrades');
  });

  it('clears pending legacy history only after the migration marker is persisted', () => {
    const storage = createStorage();
    const state = createCloudWorkspaceSyncState();
    state.legacyHistoryPreservationPending = {
      secret: 'account-a',
      history: { brokerExecutedTrades: [{ id: 'fill-1' }], cashflows: [] }
    };
    const transport = { getLocalStorage: () => storage } as unknown as CloudSyncTransport;
    const markComplete = createClosedHistoryMigrationMarker(state, transport);

    markComplete('account-a');
    expect(storage.getItem('closed_history_cloud_migrated_v1')).toBe('1');
    expect(state.legacyHistoryPreservationPending).toBeNull();

    state.legacyHistoryPreservationPending = {
      secret: 'account-a',
      history: { brokerExecutedTrades: [{ id: 'fill-2' }], cashflows: [] }
    };
    storage.setItem.mockImplementation(() => { throw new Error('storage unavailable'); });
    markComplete('account-a');
    expect(state.legacyHistoryPreservationPending?.history.brokerExecutedTrades).toEqual([{ id: 'fill-2' }]);
  });

  it('clears account-scoped conflict, fingerprints, merge bases and pending migration state', () => {
    const state = createCloudWorkspaceSyncState();
    state.cloudStatePushFingerprints.set('secret', 'fingerprint');
    state.cloudStateBaseSnapshots.set('secret', { balance: 10 });
    state.cloudStateConflictSecret = 'secret';
    state.legacyHistoryPreservationPending = {
      secret: 'secret',
      history: { brokerExecutedTrades: [], cashflows: [] }
    };

    clearCloudWorkspaceSyncState(state);

    expect(state.cloudStatePushFingerprints.size).toBe(0);
    expect(state.cloudStateBaseSnapshots.size).toBe(0);
    expect(state.cloudStateConflictSecret).toBeNull();
    expect(state.legacyHistoryPreservationPending).toBeNull();
  });

  it('keeps pending history when local migration metadata cannot be read', () => {
    const state = createCloudWorkspaceSyncState();
    state.legacyHistoryPreservationPending = {
      secret: 'account-a',
      history: { brokerExecutedTrades: [{ id: 'fill-1' }], cashflows: [{ id: 'cash-1' }] }
    };
    const transport = {
      getLocalStorage: () => { throw new Error('storage unavailable'); }
    } as unknown as CloudSyncTransport;
    const prepare = createCloudStateSnapshotPreparer(state, () => 'account-a', transport);
    expect(prepare({ balance: 100 })).toMatchObject({
      balance: 100,
      brokerExecutedTrades: [{ id: 'fill-1' }],
      cashflows: [{ id: 'cash-1' }]
    });
  });

});
