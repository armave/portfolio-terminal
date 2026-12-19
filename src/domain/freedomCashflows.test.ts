import { describe, expect, it } from "vitest";
import {
  isFreedomCashflowRow,
  parseFreedomCashflowDate,
  getFreedomCashflowRefreshStartDate,
  hasConflictingCashflowDirectionEvidence,
  hasExplicitSignedCashflowAmount,
  hasLegacyTradeCashDirectionEvidence,
  mergeFreedomCashflowRows,
  normalizeFreedomCashflowRows,
  normalizeSavedFreedomCashflows,
  type NormalizedFreedomCashflow
} from "./freedomCashflows";

describe("Freedom cashflow normalization", () => {
  it("normalizes nested broker envelopes and common operation aliases", () => {
    const rows = normalizeFreedomCashflowRows({
      ok: true,
      provider: "Freedom TradeNet",
      data: {
        result: {
          cash_flows: [{
            operation_id: 4812,
            operation_date: "2026-10-30T10:20:00Z",
            operation_type: "Margin Fee",
            amount: "-12,45",
            curr: "USD",
            comment: "Negative cash balance fee"
          }]
        }
      }
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "freedom-4812",
      date: "2026-10-30T10:20:00Z",
      type: "Margin Fee",
      amount: -12.45,
      currency: "USD",
      description: "Negative cash balance fee"
    });
    expect(rows[0].raw.operation_id).toBe("4812");
  });

  it("normalizes legacy persisted rows without changing broker IDs or requiring raw fields", () => {
    expect(normalizeSavedFreedomCashflows([
      { id: "freedom-100", date: "2026-10-30", type: "Margin Fee", amount: "-1.25", currency: "USD" },
      { id: "legacy-200", date: "2026-10-29", type: "Deposit", amount: 10, raw: { legacy: 7 } },
      { id: "bad-row", date: "not-a-date", type: "Fee", amount: 2 }
    ])).toEqual([
      { id: "freedom-100", date: "2026-10-30", type: "Margin Fee", amount: -1.25, currency: "USD", raw: {} },
      { id: "legacy-200", date: "2026-10-29", type: "Deposit", amount: 10, raw: { legacy: "7" } }
    ]);
  });

  it("assigns a Freedom source ID when a broker row has no operation ID", () => {
    const rows = normalizeFreedomCashflowRows({
      cashflows: [{
        operation_date: "2026-10-30",
        operation_type: "Margin Fee",
        amount: "-4.25",
        curr: "USD"
      }]
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].id.startsWith("freedom-")).toBe(true);
    expect(rows[0].identityQuality).toBe('fallback');
    expect(isFreedomCashflowRow(rows[0])).toBe(false);
  });

  it("does not treat legacy file-import IDs as broker fee sources", () => {
    expect(isFreedomCashflowRow({ id: "freedom-4812" })).toBe(true);
    expect(isFreedomCashflowRow({ id: "freedom-2026-11-03|margin fee|-1.00000000|usd|fee", identityQuality: 'fallback' })).toBe(false);
    expect(isFreedomCashflowRow({ id: "cashflow-legacy-workbook-row" })).toBe(false);
  });

  it("normalizes TradeNet source labels, provider codes and signed sum", () => {
    const rows = normalizeFreedomCashflowRows({
      total: 1,
      cashflow: [{
        id: "trade-net-987",
        type_code: "commission_for_margin_refund",
        type_code_name: "Commission refund for negative cash balance",
        date: "2026-11-26",
        datetime: "2026-11-26 09:30:00",
        sum: "12.75",
        amount: "-99.00",
        sumRaw: "12.75",
        currency: "USD",
        comment: "Commission refund for negative cash balance"
      }]
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "freedom-trade-net-987",
      type: "Commission refund for negative cash balance",
      date: "2026-11-26",
      amount: 12.75,
      currency: "USD",
      description: "Commission refund for negative cash balance",
      raw: {
        type_code: "commission_for_margin_refund",
        type_code_name: "Commission refund for negative cash balance",
        sum: "12.75",
        sumRaw: "12.75",
        amount: "-99.00"
      }
    });
  });

  it("preserves TradeNet trade and order-reservation provider fields for classification", () => {
    const rows = normalizeFreedomCashflowRows({
      total: 3,
      cashflow: [{
        id: "trade-712663259",
        type_code: "trade",
        type_code_name: "Last",
        tradeId: 712663259,
        date: "2026-10-29",
        datetime: "2026-10-29 20:10:00",
        sum: "1896.00",
        currency: "USD",
        comment: "Sell 3 META.US (trade #712663259)"
      }, {
        id: "block-122789779",
        type_code: "block",
        type_code_name: "Block",
        date: "2026-09-07",
        datetime: "2026-09-07 05:29:00",
        sum: "-1500.00",
        currency: "USD",
        comment: "Debiting funds under order 73781598"
      }, {
        id: "unblock-122789780",
        type_code: "unblock",
        type_code_name: "Unblock",
        date: "2026-09-07",
        datetime: "2026-09-07 05:29:00",
        sum: "1500.00",
        currency: "USD",
        comment: "Debiting funds under order 73781598"
      }]
    });

    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      id: "freedom-trade-712663259",
      type: "Last",
      amount: 1896,
      raw: { type_code: "trade", type_code_name: "Last", tradeId: "712663259", sum: "1896.00" }
    });
    expect(rows[1]).toMatchObject({
      type: "Block",
      amount: -1500,
      raw: { type_code: "block", type_code_name: "Block", sum: "-1500.00" }
    });
    expect(rows[2]).toMatchObject({
      type: "Unblock",
      amount: 1500,
      raw: { type_code: "unblock", type_code_name: "Unblock", sum: "1500.00" }
    });
  });

  it("preserves an Excel date serial as source evidence instead of rewriting persisted date identity", () => {
    const rows = normalizeFreedomCashflowRows({
      cashflows: [{ operation_id: 46324, date: 46324, type: "Fee", amount: -1, currency: "USD" }]
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "freedom-46324", date: "46324" });
    expect(parseFreedomCashflowDate(rows[0].date)).toEqual({ timestamp: Date.UTC(2026, 9, 29), dateOnly: true });
  });

  it("preserves duplicate-looking rows without provider IDs as separate provisional observations", () => {
    const rows = normalizeFreedomCashflowRows({
      cashflows: [
        { date: "2026-11-03", type: "Dividend", amount: 5, currency: "USD", description: "Distribution" },
        { date: "2026-11-03", type: "Dividend", amount: 5, currency: "USD", description: "Distribution" }
      ]
    });
    expect(rows).toHaveLength(2);
    expect(rows[0].id).not.toBe(rows[1].id);
    expect(rows.every(row => row.identityQuality === 'fallback')).toBe(true);
    expect(normalizeSavedFreedomCashflows(rows).every(row => row.identityQuality === 'fallback')).toBe(true);
  });
  it("accepts a confirmed empty cashflow collection", () => {
    expect(normalizeFreedomCashflowRows({ data: { cashflows: [] } })).toEqual([]);
  });

  it("fails closed for unknown envelopes or any malformed row instead of dropping it", () => {
    expect(() => normalizeFreedomCashflowRows({ data: { account: [] } }))
      .toThrow(/unrecognized cashflow response/i);
    expect(() => normalizeFreedomCashflowRows({
      cashflows: [{ id: 1, date: "not-a-date", description: "fee" }]
    })).toThrow(/without usable dates or amounts/i);
    expect(() => normalizeFreedomCashflowRows({
      cashflows: [
        { id: 1, date: "2026-10-30", amount: -2, currency: "USD" },
        { id: 2, date: "2026-10-31", description: "missing amount", currency: "USD" }
      ]
    })).toThrow(/1 of 2 cashflow rows/);
  });

  it("derives signed amounts from separate debit and credit fields", () => {
    const rows = normalizeFreedomCashflowRows({
      rows: [
        { id: "debit-1", date: "2026-10-28", debit: "7.50", currency: "USD" },
        { id: "credit-1", date: "2026-10-29", credit: "125.00", currency: "USD" }
      ]
    });

    expect(rows.map(row => row.amount)).toEqual([-7.5, 125]);
  });
});

