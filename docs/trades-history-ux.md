# Trades history UX contract

The Trades desk presents cached records immediately while keeping broker freshness explicit.

## Provider freshness and refresh

- The Trades header distinguishes TradeNet execution history from cashflow reconciliation.
- The displayed provider-refresh timestamp advances only after a successful TradeNet REST execution-history read.
- Re-emitting cached rows because a healthy stream is connected, or reusing a recent cached read, does not advance provider freshness.
- The explicit **Refresh history** action uses the existing waitable interactive broker request so it performs a provider catch-up rather than merely replaying cached history.
- A failed refresh leaves last-known-good history visible and labels it stale with a retry path.
- The automatic catch-up requested when Trades mounts is quiet when cached rows are already available. The header refresh indicator is reserved for the explicit **Refresh history** action; a desk with no cached records keeps its initial loading state until the first read settles.
- The global cloud indicator represents encrypted cloud workspace synchronization, not broker freshness. Background checkpoint writes and scheduled guest-projection reads do not enter an animated pending state; explicit/manual operations own the aggregate progress state. Errors and revision conflicts remain visible. A successful quiet checkpoint also cannot clear an explicit Manual Sync that is still in progress; errors and revision conflicts continue to surface immediately.
- Repeated Manual Sync requests within one authenticated session join the active request instead of launching duplicate provider calls. Requests from a different account session or a later authentication generation of the same account remain isolated, and late results from an old session cannot overwrite the current session's status.

## Closed-trade execution evidence

Broker-backed closed-history cards preserve the individual sell executions even when nearby same-ticker fills are grouped into one summary card. The **Execution and FIFO details** disclosure exposes each sell execution ID, timestamp, quantity, resolved sell price, broker-reported gross P&L when supplied, reported sell commission/currency, allocated buy commission and allocated financing evidence.

Each execution also shows the original buy executions consumed by the existing FIFO attribution, including source execution ID, purchase timestamp, matched quantity, available purchase price/currency, and the funding split recorded by that attribution. The buy-lot list is evidence for the already-calculated sale attribution; the inspector does not run a second FIFO pass or recalculate P&L. App-owned historical rows do not receive synthetic broker execution details.

Unmatched sale quantity is shown separately when the loaded execution history cannot match the full sale to opening purchases. Missing buy price, currency, timestamp, execution quantity, broker-reported profit, commission or financing evidence remains unavailable rather than being filled with zero or inferred. Grouped sell cards retain separate per-fill details so different source facts or funding states are not flattened into one assumed execution.

The inspector is read-only. It does not mutate saved allocations, transaction records, `PortfolioState.positions`, broker history, cashflows, or financial formulas. All labels use the English/Russian localization dictionaries.

## Shared synchronization ownership

Scheduled Closed History refresh, Manual Sync, Trades-page initialization/recalculation, and follow-up work after a new broker fill enter the same account/session-generation-scoped coordinator. Compatible same-session requests join one active operation; a stronger provider refresh queues behind a cache-only Trades pass. A late result from a previous account session cannot update the active session.

The coordinator is the owner of the separately encrypted cloud-history pull/merge, cashflow baseline or overlapping incremental fetch, existing fee allocation/audit calculation, canonical store commit, local snapshot/sidecar persistence, and revision-aware cloud-history push. The Trades desk only renders canonical state and requests that operation. It no longer has a second cashflow API, allocation, or history persistence path. A follow-up is queued when broker executions or other fee-allocation inputs change; the coordinator compares their input fingerprint so distinct snapshots do not join stale work. The saved checkpoint reflects the trade set used to select the cashflow fetch window so a fill arriving during that fetch is not skipped.

The explicit broker-history refresh carries a request ID. Incoming stream/background rows can update what the desk displays but cannot finish a different foreground refresh; only its matching completion may settle that loader. An unowned background refresh also cannot clear the active foreground request ID, and a late completion from a superseded request cannot settle the newest request. This is independent from the cloud workspace indicator and cashflow-reconciliation state.

