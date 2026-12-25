import type { PortfolioTransactionEvent } from '../types/portfolioTransaction';
import {
  currency,
  eventSide,
  number,
  text,
  ticker,
  type NormalizedExecution
} from './brokerReconciliationNormalization';
import { makeFinding, type BrokerReconciliationFindingState } from './brokerReconciliationFindings';
import type { BrokerExecutionMatchingOptions } from './brokerExecutionMatchingCore';

export interface ExecutionMatchCandidate {
  brokerIndex: number;
  broker: NormalizedExecution;
  index: number;
  event: PortfolioTransactionEvent;
  quantityMatch: boolean;
  quantityComparable: boolean;
  priceMatch: boolean;
  priceComparable: boolean;
  exactTime: boolean;
  acceptableTime: boolean;
  timeDelta: number | null;
  score: number;
  partialFillAggregateMatch: boolean;
  multipleFillsForOrder: boolean;
  identityMatch: boolean;
  ambiguousUnlinkedFill: boolean;
  ambiguousBrokerReferences: string[];
}

export interface BrokerExecutionCandidateGraph extends BrokerReconciliationFindingState {
  candidatesByBroker: Map<number, ExecutionMatchCandidate[]>;
  unmatchedBroker: Set<number>;
  unmatchedApp: Set<number>;
  ambiguousBrokerIndices: Set<number>;
  ambiguousAppIndices: Set<number>;
}

export function getExecutionMissingFields(
  broker: NormalizedExecution,
  app: PortfolioTransactionEvent
): string[] {
  const missingFields: string[] = [];
  if (number(app.quantity) === null) missingFields.push('App execution quantity');
  if (broker.price === null) missingFields.push('Broker execution price');
  if (number(app.unitPrice) === null) missingFields.push('App execution price');
  if (broker.at === null) missingFields.push('Broker execution timestamp');
  if (!broker.currency) missingFields.push('Broker execution currency');
  if (!currency(app.currency)) missingFields.push('App transaction currency');
  if (app.type !== 'trade.sell') {
    if (broker.fee === null) missingFields.push('Broker execution commission');
    if (number(app.fees) === null) missingFields.push('App transaction commission');
  }
  return missingFields;
}

