// @ts-check

import { jsonError } from "./httpSecurity.js";

/** @typedef {{ isTenantPath: boolean, isTenantStateRoute: boolean, isAllowedTenantRoute: boolean, allowedMethods: string[] }} TenantRoutePolicy */
/** @typedef {import("../src/types/workerContracts").WorkerAccountRole} WorkerAccountRole */
/** @typedef {import("../src/types/workerContracts").FreedomRouteHandlers} FreedomRouteHandlers */
/** @typedef {{ fetch: (request: Request) => Promise<Response> }} AuthStub */

/** @typedef {{
 * authEdgeRateLimitedPaths: Set<string>,
 * enforceAuthEdgeRateLimit: (request: Request, env: Env, pathname: string, corsHeaders: Record<string, string>) => Promise<Response | null>,
 * getPortfolioStateStub: (env: Env) => AuthStub | null,
 * resolveAuthPrincipal: (authStub: AuthStub, request: Request) => Promise<{ id: string, role?: string } | null>,
 * enforceAccountRateLimit: (request: Request, env: Env, action: string, role: string, accountId: string, corsHeaders: Record<string, string>) => Promise<Response | null>,
 * constantTimeSecretEquals: (candidate: unknown, expected: string) => Promise<boolean>,
 * logServerDiagnostic: (level: string, event: string, error: unknown) => void
 * }} AuthRouteDependencies
 */

/** @typedef {{
 * corsHeaders: Record<string, string>,
 * incomingUrl: URL,
 * tenantRoutePolicy: TenantRoutePolicy
 * }} WorkerRequestContext
 */

/** @typedef {{
 * resolveCorsHeaders: (request: Request, env: Env) => Record<string, string> | null,
 * classifyTenantRoute: (pathname: string) => TenantRoutePolicy,
 * handleHealthRoute: (request: Request, env: Env, corsHeaders: Record<string, string>) => Response | null,
 * handleFreedomWebSocketUpgradeRoute: (request: Request, incomingUrl: URL, env: Env, corsHeaders: Record<string, string>) => Promise<Response | null>,
 * handleAuthRoute: (request: Request, env: Env, corsHeaders: Record<string, string>, dependencies: AuthRouteDependencies) => Promise<Response | null>,
 * authRouteDependencies: AuthRouteDependencies
 * }} WorkerRequestPreparationDependencies
 */

/** @typedef {{
 * getPortfolioStateStub: (env: Env) => AuthStub | null,
 * constantTimeSecretEquals: (candidate: unknown, expected: string) => Promise<boolean>,
 * validateTenantRoutePolicy: (policy: TenantRoutePolicy, method: string, corsHeaders: Record<string, string>) => Response | null,
 * validSymbolList: (symbol: string) => boolean,
 * enforceAccountRateLimit: (request: Request, env: Env, action: string, role: string, accountId: string, corsHeaders: Record<string, string>) => Promise<Response | null>,
 * handleFreedomStreamTicketRoute: (request: Request, env: Env, url: URL, action: string | null, accountRole: WorkerAccountRole, accountId: string, corsHeaders: Record<string, string>) => Promise<Response | null>
 * }} WorkerAuthorizationDependencies
 */

/** @typedef {WorkerRequestContext & {
 * url: URL,
 * action: string | null,
 * pathname: string,
 * symbol: string,
 * accountRole: WorkerAccountRole,
 * accountId: string
 * }} AuthorizedWorkerRequestContext
 */

/**
 * Resolve CORS/preflight and unauthenticated entry routes before authenticated dispatch.
 * @param {Request} request
 * @param {Env} env
 * @param {WorkerRequestPreparationDependencies} dependencies
 * @returns {Promise<WorkerRequestContext | Response>}
 */
