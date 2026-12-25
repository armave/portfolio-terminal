import type { NormalizedExecution, NormalizedLegacyClosedSale } from './brokerReconciliationNormalization';

/** Match verified legacy sale summaries; never infer historical BUY executions. */
export function matchBrokerLegacyClosedSales(input: {
  uniqueBrokerRows: NormalizedExecution[];
  legacyClosedSales: NormalizedLegacyClosedSale[];
  unmatchedBroker: Set<number>;
  ambiguousBrokerIndices: Set<number>;
  maxTimingDifference: number;
  quantityTolerance: number;
  priceTolerance: number;
}): {
  unmatchedBroker: Set<number>;
  matchedLegacyClosedSaleCount: number;
  matchedLegacyExecutionCount: number;
} {
  const {
    uniqueBrokerRows,
    legacyClosedSales,
    ambiguousBrokerIndices,
    maxTimingDifference,
    quantityTolerance,
    priceTolerance
  } = input;
  const unmatchedBroker = new Set(input.unmatchedBroker);

  // Legacy closed-trade summaries pre-date PT-02 journal events. They are
  // app-owned sale evidence, so use them only to match SELL executions with an
  // exact ticker, quantity, price and sale date. Never derive BUY events from
  // their average entry price: it can combine multiple FIFO acquisition lots.
  const unmatchedLegacyClosedSales = new Set(legacyClosedSales.map((_, index) => index));
  let matchedLegacyClosedSaleCount = 0;
  let matchedLegacyExecutionCount = 0;
  const sameUtcDay = (left: number, right: number): boolean => {
    const a = new Date(left);
    const b = new Date(right);
    return a.getUTCFullYear() === b.getUTCFullYear() &&
      a.getUTCMonth() === b.getUTCMonth() && a.getUTCDate() === b.getUTCDate();
  };
  const legacySaleTimeMatches = (broker: NormalizedExecution, sale: NormalizedLegacyClosedSale) =>
    broker.at !== null && (sale.dateOnly
      ? sameUtcDay(broker.at, sale.at)
      : Math.abs(broker.at - sale.at) <= maxTimingDifference);

  // Match unambiguous one-fill/one-sale pairs first. Require both quantity and
  // price: ticker/date alone is not enough to identify a historical execution.
  let foundLegacyPair = true;
  while (foundLegacyPair) {
    foundLegacyPair = false;
    for (const brokerIndex of [...unmatchedBroker]) {
      if (ambiguousBrokerIndices.has(brokerIndex)) continue;
      const broker = uniqueBrokerRows[brokerIndex];
      if (broker.side !== 'sell' || broker.at === null || broker.price === null) continue;
      const candidates = [...unmatchedLegacyClosedSales].filter(saleIndex => {
        const sale = legacyClosedSales[saleIndex];
        return sale.ticker === broker.ticker && legacySaleTimeMatches(broker, sale) &&
          Math.abs(sale.quantity - broker.quantity) <= quantityTolerance &&
          Math.abs(sale.price - broker.price!) <= priceTolerance;
      });
      if (candidates.length !== 1) continue;
      const saleIndex = candidates[0];
      const sale = legacyClosedSales[saleIndex];
      const reverseCandidates = [...unmatchedBroker].filter(candidateIndex => {
        if (ambiguousBrokerIndices.has(candidateIndex)) return false;
        const candidate = uniqueBrokerRows[candidateIndex];
        return candidate.side === 'sell' && candidate.at !== null && candidate.price !== null &&
          candidate.ticker === sale.ticker && legacySaleTimeMatches(candidate, sale) &&
          Math.abs(candidate.quantity - sale.quantity) <= quantityTolerance &&
          Math.abs(candidate.price - sale.price) <= priceTolerance;
      });
      if (reverseCandidates.length !== 1) continue;
      unmatchedBroker.delete(brokerIndex);
      unmatchedLegacyClosedSales.delete(saleIndex);
      matchedLegacyClosedSaleCount += 1;
      matchedLegacyExecutionCount += 1;
      foundLegacyPair = true;
      break;
    }
  }

  // A legacy sell command may be represented by several provider partial fills.
  // Aggregate only when one legacy sale is the sole app summary for that ticker
  // and UTC day and the complete set of same-day broker fills agrees exactly.
  for (const saleIndex of [...unmatchedLegacyClosedSales]) {
    const sale = legacyClosedSales[saleIndex];
    const sameDaySales = legacyClosedSales.filter(other =>
      other.ticker === sale.ticker && sameUtcDay(other.at, sale.at)
    );
    if (sameDaySales.length !== 1) continue;
    const candidates = [...unmatchedBroker].filter(index => {
      const broker = uniqueBrokerRows[index];
      return broker.side === 'sell' && broker.ticker === sale.ticker &&
        broker.at !== null && broker.price !== null && sameUtcDay(broker.at, sale.at);
    });
    if (candidates.length < 2) continue;
    const quantityTotal = candidates.reduce((sum, index) => sum + uniqueBrokerRows[index].quantity, 0);
    if (Math.abs(quantityTotal - sale.quantity) > quantityTolerance) continue;
    const weightedPrice = candidates.reduce((sum, index) => {
      const broker = uniqueBrokerRows[index];
      return sum + broker.quantity * (broker.price ?? 0);
    }, 0) / quantityTotal;
    if (Math.abs(weightedPrice - sale.price) > priceTolerance) continue;
    candidates.forEach(index => unmatchedBroker.delete(index));
    unmatchedLegacyClosedSales.delete(saleIndex);
    matchedLegacyClosedSaleCount += 1;
    matchedLegacyExecutionCount += candidates.length;
  }


  return {
    unmatchedBroker,
    matchedLegacyClosedSaleCount,
    matchedLegacyExecutionCount
  };
}
