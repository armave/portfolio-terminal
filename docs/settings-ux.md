# Settings information architecture and safety UX

## Scope

The Settings desk organizes preferences and administration without changing portfolio accounting, market-data adapters, broker synchronization, authentication policy, encrypted storage, or financial formulas. Existing server-side authorization remains authoritative; client-side visibility is presentation only.

## Information architecture

1. Account & Preferences — signed-in account identity and interface language.
2. Data & Synchronization — role-specific quote refresh preference, current cloud/assigned-data status, last confirmed synchronization time, and manual refresh.
3. Backup & Recovery — administrator-only JSON export/import and explicit cloud conflict recovery.
4. Access Management — administrator account and guest-projection management.
5. Portfolio Planning — application-side guardrails and new-position defaults.
6. Broker & Trading Model — financing/rollover, margin thresholds, and commission assumptions.
7. Diagnostics & Security — device health, app updates, and administrator-only advanced maintenance.
8. Methodology & Help — read-only explanations of calculations and data limitations.

The section navigation is sticky, grouped into Workspace, Portfolio, and Management & help on desktop/tablet, and uses a compact grouped section picker on mobile. Selecting a section scrolls smoothly to its heading, updates the URL fragment, and keeps the active section synchronized with scrolling. Reduced-motion preferences disable animated scrolling. Settings sections use consistent inner padding and sticky-navigation-aware anchor offsets.

## Quick Find

Quick Find searches section headings, field labels, summaries and explanatory text in the Settings sections currently rendered for the signed-in role. Each result pairs its section destination with the shortest matching visible label or explanatory snippet, so users can see why a result matched before jumping. It does not expose hidden administrator sections or input values, and it does not mutate settings. Selecting a result uses the existing section-navigation handler and anchor behavior. Search state and results reset when the signed-in account or role changes. Quick Find works alongside the grouped desktop navigation and mobile section picker; it does not replace either one.

## Access-management lifecycle ownership

The extracted `src/components/useSettingsUserManagement.ts` hook owns the administrator directory's UI state: user-list loading, create/update/delete and guest-preview actions, per-row drafts, and pagination. `SettingsDesk` remains the owner of the signed-in account identity and self-service language update. The hook uses the existing authenticated API methods and typed `auth:user-changed` / `auth:admin-preview-start` events; it does not define authorization or replace Worker/Durable Object checks.

The directory is requested only while the administrator user-management disclosure is expanded. Changing the signed-in account or role immediately hides rows from the prior identity, clears account-specific drafts, and invalidates outstanding list requests and mutation callbacks; unmounting also invalidates pending callbacks. Within one identity, failed list requests keep the last accepted list visible and surface sanitized localized feedback. Existing confirmation requirements for role changes and account deletion, as well as server-confirmed deletion/revocation result messaging, remain unchanged.

## Synchronization status semantics

- Cloud/assigned-data status and its last-confirmed timestamp are sourced from the existing cloud synchronization state store. A successful timestamp is retained across later failures.
- The quote interval selection controls market-quote refresh cadence and administrator workspace checkpoints; it is not a global timer for every source.
- Administrators: broker REST catch-up and history/cashflow refresh paths operate independently of the selected quote interval. Healthy TradeNet account streams deliver event-driven updates; REST account/execution/order snapshots remain fallback or recovery paths.
- Guests: assigned-stock quotes follow the selected interval; the server-scoped assigned holdings and LOTS projection refresh independently every 60 seconds.
- Manual-sync source rows report the outcome of the most recent manual request held in the current Settings component. They are not a live connectivity monitor and must not be interpreted as ongoing source health.

Keep the cadence text aligned with ROLE_SYNC_POLICY.md; update both this document and the policy only when scheduler behavior changes.

## Local persistence diagnostics

The Device Check panel in **Settings → Diagnostics & Maintenance** includes a collapsed **Local persistence & recovery** section. It reports only whether the active workspace's portfolio snapshot, last-known-good portfolio recovery record, closed-history snapshot, and closed-history recovery record are present, missing, unreadable, or not inspectable, plus the IndexedDB availability state. The Device Check panel is code-split and loads when Settings is opened; its local persistence inspection is fetched asynchronously, so it does not add the storage inspection module to the broker reconciliation UI chunk.

