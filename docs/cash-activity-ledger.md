# Cash Activity ledger

## Status

**Read-only Cash Activity is deployed to production.** The original ledger release was merged through [PR #734](https://github.com/armave/portfolio-terminal/pull/734) and promoted through [PR #735](https://github.com/armave/portfolio-terminal/pull/735). On 2026-11-27, the production Worker cashflow endpoint was updated to retrieve and validate all TradeNet history pages. The deployed Worker commit is `fe24abbc653bcc5db152b1c1d58eda8fb953c6dd`; the post-deployment health endpoint verified that exact SHA in [Worker deployment run #45925587955](https://github.com/armave/portfolio-terminal/actions/runs/45925587955). The provider-field classification, data-quality presentation, mobile card refinements, TradeNet trade-settlement/order-reservation provider-code mappings, and plural-dividend matching are part of the current production release. This follow-up adds the exact legacy description-only order-reservation fallback and replaces gross-flow headline cards with one net cash result. The Pages release workflow validates exact build provenance and same-commit security before publishing. On 2026-12-01, [PR #767](https://github.com/armave/portfolio-terminal/pull/767) added a signed-direction evidence gate: trade and transfer rows without a trustworthy signed amount remain visible as provisional and are excluded from verified USD net totals.

CI browser journeys use deterministic fixtures. They do not certify live authenticated TradeNet records, live Market Depth, or broker-side transaction submission.

## User experience

The administrator Trades desk contains **Closed trades** and **Cash Activity** views. Cash Activity is a read-only chronological ledger of broker cashflows and existing app-owned journal events. It supports search across descriptions and source IDs, category, period, source and data-quality filters. The responsive UI uses the existing English/Russian localization system.

The summary deliberately separates account state from filtered history: current available USD cash and current margin debt are read from canonical state, while one net USD cash result (verified inflows less verified outflows) is calculated across all rows matching the current filters, not just the visible page. Gross inflows and outflows remain calculation inputs but are no longer competing headline metrics. The net cash result is a cash-movement summary, not realized trading P&L. When no verified USD cash rows qualify, the result shows unavailable (`—`) rather than presenting missing evidence as zero movement. In addition, verified settled cash movements in other currencies are summarized independently by currency across all filtered rows, with native-currency inflows, outflows and net movement. These subtotals are never converted or combined across currencies; no FX rate is inferred. The view reports the count of verified USD cash rows included, rows excluded for incomplete or unverified evidence, and non-USD rows excluded from USD totals. The data-quality breakdown distinguishes unclassified operations, provisional identities, and missing amount/date/currency evidence; individual reason counts may overlap. Margin interest is surfaced separately from cash movement when it represents a debt-side entry. The current margin-debt card follows the signed-balance contract: negative `balance` is debt; positive values are not shown as debt.

Broker cashflow dates may arrive as Excel-style numeric day serials. The ledger converts them to their corresponding calendar dates (for example, `46324` is October 29, 2026), preserves date-only precision, and keeps observations with an actual time component as date-and-time values. This parsing is for display and period filtering only; persisted cashflow dates and stable fallback identities are not rewritten.

TradeNet's `getUserCashFlows` response is paginated. The production Worker requests pages of up to 1,000 rows, validates the broker-reported `total` on every page, and combines the pages before exposing a history snapshot. If the total changes, a page is empty/short before the broker-reported total is reached, the response shape is malformed, or the safe retrieval cap is exceeded, the Worker returns an error rather than a partial list. The client therefore retains the last-known-good history instead of treating the first page as a complete account history. When the administrator selects Cash Activity and presses the shared **Refresh history** action, the client omits its incremental date cursor and requests the complete paginated history again; it then merges by stable provider ID, preserving existing rows while recovering older operations that may have been absent from a prior baseline.

TradeNet's `type_code` and `type_code_name` are retained as raw source evidence and used for explicit provider-type classification. The signed `sum` is the broker-reported cash movement (negative means debit); `sumRaw` remains available as the pre-commission base value. Unrelated metadata fields are not scanned as transaction descriptions. Explicit negative-cash-balance fee/commission rows are categorized as fees or commissions, not margin interest. The `trade` code is a trade-generated signed cash leg; `block`/`unblock` codes are order-reservation/release records, not settled movements. Unknown provider types remain unclassified.

Malformed broker rows with missing dates or amounts fail the normalization batch rather than being silently skipped. A malformed member therefore cannot disappear from a partially successful import or be interpreted as a zero movement.

The desktop table uses a compact localized date and omits the separate currency column because both amount columns already format values in their native currency. It retains the full amount display and the debt-only marker. Narrow screens use stacked cards; each card still exposes the activity date, category, expandable description, source/identity quality, currency, broker-reported signed amount, and interpreted cash/debt impact. The reported amount remains visible for unclassified rows; the interpreted impact stays unavailable until a safe category/direction is known. Order-reservation rows explicitly explain that their reported amount is not a settled cash impact.

There is no manual cash activity form or manual posting action. Previously saved app-owned cash activity remains visible as historical journal evidence. Rows created by the former manual-entry command are marked provisional and excluded from verified USD flow summaries; they are not deleted, rewritten or replayed. The administrator-only visibility boundary remains unchanged; guest users continue to receive their server-filtered holdings/LOTS projection and do not load administrator Closed History.

## Ownership and persisted state

There is one canonical state owner: `PortfolioStore`. Cash Activity does not create another store or mutate positions.

- Available USD cash: `PortfolioState.cashCushion.freeCash` (with the existing `cashBalance` compatibility projection).
- Signed margin balance: `PortfolioState.balance`; negative values represent margin debt.
- Broker history: `PortfolioState.cashflows`, retained as normalized source records.
- Auditable commands and broker evidence: append-only `PortfolioState.transactionEvents`.

The ledger combines broker source rows with app-owned events. Broker-authored journal copies are excluded from the app-owned event projection so a broker cashflow is not displayed twice.

## Per-row evidence disclosure

Each Cash Activity row has an opt-in **Evidence details** disclosure on mobile cards and desktop table rows. It shows the summary-treatment decision for that exact row and the reasons a row is excluded from settled-cash summaries. The USD and native-currency totals and the disclosure share the same fail-closed movement-eligibility helper, so the explanation follows the aggregation rule rather than a separate UI approximation.

Broker evidence is deliberately whitelisted: the stable provider operation ID (or the explicit fallback-identity label), provider `type_code` and `type_code_name`, and retained signed/base amount, generic amount, debit and credit fields when present. App journal evidence shows the event ID, origin, actor type, and external execution/order/related-event references when present. The UI does not render the full raw provider object, account/session fields, or actor IDs. Search can match the displayed whitelisted source fields without rebuilding the projection on each keystroke.

The disclosure is read-only and explanatory. It does not reclassify a row, infer a missing sign, change its summary eligibility, write a journal event, or alter cash, margin debt, cashflows, positions, or broker history.

## Classification contract

`src/domain/cashflowClassification.ts` is shared by broker journal ingestion, broker cashflow reconciliation, performance income/cost reporting and the Cash Activity ledger.

| Category | Journal event | USD cash behavior for a manual posting |
|---|---|---|
| Deposit | `cash.deposit` | Increase available cash |
| Withdrawal | `cash.withdrawal` | Decrease available cash |
| Dividend | `dividend` | Increase available cash |
| Credited interest | `interest.income` | Increase available cash |
| Commission / fee / tax | `fee` | Decrease available cash |
| Margin interest | `margin.interest` | Increase margin debt; leave cash unchanged |
| Transfer | `cash.transfer` | Direction-selected increase or decrease |
| Ambiguous adjustment / unknown label | Not guessed | No automatic posting |

TradeNet's explicit `agent_fee_reverted` and `agent_fee_annual_reverted` provider codes remain in the **Commission** category, but their signed amount is normalized as a positive reversal credit. The shared normalizer recognizes explicit reversal wording such as `reverted` in addition to refund/rebate wording. This affects the signed interpretation of imported broker evidence only: Cash Activity stays read-only, and the import does not post the credit to available cash or margin debt. Ordinary agent-fee charges remain negative outflows.

TradeNet trade-settlement rows (`trade`, `dvp`, `otc_trade` and `trade_cancellation`) are identified separately. Their amount is treated as a signed cash leg only when the provider supplies a parseable signed `sum` or an unambiguous `debit`/`credit` fallback from which the normalized amount was sourced (without a competing generic amount). A legacy row with only a generic amount remains visible as provisional unless it matches the narrow legacy TradeNet settlement contract: a stable provider identity, an exact `TRADE-{tradeId}-{currency}` label, a description beginning with Buy or Sell, exactly one matching `(trade #{tradeId})` reference, matching row/label currency, and a non-zero stored amount whose existing sign agrees with the stated side (Buy is a debit; Sell is a credit). The stored amount is not rewritten. Missing identity, an unsigned or opposite-sign amount, a mismatched reference/currency, or any malformed/conflicting signed-direction field keeps the row provisional. If the legacy `TRADE-{tradeId}-{currency}` label is stored at the start of the description rather than the type field, it is parsed only as an exact prefix followed by Buy/Sell details and one matching trade reference. Explicit provider codes are allowed only for `trade`, `dvp` and `otc_trade`; cancellations and other operation codes remain excluded. For saved rows created before the identity-quality marker was persisted, a numeric operation ID in the normalized `freedom-` ID is accepted as provider identity only when the exact trade label, one matching trade reference, currency and already-signed amount also agree; synthetic date-derived IDs and duplicate-suffixed IDs remain ineligible. This compatibility rule does not apply to transfers. The same evidence rule applies to transfers, whose category alone does not establish direction. Rows containing contradictory non-zero debit and credit fields are also provisional unless a valid signed `sum` resolves the direction. No broker journal event is created for trade settlements, and they are not treated as income/cost or an external portfolio contribution for TWR/MWR. The exact legacy `TRADE-{id}-{currency}` label may be parsed from the type field or as an anchored prefix in the description. When a provider type code is present, only `trade`, `dvp` and `otc_trade` may use this compatibility path; `trade_cancellation` remains subject to strict signed-field evidence.

TradeNet order-reservation rows (`block`, `unblock`, `block_commission`, `unblock_commission` and `pending_card_authorisation`) remain visible with their reported amounts and are classified as **Order reservation**. For older rows without provider codes, the narrow description fallback also recognizes `Debiting funds under order <id>`, `Crediting funds under order <id>`, and `Funds blocked/unblocked under order <id>`; ordinary account debits are not inferred to be reservations. They do not represent settled cash or margin-debt movements; the interpreted cash/debt impact remains unavailable and they are excluded from verified settled-cash totals. They do not post to `cashCushion.freeCash` or signed `balance`.

Descriptions explicitly stating **corporate action tax** are classified as **Tax**, not generic **Corporate action**. Their signed provider cash amount is shown as the interpreted debit/credit, but a row without a stable provider operation ID remains provisional and excluded from verified USD summaries. Other corporate actions and corrections remain non-cash audit records unless a supported transaction type establishes a cash leg. A generic margin adjustment or margin-call label is not assumed to be interest. Dividend reinvestment is not assumed to be a cash dividend. Singular and plural dividend/distribution descriptions are both recognized when the provider type code is unavailable.

App-side debt-only events with missing currency remain provisional: their financing/debt amount stays visible as debt-only evidence, but it is not attributed to USD or included in verified USD cashflow totals until currency is present.

## Broker import is evidence-only

Broker refresh merges cashflow rows into the existing history through the app-owned reconciliation coordinator. Journal copies are attributed to the broker, carry their external reference and signed external amount, and deliberately omit local `cashDelta` and `marginDebtDelta`. Import/replay does not post to the cash balance or margin debt.

Provider IDs are preferred. Rows without a provider operation ID get a deterministic fallback display identity and are marked provisional. Duplicate-looking rows in a single provider response are retained as separate rows rather than silently collapsed. Fallback IDs do not qualify as verified broker fee inputs or confirmed reconciliation matches. Same-ID changed records continue through the existing revision/conflict rules.

## Read-only history and legacy data

The former `PortfolioStore.postCashActivity` command and its entry form have been removed; the ledger is not a write surface. Broker cashflow rows are supplied by broker history. App rows reflect portfolio/account journal events produced elsewhere in the application; the Cash Activity view cannot create or alter them. Separate internal account-balance setter commands are not exposed as Cash Activity controls. Any user-authored cash or margin adjustment events they produce remain visible as provisional history and are excluded from verified USD flow totals. Broker imports remain evidence-only: normalized source rows and broker-authored journal copies do not mutate `cashCushion.freeCash` or signed `balance`.

Persisted transaction events are not migrated or deleted. Earlier `manual-cash-activity` rows, along with older manual cash/margin adjustment events, remain visible as app-sourced historical records and are marked provisional. They are excluded from verified USD cashflow totals so user-entered historical data is not presented as broker-verified activity. Current balances are not automatically reversed or recomputed from these historical rows.

## Reconciliation and performance

Broker cashflow reconciliation compares both journal event type and the shared category. That prevents two records that both use the generic `fee` event type (for example, tax vs. commission) from being treated as the same cashflow solely because their amount/date/currency happen to match.

The income/cost summary reads normalized broker cashflows plus app/system-owned income/cost events and skips broker journal copies to avoid duplicates. Its existing matching rules for persisted legacy manual Cash Activity events are retained: when a broker row uniquely matches an older app-owned manual event by event type/category, currency, signed amount (within USD 0.01), and timestamp (within 24 hours), the broker row is preferred and the manual copy is omitted. Equally close legacy candidates, a category/type conflict, or an opposite signed movement withhold the income/cost summary rather than guessing. These compatibility rules protect historical performance reports; they do not provide a new manual-entry path. Identical normalized facts under one stable broker cashflow ID are counted once; conflicting facts under that ID make the summary unavailable. Fallback identities remain distinct and provisional rather than being collapsed by appearance.

Credited interest is shown separately from margin interest. For margin-interest reconciliation, the comparison uses financing/debt capitalization evidence rather than the intentionally zero account-cash delta. These figures are explanatory and are not added a second time to TWR/MWR. Deposits and withdrawals remain the external performance flows consumed by the existing performance adapter.

## Data quality and limitations

- Unknown classifications remain visible and are excluded from verified totals.
- Missing/null, blank, boolean or malformed amounts, currencies, dates and provisional source identities remain visible and are excluded from verified USD summary values. Performance income/cost reporting and reconciliation also reject malformed amount fields instead of coercing them to numeric zero.
- Foreign-currency rows remain excluded from USD totals. Verified settled movements are additionally summarized in separate native-currency subtotals; the UI does not convert currencies or net different currencies together.
- Current available cash and margin debt are shown from canonical state, not reconstructed from broker rows.
- The feature does not edit open positions, closed-trade cost basis, lots, commissions allocated to past trades, or broker records.
- No broker order, transfer or account-write API is added. All broker reads retain the existing read-only adapter and synchronization owner.
- Guest visibility and writes remain bounded by the existing role-specific application/server sync policy; this feature does not introduce a new server endpoint or server-side cash-posting command.

## Validation to retain

Tests cover shared classification and sign normalization, ambiguous-margin fail-closed behavior, duplicate-looking fallback-ID preservation, broker evidence-only journal behavior, category-aware reconciliation, read-only ledger rendering, source/data-quality filters, legacy manual-row visibility and exclusion from verified summaries, separation of current balances from filtered flow summaries, margin-interest debt-only presentation, income-cost reporting and Russian translation parity.

## Production validation evidence

- **Feature PR #720 head:** `e962a62b57db485e931518229f53f5abe75c73a9`; [Pull Request CI](https://github.com/armave/portfolio-terminal/actions/runs/45386375741) and [Security & Workflow Validation](https://github.com/armave/portfolio-terminal/actions/runs/45386375513) passed before merge.
- **Production main commit:** `2cad42ae551ff192d34e409258b1d0baa1e25698`; [main-push Pull Request CI](https://github.com/armave/portfolio-terminal/actions/runs/45387805304) and [same-commit Security & Workflow Validation](https://github.com/armave/portfolio-terminal/actions/runs/45387807799) completed successfully.
- The production-main quality job passed typecheck, Oxlint, the full Vitest suite (**218 files, 2,879 tests**), Vite development-server smoke, dead-code validation, and full plus production dependency audits. Aggregate coverage was 81.99% statements, 76.25% branches, 88.08% functions and 85.31% lines; the coverage-threshold job passed.
- The production build, desktop/mobile browser smoke and performance baseline, and Operations Browser Journey (account, settings and guest) passed. Gitleaks, actionlint, zizmor and CodeQL passed on the production commit.
- The GitHub Pages staging job verified the build artifact's embedded commit and source run ID, then required successful security validation for the same `main` SHA. Pages deployment and its post-publish HTTP smoke both passed. The exact deployment run is [45387805304](https://github.com/armave/portfolio-terminal/actions/runs/45387805304); the published URL is [armave.github.io/portfolio-terminal](https://armave.github.io/portfolio-terminal/).

These checks establish the deployed application artifact and deterministic regression coverage, not live broker connectivity or live Market Depth behavior.


## Responsive filter presentation

Cash Activity retains search, category, period, source and data-quality filters. On narrow screens the controls are grouped in a collapsible disclosure, while desktop begins expanded. Active-filter count and chips remain visible when the disclosure is collapsed. Clear filters resets the existing filters and pagination; verified USD totals still use every matching row rather than the current page.

## Large-history filtering and summary efficiency

The ledger builds a normalized search projection alongside each source-row view model. It includes the existing description, source identity, currency, quality, and localized category label; it is rebuilt only when broker/app history or the interface language changes. Search input changes therefore do not repeatedly concatenate and lowercase every history row.

Filtering and full-filter summary aggregation share one pass over the projected rows. USD movements, native-currency summaries, margin interest, excluded evidence, and data-quality counts are derived together. Pagination remains a presentation-only slice after this calculation, so totals continue to include every matching row rather than only the visible page. The optimization does not change row classification, signed-amount eligibility, cash/debt state, FX behavior, persistence, or accounting.

## Row projection ownership

`src/features/trades/cashActivityRows.ts` owns the deterministic broker/app source-row projection and localized searchable text. It receives the existing canonical cashflow and transaction-event snapshot plus the active interface language; it does not subscribe to the store, persist data, fetch broker history, mutate journal records, or own filters and pagination. `CashActivityLedger` retains the account-state snapshot, view filters, pagination, responsive rendering and disclosure lifecycle. The extraction preserves the shared cashflow classifier, signed-direction evidence rules, provider-identity quality, date-only precision, evidence whitelist, broker-copy exclusion, debt-only interest treatment and native-currency semantics. No cash, debt, FX, P&L, or accounting calculation is changed.
