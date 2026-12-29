# Financial Calculation Contracts — PT-01 Baseline

**Status:** Baseline specification  
**Implementation workstream:** PT-01 — Financial correctness baseline  
**Tracking issue:** [#329](https://github.com/armave/portfolio-terminal/issues/329)  
**Implementation branch:** `feat/pt-01-financial-baseline`  
**Baseline commit:** `cf7526c96eb768eaba9b8e5240b18d9d929f3716` (`dev`, 2026-11-05)

This document characterizes the behavior observed in the current code. It is not a proposal to change formulas, infer missing values, or migrate persisted state. A future formula change must name the contract being changed, explain compatibility impact, and add independent before/after fixtures.

## 1. Authoritative state and source boundaries

| Concern | Current authority / boundary | Contract |
|---|---|---|
| Active positions | `PortfolioState.positions` | Canonical active-position map. |
| Legacy board holdings | `PortfolioState.holdings` | Compatibility projection; regenerated from canonical positions during normalization and not an independent source of truth. |
| Acquisition cost basis | Position `tranches` | FIFO acquisition lots with quantity, entry price, date/acquired timestamp, and optional per-lot buy commission. |
| Aggregate purchase commission | Position `commBuy` | Aggregate compatibility/accounting amount; per-lot values may be incomplete, so unassigned aggregate commission can remain. |
| Signed account balance | `PortfolioState.balance` / valuation input | Positive means cash; negative means margin debt. It is not itself portfolio equity. |
| Unallocated app cash | `cashCushion.freeCash` | Added to positive account cash in the valuation function; kept separate from negative account debt. |
| Market quote | Position/cash-holding current price and quote metadata | Price and freshness are separate facts. A finite price is not evidence of a fresh quote. |
| Broker account snapshot | `brokerAccountInfo` and normalized Freedom data | Broker-reported balances/positions are kept separate from app-owned lots and funding classifications. |
| Closed history | `closedTrades` / broker execution and cashflow snapshots | App-calculated closed-trade accounting and broker-reported execution/cashflow records have distinct origins and must not be conflated. |
| Backup/import | `normalizePortfolioBackup` and `normalizePortfolioState` | Explicit user-import normalization; malformed financial containers and invalid canonical lots fail closed. Runtime credentials are excluded. |

### Rules

1. Never derive cost basis from the current market quote.
2. Never silently replace app-owned lots, cash/margin classifications, or cost basis with a broker aggregate.
3. Never treat a compatibility projection as a second source of truth.
4. Preserve the difference between missing, invalid, zero, stale, delayed, unknown, and unavailable values.
5. Treat imported user data as untrusted input; validate before replacing the current portfolio.
6. The signed account balance must be a finite number (negative values remain valid margin debt). When supplied, `cashCushion.freeCash` must be a finite non-negative number. Numeric strings remain accepted for legacy compatibility; explicit null, booleans, blanks, non-finite values, malformed strings, and negative free cash are rejected at backup/cloud/store replacement boundaries. An omitted legacy field remains distinct from an explicitly invalid value.
7. If a persisted local snapshot already contains malformed balance/free-cash data, startup preserves the raw value so valuation can mark it unavailable; it does not rewrite that input to zero. A changed invalid financial value is rejected by the store without replacing the active snapshot.

## 2. Portfolio valuation contract

**Source:** `src/domain/portfolioValuation.ts`  
**Primary function:** `calculatePortfolioValuation(input)`

Inputs:
- `signedAccountBalance`: signed account cash/debt amount.
- `freeCash`: separately tracked unallocated cash.
- `marginPositions`: quantities and current market prices for margin holdings.
- `cashHoldings`: quantities and current market price, with `price` as a fallback.

For finite signed balance (B) and finite free cash (F):

- Positive cash is `max(0, B) + max(0, F)`.
- Margin debt is `max(0, -B)`.
- Each holding's market value is quantity × selected positive market price.
- Total holdings value is margin holdings value + cash holdings value.
- Equity is cash balance + total holdings value − margin debt.

Price selection is the first finite positive price. Margin holdings use `currentPrice`; cash holdings prefer `currentPrice` and fall back to `price`. Invalid, missing, zero, and negative prices are not invented. Positive-quantity holdings with no valid price are counted as unpriced.

The function returns finite numeric fallback values, but also returns `accountBalanceAvailable`, `freeCashAvailable`, `pricedHoldings`, and `unpricedHoldings`. An omitted legacy free-cash field remains compatible; an explicitly supplied malformed or negative free-cash amount sets `freeCashAvailable=false`. Callers must use the reliability classification before presenting the fallback as a complete value.

### Reliability contract

**Source:** `getPortfolioValuationReliability` in `src/domain/portfolioValuation.ts`

- `incomplete`: signed account balance is unavailable/invalid, an explicitly supplied free-cash amount is invalid, or one or more positive-quantity holdings are unpriced.
- `provisional`: otherwise complete inputs use a broker snapshot that is not loaded/current (including explicit `unavailable` status or partial/unknown quality), or have stale, delayed, unknown-timestamp, or unavailable quote observations.
- `current`: account balance is available, free-cash input is valid, all holdings are priced, and no required source is stale, delayed, unknown, or unavailable.

Precedence matters: `incomplete` wins over `provisional`.

Quote metadata contract in `src/types/portfolio.ts`:
- `sourceTimestamp` is provider observation time when available. It remains internal evidence for freshness validation and out-of-order quote safeguards; it is never presented as the application's fetch time.
- `quoteUpdatedAt` is the application's accepted client-side quote receipt time and is the primary **Last fetched** timestamp. Nested `QuoteDetails.receivedAt` records the same browser receipt for compatibility and is a fallback only when the app-side timestamp is absent.
- For persistent q-stream updates, the server-provided receive clock remains an internal ordering/freshness signal; it is not copied into the displayed client receipt timestamp.
- A failed refresh does not advance either displayed timestamp or replace last-known-good quote metadata.
- `freshness` is one of `fresh | stale | delayed | unknown`; receiving a quote recently does not promote an unknown or stale market observation to fresh.
- Broker account status is `current | stale | unavailable`; `receivedAt` records receipt time.

For daily quote movement, a positive previous close is the canonical baseline in regular, pre-market, post-market, and closed sessions. Absolute change is selected quote price minus previous close; daily percent is that change divided by previous close, multiplied by 100. Provider-supplied change and percent fields are fallback values only when a usable previous close is unavailable. Missing change evidence remains unavailable rather than being converted to zero.

A partial live quote may reuse the last accepted previous-close baseline only when both observations can be assigned to the same New York trading-date partition. Client receipt time determines the current session partition first, because a quote may arrive after rollover with an older provider trade timestamp; source time is a fallback only. During the configured 21:00–04:00 overnight window, evening quotes are assigned to the following calendar date, and after-midnight quotes remain on that date. Explicit previous-close metadata takes precedence. If the trading date changes, or either observation has no usable session identity, an inferred prior baseline is discarded and the daily change/percentage remain unavailable until new daily evidence arrives. Receipt time never becomes a provider observation timestamp and never upgrades quote freshness.

A quote with unknown observation time must not be silently labelled fresh merely because it was recently received. Its user-facing provenance may still show when the application last received it, clearly labelled **Last fetched**.

### Required fields in normalized USD broker snapshots

The Freedom TradeNet account normalizer treats a finite USD balance amount (`s`, falling back to `currval`) and a finite position quantity (`q`) as required fields. A numeric zero is valid. Missing, boolean, non-finite, or otherwise malformed required values are not converted to zero.

The adapter excludes malformed or unclassifiable rows from its candidate normalized data and marks the entire snapshot `partial`. Missing account/position collections and rows without a verifiable currency are also partial. Explicit non-USD rows are excluded from this app's USD scope without making an otherwise valid USD snapshot partial.

A partial snapshot is not applied to the canonical portfolio state and does not mark the private account stream current. The previous accepted broker snapshot is retained and marked stale. The rejection event carries provider, quality, source, receipt/observation timestamps, and sanitized warnings; it does not carry raw broker rows.

This is separate from quote freshness: an otherwise complete snapshot can still have unknown observation time and therefore remain provisional under the valuation reliability contract.

### Source freshness and valuation-state mapping

The source-observation state and aggregate valuation reliability are different dimensions. The current implementation exposes the following source states and classification behavior:

| Source state | Meaning / evidence | Aggregate behavior |
|---|---|---|
| Current / fresh | Latest successful observation has a verifiable provider timestamp and is within that provider's freshness policy; broker account refresh succeeded and its status is `current`. | Can contribute to a `current` valuation when every other required input is also complete/current. |
| Stale | Last-known-good observation is retained but is outside the freshness policy or the latest refresh failed; quote metadata uses `stale` or broker account status uses `stale`. | Makes an otherwise complete valuation `provisional`; stale data must not be relabelled current. |
| Delayed | Provider explicitly reports a delayed feed/observation; quote freshness uses `delayed`. | Makes an otherwise complete valuation `provisional`. |
| Unknown | A numeric quote exists but there is no verifiable source observation timestamp; quote freshness uses `unknown`. | Makes an otherwise complete valuation `provisional`. A recent `receivedAt` does not change this. |
| Unavailable | There is no usable latest observation/snapshot, or the broker account refresh status is `unavailable`. | A missing account balance or a held position with no valid price makes the valuation `incomplete`. If an unavailable quote is tracked separately but all held quantities still have valid prices, the availability flag makes the valuation `provisional`. |
| Provisional | Aggregate status returned by `getPortfolioValuationReliability`; account balance and held quantities are present/priced, but at least one source is stale, delayed, unknown, unavailable, or the account balance is stale. | Not a source status; it means a finite valuation exists but one or more input observations are not fully current. |
| Incomplete | Aggregate status returned when account balance is unavailable/invalid or any positive-quantity holding is unpriced. | Takes precedence over provisional, even if other observations are stale/delayed/unknown. The numeric fallback must not be represented as a complete equity figure. |

The helper's precedence is exact: **incomplete first, then provisional, otherwise current**. Its current/stale decisions rely on the caller supplying accurate counts and account-balance availability; it does not itself inspect timestamps or calculate provider-specific freshness windows.

### Currency limitation

The current portfolio valuation input does not carry currency codes or an FX conversion table. It therefore has no explicit cross-currency conversion contract. The formula is valid only when the supplied balances, cash, holdings prices, and quantities are already denominated in a common reporting currency. Do not sum unlike currencies or invent an exchange rate. Multi-currency consolidated valuation is a future feature requiring explicit FX source, timestamp, base currency, conversion direction, and stale-rate behavior.

### Balance desk holding-row calculations

**Sources:** `getCashHoldingDisplayMetrics` and `summarizeCashHoldings` in `src/features/cashCushion/domain/cashCushionModel.ts`; presentation and editing in `src/components/CashCushionDesk.tsx`.

For each positive-quantity cash holding:

- Market value = shares × selected positive market price.
- Average value = shares × positive average entry price.
- Gross unrealized P&L = market value − average value.
- Gross unrealized P&L percent = gross unrealized P&L / average value × 100.
- Holding allocation = market value / total priced market value × 100, but only when every positive-quantity holding has a usable market value.

Input values at these calculation boundaries must be finite numbers or non-empty numeric strings. Booleans, arrays, objects, blank strings, zero/negative prices, non-positive quantities, and overflowing products are not financial values. Missing or invalid market values and P&L remain unavailable rather than being presented as zero. If any positive-quantity holding is unpriced, allocation percentages remain unavailable; the footer may show a lower-bound priced subtotal, not a complete total.

TradeNet exposes two distinct quote fields: `vol` is the daily traded quantity in pieces (the share/unit count), while `vlt` is the daily traded monetary value in the instrument's quote currency ([TradeNet quote field reference](https://tradernet.com/tradernet-api/securities?site_lang=en)). The quote badge displays only the provider-reported monetary turnover (`vlt`) and only when the provider explicitly confirms the quote currency is USD. Guest surfaces label it **Daily volume**; administrator surfaces use the shorter **Vol.** label. The value is formatted as dollars without multiplying by share count or price. The unit count (`vol`) is not substituted for monetary turnover, and no estimate or FX conversion is inferred. If monetary turnover is missing, malformed, negative, non-finite, or its currency is unknown/non-USD, the badge is omitted rather than shown as zero or given a guessed currency. Both unit count and monetary turnover remain presentation-only and must not be used for portfolio market value, P&L, allocation, risk, or accounting calculations. Quote change and change-percent values are independently validated before rendering.

Cash/margin mix editing preserves the in-progress input string across unrelated store rerenders. While either sub-input is being edited, the opposite sub-input is recalculated live as the tranche's total quantity minus the edited side; this keeps the displayed split balanced before the edit is committed. The edited side is clamped to the range from zero through the tranche quantity, and blank or invalid intermediate text retains the last valid allocation for calculating the opposite side. On blur, the shared resolver commits the edited split, so cash plus margin equals the total quantity. A local draft is only displayed while its base tranche quantity and saved cash/margin mix still match; a changed tranche or accepted allocation invalidates the old draft.

Unclassified active tranches default to Margin. An explicit saved operation- or ticker-level Cash/Mix classification takes precedence, and a new Mix allocation starts fully Margin-funded unless the prior saved classification says otherwise. A persisted guest assignment remains evidence of a legacy or explicit cash-backed allocation; this does not make newly observed, unassigned tranches default to Cash.

## 3. Unrealized P&L and target-projection contracts

**Sources:** `src/components/SummaryMetricsGrid.tsx`, the portfolio review summary in `src/App.tsx`, and `getGuestHoldingValuation` in `src/domain/guestPortfolio.ts`.

### Margin-position and combined-view unrealized P&L

- Open cost basis is the sum of each valid open tranche's quantity × entry price.
- A selected Margin position's cost basis is usable only when every open lot has a finite positive quantity and entry price, the summed lot quantity reconciles to recorded open shares within a small numeric tolerance, and the resulting cost basis is finite and positive. Otherwise the selected position's average entry and gross unrealized P&L remain unavailable.
- Invested-cost-weighted per-position financing allocations require the same complete, quantity-matched cost basis for **every** open Margin position. If any open position is incomplete, malformed or quantity-mismatched, per-position allocated equity, debt and risk are unavailable; the existing allocation formula is not changed and missing basis is never treated as zero.
- For a single margin-position view, market value = recorded open shares × selected positive current price; gross unrealized P&L = market value − open tranche cost basis.
- The single-position P&L percentage uses (current market price − weighted average entry price) / weighted average entry price × 100, where weighted average entry price = open tranche cost basis / recorded open shares.
- In the combined margin view, total market value is summed only for positions with a usable positive quote; combined gross unrealized P&L is market value − total open cost basis only when there are no unpriced positive-share margin positions. If one or more such positions are unpriced, combined unrealized P&L is unavailable rather than a partial total presented as complete.
- In the margin review summary, position gross unrealized P&L is calculated lot by lot as the sum of (current market price − each lot entry price) × lot quantity. It is unavailable if no valid market price or no valid entry lots exist.
- These are **gross** unrealized values: they exclude commissions, financing fees/interest, taxes, and any estimated future sell costs. Do not label them net liquidation value or net return.
- Invalid/missing quotes must not be displayed as a real zero market price or real zero P&L. A numeric conservative fallback used for risk calculations is not an authoritative market valuation.

### Cash-holding / guest unrealized P&L

`getGuestHoldingValuation` chooses the first positive price from `currentPrice` then legacy `price`; average entry price is independently required. Market value = shares × current price; cost basis = shares × average entry price; gross unrealized P&L = market value − cost basis; unrealized P&L percent = P&L / cost basis × 100. If either required price is unavailable, the relevant value/P&L stays null, not zero.

### Target-price projection is not current unrealized P&L

`calculateCombinedMetrics` and `calculatePositionMetrics` in `src/domain/portfolioSelectors.ts` calculate a separate target-price projection:
- target value = open shares × configured target price (`pt`);
- gross target difference = target value − open lot cost basis;
- projected sell commission is calculated at the target value;
- target net projection subtracts commissions and the currently modeled margin charges.

The single-position board's compact Margin PT percentage is a separate quote-relative distance:
`(pt - currentPrice) / currentPrice × 100`. It is shown only when both prices are finite and positive. It uses the current position quote as its denominator, not average entry/cost basis, and excludes commission and financing charges; it is not a net-return or unrealized-P&L figure. The net target projection above remains unchanged for the projection engine.

These results describe a target-price scenario, **not current unrealized P&L**, and must remain labelled as projection/target metrics. Keep the net target projection distinct from unrealized P&L; the board's quote-relative distance above is only a target/current-price comparison, not a P&L or net-return metric.

---

## 4. Commission contract

**Sources:** `resolveCommissionConfig`, `calculateCommission`, and `calculateTrancheCommissions` in `src/domain/portfolio.ts`; `calculateSaleCommission` in `src/domain/portfolioTransactions.ts`.

Commission configuration is normalized from canonical/legacy aliases. Existing defaults are:
- per-share fee: 0.012
- trade-value rate: 0.0012
- minimum per order: 1.2

For a positive finite share quantity (q), non-negative finite transaction value (V), per-share rate (c_s), value rate (c_v), and minimum (m):

`commission = max(m, c_s × q + c_v × V)`

- The rate is a decimal multiplier, not a percentage-point number.
- A non-positive/invalid quantity is a no-op in the low-level `calculateCommission` compatibility boundary.
- A positive-quantity transaction with invalid/negative proceeds throws.
- Invalid/negative/non-finite commission configuration throws.
- `calculateTrancheCommissions` applies the minimum independently to each tranche/order, then sums those commissions.
- `calculateSaleCommission` uses the shared formula and rounds the returned sale commission to two decimal places.
- Do not assume all commission call sites have the same rounding point; preserve their existing caller contract.

## 5. FIFO cost-basis and partial-sale contract

**Source:** `allocateFifoSaleTranches` in `src/domain/portfolioTransactions.ts`; validation in `src/domain/saleCostBasis.ts`.

Before allocation:
- Sale quantity must be finite and positive.
- Acquisition lots must exist and pass cost-basis validation.
- Sum of lot quantities must explain the recorded open position within the validator's tolerance.
- Entry prices and commissions must be valid; aggregate entry commission must not be understated by explicit lot commission.

Allocation:
- Sell oldest acquisition lots first (FIFO).
- Sold cost basis is the sum of sold quantity × each lot's entry price.
- Explicit per-lot buy commission is allocated proportionally to the quantity removed from that lot; the allocated/remnant fee is rounded to cents per lot.
- If lot commissions are absent/incomplete, the unassigned aggregate buy commission is allocated proportionally by sold quantity.
- Sold cost basis is returned to eight decimal places; allocated commission uses two-decimal precision.
- Remaining tranches are returned without mutating the input tranches.

A materially inconsistent/missing lot ledger blocks the sale calculation; it must not silently fall back to current quote × shares.

## 6. Sale accounting and proceeds settlement contract

**Source:** `calculateSaleAccounting`, `calculateSaleCommission`, `settleSaleProceeds`, and `createClosedTradeRecord` in `src/domain/portfolioTransactions.ts`.

### Realized sale accounting

Inputs include validated open quantity, sold quantity, signed portfolio balance, selected position tranches, all portfolio positions/tranches, broker borrow assumptions, allocated buy commission, sell commission, sale proceeds, sold cost basis, and optional deterministic clock.

- Selected position investment = sum of each selected tranche's quantity × entry price.
- Total portfolio investment = sum of the same measure across positions that have tranches.
- Position weighting is bounded by 1: selected position investment / total portfolio investment (or 1 when the portfolio total is zero and selected position investment is zero).
- The absolute signed balance is allocated using that investment weight.
- Daily borrow rate = annual borrow rate / configured day-count basis (360 or 365).
- Accrued interest uses the existing daily compounding and rollover-date calculation. Any already-recorded position margin charge is a floor; current accrual may not reduce the recorded charge.
- The sale's allocated margin interest is position interest × sold quantity / open quantity, rounded to cents.
- Total commissions = allocated buy commission + sell commission, rounded to cents.
- Gross realized profit = sale proceeds − FIFO cost basis, rounded to cents.
- Net realized profit = gross realized profit − total commissions − allocated margin interest, rounded to cents.
- Net cash proceeds = sale proceeds − sell commission, rounded to cents. Margin rollover interest is already reflected in signed balance and is not deducted from cash proceeds again.

### Broker Trades display fallback

For the read-only broker Closed History table:
- Prefer a finite TradeNet-reported gross `profit` value when present.
- When it is absent, derive gross realized P&L as `(sell execution price − FIFO-weighted acquisition price) × sold quantity`. The sell price must be a positive execution price or a positive `tradeValue / quantity` fallback.
- Derive this value only when the FIFO attribution covers every sold share and every matched acquisition lot has a known positive recorded price. Unmatched quantity or missing cost/price evidence keeps P&L unavailable; do not use a current quote or broker aggregate average as a substitute.
- Subtract all known fee and commission components. When one or more margin-fee or commission inputs are missing but gross P&L and FIFO cost basis are complete, show only the result after known costs as an **upper bound** (actual net P&L may be lower); do not present it as exact. Missing fee components remain unavailable, not zero.
- Keep bounded rows out of the exact Known Net P&L aggregate and win-rate denominator. Mark the row with a `≤` prefix and an explanatory tooltip.
- If gross P&L or FIFO cost evidence is incomplete, net P&L remains unavailable.
- This calculation is display-only. It does not write to the portfolio snapshot, closed-history record, or transaction journal.

### Debt-first settlement

`settleSaleProceeds(debt, freeCash, netProceeds)` clamps negative legacy debt/cash/proceeds to zero, but rejects non-finite inputs. It repays debt first; any remainder increases free cash. Existing free cash is unchanged when proceeds do not exceed debt. It does not itself impose a new currency conversion or interest calculation.

### Closed-trade compatibility record

`createClosedTradeRecord` writes the legacy aliases (`avgBuyPrice`/`entryPrice`, `sellPrice`/`exitPrice`, date aliases, commission aliases, and net-profit aliases) alongside the canonical values. Holding days are computed from the date interval using rounded calendar-duration days in this helper. Preserve these persisted aliases unless a separately approved schema migration changes them.

Legacy rows may legitimately lack `date`, `shares`, `holdingDays`, `feesAndCommissions`, `netProfit`, and other optional financial evidence. `normalizePortfolioState` must preserve those fields as unknown rather than synthesize a current date or numeric zero; an explicitly stored zero remains a known zero. Valid `marginFeeAllocations` objects, including an explicitly empty object, are preserved because the empty object is evidence of a zero allocation. A missing or malformed allocation object is not equivalent to an empty one. Backup import accepts omitted optional legacy fields but rejects supplied malformed values before the atomic commit. No retroactive migration may infer which pre-existing zeroes were fabricated by an older normalizer. Cashflow fee allocation must apply the same rule to broker executions: a missing commission cannot be substituted with zero. A prior aggregate fee can be decomposed into commission only when its previous margin-fee component is independently known; otherwise the recalculated fee total and net P&L remain unavailable until authoritative commission evidence is available.

## 7. Margin interest, projection, and rollover contracts

**Sources:** `calculateMarginInterest`, `calculateProjectedDebt`, `calculateAccruedFees`, `findProjectionBreakevenDay`, `calculateBreakevenDays`, and `processRollovers` in `src/domain/portfolio.ts`.

- Annual borrow rate is divided by day-count basis (default 365 at these helper boundaries); configured values are validated at the relevant caller.
- Margin interest compounds daily against the eligible tranche principal and margin utilization ratio.
- Position-level calculations can use an allocated debt/total debt ratio; do not charge the full portfolio debt against every position.
- When explicit day counts are not supplied, tranche dates and configured rollover time are used.
- The configured rollover time defaults to 04:00 in `Asia/Yerevan`; tests must pin the clock and not depend on the host timezone.
- The `processRollovers` path stores the actual last processed rollover boundary and rounds the debt to cents after each daily cycle.
- `calculateProjectedDebt` mirrors per-cycle cent rounding for each full day; a final fractional day is compounded and rounded at the end.
- `calculateSaleAccounting` rounds allocated interest to cents. Lower-level `calculateMarginInterest` returns a floating-point result and should not be assumed to have already been rounded to cents.
- `calculateAccruedFees` normalizes non-finite fee inputs to zero and rounds the aggregate to cents; this is an existing compatibility behavior, not a blanket rule for all financial helpers.

**Projection open-lot availability:** target-price NET and fee projections require complete open-lot cost basis and quantity reconciliation for the selected position and every other open position contributing to the existing invested-cost debt allocation. The projection view uses `resolveMarginPositionAllocationBasis` for this availability check. When the lot ledger is missing, malformed, or does not reconcile to recorded shares, projected NET and fee cells remain unavailable rather than treating missing cost basis as zero. The post-sale account-balance projection remains independently calculable when its signed-balance, free-cash, target-price, and net-sale-proceeds inputs are valid. This is an availability guard only; it does not change target-price, commission, debt-allocation, accrued-interest, or rounding formulas.

**Known compatibility boundary:** repository architecture/audit notes distinguish the active runtime rollover/accrual calculation from the legacy cloud-import `processRollovers` path. Their time-boundary and rounding history must remain separately covered until explicitly reconciled. Do not unify, re-timezone, or re-round them as part of PT-01 or a cleanup-only change.

### Post-sale account-balance floor horizon

`calculatePostSaleBalanceFloorHorizon` finds the first calendar day when a hypothetical sale at the selected positions' configured target prices (PTs) would leave the projected signed account balance strictly below the configured minimum (−$450 USD by default). It uses net sale proceeds after sell commission, available free cash, and the projected signed account balance. Negative margin debt compounds using the existing daily cent-rounded debt model. Equality with the floor is still allowed; the breach day is the first day below it.

This horizon is independent of net-P&L breakeven. The portfolio header reports the time/date until the post-sale balance floor is breached, and the projection table extends to that balance-floor milestone. Each row's NET value continues to report projected net P&L separately; it is not used to determine the floor horizon.

`findProjectionBreakevenDay` remains a separate net-P&L search helper. Where a scenario such as Buy More supplies a `BreakevenBalanceConstraint`, that scenario also checks the hypothetical post-sale balance at its own projected net-P&L breakeven day. This scenario-specific check does not define the portfolio carry horizon.

When any required signed-balance, free-cash, or target-price net-proceeds input is missing or non-finite, the post-sale balance estimate is unavailable. The calculation does not substitute zero for missing sale-price or balance evidence. The −$450 floor is an app planning constraint, not a broker buying-power, maintenance-margin, or liquidation guarantee.

## 8. Freedom financing-fee allocation and currency boundary

**Sources:** `calculateFreedomMarginFeeAllocations` in `src/domain/freedomMarginFees.ts`; row provenance in `src/domain/freedomCashflows.ts`.

- Only rows identified as Freedom API rows (IDs beginning `freedom-`) are eligible.
- Financing-fee text is matched against the existing financing patterns and excludes trade-commission rows.
- USD financing rows are allocated against FIFO exposure segments that were open on the fee date. Exposure weight is margin-funded quantity × buy price; explicitly cash-funded quantity is excluded, and mixed tranches contribute only their margin fraction.
- Each fee is split in integer cents using largest-remainder distribution, preserving every cent across the closed and still-open portions.
- The closed portion is stored by cashflow ID on the corresponding broker sell execution as `marginFeeAllocations`. The remaining open portion is stored separately on the originating buy execution as `openMarginFeeAllocations` / `openMarginFee`. These two buckets are mutually exclusive; when an open lot later sells, recalculation transfers its historical fee share from the buy-side open bucket to the sell-side closed bucket.
- Open buy-lot fees are also aggregated by ticker onto the active Margin position as `brokerMarginFeeAllocations` / `brokerMarginFee` for display. This imported broker amount is separate from the app's modeled `marginCharged` accrual and never mutates it.
- Without broker execution history, the app fallback splits fees across historical closed app trades and current app-owned Margin-position tranches. The open portion is stored on the position using the same broker-fee fields; it is not copied into `marginCharged`.
- Active lots without an explicit funding classification use the active portfolio's Cash default. A sale with no explicit or inherited classification retains the established closed-history Margin fallback; explicit tranche/ticker classification is carried across partial closes.
- Broker-execution history is the primary source; app closed trades and active app Margin positions are a compatibility fallback only when broker execution history is absent.
- Known non-USD cashflows and known non-USD executions are excluded from USD allocation. The app does not convert EUR/AMD/other currencies; a foreign-currency fee must not be mixed into USD realized P&L without a separately specified and timestamped FX conversion.
- **Legacy compatibility:** missing/blank currency is currently treated as USD. This behavior remains explicit and should be reviewed before tightening because changing it can alter historical fee attribution.

The fee allocator does not convert EUR/AMD/other currencies to USD. A foreign-currency fee must not be mixed into USD realized P&L without a separately specified and timestamped FX conversion.

### Cashflow sync identity and correction semantics

- Cashflow history is merged from the local history sidecar, encrypted cloud record, any legacy portfolio snapshot rows, and the latest broker response. For duplicate stable IDs, authenticated cloud facts override local sidecar copies; local-only rows remain because the provider has no verified deletion/tombstone contract. Fresh broker evidence is applied last and can correct a matching cloud row. `mergeFreedomCashflowRows` keeps source precedence explicit: later sources override earlier row facts.
- A broker correction carrying the same stable operation ID replaces that row's amount/date/details. The fee allocator then rebuilds per-execution and open-lot allocations from the merged history; it does not add the corrected allocation on top of a stale allocation.
- Different provider operation IDs remain separate even when date, amount, description and currency are identical. Do not deduplicate broker rows by visible amount/date alone.
- The current provider adapter has no verified deletion/tombstone contract. A row missing from an incremental page is not evidence that an older operation was deleted, so saved history is retained. A cancellation or refund must arrive as an explicit provider correction/reversal row; absence must never silently erase an allocation.
- When TradeNet omits an operation ID, the normalizer creates a synthetic ID from date, type, amount, currency and description. That identity preserves separate same-day rows conservatively, but an amount correction cannot be proven to refer to the same source operation and may appear as a second row. Do not claim correction reconciliation for such rows without a provider ID or another stable source reference.
- Incremental reads use the latest persisted cashflow date with a one-calendar-day overlap. This catches nearby late updates, not arbitrarily old corrections. A full baseline is performed when the account baseline is absent; the current adapter does not prove that every older source correction will be rediscovered after the baseline.
- A provider label containing `margin` is not, by itself, evidence of margin interest or a signed debt movement. Only explicit interest/financing/borrow-fee wording or a `Margin Fee` label is classified as `margin.interest`; margin-only labels such as `Margin Call`, `Margin Charge` and `Margin Adjustment` remain untyped and are shown by PT-04 as unclassified until the provider contract supplies an explicit category and signed meaning.
- PT-04 pairs cashflow amounts only when broker and app currency codes are both present and equal. Missing currency is unknown evidence, not a wildcard; affected rows remain visible, are not paired, and suppress absence-based conclusions. Known unequal currencies can be reported as mismatches without FX conversion.
- PT-04 also requires a verifiable broker cashflow timestamp before attempting any candidate match. A missing or malformed provider date is not replaced with the app event time; the row remains counted, excluded from pairing, and suppresses absence-based conclusions. A parseable date-only observation remains eligible for the existing timing window.
- The sync must persist the canonical portfolio snapshot before checkpointing the separate encrypted history record. A failed canonical save aborts the history write; an unconfirmed cloud write is reported as partial and remains retryable. The account/session guard must be checked after every asynchronous boundary.

## 9. Funding classification contract

**Sources:** `normalizeActiveTrancheMix` and `resolveActiveTrancheMixInput` in `src/domain/freedomPortfolio.ts`; `resolveClosedTradeAllocation` in `src/domain/closedTradeAllocation.ts`.

- Funding classification is `cash`, `margin`, or `mix`.
- A mixed allocation preserves the relative cash/margin ratio when total quantity changes.
- Invalid/missing allocations fall back to the current normalizer's cash-only default; do not silently reinterpret those values as broker-confirmed funding facts.
- Closed-history allocation prefers explicit saved user/admin classification; otherwise it uses inferred FIFO attribution.
- For a mix row, cash quantity is bounded by total closed quantity and margin quantity is the remainder.
- Guest attribution may only be assigned to the cash-funded share quantity.

Funding classification is app-owned metadata, separate from broker position quantity and market value.

## 10. Backup/import validation boundary

**Source:** `normalizePortfolioBackup` and `normalizePortfolioState` in `src/domain/portfolio.ts`.

- A backup must be a recognized object and present top-level containers must have the expected shape.
- If canonical `positions` exists, legacy `holdings` must not be used to conceal a malformed canonical position container.
- Canonical share quantities and tranche quantities/prices are validated as finite, positive/non-negative values according to field semantics.
- When a position has canonical tranches, their total quantity must agree with recorded shares.
- Legacy `holdings` migrate into canonical `positions` only when the `positions` property is absent.
- Runtime credential fields such as `gatewaySecret` and legacy `marginBalance` are excluded from normalized/imported state and backup exports.
- Current state is not to be replaced until import validation has succeeded and the user confirms the import.

## 11. Broker-reconciliation discrepancy taxonomy

PT-01 defines the categories to use when the broker reconciliation workstream is implemented. This taxonomy is a specification; it does not claim that a full reconciliation workflow already exists.

| Discrepancy class | Compare | Typical explanation to investigate | Do not auto-correct |
|---|---|---|---|
| Position quantity | Broker-reported quantity vs app active quantity/lots | Execution not yet included in one side, partial fill, timing/cutoff, missing import, corporate-action adjustment | App-owned lot history or active quantity |
| Account cash / debt | Broker balance by currency vs app signed balance and free cash | Settlement timing, cashflow not imported, fee, transfer, currency sub-account, snapshot as-of mismatch | App cash/debt based solely on an aggregate position snapshot |
| Execution history | Broker executions vs app trade/transaction history | Missing/duplicate execution, partial fill, cancellation/correction, out-of-order events | Existing transactions without execution-level evidence and an auditable correction |
| Cost basis / lots | Broker-reported average/total basis vs app FIFO tranches | Different lot method, fees, partial-sale allocation, transferred position, missing acquisition history | App FIFO cost basis from a broker average price |
| Market price / market value | Broker price/value vs selected quote provider price/value | Different provider, exchange, market session, delayed quote, currency, observation timestamp | Price provenance or a valid newer source with an older aggregate snapshot |
| Commission / fees / financing | Broker execution/cashflow fees vs app commission and margin-fee allocations | Per-ticket minimum, fee currency, financing window, duplicate fee row, missing fee detail | Historical fee attribution without matching source evidence |
| Currency / FX | Currency code and amount on each side | Separate currency ledger, missing conversion, FX timestamp/rate direction, base-currency mismatch | Sum of unlike currency values or inferred FX rates |
| Snapshot / timing | Observation time, receipt time, effective date, settlement date, rollover boundary | Stale snapshot, asynchronous refresh, timezone/day-boundary, event ordering | A newer local receipt timestamp as proof that the underlying observation is newer |

A discrepancy record should carry at least: portfolio/account scope, normalized instrument or balance key, category, app-side value, broker-side value, unit/currency, quantity/amount delta where valid, both source identities, observation/as-of timestamps, client receipt timestamps, detection time, severity, and resolution state.

Recommended resolution states are `open`, `explained_by_timing`, `requires_user_review`, `accepted_as_documented`, and `resolved`. Every state change that alters app-owned accounting must be auditable and attributable to an explicit authorized action. A mismatch is not permission to overwrite either side.

### Reference-fixture coverage

The independent examples below pin the current behavior; they do not claim that all discrepancy categories above are already detected automatically.

## 12. Independent reference fixtures

The PT-01 test file `src/domain/financialReferenceFixtures.test.ts` pins independent expected values across representative paths:

| Fixture | Input summary | Expected reference result |
|---|---|---|
| Valuation with cash and margin | signed balance -1,200; free cash 250; margin holdings 10 × 105; cash holdings 2 × 55 | cash 250; debt 1,200; holdings 1,160; equity 210 |
| Mixed funding | total 10 shares; cash 4; margin 6 | cash quantity 4; margin quantity 6 |
| Partial FIFO sale | 5 × 10 + 5 × 20, buy fees 1 + 2; sell 6 | basis 70; allocated buy fee 1.40; remaining 4 × 20 with fee 1.60 |
| Partial sale accounting | proceeds 150; basis 70; buy fee 1.40; sell fee 0.50; recorded financing charge 5; sell 6/10 | gross 80; allocated financing 3; total commission 1.90; net realized 75.10; net cash proceeds 149.50 |
| Full liquidation of remaining lot | proceeds 120; basis 80; buy fee 1.60; sell fee 0.50; financing charge 2 | gross 40; total commission 2.10; net realized 35.90; net cash proceeds 119.50 |
| Debt-first proceeds | debt 80; cash 5; net proceeds 100 | debt 0; cash 25 |
| USD fee allocation | USD and EUR trades/fees with equal exposure | only USD fee is allocated to USD trade; EUR fee/exposure is excluded |
| Stale data | complete fresh, delayed/stale/unknown, missing balance, unpriced position | current, provisional, or incomplete according to precedence |
| Rollover | $1,000 debt; 36.5% annual rate; 365-day basis; one 04:00 Yerevan rollover | debt becomes $1,001.00 |

These fixtures are reference examples, not a complete proof of every broker/provider's behavior. Existing focused domain tests remain part of the baseline and should not be duplicated or weakened.

## 13. Known gaps and follow-up decisions

1. **Consolidated FX valuation is not implemented by the current valuation API.** PT-01 records this limitation; a future FX workstream must define currency conversion before cross-currency totals are shown.
2. **Rollover histories are intentionally distinct.** A separate compatibility investigation is required before any unification or formula change.
3. **Commission call sites have different rounding points.** Future changes must name the call site and order/minimum semantics being altered.
4. **Missing balance fallback is finite but not authoritative.** Consumers must respect `accountBalanceAvailable` and reliability status.
5. **Blank currency is accepted as USD by the legacy Freedom fee allocator.** Tightening that behavior requires historical impact analysis.
6. **Market price freshness is metadata separate from price arithmetic.** A new valuation policy must not infer observation time from receipt time.
7. **Broker reconciliation and live authenticated verification are not proven by fixtures alone.** Keep authenticated TradeNet/browser validation as release gates.

## 14. Change-control checklist for future financial work

Before changing a contract:
- Identify the source function, every caller, persisted field, and UI/report consumer.
- Add an independent known-answer fixture before changing the formula.
- Record currency, units, sign convention, time zone, timestamp semantics, rounding point, and missing-data behavior.
- Compare old/new behavior on real historical snapshots with private identifiers redacted.
- Test partial/full close, cash/debt, fees, interest, backups, cloud restore, and broker reconciliation as applicable.
- Include migration and rollback notes for persisted data changes.
- Update this document and the roadmap issue/PR with the explicit accepted contract change.
- Never label a mock result as authenticated broker or production verification.


## 15. Cash Activity read-only ledger contract

The Trades workspace includes an admin-only, read-only Cash Activity view. It presents normalized broker cashflow history beside app-owned journal events as a projection of the canonical portfolio store; it is not a second cash ledger and has no user-facing create/edit path.

- Broker cashflow rows remain source evidence. Their journal copies use the broker actor, retain the external source reference and signed external amount, and do not contain local cash or margin-debt deltas. Import or refresh never posts the broker amount into `cashCushion.freeCash` or signed `balance`.
- The shared classifier remains the category boundary for broker import, cashflow reconciliation, performance income/cost summaries and the Cash Activity view. Credited interest is `interest.income`; margin financing is `margin.interest`; tax and commission retain separate categories even though both use the fee event type. Explicit `Corporate action tax` descriptions are classified as tax before the generic corporate-action fallback; generic corporate actions remain without an inferred cash direction.
- A tax row with a fallback (non-provider) identity may show its signed, source-reported cash impact, but it remains provisional and is excluded from verified USD totals and stable-ID reconciliation. App-side debt-only entries without currency retain their amount and debt-only semantics but remain provisional and are not included in USD totals.
- Ambiguous margin labels, margin-balance adjustments, dividend reinvestment and provider-specific unknown rows remain unclassified. They are not inferred to be deposits, fees or margin interest.
- A row without a provider operation ID receives a deterministic fallback display identity and is marked provisional. Duplicate-looking rows in one provider response are retained separately. Fallback identities do not qualify as verified broker fee inputs or confirmed reconciliation matches.
- The former `PortfolioStore.postCashActivity` command and its UI form have been removed. Separate internal account-balance setter commands remain outside the Cash Activity view and have no user-facing Cash Activity entry controls. Persisted user-authored cash activity and eligible cash/margin adjustment events are retained as historical journal records; they are not deleted, rewritten or replayed. The Cash Activity view marks user-authored manual cash/margin events provisional and excludes them from verified USD flow summaries.
- `PortfolioState.positions` is unchanged by Cash Activity. Current available cash is read from `cashCushion.freeCash`; signed `balance` is the margin-debt source, with negative values representing debt. The current debt display is `max(0, -balance)`; positive signed values are not labelled as debt.
- The headline history metric is one net USD cash result, calculated as verified inflows less verified outflows from rows matching the active search, category, period, source and data-quality filters, with complete amount, date, currency and signed movement evidence. It aggregates the complete filtered result set, not only the current table page. Gross inflows/outflows remain calculation inputs, not separate headline cards. Label the result as cash movement, not realized trading P&L. If no eligible verified USD cash row remains, the result is unavailable rather than zero; an actual verified zero-movement row may still contribute a zero total. Current cash and debt cards remain account-state values and do not change when history filters change. Missing values are never coerced to zero.
- The Cash Activity display and period filter parse Excel numeric day serials using the Excel epoch without changing persisted date strings or fallback IDs. Date-only source values display as calendar dates without an invented midnight time.
- TradeNet `getUserCashFlows` history is paginated with an explicit page size and offset. The Worker must fetch through the broker-reported total and validate that total and page completeness remain consistent. Any provider error, changing total, premature empty/short page, malformed row, or configured retrieval cap returns an error instead of a partial "complete" history; the client retains last-known-good rows.
- TradeNet `type_code`/`type_code_name` are explicit transaction-type evidence. Only known provider codes and the human transaction label are used for classification; unrelated raw metadata must not change the row category. The provider's signed `sum` is the reported cash movement (negative means debit), while `sumRaw` is retained as the base amount before extra commissions. Unclassified rows remain visible with their reported amount, but they do not contribute an interpreted cash/debt impact or verified USD totals. Trade-generated `trade`/`dvp`/`otc_trade` cash legs (and `trade_cancellation`) are categorized as trade settlements: they retain their signed cash movement in the read-only ledger but are not journaled as income/cost events or external TWR/MWR contributions. A legacy saved TradeNet trade row without a signed raw field is eligible only when its stable provider identity (including an older saved normalized numeric operation ID (`freedom-{id}`) even if the identity-quality marker is absent, but only when that ID exactly equals the TradeNet trade reference), exact `TRADE-{tradeId}-{currency}` label, leading Buy/Sell description, single matching trade reference, currency, and already-signed stored amount all agree; synthetic date-derived IDs, duplicate-suffixed IDs and explicit fallback identities remain ineligible, and the amount sign is not reconstructed or mutated. Mismatched, unsigned or conflicting rows do not use this fallback. A `TRADE-{tradeId}-{currency}` label may be sourced from the beginning of the description when the normalized type field is a display label; explicit `trade`, `dvp` and `otc_trade` codes are compatible with the fallback, while cancellations and other operation codes are not. Transfers remain subject to the strict signed-evidence rule. `block`, `unblock`, `block_commission`, `unblock_commission` and `pending_card_authorisation` are order-reservation records: the reported amount remains visible, but there is no settled cash/debt impact and they are excluded from verified settled-cash totals. Older numeric-label rows without provider codes may be classified only by explicit `Debiting/Crediting funds under order <id>` or `Funds blocked/unblocked under order <id>` descriptions; generic account debits remain unclassified. No such record mutates canonical cash or margin balances. Plural dividend descriptions are recognized when the provider type code is absent.
- Malformed broker rows with missing dates or amounts fail the normalization batch rather than being silently skipped. A malformed member therefore cannot disappear from a partially successful import or be interpreted as a zero movement.
- The explanatory income/cost summary remains separate from TWR/MWR and is not added a second time. Its existing duplicate-matching behavior for already-persisted legacy manual entries is retained: a unique broker row match by event type/category, currency, signed amount within USD 0.01 and timestamp within 24 hours is counted once, preferring the broker row. Ambiguous, contradictory or opposite-sign matches withhold the summary rather than guessing.
- Identical normalized observations under one stable broker cashflow ID are counted once; conflicting facts under that ID make the income/cost summary unavailable. Fallback identities remain separate and provisional.
- Capitalized margin interest is reconciled using its financing/debt amount, not its intentionally zero cash delta. A cash transfer or balance adjustment with a missing or malformed amount makes performance unavailable; it is never interpreted as a zero movement.

Cash Activity does not create a broker order, transfer or account-write API and does not mutate open positions, closed-trade cost basis, lots or previously allocated commissions. Existing reversal controls for eligible legacy balance-adjustment events remain audit corrections; they do not create new cash activity.

The manual posting path has been retired. Validate this read-only contract through the Cash Activity component tests, financial integration regressions, translation-parity tests and the exact-head GitHub Actions result for the delivery PR.

## 16. Broker-reported Net Assets history

The administrator Net Assets chart consumes only validated daily snapshots returned by TradeNet `getBrokerReport`. Each date is queried with `date_start` set to the previous calendar date, `date_end` set to the requested report date, `time_period: "23:59:59"`, and `type: "account_at_end"`. Same-day start/end windows can be empty; the two-date window is required by the broker API.

The chart value is the broker's `report.account.net_assets` field. The application never reconstructs it from cash, securities, trades, corporate actions, cashflows, or current quotes. The report's `positions_from_ts.ps` account snapshot is required as a completeness check; historical position detail, when inspected, uses `posval`, not quote-sensitive `market_value` or `close_price`. The Worker returns only the normalized account total, report date, currency, report block, cut time and receipt provenance. Raw account, cash, position and credential fields remain server-side.

Only finite USD observations with valid ISO report dates, `account_at_end` provenance and the `23:59:59` cut are accepted. Explicit zero is valid; missing, invalid, ambiguous-currency, non-USD or unavailable results create no observation. The chart does not fall back to the live portfolio stream, app estimates, quote × quantity, or transaction reconstruction. It shows only dates for which the broker actually returned a valid report.

Broker-report observations are persisted separately as `brokerNetAssetsHistory` and in the v3 `BrokerStreamDO` history store. They are bounded to 1,095 observations and merged by report date. The server keeps the first valid observation for a report date; an idempotent retry does not rewrite that broker fact. Authenticated startup loads the server series before the browser gap-filler requests any missing dates. Each successful browser gap-fill report is now appended to that same v3 store before the Worker confirms it to the client, so later sessions recall completed history from one server read instead of requesting those dates again. The initial gap-fill remains bounded by the broker's existing request cadence; persistence removes repeated historical fetches, not the one-time upstream backfill. The client cache remains account-session scoped and last-known-good; it merges valid server observations without replacing newer local observations. The series stays separate from `performanceValuations`. The latter may still contain app-derived estimates for the independent cash-flow-adjusted performance calculation; they are never passed to, counted by, or plotted in the Net Assets chart. A report or persistence failure preserves the last-known-good broker series and is retried later; it never writes zero or an estimated replacement.

Backfill uses the New York U.S.-equity trading calendar, runs newest missing dates first, and is bounded to 50 reports per batch with at least 1,050 ms between requests. Remaining dates resume in the background after a 15-second pause. The Worker also enforces its 60-per-minute proxy limit per administrator client IP and action; this limiter is shared across administrator accounts using the same client IP. Session identity guards prevent a late response from being persisted after an account switch.

Consolidated non-USD portfolio valuation remains disabled: broker/app valuation observations and the performance reporting currency are USD-only. A separate adapter may convert dated non-USD cashflows, trade movements, and income/cost inputs into USD using complete TradeNet rates effective on the exact UTC calendar date of each source event. This does not convert positions, balances, or valuation observations.



## 17. Broker-sourced performance returns

The performance report may use the validated `brokerNetAssetsHistory` series as its valuation input. When at least two valid TradeNet observations are stored, that broker series takes precedence over `performanceValuations`; the report does not splice broker totals together with app-derived valuation estimates. Broker observations remain distinct persisted evidence and must pass the existing USD, `account_at_end`, report-date and `23:59:59` validation contract in section 16.

A complete cashflow-history baseline is still required. The report locates the earliest stored performance valuation snapshot marked `cashflowHistoryComplete` and uses only broker report observations at or after that baseline. At least two such broker observations are required. If the baseline is absent or fewer than two broker observations remain after it, performance is unavailable; the report does not fall back to app-derived estimates on this broker-observation path. This prevents apparently precise TWR/MWR values from being calculated over an interval where external cashflow history is not verified.

When fewer than two validated broker observations exist, the existing `performanceValuations` path remains available under its existing rules: at least two observations, continuous verified cashflow coverage from the first complete baseline, one consistent valuation source, and one consistent currency. Mixed broker/app-derived valuation snapshots and mixed currencies remain unavailable rather than being silently combined.

For either eligible source, the established time-weighted and money-weighted return functions remain the calculation methods. External cashflows are mapped separately from valuation points; trade-settlement cash legs are not reclassified as external contributions. The income/cost summary remains a separate explanatory result and is not added a second time to TWR/MWR. USD inputs pass through unchanged. Dated foreign-currency external flows, trade security gross/net values, explicit non-USD fees, and income/cost inputs are normalized into USD before entering the unchanged kernels. Trade `cashDelta` and `marginDebtDelta` remain unchanged because they are signed movements in the canonical USD account cash/debt ledger, not the instrument's quote currency. Conversion of quote-currency amounts uses only a complete TradeNet `USD -> quote` (`BASE_TO_QUOTE`) rate whose requested and effective dates both equal the UTC calendar date of the source effective timestamp; the foreign amount is divided by that positive rate without intermediate rounding. Source codes and matching source titles are mandatory. Missing, partial, unavailable, carried-forward, conflicting or unknown-currency inputs make the affected report unavailable and expose the missing date/currency requests; no inverse pair, current spot rate, interpolation, estimate or zero is substituted. The valuation observations themselves remain USD-only and are never FX-converted.

Persisted broker observation `timestamp` remains a stable UTC-midnight date key. For TWR/MWR calculations, the performance adapter derives the actual epoch instant for the provider's `23:59:59` `America/New_York` cut from the report date using DST-aware timezone conversion. Cashflow effective timestamps and complete-cashflow baseline timestamps are compared with that report-cut instant, not the persisted date key or `receivedAt`. Receipt time records when the observation reached the system and must never be substituted for its as-of cut or used to shift the report date. Daily/monthly/yearly frequency buckets and user-facing broker report dates retain the provider's New York `reportDate`, even when the corresponding epoch instant falls on the next UTC calendar day.
