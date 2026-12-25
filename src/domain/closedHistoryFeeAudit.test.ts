import { describe, expect, it } from 'vitest';
import { createPortfolioTransactionEvent, inspectPortfolioTransactionJournalReplayCoverage } from './portfolioTransactionJournal';
import {
  buildClosedHistoryFeeAuditUpdate,
  verifyClosedHistoryFeeCorrectionParity
} from './closedHistoryFeeAudit';
import type { ClosedTrade } from '../types/portfolio';

const sale = createPortfolioTransactionEvent({
  type: 'trade.sell',
  effectiveAt: Date.parse('2026-01-03T12:00:00.000Z'),
  ticker: 'AAPL',
  quantity: 10,
  positionQuantityDelta: -10
}, { eventId: 'sale-event-1', actor: { type: 'user', id: 'admin' }, source: 'portfolio-store' });

const before: ClosedTrade = {
  id: 'closed-trade-1', transactionEventId: sale.id, ticker: 'AAPL', shares: 10,
  sellDate: '2026-01-03T12:00:00.000Z', feesAndCommissions: 3, totalCommissions: 3,
  marginInterest: 0, marginFee: 0, marginFeeAllocations: {}, netProfit: 97
};
const after: ClosedTrade = {
  ...before, feesAndCommissions: 4, totalCommissions: 4, marginInterest: 1, marginFee: 1,
  marginFeeAllocations: { 'cashflow-1': 0.6, 'cashflow-2': 0.4 }, netProfit: 96, netRealizedGain: 96
};
const cashflows = [{ id: 'cashflow-1' }, { id: 'cashflow-2' }];

