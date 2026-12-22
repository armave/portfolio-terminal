# Progressive Web App

## Implemented behavior

The production client uses `vite-plugin-pwa` and Workbox. The manifest uses the GitHub Pages base path `/portfolio-terminal/`, a stable application ID, standalone display mode, a 192px PNG icon and a 512px maskable SVG icon. The HTML document declares a 180px Apple touch icon and Apple standalone metadata. The manifest does not lock the application to portrait orientation.

The manifest also exposes four optional installed-app shortcuts: **Portfolio**, **Balance**, **History**, and **Settings**. Supported launchers may surface them from the installed app icon. Each shortcut opens an app-scoped `pt-shortcut` URL. The client keeps that intent pending until an authenticated account is available, then dispatches the existing typed portfolio-navigation event and removes only the shortcut parameter from the URL. **Portfolio** opens the administrator Margin overview or the guest Balance; **History** opens administrator Closed History or the guest's own Guest History. Balance and Settings are available to both supported roles. The existing navigation runtime validates the requested view against the current session role again, so a launcher URL does not bypass authentication or access controls. Browsers and launchers that do not support manifest shortcuts continue to open the normal app start URL.

The install event is captured during application module startup, before a Settings screen is opened. The native install prompt is invoked only after a user clicks Install. iPhone/iPad users receive Add to Home Screen instructions; the app does not attempt to show a Chromium prompt on iOS. The `appinstalled` event and standalone display-mode changes update the installed state.

The application-level connectivity banner distinguishes:
- **Offline:** the browser reports no available network.
- **Reconnecting:** the browser reports a network connection and the app is checking the unauthenticated `/api/auth/status` endpoint.
- **Service unavailable:** the application status endpoint did not respond successfully; the user can retry.

The reconnect check reads only the public application setup/status response. It does not request account data, portfolio snapshots, broker balances, orders, or quotes. A successful status response only confirms that the application status endpoint responded; cloud synchronization, broker connectivity, quote availability and quote freshness remain independent.

Device Check now reports whether the app-scoped Workbox precache contains the document, entry script and stylesheet. This is a static-shell check, not a promise that authentication or financial data is available offline.

Device Check also probes the public `/api/auth/status` endpoint and labels that result **Application API**. This confirms only that the Worker/auth-status path responded; it does not read a portfolio, authenticate the active session, or prove that the encrypted cloud-state record is available. **Cloud request** reports the most recent request outcome, while **Cloud portfolio** and **Portfolio sync** report the current portfolio synchronization result. These indicators are intentionally separate because a request failure can occur before a sync result is confirmed.

The expandable **Cloud synchronization diagnostics** section shows the latest eight cloud pull, write, and background-reconciliation outcomes. Entries use an allowlist of operation, outcome, reason, HTTP status, and revision numbers; raw error messages, URLs, account identifiers, credentials, encrypted payloads, and portfolio data are never retained. The small diagnostic history lives in the current tab's `sessionStorage` so it survives a page refresh but is discarded when that tab session ends. It is also cleared after a successful sign-in, account bootstrap, or sign-out so one account's sync metadata is not shown to another account on a shared device. It is best-effort troubleshooting metadata, not an audit log or a replacement for the encrypted cloud record.

## Offline and security boundary

Workbox precaches the static application shell and static assets only. No runtime caching rule is added for Worker API responses. The PWA must not cache authenticated state, guest projections, portfolio snapshots, cloud history, broker balances, active orders, quotes, session credentials or encryption keys.

Offline availability means that the cached application document and static assets can load. It does **not** mean that authentication or an authenticated owner/guest portfolio is available offline. The normal identity lookup and the existing `offline` storage namespace remain authoritative. A failed or unresolved authentication transition must not expose an earlier authenticated workspace. No service-worker change may bypass that isolation or hydrate an authenticated portfolio from an unauthenticated cache.

The reconnect banner is not a synchronization command. Existing role-specific refresh scheduling, cloud revision checks, last-known-good recovery and quote freshness rules remain unchanged. A successful `/api/auth/status` response is not evidence that market data is fresh or that a portfolio has synchronized.

## Service-worker updates and recovery

The app checks for a new service-worker version immediately after registration and then every 30 minutes while the page is visible. Returning to a visible tab triggers a catch-up check when at least 30 minutes have elapsed since the previous attempt. Settings → Diagnostics & Maintenance shows the latest update-check state and timestamp, and offers a safe Check now action.

