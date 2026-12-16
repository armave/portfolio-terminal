# Reliability, Performance, Observability & Release Gates

**Workstream:** PT-17  
**Tracking issue:** [#345](https://github.com/armave/portfolio-terminal/issues/345)  
**Implementation branch:** `feat/pt-17-reliability-release-gates`  
**Scope:** Release engineering, measurable reliability, browser performance baselines, privacy-safe operational signals, and repeatable manual release checks.

This document defines a measurable operating model. It does not claim that production SLOs or live-broker verification are already established.

## 1. Current automated validation

The repository currently provides these scripts:

| Command | Purpose |
|---|---|
| `npm run typecheck` | TypeScript static checks |
| `npm test` | Full Vitest suite, including Worker tests |
| `npm run build` | Typecheck and production build |
| `npm run validate:dead-code` | Knip-based dead-code/dependency validation |
| `npm run audit:dependencies` | Full dependency audit, including tooling; logged as advisory in PR CI, local CI, and Worker deploy; remains blocking in scheduled/manual Security workflow |
| `npm run audit:production` | Production dependency audit; blocks high and critical advisories |

The quality job runs the full and production-only audits independently after dependency installation. Both outcomes are recorded in the step summary; development/tooling advisories do not fail PR CI, while a production dependency audit failure remains a hard block. The scheduled/manual `scheduled-dependency-audit` job in `security.yml` continues to enforce the complete dependency audit.

The PR quality job runs the complete Vitest suite once through `npm run test:coverage`. That single execution produces both test results and V8 coverage; the separately named **Coverage baseline and thresholds** job downloads that exact report artifact, rechecks the unchanged aggregate floors (80% lines, 80% statements, 85% functions, 70% branches), and publishes the evidence without running Vitest a second time. The coverage target includes the Trades history synchronization coordinator alongside the financial domain, portfolio store, Worker, and Durable Object.

The production-build job writes `dist/build-provenance.json` with the commit, ref, event, and source run ID before uploading `portfolio-terminal-dist`. On pushes or manual dispatches on `main`, the `pages-stage` job in the same `Pull Request CI` workflow waits for quality, coverage, production build, and browser journeys; checks out the exact source commit; downloads the artifact from that same run; validates the embedded provenance against `github.sha` and `github.run_id`; and invokes `.github/scripts/require-main-push-security-success.sh`. That gate queries the `Security & Workflow Validation` workflow for the exact main SHA and requires a completed successful **push** run for that exact main SHA, including the blocking new-commit Gitleaks scan, workflow lint, zizmor and CodeQL. A manual Security workflow dispatch does not run the blocking new-commit Gitleaks job and therefore cannot satisfy this deployment gate before uploading the verified bytes as the standard `github-pages` artifact. The staging and deployment job conditions use `always()` only to override implicit skip propagation from the PR-only release-acceptance dependency; they explicitly require every direct prerequisite to succeed, and deployment additionally requires a successful staging result. This does not relax artifact provenance, the same-commit security gate, or the post-publish HTTP smoke check. A dependent `pages-deploy` job consumes that staged artifact in a separate job and performs a post-publish HTTP smoke check to confirm the Pages URL serves the Portfolio Navigator shell. Separating staging and deployment avoids an artifact-indexing race between upload and the Pages deployment API. The privileged `workflow_run` publisher was removed after zizmor correctly flagged that trigger as unsafe; both jobs remain within the originating CI run, which avoids cross-workflow trust boundaries and does not repeat tests, audits, builds, or browser smoke.

The main-only Cloudflare Worker deployment uses the same exact-commit security gate after its dry-run and before the Wrangler production write. The gate requires the completed security workflow run for the identical main SHA and fails closed if the run fails or does not complete within 15 minutes. After deployment, `GET /health` must return the validated deployment SHA. The public endpoint contains no account, broker, or portfolio data and is not evidence of upstream TradeNet connectivity.

The primary PR CI workflow runs the production browser smoke for the application shell. Dependabot npm and GitHub Actions version-update PRs target `dev`; security-update PRs remain on the default `main` branch. The Financial Integrity Regression workflow remains manually dispatchable for a focused diagnostic run. Financial, persistence, and authorization changes automatically run the complete Vitest suite in the quality job; that suite already contains every test selected by `npm run test:financial`, so a second automatic workflow run would repeat installation and test execution. The Operations Browser Journey workflow separately exercises account, settings, guest and accessibility-sensitive journeys.

The PT-17 changes extend this baseline by:
- validating merged `dev` commits as well as pull-request candidates and `main` commits;
- keeping the general CI browser journey focused on the app shell/operations surface while ensuring financial, persistence, and authorization regressions remain part of the single complete Vitest run;
- recording the candidate commit, source PR head/base where applicable, workflow run, and each validation step's outcome in the GitHub Actions run summary;
- collecting repeatable desktop/mobile browser-shell performance samples as a CI artifact;
- retaining the focused Financial Integrity Regression workflow for manual dispatch; automatic PR/push validation covers its financial, persistence, and Worker/authentication test subset in the full Vitest run.

These automated journeys use deterministic mocked API responses. They do not prove authenticated production TradeNet behavior or live Market Depth behavior.

The Trades history coordinator also records bounded in-memory operation counts, coalescing/queue counts and durations. These are local runtime diagnostics only; they are not exported to an external sink, do not contain financial/account data, and do not satisfy the PT-16 privacy approval, retention, or production observability gates.

The production browser smoke includes a deterministic Trades refresh regression: cached mount stays quiet, a short explicit refresh does not flash the header indicator, a slow refresh shows it and respects the minimum visible interval, and a failed refresh preserves all displayed last-known-good rows. Unit tests additionally cover no-session work rejection, coordinator subscription lifecycle, coalescing, queued work, and failed reconciliation. These tests use synthetic TradeNet responses and do not verify live broker connectivity.

## 2. Exact-head release evidence

Every PR and release candidate should provide:
- tested commit SHA (for a PR, include PR head SHA and GitHub's tested merge SHA);
- workflow run URL and event/ref;
- typecheck, Vitest, build, dead-code and dependency-audit outcomes;
- browser smoke and operations-browser outcomes where applicable;
- any skipped check and the reason it was skipped;
- manual broker, Market Depth, responsive, accessibility, and recovery checks that apply to the touched paths.

A green result from an earlier commit is not evidence for a later candidate. Re-run required checks after any code change that affects the candidate.

### Required CI commands

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run validate:dead-code
npm run audit:dependencies
npm run audit:production
```

The `npm run typecheck` command checks the browser/application TypeScript project, then generates Cloudflare runtime and binding types from the checked-in `wrangler.jsonc` with the pinned `wrangler types` command. `tsconfig.worker.json` includes the Worker/DO module graph and applies per-file `@ts-check` to `worker.js`, `state-store.js`, `tenant-key-service.js`, `tenant-state-store.js`, and `safeServerDiagnostics.js`, plus the focused `worker/**/*.js` helpers. The shared HMAC signer, auth edge rate limiter, and TradeNet WebSocket helper are checked as part of that graph. Do not use blanket `@ts-nocheck`. The generated `worker-configuration.d.ts` is intentionally ignored and regenerated from the current bindings before each Worker typecheck; do not hand-edit or commit that generated file. Local development may continue to use `npm test` for the full suite without coverage. CI uses `npm run test:coverage` to run that same suite once while collecting and enforcing V8 coverage. The main validation workflow also runs after merges to `dev` and `main`; Pages publication is a final `main`-only job in that same workflow and consumes its validated CI artifact rather than rebuilding it.

### Production bundle budgets

The production build enforces the existing application-entry size limits and a separate 575,000-byte raw / 172,500-byte gzip ceiling for the on-demand broker-reconciliation UI chunk (a 15% increase to both limits). The broker quote-reconciliation domain rules are emitted as an independently cacheable subchunk with that on-demand UI; quote-finding detail loads only when a quote report is present, and its Russian copy is also emitted as a separate cacheable chunk. These are deterministic build-size guards; production browser smoke and Operations journeys still validate the exact candidate artifact.

## 3. Browser performance baseline

### Scope and limitations

`scripts/browser-performance-baseline.mjs` launches the built production preview, blocks service workers to avoid cross-run cache contamination, and intercepts the Worker API with deterministic unauthenticated fixtures. It captures three cold samples of the unauthenticated application shell at desktop (1440×900) and mobile (390×844) during routine PR/push CI. Manual Pull Request CI dispatch accepts 1–20 samples per viewport and defaults to 10.

The CI artifact `browser-performance-baseline` (schema version 2) contains the unauthenticated-shell measurements for each viewport. The report also records the aggregate byte size of the exact production `dist/` build artifact separately from browser resource-transfer bytes. This is a raw file-size total, not a compressed network bundle-size estimate. The report also records reproducibility metadata: OS platform and release, architecture, Node.js version, CPU model and logical processor count, GitHub runner image identifiers when provided by the runner, Chromium name/version, headless mode, and exact viewport dimensions. Unavailable environment properties remain `null`; they are not replaced with guessed defaults. Each sample records:
- first contentful paint (FCP);
- largest contentful paint (LCP), where supported;
- DOMContentLoaded and load event timing;
- response-start timing;
- browser-reported transferred resource bytes and resource count;
- time to render the unauthenticated sign-in/bootstrap shell (`authShellReadyMs`);
- cumulative layout shift (CLS), where supported;
- browser version, commit SHA, ref, and workflow run ID.

Initial application startup also has a bounded page-readiness gate: the full-screen overlay waits at most 12 seconds for the active desk. A timed-out lazy panel retains its local `DeskLoading` fallback, and the app-shell watchdog remains active until the overlay is actually removed. Vitest covers both readiness completion and timeout release.

The Operations Browser Journey captures an authenticated synthetic-portfolio artifact through the application bootstrap flow. Its local-only fixture contains 100 active positions with 200 stable open lots, 10 linked closed trades and 220 transaction-journal events. Before browser use, Vitest validates the event schema, snapshot replay parity, lot-level FIFO parity and closed-history linkage. The browser harness waits for the authenticated `workspaceSyncReady` boundary after the startup overlay detaches and again after reloading the seeded fixture, so no pending cloud snapshot/migration can overwrite direct account-scoped test data. The browser journey confirms the seeded portfolio counts survive startup and mocked broker refresh, and that each original fixture journal event ID remains present exactly once. Startup may append additional audit/reconciliation events, so the browser does not incorrectly require the total journal count to remain frozen; it does require all fixture events to remain intact. In this isolated performance context, cloud-state reads intentionally return “no saved cloud workspace” so a prior startup snapshot cannot replace the local benchmark seed. Its mocked historical execution response is generated from the same 220 journal events, using the documented TradeNet history side field (1=Buy, 2=Sell), so app-owned active lots, completed sales and broker quantities reconcile to the same 100-position fixture. The separate account/Settings Operations journey retains its original mock response and continues to exercise cloud synchronization and conflict recovery. Position quotes are explicitly synthetic/indicative, not live market observations. The Worker/broker responses remain mocks and do not prove authenticated production connectivity. Manual Operations Browser Journey dispatch supports 1–20 authenticated samples per viewport (default 10). Pull Request CI now forwards its selected count to the reusable authenticated workflow (manual default 10); ordinary PR/push runs retain three. The authenticated report adds per-stage bootstrap/authentication/workspace-sync-ready/fixture/mock-refresh/portfolio/Trades timings, including readiness of the first Combined dashboard account-equity metric and projection row. It also records browser long-task count and maximum duration, DOM/resource/heap metrics where available, per-viewport distribution and Tukey-outlier summaries, plus commit/ref/run metadata. Unavailable measurements remain null. The authenticated artifact records the same OS/runner/Node/CPU/Chromium/viewport environment metadata as the app-shell report, with unavailable values left null.

The fixture now exercises 100-position/200-lot rendering, linked closed history and journal replay at that synthetic scale. It does **not** measure live broker latency, quote freshness, provider availability, or validate cash, margin, equity or account-level return calculations: the fixture is a deterministic performance/replay input, not an accounting oracle or a trading simulation. Use the separate financial-integrity and live-provider acceptance gates for those claims. Before establishing performance thresholds, dispatch Pull Request CI with `performance_baseline_runs=10` and require exactly ten successful samples for each viewport in one artifact. Review median/p95/variance/outliers, browser resource-transfer bytes, raw `dist/` artifact bytes, and environment metadata. Do not set thresholds from one run or from the three-sample PR smoke.

### Extended sample collection

The regular PR browser job keeps a short three-sample-per-viewport run to limit feedback time. A manual `workflow_dispatch` run of Pull Request CI passes its selected sample count to the app-shell browser baseline (default 10 per viewport); the input may be set from 1 to 20. The same input also reaches the separate authenticated synthetic portfolio/Trades benchmark. The script records sample count and per-metric minimum, median, nearest-rank p95, maximum, mean, population variance, and standard deviation in the JSON artifact.

A 10-sample p95 is descriptive (nearest-rank p95 is the maximum at this sample size), not a statistically stable production percentile. Compare the resulting artifact across at least 10 successful workflow runs on the same runner/browser profile before setting performance thresholds. The authenticated benchmark artifact is separate from the unauthenticated app-shell artifact; it uses the deterministic 100-position/200-lot/10-closed-trade/220-journal-event fixture and mocked Worker/provider responses, so it does not satisfy the authenticated real TradeNet, #685 physical-device, or live account gates.

Manual dispatches for repeated samples on one candidate ref use a run-specific Actions concurrency suffix. This preserves the existing cancel-in-progress behavior for ordinary PR/push runs while preventing one manual benchmark dispatch from cancelling another dispatch on the same branch/SHA. Each artifact must still report the same candidate SHA, runner image, OS/CPU, Node, Chromium and viewport profile before its samples can be compared. A manual dispatch is required to create the ten-sample-per-viewport artifact; the repository connector cannot dispatch Actions workflows.

### Baseline protocol

1. Collect at least 10 successful workflow runs on the same runner/browser configuration before proposing automated performance thresholds.
2. Separate pull-request merge-candidate runs from post-merge `dev` and production `main` observations.
3. Compare medians and p75/p95 where sample volume permits; do not infer a percentile from three samples in one workflow.
4. Investigate regressions against the same viewport, browser version, build mode, and fixture.
5. Add thresholds only after a documented baseline and a review of normal CI variance. Keep noisy metrics informational until their variance is understood.
6. Add a verified authenticated portfolio fixture, realistic transaction-history tiers, additional portfolio sizes, and slower network profiles before setting SLOs for those journeys.

No numeric production SLO is declared by this PR. The first deliverable is a repeatable, attributable baseline rather than an arbitrary threshold.

### Desktop interaction responsiveness

The navigation path should acknowledge pointer and keyboard intent without adding a visible motion wait:

- Generic button feedback is limited to short color, background and border transitions (at most 100 ms); it does not animate brightness filters, transforms or shadows by default.
- Switching an already-mounted desk does not replay a parent-section entrance animation or wait for smooth scrolling. The workspace is positioned immediately after the active-view state changes.
- Lazy desk chunks are preloaded only when the matching navigation destination receives pointer hover or keyboard focus. This reduces first-open code-fetch latency without eagerly loading every desk during startup.
- The Operations Browser Journey checks the built app's computed navigation transition and desk-container animation. Unit tests cover role-aware prefetch mapping, duplicate intent coalescing and retry after a failed preload.

This is a UI behavior contract, not a production performance SLO. Browser timing observations remain environment-dependent and must not be reported as live-broker or user-device performance guarantees.

### Candidate service-level indicators

| Indicator | Definition | Evidence source |
|---|---|---|
| Shell readiness | Time from navigation start until the auth shell is visible | Browser baseline artifact |
| Initial visual rendering | FCP and LCP | Browser baseline artifact |
| Layout stability | CLS during initial shell load | Browser baseline artifact |
| Client runtime health | Uncaught page errors on critical browser journeys | Browser smoke workflows |
| Portfolio sync reliability | Successful sync attempts / eligible sync attempts, split by conflict, auth, network, and provider failure | Future privacy-safe operational events |
| Market data freshness | Age between provider observation and display/processing time, by provider and data type | Existing provenance fields plus future aggregate telemetry |
| Reconciliation health | Count/rate of unresolved discrepancies by safe discrepancy category | Reconciliation domain events |
| Alert processing | Trigger-to-delivery latency, failures, retries, and duplicate suppression | Future alert-processing events |
| Recovery success | Successful validated backup restores and sync-conflict recovery journeys | Browser and Worker regression tests |

Targets must be decided after the relevant data is collected. A missing observation must remain missing; it must not be converted to a zero-latency or healthy reading.

## 4. Privacy-safe operational observability

Operational telemetry should describe service behavior, not expose users' investments.

### Allowed aggregate dimensions

- event category (for example, provider request, stale-data detection, reconciliation result, sync conflict, alert evaluation, client runtime error);
- provider family or integration name when it does not reveal account identity;
- coarse success/failure outcome and normalized error class;
- duration and age buckets rather than full high-resolution traces where possible;
- application version, environment, release SHA, and workflow/run correlation;
- counts of retries, stale results, duplicate suppression, or validation failures.

### Prohibited by default

Do not emit:
- user, guest, workspace, portfolio, or account IDs;
- tickers, instrument identifiers, quantities, prices, balances, P&L, order details, or transaction payloads;
- broker credentials, session IDs, access tokens, encryption keys, or raw authorization headers;
- raw prompts, AI conversations, user notes, or full provider/broker responses.

If troubleshooting requires user-specific evidence, use an explicit, time-limited, user-authorized diagnostic flow with redaction and access audit—not general analytics telemetry.

Telemetry collection, retention, sampling, and export must be documented and reviewed with the security/privacy workstream (PT-16) before enabling a new production sink. This PR defines the event contract and does not add a third-party analytics service or transmit portfolio data.


### Implemented bounded client console redaction — 2026-12-05

The existing client diagnostic helper emits only a fixed category and normalized error class. Selected app-owned broker, cloud-sync, closed-history, backup and refresh failure paths now use that helper rather than logging raw error messages, broker warning text, tickers, quantities, prices, margin assumptions or backup filenames. Active-order target synchronization retains its existing canonical portfolio update behavior; only the console detail was removed.

The browser API metric sink now serializes a fixed allowlist through `src/services/safeApiMetrics.ts`; arbitrary details such as ticker, quote, cashflow amount, count, account ID, URL, token and provider error fields are discarded. Source and unit regressions cover the prohibited output.

This does not authorize telemetry collection or close PT-16/PT-17. The full sink inventory, collection purpose, retention/access/deletion approval, third-party and hosted-page logging, and sanitized production-log review remain outstanding. A safe console payload is not an approved observability programme.

## Stuck profile and service-worker recovery

The app checks its registered service worker for updates on each page load and reloads only when an existing controller is replaced. If startup remains pending for 30 seconds, the watchdog automatically removes only the app-scoped service worker and Workbox precache, then reloads with a cache-busting URL and a one-shot marker. The marker suppresses another automatic repair on the next load; if that load also stalls for 30 seconds, the manual recovery UI is shown instead of an automatic reload loop.

Portfolio localStorage, IndexedDB, device credentials, account sessions, and other apps' caches are preserved. This is not a logout or portfolio reset.

## Cloud-sync diagnostic retention and activity indication

The Settings diagnostics panel keeps only the three newest cloud-sync events in the current browser tab's `sessionStorage`. Entries contain allowlisted operation/outcome/reason values and optional HTTP/revision metadata only; credentials, URLs, encrypted payloads, and portfolio data are excluded. New entries are prepended and replace the oldest entry, and previously stored longer lists are truncated when loaded. This is a troubleshooting view, not an audit ledger or a cross-session history.

The header's pending activity state is signaled only when a changed portfolio snapshot is ready for an actual cloud write. Unchanged checkpoints do not flash the pending indicator. Cloud checkpoint reads must not create a timestamp-only `PortfolioStore` mutation: that would normalize the full state and notify subscribers even when the snapshot fingerprint is unchanged. Durable mutations retain the storage layer's existing timestamp behavior. The header uses the shared delayed-activity controller: pending work is shown only after 700 ms, then remains visually continuous for at least 650 ms once shown. A new pending operation during that hold cancels the pending hide rather than restarting the show delay. The minimum duration is presentation-only; warning, error, and revision-conflict states override it immediately, while the underlying write cadence, revision checks, encryption, and conflict handling remain unchanged.

## Browser cloud-sync request deadlines

Cloud state and closed-history requests are part of authenticated workspace startup. Each cloud request has a 15-second default deadline that covers both response headers and JSON body consumption. A timeout aborts the request; a cloud-state pull then retains the already recovered local workspace and reports sync unavailable rather than leaving the startup overlay pending indefinitely. Idempotent writes retain their existing bounded retry behavior, with each network attempt subject to the same request deadline.

The administrator startup path now records two separate readiness measurements: the time until a validated cloud snapshot is committed locally at its accepted revision, and the time until the complete pull/migration operation settles. After the first milestone, the explicit initial quote-only refresh may start while optional encryption-format migration/verification completes. This does not mark full sync complete and does not release the startup cloud-write gate, scheduled quote/broker/history refreshes, daily performance capture, or the PWA workspace-sync-settled signal. Any encryption-upgrade checkpoint reads the latest canonical store state, so quote-only updates made after hydration are not replaced by an older pre-refresh snapshot. Guest/offline flows retain their existing ordering.

A failed or conflicted initial admin/guest pull is not considered a revision baseline: pending local cloud writes remain suppressed rather than being pushed with the last revision persisted on this browser. An accepted empty-cloud 404 (revision 0) is a valid baseline for first-time sync, while a missing record after a known populated revision remains a conflict. A successful startup pull may release deferred writes because it reconciles the current local snapshot against the accepted remote baseline. By contrast, an explicit user-confirmed **replace local from cloud** pull must cancel any debounced local checkpoint, wait for an already-running state write to settle before fetching, suppress new writes during replacement, and discard deferred pre-pull writes only after the cloud snapshot is successfully applied. If that replacement fails, the previous suppression state and any deferred local write are restored. This prevents a stale startup checkpoint from immediately overwriting the snapshot the user just chose. Authenticated portfolio-state and closed-history GET requests explicitly bypass the browser HTTP cache. The Worker and Durable Object also return `Cache-Control: no-store` for cloud-state responses, including revision-bearing success, missing-record and stale-write responses. A cached body paired with an outdated ETag can make a single browser session submit a stale `If-Match` revision and repeatedly trigger recovery on app open; cache bypass is therefore part of the revision-concurrency contract, not merely a performance preference.

The role-based automatic refresh scheduler is configured before that first workspace pull completes. Timer-triggered, manual-scheduler, and visibility-triggered quote/broker/history refresh work must remain gated until the initial authenticated workspace pull has settled. The explicit administrator initial quote-only pass is the sole exception and may begin after the accepted-snapshot callback; it does not release any scheduler, broker/history, performance-capture, or cloud-write gate. Otherwise a routine local refresh can mutate the startup snapshot while the protected cloud reconciliation is still comparing local and remote state, producing a false overlapping-change conflict. The gate is released after the initial admin or guest pull settles, including a failed pull; the existing unavailable/conflict state and revision protections remain authoritative. Already-initialized authentication transitions must also close the same gate before publishing a new account and release it after that account's admin/guest pull settles. The asynchronous daily performance-valuation capture follows the same readiness boundary: it must not change protected `performanceValuations` after the cloud pull has captured its comparison baseline. Startup mutations are coalesced and the latest local valuation is captured after the account pull settles; any resulting cloud write remains subject to the existing startup-write suppression and revision checks. The Trades desk may hydrate its separate broker/cloud-history sidecar while the portfolio pull is in flight, but its cashflow fee-allocation pass must wait until that same workspace-sync boundary settles before committing changes to canonical positions, closed trades, or the transaction journal. This prevents desk startup reconciliation from changing the protected snapshot while the cloud pull is comparing revisions.

## 5. Deployment verification

The Cloudflare Worker deployment workflow remains restricted to `refs/heads/main`, runs typecheck, Worker/authentication tests, advisory full-dependency audit, blocking production-dependency audit and Wrangler dry-run, and now injects the candidate commit as `DEPLOYMENT_SHA`. After deployment it reads the public `GET /health` contract and requires `ok=true`, service identity `trading-proxy`, and the exact expected 40-character commit SHA. The health endpoint is read-only, unauthenticated, uncached, and returns no account, broker, or credential data. The check proves that the deployed Worker version answers at its configured workers.dev hostname; it does not prove broker credentials or upstream TradeNet availability.

## 6. Manual release verification gates

Automated mocks are necessary but not sufficient. Mark each gate **PASS**, **FAIL**, **BLOCKED**, or **NOT APPLICABLE**, with date, candidate SHA, environment, and evidence. Never mark a gate passed if only a mocked test ran.

The `npm run release:acceptance -- path/to/evidence.json` command validates that record. Set `RELEASE_CANDIDATE_SHA` to the exact 40-character commit SHA (or run inside a GitHub job with `GITHUB_SHA`). The schema is version 1 and requires top-level `candidateSha` to match exactly, top-level `environment: "production"`, and one entry for each required gate ID: `live-broker`, `live-market-depth`, `production-csp`, `account-switch`, and `account-deletion`. Every entry must have `status: "PASS"`, a real `YYYY-MM-DD` date, a non-empty environment description, and an HTTPS evidence URL without embedded credentials. `FAIL`, `BLOCKED`, `NOT APPLICABLE`, missing data, duplicate/unknown gates, invalid dates, non-HTTPS links, and candidate mismatches all fail closed. The former environment-variable flags are not accepted as evidence.

Keep evidence links limited to access-controlled test reports, deployment verification, or sanitized browser artifacts. Do not put credentials, broker session identifiers, account numbers, portfolio balances, raw provider payloads, or other private financial data in the manifest or linked artifacts. A valid manifest validates the evidence record's structure and candidate binding; reviewers must still inspect that the cited evidence genuinely supports the recorded PASS.

### A. Authenticated TradeNet account refresh

- [ ] Run against an authorized real TradeNet session in a controlled environment.
- [ ] Verify the authenticated portfolio snapshot is loaded and normalized.
- [ ] Compare broker-reported USD balance and aggregate quantities with the app's displayed broker snapshot.
- [ ] Verify app-owned lots and cost basis are not silently rewritten by aggregate broker data.
- [ ] Verify incomplete/invalid snapshots and failed authentication retain last-known-good data and show stale/unavailable status.
- [ ] Verify the REST fallback and failure path where safe and available.
- [ ] Confirm logs and browser payloads do not expose credentials, account identifiers, raw broker payloads, or the TradeNet session ID.
- [ ] Record whether an additional SMS/verification challenge blocks the current read-only flow.

### B. Market Depth real-browser lifecycle

- [ ] Open Market Depth from an authorized admin margin-position card.
- [ ] Verify the requested ticker is bound to the live stream and displayed instrument.
- [ ] Verify live bid/ask rows are rendered from the actual authorized stream; never infer live behavior from fixtures.
- [ ] Verify empty/no-data and upstream error states are clearly distinguishable.
- [ ] Verify transient disconnect, reconnect, timeout, and modal close behavior.
- [ ] Verify closing the modal closes both browser and upstream sockets.
- [ ] Verify repeated open/close does not leak sockets or duplicate streams.
- [ ] Verify the browser never receives TradeNet credentials or SID and the stream remains read-only.

### C. Responsive and accessibility journey

- [ ] Run production browser journeys at 320, 360, 390, 768, 1024, and 1440 CSS pixels where relevant.
- [ ] Check horizontal overflow, clipping, table readability, modal sizing, and touch targets.
- [ ] Check that visible controls have accessible names.
- [ ] Check keyboard navigation, focus order, dialog focus trapping, Escape handling, and focus restoration.
- [ ] Check that background content is inert/hidden when a modal requires isolation.
- [ ] Check English and Russian copy for clipping, missing translations, and layout regressions.
- [ ] Check reduced-motion preferences and screen-reader semantics for modified components.

### D. Persistence, backup, and recovery

- [ ] Validate JSON import before replacement and confirm the user is shown a preview/confirmation.
- [ ] Verify malformed, unsupported, oversized, or partial backups do not mutate current state.
- [ ] Restore a valid backup and compare important positions, cash, closed history, and settings.
- [ ] Exercise cloud revision conflict and recover without blindly retrying stale writes.
- [ ] Verify reload/restart recovery preserves committed changes and does not duplicate them.
- [ ] Keep a known-good backup before destructive migration or reset tests.

### E. Release and rollback

- [ ] Confirm all required exact-candidate CI checks passed.
- [ ] Review dependency audit results; document accepted exceptions and remediation issues.
- [ ] Review changed files for secrets, raw financial data, and unintended schema changes.
- [ ] Confirm any Worker/server-only change follows the repository's direct-to-`main` deployment lane.
- [ ] Confirm the deployment artifact is from the intended commit and environment.
- [ ] Keep the prior known-good deployment and backup/recovery procedure available.
- [ ] Record a rollback decision/owner and verify the application remains usable if an external provider is unavailable.

## 7. PR checklist

Use the repository PR template to record:
- workstream and related issue;
- files/areas changed;
- financial/persistence/schema impact;
- test commands and results;
- exact candidate SHA;
- English/Russian localization and accessibility impact;
- browser and manual checks;
- known limitations, skipped checks, and follow-up issues.

## 8. Completion status for PT-17

A defended manual baseline (10 or more samples per viewport) requires ten finite, non-negative auth-shell and first-contentful-paint measurements for both desktop and mobile. The default workflow dispatch enables this completeness check; routine three-sample CI remains informational. No p95 performance budget is assumed before the first ten-run baseline has been reviewed. After the observed variance is reviewed and a threshold is explicitly approved, configure `PERFORMANCE_MAX_AUTH_SHELL_P95_MS` and/or `PERFORMANCE_MAX_FCP_P95_MS` to enforce those p95 budgets.

- [x] Define reliability indicators and a baseline-collection protocol without inventing SLO thresholds.
- [x] Add repeatable desktop/mobile unauthenticated-shell performance sampling with commit-attributed CI artifact output.
- [x] Run the primary validation workflow on pull requests and merged `dev`/ `main` commits.
- [x] Record exact candidate SHA, PR head/base, workflow URL, and individual check outcomes in the CI summary.
- [x] Run the production app-shell and Operations Browser Journey checks using the same production build artifact; retain deterministic mock limitations.
- [x] Document privacy-safe telemetry dimensions and prohibited portfolio/user fields.
- [x] Document authenticated TradeNet, real Market Depth, responsive/accessibility, recovery, and deployment release gates.
- [x] Add an authenticated synthetic-portfolio browser benchmark using the application's bootstrap flow and local-only Quick Buy paper-trade seed; CI records three cold samples each at desktop and mobile with mocked Worker/broker responses. This does not certify live broker behavior.
- [ ] Collect the first 10-run baseline set and review variance before setting thresholds. This PR leaves this limitation explicit.
- [ ] Collect the first 10-run baseline set and review variance before setting thresholds.
- [ ] Implement production telemetry only after the PT-16 privacy/security review and event-sink decision.
- [ ] Complete authenticated TradeNet and live Market Depth manual validation; this cannot be certified by mocked CI.
## 9. CI security and pipeline hardening — 2026-11-15

### PR validation layout

`Pull Request CI` is the single PR entry point. The `Static validation and unit tests` and `Production build and artifact` jobs run independently. The production build is uploaded once and reused by the `Production browser smoke and performance` job and the reusable `Operations Browser Journey` workflow. This removes repeated typecheck, Vitest, dead-code, dependency-audit, and production-build execution from the Operations workflow while retaining its independent account/Settings/guest browser journey.

The Operations Browser Journey remains manually runnable. A manual run builds the production site itself; a run invoked by PR CI consumes the exact build artifact from that workflow run. Both browser journeys remain deterministic and mocked; neither is evidence of live broker connectivity.

### Security and supply-chain checks

`Security & Workflow Validation` runs on pull requests, pushes to `dev` and `main`, manual dispatch, and a weekly schedule. A lightweight change detector runs CodeQL for source/test-code changes and actionlint/zizmor for workflow or CI-infrastructure changes. Gitleaks scans the full PR commit range and the new commits on branch pushes regardless of file category; its output remains redacted and blocking. The versioned `.gitleaks.toml` uses the embedded default rules and contains one narrowly scoped exception for a synthetic AWS credential marker in two historical tenant-key test commits (exact commit IDs, file path, and matching line); the current test fixture uses an explicitly non-secret placeholder. This avoids treating that historical mock as a credential without suppressing other keys or files. The scheduled/manual full-history audit uses the same config and remains advisory so other previously committed legacy matches remain visible without blocking unrelated PRs. Manual and scheduled runs execute workflow lint/security analysis and CodeQL; only PR and push events run the blocking new-commit Gitleaks scan. The deployment gate therefore requires the exact-SHA push run, not a manual dispatch. Dependabot continues weekly grouped updates for npm production/development dependencies and GitHub Actions.

All third-party Actions referenced by the PR, security, operations, and Pages workflows are pinned to immutable commit SHAs. The Cloudflare Wrangler action was already SHA-pinned and remains so. Dependabot monitors the pinned Actions for updates.

### Deployment validation

The Pages workflow now runs the production browser smoke against the exact build before uploading the Pages artifact. The Worker deployment remains restricted to `main` and now adds TypeScript validation, focused Worker/authentication tests, and both full and production dependency audits before deploying the pinned Wrangler action.

### Required checks and repository settings

Configure branch protection for `dev` (and `main`, if direct PRs are permitted) to require the PR validation jobs and security jobs. Expected PR checks are `Static validation and unit tests`, `Production build and artifact`, `Production browser smoke and performance`, `Operations Browser Journey / Account, Settings and guest browser journey`, `Workflow lint and security analysis`, `New-commit secret scan`, and `CodeQL JavaScript and TypeScript`. The scheduled/manual `Full-history secret audit (advisory)` is intentionally not a required PR check. GitHub branch-protection settings are repository configuration and cannot be set by committed workflow files.

### Historical Gitleaks baseline review

The first full-history scan reported nine historic matches. Source inspection found seven matches on legacy Finnhub credential-field/variable references in `app.js` and two matches on synthetic idempotency-key test strings in `src/store/portfolioStore.test.ts`; the cited source lines contained no hardcoded credential assignments. A later main-to-dev history merge also surfaced three AWS access-token rule matches in two historical `tenant-key-service.test.js` commits. They were mock values in a unit-test response, not usable credentials; the current fixture uses a clearly labelled non-secret value. `.gitleaks.toml` allowlists only that exact marker on those two commit SHAs and that test file, with all three criteria required. No full commit, path, rule, or future credential pattern is suppressed. The blocking PR/push scan still checks newly introduced commits; other secrets remain merge-blocking.

### Coverage status

Vitest uses the version-matched V8 provider and uploads JSON/JSON-summary reports as a CI artifact. Coverage is scoped to selected financial-domain, portfolio-store, Worker and Durable Object modules rather than UI files or generated code. The measured aggregate baseline is 84.17% lines, 80.91% statements, 88.36% functions and 75.45% branches. Enforced floors are 80%, 80%, 85% and 70%, respectively. The detailed per-module baseline and measurement method are recorded in `docs/ci/coverage-baseline-2026-11-17.md`. Raise these floors only after reviewing the report and adding tests; do not lower them to mask a regression.

### Lint status

Oxlint is integrated into PR CI and `npm run ci:local`. The initial enforced policy deliberately covers a small set of correctness defects (duplicate object keys, unreachable code, constant binary expressions and unsafe `finally` control flow). Test files are excluded because the repository's existing Vitest patterns use conditional assertions and flexible mock signatures that are validated by Vitest and TypeScript instead. Expand the lint rules in small, reviewed increments; do not enable broad style/pedantic presets without first auditing their impact.


## 10. CI and configuration refinements — 2026-11-17

- `.nvmrc` is the shared Node.js 22 version source for GitHub Actions; `package.json` and the lockfile declare Node.js 22.x and npm 10.x as the supported runtime.
- The manual-only **Financial Integrity Regression** workflow remains available for focused diagnostics. Automatic PR/push validation runs the complete Vitest suite, including the transaction, financial-domain, persistence, backup/reconciliation, and Worker/authentication tests in that focused subset.
- Localization tests now validate that every Russian dictionary value is non-empty and that interpolation placeholders match the corresponding English key. Unknown dynamic copy continues to use the established fallback behavior.
- The weekly security workflow runs blocking full and production-only npm dependency audits on scheduled and manual runs. PR and Worker deploy jobs retain advisory visibility for the full audit while keeping the production-only audit blocking.
- Cloudflare Worker deployment rejects non-main refs, serializes production deployments without canceling an in-progress deployment, validates the Wrangler bundle with a dry run, and targets the `cloudflare-production` GitHub environment before deploying.

### Repository settings still required

Committed workflow files cannot configure GitHub branch rules or environment protection. In repository settings:

1. Add required status checks to the active `main` ruleset (including existing CI quality, build, browser, operations, workflow-security, secret-scan, and CodeQL checks).
2. Add a corresponding `dev` ruleset requiring pull requests and the appropriate CI/security checks. The Financial Integrity Regression workflow is path-filtered, so do not make it a globally required check unless it is changed to report a successful no-op for unrelated paths.
3. Configure `cloudflare-production` with the intended deployment branch restriction (`main`) and required reviewer(s); keep the Cloudflare API token and account ID in the protected secret scope used by the deployment.

At the time this section was written, a coverage provider, measured baseline and lint framework were deferred. Those items have since been implemented and verified as described in section 10 below.


## 11. Coverage, lint and repository protection follow-up — 2026-11-17

The CI baseline is now measured and enforced. GitHub rulesets and environment-review configuration remain repository-administration settings, not file-level workflow configuration. Importable ruleset payload examples are stored in `docs/ci/github-rulesets/`; review the exact check contexts in GitHub's ruleset editor before saving.

Production coverage is intentionally separated from test-file lint. Coverage thresholds use aggregate coverage across the explicit financial/store/Worker source set; individual module percentages are reported for prioritization, not yet independently gated. The weakest measured selected module is `src/store/portfolioSubscriptions.ts` at 46.66% lines, followed by `state-store.js` at 77.29% and `worker.js` at 78.92%. Improve those with focused tests rather than lowering the aggregate floors.

### Authenticated fixture integrity

The benchmark fixture is generated by `scripts/authenticated-portfolio-fixture.mjs` and tested in `scripts/authenticated-portfolio-fixture.test.mjs`. Its 100 active positions have two stable acquisition lots each; ten separate fully closed synthetic positions have linked buy/sale journal rows. All fixture observations are labelled synthetic/indicative. The fixture test must pass exact transaction-journal balance parity and complete lot/closed-history parity before the benchmark can use it. The browser artifact records the fixture counts and continues to set `liveBrokerVerification=false`.


## 12. Change-aware CI and duplicate-execution controls — 2026-11-24

The primary CI and security workflows classify the complete changed-file set before scheduling expensive jobs:

- Documentation-only changes retain the blocking new-commit secret scan but skip TypeScript/unit tests, application build, browser journeys, CodeQL, and workflow-specific analysis.
- Workflow-only or CI-infrastructure changes run the full quality/test suite and workflow security analysis; ordinary workflow-only edits skip the production app build and browser journeys. Changes to the primary `ci.yml` entry workflow also run the build and browser jobs to validate pipeline changes end-to-end.
- Application changes run the full quality suite, production build, both production browser journeys, and CodeQL when JavaScript/TypeScript source or tests change.
- Dependency manifest/runtime changes run quality, both dependency audits, production build, and browser journeys. CodeQL is reserved for source/test code.
- Workflow plus application/dependency changes run the union of the applicable gates.
- Unknown paths, missing/oversized changed-file lists, API failures, new-branch pushes, manual dispatch, scheduled runs, and other uncertain metadata default to the complete validation/security suite. No changed path is allowed to make an uncertain classification less strict.

The detector reads pull-request file names from the GitHub pull-request files API and push file names from the GitHub commit-comparison API for the exact before/after SHAs. It verifies the PR file count or push comparison commit count before accepting a selective classification; if the push comparison reaches the API's 300-file response cap, it defaults to full validation. The detector does not fetch portfolio data, run application code, or receive production credentials. Existing job names remain stable for branch-protection compatibility; skipped jobs are limited to change categories for which their work is not applicable.

### Change-detection regression coverage

The file-listing and push-comparison API handling is isolated in `scripts/ci-change-detection-core.mjs` so Vitest can exercise the same request and validation logic used by the Actions detector with an injected fetch implementation. The regression suite covers multi-page pull-request responses, truncated or malformed file lists, duplicate/blank filenames, missing PR and push metadata, API errors, incomplete push comparisons, commit-count mismatches, and the compare API's 300-file cap. Every uncertain result must set `forceFullValidation`; partial file lists are never used to justify skipping jobs.

The pure classifier tests separately cover documentation-only and mixed changes, dependency manifests, Worker/Durable Object-only changes, workflow-only changes, the primary `ci.yml` entry point, CI-infrastructure scripts, unknown paths and mixed known/unknown changes. Workflow and CI-infrastructure edits continue to run workflow security analysis; JavaScript/TypeScript CI tooling also runs CodeQL. The tests assert the full-validation fallback includes quality, browser, CodeQL and workflow-security jobs.


The complete Vitest suite remains the financial-integrity source of truth for automatic PR/push validation. The separate Financial Integrity Regression workflow is manual-only because its focused subset is already included in the full suite. Local CI now invokes `npm run test:coverage` once rather than running `npm test` and immediately repeating all tests with coverage. The production build job and local CI call the Vite build script directly after the same candidate has passed typecheck, avoiding a second TypeScript pass while retaining the independent quality/typecheck gate. The public `npm run build` command remains unchanged for normal local use.

This is scheduling optimization, not reduced coverage: the aggregate coverage floors remain lines 80%, statements 80%, functions 85%, and branches 70%; the full selected source set and browser tests remain unchanged for application/dependency changes; Gitleaks remains unconditional for PR/push commits; and exact-artifact, exact-commit Pages and Worker deployment gates are unchanged.

## 13. Defended performance and external acceptance

- `PERFORMANCE_REQUIRE_DEFENDED_BASELINE=1` requires ten samples for desktop and mobile.
- The local defended budgets are auth-shell p95 2,000 ms and first-contentful-paint p95 1,200 ms per viewport.
- The baseline artifact records the environment and remains informational unless the defended flag is enabled.
- `npm run release:acceptance` validates the candidate-bound production evidence manifest described in section 14; all five gates must be PASS and within the seven-day freshness window.
- The validator checks evidence metadata and URL safety, not the authenticity of linked production evidence. An authorized reviewer must inspect the underlying broker, Market Depth, CSP, account-switch and account-deletion evidence.


## 14. Mandatory candidate-bound production release acceptance

The **Production release acceptance** job in `.github/workflows/ci.yml` runs for promotion PR open, synchronize, reopen, and edit events. PR description edits rerun the full applicable CI in the same PR concurrency group, replacing an older run for that PR. The already-required **Static validation and unit tests** job waits for the acceptance result and fails closed if the gate does not pass; no prior green or failed result is reused for changed evidence. Ordinary PRs targeting `dev` do not require live production evidence.

The PR description must contain exactly one fenced `release-acceptance` JSON block. Its `candidateSha` must equal the immutable PR head SHA (`github.event.pull_request.head.sha`), not GitHub's synthetic merge-ref SHA. A head update therefore invalidates the old manifest and requires the evidence block to be updated. The primary CI job checks the block on PR open, synchronize, reopen, and description edit. The main ruleset already requires **Static validation and unit tests**; that job is coupled to the acceptance result so a missing or failed manifest cannot be merged merely because the standalone acceptance context has not yet been added to the live ruleset.

Required gate IDs are `live-broker`, `live-market-depth`, `production-csp`, `account-switch`, and `account-deletion`. Each must have status `PASS`, a valid UTC date-only value, the exact environment label `production`, and a credential-free HTTPS evidence URL. Labels such as `nonproduction` or `staging` are rejected. Evidence must be no more than seven calendar days old and cannot be future-dated. Missing, duplicate, unknown, malformed, stale, blocked, or candidate-mismatched entries fail closed. The CLI can still accept a local manifest file for manual diagnostics via `npm run release:acceptance -- path/to/manifest.json`.

Example PR description block (replace every placeholder with actual evidence and the exact PR head SHA):

```release-acceptance
{
  "schemaVersion": 1,
  "candidateSha": "<40-character PR head SHA>",
  "environment": "production",
  "gates": [
    { "id": "live-broker", "status": "PASS", "date": "YYYY-MM-DD", "environment": "production", "evidence": "https://example.com/evidence/live-broker" },
    { "id": "live-market-depth", "status": "PASS", "date": "YYYY-MM-DD", "environment": "production", "evidence": "https://example.com/evidence/market-depth" },
    { "id": "production-csp", "status": "PASS", "date": "YYYY-MM-DD", "environment": "production", "evidence": "https://example.com/evidence/csp" },
    { "id": "account-switch", "status": "PASS", "date": "YYYY-MM-DD", "environment": "production", "evidence": "https://example.com/evidence/account-switch" },
    { "id": "account-deletion", "status": "PASS", "date": "YYYY-MM-DD", "environment": "production", "evidence": "https://example.com/evidence/account-deletion" }
  ]
}
```

The validator checks manifest structure, candidate binding, evidence age, and HTTPS URL safety. It does **not** fetch the URLs or independently establish that the linked evidence is authentic; an authorized reviewer remains responsible for reviewing the actual production evidence. Do not put credentials, session tokens, account identifiers, or private financial data in the PR description or evidence URLs.

The main ruleset reference includes **Production release acceptance** as an additional explicit context. The live `main-protection` ruleset currently requires the existing **Static validation and unit tests** context; the workflow now makes that required job depend on production acceptance, providing fail-closed enforcement without a live ruleset write. An administrator may add the standalone acceptance context as defense-in-depth when convenient. The context is intentionally absent from the `dev` ruleset reference. The live ruleset's always-bypass actor remains an administrator-controlled exception.


## 15. Actionable CI failure diagnostics

The primary CI, reusable Operations Browser Journey, and Security & Workflow Validation workflows append a structured **CI failure diagnostics** section when a job fails or is cancelled. The report identifies the workflow, job, candidate SHA, event/ref, exact Actions run, the observed outcome for each validation stage, and the category-specific next investigation step. It distinguishes failed/cancelled stages from skipped or not-run stages; omitted or skipped validation is never described as a pass.

Where the job produces a report, the summary links directly to that run's artifact URL. Coverage, production-build, before/after UX review, browser-performance, authenticated synthetic-portfolio performance, and Pages deployment artifacts retain their existing retention periods. Browser failure diagnostics use a separate seven-day artifact containing a full-page screenshot, a Playwright trace, and bounded failure metadata. Diagnostics uploads are attempted with `if: always()`; missing diagnostics do not change the original test or validation result.

The production app-shell and Operations browser smoke scripts start Playwright tracing before their journeys. On failure they best-effort capture the current page, stop tracing to an archive, and write a JSON report identifying the synthetic fixture and any capture errors. Capture failures are logged but never replace the original thrown assertion/error. Preview failures before browser creation still produce a failure report that explains why screenshot/trace evidence is unavailable.

These browser journeys use deterministic synthetic accounts, passwords, portfolio fixtures, and mocked Worker/broker responses. The artifact is debugging evidence for the mock-based test only; it is not live broker, live account, or production-financial evidence. Review the trace and screenshot before sharing them outside the repository's trusted CI audience because they can show the synthetic UI, fixture data, and test interactions.

### Retry and failure classification

The summary separates deterministic test/build/coverage/security/release/deployment failures from infrastructure failures. A retry is appropriate only when the first-attempt logs establish a transient runner, network, package-registry, cache, browser-installation, or artifact-service failure. A deterministic assertion failure, coverage-floor breach, dependency/security finding, stale or missing release evidence, exact-SHA mismatch, or deployment health/version mismatch must be fixed or independently resolved; it must not be rerun merely to obtain a green result. Preserve and inspect the original run even after an infrastructure retry succeeds.

The diagnostics script is reporting-only. It does not rerun jobs, relax check conditions, suppress scanner findings, alter financial calculations, or turn skipped stages into successful validation.

## Page-aware initial data loading and domain refresh

After the authenticated local workspace and existing cloud/guest snapshot are accepted, startup performs only the active page's initial quote pass. The broader resource request waits until the existing full workspace-ready gate settles. `pageDataLoadingCoordinator` maps active role/page/section to existing owners; request coalescing and freshness markers are scoped to the authenticated session generation. Scheduled and visibility refreshes follow the active page, while Settings Manual Sync retains the comprehensive role-specific sequence.

Combined refreshes portfolio quotes/checkpoints; Balance refreshes quotes and broker account data; Trades refreshes broker execution history and its separately revisioned Closed History/cashflow record; guest Balance/History refresh only the server-scoped guest projection and assigned quotes needed by Balance; Settings does not initiate background portfolio/broker/history fetches. Quote/checkpoint cadence follows the selected role interval; broker/history/guest projection freshness is independently 60 seconds. Failed requests do not advance freshness. Returning to a visible tab revalidates the active page. Navigation itself does not create an empty/new portfolio cloud record; scheduled/visibility checkpointing and existing durable-mutation/Manual-Sync owners remain responsible for writes. Last-known-good records remain available on all failures.

Section-level validation must cover the existing demand-driven owners: Performance history, Market Insights tabs, Settings user management, broker reconciliation, and Cash Activity. The hidden Trades desk must not keep broker execution/history subscriptions active or initiate its automatic history/cashflow reconciliation while another page is active. Financially coupled portfolio state remains atomic; no field-level financial merging or partial snapshot replacement is introduced.

Automated tests cover page/role/section requirement mapping, in-flight coalescing, independent freshness, failure retry, visibility revalidation, session-generation isolation, guest projection-before-quotes ordering, startup quote-only gating, and Manual Sync retaining its existing comprehensive behavior. Mock-based CI is not a physical two-device or live broker acceptance test.
