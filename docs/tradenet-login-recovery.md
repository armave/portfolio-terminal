# TradeNet login lockout and recovery

**Status:** Separate password-login and API-key WebSocket Cloudflare-denial handling is deployed in the production Worker at commit `3196e6a982c5b744b5866a419d7fb1e4b803f7d8`; the exact-SHA Worker health check passed. This `dev` change promotes the matching browser retry policy and Russian UI copy after the backward-compatible Worker release. No-window denial states remain non-expiring and require authorized operator cleanup after broker support confirms recovery.

## Incident evidence

TradeNet rejected `authByLogin` with an explicit message that the broker login was blocked for nine hours and required password recovery or broker support. This is a provider-side account security lock, not a browser or portfolio-data failure. Portfolio Terminal cannot and must not bypass it.

## API-key WebSocket authentication and Cloudflare edge denial

TradeNet also documents API-key HMAC authentication for WebSocket connections. Portfolio Navigator uses it for public quote, market-status, and order-book streams when the API key pair is configured. The private key signs the Unix-seconds timestamp locally; only the public key, signature, and timestamp are sent in the upstream WebSocket URL. A production `userData` event must match the configured broker login before the stream is accepted.

The private `portfolio` subscription explicitly requires a SID, and TradeNet's general WebSocket contract does not make the private `orders` subscription available without SID. Those two paths remain SID-authenticated. The existing signed API-key REST paths for positions, trades, orders and quotes remain independent of the SID login.

A Cloudflare HTML HTTP 403 is distinct from TradeNet's JSON `blocked: true` login lockout. The two authentication paths use separate no-expiry states: password-login denials use `login_edge_denied` under the SID login cooldown, while API-key WebSocket denials use `api_key_edge_denied` in a separate Durable Object key. The HMAC path reports `api_key_websocket_edge_denied_cooldown`; it does not write the SID cooldown, invalidate a cached SID, or fall back to password login. A pre-upgrade `edge_denied` record remains fail-closed on both paths but is labelled `legacy_edge_denied_cooldown` because its source cannot be determined safely. Neither denial is evidence of an incorrect password, invents a retry time, or bypasses the edge restriction.

## Session reuse and request identification

TradeNet documents `rememberMe: 1` on `authByLogin` as extending a session to 14 days. The Worker reuses the resulting SID in `BrokerStreamDO` memory for up to 13 days, leaving a one-day renewal margin. Concurrent callers share one in-flight login. The SID is deliberately not persisted to Durable Object storage or KV and is never returned to the browser; a Durable Object restart can require a fresh login. HTTP 401/403 handshake rejection or a non-production `userData` identity invalidates only the SID used by that connection, so a delayed failure cannot evict a newer cached session. Ordinary network disconnects do not invalidate it.

TradeNet password-login and signed API-key REST requests identify the client with `User-Agent: PortfolioNavigator/1.0.0 (+https://github.com/armave/portfolio-terminal)` and request JSON responses. The REST requests continue to use API-key HMAC authentication and do not trigger password login. WebSocket authentication remains on the documented SID or HMAC protocol for each subscription.

## Worker implementation

The versioned `broker_stream` Durable Object (`BrokerStreamDO`, migration v3) is the session authority for new quote, private account/orders and Market Depth sockets plus one-shot market-status/portfolio diagnostics. Authentication, shared encrypted workspace state/history and tenant-directory metadata remain on `PortfolioStateDO` v1; `PortfolioTenantDO` v2 is unchanged.

