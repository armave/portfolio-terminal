# TradeNet login lockout and recovery

**Status:** Server-side lockout protection is deployed and exact-SHA verified; paired browser recovery is implemented and covered by exact-head CI.

## Problem

TradeNet can reject `authByLogin` with a provider message such as “Login blocked for 9 hours”. This is a broker account lockout, not an ordinary socket disconnect. Repeating login requests during that period cannot restore the session and can extend the provider's security response.

Before this change, the Worker recognized rate-limit phrases but did not distinguish an explicit account lockout. The browser could therefore keep requesting fresh stream tickets, while REST market and portfolio diagnostics masked the provider's original status as a generic gateway failure.

## Server implementation

- `PortfolioStateDO` remains the sole session authority for the existing portfolio workspace. Persistent account, quote and Market Depth sockets and one-shot diagnostics resolve the SID through the same `portfolio_state` Durable Object instance.
- The documented `authByLogin` response flag `blocked: true` is treated as the authoritative login-lockout signal; the documented `error` field is inspected for the provider's wait duration. A TradeNet `Retry-After` response header takes precedence when present. Durations are neither guessed nor capped by the app.
- If TradeNet says the login is blocked but supplies no parseable wait duration or `Retry-After`, the Durable Object persists `{ kind, until: null }`, returns no `Retry-After`, and keeps automatic login attempts paused. It does not substitute a one-hour or other local timer.
- Only `kind` and the provider-derived absolute expiry `until` are persisted under `freedom:tradenet-login-cooldown:v1`. No login, password, SID, email, raw provider payload or provider error text is stored in that cooldown record.
- Provider login lockouts return HTTP 423; provider rate limits return HTTP 429. A retry header is emitted only when TradeNet supplied a usable retry window; the Worker exposes that header to the browser through CORS.
- Account, quote and Market Depth ticket issuance first verifies the shared provider session. A blocked login therefore prevents minting a browser ticket.
- Market-status and portfolio-snapshot diagnostic routes preserve 401/403/423/429/503 outcomes and safe retry metadata instead of converting authentication lockouts into generic 502 responses.
- Socket upgrade handlers preserve upstream auth, lockout and rate-limit statuses if an already-issued ticket reaches an unavailable broker session.

A successful production login clears the persisted cooldown. An expired cooldown is deleted on its next read. The user must still complete TradeNet password recovery or contact broker support to clear an active provider lockout; Portfolio Terminal does not bypass broker security.

## Browser recovery implemented in the paired client change

- Account and quote streams recognize only the Worker’s 423 lockout and TradeNet-related 429 rate-limit contract. Ordinary application-session 401/403 and unrelated 429 ticket-capacity errors retain their existing handling.
- The clients stop minting fresh tickets during a provider retry window and schedule one retry only from the response `Retry-After` header. When TradeNet supplies no retry time, the clients remain blocked without inventing a countdown or automatically retrying login.
- A distinct `blocked` account-health state pauses browser socket ticket creation/reconnects, but **does not disable backup REST**. The existing scheduled account, executed-trade and active-order reads use the Worker's separately signed API-key REST endpoints and continue at the normal bounded admin refresh cadence. Quote reads likewise keep their existing REST backstop.
- Account and quote channels share a deduplicated, localized recovery notice. English is the default; Russian copy is supplied through the existing translation table. The notice confirms that backup REST refreshes continue where available.
- Last-known-good portfolio state and quote observations are not cleared or rewritten by this status transition. Successful reconnection resumes the existing validated stream/snapshot health rules.
- Market Depth remains modal-scoped and does not automatically retry provider authentication failures; the Worker preflight returns the lockout reason directly for the existing modal error/retry flow.

## User recovery

The account owner must complete TradeNet password recovery or contact broker support to have the broker-side block removed. The app resumes stream authentication automatically when the provider retry window has elapsed and the provider accepts a production login. It does not change stored broker credentials or attempt to unlock the broker account.

## Validation

Worker and client regression coverage includes:
- Provider `blocked: true` responses and the wait duration in TradeNet's documented `error` field determine the server cooldown.
- A blocked response without a provider-supplied wait stays blocked without a fabricated retry countdown.
- A valid provider `Retry-After` value pauses account and quote ticket retries for exactly that interval; after it expires, the next attempt obtains a fresh one-use ticket.
- Unrelated Market Depth capacity 429 errors do not enter the broker lockout state.
- Blocked account health retains bounded REST account/trades/orders refreshes while socket ticket retries are paused, preserving the last accepted workspace whenever an individual REST read fails.
- Retry-After seconds and HTTP-date parsing and the application-auth error boundaries are tested.
