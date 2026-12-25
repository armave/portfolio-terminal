import { describe, expect, it, vi } from 'vitest';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import type { ActiveBrokerTranche, GuestTrancheLedgerRecord } from '../types/portfolio';
import {
  buildClosedTradeAllocationUpdate,
  buildClosedTradeGuestLedgerUpsertsForState,
  buildGuestPortfolioPublications,
  getActiveTrancheGuestCashQuantity,
  normalizeLegacyActiveTrancheGuestAssignments
} from './guestPortfolioAssignmentHelpers';

function activeTranche(overrides: Partial<ActiveBrokerTranche> = {}): ActiveBrokerTranche {
  return {
    id: 'AAPL:buy-1',
    ticker: 'AAPL',
    name: 'Apple',
    quantity: 4,
    marketPrice: 120,
    averagePrice: 100,
    marketValue: 480,
    purchasedAt: 10,
    ...overrides
  };
}

function execution(
  id: string,
  side: string,
  quantity: number,
  executedAt: string,
  price: number,
  tradeValue: number,
  profit: number | null = null
): FreedomExecutedTrade {
  return {
    id,
    ticker: 'AAPL',
    side,
    quantity,
    price,
    currency: 'USD',
    executedAt,
    tradeValue,
    profit,
    marginFee: 0,
    commission: 0.1,
    commissionCurrency: 'USD',
    raw: {}
  };
}

const manualGuestAllocation = {
  fundingType: 'cash' as const,
  cashQuantity: 4,
  marginQuantity: 0,
  guestId: 'guest-1',
  assignedAt: 100
};