- TradeNet's documented `blocked: true` response and wait duration in its `error` field are recognized. The Worker also accepts a provider `Retry-After` header.
- Provider durations expressed in seconds, minutes, hours or days are parsed without inventing a fallback or imposing an application maximum.
- If TradeNet provides no usable retry window, the Durable Object stores a lockout with no expiry. It does not repeatedly attempt broker login or silently substitute a one-hour cooldown. Broker support/operator recovery is required to clear a non-expiring lockout after access is restored.
- Only the lockout kind and an absolute expiry (or `null`) are stored under `freedom:tradenet-login-cooldown:v1` in the v3 broker-stream Durable Object. On first use, the Worker copies an active sanitized v1 cooldown through a read-only v1 export and an idempotent v3 transaction; it never copies a SID or raw provider response, deletes the legacy record, or overwrites newer v3 cooldown state. Credentials, SID, provider payload and raw provider error text are not persisted in the cooldown.
- Provider lockouts return HTTP 423; provider rate limits return HTTP 429. The session endpoint exposes provider-sourced `Retry-After` when available.
- Private account/portfolio/orders ticket issuance performs a server-side SID preflight. When that SID is blocked, no private account ticket is minted.
- Public quote and administrator Market Depth ticket issuance does not require a private SID preflight. After the idempotent legacy cooldown migration, the Worker checks the separate API-key edge-denial state before minting a public ticket. Once HMAC Cloudflare access has been denied, no repeated one-use tickets or upstream HMAC handshakes are created. A private password-login denial does not by itself block an independent HMAC-authenticated public market-data connection. Only a structured API-key 401/403 may use the controlled SID fallback; an HTML Cloudflare denial is terminal and never triggers password login.
- Socket upgrade handlers preserve auth, lockout and rate-limit statuses and safe retry metadata instead of obscuring provider failures as generic HTTP 502.

The Worker/authentication tests, typecheck, dependency audits, Wrangler validation, security workflow, deployment and post-deployment health/version check passed for exact commit `56e5e0e6f43c79f0b4095b9af4854dc24d7ab780`. The deployed Worker version ID was `4bc14c2a-0b92-419c-8902-3640b4538913`.

## Browser recovery contract

- Account and quote streams recognize the Worker's HTTP 423 lockout, TradeNet-related HTTP 429 rate-limit contract, and only explicit HTTP 403 responses with `code: access_forbidden` plus an allowlisted edge-denial `diagnostics.phase`. Password-login denial phases pause private account/portfolio/orders retries; `api_key_websocket_edge_denied_cooldown` pauses quote and Market Depth ticket retries; `legacy_edge_denied_cooldown` remains deliberately ambiguous. Ordinary application-session 401/403 responses and unrelated 429 ticket-capacity errors remain outside this policy.
- No edge denial has a provider retry window. The browser enters `blocked` without scheduling another ticket request for the affected stream family. It does not interpret an HMAC denial as a password or private SID failure. The API client forwards only allowlisted diagnostic fields, never raw upstream details.
- A valid provider `Retry-After` in seconds or HTTP-date form is honored. Negative, malformed and unrepresentable numeric values are treated as unusable. Explicit zero/past retry windows use a one-second minimum scheduling floor to prevent a zero-delay retry loop; this is a local timer-safety floor, not a fabricated lockout duration.
- When `Retry-After` is missing or invalid, the browser does not invent a countdown and does not schedule another ticket/login attempt. The stream remains in a localized `blocked` state. Restarting the browser runtime does not clear the Worker's durable no-expiry cooldown.
- Pausing the account or quote socket does **not** disable backup REST. Existing bounded account, executed-trade and active-order reads continue through the separately signed REST paths where available; quote reads retain their existing REST backstop.
- Last-known-good portfolio state and quote observations are not cleared or rewritten by the blocked status. A failed individual REST read does not replace accepted data with empty or zero values.
- English and Russian blocked-without-time messages explicitly tell the user that TradeNet supplied no retry time and that automatic socket retries remain paused.
- Market Depth remains modal-scoped and does not automatically retry provider authentication failures; the Worker preflight returns the lockout reason to the modal's existing error/retry flow.

## User recovery

When TradeNet supplies a valid retry window, the browser resumes ticket creation only after that provider window elapses and the Worker accepts a production login. For a no-expiry Cloudflare denial, contact Freedom broker support. After support confirms access is restored, an authorized operator must clear only the corresponding v3 Durable Object marker: the SID login cooldown for password-login denial or the separate API-key edge-denial marker for public market data. A legacy ambiguous `edge_denied` record remains fail-closed until the original marker is cleared. There is no in-app cooldown-clear control; restarting the app or signing in again does not bypass these states. Portfolio Terminal does not change stored broker credentials or attempt to unlock the broker account.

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
