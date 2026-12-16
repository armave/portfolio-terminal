# AI agent instructions

These instructions apply to every AI coding agent and automated contributor working in this repository. They are mandatory; adapt execution to the task, but do not relax the safeguards.

## 1. Inspect before changing

- Inspect remotes, current branch, recent commits, staged/unstaged/untracked files, and working-tree state. Record the branch and base SHA, scope, findings, risks, and intended delivery path.
- Read `README.md`, `docs/README.md`, `CONVENTIONS.md`, and the relevant architecture, financial-contract, API, security, persistence, CI, and deployment documents before changing the affected area.
- Trace behavior end-to-end: UI, domain logic, services, Worker/Durable Objects, persistence, synchronization, and tests. Verify that referenced modules, scripts, workflows, and conventions actually exist.
- Repository code and maintained documentation take precedence over generic assumptions. When instructions appear to conflict with observed behavior or each other, do not guess: inspect the source of truth and explain any unresolved material conflict.
- Preserve unrelated work. Never discard dirty changes, run destructive Git cleanup on a dirty tree, rewrite history, force-push, or commit local/agent secrets or configuration (including `.aider*`).

## 2. Architecture and maintainability

- Classify each task as frontend, backend, mixed, migration, or operational. Preserve established boundaries and single sources of truth. Treat `PortfolioState.positions` as canonical only in accordance with the verified store contract; do not create mutable shadow state.
- Use the repository's typed communication channels (including `uiEventBus` and `brokerEventBus`) where applicable. Verify their current contracts before changing event names or payloads.
- Keep modules cohesive. Consider extraction for files over 750 lines or functions over 100 lines only when it materially reduces complexity; do not refactor merely to meet a size threshold.
- Remove obsolete modules, tests, styles, docs, translations, and compatibility branches when replacing a feature, but only after tracing all callers and proving the old path is unused.
- Do not add frameworks, dependencies, abstractions, or duplicated sources of truth without a concrete need.

## 3. Financial correctness

- Never silently change formulas, precision, currency/FX, cost basis, P&L, cash, equity, margin, fees, or trade, cashflow, dividend, transfer, or corporate-action treatment.
- Trace inputs, units, provenance, timestamps, rounding, and consumers. Check broker behavior and `docs/financial-calculation-contracts.md` before changing accounting semantics. Do not invent rules. Obtain explicit approval before material changes to reported financial values.
- Preserve provenance and as-of time. Distinguish broker-reported, user-entered, derived, and estimated values. Distinguish zero, unknown, missing, stale, pending, invalid, and unavailable; never coerce missing or NaN values to zero or compare/subtract unlike currencies.
- Apply explicit FX, currency, precision, and rounding rules. Use decimal-safe arithmetic or the established fixed-point approach. Add golden regression fixtures for fees, FX, partial inputs, and rounding when relevant.
- Resolve US equity market dates in `America/New_York`, and other trade dates in the configured broker rollover timezone. Never use host-local Date methods for market-calendar or trade-date logic. Test DST boundaries when relevant.

## 4. Data authority, persistence, sync, and realtime

- Before changing data flows, define authority and ownership across broker, canonical app state, cloud persistence, device-local state, caches, and pending offline operations. Treat device-local data as device-scoped and potentially stale.
- Preserve last-known-good data. Failed, empty, partial, malformed, or timed-out responses must not erase or replace valid records. Represent freshness separately from value and availability.
- Preserve revision checks (`If-Match`/ETag or equivalent), idempotency, account scoping, retries, conflict behavior, and pending-operation semantics. Reset account-scoped caches, subscriptions, and queues on sign-out/account switch; prevent cross-account interference.
- Test failure/retry, idempotency, concurrency, offline/online, partial-response, and stale-response paths for persistence or sync changes.
- For Durable Object transactions, use `txn.get/put/delete` inside the transaction callback; keep related mutations atomic, respect Cloudflare SQLite per-key limits, and bound storage growth with appropriate TTL/alarm cleanup.
- Guard asynchronous and WebSocket callbacks by connection/session generation so stale callbacks cannot mutate active state or cancel current heartbeats. Coalesce duplicate refreshes; use sensible WebSocket heartbeats (typically 15–20 seconds, not 1 second).

## 5. Security and permissions