describe("Freedom cashflow signed-cash evidence", () => {
  it("accepts a valid signed sum, including an explicit zero", () => {
    expect(hasExplicitSignedCashflowAmount({ sum: "-5.25" })).toBe(true);
    expect(hasExplicitSignedCashflowAmount({ sum: "0" })).toBe(true);
  });

  it("accepts an unambiguous debit or credit but not a generic amount", () => {
    expect(hasExplicitSignedCashflowAmount({ debit: "8.50" })).toBe(true);
    expect(hasExplicitSignedCashflowAmount({ credit: "12.50" })).toBe(true);
    expect(hasExplicitSignedCashflowAmount({ amount: "-8.50" })).toBe(false);
    expect(hasExplicitSignedCashflowAmount({ debit: "8.50", amount: "-8.50" })).toBe(false);
    expect(hasExplicitSignedCashflowAmount({ sum: "invalid", amount: "-8.50" })).toBe(false);
    expect(hasExplicitSignedCashflowAmount({ sum: "invalid", debit: "8.50" })).toBe(true);
  });

  it("rejects conflicting debit and credit direction evidence", () => {
    expect(hasExplicitSignedCashflowAmount({ debit: "8.00", credit: "3.00" })).toBe(false);
    expect(hasConflictingCashflowDirectionEvidence({ debit: "8.00", credit: "3.00" })).toBe(true);
    expect(hasConflictingCashflowDirectionEvidence({ sum: "-2.00", debit: "8.00", credit: "3.00" })).toBe(false);
    expect(hasExplicitSignedCashflowAmount({ debit: "8.00", credit: "0" })).toBe(true);
    expect(hasExplicitSignedCashflowAmount({ withdrawal: "8.00" })).toBe(true);
    expect(hasExplicitSignedCashflowAmount({ inflow: "8.00" })).toBe(true);
    expect(hasExplicitSignedCashflowAmount(undefined)).toBe(false);
  });
});

