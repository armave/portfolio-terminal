// @ts-check

/**
 * Sign a bounded tenant authorization assertion for an internal Worker-to-DO request.
 * @param {string} secret
 * @param {{tenantId:string,workspaceId:string,portfolioId:string,action:string,method:string,userId:string,membershipVersion:number,directoryRevision:number}} context
 * @returns {Promise<{assertion:string,timestamp:number,nonce:string}|null>}
 */
export async function createTenantAuthorizationAssertion(secret, {
    tenantId, workspaceId, portfolioId, action, method, userId, membershipVersion, directoryRevision
}) {
    if (typeof secret !== "string" || secret.length < 32 ||
        !["GET", "PUT"].includes(method) || action !== (method === "PUT" ? "write" : "read") ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(userId || "") ||
        !Number.isSafeInteger(membershipVersion) || membershipVersion < 1 ||
        !Number.isSafeInteger(directoryRevision) || directoryRevision < 1) return null;
    const timestamp = Date.now();
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const canonical = [tenantId, workspaceId, portfolioId, action, method,
        userId, membershipVersion, directoryRevision, timestamp, nonce].join(":");
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
    const assertion = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return { assertion, timestamp, nonce };
}
