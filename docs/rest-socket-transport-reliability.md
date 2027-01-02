# REST and Socket transport reliability

## Goals

Keep the current shared Worker/Durable Object transport architecture, preserve last-known-good financial data, and let transient provider failures recover without recurring request storms. Browser socket health, upstream broker health, and per-symbol quote freshness are distinct signals.

## Quote bootstrap and manual refresh

- Quote snapshot outcomes are keyed by authenticated account session and normalized ticker.
- Successful snapshots are deduplicated for up to 60 seconds while the authenticated q stream is confirmed healthy.
- When q is unavailable or provider-blocked, successful REST fallback snapshots use a one-second duplicate guard, allowing the next selected 15s/30s/60s quote cycle to request a new price.
- Failed or invalid responses enter a 30-second cooldown, not a permanent page-lifetime guard.
- Manual refresh bypasses success/failure outcome guards and requests a new REST snapshot even when the managed socket is connected.
- In-flight requests for the same session/ticker coalesce; different account sessions never share snapshot cache entries.
- Each ticker is isolated so one failed provider does not abort the rest of a bounded quote batch.
- A browser PONG only proves that the browser-to-Worker socket is responsive; it does not prove that every subscribed ticker has received a recent q observation.
- Each scheduled quote refresh re-enters the idempotent stream-start path. An unchanged account/ticker set reuses its socket, while additions, removals, or an account switch replace the subscription.
- Scheduled refreshes continue to run the per-session/ticker REST snapshot guard even while the socket remains open. The 60-second success guard applies only while q is healthy; if q is not confirmed connected, the one-second guard permits a fresh REST fallback on each supported quote cadence. Failed snapshots retain a 30-second cooldown to prevent repeated requests during provider outages. Manual refresh bypasses those guards.

## Browser WebSocket data pacing

The quote, private portfolio/orders, and modal-scoped Market Depth browser sockets support protocol version 1. A version-1 ticket opts that browser connection into a transport-wide ceiling of one application-data frame per second, regardless of how many symbols or logical event types are active on the connection. The Worker coalesces pending updates by logical key and emits a single batch envelope containing a messages array when multiple keys are pending; a single pending item retains its original message shape. Quote keys are per symbol, account keys are portfolio and orders, and the depth key is the complete accumulated book. Multiple pending updates for one key collapse to the latest valid state. Partial quote rows merge their fields while pending so a later sparse tick does not erase a field supplied earlier in the same one-second window; the newest quote's observation and receipt timestamps remain authoritative.

TradeNet upstream connections continue to ingest and process every received event. This is a browser-delivery limit, not an upstream subscription throttle, REST polling change, quote refresh setting, or data timestamp rewrite. Portfolio and orders payloads are sanitized complete snapshots, and Market Depth sends a snapshot of the latest fully applied book, not raw deltas. Batch-aware browser clients apply each message in the envelope through their existing normalizers and session checks. Ready, connection status/error/resync messages, socket open/close handshakes, and heartbeat control messages remain outside the data-frame pacing queue so setup and failure recovery are not stalled. Legacy clients that do not request protocol version 1 continue receiving the existing individual-message contract during the staged deployment.

## WebSocket heartbeat and upstream recovery

The browser quote and account sockets send a liveness ping every second and close a half-open transport after the 15-second PONG deadline is exceeded (checked on each heartbeat tick). The one-second ping also lets the Durable Object flush a pending coalesced data frame after a hibernation/timer interruption. Application data remains event-driven and latest-value coalesced to at most one application-data batch frame per second; the PONG is a separate transport-liveness signal and never refreshes a quote's observation/receipt timestamp. Market Depth keeps its separate modal-scoped heartbeat policy. A PONG measures only browser-to-Worker transport health; it is not evidence of fresh market or account data.

### Cloud-history revision metadata

An administrator client may issue an authenticated HEAD request to /api/history to obtain only the record ETag/revision. The Durable Object reads only the history record manifest; it does not read, join, decode, hash or return encrypted history chunks. The response is non-cacheable, and guest access remains denied.