export async function prepareWorkerRequest(request, env, dependencies) {
    const corsHeaders = dependencies.resolveCorsHeaders(request, env);
    if (!corsHeaders) {
        return jsonError("Origin is not allowed.", 403, {
            "Content-Type": "application/json",
            "Vary": "Origin"
        });
    }
    if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders });
    }

    const incomingUrl = new URL(request.url);
    const tenantRoutePolicy = dependencies.classifyTenantRoute(incomingUrl.pathname);
    const metadataHeadRead = request.method === "HEAD" &&
        (incomingUrl.pathname === "/api/state" || incomingUrl.pathname === "/api/history");
    if (request.method !== "GET" && request.method !== "POST" &&
        !(request.method === "PUT" && tenantRoutePolicy.isTenantStateRoute) && !metadataHeadRead) {
        return jsonError("Method not allowed.", 405, corsHeaders);
    }

    const healthResponse = dependencies.handleHealthRoute(request, env, corsHeaders);
    if (healthResponse) return healthResponse;

    // WebSocket clients use one-use tickets because browser constructors cannot set Authorization headers.
    const socketResponse = await dependencies.handleFreedomWebSocketUpgradeRoute(
        request, incomingUrl, env, corsHeaders
    );
    if (socketResponse) return socketResponse;

    const authResponse = await dependencies.handleAuthRoute(
        request, env, corsHeaders, dependencies.authRouteDependencies
    );
    if (authResponse) return authResponse;

    return { corsHeaders, incomingUrl, tenantRoutePolicy };
}

/**
 * Determine whether the legacy Gateway Secret bootstrap window is still open.
 * @param {Env} env
 * @param {boolean} credential
 * @param {WorkerAuthorizationDependencies} dependencies
 * @returns {Promise<boolean>}
 */
async function isLegacyBootstrapWindow(env, credential, dependencies) {
    if (!env.PORTFOLIO_STATE_DO || !credential) return false;
    const authStub = dependencies.getPortfolioStateStub(env);
    if (!authStub) throw new Error("Portfolio state authentication service is unavailable.");
    const response = await authStub.fetch(new Request("https://auth.internal/api/auth/status"));
    const status = response.ok ? await response.json().catch(() => null) : null;
    return status?.setupRequired === true;
}

/**
 * Read the authenticated principal from the account store when it is configured.
 * @param {Env} env
 * @param {string} clientSecret
 * @param {WorkerAuthorizationDependencies} dependencies
 * @returns {Promise<{ accountRole: WorkerAccountRole, accountId: string } | null>}
 */
async function readAuthenticatedAccount(env, clientSecret, dependencies) {
    if (!env.PORTFOLIO_STATE_DO || !clientSecret) return null;
    const authStub = dependencies.getPortfolioStateStub(env);
    if (!authStub) throw new Error("Portfolio state authentication service is unavailable.");
    const response = await authStub.fetch(new Request("https://auth.internal/api/auth/verify", {
        method: "POST",
        headers: { Authorization: "Bearer " + clientSecret, "Content-Type": "application/json" },
        body: "{}"
    }));
    if (!response.ok) return null;
    const principal = await response.json().catch(() => null);
    const accountRole = principal?.user?.role;
    const accountId = principal?.user?.id;
    // A verified principal must still carry one of the supported account roles.
    // Treat unknown roles as unauthenticated rather than letting them bypass guest gates.
    if ((accountRole !== "admin" && accountRole !== "guest") ||
        typeof accountId !== "string" || accountId.length === 0) return null;
    return { accountRole, accountId };
}

/**
 * Authenticate the account and preserve the pre-first-admin bootstrap compatibility path.
 * @param {Request} request
 * @param {Env} env
 * @param {Record<string, string>} corsHeaders
 * @param {WorkerAuthorizationDependencies} dependencies
 * @returns {Promise<{ accountRole: WorkerAccountRole, accountId: string, gatewayAdmin: boolean } | Response>}
 */
async function resolveWorkerAccount(request, env, corsHeaders, dependencies) {
    const authHeader = request.headers.get("Authorization") || "";
    const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
    const clientSecret = request.headers.get("X-App-Auth") || bearerToken;
    const isBootstrapCredential = Boolean(
        env.GATEWAY_SECRET && await dependencies.constantTimeSecretEquals(clientSecret, env.GATEWAY_SECRET)
    );
    const legacyBootstrapAccess = await isLegacyBootstrapWindow(env, isBootstrapCredential, dependencies);
    const principal = await readAuthenticatedAccount(env, clientSecret, dependencies);
    // Bootstrap remains valid for installations without account storage, or before the first admin exists.
    const gatewayAdmin = (!env.PORTFOLIO_STATE_DO && isBootstrapCredential) || legacyBootstrapAccess;
    const accountRole = principal?.accountRole || (gatewayAdmin ? "admin" : null);
    const accountId = principal?.accountId || (gatewayAdmin ? "legacy-admin" : "");
    if (!gatewayAdmin && !accountRole) return jsonError("Unauthorized gateway access.", 401, corsHeaders);
    if (!accountRole) return jsonError("Unauthorized gateway access.", 401, corsHeaders);
    return { accountRole, accountId, gatewayAdmin };
}

