import { describe, expect, it, vi } from 'vitest';
import type { createCloudHistorySyncRuntime } from '../cloudHistorySyncRuntime';
import { createCloudWorkspaceSyncState } from './sharedState';
import { migrateLegacyCloudHistory } from './pullHistoryMigration';

function createHistoryRuntime(overrides: Record<string, unknown> = {}) {
  return {
    pushCloudHistory: vi.fn(async () => true),
    pullCloudHistorySnapshotForMigration: vi.fn(async () => ({ history: null, revision: 1 })),
    ...overrides
  } as unknown as ReturnType<typeof createCloudHistorySyncRuntime>;
}
function setup(state: Record<string, unknown>, options: {
  allowCloudWrites?: boolean; historyResponse?: Response;
  historyRuntime?: ReturnType<typeof createCloudHistorySyncRuntime>;
} = {}) {
  const sharedState = createCloudWorkspaceSyncState();
  const historyRuntime = options.historyRuntime ?? createHistoryRuntime();
  const input = {
    state, secret: 'secret', handlers: { allowCloudWrites: options.allowCloudWrites },
    dependencies: {
      loadSavedHistory: () => ({ brokerExecutedTrades: [], cashflows: [] }),
      normalizeFreedomTrades: () => [],
      readCloudRevision: (headers?: Headers | null) => {
        const raw = headers?.get('ETag')?.replaceAll('"', '');
        return raw === undefined ? null : Number(raw);
      }
    },
    transport: {
      getLocalStorage: () => null,
      fetchWithTimeout: async () => options.historyResponse ?? new Response(null, {
        status: 404, headers: { ETag: '"0"' }
      }),
      apiUrl: (path: string) => 'https://example.test' + path, authHeaders: () => ({})
    },
    historyRuntime, sharedState, isCurrentSession: () => true, markClosedHistoryMigrationComplete: vi.fn()
  };
  return { input, sharedState, historyRuntime };
}

describe('legacy cloud history migration', () => {
  it('removes empty embedded history without creating a new record', async () => {
    const test = setup({ brokerExecutedTrades: [], cashflows: [] });
    const result = await migrateLegacyCloudHistory(test.input);
    expect(result).toEqual({ stale: false, mergedLocalData: false, historyMigrationDeferred: false });
    expect(test.input.state).not.toHaveProperty('brokerExecutedTrades');
    expect(test.input.state).not.toHaveProperty('cashflows');
    expect(test.historyRuntime.pushCloudHistory).not.toHaveBeenCalled();
  });

  it('preserves embedded legacy rows while cloud writes are disabled', async () => {
    const test = setup({ brokerExecutedTrades: [{ id: 'trade-1' }], cashflows: [{ id: 'cash-1' }] }, {
      allowCloudWrites: false
    });
    const result = await migrateLegacyCloudHistory(test.input);
    expect(result.historyMigrationDeferred).toBe(true);
    expect(result.mergedLocalData).toBe(false);
    expect(test.sharedState.legacyHistoryPreservationPending?.history.brokerExecutedTrades).toEqual([{ id: 'trade-1' }]);
  });

  it('uses the full history read when metadata cannot establish record existence', async () => {
    const runtime = createHistoryRuntime({
      pullCloudHistorySnapshotForMigration: vi.fn(async () => ({ history: null, revision: 2 }))
    });
    const test = setup({ brokerExecutedTrades: [{ id: 'trade-1' }], cashflows: [] }, {
      historyResponse: new Response(null, { status: 200 }), historyRuntime: runtime
    });
    const result = await migrateLegacyCloudHistory(test.input);
    expect(result.historyMigrationDeferred).toBe(false);
    expect(runtime.pullCloudHistorySnapshotForMigration).toHaveBeenCalledWith('secret');
    expect(runtime.pushCloudHistory).toHaveBeenCalled();
  });
});
