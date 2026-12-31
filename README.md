# Portfolio Navigator

**Know your portfolio. Understand your risk. Navigate what comes next.**

Portfolio Navigator is an investment intelligence workspace for portfolio tracking, cash and margin visibility, broker-data reconciliation, market context, and scenario analysis. It brings app-owned records and read-only broker data together with transparent estimates and data-quality context.

It is **not** a broker connection, order-entry system, source of official account data, or investment advice. It does not place or route trades. Verify holdings, quotes, fees, margin requirements, and risk calculations with your broker before acting.

---

## Features

* **Margin Position Tracking:** Records purchase tranches, position quantities, entry averages, target prices, and partial or full sales.


* **Cash Cushion & Non-Margin Holdings:** Tracks cash balance and equity holdings separately from leveraged margin positions.

* **Cash Activity Ledger:** A read-only review of broker-reported deposits, withdrawals, income and costs alongside existing app journal evidence. Broker cashflow imports remain evidence-only; the ledger cannot add manual cash activity.


* **Broker Financial Engine:** Models daily margin interest compounding, rollover timings, trade commissions (flat, per-share, or value percentage), account equity, break-even targets, and stop-out risk.


* **Dynamic Projections:** Calculates projected End of Week (EOW) or Next Trading Day (NTD) timelines, carrying fees, and debt accruals.

* **Valuation Data Quality:** Flags incomplete or provisional account-equity and margin-risk estimates; expandable per-holding details show quote source and freshness. Administrator Net Assets history uses only TradeNet `getBrokerReport(account_at_end)` daily `report.account.net_assets` values; no app-derived or quote-reconstructed values are plotted, and the chart has no fallback. Scenario reports include matching quality warnings and provenance.


* **Closed Trade Audit:** Retains closed margin trade history with net realized gains, holding durations, and commission costs.


* **Multi-Provider Market Data:** Streams live prices, premarket indicators, and analyst targets via Finnhub, Twelve Data, Alpha Vantage, RapidAPI Yahoo Finance, and Stooq.

* **TradeNet WebSocket Account Refresh:** Live `q`, `portfolio`, and `orders` WebSocket streams provide quotes, USD balances/positions, and active orders, with REST fallbacks or history backfills where applicable. The `markets` event provides exchange-level status/schedule metadata, not security quote prices. Administrators can open a read-only, modal-scoped Market Depth stream from margin-position cards and Balance holdings, including during the scheduled overnight window. It requests TradeNet's `orderBook` feed, displays only validated depth returned to the account, groups rows by price, and closes the stream with the modal. Overnight availability remains instrument/session dependent; opening the modal is a probe, not a tradability guarantee.

* **Freedom Broker Account Reconciliation:** When the authenticated read-only Freedom TradeNet account API returns a valid snapshot, the app prioritizes the broker's USD balance, aggregate share quantities, and available broker-reported prices. App-owned trade lots and cost basis remain separate; quantity mismatches are surfaced instead of silently rewriting lots.


* **Account Roles & Cloud Sync:** Uses Worker-backed accounts with `admin` and `guest` roles, password-hashed credentials, role-specific session lifetimes, and server-enforced read-only guest access. Portfolio state remains encrypted before cloud synchronization.



All calculations, broker formulas, and valuations are estimates intended for tracking and planning purposes.

---

## Getting Started

### Hosted Application

