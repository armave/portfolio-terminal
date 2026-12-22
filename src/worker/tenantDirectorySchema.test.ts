import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  TENANT_ROLE_CAPABILITIES,
  hasTenantDirectoryCapabilities,
  hasTenantDirectoryOptionalMetadata,
  isTenantDirectoryActorId,
  isTenantDirectoryId,
  isTenantDirectoryObject,
  isTenantDirectoryRecord,
  isTenantDirectoryTimestamp,
  normalizeTenantDisplayName,
  tenantAuditKey
} from "../../worker/tenantDirectorySchema.js";

const CREATED_AT = "2026-12-22T00:00:00.000Z";

/**
 * @param {"owner" | "manager" | "investor" | "guest"} [role="owner"]
 * @returns {{
 *   version: number,
 *   revision: number,
 *   tenants: Record<string, unknown>[],
 *   workspaces: Record<string, unknown>[],
 *   portfolios: Record<string, unknown>[],
 *   memberships: Record<string, unknown>[],
 *   grants: Record<string, unknown>[]
 * }}
 */
function createDirectory(role = "owner") {
  const capabilities = role === "manager"
    ? TENANT_ROLE_CAPABILITIES.manager
    : role === "investor"
      ? TENANT_ROLE_CAPABILITIES.investor
      : role === "guest"
        ? TENANT_ROLE_CAPABILITIES.guest
        : TENANT_ROLE_CAPABILITIES.owner;
  const tenantId = "tenant-123456";
  const workspaceId = "workspace-123456";
  const portfolioId = "portfolio-123456";
  const userId = "user-123456";
  const membership = {
    tenantId, userId, role, status: "active", membershipVersion: 1,
    capabilities: [...capabilities], createdAt: CREATED_AT, createdBy: null
  };
  return {
    version: 1,
    revision: 1,
    tenants: [{
      id: tenantId, name: "Primary tenant", status: "active",
      createdAt: CREATED_AT, createdBy: null
    }],
    workspaces: [{
      id: workspaceId, tenantId, name: "Main workspace", status: "active",
      createdAt: CREATED_AT, createdBy: null
    }],
    portfolios: [{
      id: portfolioId, tenantId, workspaceId, name: "Main portfolio", status: "active",
      createdAt: CREATED_AT, createdBy: null
    }],
    memberships: [membership],
    grants: /** @type {Record<string, unknown>[]} */ ([])
  };
}