After the first full encrypted history read in an authenticated session, later reconciliations use this metadata-only ETag check. An unchanged revision reuses the already decrypted same-session in-memory snapshot without downloading the multi-megabyte history again. A changed revision requires a full authenticated GET/decrypt/merge before reconciliation proceeds. Missing or malformed metadata fails closed; if a previously accepted record disappears, the last-known-good local history is retained and the sync reports failure rather than treating the record as empty or silently using stale content as current.

Full history writes continue to require the current If-Match revision. Normal reconciliation does not force a POST when merged content is unchanged; explicit reset and legacy-encryption migration retain their forced-write semantics.

Each browser ping identifies its stream. Quote pings check only the shared q upstream; account pings check only the private portfolio/orders upstream. Legacy quote socket attachments are recognized by their symbol list during rollout. Durable Object reconnect attempts are single-flight and use independent per-stream delays of 2, 5, 10, 30, then 60 seconds. Pings received during a retry window do not start another TradeNet connection. The retry counter resets only after TradeNet confirms a production session. Provider HTTP 423/429 and their Retry-After policy remain authoritative and are not replaced by the local retry schedule.

A quiet q feed is not, by itself, a transport failure. If the browser heartbeat continues to receive PONGs, the browser quote socket remains connected and no quote-message inactivity timer should force a reconnect. When a q socket actually closes or errors during an effective full-market closure, the client enters the paused_market_closed state and defers ticket issuance until a bounded market recheck or the next local quote-refresh window. A fresh provider MIXED or open phase prevents this pause. The local calendar is only a fallback when provider status is missing, stale (over 15 minutes), or implausibly future-dated; its OVERNIGHT interval is a quote-refresh window, not proof that the broker or venue accepts trading. The next quote-refresh window (eligible 21:00 ET overnight or 04:00 ET premarket) is calculated separately from the displayed market-status countdown. Manual quote refresh bypasses both the quote snapshot outcome cache and the closed-session market request cache.

For accounts with more than ten tracked symbols, the browser opens one q socket per symbol group. Portfolio Health reports aggregate transport status: `connected` only when every group has completed its ready handshake; a partial connect or reconnect is reported as `reconnecting`; `paused_market_closed` is shown only when every group is paused. Quote observation freshness remains per symbol and is never inferred from the aggregate socket status.

## Broker snapshot policy

- Initial portfolio and active-order snapshots continue to prefer authenticated WebSocket snapshots with the existing REST fallback.
- In-flight requests coalesce across callers.
- Completed snapshots are cached for 45 seconds; failed outcomes are negative-cached for five seconds.
- The snapshot cache is bounded and cleared when the credential scope changes or request caches are explicitly reset.
- A failed REST fallback is not retained indefinitely; a later scheduled/manual request becomes eligible after the short cooldown.

## Account stream health

The browser PONG is an application transport heartbeat, not an upstream TradeNet data heartbeat. A Durable Object `reconnecting` event marks the upstream account stream unavailable even if the browser WebSocket remains open. The first reconnect notice opens one REST recovery catch-up. Repeated notices during the same outage do not create additional recovery attempts. Following that catch-up, scheduled REST account snapshots are suppressed until the upstream reports a confirmed production session again. A stream that has never connected continues its normal bounded REST fallback.

Silence without a transport failure is handled separately from a disconnect. When both validated channel snapshots exist but neither the portfolio nor orders channel has delivered a new event for five minutes, the scheduler performs one bounded authenticated REST verification of account balances/positions, executions, and active orders. A successful probe is followed by a 15-minute interval; a failed probe becomes eligible again after five minutes. The connected socket is not declared dead solely because the broker has no new events. Existing per-channel revision checks continue to prevent a delayed REST result from replacing a newer stream update.

## Provider cooldown and retry policy

The Worker caches only completed provider responses. Symbol-specific errors use a provider+symbol cooldown; HTTP 401/403, 408/425, 429, network and 5xx failures use the provider-wide circuit breaker. Upstream `Retry-After` seconds or HTTP dates are propagated as a response header and are honored by the client retry helper, with a one-minute cap. Local retries use bounded exponential backoff with jitter. Authentication, validation and caller-aborted requests are never retried.

## Financial field integrity

- `s` is available funds; `currval` is a separate exchange-rate field. No REST or WebSocket normalizer may use `currval` as a substitute for missing `s`.
- Explicit zero forecast/settlement values remain zero.
- Missing, malformed or unavailable `forecast_in`, `forecast_out`, `t2_in`, and `t2_out` remain `null`. They are not converted to zero.
- Account snapshots that lack required balance/quantity fields remain invalid and must not replace the last-known-good portfolio state.

