# TradeNet login lockout and recovery

**Status:** Provider-authoritative lockout handling is deployed in the Cloudflare Worker at `56e5e0e6f43c79f0b4095b9af4854dc24d7ab780` and its exact-SHA deployment health check passed. The paired browser retry policy is implemented in PR #899 for `dev`; production client promotion remains a separate release step. A no-window lockout is deliberately non-expiring and currently requires authorized operator cleanup after broker support confirms recovery.

## Incident evidence

TradeNet rejected `authByLogin` with an explicit message that the broker login was blocked for nine hours and required password recovery or broker support. This is a provider-side account security lock, not a browser or portfolio-data failure. Portfolio Terminal cannot and must not bypass it.

## API-key WebSocket authentication and Cloudflare edge denial

TradeNet also documents API-key HMAC authentication for WebSocket connections. Portfolio Navigator uses it for public quote, market-status, and order-book streams when the API key pair is configured. The private key signs the Unix-seconds timestamp locally; only the public key, signature, and timestamp are sent in the upstream WebSocket URL. A production `userData` event must match the configured broker login before the stream is accepted.

The private `portfolio` subscription explicitly requires a SID, and TradeNet's general WebSocket contract does not make the private `orders` subscription available without SID. Those two paths remain SID-authenticated. The existing signed API-key REST paths for positions, trades, orders and quotes remain independent of the SID login.

A Cloudflare HTML HTTP 403 is distinct from TradeNet's JSON `blocked: true` login lockout. The two authentication paths now have separate no-expiry states: password-login denials use `login_edge_denied` under `freedom:tradenet-login-cooldown:v1`, while API-key WebSocket denials use `api_key_edge_denied` under `freedom:tradenet-api-key-edge-denial:v1`. The login path reports `login_edge_denied_response` on the first rejection and `login_edge_denied_cooldown` on subsequent reads. The HMAC path reports `api_key_websocket_edge_denied_cooldown`; it does not write the SID cooldown, invalidate a cached SID, or fall back to password login. A pre-upgrade `edge_denied` record is retained fail-closed on both private SID and public HMAC paths but labelled `legacy_edge_denied_cooldown`, because its original authentication method cannot be recovered safely. It is not silently migrated into either new source-specific marker; an operator clears the original ambiguous record only after broker support confirms access is restored.
- When API-key credentials are configured, quote and Market Depth ticket issuance checks the HMAC edge-denial state before minting a one-use ticket. Once an HMAC HTML 403 is observed, subsequent public stream ticket requests receive the structured 403 and do not repeat the upstream WebSocket handshake. A private password-login denial does not by itself block public HMAC market data.
- Neither denial invents a retry time. After broker support confirms recovery, an authorized operator clears only the matching no-expiry state; the API-key marker has a separate authenticated internal DELETE operation. The edge restriction is never bypassed.

## Session reuse and request identification

TradeNet's read-only `getSidInfo` method supports API-key HMAC authorization and returns the latest active SID and its `user_id`; when no session is active, a successful HTTP 200 response contains both values as `null`. The Worker accepts `user_id` as either a positive safe integer or a digit-only string that parses to one. HTTP 401/403 responses, malformed payloads, and transport errors are authentication failures, not proof that no session exists, and never trigger password login. When the API-key pair is configured, the Worker calls this method first whenever its in-memory session cache is empty or a Durable Object restarts. This reuses an existing administrator broker session without creating another login. Only the explicit successful no-active-session response permits the existing `authByLogin` fallback. A legacy password-only deployment with neither API-key credential configured retains its existing password-login behavior. A partially configured API-key pair fails closed. The login cooldown is checked only after a configured HMAC lookup has confirmed that no active session exists.

A SID recovered by `getSidInfo` is cached in `BrokerStreamDO` memory for 15 minutes because the API does not return its creation or expiry time. A newly created `rememberMe: 1` session has a known 14-day lifetime and retains the existing 13-day cache margin. Neither SID is persisted to Durable Object storage or KV or returned to the browser. `getSidInfo` may return the most recently used session from another device, so before any private account/order payload is accepted the Worker requires a production `userData` identity matching the configured `FREEDOM_LOGIN`. The same identity check applies to the one-shot administrator portfolio and orders WebSocket snapshot/reconciliation paths. The response's SID and `user_id` shape are validated, but neither value is logged or exposed. A `userData` frame is accepted as production only when `mode` is `prod`, `real` is not explicitly `false`, `isDemo` is either a boolean `false` or omitted, and the configured broker login matches `authLogin`, `clientLogin`, or `login` case-insensitively; explicit demo and non-boolean `isDemo` values are rejected. HTTP 401/403 handshake rejection or an unexpected account identity invalidates only the SID used by that connection, so a delayed failure cannot evict a newer cached session. Ordinary network disconnects do not invalidate it.