export function buildBrokerExecutionCandidateGraph(input: {
  uniqueBrokerRows: NormalizedExecution[];
  appExecutions: PortfolioTransactionEvent[];
  options: BrokerExecutionMatchingOptions;
  initialState: BrokerReconciliationFindingState;
}): BrokerExecutionCandidateGraph {
  const { uniqueBrokerRows, appExecutions, options, initialState } = input;
  const {
    timeTolerance,
    maxTimingDifference,
    quantityTolerance,
    priceTolerance
  } = options;
  const findings = [...initialState.findings];
  const warnings = [...initialState.warnings];
  let sourceDataIncomplete = initialState.sourceDataIncomplete;
  let confidence = initialState.confidence;
  const unmatchedBroker = new Set(uniqueBrokerRows.map((_, index) => index));
  const unmatchedApp = new Set(appExecutions.map((_, index) => index));
  const ambiguousBrokerIndices = new Set<number>();
  const ambiguousAppIndices = new Set<number>();

  const compareCandidate = (broker: NormalizedExecution, app: PortfolioTransactionEvent) => {
    const side = eventSide(app);
    if (ticker(app.ticker) !== broker.ticker || side !== broker.side) return false;
    // A stable provider fill reference is an identity constraint, not merely
    // a score bonus. Another nearby fill must never claim this app event.
    const externalReferenceId = text(app.externalReferenceId);
    if (externalReferenceId && externalReferenceId !== broker.id) return false;
    const appCurrency = currency(app.currency);
    if (appCurrency && broker.currency && appCurrency !== broker.currency &&
      externalReferenceId !== broker.id) return false;
    return true;
  };

  const candidatesByBroker = new Map<number, ExecutionMatchCandidate[]>();

  // Build the full candidate graph before consuming any records. This prevents
  // the one-to-one matcher from depending on the provider's array order.
  for (const brokerIndex of unmatchedBroker) {
    const broker = uniqueBrokerRows[brokerIndex];
    const candidates = [...unmatchedApp]
      .map(index => ({ index, event: appExecutions[index] }))
      .filter(candidate => {
        if (!compareCandidate(broker, candidate.event)) return false;
        const appOrderReference = text(candidate.event.externalOrderReferenceId);
        return !appOrderReference ||
          broker.orderId === appOrderReference ||
          text(candidate.event.externalReferenceId) === broker.id;
      })
      .map(candidate => {
        const event = candidate.event;
        const quantity = number(event.quantity);
        const price = number(event.unitPrice);
        const eventAt = event.effectiveAt;
        const timeDelta = broker.at === null ? null : Math.abs(broker.at - eventAt);
        const quantityComparable = quantity !== null;
        const quantityMatch = quantityComparable && Math.abs(quantity! - broker.quantity) <= quantityTolerance;
        const appCurrency = currency(event.currency);
        const priceComparable = broker.price !== null && price !== null &&
          Boolean(broker.currency) && Boolean(appCurrency) && broker.currency === appCurrency;
        const priceMatch = priceComparable && Math.abs(price! - broker.price!) <= priceTolerance;
        const identityMatch = Boolean(text(event.externalReferenceId)) &&
          text(event.externalReferenceId) === broker.id;

        // App trade dates are often recorded at UTC midnight while broker fills
        // carry intraday timestamps. A same-calendar-day date-only event is not
        // a timing discrepancy; explicit app timestamps still use the tolerance.
        const appDate = new Date(eventAt);
        const brokerDate = broker.at === null ? null : new Date(broker.at);
        const validAppDate = Number.isFinite(appDate.getTime());
        const validBrokerDate = brokerDate !== null && Number.isFinite(brokerDate.getTime());
        const appDateOnly = validAppDate && appDate.getUTCHours() === 0 &&
          appDate.getUTCMinutes() === 0 && appDate.getUTCSeconds() === 0 &&
          appDate.getUTCMilliseconds() === 0;
        const sameUtcDay = validBrokerDate && validAppDate &&
          brokerDate!.getUTCFullYear() === appDate.getUTCFullYear() &&
          brokerDate!.getUTCMonth() === appDate.getUTCMonth() &&
          brokerDate!.getUTCDate() === appDate.getUTCDate();
        const exactTime = timeDelta !== null
          ? timeDelta <= timeTolerance || (appDateOnly && sameUtcDay)
          : identityMatch;
        // A timestamp-free fallback is not enough evidence to match two rows.
        // An exact provider fill reference can still identify a pair, but the
        // missing timestamp is exposed as incomplete evidence after matching.
        const fallbackEvidenceAvailable = quantity !== null || priceComparable;
        const acceptableTime = identityMatch || (
          timeDelta !== null &&
          timeDelta <= maxTimingDifference &&
          fallbackEvidenceAvailable
        );

        // Partial fills may only be aggregated within an explicit provider order.
        // Same-symbol/side/time proximity is not enough to prove common order identity.
        const sameGroup = broker.orderId
          ? uniqueBrokerRows.filter(other =>
            other.orderId === broker.orderId &&
            other.ticker === broker.ticker &&
            other.side === broker.side &&
            (!broker.currency || !other.currency || other.currency === broker.currency) &&
            (other.at === null || Math.abs(other.at - eventAt) <= maxTimingDifference)
          )
          : [broker];
        const groupedQuantity = sameGroup.reduce((sum, row) => sum + row.quantity, 0);
        const multipleFillsForOrder = Boolean(broker.orderId) && sameGroup.length > 1;
        const partialFillAggregateMatch = multipleFillsForOrder &&
          quantity !== null && Math.abs(groupedQuantity - quantity) <= quantityTolerance;
        const appOrderReference = text(event.externalOrderReferenceId);
        const otherCandidateExecutions = uniqueBrokerRows.filter(other =>
          other.id !== broker.id &&
          other.ticker === broker.ticker &&
          other.side === broker.side &&
          (!broker.currency || !other.currency || other.currency === broker.currency) &&
          (!appOrderReference || other.orderId === appOrderReference) &&
          (other.at === null || Math.abs(other.at - eventAt) <= maxTimingDifference)
        );
        const ambiguousUnlinkedFill = quantity !== null &&
          Math.abs(quantity - broker.quantity) > quantityTolerance &&
          otherCandidateExecutions.length > 0 &&
          (!broker.orderId || otherCandidateExecutions.some(other => other.orderId !== broker.orderId));
        const ambiguousBrokerReferences = ambiguousUnlinkedFill
          ? [broker.id, ...otherCandidateExecutions.map(other => other.id)]
          : [];
        const score = (identityMatch ? 1_000 : 0) +
          (quantityMatch ? 100 : partialFillAggregateMatch ? -1_000 : 0) +
          (priceMatch ? 30 : 0) + (exactTime ? 20 : 0) +
          (acceptableTime ? 10 : 0) - (timeDelta ?? 0) / Math.max(maxTimingDifference, 1);
        return {
          ...candidate,
          brokerIndex,
          broker,
          quantityMatch,
          quantityComparable,
          priceMatch,
          priceComparable,
          exactTime,
          acceptableTime,
          timeDelta,
          score,
          partialFillAggregateMatch,
          multipleFillsForOrder,
          identityMatch,
          ambiguousUnlinkedFill,
          ambiguousBrokerReferences
        };
      })
      .filter(candidate => {
        if (candidate.ambiguousUnlinkedFill) {
          sourceDataIncomplete = true;
          confidence = 'provisional';
          ambiguousBrokerIndices.add(brokerIndex);
          ambiguousAppIndices.add(candidate.index);
          const brokerReferences = [...new Set(candidate.ambiguousBrokerReferences)].sort();
          const findingId = `execution-match-ambiguous-unlinked:${candidate.event.id}:${brokerReferences.join('|')}`;
          if (!findings.some(finding => finding.id === findingId)) {
            findings.push(makeFinding({
              id: findingId,
              type: 'execution_match_ambiguous',
              subject: `${broker.ticker} ${broker.side.toUpperCase()}`,
              currency: broker.currency || undefined,
              brokerValue: broker.quantity,
              appValue: number(candidate.event.quantity),
              brokerReferences,
              appEventIds: [candidate.event.id],
              brokerAt: broker.at ?? undefined,
              appAt: candidate.event.effectiveAt,
              explanation: 'Multiple nearby broker fills could represent this app transaction, but they do not share a verified order ID. No fills were grouped.'
            }, 'provisional'));
          }
          warnings.push('Multiple nearby broker fills lack a shared verified order ID; partial-fill matching was not attempted.');
        }
        return candidate.acceptableTime && !candidate.ambiguousUnlinkedFill &&
          (!candidate.multipleFillsForOrder || candidate.identityMatch);
      })
      .sort((a, b) => b.score - a.score || a.event.id.localeCompare(b.event.id));
    candidatesByBroker.set(brokerIndex, candidates);
  }


  return {
    candidatesByBroker,
    unmatchedBroker,
    unmatchedApp,
    ambiguousBrokerIndices,
    ambiguousAppIndices,
    findings,
    warnings,
    sourceDataIncomplete,
    confidence
  };
}
