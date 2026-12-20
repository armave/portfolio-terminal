export type BrokerProviderId = string;

type BrokerAuthenticationStatus =
  | 'unknown' | 'unauthenticated' | 'authenticating' | 'authenticated' | 'expired' | 'error';

export interface BrokerAuthenticationState {
  status: BrokerAuthenticationStatus;
  checkedAt?: number;
  authenticatedAt?: number;
  expiresAt?: number;
}

export type BrokerSnapshotQuality = 'complete' | 'partial' | 'empty';
export type BrokerSnapshotSource = 'rest' | 'websocket' | 'cache' | 'manual' | 'unknown';
export type BrokerExecutionRequestPriority = 'background' | 'interactive';

export type BrokerPositionIntegrityIssueCode =
  | 'short_position_unsupported'
  | 'negative_quantity_sign_unverified'
  | 'short_position_side_unverified'
  | 'unrecognized_position_side'
  | 'short_execution_unsupported'
  | 'short_cover_unsupported'
  | 'unmatched_sell_quantity'
  | 'unknown_execution_side'
  | 'invalid_execution'
  | 'invalid_broker_position';

export interface BrokerPositionIntegrityIssue {
  ticker: string;
  code: BrokerPositionIntegrityIssueCode;
  source: 'account_snapshot' | 'execution_history';
  rawQuantity?: number | null;
  rawSide?: string | number | null;
  instrumentId?: string | null;
  instrumentIssueNumber?: string | null;
  instrumentType?: string | number | null;
  instrumentKind?: string | number | null;
  marginRequirement?: number | null;
  variationMargin?: number | null;
  /** Original provider row for review when normalization rejects the position. */
  raw?: Record<string, unknown>;
}


export interface BrokerAdapterContext {
  receivedAt?: number;
  /** Set only when the provider supplies a verifiable source observation timestamp. */
  observedAt?: number;
  source?: BrokerSnapshotSource;
}

export interface BrokerDataSnapshot<T> {
  provider: BrokerProviderId;
  data: T;
  quality: BrokerSnapshotQuality;
  source: BrokerSnapshotSource;
  receivedAt: number;
  observedAt?: number;
  warnings: string[];
  /** Positions that cannot safely be interpreted as ordinary long holdings. */
  positionIntegrityIssues?: BrokerPositionIntegrityIssue[];
}

/** Safe quality-only context for rejecting an incomplete broker snapshot. */
export interface BrokerDataQualityIssue {
  provider: BrokerProviderId;
  quality: BrokerSnapshotQuality;
  source: BrokerSnapshotSource;
  receivedAt: number;
  observedAt?: number;
  warnings: string[];
  positionIntegrityIssues?: BrokerPositionIntegrityIssue[];
}

export interface BrokerCashBalance {
  currency: string;
  amount: number;
  /** Provider account-currency exchange rate, when supplied separately from available funds. */
  exchangeRate?: number | null;
  forecastIn: number | null;
  forecastOut: number | null;
  t2In: number | null;
  t2Out: number | null;
}

export interface BrokerPosition {
  ticker: string;
  name: string;
  quantity: number;
  currency: string;
  marketPrice: number | null;
  marketValue: number | null;
  averagePrice: number | null;
  profitClose: number | null;
  accountPositionId: number | null;
  direction?: 'long' | 'short' | 'unknown';
  rawQuantity?: number;
  rawSide?: string | number | null;
  instrumentId?: string | null;
  instrumentIssueNumber?: string | null;
  instrumentType?: string | number | null;
  instrumentKind?: string | number | null;
  marginRequirement?: number | null;
  variationMargin?: number | null;
  raw?: Record<string, unknown>;
}

export interface BrokerPortfolioSnapshot {
  loaded: boolean;
  balances: BrokerCashBalance[];
  positions: BrokerPosition[];
}

export interface BrokerActiveOrder {
  id: string;
  ticker: string;
  operation: number | null;
  orderType: number | null;
  limitPrice: number | null;
  remainingQuantity: number | null;
  date?: string | number | null;
  status: string;
  raw: Record<string, unknown>;
}

