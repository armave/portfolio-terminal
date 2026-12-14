import { describe, expect, it } from 'vitest';
import {
  getCashCushionTotal,
  getTotalPortfolioInvested,
  getPortfolioNetSaleProceeds,
  getPortfolioProjectionInputs,
  calculateCombinedMetrics,
  arePortfolioPositionsFinanciallyEqual,
  getPortfolioProjectionTickers,
  getMarketInsightsTicker,
  getMarginPositionMarketSummaries,
  isCurrentMarketInsightsTicker,
  resolvePositionEntryDate,
  getPortfolioProjectionBasisStatus
} from './portfolioSelectors';
import { calculateMarginInterest } from './portfolio';
import { resolveMarginPositionCostBasis, resolveMarginPositionAllocationBasis } from './marginCostBasis';
import type { BoardState } from '../types/portfolio';



describe('market insights ticker selector', () => {
  it('resolves the first tracked position when the Margin desk is in combined view', () => {
    const state = {
      activeView: 'COMBINED',
      positions: {
        AAPL: { ticker: 'AAPL' },
        MSFT: { ticker: 'MSFT' }
      }
    } as unknown as BoardState;

    expect(getMarketInsightsTicker(state)).toBe('AAPL');
    expect(getMarketInsightsTicker({
      ...state,
      positions: {
        AAPL: { ticker: 'AAPL', shares: 10, currentPrice: 105, pt: 110, commBuy: 0 },
        MSFT: { ticker: 'MSFT', shares: 5, currentPrice: 200, pt: 210, commBuy: 0 }
      }
    })).toBe('AAPL');
  });

  it('resolves the active ticker when a single Margin position is selected', () => {
    const state = {
      activeView: 'MSFT',
      positions: {
        AAPL: { ticker: 'AAPL' },
        MSFT: { ticker: 'MSFT' }
      }
    } as unknown as BoardState;

    expect(getMarketInsightsTicker(state)).toBe('MSFT');
  });


  it('recognizes an analyst-target completion for the currently selected ticker', () => {
    const state = {
      activeView: 'GOOGL',
      positions: { GOOGL: { ticker: 'GOOGL' }, AAPL: { ticker: 'AAPL' } }
    } as unknown as BoardState;

    expect(isCurrentMarketInsightsTicker(state, 'googl')).toBe(true);
  });

  it('ignores stale analyst-target completions after the selected ticker changes', () => {
    const state = {
      activeView: 'AAPL',
      positions: { GOOGL: { ticker: 'GOOGL' }, AAPL: { ticker: 'AAPL' } }
    } as unknown as BoardState;

    expect(isCurrentMarketInsightsTicker(state, 'GOOGL')).toBe(false);
  });

  it('does not publish analyst-target completions without a valid current ticker', () => {
    expect(isCurrentMarketInsightsTicker(null, 'GOOGL')).toBe(false);
    expect(isCurrentMarketInsightsTicker(undefined, '')).toBe(false);
  });
});

describe('portfolio selectors', () => {
  it('returns zero for missing portfolio state', () => {
    expect(getTotalPortfolioInvested()).toBe(0);
    expect(getTotalPortfolioInvested(null)).toBe(0);
    expect(getCashCushionTotal()).toBe(0);
    expect(getCashCushionTotal(null)).toBe(0);
  });

  it('sums the cost basis of all open position tranches', () => {
    const state = {
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 5,
          currentPrice: 120,
          pt: 130,
          commBuy: 0,
          tranches: [
            { qty: 2, price: 100 },
            { qty: 3, price: 110 }
          ]
        },
        MSFT: {
          ticker: 'MSFT',
          shares: 1,
          currentPrice: 200,
          pt: 220,
          commBuy: 0,
          tranches: [{ qty: 1, price: 200 }]
        }
      }
    } as unknown as BoardState;

    expect(getTotalPortfolioInvested(state)).toBe(730);
  });

  it('prefers positive current quotes and falls back to positive stored prices', () => {
    const state = {
      cashCushion: {
        freeCash: '2500',
        holdings: [
          { ticker: 'MSFT', shares: 10, price: 400, currentPrice: 420 },
          { ticker: 'AAPL', shares: '2', price: '150' },
          { ticker: 'TSLA', shares: 3, price: 100, currentPrice: 'invalid' },
          { ticker: 'NVDA', shares: 2, price: 200, currentPrice: 0 },
          { ticker: 'AMD', shares: 4, price: -1, currentPrice: null },
          { ticker: 'META', shares: 5, price: 0, currentPrice: Number.NaN }
        ]
      }
    } as unknown as BoardState;

    expect(getCashCushionTotal(state)).toBe(2500 + 4200 + 300 + 300 + 400 + 0 + 0);
  });

  it('does not convert explicitly malformed free cash into a zero collateral input', () => {
    const state = {
      cashCushion: {
        freeCash: null,
        holdings: [{ ticker: 'AAPL', shares: 2, price: 100, currentPrice: 100 }]
      }
    } as unknown as BoardState;

    expect(getCashCushionTotal(state)).toBe(Number.NaN);
  });

  it('does not let invalid share quantities affect collateral value', () => {
    const state = {
      cashCushion: {
        freeCash: 100,
        holdings: [
          { ticker: 'AAPL', shares: 'invalid', price: 100, currentPrice: 100 },
          { ticker: 'MSFT', shares: -3, price: 100, currentPrice: 100 }
        ]
      }
    } as unknown as BoardState;

    expect(getCashCushionTotal(state)).toBe(100);
  });
});


