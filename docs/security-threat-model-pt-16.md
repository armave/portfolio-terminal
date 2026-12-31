# PT-16 — Security, privacy, and data-lifecycle threat model

**Status:** Initial code-informed threat model; not a penetration test or formal security certification.  
**Related work:** [PT-16 tracking issue #546](https://github.com/armave/portfolio-terminal/issues/546) · [tenant-key design #549](https://github.com/armave/portfolio-terminal/issues/549) · [data lifecycle #551](https://github.com/armave/portfolio-terminal/issues/551) · [browser security #552](https://github.com/armave/portfolio-terminal/issues/552)

## 1. Scope and security objectives

Protect portfolio confidentiality, financial-data integrity, account credentials, broker credentials, AI context, and the availability of account/session services. Prevent cross-account access, accidental disclosure through persistence or telemetry, unauthorized financial mutations, and loss of data during recovery or account lifecycle events.

This review is based on the repository source and documentation inspected for PT-16. It records observed controls and residual questions; it does not establish that the application has passed a penetration test or production security review.

## 2. Assets

| Asset | Examples | Primary security objective |
|---|---|---|
| Portfolio records | Positions, cash, cost basis, closed trades, cashflows, margin history | Confidentiality, integrity, recoverability |
| Investment analysis | Margin Intelligence analysis, article headlines/URLs, position/portfolio context | Confidentiality and integrity |
| Identity and sessions | Account records, password hashes, access tokens, role and session indexes | Authentication, least privilege, revocation |
| Broker credentials | TradeNet login/password Worker secrets, ephemeral broker SID, provider credentials | Confidentiality and restricted use |
| Cloud encryption material | Shared workspace encryption key and encrypted snapshots | Confidentiality, key lifecycle, recovery |
| Local browser state | Device-encrypted Gateway/session secret, IndexedDB key, portfolio cache | Confidentiality on shared/lost devices, XSS resistance |
| AI context | Prompts and data sent to Gemini or other providers | Data minimization and informed disclosure |
| Recovery artifacts | Backups, imports, exports, optional Gist sync | Confidentiality, integrity, retention control |
| Administrative actions | User creation, role/password change, account deletion, guest assignment | Authorization and auditability |

## 3. Trust boundaries and actors

### Boundaries

1. **Browser runtime:** Preact application, in-memory credentials, localStorage, IndexedDB, imported backups, and browser extensions.
2. **Public Cloudflare Worker:** Origin policy, request limits, gateway/session verification, API routing, provider proxies, and role checks.
3. **PortfolioState Durable Object:** Account/session records, encrypted cloud snapshots, guest projections, revisions, and server-owned credentials/state.
4. **External providers:** Freedom TradeNet, market-data providers, Google Gemini, and optional GitHub Gist.
5. **GitHub/deployment pipeline:** Source changes, CI, Worker deployment, and configuration/secrets.

CORS is a browser access policy, not authentication. The Worker must continue to authenticate and authorize every protected request independently of its Origin header.

### Threat actors and failure modes

- Unauthenticated internet clients probing login, bootstrap, or protected API routes.
- A holder of a stolen, expired, revoked, or over-privileged session token.
- A malicious or compromised guest attempting to access another account's positions, history, orders, or shared workspace.
- Cross-origin websites attempting to invoke browser requests.
- XSS, compromised dependencies, browser extensions, or a compromised endpoint operating inside the trusted browser origin.
- Malicious or malformed provider responses, provider outages, and replayed/out-of-order events.
- Prompt injection or untrusted news/article text influencing AI-assisted workflows.
- Accidental operator disclosure through logs, support access, exports, or backups.
- Loss of encryption material or partial/corrupt recovery artifacts.

## 4. Existing controls observed in the repository

The following controls were present in the inspected code/documentation. Their presence is not a substitute for exact-head CI, deployed-configuration verification, or adversarial testing.

- Account passwords are stored as salted PBKDF2-HMAC-SHA256 hashes; the implementation uses six 100,000-iteration stages to stay within the Cloudflare Workers per-call limit.
- Session tokens are stored hashed by the Durable Object, expire after 30 days, have a per-user active-session cap, and are invalidated by logout and relevant password/role/account changes.
- Authentication edge routes use a Cloudflare rate-limit binding configured as required in `wrangler.jsonc`; the Durable Object also maintains a bounded login failure/rate-limit mechanism.
- The Worker checks configured browser origins, validates methods and request schemas, bounds request bodies, and applies role-specific route restrictions.
- Guest reads are served from server-filtered encrypted projections; guests do not receive administrator broker balances, orders, executions, or the shared owner workspace.
- The read-only startup bundle validates the session in the Portfolio State Durable Object and returns only the current role's authorized startup payload. Administrators receive the encrypted owner-state envelope, its revision, and the existing shared cloud key; guests receive only their own server-filtered projection/ledger. The Worker applies the same auth edge limiter and guest per-account limiter used by `/api/auth/me`, forces `Cache-Control: no-store`, and removes internal principal-identification response headers before forwarding. Legacy endpoints remain available as a 404/405 client fallback.
- Portfolio and closed-history cloud payloads use the application's AES-GCM v2 encryption path; legacy CryptoJS records remain supported for migration.
- The browser secret store uses a non-extractable device key in IndexedDB to encrypt the locally persisted Gateway/session secret; unavailable secure storage is surfaced rather than silently treating the secret as safely persisted.
- TradeNet login credentials are configured as Worker secrets; the broker SID is retained in `BrokerStreamDO` memory for up to 13 days (with a one-day margin before the 14-day `rememberMe=1` session limit) and is not persisted or returned to the client.
- The Worker sanitizes selected broker response fields before returning them and existing hardening work removed full decrypted portfolio objects from sync success logs.
- AI-interpreted financial mutations require explicit application confirmation; AI is not the financial calculation authority.
- Cloud writes use revision checks, request-size limits, and explicit conflict responses.

## 5. PT-16 finding addressed: plaintext synced Margin Intelligence digests

### Finding

Before this change, `/api/margin-digest` accepted a digest object containing fields such as `analysis`, `articles`, `title`, and `ticker`, and the Durable Object stored the submitted JSON directly. This bypassed the application's encrypted cloud-state envelope. Margin Intelligence content can reveal portfolio-specific analysis and securities of interest; storing that content as plaintext weakened the confidentiality boundary.

### Change in this workstream

- New clients encrypt the complete digest JSON with the existing `encryptCloudPayload` function (AES-GCM v2 and the existing shared workspace-key path).
- The request body now contains only `key` (the lookup identifier) and `encryptedPayload`; analysis, article headlines/URLs, and other digest content are not separate plaintext fields.
- The Durable Object validates the encrypted envelope shape and rejects additional plaintext fields beside the ciphertext.
- The client decrypts the envelope on read.
- Existing plaintext digest records remain readable during the rollout. The upgraded client attempts a compare-and-swap rewrite using the record's ETag/revision the first time it reads a legacy record. If the migration write fails or another device wins the revision race, the read remains available and a later read can retry.
- An administrator-only `/api/margin-digest-migration` Worker route inventories record-format counts only (it never returns digest contents) and migrates valid legacy plaintext records in bounded batches. The Durable Object encrypts with the existing shared workspace key and commits each update only if the stored payload and revision still match the scanned version. Conflicts are reported for a later retry. Legacy ciphertext and malformed/unreadable records remain separately counted.

### Rollout state and required release gate

### Production status as of 2026-11-17

- The production `main` Wrangler configuration sets `MARGIN_DIGEST_ENCRYPTION_REQUIRED=true`.
- PT-16 records encrypted-only enforcement deployed at [Worker commit 9ea56f6](https://github.com/armave/portfolio-terminal/commit/9ea56f6b0b702e8ba25ae0d70c549c34b820181d).
- The pre-deployment inventory recorded two total records, both AES-GCM v2, with zero plaintext, legacy-encrypted or unreadable records; the counts reconciled.
- The operator confirmed active browser/device sessions were refreshed and old tabs closed.
- [Issue #548](https://github.com/armave/portfolio-terminal/issues/548) remains open because the post-deployment authenticated protocol smoke and post-deployment inventory evidence have not yet been recorded.

### Remaining production release gate

Do not describe the digest protocol as fully production-verified until an authorized test confirms:

1. An authenticated plaintext write is rejected without creating a record or advancing its revision.
2. An encrypted write/read succeeds through the public Worker boundary and the stored record remains ciphertext-only.
3. A stale revision returns HTTP 409 without overwriting the newer record.
4. The post-deployment inventory is rerun and all format counts reconcile.
5. UTC timestamp, exact Worker version/commit and sanitized status/revision evidence are retained without tokens, ciphertext or financial content.

The inventory endpoint returns format counts only. A pre-deployment inventory does not prove post-deployment protocol behavior or absence of concurrent legacy clients.

The administrator inventory endpoint returns format counts only and never exposes digest contents. The bounded batch migration rewrites valid plaintext records with a compare-and-swap against the scanned payload and revision; it is safe to repeat after interruption and preserves the source record on failure. The batch operation does not migrate older encrypted records or repair malformed/unreadable records. The Settings migration panel explains these categories and retains a re-scan step.

This enforcement change closes the **new plaintext-write** path; it does not by itself prove that all historical data has been migrated, provide per-tenant encryption keys, or complete the broader PT-16 privacy/data-lifecycle work. Keep issue #344 open until those remaining criteria have their own evidence.

## 6. Residual risks and required follow-up

| Priority | Area | Observed state / question | Required follow-up |
|---|---|---|---|
| Critical before independent portfolios | Tenant isolation | Current administrator workspace is shared; guest projections are restricted read-only views, not independent editable tenants | Complete PT-05 ownership model, server-side object authorization, cross-tenant adversarial tests, and migration/recovery design before enabling independent portfolios |
| High | Workspace encryption key | A shared workspace key is returned to authenticated admin clients so those clients can encrypt/decrypt cloud data | Threat-model key rotation, recovery, device revocation, and future tenant-specific key derivation before multi-tenant GA |
| High | Browser/XSS exposure | Client-side credentials are available in application memory and local persistence; device encryption does not protect an active compromised origin | Define CSP/security headers and trusted-script policy; minimize third-party scripts/dependencies; add XSS and secret-exposure review |
| High | Provider credentials | README documents browser-managed provider keys and optional Gist sync behavior | Inventory every credential and sync path; prefer Worker-side secrets where feasible; document consent, revocation, and provider-specific exposure |
| High | AI privacy | Gemini prompts are sent to an external provider; prompt construction may include investment context | Add a data-classification/redaction policy, minimize transmitted fields, disclose provider processing, and test untrusted article/prompt injection |
| High | Data lifecycle | Backup/import/export, Gist sync, guest assignment records, cloud snapshots, and account deletion have distinct retention paths | Document retention and deletion by record type; implement verifiable export/delete/recovery workflows and audit their completion |
| Medium | Telemetry and errors | Selected browser exception paths use the allowlisted client diagnostic helper (PRs #624 and #641), with sentinel-based captured-log regressions. In the reviewed Worker/DO source, broker-stream, account-DO, Gemini and session-cleanup exceptions use `logServerDiagnostic`, which emits fixed event categories and never serializes the supplied error. Auth-edge captured-log tests cover over-limit and limiter-failure paths and assert only fixed event types and allowlisted routes. Provider metrics now use explicit metric/provider/scalar-field allowlists (Worker commit `613d95a18591683d0b38e3ef228ff256d9e3945e`); production deployment succeeded in [Worker deployment run #44508197210](https://github.com/armave/portfolio-terminal/actions/runs/44508197210), Cloudflare version `a7a00111-962b-42f2-9a7b-3a586e8f57e2`. The test-only isolation fix was merged in [PR #643](https://github.com/armave/portfolio-terminal/pull/643) at main SHA `8d2ffb19ff638eafacea3480e802bcde06bf8825`; post-merge unit, financial, browser, Pages, secret-scan, workflow-security and CodeQL checks passed (runs #44535957644, #44535957701, #44535957385 and #44535957418). The `console.info` provider-metric sink remains an operational log surface whose retention/access controls are not established here. Pages, build/deploy logs, browser extensions and third-party sinks are not yet fully inventoried. | Complete the client/Pages/third-party sink inventory; approve purpose, fields, retention, sampling, access and deletion; design non-identifying correlation IDs; inspect captured production logs. HTTP API error-response fields are a separate client-response exposure surface and are not classified as console logs. The Finnhub company-news and Stocktwits proxy routes previously forwarded upstream non-2xx response bodies to browser clients; the Worker now returns fixed status-based messages (retaining the HTTP status) and fixed 502 messages for upstream transport failures. Credential-bearing sentinel tests cover both routes. TradeNet HTTP API failures, Durable Object socket-upgrade failures, and Market Depth WebSocket error/close frames now use fixed allowlisted messages; only allowlisted scalar login-validation metadata may accompany an error: fixed phase and failed-check labels, bounded retry delay, numeric HTTP status, fixed booleans, and constrained provider-code/retry-source enums; provider error text and raw payload fields are excluded. Regression tests inject raw provider text and credential sentinels into both HTTP and WebSocket error paths. Other provider/API error-response routes still require a separate sink review. |
| Medium | Browser security headers | Worker API responses now emit `nosniff`, HSTS, `X-Frame-Options: DENY`, `frame-ancestors 'none'`, and `no-referrer`; the static GitHub Pages document is served separately and is not covered by Worker response headers | Review and configure GitHub Pages/static-host response headers and the script/connect policy separately; preserve compatibility with required Worker, Gemini, and market-data connections |
| Medium | Session lifetime | Existing sessions are finite but have a 30-day absolute lifetime and a five-session cap | Validate device-loss response, session inventory/revocation UX, and shorter configurable or risk-based policies where appropriate |
| Medium | AI and sharing grants | Current guest projections are scoped, but future shared report links and AI tools add new access paths | Reuse server-side authorization for every tool/report and test revocation/expiry and cross-account denial |

## Worker and Durable Object request hardening

The Worker applies `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, and `Referrer-Policy: no-referrer` to HTTP responses. It adds `Strict-Transport-Security: max-age=31536000; includeSubDomains` only on HTTPS responses; local HTTP development responses omit HSTS to avoid pinning localhost to HTTPS. WebSocket upgrades are not rewritten. These headers protect Worker responses only; the GitHub Pages/static frontend requires its own host-level header policy.

CORS emits `Access-Control-Allow-Origin` only for an actual request Origin that matches `ALLOWED_ORIGINS`, or the exact local Vite origins when `ALLOW_LOCAL_DEV_ORIGINS=true` and `ENVIRONMENT` is explicitly non-production. Requests without an Origin do not receive an allow-origin header. CORS remains defense in depth and is not authentication.

The Worker sends Gemini credentials in `x-goog-api-key` and Finnhub credentials in `X-Finnhub-Token`; provider keys are not included in those upstream URLs. Gemini upstream failures, per-ticker Yahoo failures, provider quote failures, and the top-level Worker catch return fixed client-safe messages. Server diagnostics use fixed allowlisted categories without serializing exception text or upstream payloads.

`PortfolioStateDO` independently requires an authenticated administrator for `/api/state`, `/api/history`, and `/api/margin-digest`. It rejects every `/internal/*` call without a valid one-use HMAC-SHA256 assertion signed with `TENANT_INTERNAL_AUTH_SECRET`; signatures bind method, path, query, request-body digest, timestamp, and nonce, with a 60-second acceptance window. Production Wrangler configuration requires separate auth-edge, administrator proxy, and guest proxy rate-limit bindings. The defined limits are 30 requests per minute per IP for the auth edge, 60 per minute for the selected expensive admin proxy actions, and 10 per minute for guests; guest verify/me/cloud-key requests also receive the guest-specific limit.

The Durable Object alarm incrementally deletes expired 60-second Freedom quote/account/Market Depth stream tickets. Ticket cleanup is paginated and retried by subsequent alarms. It does not prune `tenant:audit:v1:` entries; audit retention and deletion remain unresolved pending data-owner/privacy approval.

## 7. Abuse-case validation matrix

These tests must be kept in the automated suite or release checklist as applicable:

- Expired, revoked, malformed, oversized, and wrong-role tokens fail closed.
- A guest cannot access admin state/history/digest records, broker account/order routes, or another guest's assigned snapshot by changing identifiers.
- A new encrypted digest stores only the lookup key and authenticated ciphertext; analysis text and article metadata are absent from the stored JSON envelope.
- Enforced mode rejects plaintext digest writes and encrypted mode rejects extra plaintext fields alongside ciphertext.
- During compatibility mode, a legacy record can be read and upgraded with an ETag-guarded write; a concurrent write must not be overwritten.
- Malformed/tampered AES-GCM payloads fail decryption; no plaintext fallback is attempted for malformed ciphertext.
- A failed migration does not corrupt the legacy record or make the read path unavailable.
- AI tools cannot exceed the requesting user's portfolio scope and cannot mutate financial records without an explicit application confirmation.
- Logs and telemetry do not include credentials, session tokens, raw broker payloads, portfolio snapshots, or full request URLs.
- Backups restore only after schema and integrity validation; deletion and key revocation behavior are tested separately.

## 8. Release and verification requirements

For Worker/server-only changes, follow the repository deployment policy and commit directly to `main`. The Worker deployment workflow runs the Worker/auth test suites and dependency audit before deployment. Verify the workflow for the exact pushed commit; a source edit alone is not evidence of deployment.

For client changes, open a focused PR against `dev`. Preserve English/Russian localization and add Vitest coverage. Run the exact-head typecheck, full Vitest suite, dead-code validation, production dependency audit, and build; record browser and authenticated-broker smoke checks separately.

This threat model is a living artifact. Update the findings, mitigations, and verification evidence as PT-05 tenancy, PT-11 AI, PT-14 administration, and PT-16 security work proceeds.
