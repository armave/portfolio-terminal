import { describe, expect, it } from 'vitest';
import {
  buildHoldingsProjection,
  migrateLegacyCloudHoldingsToPositions,
  migrateLegacyHoldingsToPositions
} from './portfolioMigrations';
import type { Holding, PortfolioState, PositionRecord, Tranche } from '../types/portfolio';

function holding(ticker: string, tranches: unknown, extras: Record<string, unknown> = {}): Holding {
  return {
    ticker,
    isMargin: true,
    tranches: tranches as Tranche[],
    ...extras
  } as unknown as Holding;
}

function position(ticker: string, extras: Partial<PositionRecord> = {}): PositionRecord {
  return {
    ticker,
    shares: 1,
    currentPrice: 100,
    pt: 110,
    commBuy: 0,
    ...extras
  };
}

describe('legacy portfolio migrations', () => {
  it('imports only valid legacy lots and preserves existing canonical positions', () => {
    const existing = position('TSLA');
    const imported = migrateLegacyHoldingsToPositions(
      { TSLA: existing },
      [
        null as unknown as Holding,
        holding('   ', []),
        holding('TSLA', [{ shares: 4, entryPrice: 50 }]),
        holding('AAPL', [
          { shares: -1, entryPrice: 10, purchaseDate: '2025-01-01' },
          { shares: 2, entryPrice: 0, purchaseDate: '2025-01-02' }
        ]),
        holding('NVDA', [
          { shares: 2, entryPrice: 10, purchaseDate: '2025-02-01' },
          { shares: 1, entryPrice: 20, purchaseDate: '2025-01-01' }
        ], { currentPrice: 0, analystTarget: 0 }),
        holding('AMD', [
          { shares: 1, entryPrice: 100, purchaseDate: '' }
        ], { currentPrice: 'unavailable', analystTarget: 120 }),
        holding('NVDA', [{ shares: 50, entryPrice: 1, purchaseDate: '2024-01-01' }])
      ],
      '2025-03-01'
    );

    expect(imported.TSLA).toBe(existing);
    expect(imported.AAPL).toBeUndefined();
    expect(imported.NVDA).toMatchObject({
      ticker: 'NVDA',
      shares: 3,
      currentPrice: 40 / 3,
      pt: 14.67,
      startDate: '2025-01-01',
      tranches: [
        { qty: 2, price: 10, date: '2025-02-01' },
        { qty: 1, price: 20, date: '2025-01-01' }
      ]
    });
    expect(imported.AMD).toMatchObject({
      ticker: 'AMD',
      shares: 1,
      currentPrice: 100,
      pt: 120,
      startDate: '2025-03-01'
    });
  });

  it('handles missing source maps and non-array legacy holdings without inventing positions', () => {
    const imported = migrateLegacyHoldingsToPositions(
      null as unknown as Record<string, PositionRecord>,
      null as unknown as Holding[],
      '2025-04-01'
    );
    expect(imported).toEqual({});
    expect(migrateLegacyHoldingsToPositions({}, [], '2025-04-01')).toEqual({});
  });

  it('projects canonical positions using the first matching legacy metadata row', () => {
    const projected = buildHoldingsProjection(
      {
        AAPL: position('AAPL', {
          pt: 125,
          startDate: '2024-01-01',
          tranches: [
            { qty: 0, price: 0, date: '' },
            { qty: 2, price: 50, date: '2025-02-01' }
          ]
        }),
        TSLA: position('TSLA', { tranches: undefined, startDate: undefined })
      },
      [
        holding(' aapl ', [], { notes: 'first legacy row' }),
        holding('AAPL', [], { notes: 'later duplicate is ignored' }),
        holding('', [])
      ],
      '2026-12-25'
    );

    expect(projected).toHaveLength(2);
    expect(projected[0]).toMatchObject({
      ticker: 'AAPL',
      notes: 'first legacy row',
      isMargin: true,
      currentPrice: 100,
      analystTarget: 125,
      tranches: [
        { id: 'AAPL-0', shares: 0, entryPrice: 0, purchaseDate: '2024-01-01', targetPrice: 125 },
        { id: 'AAPL-1', shares: 2, entryPrice: 50, purchaseDate: '2025-02-01', targetPrice: 125 }
      ]
    });
    expect(projected[1]?.tranches).toEqual([]);
  });

  it('uses fallback dates and tolerates non-array legacy projection metadata', () => {
    const projected = buildHoldingsProjection(
      { AAPL: position('AAPL', { tranches: [{ qty: 1, price: 2, date: '' }], startDate: undefined }) },
      null as unknown as Holding[],
      '2026-12-25'
    );
    expect(projected[0]?.tranches[0]?.purchaseDate).toBe('2026-12-25');
  });

  it('upgrades legacy cloud holdings without resurrecting positions closed after their last purchase', () => {
    const closedAt = Date.parse('2025-01-02T00:00:00.000Z');
    const cloud = {
      holdings: [
        null as unknown as Holding,
        holding(' ', []),
        holding('MSFT', [{ shares: 2, entryPrice: 20, purchaseDate: '2025-01-03' }]),
        holding('AAPL', [{ shares: 1, entryPrice: 10, purchaseDate: '2025-01-01' }]),
        holding('AAPL', [{ shares: 2, entryPrice: 20, purchaseDate: '2025-01-03' }]),
        holding('AMZN', [{ shares: 3, entryPrice: 30, purchaseDate: '2025-01-01' }]),
        holding('GOOG', []),
        holding('META', [{ shares: 1, entryPrice: 10, purchaseDate: 'invalid-date' }])
      ]
    } as unknown as Partial<PortfolioState>;
    const local = {
      positions: { MSFT: position('MSFT') },
      closedTrades: [
        { ticker: 'AAPL', closedAt },
        { ticker: 'GOOG', exitDate: '2025-01-02T00:00:00.000Z' },
        { ticker: 'META', sellDate: '2025-01-02T00:00:00.000Z' },
        null
      ]
    } as unknown as Partial<PortfolioState>;

    const migrated = migrateLegacyCloudHoldingsToPositions(cloud, local, '2025-04-01');
    expect(migrated.holdings).toBe(cloud.holdings);
    expect(migrated.positions).toMatchObject({
      MSFT: { shares: 1 },
      AAPL: { shares: 2, startDate: '2025-01-03' },
      AMZN: { shares: 3 }
    });
    expect(migrated.positions?.GOOG).toBeUndefined();
    expect(migrated.positions?.META).toBeUndefined();
  });

  it('keeps an explicitly present positions property authoritative and handles absent arrays', () => {
    const explicit = { positions: {}, holdings: [holding('AAPL', [{ shares: 1, entryPrice: 1 }])] };
    expect(migrateLegacyCloudHoldingsToPositions(explicit, {})).toBe(explicit);

    const empty = migrateLegacyCloudHoldingsToPositions(
      { holdings: null } as unknown as Partial<PortfolioState>,
      { closedTrades: null } as unknown as Partial<PortfolioState>,
      '2026-12-25'
    );
    expect(empty.positions).toEqual({});
  });
});
