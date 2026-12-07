# TradeNet login lockout and recovery

**Status:** Worker/Durable Object implementation prepared for production; dependent browser recovery is delivered separately through a PR to `dev`.

## Problem

TradeNet can reject `authByLogin` with a provider message such as “Login blocked for 9 hours”. This is a broker account lockout, not an ordinary socket disconnect. Repeating login requests during that period cannot restore the session and can extend the provider's security response.

Before this change, the Worker recognized rate-limit phrases but did not distinguish an explicit account lockout. The browser could therefore keep requesting fresh stream tickets, while REST market and portfolio diagnostics masked the provider's original status as a generic gateway failure.

## Server implementation

- `PortfolioStateDO` remains the sole session authority for the existing portfolio workspace. Persistent account, quote and Market Depth sockets and one-shot diagnostics resolve the SID through the same `portfolio_state` Durable Object instance.
- Provider lockout text is classified separately from ordinary authentication failures. A stated duration is parsed from seconds, minutes, hours or days and bounded to 30 days. If the provider omits a duration, the fallback cooldown is one hour.
- Only `kind` and an absolute expiry `until` are persisted under `freedom:tradenet-login-cooldown:v1`. No login, password, SID, email, raw provider payload or provider error text is stored in that cooldown record.
- Provider login lockouts return HTTP 423; provider rate limits return HTTP 429. The session endpoint propagates `Retry-After`.
- Account, quote and Market Depth ticket issuance first verifies the shared provider session. A blocked login therefore prevents minting a browser ticket.
- Market-status and portfolio-snapshot diagnostic routes preserve 401/403/423/429/503 outcomes and safe retry metadata instead of converting authentication lockouts into generic 502 responses.
- Socket upgrade handlers preserve upstream auth, lockout and rate-limit statuses if an already-issued ticket reaches an unavailable broker session.

A successful production login clears the persisted cooldown. An expired cooldown is deleted on its next read. The user must still complete TradeNet password recovery or contact broker support to clear an active provider lockout; Portfolio Terminal does not bypass broker security.

## Client follow-up

A paired client PR to `dev` adds a distinct blocked stream state, pauses account/quote reconnect loops for the server-provided `Retry-After` interval, avoids futile account REST catch-up while blocked, and presents localized recovery guidance in English and Russian. It is intentionally separated from this Worker change so the server can be deployed and verified before the UI depends on the new status contract.

## Validation

Regression coverage verifies a nine-hour provider lockout, the durable cooldown surviving a Durable Object restart, absence of credentials/raw provider text in the stored cooldown, early rejection of all three stream-ticket types, and preservation of 423/Retry-After on market-status and portfolio-snapshot diagnostics.
