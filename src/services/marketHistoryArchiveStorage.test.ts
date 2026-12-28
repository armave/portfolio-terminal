import { describe, expect, it } from 'vitest';
import {
  loadMarketHistoryArchive,
  saveMarketHistoryArchive
} from './marketHistoryArchiveStorage';
import type { MarketHistoryArchiveEntry } from './marketHistoryArchive';

const secureStorageAvailable = typeof indexedDB !== 'undefined' && Boolean(globalThis.crypto?.subtle);
const archive: MarketHistoryArchiveEntry[] = [{
  schemaVersion: 1,
  instrument: {
    id: 'EQUITY:US:AAPL',
    symbol: 'AAPL',
    exchange: 'US',
    assetType: 'EQUITY',
    quoteCurrency: 'USD',
    aliases: [],
    providerSymbols: {}
  },
  interval: '1D',
  provider: 'FINNHUB',
  receivedAt: 1_800_000_100_000,
  quality: 'complete',
  coverageRanges: [{ startAt: 1_799_000_000_000, endAt: 1_800_000_000_000 }],
  points: [{ timestamp: 1_800_000_000_000, price: 100, open: 99, high: 102, low: 98 }],
  issues: []
}];

describe('account-scoped encrypted market history storage', () => {
  it.skipIf(!secureStorageAvailable)('round-trips in the owning device scope without leaking to another scope', async () => {
    const scopeA = 'market-history-storage-test-account-a';
    const scopeB = 'market-history-storage-test-account-b';

    await expect(saveMarketHistoryArchive(archive, scopeA)).resolves.toBe(true);
    await expect(loadMarketHistoryArchive(scopeA)).resolves.toEqual(archive);
    await expect(loadMarketHistoryArchive(scopeB)).resolves.toEqual([]);
  });

  it.skipIf(!secureStorageAvailable)('merges concurrent stale snapshots instead of losing another instrument series', async () => {
    const scope = 'market-history-storage-test-concurrent';
    const otherInstrument: MarketHistoryArchiveEntry = {
      ...archive[0],
      instrument: {
        ...archive[0].instrument,
        id: 'EQUITY:US:MSFT',
        symbol: 'MSFT'
      },
      points: [{ timestamp: 1_800_000_000_000, price: 200, open: 199, high: 202, low: 198 }]
    };

    await Promise.all([
      saveMarketHistoryArchive(archive, scope),
      saveMarketHistoryArchive([otherInstrument], scope)
    ]);

    const saved = await loadMarketHistoryArchive(scope);
    expect(saved.map(entry => entry.instrument.id)).toEqual([
      'EQUITY:US:AAPL',
      'EQUITY:US:MSFT'
    ]);
  });
});