For failed signed API-key REST responses, the Worker returns only the allowlisted command name, upstream status, response content-type/body-format classifications, upstream server classification, and validated Cloudflare challenge/Ray metadata. It never forwards the upstream response body. The `getSidInfo` command is included in this diagnostic allowlist so an administrator can distinguish a signed API rejection from an upstream edge denial without exposing credentials or session identifiers.

TradeNet API V3 uses an explicit HTTP method per command. `getSidInfo`, `getPositionJson`, and `getOPQ` use GET: they send no request body and no `Content-Type` header, and their HMAC-SHA256 input is the Unix timestamp alone. `getSidInfo` accepts no parameters. `getPositionJson` and `getOPQ` may carry one documented client-account selector in the URL query string; GET query parameters are not part of the signature input. The Worker accepts only the documented scalar account-selector fields and rejects unsupported or structured GET query values. The remaining read commands in the Worker allowlist (`getTradingLimits`, `getTradesHistory`, `getStockQuotesJson`, `getNews`, `getHloc`, `getUserCashFlows`, `getNotifyOrderJson`, `getCrossRatesForDate`, and `getBrokerReport`) use POST with `Content-Type: application/json`; the exact JSON body (including `{}` for empty parameter sets) is concatenated with the timestamp for HMAC-SHA256 signing.

TradeNet password-login and signed API-key REST requests, plus all three Worker WebSocket upgrade helpers (SID, API-key, and Market Depth transport), identify the client with `User-Agent: PortfolioNavigator/1.0.0 (+https://github.com/armave/portfolio-terminal)`. API-key WebSocket authentication remains in the documented `X-NtApi-*` URL query parameters, never in handshake headers. Private `portfolio` and `orders` WebSockets remain SID-authenticated; public quote/depth streams retain their existing documented SID or HMAC authentication.

## Worker implementation

The versioned `broker_stream` Durable Object (`BrokerStreamDO`, migration v3) is the session authority for new quote, private account/orders and Market Depth sockets plus one-shot market-status/portfolio diagnostics. Authentication, shared encrypted workspace state/history and tenant-directory metadata remain on `PortfolioStateDO` v1; `PortfolioTenantDO` v2 is unchanged.

- TradeNet's documented `blocked: true` response and wait duration in its `error` field are recognized. The Worker also accepts a provider `Retry-After` header.
- Provider durations expressed in seconds, minutes, hours or days are parsed without inventing a fallback or imposing an application maximum.
- If TradeNet provides no usable retry window, the Durable Object stores a lockout with no expiry. It does not repeatedly attempt broker login or silently substitute a one-hour cooldown. Broker support/operator recovery is required to clear a non-expiring lockout after access is restored.
- Only the lockout kind and an absolute expiry (or `null`) are stored under `freedom:tradenet-login-cooldown:v1` in the v3 broker-stream Durable Object. On first use, the Worker copies an active sanitized v1 cooldown through a read-only v1 export and an idempotent v3 transaction; it never copies a SID or raw provider response, deletes the legacy record, or overwrites newer v3 cooldown state. Credentials, SID, provider payload and raw provider error text are not persisted in the cooldown.
- Provider lockouts return HTTP 423; provider rate limits return HTTP 429. The session endpoint exposes provider-sourced `Retry-After` when available.
- Private account/portfolio/orders ticket issuance performs a server-side SID preflight. When that SID is blocked, no private account ticket is minted.
- Public quote and administrator Market Depth ticket issuance does not require a SID preflight. The Worker still runs the idempotent legacy cooldown migration before minting a public ticket, preserving any previously stored lockout for a later controlled fallback without triggering password login. The authenticated Worker still validates the app account and role, and the BrokerStreamDO then tries the configured API-key HMAC WebSocket path. Only a structured API-key 401/403 may use SID fallback; a Cloudflare HTML denial is terminal and never triggers password login. A private SID edge denial therefore does not prevent an independent HMAC-authenticated public market-data connection.
- Socket upgrade handlers preserve auth, lockout and rate-limit statuses and safe retry metadata instead of obscuring provider failures as generic HTTP 502.

