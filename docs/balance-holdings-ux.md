# Balance holdings and purchase-lot UX

## Scope

This document describes the administrator Balance desk presentation. The client-only UX groups three separate concerns: an overview of currently priced cash holdings, the cash-holdings table, and individual open purchase lots with their funding and guest assignments.

The summary cards deliberately contain no leverage or borrowing metrics. Funding classification remains visible in purchase-lot detail where it is operationally relevant.

## Summary semantics

- **Cash holdings market value** reuses the existing summarizeCashHoldings result. It is shown as unavailable when there are no rows or none have a usable price. A greater-than-or-equal prefix is retained when some positive-quantity holdings are unpriced; the card does not imply that the priced subtotal is complete.
- **Cash holdings** counts the currently rendered holding records only when a broker snapshot exists. Without a snapshot it displays an em dash, not zero; stale snapshots retain their last accepted count with an explicit stale note. It does not claim to count unique tickers or broker accounts.
- **Open purchase lots** counts the existing getActiveTranchesFromTrades output. It remains unavailable while the first trade-history load is pending or has failed without a usable snapshot. When stale last-known-good trade history exists, its count remains visible with an explicit stale note.

The metric cards do not calculate consolidated account equity, cash balance, portfolio P/L, or cross-account totals.

## Holdings search, quality filtering and sorting

The administrator cash-holdings table provides case-insensitive ticker search, an **Unpriced only** filter, and sorting by ticker, market value, unrealized P&L, or allocation. The existing unpriced-holdings notice is also a shortcut to that filter. Clearing the workbench controls restores the default ticker-ascending view.

Holdings remain grouped by their existing guest-assignment group; sorting is applied within each group so ownership context is not lost. Unavailable market value, unrealized P&L, and allocation metrics remain at the bottom in both sort directions. Allocation continues to use the existing display-metric contract and remains unavailable when the overall holding set is not fully priced.

Pagination applies after search and filtering, and a changed query, filter, or sort returns the table to its first page. The filtered record count is shown separately from the account-wide holdings summary. These controls are presentation-only: they do not change portfolio totals, quote state, cash holdings, guest assignments, or purchase lots. Guest stock cards are unchanged.

## Compact administrator summary and controls

The administrator summary uses a responsive two-column mobile / three-column wider-screen metric strip for cash-holdings market value, holding-record count, and open purchase-lot count. Funding attribution is a separate, shallow full-width meter row. The smaller cards reduce vertical weight without combining cash holdings with margin funding or changing any value/status semantics.

The holdings workbench keeps ticker search, sort key, sort direction, and the unpriced-only toggle visible in a compact toolbar. On narrow screens, search and sort use the full row width while the two quick controls share a row. The filtered-row count, clear action, and grouping tooltip share one metadata line. Controls remain labelled, keyboard reachable, and retain the existing touch target height.

These are layout-only changes: search/filter/sort continue to apply to display rows and pagination only, the filtered row count remains distinct from the account-wide holdings summary, and the funding meter remains descriptive rather than a consolidated balance metric.

## Funding allocation editor

The purchase-lot table displays a compact current funding summary and one **Edit allocation** action per lot. Editing opens a dedicated inline panel with Cash, Margin, and Split choices. Split requires explicit cash and margin share quantities. Save is enabled only when both quantities are finite, non-negative, within the lot quantity, and sum to the exact open-lot quantity (within a small IEEE-754 precision tolerance). The editor keeps drafts local until Save; Cancel discards them. A lot quantity change invalidates the open draft and requires reopening the editor.

The editor snapshots the current lot quantity, funding type, and split before opening. If a refresh changes the lot quantity or saved funding allocation while the editor is open, Save is blocked and the user must reopen the editor against the newer snapshot. This avoids silently overwriting a concurrent allocation update.

The existing typed broker event and administrator authorization boundary remain responsible for persisting the saved classification. The UI does not write portfolio state directly. The existing funding classification default and normalization compatibility behavior are unchanged.

## Financial and data boundaries

- PortfolioState.positions remains canonical; cash holdings and active purchase lots continue to use their existing projections and broker-history inputs.
- The page does not assume that individual purchase-lot quantities can be directly summed against broker aggregate holdings. Account attribution and source semantics must be verified before implementing a cross-view reconciliation warning.
- No market value, average cost, allocation percentage, cash amount, or P/L is recalculated by the new presentation layer.
- Missing, malformed, unpriced, stale, or unavailable inputs remain distinguishable. Partial cash-holding value keeps the existing lower-bound presentation; unavailable values remain an em dash.
- Persisted types, funding allocation records, broker API contracts, Worker routes, authorization rules, and financial formulas are unchanged.

## Responsive and accessibility behavior

The holdings summary uses a responsive card grid. Purchase lots remain keyboard-scrollable on desktop and use the existing mobile card layout. Funding choices and Save/Cancel controls retain touch-sized targets, visible keyboard focus, explicit labels, aria-pressed, aria-expanded, and a controlled disclosure relationship. All static copy is localized through the English/Russian dictionaries.
## Cross-device refinement

The administrator holdings summary shows the existing priced and unpriced row counts beside the partial-value card, without changing its lower-bound (`≥`) or unavailable (`—`) behavior. Cash-holdings and guest-stock values wrap within narrow cards and use tabular numerals. Purchase-lot cards continue to use the established phone presentation while desktop retains the contained, keyboard-scrollable table.

Guest Balance relies on the shared **Guest preview / Read-only preview** banner instead of repeating an Assigned holdings panel above the cards. Guest stock cards remain the primary content and continue to use only the guest projection supplied to the desk; administrator search, funding allocation and assignment controls remain outside the guest rendering path. Account refresh and execution-history refresh remain separate operations with their existing independent recovery actions.