describe('portfolio calculation subscription equality', () => {
  it('ignores live quote-only updates but invalidates target, quantity and lot changes', () => {
    const positions = {
      AAPL: {
        ticker: 'AAPL', shares: 10, currentPrice: 100, pt: 120, commBuy: 2,
        tranches: [{ qty: 10, price: 90 }]
      }
    } as NonNullable<BoardState['positions']>;
    const quoteOnlyUpdate = {
      ...positions,
      AAPL: { ...positions.AAPL!, currentPrice: 105, quoteUpdatedAt: 123 }
    };
    expect(arePortfolioPositionsFinanciallyEqual(positions, quoteOnlyUpdate)).toBe(true);

    expect(arePortfolioPositionsFinanciallyEqual(positions, {
      ...positions,
      AAPL: { ...positions.AAPL!, shares: 9 }
    })).toBe(false);
    expect(arePortfolioPositionsFinanciallyEqual(positions, {
      ...positions,
      AAPL: { ...positions.AAPL!, pt: 125 }
    })).toBe(false);
    expect(arePortfolioPositionsFinanciallyEqual(positions, {
      ...positions,
      AAPL: { ...positions.AAPL!, startDate: '2026-10-01' }
    })).toBe(false);
    expect(arePortfolioPositionsFinanciallyEqual(positions, {
      ...positions,
      AAPL: { ...positions.AAPL!, tranches: [{ qty: 10, price: 91 }] }
    })).toBe(false);
    expect(arePortfolioPositionsFinanciallyEqual(positions, {
      ...positions,
      MSFT: positions.AAPL!
    })).toBe(false);
  });
});

describe('combined metrics canonical accounting inputs', () => {
  it('keeps net target return based on canonical positions when summary uses legacy tranches for displayed margin', () => {
    const rules = {
      broker: 'Freedom Broker Armenia (Tradernet)',
      annualBorrowRate: 0.15,
      dayCountBasis: 365 as const,
      rolloverHour: 4,
      rolloverMinute: 0,
      rolloverTimeZone: 'Asia/Yerevan',
      maintenanceEquityRatio: 0.1,
      stopOutRatio: 0,
      commissionMin: 0,
      commissionPerShare: 0,
      commissionRatePct: 0
    };
    const canonicalTranches = [{ qty: 10, price: 100, days: 10 }];
    const legacyTranches = [{ qty: 10, price: 100, days: 1 }];
    const state = {
      balance: -500,
      realizedMarginCharged: 3,
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 10,
          pt: 120,
          commBuy: 0,
          tranches: canonicalTranches
        }
      }
    } as unknown as BoardState;
    const dailyRate = rules.annualBorrowRate / rules.dayCountBasis;

    const canonicalMetrics = calculateCombinedMetrics(state, rules, ['AAPL'], dailyRate);
    const legacySummaryMetrics = calculateCombinedMetrics(
      state, rules, ['AAPL'], dailyRate, legacyTranches
    );
    const expectedLegacyDisplayInterest = calculateMarginInterest(legacyTranches, {
      dailyRate, marginDebt: 500, totalDebt: 500
    });

    expect(legacySummaryMetrics.totalMarginCharged).toBe(3 + expectedLegacyDisplayInterest);
    expect(legacySummaryMetrics.netPct).toBe(canonicalMetrics.netPct);
  });
});

