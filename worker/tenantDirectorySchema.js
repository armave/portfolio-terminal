// @ts-check

const TENANT_AUDIT_PREFIX = "tenant:audit:v1:";

export const TENANT_DIRECTORY_MAX_TENANTS = 100;
export const TENANT_DIRECTORY_MAX_WORKSPACES = 250;
export const TENANT_DIRECTORY_MAX_PORTFOLIOS = 1_000;
export const TENANT_DIRECTORY_MAX_MEMBERSHIPS = 5_000;
export const TENANT_DIRECTORY_MAX_GRANTS = 10_000;

export const TENANT_ROLE_CAPABILITIES = Object.freeze({
  owner: [
    "tenant.read", "tenant.update", "tenant.members.manage",
    "workspace.read", "workspace.create", "workspace.update",
    "portfolio.read", "portfolio.create", "portfolio.update",
    "portfolio.archive", "portfolio.delete", "portfolio.share.manage"
  ],
  manager: [
    "tenant.read", "workspace.read", "portfolio.read",
    "portfolio.positions.read", "portfolio.transactions.read",
    "portfolio.performance.read", "portfolio.risk.read", "portfolio.reports.read"
  ],
  investor: [
    "tenant.read", "workspace.read", "portfolio.read",
    "portfolio.positions.read", "portfolio.performance.read",
    "portfolio.risk.read", "portfolio.reports.read"
  ],
  guest: ["portfolio.projection.read"]
});

/** @typedef {keyof typeof TENANT_ROLE_CAPABILITIES} TenantDirectoryRole */
/** @typedef {Record<string, unknown>} TenantDirectoryObject */
/**
 * @typedef {TenantDirectoryObject & {
 *   version: 1,
 *   revision: number,
 *   tenants: TenantDirectoryObject[],
 *   workspaces: TenantDirectoryObject[],
 *   portfolios: TenantDirectoryObject[],
 *   memberships: TenantDirectoryObject[],
 *   grants: TenantDirectoryObject[]
 * }} TenantDirectoryRecord
 */

/**
 * @param {unknown} value
 * @returns {value is TenantDirectoryObject}
 */
export function isTenantDirectoryObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function isTenantDirectoryId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(value);
}

/**
 * @param {unknown} value
 * @returns {value is string | null}
 */
export function isTenantDirectoryActorId(value) {
  return value === null || (typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value));
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function isTenantDirectoryTimestamp(value) {
  return typeof value === "string" && value.length <= 80 && Number.isFinite(Date.parse(value));
}

/**
 * @param {unknown} value
 * @param {readonly string[]} expected
 * @returns {boolean}
 */
export function hasTenantDirectoryCapabilities(value, expected) {
  return Array.isArray(value) &&
    value.length === expected.length &&
    value.every((capability) => typeof capability === "string") &&
    new Set(value).size === value.length &&
    expected.every((capability) => value.includes(capability));
}

/**
 * @param {TenantDirectoryObject} value
 * @returns {boolean}
 */
export function hasTenantDirectoryOptionalMetadata(value) {
  return isTenantDirectoryTimestamp(value.createdAt) &&
    isTenantDirectoryActorId(value.createdBy) &&
    (value.updatedAt === undefined || isTenantDirectoryTimestamp(value.updatedAt)) &&
    (value.legacy === undefined || typeof value.legacy === "boolean");
}

/**
 * @param {unknown} value
 * @returns {value is TenantDirectoryRecord}
 */