const EXPENSIVE_PROXY_ACTIONS = new Set([
    "gemini", "news", "stocktwits", "freedom-net-assets-report", "freedom-net-assets-history"
]);

const SUPPORTED_ACTIONS = new Set([
    "state", "history", "news", "gemini", "provider-quote", "provider-history", "market-events",
    "market-calendar", "stocktwits", "freedom-test", "freedom-positions", "freedom-net-assets-report",
    "freedom-net-assets-history", "freedom-trades", "freedom-quote", "freedom-news", "freedom-history",
    "freedom-cashflows", "freedom-orders", "freedom-orders-stream", "freedom-market-depth",
    "freedom-event-stream", "freedom-portfolio-snapshot", "freedom-quote-stream",
    "freedom-quote-stream-ticket", "freedom-account-stream-ticket", "freedom-market-depth-stream-ticket",
    "freedom-market-status", "freedom-fx-rates", "quote"
]);

const GET_ONLY_ACTIONS = new Set([
    "news", "provider-quote", "provider-history", "market-events", "market-calendar", "stocktwits",
    "freedom-test", "freedom-positions", "freedom-net-assets-report", "freedom-net-assets-history",
    "freedom-trades", "freedom-quote", "freedom-news", "freedom-history", "freedom-cashflows",
    "freedom-orders", "freedom-orders-stream", "freedom-market-depth", "freedom-event-stream",
    "freedom-portfolio-snapshot", "freedom-quote-stream", "freedom-quote-stream-ticket",
    "freedom-account-stream-ticket", "freedom-market-depth-stream-ticket", "freedom-market-status",
    "freedom-fx-rates", "quote"
]);

const GUEST_RESTRICTED_ACTIONS = new Set([
    "state", "history", "freedom-test", "freedom-positions", "freedom-net-assets-report",
    "freedom-net-assets-history", "freedom-trades", "freedom-orders", "freedom-cashflows",
    "freedom-orders-stream", "freedom-market-depth", "freedom-portfolio-snapshot",
    "freedom-account-stream-ticket", "freedom-market-depth-stream-ticket"
]);

/**
 * Preserve the guest exception for valid root-level Yahoo deep-data POST requests.
 * @param {Request} request
 * @param {string} pathname
 * @param {string | null} action
 * @param {string} symbol
 * @param {string} accountRole
 * @param {boolean} gatewayAdmin
 * @param {(symbol: string) => boolean} validSymbolList
 * @returns {boolean}
 */
function isGuestYahooDeepDataRead(request, pathname, action, symbol, accountRole, gatewayAdmin, validSymbolList) {
    return request.method === "POST" &&
        accountRole === "guest" && !gatewayAdmin && pathname === "/" &&
        action === null && Boolean(symbol) && validSymbolList(symbol);
}

/**
 * @param {Request} request
 * @param {string} pathname
 * @param {string | null} action
 * @param {string} symbol
 * @param {string} accountRole
 * @param {boolean} gatewayAdmin
 * @param {(symbol: string) => boolean} validSymbolList
 * @returns {boolean}
 */
function isGuestPostDenied(request, pathname, action, symbol, accountRole, gatewayAdmin, validSymbolList) {
    if (request.method !== "POST" || accountRole === "admin" || gatewayAdmin) return false;
    const tenantDirectoryRoute = pathname === "/api/tenants" || pathname.startsWith("/api/tenants/");
    const guestYahooDeepDataRead = isGuestYahooDeepDataRead(
        request, pathname, action, symbol, accountRole, gatewayAdmin, validSymbolList
    );
    return !tenantDirectoryRoute && !guestYahooDeepDataRead;
}

/**
 * @param {string} pathname
 * @param {string | null} action
 * @returns {boolean}
 */
function isGuestPrivateDataRequest(pathname, action) {
    const sharedDataPath = [
        "/api/state", "/api/history", "/api/margin-digest", "/api/margin-digest-migration"
    ].includes(pathname);
    const guestPublicMarketStream = action === "freedom-market-status" ||
        action === "freedom-quote-stream" || action === "freedom-quote-stream-ticket";
    const restrictedEventStream = action === "freedom-event-stream" && !guestPublicMarketStream;
    return sharedDataPath || GUEST_RESTRICTED_ACTIONS.has(action || "") || restrictedEventStream;
}

