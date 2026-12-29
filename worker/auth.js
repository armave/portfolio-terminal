// @ts-check

/**
 * Sign an internal Worker-to-Durable-Object tenant authorization assertion.
 * Preserve the production role and capability claims in the signed canonical payload.
 *
 * @param {string | undefined} secret
 * @param {{
 *   tenantId: string,
 *   workspaceId: string,
 *   portfolioId: string,
 *   action: string,
 *   method: string,
 *   userId: string,
 *   membershipVersion: number,
 *   directoryRevision: number,
 *   role: "owner" | "manager" | "investor" | "guest",
 *   canRead: boolean,
 *   canWrite: boolean
 * }} context
 * @returns {Promise<{assertion: string, timestamp: number, nonce: string} | null>}
 */
export async function createTenantAuthorizationAssertion(secret, {
    tenantId, workspaceId, portfolioId, action, method, userId,
    membershipVersion, directoryRevision, role, canRead, canWrite
}) {
    if (typeof secret !== "string" || secret.length < 32 ||
        !["GET", "PUT"].includes(method) || action !== (method === "PUT" ? "write" : "read") ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(userId || "") ||
        !Number.isSafeInteger(membershipVersion) || membershipVersion < 1 ||
        !Number.isSafeInteger(directoryRevision) || directoryRevision < 1 ||
        !["owner", "manager", "investor", "guest"].includes(role) ||
        typeof canRead !== "boolean" || typeof canWrite !== "boolean" ||
        (action === "read" && (!canRead || role === "guest")) ||
        (action === "write" && (role !== "owner" || !canWrite))) return null;

    const timestamp = Date.now();
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const canonical = [
        tenantId, workspaceId, portfolioId, action, method, userId,
        membershipVersion, directoryRevision, role, String(canRead), String(canWrite),
        timestamp, nonce
    ].join(":");
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
    const assertion = Array.from(
        new Uint8Array(signature),
        (byte) => byte.toString(16).padStart(2, "0")
    ).join("");
    return { assertion, timestamp, nonce };
}
