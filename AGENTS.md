# AI agent instructions

Mandatory for all AI agents. Read `CONVENTIONS.md` and relevant docs for project-specific contracts; verify conflicts against code/docs.

## 1. Inspect first
- Inspect remotes, branch, commits, staged/unstaged/untracked files, and record the base SHA.
- Read `README.md`, `docs/README.md`, `CONVENTIONS.md`, and relevant architecture, financial, API, security, persistence, CI, and deployment docs. Trace the affected path end-to-end (UI, domain, services, Worker/DO, persistence, sync, tests); verify scripts/patterns exist.
- Preserve unrelated work. Never discard dirty changes, destructively clean a dirty tree, rewrite history, force-push, or commit local/agent secrets/configs (including `.aider*`).

## 2. Architecture and maintainability
- Classify work as frontend, backend, mixed, migration, or operational. Preserve boundaries and single sources of truth. Treat `PortfolioState.positions` as canonical only where verified; never create mutable shadow state.
- Use established typed buses (including `uiEventBus` and `brokerEventBus`); verify contracts before changing payloads.
- Keep modules cohesive. Extract large files/functions only when complexity improves. Remove obsolete code/tests/styles/docs/translations only after tracing callers and confirming the old path is unused.

## 3. Financial correctness
- Never silently change formulas, precision, currency/FX, cost basis, P&L, cash, equity, margin, fees, or trade/cashflow/dividend/transfer/corporate-action treatment.
- Trace inputs, units, provenance, timestamps, rounding, and consumers. Check broker behavior and `docs/financial-calculation-contracts.md`. Do not invent accounting rules; obtain approval for material changes to reported values.
- Preserve as-of time and distinguish broker, user, derived, and estimated values. Distinguish zero, unknown, missing, stale, pending, invalid, and unavailable. Never coerce missing/NaN to zero or compare unlike currencies.
- Apply explicit FX/precision rules and decimal-safe or established fixed-point arithmetic.
- Resolve US equity dates in `America/New_York`, others in the configured broker rollover timezone. Never use host-local Date methods for market/trade-date logic; test DST boundaries where relevant.

## 4. Data authority, persistence, sync, realtime
- Before sync changes, define authority across broker, canonical app state, cloud, device-local data, caches, and pending offline operations. Local data is device-scoped and may be stale.
- Preserve last-known-good data: failed, empty, partial, malformed, or timed-out responses must not erase valid records. Model freshness separately.
- Preserve revision checks (`If-Match`/ETag), idempotency, account scope, retries, conflicts, and pending-operation semantics. Reset account caches/subscriptions/queues on sign-out/account switch; prevent cross-account interference.
- Test failure/retry, idempotency, concurrency, offline/online, partial-response, and stale-response paths. In DO transactions use `txn.get/put/delete`, keep mutations atomic, respect per-key limits, and bound storage. Guard async/WebSocket callbacks by generation, deduplicate refreshes, ignore obsolete responses, and use 15–20s heartbeats.

## 5. Security and permissions
- Enforce authentication, roles, and account ownership server-side in applicable Worker/DO handlers; UI checks are not security. Verify actual roles/tenancy; do not invent capabilities.
- Keep secrets server-side. Never reuse bootstrap secrets (e.g. `GATEWAY_SECRET`) as client encryption keys. Send upstream credentials in headers; use authenticated encryption/AAD and constant-time comparison where applicable. Prefer platform crypto; avoid `crypto-js`.
- Validate inputs/bounds and rate-limit auth/expensive proxies without global-lockout DoS or cross-account bucket resets. Never leak tokens, sensitive identifiers, raw provider payloads, or unsanitized errors; register relevant diagnostics in `safeServerDiagnostics.js`.

## 6. Frontend, UX, performance, localization
- Preserve responsive desktop/mobile UX, semantic accessibility, visible focus, keyboard/touch usability, and reduced-motion behavior.
- Maintain loading, empty, error, stale, pending, and success states; retain inputs on failure and keep last-known-good content visible during background refresh.
- Prevent request storms/loader flicker: coalesce refreshes, ignore stale responses, avoid global background loaders, and guard callbacks on unmount/account switch.
- Keep live/save paths lean; avoid redundant normalization, journal replays, repeated serialization, high-frequency root subscriptions, and document-wide MutationObservers. Follow established styles (Tailwind v4 layers where applicable).
- Localize UI strings through `i18n.ts`/`i18n-ru.ts`; update locale-parity tests. Avoid duplicate CSS selectors/`!important`.

## 7. Tests, CI, dependencies
- Inspect package scripts, workflows, test config, and coverage policy; never assume scripts exist or claim checks that did not complete.
- Add relevant regression tests. Update Vitest, TypeScript, Knip, coverage, deployment, or change-classifier wiring only when required.
- Keep dependencies lockfile-pinned and aligned with `.nvmrc`/`engines`; never use `npx --yes` or `--no-package-lock` in CI.
- Run targeted checks, then applicable release gates once on the final candidate: typecheck, lint, full test/coverage, module coverage, dead-code validation, dependency/production audits, build. Follow `CONVENTIONS.md`/`docs/reliability-release-gates.md` for exact commands; use `npm run ci:local` when warranted.
- Fix failures at source. Never weaken tests, lower thresholds, suppress actionable failures, fabricate runs, or rerun deterministic failures to obtain green status.

## 8. Git, release, deployment, authorization
- Follow documented branch/release policy; default to focused PRs. Never bypass branch protection, mandatory automated CI, or security gates. User-supplied manual QA evidence is not a PR or promotion requirement.
- Frontend/client/docs changes normally branch from latest `dev` and use a focused PR to `dev`. Never push frontend directly to `main` or overwrite production-only commits.
- Backend/mixed changes follow the documented path. Keep APIs backward-compatible and verify backend readiness before dependent frontend behavior. Direct-to-`main` only where documented, with protections/approvals satisfied.
- Push/merge/queued workflow/build is not deployment proof. Verify Actions for the exact SHA, deployment result, and deployed health/version endpoint. Report implementation, commit, push, PR, merge, deploy, and production verification separately.
- No merge, promotion, deployment, destructive operation, or production-data change without explicit authorization. Opening a PR is not merge/deploy authorization.
- `rcmd` = Review → Complete → Merge to `dev` → Deploy/Promote to `main` → Verify; it never bypasses checks or configured deployment protections. Complete automated gates and report production integrations that automated fixtures do not verify as limitations, not manual sign-off blockers.
- For irreversible operations/migrations, explain impact and rollback and obtain approval. Prefer additive, backward-compatible migrations.

## 9. Documentation and handoff
- Update relevant docs and `docs/README.md` for architecture, API, financial, persistence, security, or deployment changes; document migration recovery where applicable.
- Distinguish proposed, implemented, tested, CI-verified, merged, deployed, and production-verified states.
- Handoff: changes/impact; branch/exact SHA; PR/merge/deploy status; actual validation commands/results; exact-SHA Actions links and any verified deployment evidence; financial/data/security/i18n/UX checks; risks, failures, and unavailable checks.
- Never claim success without evidence or promise background work.

**Principle:** Protect financial truth and user data first. Make the smallest complete change that is traceable, tested, compatible, secure, and verifiably delivered.