Access the production build on [GitHub Pages](https://armave.github.io/portfolio-terminal/). The browser owns the active portfolio workspace; signed-in workspace state is encrypted before synchronization through the Cloudflare Worker and Durable Object. Broker preferences remain browser-side. Account session tokens are stored encrypted on the device using the browser's non-extractable IndexedDB key. Other provider API keys may be stored in browser storage, so use a trusted device and browser profile.

### Accounts and roles

On the first visit after this upgrade, create the initial administrator account using the configured Worker Gateway Secret. The one-time bootstrap credential also initializes the shared portfolio encryption key, which the Durable Object retains for authenticated accounts; subsequent sign-ins use the account name and password. Passwords must be 6–128 characters and are stored server-side as salted PBKDF2-SHA-256 hashes. Guest and administrator session tokens expire 30 days after issuance. Each account can have at most five active sessions; a new sign-in beyond that limit evicts the oldest session. Session tokens are stored hashed by the Durable Object. See the [account-session policy](docs/account-sessions.md). Logging out, changing a password, or deleting an account still revokes the relevant sessions.

Administrators can create, rename, change the role of, reset the password for, and delete accounts in **Settings → User management**. New accounts default to **guest**. All administrator accounts share the owner workspace across devices. Guest accounts are read-only views, not independent portfolios: each can read only its account-scoped, server-filtered, encrypted tranche projection and assignment history published by an administrator. Guests cannot read the owner's workspace, closed history, or workspace encryption key, and cannot write to their projection. A guest's local, offline edits do not update the cloud projection. At least one administrator must remain, and an administrator cannot delete their own signed-in account. Each account also has an **English (en)** or **Russian (ru)** interface language preference. New accounts default to English; administrators can set a user's language in User management, and every user can change their own language in Settings.

### Local Development

**Prerequisites:** Node.js 22.x and npm 10.x. The supported Node version is recorded in `.nvmrc` and enforced by CI.

```sh
# Clone repository
git clone https://github.com/armave/portfolio-terminal.git
cd portfolio-terminal

# Install dependencies
npm ci

# Start local dev server
npm run dev

```

Open the local development URL displayed by Vite (default: `http://localhost:5173/`).

For local Worker/Durable Object development, create an untracked `.dev.vars` file when running Wrangler. Set `ENVIRONMENT=development`, `ALLOW_LOCAL_DEV_ORIGINS=true`, and a local `TENANT_INTERNAL_AUTH_SECRET` with at least 32 characters. The secret must match between the Worker and `PortfolioStateDO`; it is also used by the tenant-state assertion flow. Configure the same value as the production Worker secret before deployment. The deployment workflow verifies only that the secret binding exists and never reads its value. Keep `.dev.vars` out of version control. Alternatively, explicitly allow the exact local origin in `ALLOWED_ORIGINS`. Production Wrangler configuration sets `ENVIRONMENT=production`; do not enable local-origin trust in production.


To compile a production build:

```sh
npm run build

```

---

## Standard Workflow

1. **Configure Broker Rules:** Open **Broker assumptions & quote symbols**. Configure your annual margin borrowing rate, day-count convention (360 vs. 365), daily rollover cutoff (Armenia Time), maintenance equity ratio, stop-out threshold, and commission minimums/rates.


2. **Review Account Balances & Holdings:** Review the broker-sourced account balance and tracked holdings. Admins can inspect broker cash movements and existing app journal history in the read-only **Trades → Cash Activity** view.


3. **Monitor Active Positions:** Use ticker tabs to inspect tranches, unrealized profit/loss, daily carry costs, and breakeven horizons.


4. **Automatic Portfolio Sync:** Each signed-in admin or guest has a mandatory 15s, 30s, or 60s quote cadence in Settings. When the authenticated q stream is unavailable, REST quote fallback follows that selected cadence; while q is healthy, REST catch-up remains bounded to once per 60 seconds. Initial and scheduled requests follow the active page: broker account data is loaded on relevant portfolio pages, Trades loads execution history and Closed History/cashflows on demand, and guest projections load only for the authenticated guest's pages. Unchanged resources reuse accepted local data until their own freshness window expires. The **Sync portfolio** action in Settings remains available for comprehensive role-scoped sync.

   Relatively static analyst research, company fundamentals, company news and market reference data use separate resource-specific freshness windows. See [the market-data refresh policy](docs/market-data-refresh-policy.md).


5. **Review Market Tools:** Use Compare Exits and Buy More to model hypothetical prices, fees, average entry, and margin exposure without changing portfolio state.


6. **Backup State:** Signed-in workspace state is encrypted before Worker/Durable Object cloud synchronization for cross-device continuity. Export a JSON snapshot periodically from Settings for an independent backup or recovery copy.



---


## Freedom Broker data priority

Freedom TradeNet account data is the preferred source for the broker-reported USD balance, aggregate account positions, and market prices included in the account snapshot when valid data is available. The app keeps its own trade lots, targets, commissions, and cost basis separate so a broker snapshot cannot silently rewrite local accounting. Broker aggregate quantities are reconciled against locally tracked margin quantities to derive cash holdings. If quantities do not reconcile, the app reports the discrepancy and preserves the affected local cash quantity rather than guessing.

If Freedom account data is unavailable or the Gateway Secret has not been configured, locally saved portfolio data remains available and the app surfaces a warning. A previously loaded broker snapshot is marked stale after a failed refresh; it must not be presented as a current broker balance. Quote freshness is marked unknown when the broker snapshot does not provide a verifiable market observation timestamp.

### TradeNet authenticated WebSocket active-orders snapshots

The Worker provides an administrator-only, read-only active-orders snapshot at `?action=freedom-orders-stream`. It uses Worker-only `FREEDOM_LOGIN` and `FREEDOM_PASSWORD` secrets, obtains and reuses a TradeNet SID in `BrokerStreamDO` memory for up to 13 days (TradeNet documents a 14-day session with `rememberMe=1`), opens the production WebSocket through Cloudflare, and subscribes to `orders`. The sanitized order list is returned to the app's existing active-order normalizer after both production-session events arrive. It is requested on the normal 60-second active-order refresh cadence; this is a request-driven snapshot, not a permanently open browser socket. The existing REST `freedom-orders` endpoint remains the fallback if the WebSocket snapshot fails. The Worker never returns account identifiers, credentials, arbitrary broker payload fields, or the SID; the diagnostic preview omits order IDs. The SID is not persisted, and the socket closes after the required events arrive or the eight-second observation window ends.

The Worker exposes a compact public US-equities market status through `?action=freedom-market-status` for both administrators and guests. It returns one canonical state only (preferring the combined FIX market, then falling back to Nasdaq and NYSE); it does not return the 37-market list or any private account data. The raw `?action=freedom-event-stream` schema diagnostic remains administrator-only.

The active account refresh now uses `?action=freedom-portfolio-snapshot` as its primary source for sanitized, loaded USD balances and positions from the authenticated `portfolio` event; REST `freedom-positions` (`getPositionJson`) is the automatic fallback. Both use the same portfolio normalizer. The admin Settings comparison remains available to reconcile the WebSocket and REST values with a 0.01 numeric tolerance without changing saved holdings or portfolio state.

The signed REST market-data endpoints continue to use `FREEDOM_PUBLIC_KEY` and `FREEDOM_PRIVATE_KEY`. `GATEWAY_SECRET` remains the Worker gateway/bootstrap secret. Market Depth is administrator-only and read-only; a single-use ticket binds each live modal stream to its ticker, and the browser never receives the TradeNet SID or credentials. TradeNet determines the available depth for the account; the relay applies a 1,000-level-per-side safety cap and the UI combines rows at identical prices. Closing the modal closes both the browser socket and its upstream TradeNet connection. No order placement is exposed.

If TradeNet requires an additional SMS or verification challenge during password login, the diagnostic login will fail safely; interactive challenge handling is not implemented.

## Market Data & API Keys

Provider keys are optional. Without API keys, the calculator, scenario engine, backup system, and manual tracking remain functional.

Keys are configured in Settings:

| Provider | Purpose | Fallback Order & Details |
| --- | --- | --- |
| **Finnhub**<br> | Primary live quotes, corporate news, analyst price targets

 | 1st in quote priority; primary source for analyst consensus

 |
| **Twelve Data**<br> | Secondary live quote feed

 | 2nd in quote priority

 |
| **Alpha Vantage**<br> | Market quotes, company overview, earnings, and target fallback

 | 3rd in quote priority; 2nd for analyst price targets

 |
| **Yahoo Finance (RapidAPI)**<br> | Premarket quotes and price target fallback (`apidojo-yahoo-finance-v1`)

 | Preferred premarket check; 4th in regular quotes; 3rd for analyst targets

 |
| **Stooq**<br> | End-of-day / delayed fallback quote source

 | 5th in quote priority

 |
| **Google Gemini**<br> | Natural language parsing and scenario simulations in the console

 | Kept in `sessionStorage`<br> |

### Key Storage & Cloud Sync

* Signed-in workspace state is synchronized across devices through the Cloudflare Worker and Durable Object. Workspace snapshots are encrypted before cloud storage; JSON export from Settings provides a separate portable backup.


* Market provider keys remain device-local in browser `localStorage`, while the Gemini key remains in `sessionStorage`. Provider keys are excluded from encrypted workspace synchronization and JSON backup exports. The legacy `PortfolioState.apiKeys` map is device-local: new encrypted portfolio snapshots and JSON backups exclude it, and older cloud records containing the field are ignored during same-workspace adoption.



---

## Architecture & Codebase

The app uses **Preact, TypeScript, Vite, Tailwind CSS, and Vitest**. The browser entry point `src/main.ts` is the composition root: it wires runtime capabilities from root `app.ts` through `src/PwaShell.tsx` into `src/App.tsx`. The UI layer does not import the root runtime directly. The Cloudflare Worker is deployed separately from `worker.js` and `state-store.js`.

```text
portfolio-terminal/
├── src/
│   ├── components/        # Preact presentation components
│   ├── domain/            # Portfolio math, calendars, quote normalization
│   ├── features/
│   │   ├── ai/            # Gemini client, intent handling, prompts
│   │   ├── quotes/        # Market insight and sentiment helpers
│   │   └── scenarios/     # Read-only scenario calculations and preferences
│   ├── services/          # Provider APIs, polling, persistence, backup
│   ├── store/             # Canonical portfolio state and mutations
│   ├── types/             # Shared portfolio and broker types
│   ├── ui/                # Board rendering and notifications
│   ├── utils/             # Formatting and relative-time helpers
│   ├── App.tsx            # Main Preact application
│   ├── PwaShell.tsx       # PWA shell and runtime dependency wiring
│   └── main.ts            # Browser composition entry point
├── app.ts                 # Runtime orchestration and event wiring
├── worker.js              # Cloudflare Worker API boundary
├── state-store.js         # Durable Object cloud-state storage
├── worker.test.js         # Worker and Durable Object tests
├── docs/                  # Architecture, audit, and provider notes
├── src/styles/            # Layered application styles
├── startup-critical.css   # Inlined first-paint styles
├── vite.config.ts         # Build, PWA, and CSS injection
└── package.json            # Validation and build scripts
```

Keep the financial domain independent of UI and network concerns. Treat `PortfolioState.positions` as canonical, and retain root-level runtime/Worker files until their call sites, deployment paths, and tests have been migrated deliberately.

## Project documentation

Maintained architecture, product, financial, security, broker-integration, and active workstream references are indexed in [docs/README.md](docs/README.md).

## Quality & Testing

The project uses **Vitest** for test execution and TypeScript for static type validation. Worker and Durable Object tests cover guest/admin data boundaries, guest projection ownership, session revocation, and optimistic concurrent-write conflicts.

```sh
# Run the complete Vitest suite once with V8 coverage (CI/final validation)
npm run test:coverage

# Run JavaScript/TypeScript correctness lint
npm run lint

# Verify TypeScript types without building
npm run typecheck

# Check for unused exports and dead code
npm run validate:dead-code

# Run full production build
npm run build

```

`npm test` runs the same complete Vitest suite without coverage; use it for quick iteration instead of `npm run test:coverage`, not in addition for the same candidate. `npm run test:financial` is an optional focused subset for financial, persistence, reconciliation, and Worker diagnostics while iterating. Those tests are already included in the full suite, so do not run the subset again after full-suite validation.

Pull requests are gated by exact-head automated CI and security checks, including static validation and unit tests, the production build, browser smoke/performance, the Operations browser journey, coverage thresholds, dependency audits, workflow/security validation, new-commit secret scanning, and CodeQL for applicable source changes. No user-supplied production-evidence manifest, PR-body JSON block, or manual QA sign-off is required. Mocked browser journeys do not certify live broker connectivity.

Deployment to GitHub Pages uses two final jobs in `.github/workflows/ci.yml` for pushes and manual runs on `main`. The staging job downloads and verifies the production build artifact from that exact CI run, checks its commit/run provenance, waits for successful security validation of the same `main` commit, and uploads the verified files as the standard `github-pages` artifact. A dependent deployment job publishes that artifact and checks that the site responds. It does not rebuild or substitute a different production artifact.

## Deployment origin and ownership model

The app supports multiple named accounts, but it does not provide a separate editable portfolio per account. Administrator accounts access the same owner workspace. Guest accounts receive only their own server-filtered projection and assignment history; they cannot retrieve the owner workspace, closed history, or its encryption key. This is a shared owner workspace with guest projections, not general tenant-isolated storage. The Gateway Secret is required for the initial administrator bootstrap and initializes the shared workspace-encryption key. Only authenticated administrators can retrieve that key over HTTPS. Keep administrator account access restricted.

The Worker restricts browser requests to `https://armave.github.io` and local Vite development origins by default. For a trusted custom deployment, configure the Cloudflare Worker variable `ALLOWED_ORIGINS` as a comma-separated list of exact origins (scheme and host, with port when applicable). The origin policy is defense in depth; each protected request also requires a valid account session.

## Gateway and cloud-sync safety notes

The Cloudflare Worker accepts account sessions for protected quote/news, Gemini, and cloud-state actions. The Gateway Secret is checked by the one-time initial admin bootstrap endpoint and initializes the shared portfolio encryption key, which the Durable Object retains across later Gateway Secret rotations. Only administrator sessions can retrieve that key or access the owner workspace and closed history. Guest sessions can read only their own published projection and cannot write to it. General Worker POST request bodies are bounded to 20 MB; `/api/auth/*` JSON request bodies have a separate 8 KB limit. Cloud-state payload writes are independently bounded to 20 MB by the Durable Object. Ticker batches are limited to 10 symbols, Gemini prompts to 12,000 characters, and Gemini model selection is allowlisted. Upstream requests have bounded timeouts. Cloud-state writes require an `If-Match` revision and a non-empty encrypted payload; stale writes return HTTP 409 rather than overwriting newer state. On a conflict, export local changes before pulling the latest shared state.

For recovery, keep a current JSON export in a trusted location before major changes. Import validates the file before replacing local state, shows a portfolio preview and confirmation, and rejects files over 20 MB; export and test-restore a backup periodically rather than relying on cloud sync as your only copy. Cloud sync is a separate copy and rejects stale writes; export local changes, pull the latest state, reconcile changes, and then sync rather than repeatedly retrying a conflicted write. The account session token is device-profile bound: clearing browser site data or losing the browser's IndexedDB key requires signing in again. The app cannot restore a lost session token from encrypted ciphertext alone.