describe('portfolio projection selectors', () => {
  const rules = {
    broker: 'Freedom Broker Armenia (Tradernet)',
    annualBorrowRate: 0,
    dayCountBasis: 365 as const,
    rolloverHour: 4,
    rolloverMinute: 0,
    rolloverTimeZone: 'Asia/Yerevan',
    maintenanceEquityRatio: 0.1,
    stopOutRatio: 0,
    commissionMin: 0,
    commissionPerShare: 0,
    commissionRatePct: 0
  };

  it('uses the same active ticker or combined ticker scope for post-sale estimates', () => {
    const positions = {
      AAPL: { ticker: 'AAPL', shares: 10, pt: 15 },
      MSFT: { ticker: 'MSFT', shares: 5, pt: 20 }
    };
    expect(getPortfolioProjectionTickers({ activeView: 'COMBINED', positions } as unknown as BoardState))
      .toEqual(['AAPL', 'MSFT']);
    expect(getPortfolioProjectionTickers({ activeView: 'AAPL', positions } as unknown as BoardState))
      .toEqual(['AAPL']);
    expect(getPortfolioProjectionTickers({ activeView: 'MSFT', positions } as unknown as BoardState))
      .toEqual(['MSFT']);
    expect(getPortfolioProjectionTickers({ activeView: 'SETTINGS', positions } as unknown as BoardState))
      .toEqual(['AAPL', 'MSFT']);
  });

  it('sums net target-sale proceeds consistently for combined and selected positions', () => {
    const state = {
      positions: {
        AAPL: { ticker: 'AAPL', shares: 10, pt: 15 },
        MSFT: { ticker: 'MSFT', shares: 5, pt: 20 },
        TSLA: { ticker: 'TSLA', shares: 0, pt: 500 }
      }
    } as unknown as BoardState;
    const commissionRules = { ...rules, commissionMin: 1.5, commissionPerShare: 0.1 };

    expect(getPortfolioNetSaleProceeds(state, commissionRules)).toBe(247);
    expect(getPortfolioNetSaleProceeds(state, commissionRules, ['AAPL'])).toBe(148.5);
    expect(getPortfolioNetSaleProceeds({
      positions: { AAPL: { ticker: 'AAPL', shares: 10, pt: undefined } }
    } as unknown as BoardState, commissionRules)).toBeNull();
  });

  it('derives a single-position projection from the active position and allocated debt', () => {
    const state = {
      activeView: 'AAPL',
      balance: -100,
      realizedMarginCharged: 7,
      startDate: '2026-10-01',
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 10,
          currentPrice: 12,
          pt: 15,
          commBuy: 2,
          startDate: '2026-10-01',
          tranches: [{ qty: 10, price: 10, date: '2026-10-01' }]
        }
      }
    } as unknown as BoardState;

    expect(getPortfolioProjectionInputs(state, rules)).toEqual({
      gross: 50,
      totalComms: 2,
      debtToUse: 100,
      marginChargedToUse: 0,
      entryDate: '2026-10-01',
      dailyRate: 0
    });
  });

  it('derives combined projections with aggregate target, commissions, debt and earliest entry date', () => {
    const state = {
      activeView: 'COMBINED',
      balance: -300,
      realizedMarginCharged: 4,
      startDate: '2026-10-15',
      positions: {
        AAPL: {
          ticker: 'AAPL',
          shares: 10,
          currentPrice: 12,
          pt: 15,
          commBuy: 2,
          tranches: [{ qty: 10, price: 10, date: '2026-10-05' }]
        },
        MSFT: {
          ticker: 'MSFT',
          shares: 10,
          currentPrice: 21,
          pt: 22,
          commBuy: 3,
          tranches: [{ qty: 10, price: 20, date: '2026-10-01' }]
        }
      }
    } as unknown as BoardState;

    expect(getPortfolioProjectionInputs(state, rules)).toEqual({
      gross: 70,
      totalComms: 5,
      debtToUse: 300,
      marginChargedToUse: 4,
      entryDate: '2026-10-01',
      dailyRate: 0
    });
  });

  it('requires complete quantity-matched open lots for selected-position projection returns and fees', () => {
    const state = {
      activeView: 'AAPL',
      balance: -300,
      positions: {
        AAPL: {
          ticker: 'AAPL', shares: 10, pt: 15, commBuy: 2,
          tranches: [{ qty: 10, price: 10 }]
        },
        MSFT: {
          ticker: 'MSFT', shares: 5, pt: 20, commBuy: 1,
          tranches: [{ qty: 5, price: 20 }]
        }
      }
    } as unknown as BoardState;
    const positions = state.positions!;

    expect(getPortfolioProjectionBasisStatus(state)).toEqual({ status: 'available', reason: null });
    expect(getPortfolioProjectionBasisStatus({
      ...state,
      positions: {
        ...positions,
        AAPL: { ...positions.AAPL, tranches: [] }
      }
    } as unknown as BoardState)).toMatchObject({
      status: 'unavailable',
      reason: 'open-lots-unavailable'
    });
    expect(getPortfolioProjectionBasisStatus({
      ...state,
      positions: {
        ...positions,
        AAPL: { ...positions.AAPL, tranches: [{ qty: 9, price: 10 }] }
      }
    } as unknown as BoardState)).toMatchObject({
      status: 'unavailable',
      reason: 'lot-quantity-mismatch'
    });
    expect(getPortfolioProjectionBasisStatus({
      ...state,
      positions: {
        ...positions,
        MSFT: { ...positions.MSFT, tranches: [] }
      }
    } as unknown as BoardState)).toMatchObject({
      status: 'unavailable',
      reason: 'portfolio-open-lots-incomplete'
    });
  });

  it('validates all open lots in combined projections and distinguishes a no-position state', () => {
    const state = {
      activeView: 'COMBINED',
      positions: {
        AAPL: { ticker: 'AAPL', shares: 10, pt: 15, tranches: [{ qty: 10, price: 10 }] },
        MSFT: { ticker: 'MSFT', shares: 5, pt: 20, tranches: [{ qty: 5, price: 20 }] }
      }
    } as unknown as BoardState;
    const positions = state.positions!;

    expect(getPortfolioProjectionBasisStatus(state)).toEqual({ status: 'available', reason: null });
    expect(getPortfolioProjectionBasisStatus({
      ...state,
      positions: {
        ...positions,
        MSFT: { ...positions.MSFT, tranches: [{ qty: 4, price: 20 }] }
      }
    } as unknown as BoardState)).toMatchObject({
      status: 'unavailable',
      reason: 'portfolio-open-lots-incomplete'
    });
    expect(getPortfolioProjectionBasisStatus({
      activeView: 'COMBINED',
      positions: { AAPL: { ticker: 'AAPL', shares: 0, pt: 15, tranches: [] } }
    } as unknown as BoardState)).toEqual({ status: 'not-applicable', reason: null });
  });

  it('preserves the earliest-date and legacy tranche date rules in the domain selector', () => {
    expect(resolvePositionEntryDate([
      { date: '22 Oct' },
      { date: '2026-10-20' },
      { acquiredAt: Date.parse('2026-10-19T12:00:00Z') }
    ], '2026-10-28', new Date('2026-10-30T12:00:00Z'))).toBe('2026-10-19');
  });
});