/**
 * Enforce guest write and private-data restrictions without consuming the request body.
 * @param {Request} request
 * @param {string} pathname
 * @param {string | null} action
 * @param {string} symbol
 * @param {string} accountRole
 * @param {boolean} gatewayAdmin
 * @param {Record<string, string>} corsHeaders
 * @param {(symbol: string) => boolean} validSymbolList
 * @returns {Response | null}
 */
function validateAccountRouteAccess(
    request, pathname, action, symbol, accountRole, gatewayAdmin, corsHeaders, validSymbolList
) {
    if (isGuestPostDenied(
        request, pathname, action, symbol, accountRole, gatewayAdmin, validSymbolList
    )) {
        return jsonError("Guest accounts have read-only access.", 403, corsHeaders);
    }
    if (accountRole === "guest" && isGuestPrivateDataRequest(pathname, action)) {
        return jsonError("This data is restricted to administrator accounts.", 403, corsHeaders);
    }
    return null;
}

/**
 * Validate the supported action, method, and symbol query contract.
 * @param {Request} request
 * @param {string} pathname
 * @param {string | null} action
 * @param {string} symbol
 * @param {Record<string, string>} corsHeaders
 * @param {(symbol: string) => boolean} validSymbolList
 * @returns {Response | null}
 */
function validateWorkerActionContract(request, pathname, action, symbol, corsHeaders, validSymbolList) {
    if (action && !SUPPORTED_ACTIONS.has(action)) {
        return jsonError("Unsupported action.", 400, corsHeaders);
    }
    if (GET_ONLY_ACTIONS.has(action || "") && request.method !== "GET") {
        return jsonError("This action only supports GET.", 405, corsHeaders);
    }
    if (action !== "gemini" && action !== "state" &&
        pathname !== "/api/state" && pathname !== "/api/history" &&
        symbol && !validSymbolList(symbol)) {
        return jsonError(
            "Invalid symbol list. Use up to 10 ticker symbols with letters, numbers, dots, carets, equals signs, or hyphens.",
            400,
            corsHeaders
        );
    }
    return null;
}

function getExpensiveProxyAction(pathname, action, symbol) {
    if (EXPENSIVE_PROXY_ACTIONS.has(action || "")) return action;
    return !action && pathname === "/" && symbol ? "quoteSummary" : null;
}

/**
 * Authorize the session, role, rate limit, action, method, and symbol before body handling.
 * @param {Request} request
 * @param {Env} env
 * @param {WorkerRequestContext} requestContext
 * @param {WorkerAuthorizationDependencies} dependencies
 * @returns {Promise<AuthorizedWorkerRequestContext | Response>}
 */
export async function authorizeWorkerRequest(request, env, requestContext, dependencies) {
    const account = await resolveWorkerAccount(request, env, requestContext.corsHeaders, dependencies);
    if (account instanceof Response) return account;

    const url = new URL(request.url);
    const action = url.searchParams.get("action");
    const pathname = url.pathname;
    const symbol = (url.searchParams.get("symbol") || url.searchParams.get("ticker") || "").toUpperCase();
    const corsHeaders = requestContext.corsHeaders;

    const tenantFailure = dependencies.validateTenantRoutePolicy(
        requestContext.tenantRoutePolicy, request.method, corsHeaders
    );
    if (tenantFailure) return tenantFailure;

    const accessFailure = validateAccountRouteAccess(
        request, pathname, action, symbol, account.accountRole, account.gatewayAdmin,
        corsHeaders, dependencies.validSymbolList
    );
    if (accessFailure) return accessFailure;

    const expensiveProxyAction = getExpensiveProxyAction(pathname, action, symbol);
    if (expensiveProxyAction) {
        const rateLimitResponse = await dependencies.enforceAccountRateLimit(
            request, env, expensiveProxyAction, account.accountRole, account.accountId, corsHeaders
        );
        if (rateLimitResponse) return rateLimitResponse;
    }

    const contractFailure = validateWorkerActionContract(
        request, pathname, action, symbol, corsHeaders, dependencies.validSymbolList
    );
    if (contractFailure) return contractFailure;

    const ticketResponse = await dependencies.handleFreedomStreamTicketRoute(
        request, env, url, action, account.accountRole, account.accountId, corsHeaders
    );
    if (ticketResponse) return ticketResponse;

    return {
        ...requestContext, url, action, pathname, symbol,
        accountRole: account.accountRole, accountId: account.accountId
    };
}

