import type { PortfolioState } from '../types/portfolio';
import { mergeLiveQuoteDetails } from '../domain/quoteSessionMetadata';

export interface PortfolioLiveQuoteInput {
  price?: number;
  currentPrice?: number;
  quoteUpdatedAt?: number;
  quoteSource?: string;
  quoteDetails?: Record<string, unknown>;
  requestStartedAt?: number;
  requestSequence?: number;
}

export interface PortfolioLiveQuoteResult {
  state: PortfolioState;
  accepted: boolean;
}

/**
 * Build the next canonical portfolio snapshot for one live quote.
 *
 * This is a pure transformation: PortfolioStore still decides whether the
 * returned snapshot passes the live-quote fast-path invariants and publishes
 * it. Request order, provider observation time, websocket arrival order, and
 * app-owned last-trade protection deliberately remain separate checks.
 */
export function applyPortfolioLiveQuote(
  latestState: PortfolioState,
  ticker: string,
  quote: PortfolioLiveQuoteInput,
  receivedAt: number
): PortfolioLiveQuoteResult {
  const clean = ticker.trim().toUpperCase();
  const price = Number(quote.currentPrice ?? quote.price);
  if (!clean || !Number.isFinite(price) || price <= 0) {
    return { state: latestState, accepted: false };
  }

  const requestStartedAt = quote.requestStartedAt ?? receivedAt;
  const quoteUpdatedAt = quote.quoteUpdatedAt ?? receivedAt;
  const quoteSource = quote.quoteSource ?? 'Live quote';
  const positions = { ...(latestState.positions || {}) };
  const position = positions[clean];
  const cashHoldings = [...(latestState.cashCushion?.holdings || [])];
  const hasMatchingCashHolding = cashHoldings.some((holding) => holding.ticker.toUpperCase() === clean);
  const cashStocks = [...(latestState.cashStocks || [])];
  const hasMatchingCashStock = cashStocks.some((holding) => holding.ticker.toUpperCase() === clean);
  const guestPortfolioSnapshot = latestState.guestPortfolioSnapshot;
  const hasMatchingGuestTranche = Boolean(guestPortfolioSnapshot?.tranches.some(
    (tranche) => tranche.ticker.trim().toUpperCase() === clean
  ));
  const latestRequestStartedAt = Math.max(
    Number(position?.quoteRequestStartedAt) || 0,
    ...cashHoldings.filter((holding) => holding.ticker.toUpperCase() === clean)
      .map((holding) => Number(holding.quoteRequestStartedAt) || 0),
    ...cashStocks.filter((holding) => holding.ticker.toUpperCase() === clean)
      .map((holding) => Number(holding.quoteRequestStartedAt) || 0)
  );
  const requestSequence = quote.requestSequence ?? (Number(quote.quoteDetails?.requestSequence) || undefined);
  const latestRequestSequence = Math.max(
    Number(position?.quoteRequestSequence) || 0,
    ...cashHoldings.filter((holding) => holding.ticker.toUpperCase() === clean)
      .map((holding) => Number(holding.quoteRequestSequence) || 0),
    ...cashStocks.filter((holding) => holding.ticker.toUpperCase() === clean)
      .map((holding) => Number(holding.quoteRequestSequence) || 0)
  );
  const latestSourceTimestamp = Math.max(
    Number(position?.quoteDetails?.sourceTimestamp) || 0,
    ...cashHoldings.filter((holding) => holding.ticker.toUpperCase() === clean)
      .map((holding) => Number(holding.quoteDetails?.sourceTimestamp) || 0),
    ...cashStocks.filter((holding) => holding.ticker.toUpperCase() === clean)
      .map((holding) => Number(holding.quoteDetails?.sourceTimestamp) || 0),
    ...(guestPortfolioSnapshot?.tranches || [])
      .filter((tranche) => tranche.ticker.trim().toUpperCase() === clean)
      .map((tranche) => Number(tranche.quoteDetails?.sourceTimestamp) || 0)
  );
  const incomingSourceTimestamp = Number(quote.quoteDetails?.sourceTimestamp) || 0;

  // Request start time is the primary ordering signal. The sequence only
  // breaks ties for requests started in the same millisecond; it can reset
  // across page loads and must never make a later request look older.
  const hasRequestStartTime = quote.requestStartedAt !== undefined;
  const isOlderRequest = hasRequestStartTime
    ? requestStartedAt < latestRequestStartedAt ||
      (requestStartedAt === latestRequestStartedAt &&
        latestRequestSequence > 0 &&
        (requestSequence === undefined || requestSequence < latestRequestSequence))
    : requestSequence !== undefined &&
      latestRequestSequence > 0 &&
      requestSequence < latestRequestSequence;

  if (isOlderRequest) return { state: latestState, accepted: false };

  // Request order protects against async races; source time separately
  // protects against a later response carrying an older market observation.
  // A persistent WebSocket delivers quote events in connection order.
  // Once a new q event arrives, its local arrival order is authoritative:
  // provider ltt timestamps can repeat or regress across reconnects/timezone
  // boundaries, but must not prevent the latest received tick rewriting the
  // ticker's local price and quote metadata. Keep source-time rejection for
  // one-shot HTTP/provider responses, where responses can complete out of order.
  const isLiveWebSocketTick = quote.quoteDetails?.transport === 'websocket';
  if (
    !isLiveWebSocketTick &&
    incomingSourceTimestamp > 0 &&
    latestSourceTimestamp > 0 &&
    incomingSourceTimestamp < latestSourceTimestamp
  ) {
    return { state: latestState, accepted: false };
  }
  if (
    position &&
    quote.requestStartedAt !== undefined &&
    Number(position.lastTradeAt || 0) > quote.requestStartedAt
  ) {
    return { state: latestState, accepted: false };
  }

  const matchingQuoteRecords = [
    ...(position ? [{
      currentPrice: position.currentPrice,
      quoteSource: position.quoteSource,
      quoteUpdatedAt: position.quoteUpdatedAt,
      quoteRequestStartedAt: position.quoteRequestStartedAt,
      quoteRequestSequence: position.quoteRequestSequence
    }] : []),
    ...cashHoldings.filter((holding) => holding.ticker.toUpperCase() === clean).map((holding) => ({
      currentPrice: holding.currentPrice ?? holding.price,
      quoteSource: holding.quoteSource,
      quoteUpdatedAt: holding.quoteUpdatedAt,
      quoteRequestStartedAt: holding.quoteRequestStartedAt,
      quoteRequestSequence: holding.quoteRequestSequence
    })),
    ...cashStocks.filter((holding) => holding.ticker.toUpperCase() === clean).map((holding) => ({
      currentPrice: holding.currentPrice,
      quoteSource: (holding as { quoteSource?: string }).quoteSource,
      quoteUpdatedAt: holding.quoteUpdatedAt,
      quoteRequestStartedAt: holding.quoteRequestStartedAt,
      quoteRequestSequence: holding.quoteRequestSequence
    }))
  ];
  if (
    quote.quoteDetails === undefined &&
    quote.quoteSource &&
    matchingQuoteRecords.length > 0 &&
    matchingQuoteRecords.every((record) =>
      record.currentPrice === price &&
      record.quoteSource === quoteSource &&
      record.quoteUpdatedAt === quoteUpdatedAt &&
      record.quoteRequestStartedAt === requestStartedAt &&
      (requestSequence === undefined || record.quoteRequestSequence === requestSequence)
    ) &&
    (guestPortfolioSnapshot?.tranches || [])
      .filter((tranche) => tranche.ticker.trim().toUpperCase() === clean)
      .every((tranche) =>
        tranche.marketPrice === price &&
        tranche.marketValue === price * tranche.quantity
      )
  ) {
    return { state: latestState, accepted: false };
  }

  const positionQuoteDetails = position
    ? mergeLiveQuoteDetails(position.quoteDetails, quote.quoteDetails)
    : undefined;
  if (position) {
    positions[clean] = {
      ...position,
      currentPrice: price,
      quoteUpdatedAt,
      quoteRequestStartedAt: requestStartedAt,
      ...(requestSequence !== undefined ? { quoteRequestSequence: requestSequence } : {}),
      quoteSource: quote.quoteSource ?? 'Live quote',
      ...(quote.requestStartedAt === undefined && quote.quoteSource === 'Manual'
        ? { lastTradeAt: requestStartedAt }
        : {}),
      ...(positionQuoteDetails ? { quoteDetails: positionQuoteDetails } : {})
    };
  }

  const updatedCashHoldings = cashHoldings.map((holding) => {
    if (holding.ticker.toUpperCase() !== clean) return holding;
    const quoteDetails = mergeLiveQuoteDetails(holding.quoteDetails, quote.quoteDetails);
    return {
      ...holding,
      currentPrice: price,
      price,
      quoteUpdatedAt,
      quoteRequestStartedAt: requestStartedAt,
      ...(requestSequence !== undefined ? { quoteRequestSequence: requestSequence } : {}),
      quoteSource: quote.quoteSource ?? 'Live quote',
      ...(quoteDetails ? { quoteDetails } : {})
    };
  });
  const updatedCashStocks = cashStocks.map((holding) => {
    if (holding.ticker.toUpperCase() !== clean) return holding;
    const quoteDetails = mergeLiveQuoteDetails(holding.quoteDetails, quote.quoteDetails);
    return {
      ...holding,
      currentPrice: price,
      quoteUpdatedAt,
      quoteRequestStartedAt: requestStartedAt,
      ...(requestSequence !== undefined ? { quoteRequestSequence: requestSequence } : {}),
      quoteSource: quote.quoteSource ?? 'Live quote',
      ...(quoteDetails ? { quoteDetails } : {})
    };
  });

  // Guest Balance cards read cashCushion.holdings, while the standalone LOTS
  // desk reads guestPortfolioSnapshot.tranches. Keep both projections on the
  // same accepted quote so LOTS market values do not remain at admin-publish time.
  const updatedGuestPortfolioSnapshot = hasMatchingGuestTranche && guestPortfolioSnapshot
    ? {
      ...guestPortfolioSnapshot,
      tranches: guestPortfolioSnapshot.tranches.map((tranche) => {
        if (tranche.ticker.trim().toUpperCase() !== clean) return tranche;
        const quoteDetails = mergeLiveQuoteDetails(tranche.quoteDetails, quote.quoteDetails);
        return {
          ...tranche,
          marketPrice: price,
          marketValue: price * tranche.quantity,
          ...(quoteDetails ? { quoteDetails } : {})
        };
      })
    }
    : guestPortfolioSnapshot;

  if (!position && !hasMatchingCashHolding && !hasMatchingCashStock && !hasMatchingGuestTranche) {
    return { state: latestState, accepted: false };
  }

  return {
    accepted: true,
    state: {
      ...latestState,
      positions,
      cashStocks: updatedCashStocks,
      ...(updatedGuestPortfolioSnapshot ? { guestPortfolioSnapshot: updatedGuestPortfolioSnapshot } : {}),
      cashCushion: {
        ...(latestState.cashCushion || { freeCash: 0, holdings: [] }),
        holdings: updatedCashHoldings
      }
    }
  };
}