Update detection stages a waiting worker. On a cold app launch, the critical startup overlay is mounted and gets a paint before the app calls `initApp()`. The app waits for the initial service-worker registration/update check for up to three seconds. If a worker is waiting, the page is visible and already controlled by the app's service worker, and a successful client probe confirms this is the only open Portfolio Navigator tab, the app requests activation and does not start authentication or workspace initialization on the old shell. The existing `controllerchange` handler reloads the page once; the new shell then performs normal startup.

The initial check is deliberately bounded. If there is no waiting worker, registration/checking fails, the check exceeds three seconds, the page is hidden/uncontrolled, another app tab is open, or the client probe fails, app startup continues on the current shell. A waiting update remains staged and the normal safe-update runtime retries it; another tab is never forcibly interrupted. A first-ever service-worker controller acquisition does not trigger an update reload.

The first registration update check remains part of initialization even when its network response is slower than the initial shell/workspace startup. An update discovered by that first check is marked for immediate safe activation once the startup overlay has been dismissed and the initial workspace sync has settled; it does not inherit the 30-second idle delay. Updates discovered by later periodic or manual checks retain the 30-second no-activity requirement. Pointer movement, pointer/touch/keyboard input, wheel/scroll, and form input/change events restart the idle window. While an update is waiting, the app rechecks safety conditions every 10 seconds. If another app tab is open, the update remains staged; when the other tabs close, the remaining visible tab applies it at the next safe check without requiring a manual refresh. A hidden tab retries when it becomes visible. The worker-client probe, client-count response, and activation must all succeed; missing, malformed, or timed-out responses fail closed and leave the update staged for another attempt. User activity during the asynchronous client probe cancels a later safe-update activation attempt. When a replacement worker takes control, the existing single controllerchange handler reloads the page once so it uses the new static shell.

An update-check failure after successful service-worker registration is shown as a check failure, not as proof that the app is out of date; the runtime retries on the next interval. If registration itself fails, Settings explains that reopening the app is required to retry registration. Check now performs another detection attempt only when a registration is available; it never forces activation by itself.

Startup cache repair removes only the app-scoped service worker and Workbox precache and preserves account data.

Do not switch back to unconditional autoUpdate activation or clear localStorage/IndexedDB as part of PWA repair.

## Validation

`npm run test:pwa` runs the production build through Vite preview with Playwright service workers enabled. It verifies the generated manifest, role-aware shortcut URLs and shortcut icons, the application icon URLs, the Apple touch icon, exact app scope, an active app-scoped service-worker registration, one Workbox precache containing the app document/entry-script/stylesheet, exclusion of API URLs from that precache, and a cold offline navigation that displays the offline status.

The existing unit suite separately tests install-event capture, user-initiated prompting, role-aware PWA shortcut routing, rejection before authentication, preservation of unrelated URL state, the bounded initial update-check wait, update activation before app initialization, single-tab and stale-worker checks, fallback when the check/probe/activation fails, the 30-second idle gate for later updates, user-activity cancellation during the single-tab probe, dialog/cloud-write blocking, fail-closed multi-tab client checks, visibility retries, the service-worker client-count message, iOS detection, reconnect verification, failed service checks, retry, and stale connectivity-probe races. Existing browser performance and Operations journeys remain isolated from service-worker caching to preserve reproducible measurements.

## Optional real-device verification (not a CI gate)

After exact-head GitHub Actions pass, verify on real devices:
- Android Chrome: install prompt, accepted install, standalone launch and relaunch.
- Android Chrome and desktop Chrome/Edge: launch while an update is waiting and verify the startup overlay remains visible while the initial check runs; with one app tab, the new shell activates and reloads before authentication/workspace startup. Confirm that a second app tab prevents activation and the existing shell starts without interruption; the waiting update applies after the other tab closes.
- Android Chrome and desktop Chrome/Edge: while the app is already running, detect a later update and verify it remains staged until the tab has been idle for 30 seconds.
- Multi-tab update safety: leave a second Portfolio Navigator tab open and verify that the update remains staged; close the second tab and verify that the remaining tab activates the update automatically at the next safe check.
- While an editable control, modal/dialog, or cloud write is active, verify the update remains staged; after the interaction ends and the tab is idle, verify automatic activation.
- Confirm hidden tabs do not activate an update and that a visible tab retries safely when foregrounded.
- iPhone/iPad Safari: Add to Home Screen guidance, touch icon, standalone launch and status-bar appearance.
- Offline restart: cached shell opens, authenticated data remains unavailable until identity is verified online.
- Reconnection: banner remains while the application status endpoint is unavailable and clears only after a successful status response.

The automated offline test uses a fresh browser profile and does not certify real authenticated cloud, broker, or market-data behavior.