/**
 * Enforce Content-Length and the actual streamed-byte ceiling for POST requests.
 * @param {Request} request
 * @param {Record<string, string>} corsHeaders
 * @param {number} maxRequestBytes
 * @returns {Promise<Request | Response>}
 */
export async function readBoundedWorkerRequest(request, corsHeaders, maxRequestBytes) {
    const declaredLength = Number(request.headers.get("Content-Length") || 0);
    if (Number.isFinite(declaredLength) && declaredLength > maxRequestBytes) {
        return jsonError("Request body exceeds the 20 MB limit.", 413, corsHeaders);
    }
    if (request.method !== "POST") return request;
    if (request.headers.get("Content-Type")?.toLowerCase().includes("application/json") !== true) {
        return jsonError("POST requests must use application/json.", 415, corsHeaders);
    }

    const bodyReader = request.body?.getReader();
    if (!bodyReader) return request;
    let receivedBytes = 0;
    const chunks = [];
    try {
        while (true) {
            const { done, value } = await bodyReader.read();
            if (done) break;
            receivedBytes += value.byteLength;
            if (receivedBytes > maxRequestBytes) {
                await bodyReader.cancel("Request body exceeds the configured limit.");
                return jsonError("Request body exceeds the 20 MB limit.", 413, corsHeaders);
            }
            chunks.push(new Uint8Array(value));
        }
    } finally {
        bodyReader.releaseLock();
    }

    const boundedHeaders = new Headers(request.headers);
    boundedHeaders.delete("Content-Length");
    return new Request(request.url, {
        method: request.method,
        headers: boundedHeaders,
        body: new Blob(chunks)
    });
}

/** @typedef {{
 * freedomRouteHandlers: FreedomRouteHandlers,
 * handleTenantPortfolioStateRoute: (request: Request, env: Env, corsHeaders: Record<string, string>) => Promise<Response | null>,
 * handleStateAndDirectoryRoute: (request: Request, env: Env, pathname: string, action: string | null, corsHeaders: Record<string, string>) => Promise<Response | null>,
 * handleMarketProxyRoute: (request: Request, env: Env, url: URL, action: string | null, symbol: string, corsHeaders: Record<string, string>) => Promise<Response | null>,
 * handleMarketEventsRoute: (env: Env, url: URL, action: string | null, symbol: string, corsHeaders: Record<string, string>) => Promise<Response | null>,
 * handleYahooQuoteRoute: (url: URL, action: string | null, symbol: string, corsHeaders: Record<string, string>) => Promise<Response | null>,
 * handleYahooDeepResearchRoute: (symbol: string, corsHeaders: Record<string, string>) => Promise<Response>
 * }} AuthenticatedRouteDispatchDependencies
 */

/**
 * Dispatch the established route sequence; the first owning handler returns the response.
 * @param {Request} request
 * @param {Env} env
 * @param {AuthorizedWorkerRequestContext} context
 * @param {AuthenticatedRouteDispatchDependencies} dependencies
 * @returns {Promise<Response>}
 */
export async function dispatchAuthenticatedWorkerRequest(request, env, context, dependencies) {
    const freedomResponse = await dependencies.freedomRouteHandlers.handleFreedomRoute(
        request, env, context.incomingUrl, context.action, context.symbol,
        context.accountRole, context.accountId, context.corsHeaders
    );
    if (freedomResponse) return freedomResponse;

    const tenantResponse = await dependencies.handleTenantPortfolioStateRoute(request, env, context.corsHeaders);
    if (tenantResponse) return tenantResponse;

    const sharedStateResponse = await dependencies.handleStateAndDirectoryRoute(
        request, env, context.pathname, context.action, context.corsHeaders
    );
    if (sharedStateResponse) return sharedStateResponse;

    const marketProxyResponse = await dependencies.handleMarketProxyRoute(
        request, env, context.url, context.action, context.symbol, context.corsHeaders
    );
    if (marketProxyResponse) return marketProxyResponse;

    const marketEventsResponse = await dependencies.handleMarketEventsRoute(
        env, context.url, context.action, context.symbol, context.corsHeaders
    );
    if (marketEventsResponse) return marketEventsResponse;

    const yahooQuoteResponse = await dependencies.handleYahooQuoteRoute(
        context.url, context.action, context.symbol, context.corsHeaders
    );
    if (yahooQuoteResponse) return yahooQuoteResponse;

    return dependencies.handleYahooDeepResearchRoute(context.symbol, context.corsHeaders);
}
