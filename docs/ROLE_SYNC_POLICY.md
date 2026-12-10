# Role-based portfolio synchronization

Automatic synchronization is mandatory for authenticated accounts. Settings stores a separate quote interval per role; supported values are 15, 30, and 60 seconds. The defaults are 60 seconds for administrators and 15 seconds for guests. The selected interval controls quote refreshes and administrator workspace checkpoints only while the active page requires them. Broker REST fallback, Closed History/cashflows, and guest assigned-projection data retain independent 60-second freshness windows and are refreshed only while their owning page/section is active (or when comprehensive Manual Sync is explicitly requested). A legacy saved `Off` value is normalized to that role's default. Settings no longer offers a disabled interval. Manual Sync is available in Settings for both roles.

For the administrator workspace, startup reads and validates the authenticated shared cloud snapshot before releasing deferred device writes. A valid cloud snapshot is authoritative: it replaces the same-account local portfolio and journals through the canonical store, while the previous local snapshot is retained in the account-scoped recovery path. The same policy resolves a 409 by fetching and applying the latest validated cloud revision rather than posting stale local financial state. Missing cloud records after a previously accepted revision, authentication/network/decryption/validation errors, and failed local commits do not become blank data; local state is retained and stale writes remain blocked. Closed History and cashflows remain a separately revisioned record; guest sessions continue to use guest-scoped projections.

## Administrator account

- Live market quotes and the encrypted shared portfolio snapshot follow the selected interval while Combined, Balance, Cash Cushion, or an instrument desk is active. The default is 60 seconds. Settings and Trades do not run unrelated quote checkpoints. Live quote ticks may refresh the current daily-performance observation in the local portfolio, but do not trigger an individual cloud write for every tick; the latest observation is included in the next eligible page checkpoint. Durable portfolio edits and Manual Sync retain their existing cloud-write behavior. State checkpoints are session-scoped and single-flight: overlapping triggers join the active write and collapse into one pending follow-up that reads the latest canonical `PortfolioStore` snapshot. A foreground Manual Sync keeps its progress indication when it joins a quiet scheduled write.
- The private TradeNet portfolio and orders streams are the primary source for broker balances, positions, executed trades, and active orders.
- Initial administrator broker reads start account/portfolio and active-orders snapshots before execution-history backfill. The three reads share the account/session-scoped bounded stream-start request; when no complete history baseline is saved, the full `freedom-trades` baseline still runs after that grace even if the live orders snapshot arrived.
- The private stream is considered healthy only after both portfolio and orders channels have delivered validated snapshots for the current administrator session.
- While both channels are healthy, recurring REST snapshots are suppressed. If either stream has not delivered its first valid snapshot or is disconnected, account/balance/position, executed-trade, and active-order REST snapshots run on the 60-second supplemental cadence. A recovered stream receives one catch-up after a missed update window.
- **Closed History and Freedom cashflows are separate from the shared portfolio record.** They are fetched, merged by stable operation/trade IDs with existing local and encrypted cloud history, and fee allocations are recalculated while Trades is active when the independent 60-second freshness window expires. The encrypted `/api/history` record is checkpointed after merge. The shared portfolio record is checkpointed after that calculation so app-owned closed-trade totals are not left only on the device. Leaving Trades pauses scheduled history work; last-known-good data remains locally available.
- Cashflow requests use a full baseline on first sync, then query from the latest persisted cashflow date with a one-day overlap. Existing rows are retained; incremental pages do not replace history.
- Manual Sync refreshes broker account data, executed trades, active orders, assigned portfolio quotes, Freedom cashflows and fee allocations, the separate encrypted Closed History record, and finally the shared portfolio snapshot. Completion is reported as partial when any source fails.

## Guest account

- Assigned ticker quotes follow the selected interval while Balance/My Stocks is active. The default is 15 seconds.
- The server-scoped assigned-holdings projection and LOTS ledger refresh while Balance or Guest History is active and their independent 60-second freshness window expires. After the snapshot is applied on Balance, quotes are refreshed for the newly assigned tickers.
- Manual Sync fetches only the authenticated guest's holdings/LOTS snapshot and then refreshes quotes for those holdings.
- Guests never request administrator broker balances, executions, orders, the admin Closed History record, or the administrator's shared portfolio cloud record. Their assigned holdings and history remain scoped to their authenticated guest account.


## Guest My Stocks and History presentation

- The guest Balance desk is titled **My Stocks** and shows only the stock cards contained in that guest's server-scoped cash-funded holdings projection.
- The compact My Stocks overview is shown only when the guest has more than one distinct active ticker. With one stock, the individual stock card is the primary view; with no stocks, the empty state is shown without a summary.
- The guest navigation calls the ledger destination **History**. Date filters provide all-time, rolling 7/30/90-day and current-month shortcuts alongside a custom start/end date range.
- The overview contains market value, cost basis, unrealized P/L and stock count. Complete market value requires a valid quote for every stock; complete cost basis requires a valid average entry price for every stock. Unrealized P/L remains unavailable unless both totals are complete.
- The guest Balance desk does not show a shared-portfolio scope notice, a separate data-health panel, or a dedicated refresh action. Automatic guest quote and projection refresh schedules remain unchanged.
- Individual stock cards continue to display quote source and available provider quote context. Receipt time alone must not be used to promote an unknown or stale provider quote to fresh.

## Cash Activity role boundary

Cash Activity is a read-only ledger rendered only in the administrator Trades desk. No manual cash activity can be added from the view. Broker cashflows remain audit evidence, and previously saved app-owned journal entries remain visible as historical records. Guest sessions continue to use the guest holdings/history projection and do not load the administrator Closed History record.

## Visibility and account isolation

The scheduler pauses while the document is hidden and performs a fresh role-scoped sync when the app becomes visible again. Changing account role replaces the previous role's timers. Session guards prevent late broker, cashflow, or guest responses from being applied to a different account. Automatic and manual operations use the same role-specific source boundaries.


## Upstream account-stream recovery

The browser WebSocket heartbeat measures only the browser-to-Worker connection. It does not prove that the TradeNet upstream account feed is delivering fresh portfolio or order events. When the Durable Object reports `reconnecting`, the account-stream health state is marked unavailable, both channel snapshot flags are cleared, and one REST catch-up is allowed for that outage. Repeated reconnect notices do not reopen the catch-up window. Browser account pings occur every 30 seconds and check only the account upstream; quote heartbeats do not probe the private account connection. The Durable Object caps account upstream recovery attempts with a single-flight 2/5/10/30/60-second backoff, independent from quote recovery, without replacing provider lockout/throttle Retry-After values. Once that single REST catch-up is consumed, scheduled REST snapshots are suppressed until the upstream stream reconnects; an initial stream that has never connected continues to use the bounded REST fallback cadence.

A reconnect is considered live again only after the server confirms the authenticated production upstream session. The validated portfolio and orders events then rebuild the two channel snapshots. Revisions remain monotonic across reconnects so a late REST response cannot overwrite a newer live event.

A connected but quiet account stream receives a bounded authenticated REST verification after five minutes without a new event on either validated channel. The same role-scoped supplemental read refreshes balances/positions, executions and active orders; after success the next probe is due in 15 minutes, and after failure it is due again in five minutes. Quiet event traffic does not itself mark the stream disconnected. Existing request revisions ensure a late REST snapshot cannot overwrite a newer WebSocket event. Malformed non-empty orders events are rejected atomically; only a valid empty orders array may clear the accepted order set. Oversized or malformed snapshots do not mark the channel healthy and trigger the existing reconnect and REST recovery path.
