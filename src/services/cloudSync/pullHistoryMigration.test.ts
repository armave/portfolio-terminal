import { describe, expect, it, vi } from 'vitest';
import type { createCloudHistorySyncRuntime } from '../cloudHistorySyncRuntime';
import type { CloudStateSyncRuntimeDependencies } from '../cloudWorkspaceSyncRuntime';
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
  localHistory?: { brokerExecutedTrades: unknown[]; cashflows: unknown[] };
} = {}) {
  const sharedState = createCloudWorkspaceSyncState();
  const historyRuntime = options.historyRuntime ?? createHistoryRuntime();
  const input = {
    state, secret: 'secret', handlers: { allowCloudWrites: options.allowCloudWrites },
    dependencies: {
      loadSavedHistory: () => options.localHistory ?? ({ brokerExecutedTrades: [], cashflows: [] }),
      normalizeFreedomTrades: (trades: unknown) => Array.isArray(trades)
        ? trades as unknown as ReturnType<CloudStateSyncRuntimeDependencies['normalizeFreedomTrades']>
        : [],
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

  it('preserves zero-valued locally attributed execution fees during migration', async () => {
    const localTrade = {
      id: 'trade-1',
      marginFeeAllocations: [{ allocation: 0 }],
      openMarginFeeAllocations: [{ allocation: 0 }],
      openMarginFee: 0,
      marginFee: 0,
      feesAndCommissions: 0,
      netProfit: 0
    };
    const test = setup({ brokerExecutedTrades: [{ id: 'trade-1', netProfit: 15 }], cashflows: [] }, {
      localHistory: { brokerExecutedTrades: [localTrade], cashflows: [] }
    });
    await migrateLegacyCloudHistory(test.input);
    expect(test.historyRuntime.pushCloudHistory).toHaveBeenCalledWith({
      brokerExecutedTrades: [expect.objectContaining({
        marginFeeAllocations: [{ allocation: 0 }],
        openMarginFeeAllocations: [{ allocation: 0 }],
        openMarginFee: 0,
        marginFee: 0,
        feesAndCommissions: 0,
        netProfit: 0
      })],
      cashflows: []
    }, 'secret', 0);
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

  it('defers embedded history when a dedicated cloud history record already exists', async () => {
    const test = setup({ brokerExecutedTrades: [{ id: 'trade-1' }], cashflows: [] }, {
      historyResponse: new Response(null, { status: 200, headers: { ETag: '"8"' } })
    });
    const result = await migrateLegacyCloudHistory(test.input);
    expect(result).toEqual({ stale: false, mergedLocalData: false, historyMigrationDeferred: true });
    expect(test.sharedState.legacyHistoryPreservationPending).toEqual({
      secret: 'secret',
      history: { brokerExecutedTrades: [{ id: 'trade-1' }], cashflows: [] }
    });
    expect(test.historyRuntime.pushCloudHistory).not.toHaveBeenCalled();
    expect(test.input.state).not.toHaveProperty('brokerExecutedTrades');
  });

  it('does not treat an archive-only record as completed broker-history migration', async () => {
    const runtime = createHistoryRuntime({
      pullCloudHistorySnapshotForMigration: vi.fn(async () => ({
        history: {
          brokerExecutedTrades: [],
          cashflows: [],
          marketHistory: [],
          marketHistoryOnly: true
        },
        revision: 2
      }))
    });
    const test = setup({ brokerExecutedTrades: [{ id: 'trade-archive-migration' }], cashflows: [] }, {
      historyResponse: new Response(null, { status: 200 }),
      historyRuntime: runtime
    });

    const result = await migrateLegacyCloudHistory(test.input);

    expect(result).toEqual({ stale: false, mergedLocalData: true, historyMigrationDeferred: false });
    expect(runtime.pushCloudHistory).toHaveBeenCalledWith({
      brokerExecutedTrades: [{ id: 'trade-archive-migration' }],
      cashflows: []
    }, 'secret', 2);
    expect(test.input.markClosedHistoryMigrationComplete).not.toHaveBeenCalled();
  });

  it('retains embedded broker rows when an archive-only record cannot be promoted', async () => {
    const runtime = createHistoryRuntime({
      pullCloudHistorySnapshotForMigration: vi.fn(async () => ({
        history: {
          brokerExecutedTrades: [],
          cashflows: [],
          marketHistory: [],
          marketHistoryOnly: true
        },
        revision: 2
      }))
    });
    const test = setup({ brokerExecutedTrades: [{ id: 'trade-archive-pending' }], cashflows: [] }, {
      allowCloudWrites: false,
      historyResponse: new Response(null, { status: 200 }),
      historyRuntime: runtime
    });

    const result = await migrateLegacyCloudHistory(test.input);

    expect(result).toEqual({ stale: false, mergedLocalData: false, historyMigrationDeferred: true });
    expect(runtime.pushCloudHistory).not.toHaveBeenCalled();
    expect(test.sharedState.legacyHistoryPreservationPending?.history.brokerExecutedTrades)
      .toEqual([{ id: 'trade-archive-pending' }]);
    expect(test.input.markClosedHistoryMigrationComplete).not.toHaveBeenCalled();
  });

  it('stops migration before mutating the payload when the session changes during metadata lookup', async () => {
    const state = { brokerExecutedTrades: [{ id: 'trade-1' }], cashflows: [] };
    const test = setup(state);
    test.input.isCurrentSession = () => false;
    const result = await migrateLegacyCloudHistory(test.input);
    expect(result).toEqual({ stale: true, mergedLocalData: false, historyMigrationDeferred: false });
    expect(state).toHaveProperty('brokerExecutedTrades');
    expect(state).toHaveProperty('cashflows');
    expect(test.historyRuntime.pushCloudHistory).not.toHaveBeenCalled();
  });
});
