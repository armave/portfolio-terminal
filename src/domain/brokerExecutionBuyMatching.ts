import type { BrokerExecutionNormalizationResult } from './brokerReconciliationNormalization';
import { eventSide } from './brokerReconciliationNormalization';
import { matchBrokerExecutionSide, type BrokerExecutionMatchingOptions, type BrokerExecutionMatchingResult } from './brokerExecutionMatchingCore';

/** Match BUY broker fills only; sell and legacy-sale evidence is excluded. */
export function matchBrokerBuyExecutions(
  normalized: BrokerExecutionNormalizationResult,
  options: BrokerExecutionMatchingOptions
): BrokerExecutionMatchingResult {
  return matchBrokerExecutionSide({
    ...normalized,
    uniqueBrokerRows: normalized.uniqueBrokerRows.filter(row => row.side === 'buy'),
    appExecutions: normalized.appExecutions.filter(event => eventSide(event) === 'buy'),
    legacyClosedSales: []
  }, options);
}