describe('Combined Margin position market summaries', () => {
  it('calculates market value, weighted average entry and gross unrealized P&L from open lots', () => {
    const rows = getMarginPositionMarketSummaries({
      AAPL: {
        ticker: 'AAPL', shares: 10, currentPrice: 120, pt: 135,
        tranches: [{ qty: 4, price: 100 }, { qty: 6, price: 110 }]
      }
    } as unknown as BoardState['positions']);
    expect(rows).toEqual([{
      ticker: 'AAPL', shares: 10, costBasis: 1_060, averageEntryPrice: 106,
      marketPrice: 120, marketValue: 1_200, unrealizedPnl: 140,
      unrealizedPnlPct: (140 / 1_060) * 100, targetPrice: 135
    }]);
  });

  it('keeps missing quotes and incomplete cost basis unavailable', () => {
    const rows = getMarginPositionMarketSummaries({
      AAPL: { ticker: 'AAPL', shares: 5, currentPrice: null, pt: 125, tranches: [{ qty: 5, price: 100 }] },
      MSFT: { ticker: 'MSFT', shares: 2, currentPrice: 60, pt: 70, tranches: [{ qty: 2, price: Number.NaN }] }
    } as unknown as BoardState['positions']);
    expect(rows[0]).toMatchObject({ marketPrice: null, marketValue: null, unrealizedPnl: null });
    expect(rows[1]).toMatchObject({ marketValue: 120, costBasis: null, averageEntryPrice: null, unrealizedPnl: null });
  });

  it('omits non-open positions and does not infer absent cost basis', () => {
    const rows = getMarginPositionMarketSummaries({
      AAPL: { ticker: 'AAPL', shares: 0, currentPrice: 100, tranches: [{ qty: 1, price: 90 }] },
      NVDA: { ticker: 'NVDA', shares: 2, currentPrice: 50, tranches: [] }
    } as unknown as BoardState['positions']);
    expect(rows).toHaveLength(1);
    expect(rows[0].costBasis).toBeNull();
    expect(rows[0].unrealizedPnl).toBeNull();
  });

});