export function isTenantDirectoryRecord(value) {
  if (!isTenantDirectoryObject(value)) return false;
  if (value.version !== 1 || typeof value.revision !== "number" ||
      !Number.isSafeInteger(value.revision) || value.revision < 1 ||
      !Array.isArray(value.tenants) || !Array.isArray(value.workspaces) ||
      !Array.isArray(value.portfolios) || !Array.isArray(value.memberships) ||
      !Array.isArray(value.grants) ||
      value.tenants.length < 1 || value.tenants.length > TENANT_DIRECTORY_MAX_TENANTS ||
      value.workspaces.length > TENANT_DIRECTORY_MAX_WORKSPACES ||
      value.portfolios.length > TENANT_DIRECTORY_MAX_PORTFOLIOS ||
      value.memberships.length > TENANT_DIRECTORY_MAX_MEMBERSHIPS ||
      value.grants.length > TENANT_DIRECTORY_MAX_GRANTS ||
      (value.createdAt !== undefined && !isTenantDirectoryTimestamp(value.createdAt)) ||
      (value.updatedAt !== undefined && !isTenantDirectoryTimestamp(value.updatedAt))) {
    return false;
  }

  const record = value;
  /** @type {Map<string, TenantDirectoryObject>} */
  const tenants = new Map();
  for (const candidate of /** @type {unknown[]} */ (record.tenants)) {
    if (!isTenantDirectoryObject(candidate)) return false;
    const tenant = candidate;
    const tenantId = tenant.id;
    if (!isTenantDirectoryId(tenantId) || tenants.has(tenantId) ||
        normalizeTenantDisplayName(tenant.name) !== tenant.name ||
        !["active", "archived"].includes(/** @type {string} */ (tenant.status)) ||
        !hasTenantDirectoryOptionalMetadata(tenant)) {
      return false;
    }
    tenants.set(tenantId, tenant);
  }

  /** @type {Map<string, TenantDirectoryObject>} */
  const workspaces = new Map();
  for (const candidate of /** @type {unknown[]} */ (record.workspaces)) {
    if (!isTenantDirectoryObject(candidate)) return false;
    const workspace = candidate;
    const workspaceId = workspace.id;
    const tenantId = workspace.tenantId;
    if (!isTenantDirectoryId(workspaceId) || workspaces.has(workspaceId) ||
        typeof tenantId !== "string" || !tenants.has(tenantId) ||
        normalizeTenantDisplayName(workspace.name) !== workspace.name ||
        !["active", "archived"].includes(/** @type {string} */ (workspace.status)) ||
        !hasTenantDirectoryOptionalMetadata(workspace)) {
      return false;
    }
    workspaces.set(workspaceId, workspace);
  }

  /** @type {Map<string, TenantDirectoryObject>} */
  const portfolios = new Map();
  for (const candidate of /** @type {unknown[]} */ (record.portfolios)) {
    if (!isTenantDirectoryObject(candidate)) return false;
    const portfolio = candidate;
    const portfolioId = portfolio.id;
    const tenantId = portfolio.tenantId;
    const workspaceId = portfolio.workspaceId;
    const workspace = typeof workspaceId === "string" ? workspaces.get(workspaceId) : null;
    if (!isTenantDirectoryId(portfolioId) || portfolios.has(portfolioId) ||
        typeof tenantId !== "string" || !tenants.has(tenantId) || !workspace ||
        workspace.tenantId !== tenantId ||
        normalizeTenantDisplayName(portfolio.name) !== portfolio.name ||
        !["active", "archived"].includes(/** @type {string} */ (portfolio.status)) ||
        !hasTenantDirectoryOptionalMetadata(portfolio)) {
      return false;
    }
    portfolios.set(portfolioId, portfolio);
  }

  /** @type {Map<string, TenantDirectoryObject>} */
  const memberships = new Map();
  for (const candidate of /** @type {unknown[]} */ (record.memberships)) {
    if (!isTenantDirectoryObject(candidate)) return false;
    const membership = candidate;
    const tenantId = membership.tenantId;
    const userId = membership.userId;
    const role = membership.role;
    if (typeof tenantId !== "string" || !tenants.has(tenantId) ||
        typeof userId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(userId) ||
        typeof role !== "string" ||
        !Object.prototype.hasOwnProperty.call(TENANT_ROLE_CAPABILITIES, role) ||
        !["active", "revoked"].includes(/** @type {string} */ (membership.status)) ||
        typeof membership.membershipVersion !== "number" ||
        !Number.isSafeInteger(membership.membershipVersion) || membership.membershipVersion < 1 ||
        !hasTenantDirectoryCapabilities(
          membership.capabilities,
          TENANT_ROLE_CAPABILITIES[/** @type {TenantDirectoryRole} */ (role)]
        ) ||
        !hasTenantDirectoryOptionalMetadata(membership)) {
      return false;
    }
    const key = tenantId + "\u0000" + userId;
    if (memberships.has(key)) return false;
    memberships.set(key, membership);
  }

  const activeGrantKeys = new Set();
  const activeGrantsByMembership = new Map();
  const managerGrantCapabilities = TENANT_ROLE_CAPABILITIES.manager.filter((capability) =>
    capability.startsWith("portfolio.")
  );
  const investorGrantCapabilities = TENANT_ROLE_CAPABILITIES.investor.filter((capability) =>
    capability.startsWith("portfolio.")
  );
  const guestGrantCapabilities = ["portfolio.projection.read"];

  for (const candidate of /** @type {unknown[]} */ (record.grants)) {
    if (!isTenantDirectoryObject(candidate)) return false;
    const grant = candidate;
    const tenantId = grant.tenantId;
    const userId = grant.userId;
    const portfolioId = grant.portfolioId;
    if (typeof tenantId !== "string" || !tenants.has(tenantId) ||
        typeof userId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(userId) ||
        !["active", "revoked"].includes(/** @type {string} */ (grant.status)) ||
        typeof grant.membershipVersion !== "number" ||
        !Number.isSafeInteger(grant.membershipVersion) || grant.membershipVersion < 1 ||
        !hasTenantDirectoryOptionalMetadata(grant) ||
        typeof portfolioId !== "string" || !portfolios.has(portfolioId) ||
        portfolios.get(portfolioId)?.tenantId !== tenantId) {
      return false;
    }

    const membershipKey = tenantId + "\u0000" + userId;
    const membership = memberships.get(membershipKey);
    if (!membership) return false;

    const isProjectionGrant = grant.scope === "projection" &&
      hasTenantDirectoryCapabilities(grant.capabilities, guestGrantCapabilities);
    const isPortfolioGrant = grant.scope === "portfolio" &&
      (hasTenantDirectoryCapabilities(grant.capabilities, managerGrantCapabilities) ||
        hasTenantDirectoryCapabilities(grant.capabilities, investorGrantCapabilities));
    if (!isProjectionGrant && !isPortfolioGrant) return false;

    if (grant.status === "active") {
      if (membership.status !== "active" ||
          grant.membershipVersion !== membership.membershipVersion ||
          (membership.role === "guest" && !isProjectionGrant) ||
          (membership.role !== "guest" && membership.role !== "owner" && !isPortfolioGrant) ||
          membership.role === "owner" ||
          (membership.role === "manager" &&
            !hasTenantDirectoryCapabilities(grant.capabilities, managerGrantCapabilities)) ||
          (membership.role === "investor" &&
            !hasTenantDirectoryCapabilities(grant.capabilities, investorGrantCapabilities))) {
        return false;
      }
      const grantKey = membershipKey + "\u0000" + portfolioId;
      if (activeGrantKeys.has(grantKey)) return false;
      activeGrantKeys.add(grantKey);
      activeGrantsByMembership.set(membershipKey, (activeGrantsByMembership.get(membershipKey) || 0) + 1);
    }
  }

  for (const [membershipKey, membership] of memberships) {
    const activeGrantCount = activeGrantsByMembership.get(membershipKey) || 0;
    if (membership.status !== "active" && activeGrantCount !== 0) return false;
    if (membership.status === "active" && membership.role === "owner" && activeGrantCount !== 0) return false;
    if (membership.status === "active" && membership.role === "guest" && activeGrantCount !== 1) return false;
    if (membership.status === "active" &&
        (membership.role === "manager" || membership.role === "investor") &&
        activeGrantCount < 1) {
      return false;
    }
  }

  return true;
}

/**
 * @param {unknown} value
 * @param {string} [fallback=""]
 * @returns {string | null}
 */
export function normalizeTenantDisplayName(value, fallback = "") {
  if (value === undefined && fallback) return fallback;
  if (typeof value !== "string") return null;
  const normalized = value.normalize("NFC").split("").map((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? " " : character;
  }).join("").trim();
  if (normalized.length < 2 || normalized.length > 80) return null;
  return normalized;
}

/** @returns {string} */
export function tenantAuditKey() {
  return TENANT_AUDIT_PREFIX + String(Date.now()).padStart(13, "0") + ":" + crypto.randomUUID();
}
