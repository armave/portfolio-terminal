# PT-16 — Browser security, CSP and XSS review

**Status:** Initial code-informed review with a partial CSP meta-policy rollout; not a penetration test or security certification.
**Tracking:** [#552 — CSP, XSS and browser credential exposure](https://github.com/armave/portfolio-terminal/issues/552), parent [#546 — PT-16 security lifecycle](https://github.com/armave/portfolio-terminal/issues/546).

## 1. Hosting and response-header boundary

The README identifies the hosted client as GitHub Pages. The Cloudflare Worker is a separate API origin. Worker CORS/origin handling does not set security headers on the GitHub Pages HTML document.

The current `index.html` contains viewport/theme metadata, an injected startup-critical inline style and a same-origin module entry, plus a partial CSP meta element. The Vite build injects the startup-critical CSS block into the HTML. The repository does not establish a custom static-host response-header configuration for GitHub Pages, so report-only CSP and directives unsupported by meta elements still require a hosting change.

Consequences:

- Do not assume Worker response headers protect the static app document.
- Do not copy a Cloudflare Pages `_headers` recipe into a GitHub Pages deployment and claim it is active.
- A CSP report-only response header requires a host capable of setting that response header. A CSP meta element is an enforcement mechanism, not a substitute for report-only rollout.
- A strict policy must account for the inline startup-critical style, Preact style attributes, same-origin lazy-loaded chunks, the Worker API, optional Gist sync and any direct provider connections actually used by the current build.

## 2. Content Security Policy design sequence

Before choosing a policy:

1. Enumerate script, style, font, image, connect, worker, frame and media destinations from the production artifact and source transport clients.
2. Confirm whether any direct provider connections remain in the browser or whether they are routed through the Worker.
3. Identify inline scripts/styles and style attributes emitted by the application and build.
4. Record the exact production host and any supported custom deployment origin.
5. Choose an enforcement mechanism that is actually supported by that host.

Candidate policy principles (not yet an enforceable policy):

- Prefer `default-src 'self'` with narrowly enumerated resource directives.
- Avoid broad wildcard hosts and unrestricted `https:` source expressions.
- Keep `object-src 'none'` and `base-uri 'self'`. Enforce `frame-ancestors 'none'` only through a response header; CSP meta elements cannot enforce it.
- Do not add `unsafe-eval`.
- Do not weaken `script-src` or `style-src` globally merely to make a test green. Evaluate hashes/nonces or the smallest required inline-style exception against actual build output.
- Define `connect-src` from measured endpoints, not guessed provider names.
- Re-run browser journeys for authentication, portfolio sync, market data, Gemini, Gist and WebSocket-backed features after each policy change.

The active meta policy remains a bounded interim mitigation only. Do not enable a stricter response-header policy or claim complete CSP coverage until a host-compatible rollout, violation review and rollback method are demonstrated.

## 3. XSS and untrusted-content surfaces

| Surface | Current evidence | Required control/test |
|---|---|---|
| News headline/summary | `MarketNewsArticleDialog` renders article text as Preact text children, not injected HTML | Preserve direct text-child interpolation; A source-boundary regression locates the headline/body JSX regions and rejects raw-HTML DOM sinks. A browser-level active-origin XSS test remains separate |
| News article URL | Provider-supplied URL is used as an external anchor destination | Allow only absolute HTTP(S), reject executable/non-web schemes and credential-bearing URLs; retain `noopener noreferrer` |
| Stocktwits stream URL | Provider-supplied `streamUrl` was rendered directly as an external anchor | Validate through the existing absolute HTTP(S)-only URL boundary; suppress the link for unsafe/malformed destinations; retain `noopener noreferrer` |
| Imported backup data | JSON passes a validation/normalization boundary before the store commit | Test hostile strings and malformed structures remain data, never executable markup |
| Provider errors | Error messages can originate outside the application | Render bounded, escaped text; never treat error text as markup |
| AI/news prompt context | Provider text and article bodies are untrusted input | Keep it in an untrusted-content section; prompt-injection tests must not grant financial mutation authority |
| Dynamic links and media | External URLs are assembled from provider/client values in multiple features | Inventory every `href`, `src`, iframe, navigation and window-opening sink; apply URL scheme allowlists at the boundary |

A focused article-link implementation is tracked in [PR #564](https://github.com/armave/portfolio-terminal/pull/564). That change rejects non-HTTP(S) article URLs. It is a partial mitigation, not completion of the full XSS audit.

The Margin Intelligence source-card URL sink also uses the same HTTP(S)-only validator and safe external-link attributes in [PR #581](https://github.com/armave/portfolio-terminal/pull/581). The Stocktwits community-feed link now uses the same validated destination boundary and suppresses unsafe provider-supplied URLs in [PR #627](https://github.com/armave/portfolio-terminal/pull/627). These bounded fixes close those link paths only; they do not complete the broader active-origin credential or CSP review.

The follow-up regression suite in [the URL safety tests](../src/features/quotes/marketInsightsContent.test.ts) exercises absolute HTTP(S) acceptance and rejection of executable/non-web schemes, protocol-relative and malformed destinations, embedded credentials, non-string values, and overlong input. This protects the existing URL boundary; it does not replace the broader href/src/navigation sink audit or the CSP and account-lifecycle review.

The company-news dialog now has a focused source-boundary regression in [`MarketNewsArticleDialog.security.test.ts`](../src/components/MarketNewsArticleDialog.security.test.ts), delivered by [PR #629](https://github.com/armave/portfolio-terminal/pull/629). It passes hostile image/SVG/event-handler strings through Preact VNodes and asserts they remain string children, locates the labelled headline and article-body JSX regions to pin the component's direct text-child expressions, and rejects common raw HTML insertion APIs in that component. This is a source-structure regression, not a browser penetration test or proof against an actively compromised origin; the broader hostile-content browser journey and credential review remain open.

## 4. Browser credential exposure

Observed storage and deployment documentation identifies:

- Provider API keys in browser localStorage.
- Gemini key in sessionStorage.
- An optional encrypted Gist auxiliary provider-key file; the README says the Gemini key and GitHub PAT are not stored in the Gist payload.
- Gateway/session secret storage protected by a non-extractable IndexedDB device key where supported.
- TradeNet login credentials as Worker secrets and short-lived broker SID retained in Worker/DO memory.

Controls to verify:

- No credentials or session tokens in DOM text, query strings, fragments, analytics, console output or external link destinations.
- No sensitive request headers copied to error messages or browser-visible diagnostics.
- Logout, account switching, password changes and session revocation clear or invalidate account-scoped in-memory data and key grants.
- A non-extractable device key protects stored ciphertext but does not protect credentials while the trusted origin is actively compromised or executing malicious script.
- Provider-key removal and revocation instructions are available to the user; local clearing does not automatically revoke a key at its provider.

## 5. Security regression matrix

| Area | Required regression |
|---|---|
| XSS | Script tags, event-handler attributes, SVG payloads, malformed HTML and hostile Markdown render inert |
| URL schemes | `javascript:`, `data:`, `file:`, protocol-relative and malformed destinations are rejected where only web links are intended |
| Credentials | Secret values never appear in DOM, URL, console or captured network destination |
| CSP | Production artifact and all required app journeys work under the final policy without broad wildcard exceptions |
| Navigation | External links open with safe target/rel behavior and cannot execute an inline script |
| Account lifecycle | Logout and account switching do not expose the previous account's in-memory data or credentials |
| AI injection | Untrusted article/prompt instructions cannot change system policy or execute financial mutations |

### Hosting decision — retain GitHub Pages (2026-12-15)

The product decision is to keep Portfolio Terminal on GitHub Pages. This work does not authorize a hosting migration or a proxy/CDN in front of the Pages site. The current GitHub Actions Pages publication path remains the deployment owner.

GitHub Pages does not expose a repository-level mechanism for attaching arbitrary HTTP response headers to this published site; GitHub's Pages community response describes the in-document `<meta http-equiv="Content-Security-Policy">` policy as the native option ([discussion #54257](https://github.com/orgs/community/discussions/54257)). Do not add a `_headers` file or server configuration and claim it changes GitHub Pages responses.

The existing `index.html` meta CSP remains the available repository-controlled policy. This change adds `frame-src 'none'` because the production application has no iframe/embed creation surface. That directive prevents the application from loading framed content; it does **not** prevent another site from framing Portfolio Terminal.

A meta-delivered CSP cannot enforce `frame-ancestors`, `sandbox`, `report-uri`, or `Content-Security-Policy-Report-Only` ([CSP Level 3 meta-element rules](https://www.w3.org/TR/CSP3/#meta-element); [MDN `frame-ancestors`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors)). Those response-header-only protections remain unresolved on the selected host. Keep the limitation explicit; do not add ineffective meta directives or frame-busting JavaScript.

This hosting decision is **not** a security risk acceptance, CSP completion, or sign-off for the remaining credential, XSS, privacy, or data-lifecycle findings. Revisit response-header protections only through a separately approved proxy/host decision that preserves the GitHub-hosting requirement.

## 6. Open work and release gates

- Revalidate the direct Finnhub Insights origin and Worker HTTPS/WebSocket origins against the production artifact and browser network journeys whenever provider transports change.
- Keep response-header CSP, report-only CSP, and anti-framing enforcement recorded as unresolved GitHub Pages limitations; any proxy or host change requires separate approval.
- Decide the minimal inline-style strategy compatible with Vite's startup-critical CSS.
- Audit all external URL and HTML sinks beyond the news dialog.
- Complete the remaining credential inventory beyond the synthetic browser coverage; verify production hosting and real multi-device/session-revocation boundaries.
- Verify exact-head CI, production browser journeys and security scans.
- Obtain security review before enforcing CSP or changing hosting/deployment configuration.

**This review does not claim CSP is deployed, that all XSS sinks have been audited, or that browser credentials are protected from an active same-origin compromise.**


## 7. Bounded source-level security regression — 2026-11-20

The client test suite now enforces a source-level regression guard that rejects production-source use of raw HTML insertion APIs (`dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `srcdoc` and `document.write`). It also checks the reviewed navigation boundaries:

- `BoardExternalLinks` constructs URLs only from fixed Finviz, Stocktwits and TradingView hosts, URL-encodes the ticker, and uses `noopener noreferrer`.
- News article, Margin Intelligence source-card and Stocktwits stream links pass through the shared absolute HTTP(S)-only validator, which rejects embedded URL credentials; these external anchors use `noopener noreferrer`.
- Settings section links are same-document fragment navigation.

This is a source-level regression guard for the enumerated sinks, not a complete `href`/`src`/navigation inventory, browser penetration test or proof against active-origin compromise. Credential-exposure journeys, logout/account-switch isolation review and hostile imported/provider content browser coverage remain open.

### CSP and production headers — partial implementation

The hosted client is GitHub Pages and is published by the `actions/deploy-pages` workflow. The repository does not configure response headers for the static HTML origin, and the Worker is a separate API origin that cannot set headers on the Pages document.

The partial CSP meta policy restricts scripts to same-origin modules, styles to same-origin and Preact inline styles, worker content to same-origin, media and objects to none, the PWA manifest to same-origin, and form submissions to same-origin. Images and fonts permit same-origin resources plus data URLs. Its `connect-src` allowlist contains the application Worker HTTPS/WebSocket origins and `https://finnhub.io`, the direct Finnhub Insights API origin used by `src/features/quotes/finnhubInsights.ts`. Other broker and market-data requests use the Worker proxy. The source-level endpoint inventory is not a substitute for reviewing the built artifact and browser network journeys.

This is a partial mitigation, not a complete hosting-header rollout:

- `frame-ancestors 'none'` is intentionally absent from the meta policy because browsers do not enforce that directive from a meta element. It remains a required response-header directive.
- GitHub Pages cannot currently provide report-only CSP or enforcement response headers.
- The policy does not remove `style-src 'unsafe-inline'` until startup-critical CSS and runtime Preact style attributes are migrated or covered by a nonce/hash design.
- External URL navigation remains governed by source-boundary validators and safe anchor attributes.
- The production artifact and browser journeys must remain green under the policy before any future stricter revision.
- A response-header CSP, including `frame-ancestors`, requires an approved static-host header mechanism. GitHub Pages deployment settings remain the external blocker.

## 8. Component JSX anchor inventory — 2026-12-06

A source review of all 45 production TSX component files under `src/components` found JSX anchors in exactly six components:

- `BoardExternalLinks.tsx` — fixed Finviz, Stocktwits and TradingView destinations with an encoded ticker.
- `MarketNewsArticleDialog.tsx`, `MarginIntelligenceModal.tsx` and `MarketInsightsPanel.tsx` — provider-derived destinations pass through the shared absolute HTTP(S)-only validator and use `noopener noreferrer`.
- `SettingsDesk.tsx` — same-document `#settings-*` section navigation only.
- `SummaryMetricsGrid.tsx` — five same-document Margin workspace section links (Overview, Risk, Actions, Projections and Research).

`BrowserSecuritySurface.test.ts` now enumerates this set from the production component source tree. Adding a JSX anchor to another component fails the regression until the new destination is reviewed and the allowlist plus destination-specific assertions are updated. The existing checks continue to verify the current destinations and URL validator.

This closes the **component JSX anchor inventory** slice only. It does not establish a complete inventory of every `src`, media, CSS, script, browser-navigation or generated-bundle sink; nor does it replace a production-artifact review, authenticated browser journey, active-origin XSS test, credential-exposure review or account-switch isolation test. The CSP hosting/header gate remains open.

### Bounded Settings account-error redaction — 2026-12-12

Administrator Settings user-directory and account actions no longer copy raw Worker exception/response text into inline error notices. Load/create/update/delete-user, language-update, and guest-preview failures use fixed English/Russian-localized messages, while the original exception is passed only to the safe authentication diagnostic classifier. The string-valued guest-preview result is also treated as untrusted and replaced with the fixed notice. No role checks, server authorization, user-management request payloads, or guest-preview lifecycle semantics changed. Regression coverage guards against reintroducing `error.message` into this component and checks both locales.

### Bounded manual-sync exception redaction — 2026-12-12

The manual portfolio sync coordinator now emits a fixed, non-identifying status when an unexpected exception escapes its adapter boundary. It no longer forwards an exception message or arbitrary thrown value to the application activity log/console. Cloud-state pull, push, and revision-conflict paths also use fixed messages for user notifications and activity logs; raw Worker response bodies remain internal to error classification and never reach the browser console.

Regression tests inject credential-bearing sentinels through both unexpected adapter exceptions and cloud error responses, then verify that the activity log and toast messages contain only fixed diagnostics.

This closes one error-reporting path only. It does not complete the broader credential, browser-sink, account-lifecycle, CSP, or production logging review described above.
The dedicated revision-recovery path remains scoped to the Worker’s HTTP 409 conflict response. Other HTTP failures, including HTTP 412 precondition failures, retain the ordinary redacted error status and fixed notification rather than acquiring a new conflict latch. Regression coverage verifies credential-bearing response sentinels cannot reach browser-visible messages or activity logs.

### Bounded session/reset error redaction — 2026-12-12

Remote logout failures now use the fixed, localized “Could not sign out cleanly.” notice and a safe authentication diagnostic; local credentials are still cleared and persisted and the page still reloads in the existing `finally` sequence. Cloud closed-history reset failures continue to keep the successful local reset intact, show the existing fixed recovery notice, and log a fixed non-identifying activity message; the raw error is passed only to the safe diagnostic classifier.

Regression tests inject credential-bearing sentinel strings into both remote failure paths and assert those strings cannot reach toasts or activity logs. This is a bounded error-surface fix; the wider account-switch/browser credential isolation review and CSP hosting gate remain open.

### Bounded guest-assignment error redaction — 2026-12-12

Both administrator guest-lookup flows (closed-trade cash allocation and active-tranche assignment) now route remote lookup failures through the existing safe broker-data diagnostic adapter and show the fixed localized `Could not verify guest account.` notice. No assignment or persistence mutation occurs after a failed lookup. Credential-bearing sentinel tests cover both handlers. The serialized guest-publication error path already logs through the injected safe error adapter and a fixed activity message; its retry queue remains unchanged.


## 9. Hosting decision — retain GitHub Pages (2026-12-15)

The product decision is to keep Portfolio Navigator on GitHub Pages. This work does not authorize a hosting migration or a proxy/CDN in front of the Pages site. The current GitHub Actions Pages publication path remains the deployment owner.

GitHub Pages does not expose a repository-level mechanism for attaching arbitrary HTTP response headers to this published site. The existing `index.html` meta CSP remains the available repository-controlled policy. This change adds `frame-src 'none'` because the production application has no iframe/embed creation surface. That directive prevents the application from loading framed content; it does **not** prevent another site from framing Portfolio Navigator.

A meta-delivered CSP cannot enforce `frame-ancestors`, `sandbox`, `report-uri`, or `Content-Security-Policy-Report-Only`. Those response-header-only protections remain unresolved on the selected host. Keep the limitation explicit; do not add ineffective meta directives or frame-busting JavaScript.

This hosting decision is **not** a security risk acceptance, CSP completion, or sign-off for the remaining credential, XSS, privacy, or data-lifecycle findings. Revisit response-header protections only through a separately approved proxy/host decision that preserves the GitHub-hosting requirement.

## 10. Browser hostile-content, account-transition and logout regressions — 2026-12-18

The Operations Browser Journey injects deterministic synthetic provider responses containing script-like HTML, SVG and event-handler payloads, malformed markup, and `javascript:`, `data:` and protocol-relative article destinations. It verifies that provider-error content is replaced with the localized fixed company-news error; hostile article values remain Preact text; no executable elements or event-handler attributes are created; unsafe links are omitted; the safe HTTPS link retains `target="_blank"` and `rel="noopener noreferrer"`; and inspecting an article does not navigate or execute the synthetic marker.

The journey uses unique synthetic bootstrap, administrator-, guest- and preview-session tokens, administrator-password and guest-password values. It asserts that these values do not appear in browser-visible document text or attributes, external destinations, the page URL, or captured browser console diagnostics. The synthetic provider error deliberately echoes the administrator-password sentinel to exercise the untrusted-error path.

The account-switch sequence starts an authenticated administrator `GET /api/state`, holds its response, activates the existing read-only guest-preview session, and only then releases the old administrator response. The test checks that the guest workspace and guest-scoped local storage contain no administrator-only position sentinel, that the complete guest-scoped snapshot (including its persisted freshness metadata) is byte-for-byte unchanged across the late response, and that the guest does not initiate another administrator shared-state request. The logout sequence similarly holds an authenticated cloud read while local sign-out begins, releases the old response before the held logout endpoint returns, and injects HTTP 503 from the remote logout. It checks that the old callback cannot repopulate signed-out data, the owner-scoped snapshot remains unchanged, the device refresh preference is preserved, and the auth overlay remains signed out.

Runtime-level evidence in `src/services/portfolioSessionRuntime.test.ts` verifies immediate session-generation invalidation, permission revocation, pending-read cancellation, workspace clearing before the remote logout settles, safe local sign-out after remote failure, and suppression of stale logout cleanup after a newer authenticated generation. `src/services/cloudStateSyncRuntime.test.ts` lets an administrator cloud response complete after its session predicate becomes obsolete and verifies no snapshot commit, accepted revision or freshness callback occurs. `src/services/authTransportRuntime.test.ts` verifies that an older successful logout does not invalidate request caches after a different token has become active. `src/components/BrowserSecuritySurface.test.ts` guards the fixed company-news error presentation. The Operations browser evidence is implemented in `scripts/browser-smoke-operations.mjs` and runs through the `Operations Browser Journey` workflow's `Account, Settings and guest browser journey` job; the accompanying unit/source checks run through `Pull Request CI` → `Static validation and unit tests`.

These are deterministic automated regressions against synthetic fixtures, not a penetration test. They do not exercise live production credentials, live provider responses, or an active same-origin compromise. Remaining unverified boundaries include browser extensions and active-origin script compromise; runtime destinations assembled from non-literal fragments or resolved only after authenticated interaction; GitHub Pages response headers and CSP response-header-only directives (`frame-ancestors` and report-only policy); third-party log retention/access; and real multi-device/session-revocation behavior. This update does not claim penetration-test certification or complete CSP coverage.


## 11. Generated production artifact destination and sink audit — 2026-12-29

The production-build job now runs `scripts/browser-artifact-security-audit.mjs` after `node scripts/build.js` and before build provenance is written or the `dist/` directory is uploaded. The audit therefore inspects the generated HTML, JavaScript, CSS, SVG and web-manifest files that are passed on to the production browser smoke.

The reviewed external-origin and dynamic-sink inventory is maintained in `scripts/browser-artifact-security-allowlist.json`. The allowlist also records the Rolldown documentation URL embedded in bundler runtime diagnostics and the CRA-PWA help URL embedded in the generated service-worker informational message as source-reference literals only; neither is granted an API/resource or preconnect use. Each external origin has a documented reason and a constrained use category: the Cloudflare Worker HTTP/WebSocket transport and existing preconnect, Finnhub's direct insights endpoint, user-initiated Finviz/Stocktwits/TradingView research navigation, and Nasdaq Trader source attribution. An origin approved for navigation or source attribution is not approved for active resource loads, CSS imports or API connections.

The scanner treats only the standard `http://www.w3.org` namespace paths `/2000/svg`, `/1999/xhtml`, `/1999/xlink` and `/1998/Math/MathML` as inert markup identifiers; it does not allowlist the W3C host for network, navigation or resource use.

The scanner checks the existing CSP meta-policy without changing it, rejects response-header-only directives placed in meta CSP, and inventories generated navigation/resource URLs, CSS imports and `url()` references, manifest destinations, application-base-path escapes, unsafe URL schemes, embedded browsing elements, inline handlers/scripts and dynamic URL/navigation sink categories. New origins, CSP directives or dynamic sink categories fail closed until a reviewer adds an explicit purpose and narrowly scoped use.

CI output is metadata-only: canonical origins, artifact-relative file paths, CSP directive names and dynamic sink counts. It omits URL paths and query strings, bundle source, tokens, credentials and portfolio data. The allowlist is a review record, not a runtime enforcement policy or replacement for CSP.

This is deterministic static analysis of the generated artifact, not a browser penetration test. It cannot resolve destinations assembled from non-literal fragments or created only after authenticated user interaction, and it does not verify live provider responses, browser extensions or active same-origin compromise. Runtime destination checks are maintained separately in the production browser journeys, which cover the currently identified dynamic research-link paths. This PR does not change external integrations, CSP, GitHub Pages hosting/headers, Worker authorization, account data, financial calculations or storage behavior.

## 12. Runtime verification of generated research destinations — 2026-12-29

The production browser smoke now selects the MSFT margin-ticker view in the built application and inspects the four rendered external-research anchors. It asserts the complete expected HTTPS destinations for Finviz, Stocktwits and both TradingView links, along with the new-tab target and both noopener and noreferrer rel tokens. This verifies destinations assembled from the selected portfolio ticker after the authenticated UI transition; it does not click through to or fetch third-party sites.

The Operations Browser Journey now tests the provider-derived Stocktwits stream destination after the user explicitly opts into the feed. Its synthetic Worker first returns https://stocktwits.com/symbol/AAPL; the journey verifies the rendered anchor and safe new-tab attributes. A subsequent manual refresh forces a new provider request whose synthetic response contains javascript:alert(1). The journey verifies that the resulting link is removed and the application page URL remains unchanged. The existing article-dialog journey continues to cover safe HTTPS, javascript:, data: and protocol-relative article destinations, hostile markup, and inert content rendering.

These are deterministic browser regressions against the exact generated build with synthetic Worker responses. They cover the known ticker research links and the Stocktwits stream URL boundary, not every possible runtime destination. They do not validate live provider output, user-controlled destinations from other features, browser extensions, or active same-origin script compromise. GitHub Pages response-header/CSP limitations, third-party log retention and real multi-device session revocation remain separate unresolved boundaries. This work does not claim penetration-test certification or complete browser-security coverage.

## 13. Production-source resource-loading sink guard — 2027-01-02

`BrowserSecuritySurface.test.ts` now scans production TypeScript/JavaScript sources and rejects embedded image, frame, media, object, embed or script elements, corresponding dynamically created elements, and direct `src`/`srcSet`/`poster` assignments. The current application has no such source-level resource-loading surface; the production document's same-origin module/style/manifest loads remain covered by the artifact audit and CSP checks.

This is a fail-closed regression guard for the reviewed source surface. It does not replace the generated-artifact scan or browser journeys, and it does not change the GitHub Pages response-header limitation or authorize new third-party resource loads.