Operation diagnostics are bounded and in-memory only (counts, coalescing/queue counts and durations). They are not sent to telemetry services and do not satisfy PT-16 privacy/retention approval or PT-17 production observability acceptance.

## Sorting and filtering

Filtering is applied before sorting and pagination. The summary remains scoped to the filtered rows. Sorting supports newest, oldest, exact highest/lowest net P&L, and largest position. Rows with unknown dates, missing P&L, upper-bound P&L, or missing share counts sort after known values; unknown financial values are never coerced to zero for ranking. Sort order and filters are presentation state and do not mutate portfolio records.

## Financial quality explanations

- Upper-bound net P&L is labeled as an upper bound when any required margin-fee or commission input is incomplete.
- Unknown/incomplete net P&L is excluded from exact net P&L and win-rate totals.
- Missing fee or commission amounts render as unavailable, not `$0.00`; a known partial cost total is explicitly a lower bound.
- Missing legacy dates and share quantities remain unknown and sort after known values; no import-time date or zero-quantity placeholder is created.
- These explanations do not change accounting, FIFO matching, commission allocation, or any financial formula.

All added user-facing copy must be localized in English and Russian. The frontend changes are client-side and do not alter the broker API contract, persisted portfolio schema, or canonical `PortfolioState.positions`. Paired Worker orders-snapshot validation is delivered separately to `main` before any dependent frontend behavior is enabled.



## Recalculation and checkpoint efficiency

The Trades fee-allocation fingerprint is a memoized presentation/runtime dependency, not a new accounting cache. It is invalidated when cashflows, broker executions, app closed trades, tranche funding rules, tranche mixes, or (when broker execution history is absent) canonical open positions change. When broker executions are present, open positions are not passed as an allocation source, so quote-only position updates do not force the same large input projection and JSON serialization to run again. The deterministic allocator and its inputs remain unchanged.

Cloud workspace checkpoints read the current canonical state without committing a timestamp-only portfolio mutation. A timer firing is not itself a portfolio change; actual durable mutations continue to update their existing local-save metadata. Cloud revision, encryption, conflict, and last-known-good behavior remain unchanged.


## Shared operation feedback

The global Cloud indicator, the foreground TradeNet execution-history refresh, and the explicit Cash Activity cashflow backfill use the shared presentation-only `OperationActivityIndicator` and delayed-visibility policy. Their state owners remain independent: Cloud follows cloud workspace sync, TradeNet follows the matching execution-history request ID, and Cash Activity follows its own foreground backfill promise. Background cloud checkpoints, cashflow hydration, and fee recalculation do not activate either Trades foreground indicator. During the Cloud indicator's 700 ms spinner debounce, its accessible/status label still reports **Syncing** or **Pending**, never **Offline** for an in-flight request.

All three indicators use the shared 700 ms appearance delay and 650 ms minimum visible duration. The lower-level delayed-visibility controller retains its 400 ms default for other callers. The shared component does not schedule, coalesce or perform synchronization work.

The explicit Cash Activity **Refresh history** action owns a separate foreground cashflow-backfill indicator and an immediate **Refreshing** status. It remains visible independently of the TradeNet execution-history request, so a faster execution refresh cannot make an unfinished paginated cashflow backfill appear idle. The automatic initial cashflow reconciliation and background recalculation remain quiet; they do not activate this foreground indicator.


## Cash Activity workspace

Trades has two views: **Closed trades** and **Cash Activity**. The Cash Activity view reads the canonical store's normalized broker cashflows and app-owned cash/debt journal events; it does not start its own provider requests or create a parallel cash state.

