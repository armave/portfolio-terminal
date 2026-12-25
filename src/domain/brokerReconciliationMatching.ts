import type { PortfolioTransactionEvent } from '../types/portfolioTransaction';
import {
  currency,
  eventAmount,
  hasExplicitSignedCashflowAmount,
  hasSameKnownCurrency,
  number,
  ticker,
  type BrokerCashflowNormalizationResult,
  type BrokerExecutionNormalizationResult,
  type NormalizedCashflow
} from './brokerReconciliationNormalization';
import { makeFinding, type BrokerReconciliationFindingState } from './brokerReconciliationFindings';
import { matchBrokerBuyExecutions } from './brokerExecutionBuyMatching';
import { matchBrokerSellExecutions } from './brokerExecutionSellMatching';
import type { BrokerExecutionMatchingOptions, BrokerExecutionMatchingResult } from './brokerExecutionMatchingCore';

export type { BrokerExecutionMatchingOptions, BrokerExecutionMatchingResult } from './brokerExecutionMatchingCore';

/**
 * Match buy and sell evidence independently. The side-specific helpers share
 * the deterministic matching core but cannot consume the opposite side's rows.
 */
export function matchBrokerExecutions(
  normalized: BrokerExecutionNormalizationResult,
  options: BrokerExecutionMatchingOptions
): BrokerExecutionMatchingResult {
  const buys = matchBrokerBuyExecutions(normalized, options);
  const sells = matchBrokerSellExecutions(normalized, options);
  return {
    findings: [...buys.findings, ...sells.findings],
    warnings: [...new Set([...buys.warnings, ...sells.warnings])],
    sourceDataIncomplete: buys.sourceDataIncomplete || sells.sourceDataIncomplete,
    confidence: buys.confidence === 'provisional' || sells.confidence === 'provisional'
      ? 'provisional'
      : 'confirmed',
    matchedExecutionCount: buys.matchedExecutionCount + sells.matchedExecutionCount,
    matchedLegacyClosedSaleCount: sells.matchedLegacyClosedSaleCount,
    matchedLegacyExecutionCount: sells.matchedLegacyExecutionCount
  };
}

export interface BrokerCashflowMatchingOptions {
  maxTimingDifference: number;
  amountTolerance: number;
}

export interface BrokerCashflowMatchingResult extends BrokerReconciliationFindingState {
  matchedCashflowCount: number;
}

