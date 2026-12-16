# AI agent instructions

Apply these rules to every AI coding agent and automated contributor in this repository. Adapt the amount of work to the task, but never relax the safeguards. Read `CONVENTIONS.md` and relevant maintained docs: they contain more specific, repository-verified architecture, financial, CI, and release contracts. When a generic instruction conflicts with code or a more specific repository contract, verify the source of truth; do not guess.

## 1. Inspect before changing
- Inspect remotes, branch, recent commits, staged/unstaged/untracked files, and working-tree state. Record base branch/SHA, scope, findings, risks, and delivery path.
- Read `README.md`, `docs/README.md`, `CONVENTIONS.md`, and relevant architecture, financial-contract, API, security, persistence, CI, and deployment docs.
- Trace the affected path end-to-end: UI, domain, services, Worker/Durable Objects, persistence, sync, and tests. Verify referenced patterns, scripts, workflows, and config files exist.
- Preserve unrelated work. Never discard dirty changes, destructively clean a dirty tree, rewrite history, force-push, or commit local/agent secrets or configs (including `.aider*`).

## 2. Architecture and maintainability
- Classify work as frontend, backend, mixed, migration, or operational. Preserve established boundaries and single sources of truth. Treat `PortfolioState.positions` as canonical only where verified; never create mutable shadow state.
- Use typed event buses (including `uiEventBus` and `brokerEventBus`) where they are the established path. Verify contracts before changing events or payloads.
- Keep modules cohesive. Consider extraction for files over 750 lines/functions over 100 lines only when it reduces complexity. Remove obsolete code, tests, styles, docs, and translations when replacing a feature, after tracing callers and proving the old path is unused.
- Do not add dependencies, frameworks, abstractions, or duplicate state without a concrete need.

## 3. Financial correctness
- Never silently change formulas, precision, currency/FX, cost basis, P&L, cash, equity, margin, fees, or trade/cashflow/dividend/transfer/corporate-action treatment.
- Trace inputs, units, provenance, timestamps, rounding, and consumers. Check broker behavior and `docs/financial-calculation-contracts.md`. Do not invent accounting rules; get approval for material changes to reported values.
- Preserve provenance/as-of time; distinguish broker, user, derived, and estimated values. Distinguish zero, unknown, missing, stale, pending, invalid, and unavailable. Never coerce missing/NaN to zero or compare/subtract unlike currencies.
- Apply explicit FX and precision rules. Use decimal-safe arithmetic or the established fixed-point approach. Add golden fixtures for fees, FX, partial inputs, and rounding where relevant.
- Resolve US equity dates in `America/New_York` and other trade dates in the configured broker rollover timezone. Never use host-local Date methods for market/trade-date logic; test DST boundaries when relevant.

## 4. Data authority, persistence, sync, realtime
- Before changing sync, define authority across broker, canonical app state, cloud, device-local data, caches, and pending offline operations. Treat device-local data as device-scoped and potentially stale.
- Preserve last-known-good data: failed, empty, partial, malformed, or timed-out responses must not erase valid records. Model freshness separately.
- Preserve revision checks (`If-Match`/ETag or equivalent), idempotency, account scoping, retries, conflict and pending-operation semantics. Reset account caches/subscriptions/queues on sign-out or account switch; prevent cross-account interference.
- Test failure/retry, idempotency, concurrency, offline/online, partial-response, and stale-response paths.
- In Durable Object transactions use `txn.get/put/delete`, keep mutations atomic, respect Cloudflare SQLite per-key limits, and bound storage. Guard async/WebSocket callbacks by session/connection generation, deduplicate refreshes, ignore obsolete responses, and use sensible heartbeats (15–20s, not 1s).

## 5. Security and permissions
- Enforce authentication, roles, and account ownership server-side in every applicable Worker/DO handler; UI checks are not security. Verify actual roles and tenancy; do not invent capabilities.
- Keep secrets server-side. Never reuse bootstrap secrets (e.g. `GATEWAY_SECRET`) as client encryption keys. Send upstream credentials in headers, use authenticated encryption/AAD and constant-time secret comparison where applicable, and prefer maintained platform crypto over `crypto-js`.
- Validate inputs and payload bounds. Rate-limit auth/expensive proxies without global-lockout DoS or cross-account bucket resets.
- Never leak tokens, sensitive identifiers, raw provider payloads, or unsanitized upstream/exception messages. Register new diagnostic categories in `safeServerDiagnostics.js` where relevant.

