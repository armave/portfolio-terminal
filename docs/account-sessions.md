# Account session policy

**Enforcement:** Cloudflare Worker / Portfolio State Durable Object  
**Implementation reference:** `state-store.js`  
**Reviewed against:** `main`, 2026-12-15

## Active session policy

- Administrator and guest sessions have a 30-day absolute lifetime from issuance. QA sessions have a 12-hour absolute lifetime. The server checks expiry on authenticated requests; the lifetime is not extended by routine activity.
- Each account can have at most five active sessions. A new sign-in that exceeds the limit evicts the oldest session for that account. Sessions created on different devices or browser profiles share the same per-account limit.
- Logging out invalidates the current session.
- Changing a password revokes the account's other sessions while retaining the current session.
- Changing an account's role or deleting the account invalidates that account's sessions.
- Login attempts are counted per Cloudflare client IP over a 15-minute window. A successful login releases only its own attempt reservation; it does not erase earlier failed attempts from the same address. The bounded 1,024-IP map prunes expired entries and evicts the least-recently-used entry when a new address arrives, so a full map cannot globally lock out new IPs. The Worker edge limiter remains an additional per-route control.

## Account deletion scope

Administrator deletion of another account is enforced by the Worker and `PortfolioStateDO`. The current implementation uses one Durable Object storage transaction to validate the account and tenant directories, revoke indexed sessions and bump the session generation, remove the account record, remove the guest projection when one is present, revoke active tenant memberships/grants, increment the tenant-directory revision and append a tenant-access audit event.

The response separates completed operations into `deletedSurfaces` and `revokedSurfaces`; session invalidation is reported as revocation, not deletion of every historical token row. The client validates this full result before showing success. The following rules apply:

- Deletion fails closed with no account mutation when the account or tenant directory is malformed or unavailable.
- Deletion of the currently signed-in account and deletion of the last administrator remain blocked.
- Deletion of an active owner of a separate non-legacy tenant is blocked until ownership is transferred or that tenant is archived.
- A shared owner portfolio is not deleted when another administrator account is removed.
- Revoked tenant access does not erase the user's local browser snapshots, other-device copies, exported JSON backups, optional Gist copies or other user-managed external backups.

This is account/access deletion, not complete personal-data erasure or cryptographic erasure. The retention policy for audit metadata and external copies remains subject to data-owner/privacy review.

## Legacy-session upgrade

- Legacy administrator sessions with a trustworthy `issuedAt` are assigned the 30-day policy expiry. Administrator records without a trustworthy issue time fail closed.
- Older guest records that used the historical seven-day expiry are upgraded using their original issue time to preserve the 30-day guest lifetime policy.
- On the first sign-in after session indexing is introduced for an account, the server establishes that account's session generation. Previously unindexed or older-generation sessions may then be invalidated on their next use; other devices may need to sign in again.

## QA role

- Administrators may create, change, or delete QA accounts through the server-authorized account lifecycle endpoint. Role changes revoke all existing QA sessions atomically.
- QA sessions have a 12-hour absolute lifetime and share the existing five-session per-account cap.
- The public Worker allows QA identities only an explicit GET-only public market-data allowlist and the sanitized ticker-scoped public quote stream. Shared portfolio state/history, margin digests, tenant routes, cloud-key retrieval, AI prompts, broker balances/positions, orders, executions, cashflows, account streams and Market Depth are denied.
- The Durable Object accepts QA only for public quote-stream ticket binding. Private account and Market Depth stream tickets remain administrator-only.
- QA does not own an independent cloud portfolio. A future QA workspace must use an account-scoped local browser namespace and synthetic fixtures; no financial data is written to the shared admin workspace or tenant stores.
- The current browser client does not expose QA in sign-in or User management and does not yet recognize it as a workspace role. Do not provision or use QA accounts until the dependent client workspace, fixture/reset tooling, and localized UI are delivered after this backend is deployed and verified.

## Administrator guest preview

- An authenticated administrator may request a separate, short-lived (30-minute) preview session for a listed guest account only. Administrator accounts share the owner workspace, so they do not have a distinct dashboard to preview.
- The preview token is stored hashed by the Durable Object and is bound to the exact parent administrator session. Every use checks that the parent session, its account role, expiry, and session-index generation are still valid. Logging out, demoting, deleting, expiring, or revoking the parent administrator session immediately invalidates the preview.
- Preview sessions do not enter the guest's normal five-session index and cannot change guest settings, mutate records, administer users, or use any POST route except the explicit preview-return endpoint. They are server-authorized as read-only guest sessions and can access only the same guest-scoped projection available to that guest.
- The browser retains the administrator credential only in memory while previewing and does not persist the temporary preview token. Returning closes the preview token and reactivates the administrator workspace. Refreshing the tab returns to the stored administrator session; an abandoned preview token expires within 30 minutes.

## Bounded maintenance

Expired, orphaned, and stale-generation session records are removed by resumable cleanup. Each cleanup pass examines at most 100 session records, and automatic cleanup is throttled to at most one pass every five minutes. Cleanup is best-effort and does not replace the per-request session validation.

## Durable Object route authorization and Worker assertions

The Worker perimeter continues to authenticate public requests, but `PortfolioStateDO` independently resolves the session and requires `role === "admin"` for `/api/state`, `/api/history`, and `/api/margin-digest`. This includes metadata-only HEAD requests. A missing, expired, revoked, or guest session cannot read these records by calling the Durable Object directly.

Every `/internal/*` request to `PortfolioStateDO` now requires a one-use HMAC-SHA256 assertion signed by the Worker with `TENANT_INTERNAL_AUTH_SECRET`. The assertion covers the method, path, query, body digest, timestamp, and nonce. The Durable Object rejects invalid or replayed assertions and assertions outside the 60-second acceptance window. The secret must be at least 32 characters and must be configured for both Worker and Durable Object execution; there is no unsigned internal fallback.

The Worker applies an additional 30-requests-per-minute IP-scoped edge limit to login, bootstrap, user management, preview, `/api/auth/verify`, `/api/auth/me`, and `/api/auth/cloud-key`. Guest verify/me/cloud-key requests are additionally limited to 10 requests per minute per guest account and trusted client IP. Expensive Gemini, Finnhub news, Stocktwits, and Yahoo quoteSummary proxy actions use separate 60-per-minute administrator and 10-per-minute guest limiters. Production requires these bindings and fails closed when a required limiter is unavailable.

The Durable Object's alarm performs paginated cleanup of expired 60-second Freedom stream tickets. This ticket cleanup does not prune tenant audit events. The audit retention and deletion policy remains subject to data-owner/privacy review; this change does not select a retention duration or delete historical audit entries.

## Security boundary

Session expiry, indexing, and revocation are enforced by the Durable Object. Client-side session state is not authorization evidence. The Durable Object stores hashed token keys; application code must not log or expose raw session tokens.

For a new first-admin bootstrap, the Gateway Secret is only an authorization credential. The Worker generates a separate random 256-bit workspace encryption key, persists it in the Durable Object, and returns it only to an authenticated administrator through the cloud-key route. This change does not rotate encryption keys already stored by existing installations. Some older installations may still have a workspace key originally derived from the legacy Gateway Secret; preserve that key so existing ciphertext remains decryptable until a separately approved, client-assisted re-encryption and key-rotation migration is complete.

This policy documents the behavior currently implemented in `state-store.js`. Re-check the code and session tests before changing limits, expiry, or migration behavior.