The diagnostic reads only the active account-scoped namespace and checks IndexedDB record keys without loading stored financial payloads. It does not write a probe, trigger recovery, repair or delete records, expose account identifiers, or upload results. A missing record is distinct from a storage inspection failure; first-use workspaces may legitimately have no saved snapshot or history. Record presence does not validate the financial schema, guarantee browser retention, or confirm a cloud copy. Device Check adds state-specific guidance when the browser reports offline or the local environment needs attention, but it remains read-only and directs the user to inspect the Cloud synchronization diagnostics and Local persistence & recovery details before choosing an existing recovery action.

## Recovery and destructive actions

- Routine synchronization and manual refresh remain in Data & Synchronization.
- Backup export/import, explicit cloud replacement, and conflict recovery appear in Backup & Recovery.
- Pulling the latest shared cloud snapshot remains available from Backup & Recovery and continues to require explicit confirmation in the application runtime. The recovery UI instructs administrators to export before replacement and does not claim to merge financial records.
- Reset is isolated in a collapsed Danger zone. The existing runtime confirmation and requireAdmin boundary remain in place. Reset clears local and cloud portfolio/history state, not broker-held TradeNet records.
- Do not create a second cloud-pull action for the same event or provide a client-only shortcut around authorization.

## Financial form draft ownership

The extracted `src/components/useSettingsFinancialForms.ts` hook owns the local editable drafts and dirty/cancel state for broker assumptions and app-side portfolio planning settings. Its persisted inputs remain the canonical `PortfolioStore.brokerAssumptions` and optional `PortfolioState.portfolioSettings` values. Incoming persisted-field changes continue to reinitialize their corresponding draft, preserving the existing Restore defaults behavior; Cancel restores the latest persisted values rather than a stale mount-time copy.

The hook also retains the stop-out-versus-maintenance custom-validity check used by the broker form. The section components still read and validate the submitted controls, convert them with the existing `settingsPresentation.ts` functions, and emit the same typed save/reset events. `app.ts` remains responsible for administrator authorization and store persistence. No financial formulas, numeric precision, broker assumptions, planning defaults, persisted keys, or save semantics are changed.

## Financial settings presentation

Portfolio planning guardrails are visually grouped separately from new-position defaults. Broker assumptions are grouped into financing/rollover, margin-risk thresholds, and trading commissions. Dirty drafts expose an explicit Cancel changes action that restores the latest persisted values; Save remains disabled when broker assumptions are unchanged. Existing input IDs, typed event payloads, normalization, validation, persistence scope, and saved-value semantics remain unchanged.

Copy must continue to distinguish application planning guardrails from broker-reported requirements. Existing position targets/classifications and accounting records remain authoritative.

## Validation expectations

- src/components/SettingsDesk.test.ts covers cadence wording, role-aware navigation, Quick Find match snippets, explicit draft cancellation, conflict recovery, unsaved user edits, and financial-settings grouping.
- src/ui/fluidWorkspaceStyles.test.ts covers responsive sticky navigation, status panels, and Settings layout styles.
- src/services/i18n.test.ts verifies the new English keys have Russian translations; the dictionary-wide parity test also checks non-empty values and interpolation placeholders.
- Browser validation should cover admin and guest Settings at desktop and mobile widths, sticky nav/anchor offsets, keyboard operation, manual sync partial failure, conflict recovery, role-change confirmation, backup import preview, and the existing reset confirmation.

No financial, broker, cloud-persistence, or Worker behavior is changed by this UX work.


## Manual refresh entry point

Manual Sync remains available in **Settings → Data & Synchronization** for administrators and guests. It invokes the existing role-scoped synchronization owner. The workspace header is reserved for market and cloud status; removing the duplicate header action does not change automatic refresh cadence, source boundaries, or the Settings diagnostics and recovery workflows.


## Device-local disclosure preferences

Backup & Recovery, Portfolio Planning settings, and the Danger zone are collapsed by default and can be expanded independently of the section anchor. The open/closed state of persistent user-facing disclosure panels is remembered in the active browser's local storage scope. This includes Settings forms and diagnostics, methodology sections, the Balance purchase-lots panel, Trades/Cash Activity filters, tenant-administration forms, and PWA installation instructions. The existing Performance History preference remains compatible.

These presentation preferences are not portfolio state: they are not included in encrypted cloud snapshots, JSON backups, broker settings, or financial records. They are device-local and isolated by the active browser storage scope. Transient popovers, record-specific evidence/description expanders, and edit forms with unsaved drafts remain session-local so a reload cannot reopen an empty or stale editor.