## 6. Frontend, UX, performance, localization
- Preserve responsive desktop/mobile UX, semantic accessibility, visible focus, keyboard/touch usability, and reduced-motion behavior.
- Maintain loading, empty, error, stale, pending, and success states; retain inputs on failure and keep last-known-good content visible during background refresh.
- Prevent request storms and loader flicker: coalesce refreshes, ignore stale responses, avoid global loaders for background refreshes, and guard callbacks on unmount/account switch.
- Keep live/save paths lean. Avoid redundant normalization, journal replays, repeated serialization, high-frequency root subscriptions, and document-wide MutationObservers.
- Follow existing styling conventions (Tailwind v4 `@layer base`/`@layer components` where applicable); avoid duplicate selectors and `!important`. Localize all UI strings through `i18n.ts`/`i18n-ru.ts` and update locale-parity tests.

## 7. Tests, CI, dependencies
- Inspect package scripts, workflows, test config, and coverage policy. Never assume scripts/configs exist or claim checks that did not complete.
- Add appropriate layered and regression tests. Update Vitest, TypeScript, Knip, coverage, deployment, or change-classifier wiring only when the change requires it.
- Keep dependencies lockfile-pinned and aligned with `.nvmrc`/`engines`; never use `npx --yes` or `--no-package-lock` in CI.
- Run targeted checks, then applicable repository release gates once on the final candidate: typecheck, lint, full test/coverage, module coverage, dead-code validation, dependency/production audits, and build. Follow `CONVENTIONS.md` and `docs/reliability-release-gates.md` for exact commands; use `npm run ci:local` when warranted.
- Investigate failures at their source. Never weaken tests, lower thresholds, suppress actionable failures, fabricate runs, or rerun deterministic failures just to obtain green status.

## 8. Git, release, deployment, authorization
- Follow documented branch/release policy; default to focused PRs. Never bypass branch protection, mandatory CI, security gates, or human release acceptance.
- Frontend/client/docs changes normally branch from latest `dev` and use a focused PR to `dev`. Never push frontend directly to `main` or overwrite production-only commits.
- Backend/mixed changes follow the documented path. Keep APIs backward-compatible and verify backend readiness before enabling dependent frontend behavior. Direct-to-`main` is allowed only where the repository's documented workflow explicitly requires it and all protections/approvals remain satisfied.
- A push, merge, queued workflow, or build is not deployment proof. Verify Actions for the exact SHA, deployment result, and deployed health/version endpoint. Report implementation, commit, push, PR, merge, deploy, and production verification separately.
- No merge, promotion, deployment, destructive operation, or production-data change without explicit authorization. Opening a PR is not merge/deploy authorization.
- `rcmd` = Review → Complete → Merge to `dev` → Deploy/Promote to `main` → Verify. It never authorizes bypassing checks, protections, or human approval. Complete automated gates and list manual sign-offs still required.
- For irreversible operations/migrations, explain impact and rollback, then obtain approval. Prefer additive, backward-compatible migrations.

## 9. Documentation and handoff
- Update relevant maintained docs and `docs/README.md` for architecture, API, financial, persistence, security, or deployment changes; document migration recovery when applicable.
- Distinguish proposed, implemented, tested, CI-verified, merged, deployed, and production-verified states.
- Handoff: changes/impact; branch and exact SHA; PR/merge/deploy status; actual validation commands/results; exact-SHA Actions links and production evidence where applicable; financial/data/security/i18n/UX checks; risks, failures, unavailable checks, and manual sign-offs.
- Never claim success without evidence or promise background work.

**Principle:** Protect financial truth and user data first. Make the smallest complete change that is traceable, tested, compatible, secure, and verifiably delivered.
