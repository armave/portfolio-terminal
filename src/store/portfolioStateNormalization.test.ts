import { describe, expect, it } from 'vitest';
import { createBlankPortfolioState } from './portfolioDefaults';
import { createPortfolioTransactionEvent } from '../domain/portfolioTransactionJournal';
import { initializePortfolioState, normalizePortfolioState } from './portfolioStateNormalization';
import type { PortfolioState } from '../types/portfolio';

describe('portfolio state hydration and normalization', () => {
  it('keeps only validated broker-report Net Assets observations during hydration', () => {
    const valid = {
      reportDate: '2026-12-22',
      timestamp: Date.parse('2026-12-22T00:00:00.000Z'),
      netAssets: 0,
      currency: 'USD',
      source: 'tradenet-broker-report',
      reportType: 'account_at_end',
      timePeriod: '23:59:59',
      receivedAt: 1_800_000_000_000
    };
    const raw = createBlankPortfolioState(1_800_000_000_000);
    raw.brokerNetAssetsHistory = [
      valid,
      { ...valid, source: 'app-derived' },
      { ...valid, reportDate: '2026-02-30', timestamp: 1 }
    ] as unknown as PortfolioState['brokerNetAssetsHistory'];
    const normalized = normalizePortfolioState(raw, {
      deviceActiveView: null,
      today: '2026-12-22',
      now: () => 1_800_000_000_000,
      createTransactionEvent: createPortfolioTransactionEvent
    });
    expect(normalized.brokerNetAssetsHistory).toEqual([valid]);
  });

  it('preserves broker-report history beyond 1,095 observations during portfolio hydration', () => {
    const history = Array.from({ length: 1_100 }, (_, index) => {
      const timestamp = Date.UTC(2020, 0, 1) + index * 86_400_000;
      const reportDate = new Date(timestamp).toISOString().slice(0, 10);
      return {
        reportDate,
        timestamp,
        netAssets: index,
        currency: 'USD' as const,
        source: 'tradenet-broker-report' as const,
        reportType: 'account_at_end' as const,
        timePeriod: '23:59:59' as const,
        receivedAt: timestamp + 1
      };
    });
    const raw = createBlankPortfolioState(1_800_000_000_000);
    raw.brokerNetAssetsHistory = history;

    const normalized = normalizePortfolioState(raw, {
      deviceActiveView: null,
      today: '2026-12-22',
      now: () => 1_800_000_000_000,
      createTransactionEvent: createPortfolioTransactionEvent
    });

    const normalizedHistory = normalized.brokerNetAssetsHistory || [];
    expect(normalizedHistory).toHaveLength(1_100);
    expect(normalizedHistory[0]).toEqual(history[0]);
    expect(normalizedHistory[1_099]).toEqual(history[1_099]);
  });

  it('migrates holdings-only legacy snapshots but keeps device navigation local', () => {
    const saved = {
      activeView: 'RISK',
      holdings: [{
        ticker: 'AAPL',
        isMargin: true,
        currentPrice: 110,
        analystTarget: 120,
        tranches: [{ id: 'legacy-lot', shares: 2, entryPrice: 100, purchaseDate: '2025-01-02' }]
      }]
    } as unknown as Partial<PortfolioState>;
    const result = initializePortfolioState({
      saved, savedRules: null, refreshInterval: 30_000, deviceActiveView: null,
      now: Date.parse('2026-12-22T00:00:00.000Z'), today: '2026-12-22'
    });

    expect(result.state.positions.AAPL?.shares).toBe(2);
    expect(result.state.activeView).toBe('AAPL');
    expect(result.activeViewToPersist).toBe('AAPL');
  });

  it('treats an explicitly empty canonical positions map as authoritative', () => {
    const saved = {
      positions: {},
      holdings: [{
        ticker: 'MSFT',
        isMargin: true,
        currentPrice: 400,
        analystTarget: 440,
        tranches: [{ id: 'legacy-lot', shares: 3, entryPrice: 350, purchaseDate: '2025-01-02' }]
      }]
    } as unknown as Partial<PortfolioState>;
    const result = initializePortfolioState({
      saved, savedRules: null, refreshInterval: 60_000, deviceActiveView: 'BALANCE',
      now: 1_800_000_000_000, today: '2026-12-22'
    });

    expect(result.state.positions).toEqual({});
    expect(result.state.holdings).toEqual([]);
    expect(result.state.activeView).toBe('BALANCE');
    expect(result.activeViewToPersist).toBeNull();
  });

  it('normalizes canonical position keys and rebuilds the compatibility holdings projection', () => {
    const raw = createBlankPortfolioState(1_800_000_000_000);
    raw.positions = {
      'aapl': {
        ticker: ' aapl ', shares: 3, currentPrice: 100, pt: 120, commBuy: 1,
        startDate: '2026-01-01',
        tranches: [{ qty: 3, price: 90, date: '2026-01-01' }]
      }
    };
    const result = normalizePortfolioState(raw, { deviceActiveView: null, today: '2026-12-22', now: () => 1_800_000_000_000, createTransactionEvent: createPortfolioTransactionEvent });

    expect(result.positions.AAPL?.shares).toBe(3);
    expect(result.positions.aapl).toBeUndefined();
    expect(result.holdings).toHaveLength(1);
    expect(result.holdings[0]?.ticker).toBe('AAPL');
  });

  it('preserves an explicitly malformed cash container as unavailable instead of coercing it to zero', () => {
    const raw = createBlankPortfolioState(1_800_000_000_000);
    raw.cashBalance = 250;
    raw.cashCushion = null as unknown as PortfolioState['cashCushion'];
    const result = normalizePortfolioState(raw, { deviceActiveView: null, today: '2026-12-22', now: () => 1_800_000_000_000, createTransactionEvent: createPortfolioTransactionEvent });

    expect(result.cashCushion.freeCash).toBeNull();
    expect(result.cashBalance).toBeNull();
  });
});
