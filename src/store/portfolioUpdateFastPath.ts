import type { PortfolioState } from '../types/portfolio';
import type { PortfolioStoreChangeSource } from './portfolioStore';

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameRecordExcept(
  previous: unknown,
  next: unknown,
  volatileKeys: ReadonlySet<string>
): boolean {
  if (!isRecord(previous) || !isRecord(next)) return previous === next;
  const previousKeys = Object.keys(previous).filter(key => !volatileKeys.has(key)).sort();
  const nextKeys = Object.keys(next).filter(key => !volatileKeys.has(key)).sort();
  return previousKeys.length === nextKeys.length &&
    previousKeys.every((key, index) => key === nextKeys[index] && Object.is(previous[key], next[key]));
}

function sameRecordListExcept(
  previous: unknown,
  next: unknown,
  volatileKeys: ReadonlySet<string>
): boolean {
  if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) return false;
  return previous.every((item, index) => sameRecordExcept(item, next[index], volatileKeys));
}

function samePositionMapExcept(previous: unknown, next: unknown): boolean {
  if (!isRecord(previous) || !isRecord(next)) return false;
  const previousKeys = Object.keys(previous).sort();
  const nextKeys = Object.keys(next).sort();
  if (previousKeys.length !== nextKeys.length) return false;
  const volatile = new Set([
    'currentPrice', 'quoteUpdatedAt', 'quoteRequestStartedAt',
    'quoteRequestSequence', 'quoteSource', 'quoteDetails', 'lastTradeAt'
  ]);
  return previousKeys.every((ticker, index) =>
    ticker === nextKeys[index] && sameRecordExcept(previous[ticker], next[ticker], volatile)
  );
}

function sameCashCushionExceptQuotes(previous: unknown, next: unknown): boolean {
  if (!isRecord(previous) || !isRecord(next)) return false;
  const volatile = new Set([
    'holdings', 'price', 'currentPrice', 'quoteUpdatedAt',
    'quoteRequestStartedAt', 'quoteRequestSequence', 'quoteSource', 'quoteDetails'
  ]);
  const previousKeys = Object.keys(previous).filter(key => !volatile.has(key)).sort();
  const nextKeys = Object.keys(next).filter(key => !volatile.has(key)).sort();
  if (previousKeys.length !== nextKeys.length ||
      !previousKeys.every((key, index) => key === nextKeys[index] && Object.is(previous[key], next[key]))) {
    return false;
  }
  const quoteKeys = new Set([
    'price', 'currentPrice', 'quoteUpdatedAt', 'quoteRequestStartedAt',
    'quoteRequestSequence', 'quoteSource', 'quoteDetails'
  ]);
  return sameRecordListExcept(previous.holdings, next.holdings, quoteKeys);
}

function sameGuestSnapshotExceptQuotes(previous: unknown, next: unknown): boolean {
  if (previous === next) return true;
  if (!isRecord(previous) || !isRecord(next)) return false;
  const previousKeys = Object.keys(previous).filter(key => key !== 'tranches').sort();
  const nextKeys = Object.keys(next).filter(key => key !== 'tranches').sort();
  if (previousKeys.length !== nextKeys.length ||
      !previousKeys.every((key, index) => key === nextKeys[index] && Object.is(previous[key], next[key]))) {
    return false;
  }
  return sameRecordListExcept(previous.tranches, next.tranches, new Set([
    'marketPrice', 'marketValue', 'quoteDetails'
  ]));
}

function sameTopLevelExcept(
  previous: PortfolioState,
  next: PortfolioState,
  volatileKeys: ReadonlySet<string>
): boolean {
  const previousRecord = previous as unknown as RecordValue;
  const nextRecord = next as unknown as RecordValue;
  const previousKeys = Object.keys(previousRecord).filter(key => !volatileKeys.has(key)).sort();
  const nextKeys = Object.keys(nextRecord).filter(key => !volatileKeys.has(key)).sort();
  return previousKeys.length === nextKeys.length &&
    previousKeys.every((key, index) =>
      key === nextKeys[index] && Object.is(previousRecord[key], nextRecord[key])
    );
}

/**
 * Fast-path only narrowly defined quote metadata or display-only changes.
 * Unknown fields and every accounting-bearing field must remain identical;
 * uncertain candidates fall back to full normalization and journal parity.
 */
export function canUsePortfolioUpdateFastPath(
  previous: PortfolioState,
  next: PortfolioState,
  source: PortfolioStoreChangeSource
): boolean {
  if (source === 'live-quote') {
    const volatileTopLevel = new Set([
      'positions', 'cashCushion', 'cashStocks', 'guestPortfolioSnapshot'
    ]);
    return sameTopLevelExcept(previous, next, volatileTopLevel) &&
      samePositionMapExcept(previous.positions, next.positions) &&
      sameCashCushionExceptQuotes(previous.cashCushion, next.cashCushion) &&
      sameRecordListExcept(previous.cashStocks, next.cashStocks, new Set([
        'price', 'currentPrice', 'quoteUpdatedAt', 'quoteRequestStartedAt',
        'quoteRequestSequence', 'quoteSource', 'quoteDetails'
      ])) &&
      sameGuestSnapshotExceptQuotes(previous.guestPortfolioSnapshot, next.guestPortfolioSnapshot);
  }

  if (source === 'derived') {
    // Only display/navigation projections may bypass normalization. Durable or
    // unknown derived fields remain on the full validation path.
    return sameTopLevelExcept(previous, next, new Set([
      'activeView', 'selectedTicker', 'performanceValuations'
    ]));
  }

  return false;
}