describe('Margin cost-basis completeness and allocation', () => {
  it('resolves invested-cost weights only from quantity-matched lots', () => {
    const positions = {
      AAPL: { ticker: 'AAPL', shares: 10, currentPrice: 120, pt: 135, commBuy: 0, tranches: [{ qty: 4, price: 100 }, { qty: 6, price: 110 }] },
      MSFT: { ticker: 'MSFT', shares: 5, currentPrice: 210, pt: 220, commBuy: 0, tranches: [{ qty: 5, price: 200 }] },
      CLOSED: { ticker: 'CLOSED', shares: 0, currentPrice: 50, pt: 55, commBuy: 0, tranches: [] }
    } as NonNullable<BoardState['positions']>;
    expect(resolveMarginPositionCostBasis(positions.AAPL)).toMatchObject({
      status: 'complete', shares: 10, totalQuantity: 10, costBasis: 1_060, averageEntryPrice: 106
    });
    const allocation = resolveMarginPositionAllocationBasis(positions, 'AAPL');
    expect(allocation).toMatchObject({ status: 'complete', selectedCostBasis: 1_060, portfolioCostBasis: 2_060 });
    expect(allocation.selectedWeight).toBeCloseTo(1_060 / 2_060, 12);
  });

  it('keeps missing, malformed or mismatched selected basis unavailable', () => {
    const basePosition = { ticker: 'AAPL', shares: 5, currentPrice: 50, pt: 60, commBuy: 0 };
    expect(resolveMarginPositionCostBasis({ ...basePosition, tranches: [] }))
      .toMatchObject({ status: 'unavailable', costBasis: null, reason: 'open-lots-unavailable' });
    expect(resolveMarginPositionCostBasis({ ...basePosition, tranches: [{ qty: 5, price: Number.NaN }] }))
      .toMatchObject({ status: 'unavailable', costBasis: null, reason: 'invalid-open-lot' });
    expect(resolveMarginPositionCostBasis({ ...basePosition, tranches: [{ qty: 4, price: 100 }] }))
      .toMatchObject({ status: 'unavailable', costBasis: null, reason: 'lot-quantity-mismatch' });
  });

  it('invalidates every selected allocation when another open position has incomplete lots', () => {
    const positions = {
      AAPL: { ticker: 'AAPL', shares: 10, currentPrice: 120, pt: 130, commBuy: 0, tranches: [{ qty: 10, price: 100 }] },
      MSFT: { ticker: 'MSFT', shares: 5, currentPrice: 200, pt: 220, commBuy: 0, tranches: [] }
    } as NonNullable<BoardState['positions']>;
    expect(resolveMarginPositionAllocationBasis(positions, 'AAPL')).toMatchObject({
      status: 'unavailable', selectedCostBasis: 1_000, portfolioCostBasis: null,
      selectedWeight: null, reason: 'portfolio-open-lots-incomplete'
    });
  });

  it('does not silently exclude zero-share records that still retain lots from the allocation denominator', () => {
    const positions = {
      AAPL: { ticker: 'AAPL', shares: 10, currentPrice: 120, pt: 130, commBuy: 0, tranches: [{ qty: 10, price: 100 }] },
      MSFT: { ticker: 'MSFT', shares: 0, currentPrice: 200, pt: 220, commBuy: 0, tranches: [{ qty: 2, price: 200 }] }
    } as NonNullable<BoardState['positions']>;
    expect(resolveMarginPositionAllocationBasis(positions, 'AAPL')).toMatchObject({
      status: 'unavailable',
      selectedWeight: null,
      reason: 'zero-share-position-retains-lots'
    });
  });
});
