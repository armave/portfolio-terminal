// @ts-check

/** @typedef {import("../src/types/workerContracts").StateRouteDependencies} StateRouteDependencies */

/**
 * Dispatch shared legacy state/history and tenant-directory routes to the
 * canonical v1 PortfolioStateDO identity. The Worker never derives a DO id
 * from caller-controlled tenant or portfolio identifiers.
 *
 * @param {Request} request
 * @param {Env} env
 * @param {string} pathname
 * @param {string | null} action
 * @param {Record<string, string>} corsHeaders
 * @param {StateRouteDependencies} dependencies
 * @returns {Promise<Response | null>}
 */
export async function handleStateAndDirectoryRoute(request, env, pathname, action, corsHeaders, dependencies) {
  const { getPortfolioStateStub } = dependencies;
            const tenantDirectoryPath = pathname === "/api/tenants" || pathname.startsWith("/api/tenants/");
            if (tenantDirectoryPath || pathname === "/api/state" || pathname === "/api/history" || pathname === "/api/margin-digest" || pathname === "/api/margin-digest-migration" || pathname === "/api/guest-portfolio" || action === "state" || action === "history") {
                if (!env.PORTFOLIO_STATE_DO) {
                    return new Response(JSON.stringify({ error: "PORTFOLIO_STATE_DO binding is missing." }), {
                        status: 500,
                        headers: corsHeaders
                    });
                }
                // Tenant directory metadata remains in the authenticated identity/legacy DO.
                // Financial tenant data is not routed here; do not derive any DO ID from
                // untrusted tenant/workspace/portfolio identifiers.
                // The legacy portfolio remains on its fixed canonical identity.
                const stub = getPortfolioStateStub(env);
                if (!stub) {
                    return new Response(JSON.stringify({ error: "Portfolio state service is unavailable." }), {
                        status: 503,
                        headers: { ...corsHeaders, "Cache-Control": "no-store" }
                    });
                }
                const stateResponse = await stub.fetch(new Request(request.url, {
                    method: request.method,
                    headers: request.headers,
                    body: request.method === "POST" ? await request.text() : undefined
                }));
                // Durable Object responses preserve ETag/revision headers while the
                // public Worker applies the request's validated CORS policy.
                const stateHeaders = new Headers(stateResponse.headers);
                Object.entries(corsHeaders).forEach(([name, value]) => stateHeaders.set(name, value));
                // Authenticated portfolio snapshots and their ETags must never be served from a browser or intermediary cache.
                stateHeaders.set("Cache-Control", "no-store");
                return new Response(stateResponse.body, {
                    status: stateResponse.status,
                    statusText: stateResponse.statusText,
                    headers: stateHeaders
                });
            }


  return null;
}
