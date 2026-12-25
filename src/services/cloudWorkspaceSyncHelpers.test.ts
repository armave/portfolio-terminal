import { describe, expect, it } from 'vitest';
import type { PortfolioState } from '../types/portfolio';
import {
  areCloudStatePayloadsEqual,
  buildCloudSyncFailureDiagnostic,
  buildCloudSyncStatus,
  canonicalCloudStateValue,
  classifyCloudSyncFailure,
  cloudStateFingerprint,
  getCloudErrorMessage,
  hasAesGcmV2Envelope,
  isCloudRevisionNewer,
  isCloudRevisionUnchanged,
  isRecord,
  isValidCloudRevision,
  prepareCloudStateSnapshot,
  resolveCloudWorkspaceConflict
} from './cloudWorkspaceSyncHelpers';

describe('cloud workspace payload helpers', () => {
  it('retains shared sync primitive exports for compatibility', () => {
    expect(isRecord({ value: 1 })).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(getCloudErrorMessage(new Error('sync error'))).toBe('sync error');
    expect(getCloudErrorMessage({ message: 'remote error' })).toBe('remote error');
  });

  it('retains the complete conflict and revision compatibility surface', () => {
    const base = {
      positions: { AAPL: { shares: 10 } },
      balance: 500,
      activeView: 'AAPL',
      selectedTicker: 'AAPL',
      lastUpdated: 100
    };
    const equivalent = { ...base, lastUpdated: 200 };
    expect(areCloudStatePayloadsEqual(base, equivalent)).toBe(true);
    expect(canonicalCloudStateValue([1, 2])).not.toBe(canonicalCloudStateValue([2, 1]));
    expect(cloudStateFingerprint(base)).toBe(cloudStateFingerprint(equivalent));

    const local = {
      ...base,
      positions: { AAPL: { shares: 12 } },
      balance: 450,
      activeView: 'BALANCE',
      lastUpdated: 150
    };
    const remote = { ...base, selectedTicker: 'MSFT', lastUpdated: 160 };
    expect(resolveCloudWorkspaceConflict(base, local, remote)).toMatchObject({
      positions: { AAPL: { shares: 12 } },
      balance: 450,
      activeView: 'BALANCE',
      selectedTicker: 'MSFT',
      lastUpdated: 160
    });

    expect(isValidCloudRevision(2)).toBe(true);
    expect(isCloudRevisionNewer(3, 2)).toBe(true);
    expect(isCloudRevisionUnchanged(2, 2)).toBe(true);
    expect(hasAesGcmV2Envelope('aesgcm:v2:nonce:ciphertext')).toBe(true);
    const error = new Error('Transaction journal conflicts with cloud payload.');
    expect(classifyCloudSyncFailure(error)).toBe('transaction-history-conflict');
    expect(buildCloudSyncFailureDiagnostic({
      operation: 'pull',
      error,
      observedRevision: 2
    })).toMatchObject({
      outcome: 'conflict',
      reason: 'transaction-history-conflict',
      observedRevision: 2
    });
    expect(buildCloudSyncStatus(true, false)).toBe('conflict');
  });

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
});
