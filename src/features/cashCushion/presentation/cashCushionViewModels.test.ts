import { describe, expect, it } from 'vitest';
import {
  buildGuestStockCardViewModels,
  deriveCashCushionActiveTranches,
  deriveGuestAnalystTickerKey,
  summarizeCashCushionFundingMix
} from './cashCushionViewModels';
import type { ActiveBrokerTranche, CashStockHolding, PositionRecord } from '../../../types/portfolio';
import type { GuestCashHolding } from '../../../domain/guestPortfolio';

const tranche = (overrides: Partial<ActiveBrokerTranche> = {}): ActiveBrokerTranche => ({
  id: 'lot-1',
  ticker: 'AAPL',
  name: 'Apple',
  quantity: 10,
  marketPrice: 100,
  averagePrice: 80,
  marketValue: 1000,
  purchasedAt: 1_700_000_000_000,
  ...overrides
});

describe('Cash Cushion derived view models', () => {
  it('uses the guest snapshot for guest tranche inputs and does not read admin classifications', () => {
    const guestTranche = tranche({ id: 'guest-lot', quantity: 3, marketPrice: 12, marketValue: 36 });
    const result = deriveCashCushionActiveTranches({
      guestUserId: 'guest-1',
      guestTranches: [guestTranche],
      executedTrades: [],
      brokerAccountInfo: undefined,
      activeTrancheGuestAssignments: { adminOnly: 'other' },
      activeTrancheTypes: { adminOnly: 'margin' },
      activeTrancheMixes: { adminOnly: { cash: 1, margin: 2 } },
      cashHoldings: [],
      positions: {}
    });
    expect(result.source).toEqual([guestTranche]);
    expect(result.guestAssignments).toEqual({ 'guest-lot': 'guest-1' });
    expect(result.types).toEqual({ 'guest-lot': 'cash' });
    expect(result.mixes).toEqual({});
    expect(result.tranches).toEqual([guestTranche]);
  });

  it('retains prior tranche price/value if no accepted current price is available', () => {
    const previous = tranche({ marketPrice: 91, marketValue: 910 });
    const result = deriveCashCushionActiveTranches({
      guestUserId: 'guest-1',
      guestTranches: [previous],
      executedTrades: [],
      brokerAccountInfo: undefined,
      cashHoldings: [{ ticker: 'AAPL', shares: 10, currentPrice: Number.NaN } as CashStockHolding],
      positions: { AAPL: { ticker: 'AAPL', shares: 10, currentPrice: 0 } as PositionRecord }
    });
    expect(result.tranches[0]).toBe(previous);
    expect(result.tranches[0].marketPrice).toBe(91);
    expect(result.tranches[0].marketValue).toBe(910);
  });

  it('normalizes and sorts the guest analyst ticker key without duplicate symbols', () => {
    expect(deriveGuestAnalystTickerKey([
      { ticker: ' aapl ' }, { ticker: 'MSFT' }, { ticker: 'AAPL' }, { ticker: 'msft ' }
    ])).toBe('AAPL|MSFT');
    expect(deriveGuestAnalystTickerKey([])).toBe('');
  });

  it('builds guest card allocation details only for matching positive cash assignments', () => {
    const holding = {
      ticker: 'AAPL', shares: 3, averagePrice: 10, currentPrice: 12,
      quoteDetails: { changePercent: 1 }
    } as GuestCashHolding;
    const cards = buildGuestStockCardViewModels({
      holdings: [holding],
      activeTranches: [
        tranche({ id: 'cash-a', ticker: 'AAPL', quantity: 3, marketValue: 36 }),
        tranche({ id: 'margin-b', ticker: 'AAPL', quantity: 5, marketValue: 60 }),
        tranche({ id: 'other-guest', ticker: 'AAPL', quantity: 2, marketValue: 24 }),
        tranche({ id: 'other-stock', ticker: 'MSFT', quantity: 1, marketValue: 12 })
      ],
      guestAssignments: { 'cash-a': 'guest-1', 'margin-b': 'guest-1', 'other-guest': 'guest-2' },
      trancheTypes: { 'cash-a': 'cash', 'margin-b': 'margin', 'other-guest': 'cash', 'other-stock': 'cash' },
      trancheMixes: {},
      guestUserId: 'guest-1',
      analystTargets: { AAPL: { status: 'available', targetPrice: 15, analystCount: 3 } }
    });
    expect(cards).toHaveLength(1);
    expect(cards[0].relatedTranches.map(item => item.id)).toEqual(['cash-a']);
    expect(cards[0].relatedTranches[0].assignedShares).toBe(3);
    expect(cards[0].analystTarget).toEqual({ status: 'available', targetPrice: 15, analystCount: 3 });
    expect(cards[0].upside).toBeCloseTo(25);
  });

  it('retains the target and calculates upside when the analyst result is explicitly stale', () => {
    const holding = {
      ticker: 'AAPL', shares: 3, averagePrice: 10, currentPrice: 12
    } as GuestCashHolding;
    const [card] = buildGuestStockCardViewModels({
      holdings: [holding],
      activeTranches: [],
      guestAssignments: {},
      trancheTypes: {},
      trancheMixes: {},
      guestUserId: 'guest-1',
      analystTargets: { AAPL: { status: 'stale', targetPrice: 15, analystCount: 3 } }
    });
    expect(card.analystTarget.status).toBe('stale');
    expect(card.upside).toBeCloseTo(25);
  });

  it('returns loading analyst state and no upside when no current-price evidence is available', () => {
    const holding = {
      ticker: 'AAPL', shares: 2, averagePrice: 10, currentPrice: null
    } as GuestCashHolding;
    const [card] = buildGuestStockCardViewModels({
      holdings: [holding],
      activeTranches: [],
      guestAssignments: {},
      trancheTypes: {},
      trancheMixes: {},
      guestUserId: 'guest-1',
      analystTargets: {}
    });
    expect(card.analystTarget).toEqual({ status: 'loading' });
    expect(card.upside).toBeUndefined();
  });

  it('requires fully priced positive tranche value on both funding sides', () => {
    const result = summarizeCashCushionFundingMix({
      activeTranches: [
        tranche({ id: 'cash-lot', quantity: 10, marketValue: 600 }),
        tranche({ id: 'margin-lot', ticker: 'MSFT', quantity: 10, marketValue: 400 })
      ],
      trancheTypes: { 'cash-lot': 'cash', 'margin-lot': 'margin' },
      trancheMixes: {}
    });
    expect(result?.cashPercent).toBeCloseTo(60);
    expect(result?.marginPercent).toBeCloseTo(40);
  });

  it('does not present a funding ratio when one non-zero tranche is unpriced or invalid', () => {
    for (const marketValue of [null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(summarizeCashCushionFundingMix({
        activeTranches: [
          tranche({ id: 'cash-lot', quantity: 10, marketValue: 600 }),
          tranche({ id: 'missing-lot', ticker: 'MSFT', quantity: 10, marketValue })
        ],
        trancheTypes: { 'cash-lot': 'cash', 'missing-lot': 'margin' },
        trancheMixes: {}
      })).toBeNull();
    }
  });

  it('does not present a funding ratio when either funding side has no positive value', () => {
    expect(summarizeCashCushionFundingMix({
      activeTranches: [tranche({ id: 'cash-only', quantity: 10, marketValue: 100 })],
      trancheTypes: { 'cash-only': 'cash' },
      trancheMixes: {}
    })).toBeNull();
    expect(summarizeCashCushionFundingMix({
      activeTranches: [tranche({ id: 'margin-only', quantity: 10, marketValue: 100 })],
      trancheTypes: { 'margin-only': 'margin' },
      trancheMixes: {}
    })).toBeNull();
  });
});