describe("tenant directory schema helpers", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("recognizes plain tenant-directory records and validates an owner directory", () => {
    expect(isTenantDirectoryObject({})).toBe(true);
    expect(isTenantDirectoryObject(null)).toBe(false);
    expect(isTenantDirectoryObject([])).toBe(false);
    expect(isTenantDirectoryRecord(createDirectory())).toBe(true);
    expect(isTenantDirectoryRecord(null)).toBe(false);
  });

  it("validates tenant IDs, actor IDs, timestamps and optional metadata", () => {
    expect(isTenantDirectoryId("tenant-123456")).toBe(true);
    expect(isTenantDirectoryId("short")).toBe(false);
    expect(isTenantDirectoryActorId(null)).toBe(true);
    expect(isTenantDirectoryActorId("actor-1")).toBe(true);
    expect(isTenantDirectoryActorId("bad actor")).toBe(false);
    expect(isTenantDirectoryTimestamp(CREATED_AT)).toBe(true);
    expect(isTenantDirectoryTimestamp("not-a-date")).toBe(false);
    expect(hasTenantDirectoryOptionalMetadata({ createdAt: CREATED_AT, createdBy: null })).toBe(true);
    expect(hasTenantDirectoryOptionalMetadata({
      createdAt: CREATED_AT, createdBy: null, updatedAt: "invalid"
    })).toBe(false);
  });

  it("requires exact, unique role capabilities", () => {
    expect(hasTenantDirectoryCapabilities(["tenant.read"], ["tenant.read"])).toBe(true);
    expect(hasTenantDirectoryCapabilities(["tenant.read", "tenant.read"], ["tenant.read"])).toBe(false);
    expect(hasTenantDirectoryCapabilities(["tenant.read"], ["tenant.read", "portfolio.read"])).toBe(false);
    const directory = createDirectory();
    directory.memberships[0].capabilities = ["tenant.read"];
    expect(isTenantDirectoryRecord(directory)).toBe(false);
  });

  it("normalizes display names to NFC and replaces control characters", () => {
    expect(normalizeTenantDisplayName("Cafe\u0301")).toBe("Café");
    expect(normalizeTenantDisplayName("  Main\nPortfolio  ")).toBe("Main Portfolio");
    expect(normalizeTenantDisplayName(undefined, "Main workspace")).toBe("Main workspace");
    expect(normalizeTenantDisplayName(12)).toBeNull();
    expect(normalizeTenantDisplayName("x")).toBeNull();
    expect(normalizeTenantDisplayName("x".repeat(81))).toBeNull();
  });

  it("creates sortable tenant audit keys with the stable prefix", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(CREATED_AT));
    expect(tenantAuditKey()).toMatch(/^tenant:audit:v1:1797897600000:[0-9a-f-]{36}$/);
  });

  it("rejects duplicate or cross-tenant directory relationships", () => {
    const duplicateTenant = createDirectory();
    duplicateTenant.tenants.push({ ...duplicateTenant.tenants[0] });
    expect(isTenantDirectoryRecord(duplicateTenant)).toBe(false);

    const badWorkspace = createDirectory();
    badWorkspace.workspaces[0].tenantId = "tenant-999999";
    expect(isTenantDirectoryRecord(badWorkspace)).toBe(false);

    const badPortfolio = createDirectory();
    badPortfolio.portfolios[0].workspaceId = "workspace-999999";
    expect(isTenantDirectoryRecord(badPortfolio)).toBe(false);
  });

  it("validates manager and guest grants against active membership scope", () => {
    const manager = createDirectory("manager");
    manager.grants.push({
      tenantId: "tenant-123456", userId: "user-123456", portfolioId: "portfolio-123456",
      scope: "portfolio", status: "active", membershipVersion: 1,
      capabilities: TENANT_ROLE_CAPABILITIES.manager.filter((value) => value.startsWith("portfolio.")),
      createdAt: CREATED_AT, createdBy: null
    });
    expect(isTenantDirectoryRecord(manager)).toBe(true);

    const guest = createDirectory("guest");
    guest.grants.push({
      tenantId: "tenant-123456", userId: "user-123456", portfolioId: "portfolio-123456",
      scope: "projection", status: "active", membershipVersion: 1,
      capabilities: ["portfolio.projection.read"], createdAt: CREATED_AT, createdBy: null
    });
    expect(isTenantDirectoryRecord(guest)).toBe(true);

    guest.grants[0].scope = "portfolio";
    expect(isTenantDirectoryRecord(guest)).toBe(false);
  });

  it("rejects invalid role states, grant versions, and record limits", () => {
    const invalidRole = createDirectory();
    invalidRole.memberships[0].role = "administrator";
    expect(isTenantDirectoryRecord(invalidRole)).toBe(false);

    const invalidVersion = createDirectory("manager");
    invalidVersion.grants.push({
      tenantId: "tenant-123456", userId: "user-123456", portfolioId: "portfolio-123456",
      scope: "portfolio", status: "active", membershipVersion: 2,
      capabilities: TENANT_ROLE_CAPABILITIES.manager.filter((value) => value.startsWith("portfolio.")),
      createdAt: CREATED_AT, createdBy: null
    });
    expect(isTenantDirectoryRecord(invalidVersion)).toBe(false);

    const noTenants = createDirectory();
    noTenants.tenants = [];
    expect(isTenantDirectoryRecord(noTenants)).toBe(false);

    const badRevision = createDirectory();
    badRevision.revision = 0;
    expect(isTenantDirectoryRecord(badRevision)).toBe(false);
  });
});