The Worker/authentication tests, typecheck, dependency audits, Wrangler validation, security workflow, deployment and post-deployment health/version check passed for exact commit `56e5e0e6f43c79f0b4095b9af4854dc24d7ab780`. The deployed Worker version ID was `4bc14c2a-0b92-419c-8902-3640b4538913`.

## Browser recovery contract

- Account and quote streams recognize the Worker's HTTP 423 lockout, TradeNet-related HTTP 429 rate-limit contract, and the exact HTTP 403 response with `code: access_forbidden` plus `diagnostics.phase: login_edge_denied_cooldown`. The 403 classification is deliberately narrow; ordinary application-session 401/403 responses and unrelated 429 ticket-capacity errors retain their existing handling.
- The browser distinguishes `login_edge_denied_response` / `login_edge_denied_cooldown`, `api_key_websocket_edge_denied_cooldown`, and `legacy_edge_denied_cooldown`. Login denial pauses only private account/portfolio/orders retries; HMAC denial pauses quote/Market Depth ticket retries. The API client forwards only allowlisted diagnostic fields, never raw upstream content.
- A valid provider `Retry-After` in seconds or HTTP-date form is honored. Negative, malformed and unrepresentable numeric values are treated as unusable. Explicit zero/past retry windows use a one-second minimum scheduling floor to prevent a zero-delay retry loop; this is a local timer-safety floor, not a fabricated lockout duration.
- When `Retry-After` is missing or invalid, the browser does not invent a countdown or schedule another attempt for that blocked authentication path. Restarting the browser runtime does not clear either Worker-owned no-expiry marker. The public HMAC preflight stops repeated quote/depth ticket minting; the private SID preflight independently stops private account ticket minting.
- Pausing the account or quote socket does **not** disable backup REST. Existing bounded account, executed-trade and active-order reads continue through the separately signed REST paths where available; quote reads retain their existing REST backstop.
- Last-known-good portfolio state and quote observations are not cleared or rewritten by the blocked status. A failed individual REST read does not replace accepted data with empty or zero values.
- English and Russian blocked-without-time messages explicitly tell the user that TradeNet supplied no retry time and that automatic socket retries remain paused.
- Market Depth remains modal-scoped and does not automatically retry provider authentication failures; the Worker preflight returns the lockout reason to the modal's existing error/retry flow.

## User recovery

When TradeNet supplies a valid retry window, the browser resumes ticket creation only after that provider window elapses and the Worker accepts a production login. When no usable provider timing is supplied, contact Freedom broker support. After support confirms that broker access is restored, an authorized operator must clear the corresponding v3 broker-stream Durable Object marker: the SID login cooldown for a password-login denial, or the separate API-key edge-denial marker for a public market-data denial. There is no in-app or user-facing cooldown-clear control; restarting the app or signing in again does not bypass either marker. Portfolio Terminal does not change stored broker credentials or attempt to unlock the broker account.

## Validation

Client regression coverage includes:

- Account and quote streams remain blocked without scheduling another ticket request when TradeNet omits `Retry-After`, including after 48 hours of fake elapsed time.
- Provider-supplied seconds and HTTP-date retry windows are honored by both stream runtimes.
- A zero-second or expired provider window cannot create a zero-delay retry loop.
- Unrelated Market Depth capacity 429 errors do not enter the broker lockout state.
- Application 401/403 authentication failures remain outside the provider retry policy.
- Existing socket batching, heartbeat, session scoping, REST fallback and last-known-good behavior remain covered by the full CI suite.

## Deployment evidence

- Worker commit: [`56e5e0e6f43c79f0b4095b9af4854dc24d7ab780`](https://github.com/armave/portfolio-terminal/commit/56e5e0e6f43c79f0b4095b9af4854dc24d7ab780)
- Worker deployment run: [#211](https://github.com/armave/portfolio-terminal/actions/runs/47857530822)
- Browser implementation: [PR #899](https://github.com/armave/portfolio-terminal/pull/899)