describe("Freedom cashflow activity-date parsing", () => {
  it("parses numeric Excel day serials as dates rather than far-future years", () => {
    const expectedDate = Date.UTC(2026, 9, 29);
    expect(parseFreedomCashflowDate("46324")).toEqual({ timestamp: expectedDate, dateOnly: true });
    expect(parseFreedomCashflowDate(46324)).toEqual({ timestamp: expectedDate, dateOnly: true });
    expect(parseFreedomCashflowDate("46324.5")).toEqual({ timestamp: expectedDate + 43_200_000, dateOnly: false });
  });
  it("preserves date-only precision for ISO and legacy day-month-year strings", () => {
    expect(parseFreedomCashflowDate("2026-10-29")).toEqual({ timestamp: Date.UTC(2026, 9, 29), dateOnly: true });
    expect(parseFreedomCashflowDate("29.10.2026")).toEqual({ timestamp: Date.UTC(2026, 9, 29), dateOnly: true });
    expect(parseFreedomCashflowDate("2026-10-29T14:30:00.000Z")).toEqual({ timestamp: Date.UTC(2026, 9, 29, 14, 30), dateOnly: false });
  });
  it("rejects malformed and incomplete numeric dates", () => {
    expect(parseFreedomCashflowDate("not-a-date")).toBeNull();
    expect(parseFreedomCashflowDate("2026")).toBeNull();
    expect(parseFreedomCashflowDate(463)).toBeNull();
    expect(parseFreedomCashflowDate(null)).toBeNull();
  });
});

describe("Freedom cashflow refresh cursor", () => {
  it("uses the latest saved cashflow date with a one-day overlap", () => {
    expect(getFreedomCashflowRefreshStartDate([
      { id: "older", date: "2026-10-01", amount: -2 },
      { id: "newer", date: "2026-11-03T16:30:00.000Z", amount: -1 }
    ])).toBe("2026-11-02");
  });

  it("supports legacy day-month-year and Excel serial dates", () => {
    expect(getFreedomCashflowRefreshStartDate([
      { id: "legacy", date: "03-11-2026", amount: -1 }
    ])).toBe("2026-11-02");
    const excelDate = String((Date.UTC(2026, 10, 3) - Date.UTC(1899, 11, 30)) / 86_400_000);
    expect(getFreedomCashflowRefreshStartDate([
      { id: "excel", date: excelDate, amount: -1 }
    ])).toBe("2026-11-02");
  });

  it("returns no cursor when there is no valid saved cashflow", () => {
    expect(getFreedomCashflowRefreshStartDate([])).toBeUndefined();
    expect(getFreedomCashflowRefreshStartDate([{ id: "invalid", date: "bad", amount: -1 }])).toBeUndefined();
  });

  it("allows an exact latest-day cursor when the requested overlap is zero", () => {
    expect(getFreedomCashflowRefreshStartDate([
      { id: "today", date: "2026-11-03", amount: -1 }
    ], 0)).toBe("2026-11-03");
  });
});

