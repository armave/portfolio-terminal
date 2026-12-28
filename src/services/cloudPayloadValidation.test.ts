import { describe, expect, it } from 'vitest';
import { createPortfolioTransactionEvent } from '../domain/portfolioTransactionJournal';
import type { MarketHistoryArchiveEntry } from './marketHistoryArchive';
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

  it.each([
    null,
    [],
    { brokerExecutedTrades: {} },
    { cashflows: null }
  ])('rejects malformed history payloads: %j', (payload) => {
    expect(() => normalizeCloudHistoryPayload(payload)).toThrow('Invalid cloud history');
  });
});


describe('encrypted cloud daily market history validation', () => {
  const entry: MarketHistoryArchiveEntry = {
    schemaVersion: 1,
    instrument: {
      id: 'EQUITY:US:AAPL',
      symbol: 'AAPL',
      exchange: 'US',
      assetType: 'EQUITY',
      quoteCurrency: 'USD',
      aliases: [],
      providerSymbols: {}
    },
    interval: '1D',
    provider: 'FINNHUB',
    receivedAt: 1_800_000_000_000,
    quality: 'complete',
    coverageRanges: [{ startAt: 1_799_000_000_000, endAt: 1_800_000_000_000 }],
    points: [{
      timestamp: 1_800_000_000_000,
      price: 100,
      open: 99,
      high: 102,
      low: 98,
      volume: 1_000
    }],
    issues: []
  };

  it('preserves the optional market archive while retaining existing broker report arrays', () => {
    expect(normalizeCloudHistoryPayload({
      brokerExecutedTrades: [{ id: 'trade-1' }],
      cashflows: [{ id: 'cashflow-1' }],
      marketHistory: [entry]
    })).toEqual({
      brokerExecutedTrades: [{ id: 'trade-1' }],
      cashflows: [{ id: 'cashflow-1' }],
      marketHistory: [entry]
    });
  });

  it('preserves the explicit archive-only marker without treating it as broker history', () => {
    expect(normalizeCloudHistoryPayload({
      marketHistory: [entry],
      marketHistoryOnly: true
    })).toEqual({
      brokerExecutedTrades: [],
      cashflows: [],
      marketHistory: [entry],
      marketHistoryOnly: true
    });
    expect(() => normalizeCloudHistoryPayload({
      marketHistory: [entry],
      marketHistoryOnly: 'true'
    })).toThrow('market-history-only marker must be boolean');
  });

  it('keeps legacy broker-report payloads backward compatible', () => {
    expect(normalizeCloudHistoryPayload({
      brokerExecutedTrades: [{ id: 'trade-1' }],
      cashflows: []
    })).toEqual({
      brokerExecutedTrades: [{ id: 'trade-1' }],
      cashflows: []
    });
  });

  it.each([
    [{ ...entry, interval: '1H' }],
    [{ ...entry, points: [{ timestamp: 1_800_000_000_000, price: Number.NaN }] }],
    [{ ...entry, coverageRanges: [] }],
    [null]
  ])('rejects malformed or unsupported archived market history: %j', (marketHistory) => {
    expect(() => normalizeCloudHistoryPayload({
      brokerExecutedTrades: [],
      cashflows: [],
      marketHistory
    })).toThrow('Invalid cloud history: market history archive is malformed.');
  });
});