/** Match broker cashflows to app-authored evidence without changing cash balances. */
export function matchBrokerCashflows(
  normalized: BrokerCashflowNormalizationResult,
  options: BrokerCashflowMatchingOptions
): BrokerCashflowMatchingResult {
  const brokerCashflows: NormalizedCashflow[] = normalized.brokerCashflows;
  const appCashflows = normalized.appCashflows;
  const findings = [...normalized.findings];
  const warnings = [...normalized.warnings];
  let sourceDataIncomplete = normalized.sourceDataIncomplete;
  let confidence = normalized.confidence;
  const brokerCashflowAbsenceEvidenceComplete = normalized.brokerCashflowAbsenceEvidenceComplete;
  const appCashflowAbsenceEvidenceComplete = normalized.appCashflowAbsenceEvidenceComplete;
  const { maxTimingDifference, amountTolerance } = options;
  const unmatchedCashflowBroker = new Set(brokerCashflows.map((_, index) => index));
  let matchedCashflowCount = 0;
  const unmatchedCashflowApp = new Set(appCashflows.map((_, index) => index));
  const ambiguousCashflowAppIndices = new Set<number>();
  const ambiguousCashflowBrokerIndices = new Set<number>();

  const selectUniqueClosestCashflowCandidate = (
    brokerIndex: number,
    broker: NormalizedCashflow,
    candidates: Array<{
      index: number;
      event: PortfolioTransactionEvent;
      appAmount: number | null;
      timeDelta: number;
    }>
  ): { candidate: typeof candidates[number] | null; ambiguous: boolean } => {
    if (candidates.length === 0) return { candidate: null, ambiguous: false };
    const ranked = [...candidates].sort((a, b) =>
      a.timeDelta - b.timeDelta || a.event.id.localeCompare(b.event.id)
    );
    const bestTimeDelta = ranked[0].timeDelta;
    const tied = ranked.filter(candidate => Math.abs(candidate.timeDelta - bestTimeDelta) <= 1e-9);
    const bestAlreadyAmbiguous = ambiguousCashflowAppIndices.has(ranked[0].index);
    if (tied.length > 1 || bestAlreadyAmbiguous) {
      sourceDataIncomplete = true;
      confidence = 'provisional';
      ambiguousCashflowBrokerIndices.add(brokerIndex);
      tied.forEach(candidate => ambiguousCashflowAppIndices.add(candidate.index));
      const appEventIds = [...new Set(tied.map(candidate => candidate.event.id))].sort();
      const findingId = `cashflow-match-ambiguous:${broker.id}:${appEventIds.join('|')}`;
      if (!findings.some(finding => finding.id === findingId)) {
        findings.push(makeFinding({
          id: findingId,
          type: 'cashflow_match_ambiguous',
          subject: broker.type,
          currency: broker.currency || undefined,
          brokerValue: broker.amount,
          appValue: null,
          brokerReferences: [broker.id],
          appEventIds,
          brokerAt: broker.at ?? undefined,
          explanation: 'More than one app-authored cashflow is an equally strong fallback match for this broker cashflow. No candidate was selected.'
        }, 'provisional'));
      }
      warnings.push('A broker cashflow has multiple equally strong app fallback candidates; manual review is required.');
      return { candidate: null, ambiguous: true };
    }
    return { candidate: ranked[0], ambiguous: false };
  };

  for (let brokerIndex = 0; brokerIndex < brokerCashflows.length; brokerIndex += 1) {
    if (ambiguousCashflowBrokerIndices.has(brokerIndex)) continue;
    const broker = brokerCashflows[brokerIndex];
    const brokerAt = broker.at;
    // Without a provider timestamp, no temporal fallback candidate is safe.
    // The source row remains counted and absence claims stay suppressed.
    if (brokerAt === null) continue;
    // Keep earlier ambiguous candidates visible so a second broker row cannot
    // claim one of them as a unique match merely because another row was seen first.
    const availableAppIndices = [...unmatchedCashflowApp];

    const signedDirectionCandidates = availableAppIndices.map(index => {
      const event = appCashflows[index];
      const appAmount = eventAmount(event);
      return {
        index,
        event,
        appAmount,
        timeDelta: Math.abs(event.effectiveAt - brokerAt)
      };
    }).filter(candidate =>
      candidate.event.type === broker.type &&
      hasSameKnownCurrency(broker.currency, candidate.event.currency) &&
      candidate.appAmount !== null &&
      hasExplicitSignedCashflowAmount(candidate.event) &&
      Math.abs(Math.abs(candidate.appAmount) - Math.abs(broker.amount)) <= amountTolerance &&
      candidate.timeDelta <= maxTimingDifference &&
      Math.sign(candidate.appAmount) !== 0 &&
      Math.sign(broker.amount) !== 0 &&
      Math.sign(candidate.appAmount) !== Math.sign(broker.amount)
    );
    const directionSelection = selectUniqueClosestCashflowCandidate(
      brokerIndex, broker, signedDirectionCandidates
    );
    if (directionSelection.ambiguous) continue;
    if (directionSelection.candidate) {
      const selected = directionSelection.candidate;
      unmatchedCashflowBroker.delete(brokerIndex);
      unmatchedCashflowApp.delete(selected.index);
      findings.push(makeFinding({
        id: `cashflow-direction:${broker.id}:${selected.event.id}`,
        type: 'cashflow_direction_mismatch',
        subject: broker.type,
        currency: broker.currency || undefined,
        brokerValue: broker.amount,
        appValue: selected.appAmount,
        difference: broker.amount - (selected.appAmount ?? 0),
        brokerReferences: [broker.id],
        appEventIds: [selected.event.id],
        brokerAt: broker.at ?? undefined,
        appAt: selected.event.effectiveAt,
        explanation: 'The broker and app record opposite signed cash movements for the same cashflow. No balance adjustment was made.'
      }, confidence));
      continue;
    }

    const exactCandidates = availableAppIndices.map(index => {
      const event = appCashflows[index];
      const appAmount = eventAmount(event);
      return {
        index,
        event,
        appAmount,
        timeDelta: Math.abs(event.effectiveAt - brokerAt)
      };
    }).filter(candidate =>
      candidate.event.type === broker.type &&
      (!candidate.event.cashflowCategory || candidate.event.cashflowCategory === broker.category) &&
      hasSameKnownCurrency(broker.currency, candidate.event.currency) &&
      candidate.appAmount !== null &&
      Math.abs(Math.abs(candidate.appAmount) - Math.abs(broker.amount)) <= amountTolerance &&
      candidate.timeDelta <= maxTimingDifference
    );
    const exactSelection = selectUniqueClosestCashflowCandidate(brokerIndex, broker, exactCandidates);
    if (exactSelection.ambiguous) continue;
    if (exactSelection.candidate) {
      unmatchedCashflowBroker.delete(brokerIndex);
      unmatchedCashflowApp.delete(exactSelection.candidate.index);
      matchedCashflowCount += 1;
      continue;
    }

    const classificationCandidates = availableAppIndices.map(index => {
      const event = appCashflows[index];
      const appAmount = eventAmount(event);
      return {
        index,
        event,
        appAmount,
        timeDelta: Math.abs(event.effectiveAt - brokerAt)
      };
    }).filter(candidate =>
      (candidate.event.type !== broker.type || (candidate.event.cashflowCategory && candidate.event.cashflowCategory !== broker.category)) &&
      hasSameKnownCurrency(broker.currency, candidate.event.currency) &&
      candidate.appAmount !== null &&
      Math.abs(Math.abs(candidate.appAmount) - Math.abs(broker.amount)) <= amountTolerance &&
      candidate.timeDelta <= maxTimingDifference
    );
    const classificationSelection = selectUniqueClosestCashflowCandidate(
      brokerIndex, broker, classificationCandidates
    );
    if (classificationSelection.ambiguous) continue;
    if (classificationSelection.candidate) {
      const selected = classificationSelection.candidate;
      unmatchedCashflowBroker.delete(brokerIndex);
      unmatchedCashflowApp.delete(selected.index);
      findings.push(makeFinding({
        id: `cashflow-type:${broker.id}:${selected.event.id}`,
        type: 'cashflow_type_mismatch',
        subject: broker.type,
        currency: broker.currency || undefined,
        brokerValue: broker.amount,
        appValue: selected.appAmount,
        brokerReferences: [broker.id],
        appEventIds: [selected.event.id],
        brokerAt: broker.at ?? undefined,
        appAt: selected.event.effectiveAt,
        explanation: 'The broker and app classify the same cashflow differently.'
      }, confidence));
      continue;
    }

    const amountMismatchCandidates = availableAppIndices.map(index => {
      const event = appCashflows[index];
      const appAmount = eventAmount(event);
      return {
        index,
        event,
        appAmount,
        timeDelta: Math.abs(event.effectiveAt - brokerAt)
      };
    }).filter(candidate =>
      candidate.event.type === broker.type &&
      hasSameKnownCurrency(broker.currency, candidate.event.currency) &&
      candidate.appAmount !== null &&
      Math.abs(Math.abs(candidate.appAmount) - Math.abs(broker.amount)) > amountTolerance &&
      candidate.timeDelta <= maxTimingDifference
    );
    const amountSelection = selectUniqueClosestCashflowCandidate(
      brokerIndex, broker, amountMismatchCandidates
    );
    if (amountSelection.ambiguous) continue;
    if (amountSelection.candidate) {
      const selected = amountSelection.candidate;
      unmatchedCashflowBroker.delete(brokerIndex);
      unmatchedCashflowApp.delete(selected.index);
      findings.push(makeFinding({
        id: `cashflow-amount:${broker.id}:${selected.event.id}`,
        type: 'cashflow_amount_mismatch',
        subject: broker.type,
        currency: broker.currency || undefined,
        brokerValue: broker.amount,
        appValue: selected.appAmount,
        difference: broker.amount - (selected.appAmount ?? 0),
        brokerReferences: [broker.id],
        appEventIds: [selected.event.id],
        brokerAt: broker.at ?? undefined,
        appAt: selected.event.effectiveAt,
        explanation: 'The broker and app cashflow amounts differ; no balance adjustment was made.'
      }, confidence));
      continue;
    }

    const currencyMismatchCandidates = availableAppIndices.map(index => {
      const event = appCashflows[index];
      const appAmount = eventAmount(event);
      return {
        index,
        event,
        appAmount,
        timeDelta: Math.abs(event.effectiveAt - brokerAt)
      };
    }).filter(candidate =>
      candidate.event.type === broker.type &&
      candidate.appAmount !== null &&
      Math.abs(Math.abs(candidate.appAmount) - Math.abs(broker.amount)) <= amountTolerance &&
      Boolean(currency(candidate.event.currency)) &&
      Boolean(broker.currency) &&
      currency(candidate.event.currency) !== broker.currency &&
      candidate.timeDelta <= maxTimingDifference
    );
    const currencySelection = selectUniqueClosestCashflowCandidate(
      brokerIndex, broker, currencyMismatchCandidates
    );
    if (currencySelection.ambiguous) continue;
    if (currencySelection.candidate) {
      const selected = currencySelection.candidate;
      unmatchedCashflowBroker.delete(brokerIndex);
      unmatchedCashflowApp.delete(selected.index);
      findings.push(makeFinding({
        id: `cashflow-currency:${broker.id}:${selected.event.id}`,
        type: 'cashflow_currency_mismatch',
        subject: broker.type,
        currency: broker.currency || undefined,
        brokerValue: broker.amount,
        appValue: selected.appAmount,
        brokerReferences: [broker.id],
        appEventIds: [selected.event.id],
        brokerAt: broker.at ?? undefined,
        appAt: selected.event.effectiveAt,
        explanation: 'The broker and app cashflow records use different currencies; no conversion was attempted.'
      }, confidence));
    }
  }
  for (const index of brokerCashflowAbsenceEvidenceComplete && appCashflowAbsenceEvidenceComplete ? unmatchedCashflowBroker : []) {
    if (ambiguousCashflowBrokerIndices.has(index)) continue;
    const row = brokerCashflows[index];
    findings.push(makeFinding({
      id: `cashflow-unmatched-broker:${row.id}`,
      type: 'cashflow_missing_in_app',
      subject: row.type,
      currency: row.currency || undefined,
      brokerValue: row.amount,
      appValue: null,
      brokerReferences: [row.id],
      appEventIds: [],
      brokerAt: row.at ?? undefined,
      explanation: 'No corresponding app-authored cashflow event was found in the available journal.'
    }, confidence));
  }
  for (const index of brokerCashflowAbsenceEvidenceComplete && appCashflowAbsenceEvidenceComplete ? unmatchedCashflowApp : []) {
    if (ambiguousCashflowAppIndices.has(index)) continue;
    const row = appCashflows[index];
    findings.push(makeFinding({
      id: `cashflow-unmatched-app:${row.id}`,
      type: 'cashflow_missing_in_broker',
      subject: row.type,
      currency: currency(row.currency) || undefined,
      brokerValue: null,
      appValue: eventAmount(row),
      brokerReferences: [],
      appEventIds: [row.id],
      appAt: row.effectiveAt,
      explanation: 'No corresponding broker cashflow was found in the available provider history.'
    }, confidence));
  }
  return {
    findings,
    warnings,
    sourceDataIncomplete,
    confidence,
    matchedCashflowCount
  };
}