The header remains linked to the existing broker-history/cashflow synchronization owner. Selecting Cash Activity is not itself a refresh. When Cash Activity is selected, the shared **Refresh history** action requests both the interactive execution-history catch-up and a complete paginated cashflow backfill without an incremental date cursor. The full cashflow response is validated before acceptance and merged with saved rows by stable ID, so records missing from an earlier baseline can be recovered without deleting existing history. Opening the tab is not blocked by the foreground Trades execution-history loader; that loader remains scoped to the Closed trades view.

The ledger is read-only and supports search across descriptions/source IDs, category, period, source and data-quality filters. Current available USD cash and margin debt are account-state figures; verified USD inflows, outflows and net movement are calculated from all rows matching the current filters, independently of table pagination. Provisional, unclassified and non-USD rows remain visible but are excluded from verified USD flow totals. Historical rows created by the retired manual-entry command remain visible as provisional app records and are not rewritten or replayed. Margin interest remains distinct from cash movement and is labelled as debt-only when its cash delta is zero.

English and Russian copy is routed through the existing localization dictionaries. The ledger uses the shared keyboard-scrollable table region and page-size/pagination controls so large histories do not render every row at once. Narrow screens retain the full record columns in a horizontally scrollable table; the filter controls and account/history summaries adapt to the viewport.

### Review context and filter recovery

Cash Activity search, category, period, source and data-quality filters, the mobile filter disclosure, current page and page size are presentation-only state owned by the account/session-scoped `ClosedHistoryDesk`. Switching to Closed Trades conditionally unmounts the ledger without discarding this state. The parent desk's existing account identity and session-generation key resets the state when the authenticated workspace changes; no filter data is written to portfolio state, encrypted cloud state or broker history. The existing device-level page-size preference remains in the `useTablePagination` storage.

Each active filter is shown as a keyboard-accessible removable chip. Removing one filter preserves the remaining filters and resets pagination to the first page. **Clear all** remains visible beside the active chips even when the mobile filter disclosure is collapsed. A no-results state distinguishes an empty source history from rows excluded by the current filters and provides a clear-filters recovery action. Filtered financial summaries continue to be calculated over all matching history rows, independently of pagination.


## Responsive history filters

Closed trades retains all existing search, date, performance, funding and sort controls. On narrow screens the controls are grouped in a collapsible filter disclosure; desktop begins expanded. The active-filter count and chips remain visible when the mobile disclosure is collapsed, and Clear filters resets the same existing filter state and pagination. Filtered record counts and the financial summary continue to use the filtered rows rather than the visible page.


## Review-filter recovery

Closed Trades keeps search visible and groups the date, performance, funding and sort controls for narrow screens. Every non-default review control is surfaced as a keyboard-accessible removable chip. Removing one chip resets the page to the first result while preserving the other selections; **Clear all** returns search, filters and sort to their defaults. The mobile active-control count includes search as well as the collapsed controls. The filtered summary remains based on every matching row, not the current page. Clear-all and empty-results recovery actions in Closed Trades and Guest History use a minimum 44px control height for touch accessibility.

Cash Activity retains parent-owned search, category, period, source and data-quality filter state. Active chips and Clear All remain visible outside the mobile filter disclosure. Filtered USD and native-currency movements continue to summarize every matching row. Current available cash and margin debt remain account-state snapshots, independent from the historical period and other filters. The filtered history movement is not a full-account lifetime cash total.

## Guest assignment history presentation

Guest History is an assignment lifecycle ledger, not a current-holdings report. Its open cost-basis and market-value summary covers active assignments in the filtered records; closed sale proceeds and net profit remain distinct. Each row labels active market value separately from closed sale proceeds and labels active unrealized P&L separately from closed net P&L. A group with mixed lifecycle states does not receive a combined value or P&L.

Ticker, lifecycle status and date filters expose individually removable chips and a single Clear All recovery action. Preset and custom date changes return pagination to the first page. Empty source history remains distinct from a non-empty source with no matching filtered records. Guest-only visibility and read-only presentation boundaries are unchanged.
