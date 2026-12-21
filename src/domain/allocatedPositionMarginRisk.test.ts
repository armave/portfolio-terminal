import { describe, expect, it } from 'vitest';
import { createBlankPortfolioState } from '../store/portfolioDefaults';
import { calculateMarginRiskSnapshot } from './marginRisk';
import { buildAllocatedPositionMarginRiskInput } from './allocatedPositionMarginRisk';
import type { BoardState } from '../types/portfolio';

const now = Date.UTC(2026, 10, 11, 8, 0, 0);

function stateWithPosition(): BoardState {
  const state = createBlankPortfolioState(now);
  state.balance = -200;
  state.cashCushion = { freeCash: 10, holdings: [] };
  state.positions = {
    GOOGL: {
      ticker: 'GOOGL',
      shares: 3,
      currentPrice: 200,
      pt: 250,
      commBuy: 0,
      quoteSource: 'Example',
      quoteUpdatedAt: now,
      quoteDetails: { sourceTimestamp: now, freshness: 'fresh' },
      tranches: [{ qty: 3, price: 100, date: '2026-01-01' }]
    }
  };
  return state;
}

describe('allocated position margin-risk inputs', () => {
  it('uses the selected position allocation and preserves provisional broker-input quality', () => {
    const state = stateWithPosition();
    const input = buildAllocatedPositionMarginRiskInput(
      state,
      'GOOGL',
      state.brokerAssumptions!,
      now,
      60_000
    );
    expect(input).not.toBeNull();
    const result = calculateMarginRiskSnapshot(input!);
    expect(result).toMatchObject({
      status: 'provisional',
      value: {
        riskLevel: 'Elevated',
        quality: 'provisional',
        longExposure: 600,
        marginDebt: 200,
        eligibleCollateralSource: 'configured-assumption'
      }
    });
  });

  it('withholds allocated risk when the existing all-position lot allocation basis is incomplete', () => {
    const state = stateWithPosition();
    state.positions!.GOOGL.tranches = [];
    const input = buildAllocatedPositionMarginRiskInput(
      state,
      'GOOGL',
      state.brokerAssumptions!,
      now,
      60_000
    );
    expect(input?.quality).toBe('incomplete');
    expect(calculateMarginRiskSnapshot(input!)).toMatchObject({
      status: 'unavailable',
      reason: 'Margin-risk inputs are incomplete.'
    });
  });

  it('does not coerce malformed free cash or signed account balance into a valid risk input', () => {
    const malformedCash = stateWithPosition();
    malformedCash.cashCushion = { freeCash: 'unknown' as unknown as number, holdings: [] };
    const cashInput = buildAllocatedPositionMarginRiskInput(
      malformedCash,
      'GOOGL',
      malformedCash.brokerAssumptions!,
      now,
      60_000
    );
    expect(cashInput?.quality).toBe('incomplete');

    const malformedBalance = stateWithPosition();
    malformedBalance.balance = Number.NaN;
    const balanceInput = buildAllocatedPositionMarginRiskInput(
      malformedBalance,
      'GOOGL',
      malformedBalance.brokerAssumptions!,
      now,
      60_000
    );
    expect(balanceInput?.quality).toBe('incomplete');
  });

  it('returns null when the selected position is no longer in the canonical portfolio state', () => {
    const state = stateWithPosition();
    delete state.positions!.GOOGL;
    expect(buildAllocatedPositionMarginRiskInput(
      state,
      'GOOGL',
      state.brokerAssumptions!,
      now,
      60_000
    )).toBeNull();
  });
});
