import { describe, expect, it } from 'vitest';
import {
  decodePortfolioStateSnapshotJson,
  encodePortfolioStateSnapshotJson
} from './portfolioStateStorageCodec.ts';

describe('portfolio state storage codec', () => {
  it('keeps small and legacy-compatible snapshots as ordinary JSON', () => {
    const json = JSON.stringify({
      balance: -125.5,
      positions: { AAPL: { ticker: 'AAPL', shares: 4 } }
    });

    expect(encodePortfolioStateSnapshotJson(json)).toBe(json);
    expect(decodePortfolioStateSnapshotJson(json)).toBe(json);
  });

  it('round-trips large transaction journals and reduces a mobile localStorage snapshot', () => {
    const state = {
      activeView: 'COMBINED',
      balance: -24_159.08,
      positions: {
        GOOGL: {
          ticker: 'GOOGL',
          shares: 74,
          tranches: Array.from({ length: 6 }, (_, index) => ({
            id: `tranche-${index}`,
            qty: 10 + index,
            price: 291.2 + index,
            date: '2026-11-16',
            buyCommission: 1.5
          }))
        }
      },
      transactionEvents: Array.from({ length: 20_000 }, (_, index) => ({
        id: `event-${index}`,
        type: 'trade.buy',
        ticker: 'GOOGL',
        effectiveAt: 1_760_000_000_000 + index,
        quantity: 2,
        positionQuantityDelta: 2,
        cashDelta: -582.4,
        unitPrice: 291.2,
        grossAmount: 582.4,
        fees: 1.5,
        source: 'portfolio-terminal',
        actor: { type: 'user', id: 'admin' },
        metadata: { note: 'Repeated transaction journal event with stable field names for compression tests.' }
      })),
      displayNote: 'Հայաստան — Портфель 📈'
    };
    const json = JSON.stringify(state);
    const encoded = encodePortfolioStateSnapshotJson(json);

    expect(encoded).not.toBe(json);
    expect(encoded.startsWith('pt-state-lzss-v1:')).toBe(true);
    expect(encoded.length * 2).toBeLessThan(5 * 1024 * 1024);
    expect(JSON.parse(decodePortfolioStateSnapshotJson(encoded))).toEqual(state);
  }, 30_000);

  it('round-trips high-entropy JSON without expanding its stored size', () => {
    let seed = 0x12345678;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const noise = Array.from({ length: 80_000 }, () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return alphabet[seed & 0x3f];
    }).join('');
    const json = JSON.stringify({ noise });

    const encoded = encodePortfolioStateSnapshotJson(json);
    expect(encoded.length).toBeLessThanOrEqual(json.length);
    expect(JSON.parse(decodePortfolioStateSnapshotJson(encoded))).toEqual({ noise });
  });

  it('rejects truncated or malformed compressed snapshots instead of returning partial JSON', () => {
    expect(() => decodePortfolioStateSnapshotJson('pt-state-lzss-v1:AAAA')).toThrow();
    expect(() => decodePortfolioStateSnapshotJson('pt-state-lzss-v1:not-base64')).toThrow();
  });
});
