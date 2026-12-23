import { describe, expect, it } from 'vitest';
import type { PortfolioState } from '../types/portfolio';
import {
  areCloudStatePayloadsEqual,
  buildCloudSyncFailureDiagnostic,
  buildCloudSyncStatus,
  canonicalCloudStateValue,
  classifyCloudSyncFailure,
  cloudStateFingerprint,
  isCloudRevisionNewer,
  isCloudRevisionUnchanged,
  isValidCloudRevision,
  prepareCloudStateSnapshot,
  resolveCloudWorkspaceConflict
} from './cloudWorkspaceSyncHelpers';

describe('cloud workspace payload helpers', () => {
  it('removes device-only and independently revisioned payloads while retaining approved closed-trade fields', () => {
    const snapshot = prepareCloudStateSnapshot({
      gatewaySecret: 'gateway-secret',
      apiKeys: { finnhub: 'provider-secret' },
      marginBalance: 10,
      brokerExecutedTrades: [{ id: 'history-only' }],
      cashflows: [{ id: 'cashflow-only' }],
      closedHistory: [{ id: 'legacy-history-only' }],
      closedTrades: [{
        id: 'closed-1',
        transactionEventId: 'sale-event-42',
        ticker: 'AAPL',
        shares: 2,
        avgBuyPrice: 100,
        sellPrice: 120,
        grossProfit: 40,
        netProfit: 38.8,
        raw: { providerPayload: 'must-not-sync' }
      }]
    });

    expect(snapshot).not.toHaveProperty('gatewaySecret');
    expect(snapshot).not.toHaveProperty('apiKeys');
    expect(snapshot).not.toHaveProperty('marginBalance');
    expect(snapshot).not.toHaveProperty('brokerExecutedTrades');
    expect(snapshot).not.toHaveProperty('cashflows');
    expect(snapshot).not.toHaveProperty('closedHistory');
    expect(snapshot).not.toHaveProperty('brokerNetAssetsHistory');
    expect(snapshot).not.toHaveProperty('performanceValuations');
    expect(snapshot).not.toHaveProperty('portfolioEquity');
    expect(snapshot).not.toHaveProperty('portfolioEquityUpdatedAt');
    expect(snapshot.closedTrades).toEqual([expect.objectContaining({
      id: 'closed-1',
      transactionEventId: 'sale-event-42',
      ticker: 'AAPL',
      shares: 2,
      grossProfit: 40,
      netProfit: 38.8
    })]);
    expect((snapshot.closedTrades as Array<Record<string, unknown>>)[0]).not.toHaveProperty('raw');
  });

  it('excludes cache-only valuation and quote metadata from encrypted cloud snapshots', () => {
    const source = {
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 2,
          currentPrice: 190,
          pt: 210,
          commBuy: 0,
          quoteDetails: { currency: 'USD' }
        }
      },
      cashCushion: {
        freeCash: 100,
        holdings: [{ ticker: 'MSFT', shares: 1, averagePrice: 90, price: 120, currentPrice: 120 }]
      },
      holdings: [{ ticker: 'AAPL', isMargin: false, tranches: [], currentPrice: 190, analystTarget: 220 }],
      brokerNetAssetsHistory: [],
      performanceValuations: [],
      portfolioEquity: 500,
      portfolioEquityUpdatedAt: 1_800_000_000_000
    } as unknown as PortfolioState;
    const snapshot = prepareCloudStateSnapshot(source);
    const positions = snapshot.positions as Record<string, Record<string, unknown>>;
    const cashHoldings = (snapshot.cashCushion as { holdings: Array<Record<string, unknown>> }).holdings;

    expect(snapshot).not.toHaveProperty('brokerNetAssetsHistory');
    expect(snapshot).not.toHaveProperty('performanceValuations');
    expect(snapshot).not.toHaveProperty('portfolioEquity');
    expect(snapshot).not.toHaveProperty('portfolioEquityUpdatedAt');
    expect(positions.AAPL).not.toHaveProperty('currentPrice');
    expect(positions.AAPL).not.toHaveProperty('quoteDetails');
    expect(cashHoldings[0]).not.toHaveProperty('currentPrice');
    expect(cashHoldings[0].averagePrice).toBe(90);
    expect((snapshot.holdings as Array<Record<string, unknown>>)[0].analystTarget).toBe(220);
    expect((snapshot.holdings as Array<Record<string, unknown>>)[0]).not.toHaveProperty('currentPrice');
    expect(source.positions?.AAPL.currentPrice).toBe(190);
  });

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
});

describe('cloud workspace revision and conflict helpers', () => {
  it('validates revisions and distinguishes equal, newer, and unavailable observations', () => {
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
  });

  it('merges disjoint workspace metadata edits but rejects overlapping financial edits', () => {
    const base = {
      positions: { AAPL: { ticker: 'AAPL', shares: 10 } },
      balance: 500,
      activeView: 'AAPL',
      selectedTicker: 'AAPL',
      lastUpdated: 100
    };
    const local = {
      ...base,
      positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
      balance: 450,
      activeView: 'BALANCE',
      lastUpdated: 150
    };
    const remote = {
      ...base,
      selectedTicker: 'MSFT',
      lastUpdated: 160
    };

    expect(resolveCloudWorkspaceConflict(base, local, remote)).toMatchObject({
      positions: { AAPL: { ticker: 'AAPL', shares: 12 } },
      balance: 450,
      activeView: 'BALANCE',
      selectedTicker: 'MSFT',
      lastUpdated: 160
    });

    const overlappingRemote = {
      ...base,
      positions: { AAPL: { ticker: 'AAPL', shares: 8 } },
      balance: 600
    };
    expect(resolveCloudWorkspaceConflict(base, local, overlappingRemote)).toBeNull();
  });

  it('builds coarse diagnostics and status values without leaking exception text', () => {
    const transactionError = new Error('Transaction journal conflicts with the cloud payload.');
    expect(classifyCloudSyncFailure(transactionError)).toBe('transaction-history-conflict');
    expect(buildCloudSyncFailureDiagnostic({
      operation: 'pull',
      error: transactionError,
      observedRevision: 4
    })).toEqual({
      operation: 'pull',
      outcome: 'conflict',
      reason: 'transaction-history-conflict',
      observedRevision: 4
    });
    expect(buildCloudSyncFailureDiagnostic({
      operation: 'push',
      error: new Error('private server detail'),
      httpStatus: 503,
      expectedRevision: 3,
      outcome: 'error'
    })).toEqual({
      operation: 'push',
      outcome: 'error',
      reason: 'http-server-error',
      httpStatus: 503,
      expectedRevision: 3
    });
    expect(buildCloudSyncStatus(true, true)).toBe('conflict');
    expect(buildCloudSyncStatus(false, true)).toBe('error');
    expect(buildCloudSyncStatus(false, false)).toBe('synced');
  });
});
