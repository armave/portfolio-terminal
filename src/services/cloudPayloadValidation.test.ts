import { describe, expect, it } from 'vitest';
import { createPortfolioTransactionEvent } from '../domain/portfolioTransactionJournal';
import {
  assertValidCloudPortfolioPayload,
  normalizeCloudHistoryPayload
} from './cloudPayloadValidation';

describe('cloud portfolio payload validation', () => {
  it('accepts current and legacy partial snapshots', () => {
    expect(() => assertValidCloudPortfolioPayload({
      positions: {},
      cashCushion: { freeCash: '125.50', holdings: [] },
      closedTrades: [],
      brokerAssumptions: {},
      apiKeys: {}
    })).not.toThrow();

    expect(() => assertValidCloudPortfolioPayload({
      holdings: [{ ticker: 'AAPL', tranches: [] }],
      balance: 100
    })).not.toThrow();
  });

  it('accepts signed negative account balances and finite non-negative free cash', () => {
    expect(() => assertValidCloudPortfolioPayload({
      balance: '-250.50',
      cashCushion: { freeCash: '0.00', holdings: [] }
    })).not.toThrow();
  });

  it.each([
    { balance: null },
    { balance: '' },
    { balance: 'N/A' },
    { balance: true },
    { balance: Number.POSITIVE_INFINITY },
    { cashCushion: { freeCash: null, holdings: [] } },
    { cashCushion: { freeCash: '', holdings: [] } },
    { cashCushion: { freeCash: 'NaN', holdings: [] } },
    { cashCushion: { freeCash: true, holdings: [] } },
    { cashCushion: { freeCash: -1, holdings: [] } }
  ])('rejects explicitly malformed financial amounts before cloud adoption: %j', (payload) => {
    expect(() => assertValidCloudPortfolioPayload(payload)).toThrow('Invalid cloud portfolio');
  });

  it('accepts valid transaction journals and rejects malformed journal rows', () => {
    const event = createPortfolioTransactionEvent({
      type: 'trade.buy',
      effectiveAt: Date.parse('2026-11-06T12:00:00Z'),
      ticker: 'AAPL',
      quantity: 1,
      positionQuantityDelta: 1
    });
    expect(() => assertValidCloudPortfolioPayload({ positions: {}, transactionEvents: [event] })).not.toThrow();
    expect(() => assertValidCloudPortfolioPayload({ positions: {}, transactionEvents: [{ id: 'bad', schemaVersion: 99 }] }))
      .toThrow('transaction events');
  });

  it.each([
    { positions: null },
    { positions: { AAPL: null } },
    { cashCushion: [] },
    { cashCushion: { holdings: {} } },
    { closedTrades: {} },
    { apiKeys: [] }
  ])('rejects malformed snapshot containers: %j', (payload) => {
    expect(() => assertValidCloudPortfolioPayload(payload)).toThrow('Invalid cloud portfolio');
  });
});

describe('closed history payload validation', () => {
  it('normalizes a valid partial legacy history without losing its arrays', () => {
    expect(normalizeCloudHistoryPayload({ brokerExecutedTrades: [{ id: 't1' }] })).toEqual({
      brokerExecutedTrades: [{ id: 't1' }],
      cashflows: []
    });
  });

  it('retains the legacy archive-only marker but does not adopt archived candles as broker history', () => {
    expect(normalizeCloudHistoryPayload({
      brokerExecutedTrades: [],
      cashflows: [],
      marketHistory: [{ symbol: 'AAPL', points: [{ timestamp: 1, price: 100 }] }],
      marketHistoryOnly: true
    })).toEqual({
      brokerExecutedTrades: [],
      cashflows: [],
      marketHistoryOnly: true
    });
  });

  it.each([
    null,
    [],
    { brokerExecutedTrades: {} },
    { cashflows: null },
    { marketHistoryOnly: 'true' }
  ])('rejects malformed history payloads: %j', (payload) => {
    expect(() => normalizeCloudHistoryPayload(payload)).toThrow('Invalid cloud history');
  });
});
