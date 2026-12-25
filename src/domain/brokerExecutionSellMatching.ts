import type { BrokerExecutionNormalizationResult } from './brokerReconciliationNormalization';
import { eventSide } from './brokerReconciliationNormalization';
import { matchBrokerExecutionSide, type BrokerExecutionMatchingOptions, type BrokerExecutionMatchingResult } from './brokerExecutionMatchingCore';

/** Match SELL fills and the verified legacy closed-sale fallback only. */
export function matchBrokerSellExecutions(
  normalized: BrokerExecutionNormalizationResult,
  options: BrokerExecutionMatchingOptions
): BrokerExecutionMatchingResult {
  return matchBrokerExecutionSide({
    ...normalized,
    uniqueBrokerRows: normalized.uniqueBrokerRows.filter(row => row.side === 'sell'),
    appExecutions: normalized.appExecutions.filter(event => eventSide(event) === 'sell'),
    findings: [],
    warnings: []
  }, options);
}
