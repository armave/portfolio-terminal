function mergeLiveTurnoverDetails(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>
): Record<string, unknown> {
  if (!previous) return incoming;

  const previousCurrency = typeof previous.currency === 'string' ? previous.currency.trim() : '';
  const incomingCurrency = typeof incoming.currency === 'string' ? incoming.currency.trim() : '';

  // Currency is instrument metadata, not session data. Keep it when a partial
  // tick omits it, even when the daily turnover baseline must be cleared.
  const next = !incomingCurrency && previousCurrency
    ? { ...incoming, currency: previousCurrency }
    : incoming;

  const hasIncomingTurnover = incoming.volumeValue !== null && incoming.volumeValue !== undefined;
  if (hasIncomingTurnover) return next;

  // Daily turnover and trade time may only roll forward within the same known
  // New York trading-date partition. Calendar dates differ during the overnight
  // session, while the 21:00 transition can change trading dates on one date.
  const previousSessionDate = quoteSessionDate(previous);
  const incomingSessionDate = quoteSessionDate(incoming);
  const sameSession = previousSessionDate !== null &&
    incomingSessionDate !== null &&
    previousSessionDate === incomingSessionDate;
  const hasPreviousTurnover = previous.volumeValue !== null && previous.volumeValue !== undefined &&
    previousCurrency !== '';
  const currencyChanged = Boolean(
    incomingCurrency &&
    previousCurrency &&
    incomingCurrency.toUpperCase() !== previousCurrency.toUpperCase()
  );

  if (!sameSession || !hasPreviousTurnover || currencyChanged) return next;

  return {
    ...next,
    volumeValue: previous.volumeValue,
    currency: incomingCurrency || previousCurrency,
    ...(incoming.lastTradeTime ? {} : previous.lastTradeTime ? { lastTradeTime: previous.lastTradeTime } : {})
  };
}

function finiteQuoteNumber(value: unknown): number | null {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && !value.trim())
  ) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function positiveQuoteNumber(value: unknown): number | null {
  const parsed = finiteQuoteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function readQuoteDatePrefix(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const datePart = /^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/.exec(value.trim())?.[1];
  if (!datePart) return null;
  const parsed = new Date(datePart + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === datePart
    ? datePart
    : null;
}

function quoteTradingDateFromTimestamp(timestamp: number): string | null {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(timestamp));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find(item => item.type === type)?.value ?? '';
  const dateKey = part('year') + '-' + part('month') + '-' + part('day');
  const minutes = Number(part('hour')) * 60 + Number(part('minute'));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !Number.isFinite(minutes)) return null;

  // The post-21:00 window belongs to the following trading date. Calendar
  // weekends are excluded; the after-midnight portion already has that date.
  if (minutes >= 21 * 60 && dateKey >= '2026-12-06') {
    const nextDate = new Date(dateKey + 'T00:00:00.000Z');
    nextDate.setUTCDate(nextDate.getUTCDate() + 1);
    if (nextDate.getUTCDay() > 0 && nextDate.getUTCDay() < 6) {
      return nextDate.toISOString().slice(0, 10);
    }
  }
  return dateKey;
}

function quoteSessionDate(details: Record<string, unknown>): string | null {
  const toTradingDate = (value: unknown): string | null => {
    const rawTimestamp = positiveQuoteNumber(value);
    if (rawTimestamp === null) return null;
    const timestamp = rawTimestamp < 1e12 ? rawTimestamp * 1000 : rawTimestamp;
    return quoteTradingDateFromTimestamp(timestamp);
  };

  return toTradingDate(details.receivedAt) ??
    toTradingDate(details.sourceTimestamp) ??
    readQuoteDatePrefix(details.marketSessionDate) ??
    readQuoteDatePrefix(details.serverTime) ??
    readQuoteDatePrefix(details.lastTradeTime);
}

function mergeLiveQuoteDetails(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown> | undefined,
  previousPrice: unknown,
  nextPrice: number
): Record<string, unknown> | undefined {
  if (!incoming) return previous;

  const next = mergeLiveTurnoverDetails(previous, incoming);
  if (incoming.dailyMoveBaselineVerified === false) {
    delete next.previousClose;
    delete next.change;
    delete next.changePercent;
    return next;
  }

  const incomingPreviousClose = positiveQuoteNumber(incoming.previousClose);
  if (incomingPreviousClose !== null) {
    const change = nextPrice - incomingPreviousClose;
    return {
      ...next,
      previousClose: incomingPreviousClose,
      change,
      changePercent: (change / incomingPreviousClose) * 100
    };
  }

  const incomingChange = finiteQuoteNumber(incoming.change);
  const incomingChangePercent = finiteQuoteNumber(incoming.changePercent);
  if (incomingChange !== null && incomingChangePercent !== null) {
    next.change = incomingChange;
    next.changePercent = incomingChangePercent;
    return next;
  }

  if (!previous) return next;

  const previousSessionDate = quoteSessionDate(previous);
  const incomingSessionDate = quoteSessionDate(incoming);
  if (!previousSessionDate || !incomingSessionDate || previousSessionDate !== incomingSessionDate) {
    return next;
  }

  const previousChange = finiteQuoteNumber(previous.change);
  const priorQuotePrice = positiveQuoteNumber(previous.price) ?? positiveQuoteNumber(previousPrice);
  const previousClose = positiveQuoteNumber(previous.previousClose) ??
    (priorQuotePrice !== null && previousChange !== null
      ? positiveQuoteNumber(priorQuotePrice - previousChange)
      : null);
  if (previousClose === null) return next;

  const change = nextPrice - previousClose;
  return {
    ...next,
    previousClose,
    change,
    changePercent: (change / previousClose) * 100
  };
}

export { mergeLiveQuoteDetails };
