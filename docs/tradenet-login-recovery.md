# TradeNet login lockout and recovery

**Status:** Server-side lockout protection deployed and exact-SHA verified; paired browser recovery implemented in `fix/tradenet-login-lockout-recovery` and submitted for review.

## Incident evidence

The provider rejected `authByLogin` with an explicit message that the broker login was blocked for nine hours and required password recovery or broker support. This is a provider-side account security lock, not a browser or portfolio-data failure. Portfolio Terminal cannot and must not bypass it.

## Server implementation

Production Worker commit `92a0a5285082920a3121cbf2447b8c8c3a45d718` makes the existing `portfolio_state` Durable Object the single session authority for persistent account, quote and Market Depth sockets and one-shot market-status/portfolio diagnostics.

- Explicit blocked/locked login messages are classified separately from ordinary authentication and network failures.
- A provider-stated duration is parsed in seconds, minutes, hours or days and bounded to 30 days. If none is provided, a conservative one-hour fallback is used.
- Only `kind` and an absolute expiry `until` are stored under `freedom:tradenet-login-cooldown:v1`. Credentials, SID, provider payload and raw provider error text are not persisted in the cooldown.
- Provider lockouts return HTTP 423; rate limits return HTTP 429. The session endpoint propagates `Retry-After`.
- Account, quote and Market Depth ticket issuance performs a server-side session preflight. A blocked login therefore cannot mint a fresh browser socket ticket.
- Market-status and portfolio-snapshot diagnostics preserve 401/403/423/429/503 provider outcomes and safe retry metadata instead of obscuring lockout as generic HTTP 502.
- Socket upgrade handlers preserve auth, lockout and rate-limit statuses if an already-issued ticket reaches an unavailable broker session.

The Worker deployment workflow, Worker/auth test suite, security workflow, dependency audits, Wrangler validation, deployment and post-deployment health/version check all passed for the exact commit above.

## Browser recovery implemented in the paired client change

- Account and quote streams recognize only the Worker’s 423 lockout and TradeNet-related 429 rate-limit contract. Ordinary application-session 401/403 and unrelated 429 ticket-capacity errors retain their existing handling.
- The clients stop minting fresh tickets during the provider retry window and schedule one retry using the response `Retry-After` header. Very long delays are split into safe timer intervals.
- A distinct `blocked` account-health state pauses browser socket ticket creation/reconnects, but **does not disable backup REST**. The existing scheduled account, executed-trade and active-order reads use the Worker's separately signed API-key REST endpoints and continue at the normal bounded admin refresh cadence. Quote reads likewise keep their existing REST backstop.
- Account and quote channels share a deduplicated, localized recovery notice. English is the default; Russian copy is supplied through the existing translation table. The notice confirms that backup REST refreshes continue where available.
- Last-known-good portfolio state and quote observations are not cleared or rewritten by this status transition. Successful reconnection resumes the existing validated stream/snapshot health rules.
- Market Depth remains modal-scoped and does not automatically retry provider authentication failures; the Worker preflight returns the lockout reason directly for the existing modal error/retry flow.

## User recovery

The account owner must complete TradeNet password recovery or contact broker support to have the broker-side block removed. The app resumes stream authentication automatically when the provider retry window has elapsed and the provider accepts a production login. It does not change stored broker credentials or attempt to unlock the broker account.

## Validation

Client Vitest coverage includes:
- 423 lockout pauses account and quote ticket retries for the exact nine-hour `Retry-After` interval.
- The next retry obtains a fresh one-use ticket and reconnects normally.
- Unrelated Market Depth capacity 429 errors do not enter the broker lockout state.
- Blocked account health retains bounded REST account/trades/orders refreshes while socket ticket retries are paused, preserving the last accepted workspace whenever an individual REST read fails.
- Retry-After seconds and HTTP-date parsing and the application-auth error boundaries are tested.