export interface BrokerExecution {
  /** Stable provider fill/execution identifier; distinct from the parent order ID. */
  id: string;
  /** Parent order identity when the provider supplies it. */
  orderId?: string;
  ticker: string;
  side: string;
  quantity: number | null;
  price: number | null;
  currency: string;
  executedAt: string | null;
  tradeValue: number | null;
  profit: number | null;
  marginFee: number | null;
  commission: number | null;
  commissionCurrency: string;
  raw: Record<string, unknown>;
  /** App-calculated/persisted metadata is kept distinct from broker-reported facts. */
  /** Fee allocations currently carried by the still-open remainder of this buy lot. */
  openMarginFeeAllocations?: Record<string, number>;
  openMarginFee?: number;
  /** Fee allocations transferred to this closed sell execution. */
  marginFeeAllocations?: Record<string, number>;
  feesAndCommissions?: number;
  netProfit?: number | null;
}

export interface BrokerCashflow {
  id: string;
  date: string;
  type: string;
  amount: number;
  currency?: string;
  description?: string;
  /** Whether the provider supplied a stable unique identifier for this operation. */
  identityQuality?: 'provider' | 'fallback';
  raw: Record<string, string>;
}

export type BrokerAdapterErrorCode =
  | 'authentication_required' | 'rate_limited' | 'timeout' | 'network'
  | 'malformed_response' | 'unsupported' | 'unavailable' | 'unknown';

export interface BrokerAdapterError {
  name: 'BrokerAdapterError';
  provider: BrokerProviderId;
  code: BrokerAdapterErrorCode;
  message: string;
  retryable: boolean;
  requiresReauthentication: boolean;
  httpStatus?: number;
  cause?: unknown;
}

interface BrokerAdapterCapabilities {
  readonly portfolios: boolean;
  readonly positions: boolean;
  readonly balances: boolean;
  readonly executions: boolean;
  readonly activeOrders: boolean;
  readonly cashflows: boolean;
  readonly orderPlacement: false;
}

export interface BrokerAdapterTransport {
  fetchPortfolio(forceRest?: boolean): Promise<unknown>;
  fetchActiveOrders(): Promise<unknown>;
  fetchExecutions(fromDate?: string, priority?: BrokerExecutionRequestPriority): Promise<unknown>;
  fetchCashflows(fromDate?: string): Promise<unknown>;
}

/**
 * Provider boundary. Implementations translate provider payloads to the shared
 * contracts above; portfolio, performance, risk, and presentation code must
 * not inspect provider-specific response shapes.
 */
export interface BrokerAdapter {
  readonly provider: BrokerProviderId;
  readonly displayName: string;
  readonly readOnly: true;
  readonly capabilities: BrokerAdapterCapabilities;
  readonly fetchPortfolio: (forceRest?: boolean) => Promise<unknown>;
  readonly fetchActiveOrders: () => Promise<unknown>;
  readonly fetchExecutions: (fromDate?: string, priority?: BrokerExecutionRequestPriority) => Promise<unknown>;
  readonly fetchCashflows: (fromDate?: string) => Promise<unknown>;
  readonly getAuthenticationState: (input?: {
    authenticated?: boolean;
    error?: unknown;
    checkedAt?: number;
  }) => BrokerAuthenticationState;
  readonly normalizePortfolio: (
    response: unknown,
    context?: BrokerAdapterContext
  ) => BrokerDataSnapshot<BrokerPortfolioSnapshot>;
  readonly normalizeActiveOrders: (
    response: unknown,
    context?: BrokerAdapterContext
  ) => BrokerDataSnapshot<BrokerActiveOrder[]>;
  readonly normalizeExecutions: (
    response: unknown,
    context?: BrokerAdapterContext
  ) => BrokerDataSnapshot<BrokerExecution[]>;
  readonly normalizeExecutionFills: (
    response: unknown,
    context?: BrokerAdapterContext
  ) => BrokerDataSnapshot<BrokerExecution[]>;
  readonly normalizeCashflows: (
    response: unknown,
    context?: BrokerAdapterContext
  ) => BrokerDataSnapshot<BrokerCashflow[]>;
  readonly classifyError: (error: unknown) => BrokerAdapterError;
}
