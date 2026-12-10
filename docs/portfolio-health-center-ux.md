# Portfolio Health Center and reconciliation entry

## Status and scope

**Implemented on dev as a client-only administrator Combined Portfolio refinement.** Production availability depends on a separately reviewed promotion to main.

The Portfolio Health Center gives a compact view of three detailed source cards (TradeNet account stream, market quotes, and Trade history), keeps cloud synchronization visible through the single global workspace-header indicator, and provides a direct entry to the existing read-only broker reconciliation panel. It does not create a new financial store, sync scheduler, broker request, telemetry sink, or reconciliation engine.

## Source status semantics

- **TradeNet account stream** is live only after the active administrator session has a connected browser socket and validated events from both the portfolio and orders channels. A connected socket awaiting either event is shown as waiting; a disconnected stream is shown with the REST fallback path. Stream health is in-memory and account-session scoped.
- **Market quotes** summarize tracked positive-quantity Margin positions and cash holdings with the existing quote freshness classifier. Missing or unusable prices are classified as unavailable; unknown timestamps, stale observations and incomplete provider quality remain visible as attention items. Delayed observations are not relabelled as live.
- **Trade history** is provider-confirmed only when the app has recorded a successful REST execution-history completion for the current administrator account session. Cached executions remain available but are not promoted to a confirmed provider refresh. Live order fills do not advance the REST refresh timestamp.
- **Cloud synchronization** is presented in the global workspace header, which remains the single detailed status and last-confirmed timestamp surface. The Health Center still classifies cloud conflict/error/setup states in its attention count and offers a direct Settings recovery action when required. It does not duplicate the status card or timestamp.

The three detailed source cards describe separate broker/market-data sources. Cloud synchronization remains a separate global header signal; no single overall connected state is inferred from these sources.

## Reconciliation entry

The **Review broker activity** action opens Trades and expands its existing reconciliation section. That section compares broker executions, cashflows and quote evidence with app journal records. Review notes remain audit-only; the workflow is read-only and does not resolve findings or write financial state.

## Boundaries

- No changes to the canonical portfolio positions, persisted accounting records, financial formulas, cashflow posting behavior, broker APIs, Worker routes, Durable Object storage or authorization.
- No source is marked current without a source-specific confirmation event.
- Missing, stale, incomplete or unavailable data is not converted to zero.
- All new user-facing copy uses the English/Russian localization dictionary.
- The status subscription contains only the changed session key; it does not publish portfolio or broker payloads.

## Validation

Vitest covers quote-state qualification, the requirement for both private stream channels, cached-versus-provider-confirmed history, stream health notifications, reconciliation shortcut routing and English/Russian parity. Exact-head GitHub Actions remains the authoritative typecheck, full test, build, browser and security validation.


## Actionable source cards

The source cards now provide direct routes to Balance for stream/quote follow-up, Trades for unconfirmed execution history, and Settings for cloud conflict/error recovery. The compact **Needs attention** count includes delayed or incomplete quote freshness, REST-fallback stream status, unconfirmed history and cloud conflict/error/setup states. A cloud issue provides a contextual **Open Settings** recovery action while the global header remains the only full cloud status presentation. The count remains a count of separate source signals, not an aggregate connectivity verdict. The existing **Review broker activity** action still opens the read-only reconciliation panel.
