import type { PortfolioTransactionEvent } from '../types/portfolioTransaction';
import {
  currency,
  eventAmount,
  eventSide,
  hasExplicitSignedCashflowAmount,
  hasSameKnownCurrency,
  number,
  text,
  ticker,
  type BrokerCashflowNormalizationResult,
  type BrokerExecutionNormalizationResult,
  type NormalizedCashflow,
  type NormalizedExecution
} from './brokerReconciliationNormalization';
import { makeFinding, type BrokerReconciliationFindingState } from './brokerReconciliationFindings';
import { buildBrokerExecutionCandidateGraph, getExecutionMissingFields } from './brokerExecutionCandidateGraph';
import { resolveBrokerExecutionAmbiguities } from './brokerExecutionAmbiguity';
import { matchBrokerLegacyClosedSales } from './brokerExecutionLegacyClosedSales';

export interface BrokerExecutionMatchingOptions {
  timeTolerance: number;
  maxTimingDifference: number;
  quantityTolerance: number;
  amountTolerance: number;
  priceTolerance: number;
}

export interface BrokerExecutionMatchingResult extends BrokerReconciliationFindingState {
  matchedExecutionCount: number;
  matchedLegacyClosedSaleCount: number;
  matchedLegacyExecutionCount: number;
}

export function matchBrokerExecutionSide(
  normalized: BrokerExecutionNormalizationResult,
  options: BrokerExecutionMatchingOptions
): BrokerExecutionMatchingResult {
  const uniqueBrokerRows = normalized.uniqueBrokerRows;
  const appExecutions = normalized.appExecutions;
  const legacyClosedSales = normalized.legacyClosedSales;
  const {
    maxTimingDifference,
    quantityTolerance,
    amountTolerance,
    priceTolerance
  } = options;
  const candidateGraph = buildBrokerExecutionCandidateGraph({
    uniqueBrokerRows,
    appExecutions,
    options,
    initialState: {
      findings: normalized.findings,
      warnings: normalized.warnings,
      sourceDataIncomplete: normalized.sourceDataIncomplete,
      confidence: normalized.confidence
    }
  });
  const ambiguityState = resolveBrokerExecutionAmbiguities({
    candidatesByBroker: candidateGraph.candidatesByBroker,
    uniqueBrokerRows,
    appExecutions,
    ambiguousBrokerIndices: candidateGraph.ambiguousBrokerIndices,
    ambiguousAppIndices: candidateGraph.ambiguousAppIndices,
    initialState: candidateGraph
  });
  const candidatesByBroker = candidateGraph.candidatesByBroker;
  let unmatchedBroker = new Set(candidateGraph.unmatchedBroker);
  const unmatchedApp = candidateGraph.unmatchedApp;
  const ambiguousBrokerIndices = ambiguityState.ambiguousBrokerIndices;
  const ambiguousAppIndices = ambiguityState.ambiguousAppIndices;
  const findings = ambiguityState.findings;
  const warnings = ambiguityState.warnings;
  let sourceDataIncomplete = ambiguityState.sourceDataIncomplete;
  let confidence = ambiguityState.confidence;
  const brokerExecutionAbsenceEvidenceComplete = normalized.brokerExecutionAbsenceEvidenceComplete;
  const appExecutionAbsenceEvidenceComplete = normalized.appExecutionAbsenceEvidenceComplete;
  const matchedPairs: Array<{ broker: NormalizedExecution; app: PortfolioTransactionEvent }> = [];

  // Resolve only unambiguous pairs in stable score order. Any ambiguous row
  // remains unconsumed and is excluded from absence-based findings.
  const orderedCandidates = [...candidatesByBroker.entries()]
    .filter(([brokerIndex]) => !ambiguousBrokerIndices.has(brokerIndex))
    .flatMap(([, candidates]) => candidates.filter(candidate =>
      !ambiguousAppIndices.has(candidate.index)
    ))
    .sort((a, b) =>
      b.score - a.score ||
      a.broker.id.localeCompare(b.broker.id) ||
      a.event.id.localeCompare(b.event.id)
    );
  for (const candidate of orderedCandidates) {
    if (!unmatchedBroker.has(candidate.brokerIndex) || !unmatchedApp.has(candidate.index)) continue;
    unmatchedBroker.delete(candidate.brokerIndex);
    unmatchedApp.delete(candidate.index);
    matchedPairs.push({ broker: candidate.broker, app: candidate.event });

    const matchedAppCurrency = currency(candidate.event.currency);
    if (candidate.broker.currency && matchedAppCurrency &&
      candidate.broker.currency !== matchedAppCurrency) {
      findings.push(makeFinding({
        id: `execution-currency:${candidate.broker.id}:${candidate.event.id}`,
        type: 'execution_currency_mismatch',
        subject: `${candidate.broker.ticker} ${candidate.broker.side.toUpperCase()}`,
        brokerValue: null,
        appValue: null,
        brokerCurrency: candidate.broker.currency,
        appCurrency: matchedAppCurrency,
        brokerReferences: [candidate.broker.id],
        appEventIds: [candidate.event.id],
        brokerAt: candidate.broker.at ?? undefined,
        appAt: candidate.event.effectiveAt,
        explanation: 'The broker and app transaction use different execution currencies; no FX conversion was attempted.'
      }, confidence));
    }

    if (candidate.quantityComparable && !candidate.quantityMatch) {
      findings.push(makeFinding({
        id: `execution-quantity:${candidate.broker.id}:${candidate.event.id}`,
        type: 'execution_quantity_mismatch',
        subject: `${candidate.broker.ticker} ${candidate.broker.side.toUpperCase()}`,
        currency: candidate.broker.currency || undefined,
        brokerValue: candidate.broker.quantity,
        appValue: number(candidate.event.quantity),
        difference: candidate.broker.quantity - number(candidate.event.quantity)!,
        brokerReferences: [candidate.broker.id],
        appEventIds: [candidate.event.id],
        brokerAt: candidate.broker.at ?? undefined,
        appAt: candidate.event.effectiveAt,
        explanation: 'The broker fill quantity differs from the app transaction quantity.'
      }, confidence));
    }
    if (candidate.priceComparable && !candidate.priceMatch) {
      findings.push(makeFinding({
        id: `execution-price:${candidate.broker.id}:${candidate.event.id}`,
        type: 'execution_price_mismatch',
        subject: `${candidate.broker.ticker} ${candidate.broker.side.toUpperCase()}`,
        currency: candidate.broker.currency || undefined,
        brokerValue: candidate.broker.price,
        appValue: number(candidate.event.unitPrice),
        difference: candidate.broker.price! - number(candidate.event.unitPrice)!,
        brokerReferences: [candidate.broker.id],
        appEventIds: [candidate.event.id],
        brokerAt: candidate.broker.at ?? undefined,
        appAt: candidate.event.effectiveAt,
        explanation: 'The broker execution price differs from the app transaction price.'
      }, confidence));
    }

    const appFee = number(candidate.event.fees);
    const brokerFeeCurrency = candidate.broker.feeCurrency || candidate.broker.currency;
    const appFeeCurrency = currency(candidate.event.feeCurrency) || currency(candidate.event.currency);
    if (candidate.event.type !== 'trade.sell' && candidate.broker.fee !== null && appFee !== null &&
      brokerFeeCurrency && appFeeCurrency && brokerFeeCurrency !== appFeeCurrency) {
      findings.push(makeFinding({
        id: `execution-fee-currency:${candidate.broker.id}:${candidate.event.id}`,
        type: 'execution_fee_currency_mismatch',
        subject: `${candidate.broker.ticker} ${candidate.broker.side.toUpperCase()}`,
        currency: brokerFeeCurrency,
        brokerValue: Math.abs(candidate.broker.fee),
        appValue: Math.abs(appFee),
        brokerReferences: [candidate.broker.id],
        appEventIds: [candidate.event.id],
        brokerAt: candidate.broker.at ?? undefined,
        appAt: candidate.event.effectiveAt,
        explanation: 'The broker and app transaction fees use different currencies; no conversion was attempted.'
      }, confidence));
    }
    if (candidate.event.type !== 'trade.sell' && candidate.broker.fee !== null && appFee !== null &&
      hasSameKnownCurrency(brokerFeeCurrency, appFeeCurrency) &&
      Math.abs(Math.abs(candidate.broker.fee) - Math.abs(appFee)) > amountTolerance) {
      findings.push(makeFinding({
        id: `execution-fee:${candidate.broker.id}:${candidate.event.id}`,
        type: 'execution_fee_mismatch',
        subject: `${candidate.broker.ticker} ${candidate.broker.side.toUpperCase()}`,
        currency: brokerFeeCurrency || undefined,
        brokerValue: Math.abs(candidate.broker.fee),
        appValue: Math.abs(appFee),
        difference: Math.abs(candidate.broker.fee) - Math.abs(appFee),
        brokerReferences: [candidate.broker.id],
        appEventIds: [candidate.event.id],
        brokerAt: candidate.broker.at ?? undefined,
        appAt: candidate.event.effectiveAt,
        explanation: 'The broker commission differs from the app-recorded transaction fee.'
      }, confidence));
    }
    if (!candidate.exactTime && candidate.timeDelta !== null) {
      findings.push(makeFinding({
        id: `execution-time:${candidate.broker.id}:${candidate.event.id}`,
        type: 'execution_timing_difference',
        subject: `${candidate.broker.ticker} ${candidate.broker.side.toUpperCase()}`,
        currency: candidate.broker.currency || undefined,
        brokerValue: candidate.broker.at,
        appValue: candidate.event.effectiveAt,
        difference: candidate.timeDelta,
        brokerReferences: [candidate.broker.id],
        appEventIds: [candidate.event.id],
        brokerAt: candidate.broker.at ?? undefined,
        appAt: candidate.event.effectiveAt,
        explanation: 'The broker and app transaction timestamps differ beyond the normal matching tolerance.'
      }, confidence));
    }

    const missingFields = getExecutionMissingFields(candidate.broker, candidate.event);
    if (missingFields.length > 0) {
      sourceDataIncomplete = true;
      confidence = 'provisional';
      findings.push(makeFinding({
        id: `execution-data-incomplete:${candidate.broker.id}:${candidate.event.id}`,
        type: 'execution_data_incomplete',
        subject: `${candidate.broker.ticker} ${candidate.broker.side.toUpperCase()}`,
        currency: candidate.broker.currency || currency(candidate.event.currency) || undefined,
        brokerValue: candidate.broker.price,
        appValue: number(candidate.event.unitPrice),
        brokerReferences: [candidate.broker.id],
        appEventIds: [candidate.event.id],
        brokerAt: candidate.broker.at ?? undefined,
        appAt: candidate.event.effectiveAt,
        explanation: 'The matched execution is missing one or more source values needed for a complete comparison. Missing values were not treated as zero.',
        missingFields
      }, 'provisional'));
      warnings.push('One or more matched executions lack verifiable price, commission, currency or timestamp evidence; affected comparisons are provisional.');
    }
  }
  // Remaining app and broker rows with same instrument/side/currency/date can
  // represent one app order filled by multiple broker partial executions.
  for (const appIndex of [...unmatchedApp]) {
    if (ambiguousAppIndices.has(appIndex)) continue;
    const app = appExecutions[appIndex];
    const side = eventSide(app);
    const appQuantity = number(app.quantity);
    const appPrice = number(app.unitPrice);
    if (!side || appQuantity === null) continue;
    const candidates = [...unmatchedBroker].filter(index => {
      if (ambiguousBrokerIndices.has(index)) return false;
      const broker = uniqueBrokerRows[index];
      if (!broker.orderId) return false;
      if (broker.ticker !== ticker(app.ticker) || broker.side !== side) return false;
      if (currency(app.currency) && broker.currency && currency(app.currency) !== broker.currency) return false;
      return broker.at === null || Math.abs(broker.at - app.effectiveAt) <= maxTimingDifference;
    });
    const byOrder = new Map<string, number[]>();
    for (const index of candidates) {
      const orderId = uniqueBrokerRows[index].orderId!;
      const group = byOrder.get(orderId) || [];
      group.push(index);
      byOrder.set(orderId, group);
    }
    const matchingOrderGroups = [...byOrder.entries()].filter(([, indices]) => {
      if (indices.length < 2) return false;
      const quantityTotal = indices.reduce((sum, index) => sum + uniqueBrokerRows[index].quantity, 0);
      if (Math.abs(quantityTotal - appQuantity) > quantityTolerance) return false;
      const pricedRows = indices.map(index => uniqueBrokerRows[index]).filter(row => row.price !== null);
      if (appPrice !== null && pricedRows.length === indices.length) {
        const grossTotal = pricedRows.reduce((sum, row) => sum + row.quantity * (row.price ?? 0), 0);
        const weightedPrice = quantityTotal > 0 ? grossTotal / quantityTotal : null;
        if (weightedPrice !== null && Math.abs(weightedPrice - appPrice) > priceTolerance) return false;
      }
      return true;
    });
    const explicitOrderReference = text(app.externalOrderReferenceId);
    const matchingGroups = explicitOrderReference
      ? matchingOrderGroups
        .filter(([orderId]) => orderId === explicitOrderReference)
        .map(([, indices]) => indices)
      : matchingOrderGroups.map(([, indices]) => indices);
    if (matchingGroups.length > 1) {
      sourceDataIncomplete = true;
      confidence = 'provisional';
      findings.push(makeFinding({
        id: `execution-match-ambiguous:${app.id}`,
        type: 'execution_match_ambiguous',
        subject: `${ticker(app.ticker)} ${side.toUpperCase()}`,
        currency: currency(app.currency) || undefined,
        brokerValue: matchingGroups[0].reduce((sum, index) => sum + uniqueBrokerRows[index].quantity, 0),
        appValue: appQuantity,
        brokerReferences: matchingGroups.flatMap(indices => indices.map(index => uniqueBrokerRows[index].id)),
        appEventIds: [app.id],
        appAt: app.effectiveAt,
        explanation: 'More than one broker order has fills that match this app transaction. No order was selected without a unique match.'
      }, 'provisional'));
      matchingGroups.flatMap(indices => indices).forEach(index => ambiguousBrokerIndices.add(index));
      ambiguousAppIndices.add(appIndex);
      warnings.push('More than one broker order has fills that match an app transaction; manual review is required.');
      continue;
    }
    if (matchingGroups.length !== 1) continue;
    const selected = matchingGroups[0];
    selected.forEach(index => {
      unmatchedBroker.delete(index);
      matchedPairs.push({ broker: uniqueBrokerRows[index], app });
    });
    unmatchedApp.delete(appIndex);
    const refs = selected.map(index => uniqueBrokerRows[index].id);
    const selectedFees = selected.map(index => uniqueBrokerRows[index].fee);
    const incompleteFields = [...new Set(selected.flatMap(index =>
      getExecutionMissingFields(uniqueBrokerRows[index], app)
    ))];
    if (incompleteFields.length > 0) {
      sourceDataIncomplete = true;
      confidence = 'provisional';
      findings.push(makeFinding({
        id: `execution-data-incomplete-partial:${app.id}:${refs.slice().sort().join('|')}`,
        type: 'execution_data_incomplete',
        subject: `${ticker(app.ticker)} ${side.toUpperCase()}`,
        currency: currency(app.currency) || undefined,
        brokerValue: null,
        appValue: number(app.quantity),
        brokerReferences: refs.slice().sort(),
        appEventIds: [app.id],
        appAt: app.effectiveAt,
        explanation: 'The matched partial fills are missing one or more source values needed for a complete comparison. Missing values were not treated as zero.',
        missingFields: incompleteFields
      }, 'provisional'));
      warnings.push('One or more matched executions lack verifiable price, commission, currency or timestamp evidence; affected comparisons are provisional.');
    }
    const feesComplete = selectedFees.every((fee): fee is number => fee !== null);
    const totalFees = feesComplete ? selectedFees.reduce((sum, fee) => sum + fee, 0) : null;
    const appFee = number(app.fees);
    if (appFee !== null && totalFees !== null &&
      Math.abs(totalFees - Math.abs(appFee)) > amountTolerance) {
      findings.push(makeFinding({
        id: `partial-fill-fee:${app.id}`,
        type: 'execution_fee_mismatch',
        subject: `${ticker(app.ticker)} ${side.toUpperCase()}`,
        currency: currency(app.feeCurrency) || undefined,
        brokerValue: totalFees,
        appValue: Math.abs(appFee),
        difference: totalFees - Math.abs(appFee),
        brokerReferences: refs,
        appEventIds: [app.id],
        appAt: app.effectiveAt,
        explanation: 'The combined commissions for broker partial fills differ from the app-recorded transaction fee.'
      }, confidence));
    }
  }

  const legacyMatches = matchBrokerLegacyClosedSales({
    uniqueBrokerRows,
    legacyClosedSales,
    unmatchedBroker,
    ambiguousBrokerIndices,
    maxTimingDifference,
    quantityTolerance,
    priceTolerance
  });
  unmatchedBroker = legacyMatches.unmatchedBroker;
  const matchedLegacyClosedSaleCount = legacyMatches.matchedLegacyClosedSaleCount;
  const matchedLegacyExecutionCount = legacyMatches.matchedLegacyExecutionCount;

  for (const index of brokerExecutionAbsenceEvidenceComplete && appExecutionAbsenceEvidenceComplete ? unmatchedBroker : []) {
    if (ambiguousBrokerIndices.has(index)) continue;
    const row = uniqueBrokerRows[index];
    findings.push(makeFinding({
      id: `execution-unmatched-broker:${row.id}`,
      type: 'execution_missing_in_app',
      subject: `${row.ticker} ${row.side.toUpperCase()}`,
      currency: row.currency || undefined,
      brokerValue: row.quantity,
      appValue: null,
      brokerReferences: [row.id],
      appEventIds: [],
      brokerAt: row.at ?? undefined,
      explanation: 'No corresponding app-authored trade was found in the available transaction journal.'
    }, confidence));
  }
  for (const index of brokerExecutionAbsenceEvidenceComplete && appExecutionAbsenceEvidenceComplete ? unmatchedApp : []) {
    if (ambiguousAppIndices.has(index)) continue;
    const row = appExecutions[index];
    findings.push(makeFinding({
      id: `execution-unmatched-app:${row.id}`,
      type: 'execution_missing_in_broker',
      subject: `${ticker(row.ticker)} ${eventSide(row)?.toUpperCase() || ''}`.trim(),
      currency: currency(row.currency) || undefined,
      brokerValue: null,
      appValue: number(row.quantity),
      brokerReferences: [],
      appEventIds: [row.id],
      appAt: row.effectiveAt,
      explanation: 'No corresponding broker execution was found in the available provider history.'
    }, confidence));
  }
  return {
    findings,
    warnings,
    sourceDataIncomplete,
    confidence,
    matchedExecutionCount: matchedPairs.length,
    matchedLegacyClosedSaleCount,
    matchedLegacyExecutionCount
  };
}