describe("Freedom cashflow incremental merge", () => {
  it("preserves saved history and updates broker rows by operation ID only", () => {
    const olderSaved: NormalizedFreedomCashflow = {
      id: "cashflow-legacy", date: "2026-09-01", type: "Margin Fee", amount: -4.25,
      currency: "USD", description: "Previously saved fee", raw: { legacy_note: "preserved" }
    };
    const existingBrokerRow: NormalizedFreedomCashflow = {
      id: "freedom-100", date: "2026-10-01", type: "Margin Fee", amount: -5,
      currency: "USD", description: "Daily margin fee", raw: { operation_id: "100" }
    };
    const updatedBrokerRow: NormalizedFreedomCashflow = {
      id: "freedom-100", date: "2026-10-01T00:00:00Z", type: "Margin Fee", amount: -5,
      currency: "USD", description: "Updated broker description", raw: { operation_id: "100" }
    };
    const distinctBrokerOperation: NormalizedFreedomCashflow = {
      id: "freedom-102", date: "2026-10-01T00:00:00Z", type: "Margin Fee", amount: -5,
      currency: "USD", description: "Daily margin fee", raw: { operation_id: "102" }
    };
    const newerBrokerOperation: NormalizedFreedomCashflow = {
      id: "freedom-101", date: "2026-10-31", type: "Margin Fee", amount: -1.25,
      currency: "USD", description: "Daily margin fee", raw: { operation_id: "101" }
    };

    const merged = mergeFreedomCashflowRows(
      [olderSaved, existingBrokerRow],
      [updatedBrokerRow, distinctBrokerOperation, newerBrokerOperation]
    );

    expect(merged).toHaveLength(4);
    expect(merged[0]).toEqual(olderSaved);
    expect(merged[1]).toMatchObject({ id: "freedom-100", description: "Updated broker description" });
    expect(merged[2]).toMatchObject({ id: "freedom-102", amount: -5 });
    expect(merged[3]).toMatchObject({ id: "freedom-101", amount: -1.25 });
  });

  it("keeps prior cashflows when the broker returns an empty recent page", () => {
    const existing: NormalizedFreedomCashflow[] = [{
      id: "freedom-older", date: "2025-01-01", type: "Margin Fee", amount: -2,
      currency: "USD", description: "Daily margin fee", raw: {}
    }];

    expect(mergeFreedomCashflowRows(existing, [])).toEqual(existing);
  });
});

describe("Freedom cashflow source reconciliation", () => {
  it("deduplicates repeated IDs already present in persisted history", () => {
    const original: NormalizedFreedomCashflow = {
      id: "freedom-700",
      date: "2026-11-01",
      type: "Margin Fee",
      amount: -1,
      currency: "USD",
      description: "Initial fee",
      raw: { operation_id: "700", revision: "1" }
    };
    const correctedPersistedCopy: NormalizedFreedomCashflow = {
      ...original,
      amount: -1.5,
      description: "Corrected fee",
      raw: { operation_id: "700", revision: "2" }
    };

    const merged = mergeFreedomCashflowRows([original, correctedPersistedCopy], []);

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      id: "freedom-700",
      amount: -1.5,
      description: "Corrected fee",
      raw: { operation_id: "700", revision: "2" }
    });
  });

  it("replaces a broker operation's corrected amount while retaining other operation IDs", () => {
    const original: NormalizedFreedomCashflow = {
      id: "freedom-701",
      date: "2026-11-02",
      type: "Margin Fee",
      amount: -1.25,
      currency: "USD",
      description: "Daily margin fee",
      raw: { operation_id: "701" }
    };
    const correction: NormalizedFreedomCashflow = {
      ...original,
      amount: -2.75,
      raw: { operation_id: "701", corrected: "true" }
    };
    const distinct: NormalizedFreedomCashflow = {
      ...original,
      id: "freedom-702",
      amount: -1.25,
      raw: { operation_id: "702" }
    };

    const merged = mergeFreedomCashflowRows([original], [correction, distinct]);

    expect(merged).toHaveLength(2);
    expect(merged.find(row => row.id === "freedom-701")?.amount).toBe(-2.75);
    expect(merged.find(row => row.id === "freedom-702")?.amount).toBe(-1.25);
  });
});


