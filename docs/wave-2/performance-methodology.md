# PT-06 — Performance calculation methodology

**Status:** Initial deterministic calculation contract  
**Implementation:** `src/domain/portfolioPerformance.ts`  
**Tests:** `src/domain/portfolioPerformance.test.ts`  
**Wave 2 stream:** [PT-06 PR #359](https://github.com/armave/portfolio-terminal/pull/359)

## 1. Input contract

All timestamps are UTC epoch milliseconds. Valuation observations and all cash values in one calculation must use the same three-letter currency code. The engine does not perform currency conversion.

A valuation observation contains:
- `timestamp`: UTC epoch milliseconds, unique within the series.
- `equity`: finite signed portfolio equity. Negative equity is supported for leveraged portfolios; a standard return period must still begin with positive opening equity.
- `currency`: three-letter currency code.
- `quality`: `current`, `provisional`, or `incomplete`.

At least two valuation observations are required. Equity is signed: negative equity is valid for leveraged portfolios and is not coerced to zero. The engine sorts a copied array by timestamp; it does not mutate caller data. Duplicate timestamps, invalid values, mixed currencies, and incomplete quality cause an unavailable result.

External cash flows use a positive magnitude and an explicit type:
- `contribution`: capital enters the portfolio and is a positive portfolio flow.
- `withdrawal`: capital leaves the portfolio and is a negative portfolio flow.

Valuation at the opening timestamp is assumed to already include flows at or before that timestamp. A flow is included in the measured interval only when `startAt < flow.timestamp <= endAt`. Flows after the final valuation belong to a later measurement window.

## 2. Time-weighted return — linked Modified Dietz

For an interval with opening value (B), closing value (E), signed external flows (CF_j), and interval duration (T):

[
w_j = \frac{t_{end}-t_j}{T}
]

[
R_{MD} = \frac{E-B-\sum_j CF_j}{B+\sum_j(w_j CF_j)}
]

The flow weight is the fraction of the interval remaining after the flow. Contributions are positive from the portfolio's perspective; withdrawals are negative.

The engine calculates Modified Dietz return between each pair of supplied valuation observations and links those subperiod returns:

[
R_{linked}=\prod_i(1+R_{MD,i})-1
]

The output method is explicitly `linked-modified-dietz`. It is a flow-weighted approximation when pre-flow and post-flow valuations are unavailable; it must not be described as exact subperiod TWR. Exact TWR requires reliable valuations around each external flow and can be added when the upstream transaction/history contracts can supply them.

Opening equity and the Modified Dietz capital base must be positive. A finite period return below -100% is retained when a leveraged portfolio's closing equity turns negative; it is not clamped or hidden. A subsequent period starting from non-positive equity is unavailable because the standard positive-capital return denominator no longer exists. Invalid timing and non-finite results are unavailable.

## 3. Money-weighted return — XIRR

Investor-perspective cash flows are constructed as:
- Opening portfolio equity: negative investment.
- External contribution: negative investor cash flow.
- External withdrawal: positive investor cash flow.
- Closing portfolio equity: positive terminal value.

Year fractions use actual elapsed milliseconds divided by 365 days (ACT/365). The solver uses a bracketed bisection method and a normalized NPV sign calculation to avoid avoidable overflow.

The engine only reports a result when the dated investor cash-flow series has exactly one sign change. Multiple or zero sign changes can produce ambiguous or nonexistent IRR roots; those cases are returned as unavailable rather than selecting a root based on an arbitrary initial guess.

The output method is explicitly `xirr-act-365` and the result is annualized.

## 4. Daily, monthly, and yearly series

The engine groups linked subperiod returns by the UTC calendar date, month, or year of each subperiod's ending valuation. Returns within a bucket are linked geometrically. The result includes:
- period return,
- cumulative return since the start of the supplied series,
- bucket start/end timestamps,
- input quality state.

The bucket frequency does not invent observations. The actual time resolution is limited by the supplied valuation cadence. For example, monthly snapshots cannot produce reliable daily performance.

## 5. Benchmark comparison

Benchmark comparison requires a dividend-reinvested total-return index. A price-only index is rejected because omitted distributions would make the comparison inconsistent with portfolio total return.

Portfolio and benchmark must use the same currency and exactly matching opening and closing UTC timestamps. The engine does not interpolate trading calendars, resample histories, or convert currencies. PT-07 must provide validated total-return index levels and market/FX provenance before the UI exposes production benchmark comparisons.

The benchmark return is the closing total-return index level divided by its opening level, minus one. The portfolio return is the flow-adjusted linked Modified Dietz result over the same endpoints. The output includes:

- arithmetic active return: portfolio return minus benchmark return;
- relative wealth return: (1 + portfolio return) / (1 + benchmark return) - 1.

Relative return is unavailable (represented as `null`) when benchmark wealth falls to zero; the arithmetic active return remains available. Provisional benchmark observations produce a provisional comparison and warning.

## 6. Attribution

One-period attribution accepts generic keyed buckets such as positions, accounts, cash, or liabilities.

For each item:
[
P_i = E_i-B_i-\sum_j F_{i,j}
]

[
C_i = \frac{P_i}{\text{portfolio Modified Dietz capital base}}
]

Item opening values must sum to opening portfolio equity. Item closing values must sum to closing portfolio equity. The signed item capital movements (including internal transfers between buckets) must net to the portfolio's external cash flows. Item profits must reconcile to portfolio profit within the configured absolute/relative tolerance.

The contribution percentages therefore reconcile to the period's Modified Dietz return. The engine intentionally does not infer security/account allocations from aggregate broker positions; PT-02 transaction and PT-07 instrument contracts must provide those mappings.

## 7. Dividends, fees, commissions, and financing costs

Dividends, fees, commissions, and interest are summarized separately as positive magnitudes. Net income/cost is:

[
\text{dividends}-\text{fees}-\text{commissions}-\text{interest}
]

This summary is explanatory only. These amounts must already be represented in the valuation observations (dividend cash/investment value, and paid/accrued fees or financing costs). The income/cost summary must **not** be added to or deducted from TWR/MWR again, which would double-count them.

External contributions and withdrawals are the only cash-flow types used to adjust performance in this calculation kernel.

## 8. Data quality and currency rules

- `current`: all required observations are current.
- `provisional`: inputs are usable but one or more observations/flows are provisional; the calculation remains labelled provisional and carries warnings.
- `incomplete`: required inputs are incomplete; the calculation is unavailable.

The reporting currency and all valuation observations remain USD-only; multi-currency consolidated portfolio valuation is not implemented. Dated foreign-currency external cashflows, trade security gross/net values, explicit non-USD fees, and income/cost inputs are normalized into USD only with a complete TradeNet `USD -> quote` (`BASE_TO_QUOTE`) rate effective on the exact UTC calendar date of the source event. Quote-currency amounts are divided by that rate. Trade cash and margin-debt deltas remain in the canonical USD account ledger and are not converted. Carried-forward, partial, unavailable, missing or conflicting rates make the affected report unavailable; no current spot rate, inverse pair, interpolation, estimate or zero is substituted. This adapter conversion occurs before the unchanged deterministic return kernels.

The engine never interprets an absent/malformed value as zero. Callers must provide a valid observation or an explicit quality state.

## 9. Current app integration and remaining boundaries

The deterministic engine is integrated with persisted portfolio evidence:

- `src/domain/portfolioPerformanceCapture.ts` prefers a broker-authoritative USD valuation from the accepted TradeNet snapshot: signed `acc[].s` (available/free cash) plus the sum of each open position's broker-reported `pos[].market_value` (or its documented `pos[].s` alias). It does not add the app's separate `cashCushion.freeCash`, and it does not reconstruct broker position values from local quantities and quotes. The API field definitions are documented in the [TradeNet portfolio snapshot](https://tradernet.am/tradernet-api/portfolio-get-changes?site_lang=en) and [portfolio WebSocket](https://tradernet.am/tradernet-api/websocket-portfolio?site_lang=en) contracts.
- Broker capture requires exactly one USD cash balance, a complete USD position collection, finite broker market value for every positive-quantity long position, and no unresolved position-integrity issues. Negative available funds remain signed and reduce own funds. The daily observation records capture time separately from provider observation/receipt times and retains the cashflow-baseline flag.
- When a complete broker valuation cannot be formed, the previous local valuation method is retained as a fallback using canonical app positions, app free cash, and accepted quote prices. These observations carry `source: 'app-derived'`, are shown as **App-derived fallback** rather than broker data, and older snapshots without source metadata are treated as app-derived. A same-day broker observation upgrades an app fallback; a later fallback cannot replace broker evidence.
- `src/domain/portfolioPerformanceIntegration.ts` adapts `performanceValuations`, `transactionEvents`, and normalized `cashflows` into the calculation engine. The `PortfolioPerformancePanel` displays the linked Modified Dietz TWR, ACT/365 XIRR MWR, monthly series, separate income/cost summary, and latest-period attribution when their input contracts permit. Return calculations require one valuation source throughout the measured window; mixed broker/app-derived observations make returns unavailable instead of mixing unlike valuation bases.
- At least two compatible valuation observations are required. The report also requires a complete cashflow-history baseline and continuous complete coverage for every observation used after that baseline. Mixed currencies, mixed valuation sources, missing or ambiguous source facts, and incomplete coverage make the relevant report unavailable rather than zero.

Remaining boundaries:

- Linked Modified Dietz is a flow-adjusted approximation between accepted observations; it is not exact subperiod TWR. Exact subperiod TWR requires reliable pre-flow/post-flow valuations around each external cash flow.
- MWR uses ACT/365 XIRR and is reported only when the dated investor cash-flow series has exactly one sign change/root.
- Position attribution is available for the latest captured period when the transaction journal and valuation buckets reconcile. The engine does not infer missing cost basis or unobserved source movements.
- The benchmark-comparison function remains a pure calculation; no production benchmark provider is connected to the report.
- Consolidated non-USD valuation remains disabled. Dated foreign-currency flow, trade and income/cost inputs may be normalized to USD only through the exact-date, source-provenanced conversion contract above; no current FX rate is substituted.
- The implementation and synthetic browser fixtures do not constitute live end-to-end verification of a production TradeNet account or a production investment-performance result. That operational acceptance remains separate from code/CI correctness.

## 10. Authenticated desktop/mobile performance baseline (#689)

The authenticated browser journey is implemented in `scripts/browser-smoke-operations.mjs` and emits `artifacts/authenticated-portfolio-performance.json`. It remains separate from the unauthenticated app-shell baseline.

### Fixed workload and readiness contract

Each sample uses a fresh Chromium browser context with service workers blocked and a local-only deterministic synthetic account. The fixture contains 100 active positions, 200 stable open lots, 10 linked closed trades and 220 transaction-journal events. Before accepting a sample, the script verifies that the full fixture survives startup and the deterministic mocked broker refresh with every fixture journal event present exactly once. The sample then waits for the Market Insights portfolio panel and ticker content, opens the Trades desk, and waits for a rendered closed-history row.

No broker orders are placed. Broker/quote responses are mocked; measurements do not represent live TradeNet latency, quote freshness, account value, or production investment performance.

### Measurement profile

- Desktop: Chromium, 1440×900.
- Mobile: Chromium, 390×844.
- Use one GitHub-hosted `ubuntu-24.04` runner image and Playwright-managed Chromium. Preserve OS release, architecture, CPU model/count, Node version, runner image metadata and Chromium version.
- Manual workflow dispatch defaults to 10 sequential fresh-context samples per viewport. Keep routine PR CI at its smaller sample count; do not turn a noisy 3-run smoke into a performance gate.
- Timings cover auth-shell readiness, authentication, synthetic fixture hydration, mocked broker refresh plus fixture parity, portfolio render readiness and Trades lazy-load/first-row readiness. Also capture FCP, LCP and CLS when supported, resource transfer bytes/count, heap use when Chromium exposes it, and DOM node count.
- Unsupported metrics remain `null`; they are excluded from that metric's sample count and summaries, never replaced with zero.
- The report includes exact commit/ref/workflow metadata, a timestamp, and explicit data-classification metadata. It contains synthetic financial values only.

### Statistics and interpretation

For each viewport and metric, report valid sample count, minimum, p25, median, p75, nearest-rank p95, maximum, arithmetic mean, population variance, standard deviation, interquartile range and Tukey outlier run numbers. The 10-sample p95 is descriptive, not a stable production percentile. Compare desktop only with desktop and mobile only with mobile, and only across matching runner image, CPU class, Node and Chromium profiles.

Do not set hard pass/fail performance thresholds from one 10-run sample. Record the first accepted baseline and gather repeat runs on equivalent runner profiles before choosing thresholds; explain thresholds using measured variance and regression impact. The current fresh-context workflow is a cold-context measurement, not a claim of an empty OS/browser disk cache.

### Acceptance evidence still required

A code change or successful synthetic CI job does not create the missing measurement record. Issue #689 remains open until an operator dispatches the workflow with at least 10 runs per viewport, reviews the artifact, records exact tested SHA/workflow URL, documents median/p95/variance and bundle size, and justifies any thresholds without concealing slower scenarios. No user identifiers or customer financial data may appear in the report.