## Credential validation

HTTP 401/403 means the saved credential is invalid. Network, timeout, malformed successful responses and non-auth HTTP errors mean validation is unavailable. Startup must retain the saved credential and allow retry rather than clearing it after a transient gateway failure.

## Validation requirements

Vitest coverage must include manual quote refresh after a successful/failed initial attempt, per-account/ticker cache isolation, per-symbol failure isolation, account upstream reconnect recovery, nullable settlement fields in both REST and WebSocket payloads, provider-wide versus symbol-scoped cooldowns, Retry-After parsing, and saved-credential retention during transient validation failures.


An invalid upstream portfolio or orders event is rejected before publication and never replaces the last-known-good client snapshot. The Durable Object records a fixed, non-sensitive diagnostic category, tells clients the account channel is reconnecting, and closes the upstream session so a fresh production session and snapshot can be requested.

Orders validation is all-or-nothing for non-empty events. A valid empty array remains an authoritative clear. Malformed order rows, malformed embedded fills, input over 500 rows, retained state over 1,000 orders, more than 1,000 fills per order, or more than 5,000 distinct fills in the outgoing snapshot reject the event before mutating the retained order map or marking the channel snapshot received.


When an authenticated upstream reconnects, the Durable Object clears its replay cache before new subscribers are accepted. Existing browser stores retain their last-known-good data with its original observation time, but a new client cannot mistake a previous session's cached portfolio/orders event for a fresh snapshot. The stream becomes healthy only after both fresh channel events arrive.

### TradeNet provider login lockout and REST backup

A provider-side 423 login lockout or a password-login Cloudflare denial blocks new password-based session creation. Before applying that login cooldown, the Worker uses API-key HMAC `getSidInfo` to recover an existing active SID; a recovered session can resume the private portfolio/orders stream without another password login. With the API-key pair configured, only an explicit no-active-session response reaches the password-login cooldown/fallback path; HMAC lookup errors never trigger password login. Legacy password-only deployments without the pair retain the existing fallback. An API-key WebSocket Cloudflare denial is stored independently and blocks public quote/Market Depth ticket preflight before another one-use ticket is minted. It does not invalidate the private SID, trigger password login, or disable signed API-key REST fallback. The `freedom-positions`, `freedom-trades`, and `freedom-orders` Worker reads use the Worker's API-key v2 signing transport, independently of the browser SID used for persistent sockets. Keep scheduled account, executed-trade and active-order REST refreshes on the existing bounded admin cadence while the account stream health is `blocked`. Quote REST refreshes also continue through the normal quote refresh path.

When an authenticated upstream reconnects, the Durable Object clears its replay cache before new subscribers are accepted. Existing browser stores retain their last-known-good data with its original observation time, but a new client cannot mistake a previous session's cached portfolio/orders event for a fresh snapshot. The stream becomes healthy only after both fresh channel events arrive.

### TradeNet API-key WebSocket streams and Cloudflare edge denial

TradeNet's general WebSocket contract supports API-key HMAC authentication for real-time quotes and order-book data. The Worker uses that route for persistent quote and Market Depth streams plus market-status/quote/order-book diagnostics, requiring production `userData` to match the configured broker login. The private portfolio and orders subscriptions remain SID-authenticated: the portfolio contract expressly requires SID, and orders are not available without SID. Signed API-key REST fallback remains independent of the SID session.

A Cloudflare HTML 403 is not a TradeNet JSON credential error or a provider 423 lockout. A password-login denial is stored as `login_edge_denied` in the SID cooldown; an API-key WebSocket denial is stored as `api_key_edge_denied` in a separate Durable Object key. The latter is returned as `api_key_websocket_edge_denied_cooldown` and is checked before public quote/Market Depth ticket creation, preventing repeat ticket/handshake loops. Neither HTML denial invokes a SID/password fallback. Only structured API-key 401/403 responses may use the controlled SID fallback. A pre-upgrade shared `edge_denied` record remains ambiguous, blocks public HMAC WebSocket attempts, and keeps password-login fallback fail-closed when no active SID can be recovered; `getSidInfo` can still recover an existing active SID.

