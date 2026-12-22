import type { BrokerCashflow, BrokerExecution } from '../types/broker';
import type { ClosedTrade } from '../types/portfolio';
import type { PortfolioTransactionEvent } from '../types/portfolioTransaction';
import {
  normalizeBrokerExecutions,
  normalizeBrokerCashflows
} from './brokerReconciliationNormalization';
import {
  matchBrokerExecutions,
  matchBrokerCashflows
} from './brokerReconciliationMatching';
import {
  assembleBrokerActivityReconciliationReport,
  type BrokerActivityReconciliationReport,
  type ReconciliationFeedStatus
} from './brokerReconciliationFindings';

export type { BrokerActivityReconciliationReport, ReconciliationFeedStatus } from './brokerReconciliationFindings';

export type BrokerExecutionLoadStatus = 'loading' | 'ready' | 'refreshing' | 'stale' | 'error';

/** A cached snapshot is not a complete current feed while a refresh is pending or has failed. */
export function getExecutionReconciliationFeedStatus(
  status: BrokerExecutionLoadStatus
): ReconciliationFeedStatus {
  return status === 'ready' ? 'complete' : 'partial';
}

export interface ReconcileBrokerActivityInput {
  brokerExecutions: readonly BrokerExecution[];
  brokerCashflows: readonly BrokerCashflow[];
  appEvents: readonly PortfolioTransactionEvent[];
  executionStatus: ReconciliationFeedStatus;
  cashflowStatus: ReconciliationFeedStatus;
  /** Coverage must be explicitly verified by the caller; default to partial. */
  appHistoryStatus?: ReconciliationFeedStatus;
  /** App-owned legacy sell summaries pre-dating the transaction journal. */
  legacyClosedTrades?: readonly ClosedTrade[];
  now?: number;
  timeToleranceMs?: number;
  maxTimingDifferenceMs?: number;
  quantityTolerance?: number;
  amountTolerance?: number;
  priceTolerance?: number;
}

/**
 * Compare broker executions/cashflows to app-authored journal events.
 * Broker-import audit events are deliberately excluded: they prove ingestion,
 * not that an app-owned trade or cashflow was recorded. This function is
 * deterministic and read-only; it never proposes or applies financial writes.
 */
export function reconcileBrokerActivity(
  input: ReconcileBrokerActivityInput
): BrokerActivityReconciliationReport {
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const timeTolerance = input.timeToleranceMs ?? 5 * 60 * 1000;
  const maxTimingDifference = input.maxTimingDifferenceMs ?? 24 * 60 * 60 * 1000;
  const quantityTolerance = input.quantityTolerance ?? 1e-6;
  const amountTolerance = input.amountTolerance ?? 0.01;
  const priceTolerance = input.priceTolerance ?? 0.01;
  const appStatus = input.appHistoryStatus ?? 'partial';

  const normalizedExecutions = normalizeBrokerExecutions({
    brokerExecutions: input.brokerExecutions,
    appEvents: input.appEvents,
    executionStatus: input.executionStatus,
    cashflowStatus: input.cashflowStatus,
    appHistoryStatus: appStatus,
    legacyClosedTrades: input.legacyClosedTrades
  });
  const executionMatches = matchBrokerExecutions(normalizedExecutions, {
    timeTolerance,
    maxTimingDifference,
    quantityTolerance,
    amountTolerance,
    priceTolerance
  });
  const normalizedCashflows = normalizeBrokerCashflows({
    brokerCashflows: input.brokerCashflows,
    appEvents: input.appEvents,
    cashflowStatus: input.cashflowStatus,
    appHistoryStatus: appStatus
  }, executionMatches);
  const cashflowMatches = matchBrokerCashflows(normalizedCashflows, {
    maxTimingDifference,
    amountTolerance
  });

  return assembleBrokerActivityReconciliationReport({
    comparedAt: now,
    executionStatus: input.executionStatus,
    cashflowStatus: input.cashflowStatus,
    appHistoryStatus: appStatus,
    sourceDataIncomplete: cashflowMatches.sourceDataIncomplete,
    brokerExecutionCount: input.brokerExecutions.length,
    appExecutionCount: normalizedExecutions.appExecutions.length,
    brokerCashflowCount: input.brokerCashflows.length,
    appCashflowCount: normalizedCashflows.appCashflowCount,
    matchedExecutionCount: executionMatches.matchedExecutionCount,
    legacyClosedSaleCount: normalizedExecutions.legacyClosedSales.length,
    matchedLegacyClosedSaleCount: executionMatches.matchedLegacyClosedSaleCount,
    matchedLegacyExecutionCount: executionMatches.matchedLegacyExecutionCount,
    matchedCashflowCount: cashflowMatches.matchedCashflowCount,
    findings: cashflowMatches.findings,
    warnings: cashflowMatches.warnings
  });
}