describe('guest portfolio assignment helpers', () => {
  it('normalizes app-owned sale rows using close-date and proceeds precedence', () => {
    const rows = buildClosedTradeGuestLedgerUpsertsForState({
      closedTrades: [{
        id: 'closed-1',
        ticker: 'AAPL.US',
        shares: 2,
        avgBuyPrice: 90,
        sellPrice: 110,
        sellValue: 0,
        buyDate: '2026-01-02',
        exitDate: '2026-01-05',
        date: '2026-01-04',
        grossProfit: 40,
        commissions: 1,
        marginInterest: 2
      }],
      brokerExecutedTrades: [],
      closedTradeAllocations: {
        'app:closed-1': { ...manualGuestAllocation, cashQuantity: 1 }
      }
    }, 1_000);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      guestId: 'guest-1',
      record: {
        ticker: 'AAPL',
        assignedQuantity: 1,
        averagePrice: 90,
        value: 110
      }
    });
  });

  it('groups adjacent same-ticker broker sells inside the one-hour window', () => {
    const rows = buildClosedTradeGuestLedgerUpsertsForState({
      closedTrades: [],
      brokerExecutedTrades: [
        execution('buy-1', 'buy', 4, '2026-01-02T10:00:00.000Z', 100, 400),
        execution('sell-1', 'sell', 2, '2026-01-03T10:00:00.000Z', 110, 220, 20),
        execution('sell-2', 'sell', 2, '2026-01-03T10:20:00.000Z', 115, 230, 20)
      ],
      activeTrancheGuestAssignments: {},
      activeTrancheGuestAssignmentDetails: {},
      activeTrancheTypes: {},
      activeTrancheMixes: {},
      closedTradeAllocations: { 'broker:sell-1': manualGuestAllocation }
    }, 1_000);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.record).toMatchObject({ assignedQuantity: 4, value: 450 });
  });

  it('keeps non-USD broker sale proceeds unavailable without implicit FX conversion', () => {
    const rows = buildClosedTradeGuestLedgerUpsertsForState({
      closedTrades: [],
      brokerExecutedTrades: [
        execution('buy-1', 'buy', 2, '2026-01-02T10:00:00.000Z', 100, 200),
        { ...execution('sell-1', 'sell', 2, '2026-01-03T10:00:00.000Z', 110, 220, 20), currency: 'EUR' }
      ],
      activeTrancheGuestAssignments: {},
      activeTrancheGuestAssignmentDetails: {},
      activeTrancheTypes: {},
      activeTrancheMixes: {},
      closedTradeAllocations: { 'broker:sell-1': manualGuestAllocation }
    }, 1_000);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.record.value).toBeNull();
  });

  it('backfills legacy active assignment IDs without substituting purchase dates', () => {
    const candidate = activeTranche({ quantity: 3 });
    const result = normalizeLegacyActiveTrancheGuestAssignments({
      activeTrancheGuestAssignments: { [candidate.id]: 'guest-1' },
      activeTrancheGuestAssignmentDetails: {},
      activeTrancheTypes: { [candidate.id]: 'mix' },
      activeTrancheMixes: { [candidate.id]: { cash: 2, margin: 1 } }
    }, [candidate], 1_000);

    expect(result.migrated).toBe(true);
    expect(result.assignmentDetails[candidate.id]).toMatchObject({
      guestId: 'guest-1',
      assignedAt: 1_000,
      assignedQuantity: 2,
      assignmentId: expect.stringMatching(/^legacy-/)
    });
  });

  it('preserves previous guest assignment history when ownership changes', () => {
    expect(buildClosedTradeAllocationUpdate({
      fundingType: 'cash',
      cashQuantity: 3,
      marginQuantity: 0,
      guestId: 'guest-1',
      assignedAt: 100,
      guestAssignments: [{ guestId: 'guest-1', assignedQuantity: 3, assignedAt: 100 }]
    }, 'cash', 2, 0, 'guest-2', () => 1_000)).toEqual({
      fundingType: 'cash',
      cashQuantity: 2,
      marginQuantity: 0,
      guestId: 'guest-2',
      assignedAt: 1_000,
      guestAssignments: [
        { guestId: 'guest-1', assignedQuantity: 3, assignedAt: 100 },
        { guestId: 'guest-2', assignedQuantity: 2, assignedAt: 1_000 }
      ]
    });
  });

  it('retains the original per-record clock calls when backfilling legacy assignment timestamps', () => {
    const getNow = vi.fn()
      .mockReturnValueOnce(11)
      .mockReturnValueOnce(12);
    const result = buildClosedTradeAllocationUpdate({
      fundingType: 'cash',
      cashQuantity: 1,
      marginQuantity: 0,
      guestId: 'guest-old',
      guestAssignments: [{ guestId: 'guest-old', assignedQuantity: 1, assignedAt: 0 }]
    }, 'cash', 1, 0, 'guest-new', getNow);

    expect(getNow).toHaveBeenCalledTimes(2);
    expect(result.guestAssignments).toEqual([
      { guestId: 'guest-old', assignedQuantity: 1, assignedAt: 11 },
      { guestId: 'guest-new', assignedQuantity: 1, assignedAt: 12 }
    ]);
  });

  it('returns only cash-backed quantities for cash, margin, and mixed funding', () => {
    const candidate = activeTranche({ quantity: 5 });
    expect(getActiveTrancheGuestCashQuantity(candidate, {
      activeTrancheTypes: { [candidate.id]: 'cash' }
    })).toBe(5);
    expect(getActiveTrancheGuestCashQuantity(candidate, {
      activeTrancheTypes: { [candidate.id]: 'margin' }
    })).toBe(0);
    expect(getActiveTrancheGuestCashQuantity(candidate, {
      activeTrancheTypes: { [candidate.id]: 'mix' },
      activeTrancheMixes: { [candidate.id]: { cash: 1.5, margin: 3.5 } }
    })).toBe(1.5);
  });

  it('creates separate guest projections and filters ledger updates by guest', () => {
    const candidate = activeTranche();
    const closedRecord: GuestTrancheLedgerRecord = {
      assignmentId: 'closed-1',
      trancheId: 'closed:MSFT',
      ticker: 'MSFT',
      name: 'Microsoft',
      assignedQuantity: 1,
      openQuantity: 0,
      averagePrice: 10,
      purchasedAt: 10,
      assignedAt: 20,
      updatedAt: 30,
      endedAt: 40,
      status: 'closed'
    };
    const current = {
      activeTrancheGuestAssignments: { [candidate.id]: 'guest-1' },
      activeTrancheGuestAssignmentDetails: {
        [candidate.id]: {
          assignmentId: 'active-1',
          guestId: 'guest-1',
          assignedAt: 100,
          assignedQuantity: 3
        }
      },
      activeTrancheTypes: { [candidate.id]: 'cash' as const },
      activeTrancheMixes: {}
    };
    const users = [
      { id: 'guest-1', name: 'Guest 1', role: 'guest' as const, language: 'en' as const, createdAt: '2026-01-01' },
      { id: 'guest-2', name: 'Guest 2', role: 'guest' as const, language: 'en' as const, createdAt: '2026-01-01' }
    ];

    const publications = buildGuestPortfolioPublications(
      users, [candidate], current, [{ guestId: 'guest-2', record: closedRecord }], 1_000
    );
    const guestOne = publications.find((item) => item.guestId === 'guest-1');
    const guestTwo = publications.find((item) => item.guestId === 'guest-2');

    expect(guestOne?.snapshot.tranches).toEqual([expect.objectContaining({
      id: candidate.id, quantity: 4, marketValue: 480
    })]);
    expect(guestOne?.ledgerUpserts).toEqual([expect.objectContaining({
      assignmentId: 'active-1', openQuantity: 4, assignedQuantity: 4, status: 'active'
    })]);
    expect(guestOne?.retainedAssignmentIds).toEqual(['active-1']);
    expect(guestTwo?.snapshot.tranches).toEqual([]);
    expect(guestTwo?.ledgerUpserts).toEqual([closedRecord]);
  });
});