## TradeNet login lockout

The private account/orders, quote and Market Depth streams and REST-backed market-status/portfolio-snapshot diagnostics share one canonical TradeNet session owner: the v3 `broker_stream` Durable Object (`BrokerStreamDO`). Its cached session, in-flight login, one-use socket tickets and cooldown are isolated from `PortfolioStateDO` v1, which remains the authentication/shared-workspace state owner. `PortfolioTenantDO` v2 remains unchanged. New browser stream tickets and upgrades route only through `BROKER_STREAM_DO`.

TradeNet's documented `authByLogin` `blocked: true` response is authoritative for login lockout. The provider's `error` text carries the wait duration; a provider `Retry-After` header takes precedence if supplied. `BrokerStreamDO` persists only `kind` and the provider-derived expiry `until`, never credentials, SID or raw provider payload. The application does not add a fallback duration or cap the provider's wait. If a blocked/rate-limited response contains no usable provider wait, `until` is null and automatic login attempts remain paused rather than inventing a countdown. A successful production login clears the cooldown.

The Worker returns HTTP 423 for a provider account lockout and HTTP 429 for provider rate limiting. It includes `Retry-After` only when TradeNet supplied a usable wait time; otherwise it returns no countdown header. Market-status and portfolio-snapshot diagnostics preserve these statuses instead of disguising them as HTTP 502. Private account/portfolio/orders ticket routes perform a server-side SID preflight before minting a one-use browser ticket; while the SID is blocked, no private ticket is minted and no private WebSocket handshake is attempted. Public quote and administrator Market Depth ticket routes do not perform that SID preflight: they preserve the idempotent legacy cooldown migration, then the authenticated Worker validates account/role/symbols and the BrokerStreamDO attempts API-key HMAC first. A structured API-key 401/403 may use the controlled SID fallback, but Cloudflare HTML denial is terminal and cannot trigger password login. This keeps public market-data authentication independent of the private account SID where TradeNet accepts the API-key handshake. The SID and all broker credentials remain server-side.

The canonical `authByLogin` request and signed TradeNet API-key reads use a bounded 30-second upstream deadline. Browser `freedom-*` proxy calls allow 40 seconds for the Worker to return a typed result; the one-shot authenticated q snapshot is bounded at 35 seconds. These deadlines do not alter provider-derived login cooldowns or retry policy. Explicit operation-specific timeouts continue to override the family default.

- The browser distinguishes password-login `login_edge_denied_response` / `login_edge_denied_cooldown`, public HMAC `api_key_websocket_edge_denied_cooldown`, and ambiguous legacy `legacy_edge_denied_cooldown`. Login denial pauses only private account/portfolio/orders retries; HMAC denial pauses quote and Market Depth ticket retries. The HMAC ticket preflight is authoritative against repeated ticket creation, while the browser also stops its reconnect timers. Ordinary application 403 responses remain outside the policy. Signed REST fallback and last-known-good data remain independently eligible.
- No edge denial has a provider retry window. The browser enters `blocked` without scheduling another ticket request for the affected stream family. It does not interpret an HMAC denial as a password or private SID failure. The API client forwards only allowlisted diagnostic fields, never raw upstream details.

### TradeNet provider login lockout and REST backup

A provider-side 423 login lockout or a password-login Cloudflare denial pauses private account/portfolio/orders ticket issuance and SID-based reconnect attempts. An API-key WebSocket Cloudflare denial is stored independently and blocks public quote/Market Depth ticket preflight before another one-use ticket is minted. It does not invalidate the private SID, trigger password login, or disable signed API-key REST fallback. The `freedom-positions`, `freedom-trades`, and `freedom-orders` Worker reads use the Worker's API-key v2 signing transport, independently of the browser SID used for persistent sockets. Keep scheduled account, executed-trade and active-order REST refreshes on the existing bounded admin cadence while the account stream health is `blocked`. Quote REST refreshes also continue through the normal quote refresh path.

REST failures must retain last-known-good portfolio positions, balances, execution history and active orders according to their existing validation and merge rules. Do not convert a missing, malformed or failed response into zero or an empty authoritative snapshot. Resume stream-first suppression only after the account socket is back and both validated portfolio and orders events have arrived.