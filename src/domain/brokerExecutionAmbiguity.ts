import type { PortfolioTransactionEvent } from '../types/portfolioTransaction';
import {
  currency,
  eventSide,
  number,
  ticker,
  type NormalizedExecution
} from './brokerReconciliationNormalization';
import { makeFinding, type BrokerReconciliationFindingState } from './brokerReconciliationFindings';
import type { ExecutionMatchCandidate } from './brokerExecutionCandidateGraph';

export interface BrokerExecutionAmbiguityState extends BrokerReconciliationFindingState {
  ambiguousBrokerIndices: Set<number>;
  ambiguousAppIndices: Set<number>;
}

export function resolveBrokerExecutionAmbiguities(input: {
  candidatesByBroker: Map<number, ExecutionMatchCandidate[]>;
  uniqueBrokerRows: NormalizedExecution[];
  appExecutions: PortfolioTransactionEvent[];
  ambiguousBrokerIndices: Set<number>;
  ambiguousAppIndices: Set<number>;
  initialState: BrokerReconciliationFindingState;
}): BrokerExecutionAmbiguityState {
  const {
    candidatesByBroker,
    uniqueBrokerRows,
    appExecutions,
    ambiguousBrokerIndices,
    ambiguousAppIndices,
    initialState
  } = input;
  const findings = [...initialState.findings];
  const warnings = [...initialState.warnings];
  let sourceDataIncomplete = initialState.sourceDataIncomplete;
  let confidence = initialState.confidence;

  // First reserve app events for which one broker execution has equally strong
  // alternatives. Input order and recordedAt are not execution identity.
  for (const [brokerIndex, candidates] of candidatesByBroker) {
    if (ambiguousBrokerIndices.has(brokerIndex) || candidates.length < 2) continue;
    const bestScore = candidates[0].score;
    const tiedBest = candidates.filter(candidate => Math.abs(candidate.score - bestScore) <= 1e-9);
    if (tiedBest.length < 2) continue;

    sourceDataIncomplete = true;
    confidence = 'provisional';
    ambiguousBrokerIndices.add(brokerIndex);
    tiedBest.forEach(candidate => ambiguousAppIndices.add(candidate.index));
    const broker = uniqueBrokerRows[brokerIndex];
    const appEventIds = [...new Set(tiedBest.map(candidate => candidate.event.id))].sort();
    const findingId = `execution-match-ambiguous-fallback:${broker.id}:${appEventIds.join('|')}`;
    if (!findings.some(finding => finding.id === findingId)) {
      findings.push(makeFinding({
        id: findingId,
        type: 'execution_match_ambiguous',
        subject: `${broker.ticker} ${broker.side.toUpperCase()}`,
        currency: broker.currency || undefined,
        brokerValue: broker.quantity,
        appValue: null,
        brokerReferences: [broker.id],
        appEventIds,
        brokerAt: broker.at ?? undefined,
        explanation: 'More than one app-authored transaction is an equally strong fallback match for this broker execution. recordedAt does not establish execution identity, so no candidate was selected.'
      }, 'provisional'));
    }
    warnings.push('A broker execution has multiple equally strong app fallback candidates; manual review is required.');
  }

  // Then detect multiple broker rows competing equally for a single app event.
  const candidatesByApp = new Map<number, ExecutionMatchCandidate[]>();
  for (const [brokerIndex, candidates] of candidatesByBroker) {
    if (ambiguousBrokerIndices.has(brokerIndex)) continue;
    for (const candidate of candidates) {
      const group = candidatesByApp.get(candidate.index) || [];
      group.push(candidate);
      candidatesByApp.set(candidate.index, group);
    }
  }
  for (const [appIndex, candidates] of candidatesByApp) {
    if (ambiguousAppIndices.has(appIndex)) continue;
    const activeCandidates = candidates.filter(candidate =>
      !ambiguousBrokerIndices.has(candidate.brokerIndex)
    );
    if (activeCandidates.length < 2) continue;
    activeCandidates.sort((a, b) =>
      b.score - a.score || a.broker.id.localeCompare(b.broker.id)
    );
    const bestScore = activeCandidates[0].score;
    const tiedBest = activeCandidates.filter(candidate => Math.abs(candidate.score - bestScore) <= 1e-9);
    if (tiedBest.length < 2) continue;

    sourceDataIncomplete = true;
    confidence = 'provisional';
    ambiguousAppIndices.add(appIndex);
    tiedBest.forEach(candidate => ambiguousBrokerIndices.add(candidate.brokerIndex));
    const app = appExecutions[appIndex];
    const brokerReferences = [...new Set(tiedBest.map(candidate => candidate.broker.id))].sort();
    findings.push(makeFinding({
      id: `execution-match-ambiguous-contenders:${app.id}:${brokerReferences.join('|')}`,
      type: 'execution_match_ambiguous',
      subject: `${ticker(app.ticker)} ${eventSide(app)?.toUpperCase() || ''}`.trim(),
      currency: currency(app.currency) || undefined,
      brokerValue: null,
      appValue: number(app.quantity),
      brokerReferences,
      appEventIds: [app.id],
      appAt: app.effectiveAt,
      explanation: 'Multiple broker executions are equally strong candidates for one app transaction. No execution was selected.'
    }, 'provisional'));
    warnings.push('Multiple broker executions are equally plausible for one app transaction; manual review is required.');
  }


  return {
    findings,
    warnings,
    sourceDataIncomplete,
    confidence,
    ambiguousBrokerIndices,
    ambiguousAppIndices
  };
}
