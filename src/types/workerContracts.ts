/**
 * Shared contracts for Cloudflare Worker route modules and durable transports.
 * These types describe transport payloads; domain calculations and accounting
 * semantics remain outside the Worker adapter layer.
 */

export type WorkerAccountRole = "admin" | "guest";

import type { BrokerNetAssetsObservation } from "./portfolio";

export interface BrokerStreamCooldown {
  kind: "login_blocked" | "rate_limited";
  /** Null means the provider supplied no safe retry deadline. */
  until: number | null;
}

interface InternalDurableObjectStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response & { webSocket?: WebSocket | null }>;
}

export interface FreedomRouteHandlers {
  captureScheduledBrokerNetAssets: (env: unknown, reportDate: string) => Promise<BrokerNetAssetsObservation>;
  handleFreedomRoute: (
    request: Request,
    env: unknown,
    incomingUrl: URL,
    action: string | null,
    symbol: string,
    accountRole: WorkerAccountRole,
    accountId: string,
    corsHeaders: Record<string, string>
  ) => Promise<Response | null>;
  handleFreedomStreamTicketRoute: (
    request: Request,
    env: unknown,
    url: URL,
    action: string | null,
    accountRole: WorkerAccountRole,
    accountId: string,
    corsHeaders: Record<string, string>
  ) => Promise<Response | null>;
  handleFreedomWebSocketUpgradeRoute: (
    request: Request,
    incomingUrl: URL,
    env: unknown,
    corsHeaders: Record<string, string>
  ) => Promise<Response | null>;
}

export interface FreedomRouteDependencies {
  getPortfolioStateStub: (env: unknown) => InternalDurableObjectStub | null;
  getBrokerStreamStub: (env: unknown) => InternalDurableObjectStub | null;
  ensureBrokerStreamCooldownMigrated: (
    env: unknown,
    corsHeaders: Record<string, string>
  ) => Promise<Response | null>;
  withProviderCache: (
    provider: string,
    key: string,
    fetcher: () => Promise<unknown>,
    options?: Record<string, unknown>
  ) => Promise<unknown>;
  fetchWithTimeout: (
    input: RequestInfo | URL,
    init?: RequestInit,
    timeoutMs?: number
  ) => Promise<Response>;
  logServerDiagnostic: (level: "warn" | "error", category: string, details?: unknown) => void;
}

export interface TenantStateRouteDependencies {
  getPortfolioStateStub: (env: unknown) => InternalDurableObjectStub | null;
  maxRequestBytes: number;
  createTenantAuthorizationAssertion: (
    secret: string | undefined,
    context: {
      tenantId: string;
      workspaceId: string;
      portfolioId: string;
      action: string;
      method: string;
      userId: string;
      membershipVersion: number;
      directoryRevision: number;
      role: "owner" | "manager" | "investor" | "guest";
      canRead: boolean;
      canWrite: boolean;
    }
  ) => Promise<{ assertion: string; timestamp: number; nonce: string } | null>;
  encryptTenantRecord: (input: {
    env: unknown;
    keyRecord: unknown;
    context: Record<string, string>;
    plaintext: string;
  }) => Promise<unknown>;
  decryptTenantRecord: (input: {
    env: unknown;
    keyRecord: unknown;
    context: Record<string, string>;
    envelope: unknown;
  }) => Promise<Uint8Array>;
  isTenantKeyServiceError: (error: unknown) => error is Error & { status: number };
}

export interface StateRouteDependencies {
  getPortfolioStateStub: (env: unknown) => InternalDurableObjectStub | null;
}