describe("legacy TradeNet trade cash-direction evidence", () => {
  const buy = {
    type: "TRADE-712609052-USD",
    description: "Buy 10 GOOGL.US (trade #712609052)",
    amount: -2820,
    currency: "USD",
    identityQuality: "provider" as const,
    raw: { amount: "-2820.00" }
  };

  it("accepts a stable legacy buy/sell row only when its source amount sign agrees with the trade side", () => {
    expect(hasLegacyTradeCashDirectionEvidence(buy)).toBe(true);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      identityQuality: undefined,
      id: 'freedom-trade-712609052'
    })).toBe(true);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      identityQuality: undefined,
      id: 'trade-712609052'
    })).toBe(true);
    // The normalizer stores numeric broker operation IDs as freedom-{id}.
    // This is accepted only when it exactly equals the trade reference.
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      identityQuality: undefined,
      id: 'freedom-712609052'
    })).toBe(true);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      identityQuality: undefined,
      id: '712609052'
    })).toBe(true);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      identityQuality: undefined,
      id: 'freedom-999999999'
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      identityQuality: undefined,
      id: 'freedom-trade-712663259'
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      identityQuality: undefined,
      id: 'freedom-2026-10-29|trade|...'
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      identityQuality: undefined,
      id: 'freedom-trade-712609052#duplicate-2'
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      identityQuality: undefined,
      id: 'freedom-legacy-712609052'
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      identityQuality: undefined,
      id: 'legacy-trade-712609052'
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      identityQuality: 'fallback',
      id: 'freedom-trade-712609052'
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({ ...buy, raw: undefined })).toBe(true);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      type: "TRADE-712663259-USD",
      description: "Sell 3 META.US (trade #712663259)",
      amount: 1896,
      raw: { amount: "1896.00" }
    })).toBe(true);
  });

  it("accepts a legacy label embedded in the saved description with a recognised provider trade code", () => {
    expect(hasLegacyTradeCashDirectionEvidence({
      type: "Trade settlement",
      description: "TRADE-712609052-USD — Buy 10 GOOGL.US (trade #712609052)",
      amount: -2820,
      currency: "USD",
      identityQuality: "provider",
      id: "freedom-712609052",
      raw: { amount: "-2820.00", type_code: "trade", type_code_name: "Trade settlement" }
    })).toBe(true);
    expect(hasLegacyTradeCashDirectionEvidence({
      type: "Trade settlement",
      description: "TRADE-712609052-USD — Sell 3 GOOGL.US (trade #712609052)",
      amount: 2820,
      currency: "USD",
      identityQuality: "provider",
      id: "freedom-712609052",
      raw: { amount: "2820.00", type_code: "otc_trade" }
    })).toBe(true);
  });

  it("rejects mismatched, unsigned, ambiguous or non-provider legacy rows", () => {
    expect(hasLegacyTradeCashDirectionEvidence({ ...buy, amount: 2820 })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({ ...buy, amount: 0 })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({ ...buy, currency: "EUR" })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({ ...buy, identityQuality: "fallback" })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      description: "Buy 10 GOOGL.US (trade #712663259)"
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      description: "Buy 10 GOOGL.US"
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      raw: { amount: "-2820.00", sum: "malformed" }
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      raw: { amount: "-2820.00", sum: "" }
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      raw: { amount: "-2820.00", debit: "2820.00" }
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      raw: { amount: "-2820.00", type_code: "transfer" }
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      raw: { amount: "-2820.00", type_code: "trade_cancellation" }
    })).toBe(false);
    expect(hasLegacyTradeCashDirectionEvidence({
      ...buy,
      raw: { amount: "-2819.00" }
    })).toBe(false);
  });
});
