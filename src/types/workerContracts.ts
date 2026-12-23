/**
 * Shared contracts for Cloudflare Worker route modules and durable transports.
 * These types describe transport payloads; domain calculations and accounting
 * semantics remain outside the Worker adapter layer.
 */

export type WorkerAccountRole = "admin" | "guest";

export interface BrokerStreamCooldown {
  kind: "login_blocked" | "rate_limited";
  /** Null means the provider supplied no safe retry deadline. */
  until: number | null;
}

export interface BrokerStreamCooldownMigrationRequest {
  cooldown: BrokerStreamCooldown | null;
}

export interface BrokerStreamCooldownMigrationResponse {
  ok: true;
  migrated: boolean;
  alreadyMigrated?: boolean;
}

export interface BrokerStreamTicketResponse {
  ok: true;
  provider: "Freedom TradeNet";
  ticket: string;
  expiresAt: number;
}

export interface FreedomQuoteStreamTicketResponse extends BrokerStreamTicketResponse {
  symbols: string[];
}

export interface FreedomAccountStreamTicketResponse extends BrokerStreamTicketResponse {
  events: Array<"portfolio" | "orders">;
}

export interface FreedomMarketDepthStreamTicketResponse extends BrokerStreamTicketResponse {
  symbol: string;
}

export interface InternalDurableObjectStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response & { webSocket?: WebSocket | null }>;
}

export interface FreedomRouteHandlers {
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