describe('Closed History fee correction audit', () => {
  it('records linked immutable history-only evidence with sources and before/after values', () => {
    const result = buildClosedHistoryFeeAuditUpdate([sale], [before], [after], cashflows, 1_800_000_000_000);
    expect(result.rejectedCount).toBe(0);
    expect(result.appendedCount).toBe(1);
    const correction = result.transactionEvents[1];
    expect(correction).toMatchObject({
      type: 'history.correction', actor: { type: 'system' }, source: 'closed-history-fee-allocation',
      relatedEventId: sale.id,
      historyFeeCorrection: {
        kind: 'closed-trade-margin-fee', closedTradeId: before.id, saleEventId: sale.id,
        before: { marginFee: 0, cashflowAllocations: [] },
        after: {
          marginFee: 1, feesAndCommissions: 4, netProfit: 96,
          cashflowAllocations: [
            { cashflowId: 'cashflow-1', amount: 0.6 },
            { cashflowId: 'cashflow-2', amount: 0.4 }
          ]
        }
      }
    });
    expect(correction.positionQuantityDelta).toBeUndefined();
    expect(correction.cashDelta).toBeUndefined();
    expect(inspectPortfolioTransactionJournalReplayCoverage(result.transactionEvents).findings.find(f => f.eventId === correction.id))
      .toMatchObject({ disposition: 'audit-only' });
    expect(verifyClosedHistoryFeeCorrectionParity(result.transactionEvents, result.closedTrades, cashflows).matches).toBe(true);
    expect(Object.isFrozen(correction.historyFeeCorrection?.after.cashflowAllocations)).toBe(true);
  });

  it('rejects duplicate journal IDs while validating structured fee corrections', () => {
    const result = buildClosedHistoryFeeAuditUpdate([sale], [before], [after], cashflows, 1_800_000_000_000);
    const duplicateSale = { ...sale, ticker: 'MSFT' };
    const parity = verifyClosedHistoryFeeCorrectionParity(
      [...result.transactionEvents, duplicateSale], result.closedTrades, cashflows
    );
    expect(parity.matches).toBe(false);
    expect(parity.discrepancies).toContain(`${sale.id}:duplicate-event-id`);
  });

  it('rejects correction history when its canonical closed-trade row is missing', () => {
    const result = buildClosedHistoryFeeAuditUpdate([sale], [before], [after], cashflows, 1_800_000_000_000);
    const parity = verifyClosedHistoryFeeCorrectionParity(result.transactionEvents, [], cashflows);
    expect(parity.matches).toBe(false);
    expect(parity.discrepancies).toContain('closed-trade-1:missing-canonical-trade');
  });

  it('preserves immutable fee audit history after an explicit portfolio reset', () => {
    const result = buildClosedHistoryFeeAuditUpdate([sale], [before], [after], cashflows, 1_800_000_000_000);
    const reset = createPortfolioTransactionEvent({
      type: 'portfolio.reset',
      effectiveAt: Date.parse('2026-01-04T12:00:00.000Z')
    }, {
      eventId: 'reset-after-fee-correction',
      actor: { type: 'user', id: 'admin' },
      source: 'user-reset',
      recordedAt: 1_800_000_000_100
    }, 1_800_000_000_100);
    const parity = verifyClosedHistoryFeeCorrectionParity([...result.transactionEvents, reset], [], []);
    expect(parity.matches).toBe(true);
  });

  it('chains successive fee revisions and rejects an unexpected before-state', () => {
    const first = buildClosedHistoryFeeAuditUpdate([sale], [before], [after], cashflows, 1_800_000_000_000);
    const next = {
      ...after, feesAndCommissions: 3.5, totalCommissions: 3.5, marginInterest: 0.5,
      marginFee: 0.5, marginFeeAllocations: { 'cashflow-2': 0.5 }, netProfit: 96.5, netRealizedGain: 96.5
    };
    const second = buildClosedHistoryFeeAuditUpdate(first.transactionEvents, [after], [next], cashflows, 1_800_000_000_100);
    expect(second.appendedCount).toBe(1);
    expect(second.transactionEvents[2].historyFeeCorrection?.revisionOfEventId).toBe(first.transactionEvents[1].id);
    expect(verifyClosedHistoryFeeCorrectionParity(second.transactionEvents, second.closedTrades, cashflows).matches).toBe(true);
    const stale = { ...after, netProfit: 93 };
    const rejected = buildClosedHistoryFeeAuditUpdate(first.transactionEvents, [stale], [next], cashflows);
    expect(rejected.rejectedCount).toBeGreaterThan(0);
    expect(rejected.closedTrades[0]).toEqual(stale);
  });

  it('leaves unlinked sales and missing source rows unchanged', () => {
    expect(buildClosedHistoryFeeAuditUpdate([], [before], [after], cashflows).closedTrades[0]).toEqual(before);
    const missing = buildClosedHistoryFeeAuditUpdate([sale], [before], [after], [{ id: 'cashflow-1' }]);
    expect(missing.rejectedCount).toBeGreaterThan(0);
    expect(missing.closedTrades[0]).toEqual(before);
  });

  it('marks missing legacy source allocation provenance as unknown, not zero', () => {
    const legacyBefore: ClosedTrade = { ...before, marginFee: 0.8, marginInterest: 0.8 };
    delete legacyBefore.marginFeeAllocations;
    const legacyAfter = { ...after, marginFeeAllocations: { 'cashflow-1': 1, 'cashflow-2': 0 } };
    const result = buildClosedHistoryFeeAuditUpdate([sale], [legacyBefore], [legacyAfter], cashflows, 1_800_000_000_000);
    expect(result.rejectedCount).toBe(0);
    expect(result.transactionEvents[1].historyFeeCorrection?.before.cashflowAllocations).toBeNull();
  });
  it('rejects malformed journal history and retains changed rows without a unique previous trade', () => {
    expect(() => buildClosedHistoryFeeAuditUpdate(
      [{ ...sale, id: '' }] as unknown as typeof sale[],
      [before],
      [after],
      cashflows
    )).toThrow('Portfolio transaction event history is malformed.');

    const { id: _missingId, ...anonymous } = before;
    const unknown = { ...after, id: 'unknown-trade' };
    const result = buildClosedHistoryFeeAuditUpdate(
      [sale],
      [],
      [unknown, anonymous],
      cashflows,
      1_800_000_000_000
    );
    expect(result.rejectedCount).toBe(2);
    expect(result.rejectedTradeIds).toEqual(['unknown-trade', 'row:1']);
    expect(result.closedTrades).toEqual([unknown, anonymous]);

    const duplicatedPrevious = buildClosedHistoryFeeAuditUpdate(
      [sale],
      [before, { ...before, netProfit: 90 }],
      [{ ...after, netProfit: 90 }],
      cashflows
    );
    expect(duplicatedPrevious.rejectedCount).toBeGreaterThan(0);
  });

  it('rejects invalid allocation evidence, duplicate candidate IDs and preserves canonical rows', () => {
    const invalidAllocation: ClosedTrade = {
      ...after,
      marginFeeAllocations: { 'cashflow-1': -1 }
    };
    const invalid = buildClosedHistoryFeeAuditUpdate(
      [sale], [before], [invalidAllocation], cashflows, 1_800_000_000_000
    );
    expect(invalid.rejectedCount).toBe(1);
    expect(invalid.closedTrades[0]).toEqual(before);
    expect(invalid.appendedCount).toBe(0);

    const duplicate = buildClosedHistoryFeeAuditUpdate(
      [sale], [before], [after, { ...after, netProfit: 95 }], cashflows, 1_800_000_000_000
    );
    expect(duplicate.appendedCount).toBe(0);
    expect(duplicate.transactionEvents).toEqual([sale]);
    expect(duplicate.closedTrades).toEqual([before]);
    expect(duplicate.rejectedCount).toBeGreaterThan(0);
  });

  it('normalizes legacy allocations and rejects malformed after-state allocation totals', () => {
    const legacyBefore = {
      ...before,
      marginInterest: 0,
      marginFee: 0,
      marginFeeAllocations: Object.fromEntries(
        Array.from({ length: 501 }, (_, index) => ['legacy-' + index, 0])
      )
    } as ClosedTrade;
    const result = buildClosedHistoryFeeAuditUpdate(
      [sale], [legacyBefore], [after], cashflows, 1_800_000_000_000
    );
    expect(result.appendedCount).toBe(1);
    expect(result.transactionEvents[1].historyFeeCorrection?.before.cashflowAllocations).toEqual([]);

    const malformedAfter = {
      ...after,
      marginFeeAllocations: { 'cashflow-1': 0.4, 'cashflow-2': 0.4 }
    };
    const rejected = buildClosedHistoryFeeAuditUpdate(
      [sale], [before], [malformedAfter], cashflows, 1_800_000_000_000
    );
    expect(rejected.rejectedCount).toBe(1);
    expect(rejected.closedTrades[0]).toEqual(before);
  });

  it('detects invalid correction links, journal deltas, cashflow references and revision lineage', () => {
    const result = buildClosedHistoryFeeAuditUpdate(
      [sale], [before], [after], cashflows, 1_800_000_000_000
    );
    const correction = result.transactionEvents[1];
    const feeCorrection = correction.historyFeeCorrection;
    if (!feeCorrection) throw new Error('Expected a fee correction event.');

    const invalidLink = verifyClosedHistoryFeeCorrectionParity(
      [sale, { ...correction, relatedEventId: 'different-sale' }],
      result.closedTrades,
      cashflows
    );
    expect(invalidLink.discrepancies).toContain('closed-trade-1:invalid-sale-link-or-balance-delta');

    const balanceDelta = verifyClosedHistoryFeeCorrectionParity(
      [sale, { ...correction, cashDelta: 1 }],
      result.closedTrades,
      cashflows
    );
    expect(balanceDelta.discrepancies).toContain('closed-trade-1:invalid-sale-link-or-balance-delta');

    const missingCashflow = verifyClosedHistoryFeeCorrectionParity(
      [sale, {
        ...correction,
        historyFeeCorrection: {
          ...feeCorrection,
          after: {
            ...feeCorrection.after,
            cashflowAllocations: [{ cashflowId: 'missing-cashflow', amount: 1 }]
          }
        }
      }],
      result.closedTrades,
      cashflows
    );
    expect(missingCashflow.discrepancies).toContain('closed-trade-1:cashflow-allocation-mismatch');

    const brokenRevision = verifyClosedHistoryFeeCorrectionParity(
      [sale, {
        ...correction,
        historyFeeCorrection: { ...feeCorrection, revisionOfEventId: 'missing-revision' }
      }],
      result.closedTrades,
      cashflows
    );
    expect(brokenRevision.discrepancies).toContain('closed-trade-1:broken-revision-chain');

    const ambiguous = verifyClosedHistoryFeeCorrectionParity(
      result.transactionEvents,
      [result.closedTrades[0], result.closedTrades[0]],
      cashflows
    );
    expect(ambiguous.discrepancies).toContain('closed-trade-1:ambiguous-canonical-trade-id');

    const mismatchedSnapshot = verifyClosedHistoryFeeCorrectionParity(
      result.transactionEvents,
      [{ ...after, netProfit: 0 }],
      cashflows
    );
    expect(mismatchedSnapshot.discrepancies).toContain('closed-trade-1:canonical-after-state-mismatch');
  });

  it('reports competing correction heads and handles equal-time reset ordering', () => {
    const first = buildClosedHistoryFeeAuditUpdate(
      [sale], [before], [after], cashflows, 1_800_000_000_000
    );
    const alternative: ClosedTrade = {
      ...after,
      feesAndCommissions: 5,
      totalCommissions: 5,
      marginFee: 1,
      marginInterest: 1,
      marginFeeAllocations: { 'cashflow-1': 0.5, 'cashflow-2': 0.5 },
      netProfit: 95,
      netRealizedGain: 95
    };
    const second = buildClosedHistoryFeeAuditUpdate(
      [sale], [before], [alternative], cashflows, 1_800_000_000_100
    );
    const competing = verifyClosedHistoryFeeCorrectionParity(
      [sale, first.transactionEvents[1], second.transactionEvents[1]],
      [alternative],
      cashflows
    );
    expect(competing.discrepancies).toContain('closed-trade-1:competing-revision-heads');

    const resetAtSameTime = createPortfolioTransactionEvent({
      type: 'portfolio.reset',
      effectiveAt: Date.parse('2026-01-04T12:00:00.000Z')
    }, {
      eventId: 'reset-at-correction-time',
      actor: { type: 'user', id: 'admin' },
      source: 'user-reset',
      recordedAt: 1_800_000_000_000
    }, 1_800_000_000_000);
    const afterReset = verifyClosedHistoryFeeCorrectionParity(
      [...first.transactionEvents, resetAtSameTime],
      [],
      []
    );
    expect(afterReset.matches).toBe(true);
  });

});
