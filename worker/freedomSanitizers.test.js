import { describe, expect, it } from "vitest";
import { sanitizeFreedomActiveOrders, normalizeFreedomUsMarketPhase, selectFreedomUsMarketStatus, sanitizeFreedomPositions, sanitizeFreedomBrokerReportNetAssets } from "./freedomSanitizers.js";
describe("Freedom provider payload sanitizers", () => {
  it("allowlists active order and embedded execution fields", () => {
    const result = sanitizeFreedomActiveOrders({ order: [{
      id: 42, instr: "AAPL.US", oper: 1, type: 2, p: "100.25", q: "3", stat: "active",
      owner_login: "private-login", trade: [{ id: "fill-1", date: "2026-12-23", p: "100", q: "1", v: "100", raw: "secret" }]
    }] });
    expect(result.orders.order[0]).toMatchObject({ order_id: "42", instr: "AAPL.US", p: 100.25, q: 3, leaves_qty: 3 });
    expect(result.trades.trade[0]).toMatchObject({ id: "fill-1", instr: "AAPL.US", side: "BUY", p: 100, q: 1 });
    expect(JSON.stringify(result)).not.toContain("private-login");
  });
  it("normalizes supported US market phases", () => {
    expect(normalizeFreedomUsMarketPhase("pre-market")).toBe("PREMARKET");
    expect(normalizeFreedomUsMarketPhase("regular")).toBe("MARKET");
    expect(normalizeFreedomUsMarketPhase("after hours")).toBe("POSTMARKET");
    expect(normalizeFreedomUsMarketPhase("holiday")).toBeNull();
  });
  it("selects the provider FIX status ahead of exchange rows", () => {
    expect(selectFreedomUsMarketStatus({ serverTime: "2026-12-23T10:00:00Z", marketPreview: [
      { n: "NASDAQ", n2: "NASDAQ", s: "CLOSED" }, { n: "FIX", n2: "FIX", s: "OPEN" }
    ] })).toMatchObject({ code: "FIX", status: "MARKET", source: "FIX" });
  });
  it("preserves signed position quantities and rejects incomplete snapshots", () => {
    const result = sanitizeFreedomPositions({ data: { result: { ps: {
      loaded: true, acc: [{ curr: "USD", s: "1000" }], pos: [{ curr: "USD", i: "AAPL.US", q: "-2", market_value: "200" }]
    } } } });
    expect(result.data.result.ps.pos[0]).toMatchObject({ i: "AAPL.US", q: -2, market_value: 200, curr: "USD" });
    expect(() => sanitizeFreedomPositions({ data: { result: { ps: { loaded: true, acc: [] } } } })).toThrow();
  });
  it("accepts only complete USD end-of-day broker report totals", () => {
    const observation = sanitizeFreedomBrokerReportNetAssets({ result: { data: { report: { account: {
      net_assets: "12345.67", net_assets_currency: "USD", positions_from_ts: { ps: { acc: [{ curr: "USD" }], pos: [] } }
    } } } } }, "2026-12-23", 1_800_000_000_000);
    expect(observation).toMatchObject({ reportDate: "2026-12-23", netAssets: 12345.67, currency: "USD", reportType: "account_at_end" });
  });

  it("recognizes the documented plainAccountInfoData base currency for historical net assets", () => {
    const observation = sanitizeFreedomBrokerReportNetAssets({ result: { data: { report: {
      plainAccountInfoData: { base_currency: "USD" },
      account: {
        net_assets_currency: "",
        net_assets: "12345.67",
        positions_from_ts: { ps: { acc: [], pos: [] } }
      }
    } } } }, "2026-12-23", 1_800_000_000_000);

    expect(observation).toMatchObject({
      reportDate: "2026-12-23",
      netAssets: 12345.67,
      currency: "USD",
      reportType: "account_at_end"
    });
  });

  it("rejects a non-USD plainAccountInfoData base currency", () => {
    let rejection;
    try {
      sanitizeFreedomBrokerReportNetAssets({ result: { data: { report: {
        plainAccountInfoData: { base_currency: "EUR" },
        account: {
          net_assets: "12345.67",
          positions_from_ts: { ps: { acc: [], pos: [] } }
        }
      } } } }, "2026-12-23", 1_800_000_000_000);
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toMatchObject({
      code: "broker_report_invalid",
      diagnostics: { phase: "broker_report_validation", reason: "non_usd_currency" }
    });
  });

  it("keeps historical net assets unavailable when no USD currency evidence exists", () => {
    let rejection;
    try {
      sanitizeFreedomBrokerReportNetAssets({ result: { data: { report: {
        account: {
          net_assets: "12345.67",
          positions_from_ts: { ps: { acc: [], pos: [] } }
        }
      } } } }, "2026-12-23", 1_800_000_000_000);
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toMatchObject({
      code: "broker_report_invalid",
      diagnostics: { phase: "broker_report_validation", reason: "currency_unavailable" }
    });
  });
});