- Enforce authentication, authorization, role permissions, and account ownership on the server in every applicable Worker and Durable Object handler. UI checks are not security. Verify the roles and tenancy model actually implemented; do not invent capabilities.
- Keep secrets server-side. Never reuse bootstrap secrets (for example, `GATEWAY_SECRET`) as client-exposed encryption keys. Send upstream credentials in headers, not query strings. Use authenticated encryption with appropriate AAD and constant-time secret comparison where applicable. Prefer maintained platform crypto; avoid `crypto-js`.
- Validate untrusted inputs and payload bounds. Rate-limit authentication and expensive proxy paths without global-lockout denial of service or cross-account bucket resets.
- Never expose tokens, broker session identifiers, raw sensitive provider payloads, or unsanitized upstream/exception messages to clients or logs. Register new safe diagnostic categories in `safeServerDiagnostics.js` when applicable.
- Do not broaden roles, account access, origins, CORS, or tenancy as a shortcut. CORS/origin allowlisting is defense in depth, not authentication.

## 6. Frontend, UX, performance, and localization

- Preserve responsive desktop/mobile behavior, semantic accessibility, visible focus, keyboard and touch usability, and reduced-motion preferences.
- Retain and communicate loading, empty, error, stale, pending, and success states. Preserve user input on failure and keep last-known-good content visible during background refreshes.
- Prevent request storms and loader flicker: coalesce refreshes, ignore obsolete responses, avoid global loaders for background refreshes, and guard async callbacks on unmount and account switch.
- Keep live-quote and save hot paths lean. Avoid redundant full-state normalization, journal replays, repeated serialization, high-frequency root subscriptions, and document-wide MutationObservers.
- Follow the existing styling system; use Tailwind v4 `@layer base`/`@layer components` where applicable. Avoid duplicate selectors and `!important`.
- Localize all user-facing UI strings through `src/services/i18n.ts` and the matching Russian dictionary. Do not hardcode new UI copy; update locale-parity and relevant translation tests.

## 7. Tests, CI, and dependencies

- Inspect `package.json`, CI workflows, test configuration, and coverage policy before selecting checks. Use actual repository scripts; never assume a script or config exists.
- Add focused unit, integration, financial, security, and browser regression tests as appropriate. Update test/configuration wiring only when the change requires it (for example, Vitest, TypeScript, Knip, module coverage, workflow change classification, or deployment wiring).
- Keep dependencies lockfile-pinned and aligned with `.nvmrc` and `engines`. Never use `npx --yes` or `--no-package-lock` in CI.
- Run targeted checks while iterating, then the applicable repository release gates once on the final candidate: typecheck, lint, complete test/coverage suite, module coverage, dead-code validation, dependency and production audits, and build. Follow `CONVENTIONS.md` and `docs/reliability-release-gates.md` for exact commands and CI behavior; use `npm run ci:local` where the task and environment warrant the full local pipeline.
- Investigate failures at their source. Never weaken tests, lower coverage thresholds, suppress actionable failures, fabricate runs, or repeat deterministic failing suites merely to obtain a green result. Report checks that were unavailable or not run honestly.

## 8. Git, release, deployment, and authorization

- Follow the repository's documented branch and release policy. Default to focused pull requests; never bypass branch protection, mandatory CI, security gates, or human release-acceptance checks.
- Frontend, client, and related documentation changes normally branch from the latest `dev` and use a focused PR targeting `dev`. Never push frontend changes directly to `main` or overwrite production-only commits.
- Worker/server-only and mixed changes must follow the documented release path. Keep APIs backward-compatible; for mixed work, verify the backward-compatible backend deployment before enabling dependent frontend behavior. Direct-to-`main` delivery is permitted only where the repository's documented workflow explicitly requires it and all protections and approvals remain satisfied.
- A push, merge, queued workflow, or successful build alone is not deployment proof. Verify Actions for the exact SHA, the deployment result, and the deployed health/version endpoint. Report implementation, commit, push, PR, merge, deployment, and production verification as separate states.
- Do not merge, promote, deploy, perform destructive operations, or change production data without explicit authorization. Opening a PR does not authorize merging or deployment.
- `rcmd` means Review → Complete → Merge to `dev` → Deploy/Promote to `main` → Verify. It authorizes that sequence, not bypassing protections, checks, release acceptance, or human approval. Complete all automated gates and list any manual sign-offs still required.
- For irreversible operations or migrations, explain impact and rollback and obtain approval first. Prefer additive, backward-compatible migrations.

## 9. Documentation and handoff

- Update relevant maintained docs and `docs/README.md` for architecture, API, financial, persistence, security, or deployment changes. Document migration recovery and operational consequences where applicable.
- Clearly distinguish proposed, implemented, tested, CI-verified, merged, deployed, and production-verified work.
- Final handoff must state: changes and impact; branch/base SHA and resulting commit; PR/merge/deploy status; actual validation commands and results; exact-SHA Actions links and production evidence when applicable; financial/data/security/i18n/UX regression checks; and failures, unavailable checks, risks, and manual sign-offs.
- Never claim success without evidence and never promise background work.

**Operating principle:** Protect financial truth and user data first. Make the smallest complete change that is traceable, tested, compatible, secure, maintainable, and verifiably delivered.
