export type ReconciliationFeedStatus = 'complete' | 'partial' | 'unavailable';

export type BrokerActivityFindingConfidence = 'confirmed' | 'provisional';

type BrokerActivityFindingType =
  | 'duplicate_broker_execution'
  | 'execution_revision_conflict'
  | 'execution_match_ambiguous'
  | 'execution_data_incomplete'
  | 'execution_currency_mismatch'
  | 'execution_unclassified'
  | 'execution_missing_in_app'
  | 'execution_missing_in_broker'
  | 'execution_quantity_mismatch'
  | 'execution_price_mismatch'
  | 'execution_fee_mismatch'
  | 'execution_fee_currency_mismatch'
  | 'execution_timing_difference'
  | 'duplicate_broker_cashflow'
  | 'cashflow_revision_conflict'
  | 'cashflow_unclassified'
  | 'cashflow_direction_mismatch'
  | 'cashflow_missing_in_app'
  | 'cashflow_missing_in_broker'
  | 'cashflow_amount_mismatch'
  | 'cashflow_match_ambiguous'
  | 'cashflow_currency_mismatch'
  | 'cashflow_type_mismatch';

export interface BrokerActivityFinding {
  id: string;
  type: BrokerActivityFindingType;
  subject: string;
  currency?: string;
  brokerValue: number | null;
  appValue: number | null;
  difference?: number;
  confidence: BrokerActivityFindingConfidence;
  brokerReferences: string[];
  appEventIds: string[];
  brokerAt?: number;
  appAt?: number;
  explanation: string;
  missingFields?: string[];
  brokerCurrency?: string;
  appCurrency?: string;
}

export interface BrokerActivityReconciliationReport {
  status: 'matched' | 'differences' | 'partial' | 'unavailable';
  comparedAt: number;
  brokerExecutionCount: number;
  appExecutionCount: number;
  brokerCashflowCount: number;
  appCashflowCount: number;
  matchedExecutionCount: number;
  /** Legacy app-authored closed-sale summaries matched without inventing buy events. */
  legacyClosedSaleCount: number;
  matchedLegacyClosedSaleCount: number;
  matchedLegacyExecutionCount: number;
  matchedCashflowCount: number;
  findings: BrokerActivityFinding[];
  warnings: string[];
}

export interface BrokerReconciliationFindingState {
  findings: BrokerActivityFinding[];
  warnings: string[];
  sourceDataIncomplete: boolean;
  confidence: BrokerActivityFindingConfidence;
}

export function makeFinding(
  finding: Omit<BrokerActivityFinding, 'confidence'>,
  confidence: BrokerActivityFindingConfidence
): BrokerActivityFinding {
  return { ...finding, confidence };
}

/** Preserve the existing status precedence: unavailable, then partial, then discrepancies. */
export function classifyReconciliationStatus(input: {
  executionStatus: ReconciliationFeedStatus;
  cashflowStatus: ReconciliationFeedStatus;
  appHistoryStatus: ReconciliationFeedStatus;
  sourceDataIncomplete: boolean;
  hasFindings: boolean;
}): BrokerActivityReconciliationReport['status'] {
  const unavailable = input.executionStatus === 'unavailable' &&
    input.cashflowStatus === 'unavailable';
  if (unavailable) return 'unavailable';

  const partial = input.executionStatus !== 'complete' ||
    input.cashflowStatus !== 'complete' ||
    input.appHistoryStatus !== 'complete' ||
    input.sourceDataIncomplete;
  if (partial) return 'partial';
  return input.hasFindings ? 'differences' : 'matched';
}

export function assembleBrokerActivityReconciliationReport(input: {
  comparedAt: number;
  executionStatus: ReconciliationFeedStatus;
  cashflowStatus: ReconciliationFeedStatus;
  appHistoryStatus: ReconciliationFeedStatus;
  sourceDataIncomplete: boolean;
  brokerExecutionCount: number;
  appExecutionCount: number;
  brokerCashflowCount: number;
  appCashflowCount: number;
  matchedExecutionCount: number;
  legacyClosedSaleCount: number;
  matchedLegacyClosedSaleCount: number;
  matchedLegacyExecutionCount: number;
  matchedCashflowCount: number;
  findings: BrokerActivityFinding[];
  warnings: string[];
}): BrokerActivityReconciliationReport {
  return {
    status: classifyReconciliationStatus({
      executionStatus: input.executionStatus,
      cashflowStatus: input.cashflowStatus,
      appHistoryStatus: input.appHistoryStatus,
      sourceDataIncomplete: input.sourceDataIncomplete,
      hasFindings: input.findings.length > 0
    }),
    comparedAt: input.comparedAt,
    // Source counts include malformed, unclassified and duplicate received rows.
    brokerExecutionCount: input.brokerExecutionCount,
    appExecutionCount: input.appExecutionCount,
    brokerCashflowCount: input.brokerCashflowCount,
    appCashflowCount: input.appCashflowCount,
    matchedExecutionCount: input.matchedExecutionCount,
    legacyClosedSaleCount: input.legacyClosedSaleCount,
    matchedLegacyClosedSaleCount: input.matchedLegacyClosedSaleCount,
    matchedLegacyExecutionCount: input.matchedLegacyExecutionCount,
    matchedCashflowCount: input.matchedCashflowCount,
    findings: input.findings,
    warnings: [...new Set(input.warnings)]
  };
}
