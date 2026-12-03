import { describe, expect, it } from 'vitest';
import {
  createFreedomMarketDepthBook,
  FreedomMarketDepthOutOfSyncError,
  groupFreedomMarketDepthByPrice,
  MAX_FREEDOM_MARKET_DEPTH_LEVELS_PER_SIDE,
  sanitizeFreedomMarketDepth
} from './freedomMarketDepth.js';

describe('TradeNet Market Depth accumulator', () => {

  it('unwraps the documented dom envelope and seeds the initial combined book before deltas', () => {
    const book = createFreedomMarketDepthBook('GOOGL.US');
    const initialRows = [
      ...Array.from({ length: 10 }, (_, k) => ({
        k, p: 291.2 + k * 0.01, q: 10 + k, s: 'S'
      })),
      ...Array.from({ length: 10 }, (_, index) => ({
        k: index + 10, p: 291.1 - index * 0.01, q: 20 + index, s: 'B'
      }))
    ];

    expect(book.apply({
      dom: [{
        n: 0,
        i: 'GOOGL.US',
        min_step: 0.01,
        step_price: 0,
        del: [],
        ins: initialRows,
        upd: [],
        cnt: 20
      }]
    })).toBe(1);

    // The next provider message is wrapped in the same dom[] envelope.
    expect(book.apply({
      dom: [{
        n: 1,
        i: 'GOOGL.US',
        del: [
          { k: 9, p: initialRows[9].p, s: 'S' },
          { k: 9, p: initialRows[10].p, s: 'B' }
        ],
        ins: [
          { k: 0, p: 291.21, q: 25, s: 'S' },
          { k: 10, p: 291.11, q: 25, s: 'B' }
        ],
        upd: [{ k: 11, p: initialRows[11].p, q: 28, s: 'B' }],
        cnt: 20
      }]
    })).toBe(1);

    const snapshot = book.snapshot();
    expect(snapshot.sequence).toBe(1);
    expect(snapshot.updateCount).toBe(2);
    expect(snapshot).toMatchObject({
      providerLevelCount: 20,
      providerBidRowCount: 10,
      providerAskRowCount: 10,
      initialSequence: 0,
      initialReportedDepth: 20,
      initialRawInsertionCount: 20,
      initialAcceptedInsertionCount: 20,
      initialRejectedInsertionCount: 0,
      initialBidInsertionCount: 10,
      initialAskInsertionCount: 10
    });
    expect(snapshot.asks[0]).toMatchObject({ position: 0, price: 291.21, quantity: 25 });
    expect(snapshot.bids[0]).toMatchObject({ position: 10, price: 291.11, quantity: 28 });
    expect(snapshot.bids).toHaveLength(10);
    expect(snapshot.asks).toHaveLength(10);
  });

  it('preserves TradeNet feed level separately from combined order-book row depth', () => {
    const book = createFreedomMarketDepthBook('AAPL.US');
    book.apply({
      i: 'AAPL.US',
      n: 0,
      level: 3,
      cnt: 2,
      ins: [
        { k: 0, p: 101, q: 5, s: 'S' },
        { k: 1, p: 100, q: 7, s: 'B' }
      ]
    });

    expect(book.snapshot()).toMatchObject({
      providerFeedLevel: 3,
      reportedDepth: 2,
      providerLevelCount: 2
    });

    // TradeNet documents that an omitted level means level 1, including later updates.
    book.apply({
      i: 'AAPL.US',
      n: 1,
      upd: [{ k: 1, p: 100, q: 8, s: 'B' }]
    });
    expect(book.snapshot()).toMatchObject({
      providerFeedLevel: 1,
      reportedDepth: 2,
      providerLevelCount: 2
    });
  });

  it('rejects malformed TradeNet feed-level metadata', () => {
    const book = createFreedomMarketDepthBook('AAPL.US');
    expect(() => book.apply({
      i: 'AAPL.US',
      level: 1.5,
      ins: []
    })).toThrow(/feed level was invalid/);
  });

  it('accepts numeric-string positions/prices/quantities and numeric or boolean side markers', () => {
    const book = createFreedomMarketDepthBook('GOOGL.US');
    book.apply({
      i: 'GOOGL.US',
      n: '0',
      cnt: '4',
      min_step: '0.01',
      ins: [
        { k: '0', p: '101.10', q: '10', s: 'S' },
        { k: '1', p: '101.00', q: '11', s: -1 },
        { k: '2', p: '100.90', q: '12', s: 1 },
        { k: '3', p: '100.80', q: '13', s: true }
      ]
    });

    expect(book.snapshot()).toMatchObject({
      sequence: 0,
      reportedDepth: 4,
      minStep: 0.01,
      providerLevelCount: 4,
      providerBidRowCount: 2,
      providerAskRowCount: 2,
      initialRawInsertionCount: 4,
      initialAcceptedInsertionCount: 4,
      initialRejectedInsertionCount: 0,
      bids: [
        { position: 2, price: 100.9, quantity: 12 },
        { position: 3, price: 100.8, quantity: 13 }
      ],
      asks: [
        { position: 0, price: 101.1, quantity: 10 },
        { position: 1, price: 101, quantity: 11 }
      ]
    });

    book.apply({
      i: 'GOOGL.US',
      n: '1',
      cnt: '4',
      del: [
        { k: '1', p: '101.00', s: -1 },
        { k: '1', p: '100.90', s: 1 }
      ],
      ins: [
        { k: '1', p: '101.20', q: '14', s: false },
        { k: '2', p: '100.95', q: '15', s: 1 }
      ],
      upd: [{ k: '3', p: '100.80', q: '14', s: true }]
    });

    expect(book.snapshot()).toMatchObject({
      sequence: 1,
      reportedDepth: 4,
      providerLevelCount: 4,
      providerBidRowCount: 2,
      providerAskRowCount: 2,
      bids: [
        { position: 2, price: 100.95, quantity: 15 },
        { position: 3, price: 100.8, quantity: 14 }
      ],
      asks: [
        { position: 0, price: 101.1, quantity: 10 },
        { position: 1, price: 101.2, quantity: 14 }
      ]
    });
  });

  it('uses m as the current DomInfoBlock sequence counter', () => {
    const book = createFreedomMarketDepthBook('GOOGL.US');
    book.apply({
      m: 0,
      i: 'GOOGL.US',
      cnt: 3,
      ins: [
        { p: 337.84, s: 'S', q: 114, k: 0 },
        { p: 337.8, s: 'B', q: 65, k: 1 },
        { p: 300, s: 'B', q: 1, k: 2 }
      ]
    });

    expect(book.snapshot()).toMatchObject({
      sequence: 0,
      reportedDepth: 3,
      providerLevelCount: 3,
      providerBidRowCount: 2,
      providerAskRowCount: 1
    });

    book.apply({
      m: 1,
      i: 'GOOGL.US',
      cnt: 3,
      del: [{ p: 337.8, k: 1 }],
      ins: [{ p: 337.81, s: 'B', q: 24, k: 1 }],
      upd: [{ p: 337.84, s: 'S', q: 74, k: 0 }]
    });

    expect(book.snapshot()).toMatchObject({
      sequence: 1,
      reportedDepth: 3,
      providerLevelCount: 3,
      providerBidRowCount: 2,
      providerAskRowCount: 1,
      asks: [{ position: 0, price: 337.84, quantity: 74 }],
      bids: [
        { position: 1, price: 337.81, quantity: 24 },
        { position: 2, price: 300, quantity: 1 }
      ]
    });

    expect(() => book.apply({
      m: 3,
      i: 'GOOGL.US',
      cnt: 3,
      upd: [{ p: 337.83, s: 'S', q: 80, k: 0 }]
    })).toThrow(/sequence gap/);
  });

  it('supports an array containing one or more dom envelopes', () => {
    const book = createFreedomMarketDepthBook('AAPL.US');
    const applied = book.apply([
      { dom: [{ n: 0, i: 'AAPL.US', ins: [{ k: 0, p: 101, q: 5, s: 'S' }] }] },
      { dom: [{ n: 1, i: 'AAPL.US', ins: [{ k: 1, p: 100, q: 4, s: 'B' }] }] }
    ]);
    expect(applied).toBe(2);
    expect(book.snapshot().asks).toEqual([{ position: 0, price: 101, quantity: 5 }]);
    expect(book.snapshot().bids).toEqual([{ position: 1, price: 100, quantity: 4 }]);
  });

  it('applies position-only deletion before insertion and update in one packet', () => {
    const book = createFreedomMarketDepthBook('GOOGL.US');
    book.apply({
      i: 'GOOGL.US',
      n: 0,
      cnt: 2,
      ins: [
        { k: 0, p: 291.44, q: 10, s: 'S' },
        { k: 1, p: 291.42, q: 20, s: 'B' }
      ]
    });

    book.apply({
      i: 'GOOGL.US',
      n: 1,
      del: [{ k: 0 }],
      ins: [{ k: 0, p: 291.48, q: 12, s: 'S' }],
      upd: [{ k: 1, p: 291.42, q: 24, s: 'B' }]
    });

    expect(book.snapshot()).toMatchObject({
      sequence: 1,
      deletionsApplied: 1,
      insertionsApplied: 3,
      rowUpdatesApplied: 1,
      asks: [{ position: 0, price: 291.48, quantity: 12 }],
      bids: [{ position: 1, price: 291.42, quantity: 24 }]
    });
  });

  it('accepts a numeric deletion position and keeps subsequent global positions aligned', () => {
    const book = createFreedomMarketDepthBook('GOOGL.US');
    book.apply({
      i: 'GOOGL.US',
      n: 0,
      ins: [
        { k: 0, p: 291.44, q: 10, s: 'S' },
        { k: 1, p: 291.42, q: 20, s: 'B' }
      ]
    });

    book.apply({
      i: 'GOOGL.US',
      n: 1,
      del: [0],
      ins: [{ k: 0, p: 291.48, q: 12, s: 'S' }],
      upd: [{ k: 1, p: 291.42, q: 24, s: 'B' }]
    });

    expect(book.snapshot()).toMatchObject({
      sequence: 1,
      deletionsApplied: 1,
      asks: [{ position: 0, price: 291.48, quantity: 12 }],
      bids: [{ position: 1, price: 291.42, quantity: 24 }]
    });
  });

  it('uses one global position space and shifts both sides on insertions and deletions', () => {
    const book = createFreedomMarketDepthBook('AAPL.US');
    book.apply({
      i: 'AAPL.US',
      n: 0,
      cnt: 6,
      ins: [
        { k: 0, p: 101, q: 11, s: 'S' },
        { k: 1, p: 102, q: 22, s: 'S' },
        { k: 2, p: 103, q: 33, s: 'S' },
        { k: 3, p: 100, q: 10, s: 'B' },
        { k: 4, p: 99, q: 20, s: 'B' },
        { k: 5, p: 98, q: 30, s: 'B' }
      ]
    });
    book.apply({
      i: 'AAPL.US', n: 1, cnt: 7,
      ins: [{ k: 0, p: 100.5, q: 12, s: 'S' }]
    });
    book.apply({
      i: 'AAPL.US',
      n: 2,
      cnt: 6,
      del: [
        { k: 2, p: 102, s: 'S' },
        { k: 3, p: 100, s: 'B' }
      ],
      ins: [{ k: 3, p: 100.25, q: 13, s: 'B' }]
    });

    const snapshot = book.snapshot();
    expect(snapshot).toMatchObject({
      sequence: 2,
      reportedDepth: 6,
      updateCount: 3,
      insertionsApplied: 8,
      rowUpdatesApplied: 0,
      deletionsApplied: 2,
      asks: [
        { position: 0, price: 100.5, quantity: 12 },
        { position: 1, price: 101, quantity: 11 },
        { position: 2, price: 103, quantity: 33 }
      ],
      bids: [
        { position: 3, price: 100.25, quantity: 13 },
        { position: 4, price: 99, quantity: 20 },
        { position: 5, price: 98, quantity: 30 }
      ]
    });
    expect(snapshot.asks[0].price - snapshot.bids[0].price).toBeCloseTo(0.25, 8);
  });

  it('applies batched deletes, inserts, and updates in TradeNet documented order', () => {
    const book = createFreedomMarketDepthBook('AAPL.US');
    book.apply({
      i: 'AAPL.US',
      n: 0,
      cnt: 7,
      ins: [
        { k: 0, p: 101, q: 11, s: 'S' },
        { k: 1, p: 102, q: 22, s: 'S' },
        { k: 2, p: 103, q: 33, s: 'S' },
        { k: 3, p: 100, q: 10, s: 'B' },
        { k: 4, p: 99, q: 20, s: 'B' },
        { k: 5, p: 98, q: 30, s: 'B' },
        { k: 6, p: 97, q: 40, s: 'B' }
      ]
    });
    book.apply({
      i: 'AAPL.US',
      n: 1,
      cnt: 7,
      del: [
        { k: 1, p: 102, s: 'S' },
        { k: 4, p: 98, s: 'B' }
      ],
      ins: [
        { k: 0, p: 100.75, q: 8, s: 'S' },
        { k: 4, p: 99.5, q: 15, s: 'B' }
      ],
      upd: [
        { k: 3, p: 100, q: 12, s: 'B' },
        { k: 4, p: 99.5, q: 16, s: 'B' }
      ]
    });

    expect(book.snapshot()).toMatchObject({
      sequence: 1,
      updateCount: 2,
      reportedDepth: 7,
      providerLevelCount: 7,
      insertionsApplied: 9,
      rowUpdatesApplied: 2,
      deletionsApplied: 2,
      asks: [
        { position: 0, price: 100.75, quantity: 8 },
        { position: 1, price: 101, quantity: 11 },
        { position: 2, price: 103, quantity: 33 }
      ],
      bids: [
        { position: 3, price: 100, quantity: 12 },
        { position: 4, price: 99.5, quantity: 16 },
        { position: 5, price: 99, quantity: 20 },
        { position: 6, price: 97, quantity: 40 }
      ]
    });
  });

  it('rejects sequence gaps, missing positions, side mismatches, and symbol mismatches', () => {
    const sequenceBook = createFreedomMarketDepthBook('AAPL.US');
    sequenceBook.apply({
      i: 'AAPL.US',
      n: 1,
      ins: [
        { k: 0, p: 101, q: 1, s: 'S' },
        { k: 1, p: 100, q: 1, s: 'B' }
      ]
    });
    expect(() => sequenceBook.apply({
      i: 'AAPL.US',
      n: 3,
      upd: [{ k: 1, p: 99, q: 2, s: 'B' }]
    })).toThrow(/sequence gap/);

    const mismatchBook = createFreedomMarketDepthBook('AAPL.US');
    mismatchBook.apply({
      i: 'AAPL.US',
      n: 1,
      ins: [
        { k: 0, p: 101, q: 1, s: 'S' },
        { k: 1, p: 100, q: 1, s: 'B' }
      ]
    });
    expect(() => mismatchBook.apply({
      i: 'AAPL.US',
      n: 2,
      upd: [{ k: 1, p: 99, q: 2, s: 'S' }]
    })).toThrow(/update side mismatch at k=1: incoming=S@99, existing=B@100, n=2.*history=\[n1\[d:;i:0:S@101,1:B@100;u:\]/);
    expect(() => mismatchBook.apply({
      i: 'MSFT.US',
      n: 2,
      ins: []
    })).toThrow(/requested symbol/);
    expect(() => mismatchBook.apply({
      i: 'AAPL.US',
      n: 2,
      ins: [{ k: 4, p: 98, q: 1, s: 'B' }]
    })).toThrow(/missing book position/);
  });

  it('limits each displayed side to the safety cap', () => {
    const book = createFreedomMarketDepthBook('AAPL.US');
    const levels = Array.from({ length: MAX_FREEDOM_MARKET_DEPTH_LEVELS_PER_SIDE }, (_, k) => ({
      k, p: 2000 - k, q: 1, s: 'B'
    }));
    book.apply({ i: 'AAPL.US', ins: levels });
    book.apply(Array.from({ length: 20 }, () => ({
      i: 'AAPL.US',
      ins: [{ k: 1000, p: 900, q: 1, s: 'B' }]
    })));
    expect(book.snapshot().bids).toHaveLength(MAX_FREEDOM_MARKET_DEPTH_LEVELS_PER_SIDE);
  });

  it('aggregates quantities at identical prices and returns price-ranked levels', () => {
    const grouped = groupFreedomMarketDepthByPrice({
      symbol: 'AAPL.US',
      bids: [
        { position: 3, price: 100, quantity: 2 },
        { position: 4, price: 100, quantity: 3 },
        { position: 5, price: 99.5, quantity: 4 }
      ],
      asks: [
        { position: 0, price: 101, quantity: 1 },
        { position: 1, price: 101, quantity: 6 },
        { position: 2, price: 101.5, quantity: 2 }
      ]
    });
    expect(grouped.bids).toEqual([
      { position: 0, price: 100, quantity: 5 },
      { position: 1, price: 99.5, quantity: 4 }
    ]);
    expect(grouped.asks).toEqual([
      { position: 0, price: 101, quantity: 7 },
      { position: 1, price: 101.5, quantity: 2 }
    ]);
  });


  it('applies deletes and repeated-position inserts in the exact provider order', () => {
    const book = createFreedomMarketDepthBook('AAPL.US');
    book.apply({
      i: 'AAPL.US',
      n: 0,
      cnt: 4,
      ins: [
        { k: 0, p: 102, q: 1, s: 'S' },
        { k: 1, p: 101, q: 1, s: 'S' },
        { k: 2, p: 100, q: 1, s: 'B' },
        { k: 3, p: 99, q: 1, s: 'B' }
      ]
    });

    book.apply({
      i: 'AAPL.US',
      n: 1,
      cnt: 2,
      del: [{ k: 1, p: 101 }, { k: 2, p: 99 }]
    });
    expect(book.snapshot()).toMatchObject({
      sequence: 1,
      providerLevelCount: 2,
      asks: [{ position: 0, price: 102, quantity: 1 }],
      bids: [{ position: 1, price: 100, quantity: 1 }]
    });

    book.apply({
      i: 'AAPL.US',
      n: 2,
      cnt: 4,
      ins: [
        { k: 1, p: 100.25, q: 2, s: 'B' },
        { k: 1, p: 100.5, q: 3, s: 'B' }
      ]
    });
    expect(book.snapshot()).toMatchObject({
      sequence: 2,
      providerLevelCount: 4,
      bids: [
        { position: 1, price: 100.5, quantity: 3 },
        { position: 2, price: 100.25, quantity: 2 },
        { position: 3, price: 100, quantity: 1 }
      ]
    });
  });

  it('rejects deletion/update price mismatches and provider cnt inconsistencies as out-of-sync', () => {
    const deletionBook = createFreedomMarketDepthBook('AAPL.US');
    deletionBook.apply({
      i: 'AAPL.US',
      n: 0,
      cnt: 2,
      ins: [
        { k: 0, p: 101, q: 1, s: 'S' },
        { k: 1, p: 100, q: 1, s: 'B' }
      ]
    });

    let deletionError;
    try {
      deletionBook.apply({ i: 'AAPL.US', n: 1, cnt: 1, del: [{ k: 1, p: 99 }] });
    } catch (error) {
      deletionError = error;
    }
    expect(deletionError).toBeInstanceOf(FreedomMarketDepthOutOfSyncError);
    expect((deletionError as { code?: string }).code).toBe('BOOK_OUT_OF_SYNC');

    const updateBook = createFreedomMarketDepthBook('AAPL.US');
    updateBook.apply({
      i: 'AAPL.US',
      n: 0,
      cnt: 2,
      ins: [
        { k: 0, p: 101, q: 1, s: 'S' },
        { k: 1, p: 100, q: 1, s: 'B' }
      ]
    });
    expect(() => updateBook.apply({
      i: 'AAPL.US',
      n: 1,
      cnt: 2,
      upd: [{ k: 1, p: 99.5, q: 2, s: 'B' }]
    })).toThrow(FreedomMarketDepthOutOfSyncError);

    const countBook = createFreedomMarketDepthBook('AAPL.US');
    expect(() => countBook.apply({
      i: 'AAPL.US',
      n: 0,
      cnt: 3,
      ins: [
        { k: 0, p: 101, q: 1, s: 'S' },
        { k: 1, p: 100, q: 1, s: 'B' }
      ]
    })).toThrow(/row count mismatch/);
  });

  it('replaces the previous book when TradeNet sends a new n=0 snapshot', () => {
    const book = createFreedomMarketDepthBook('AAPL.US');
    book.apply({
      i: 'AAPL.US',
      n: 0,
      cnt: 2,
      ins: [
        { k: 0, p: 101, q: 1, s: 'S' },
        { k: 1, p: 100, q: 1, s: 'B' }
      ]
    });
    book.apply({
      i: 'AAPL.US',
      n: 1,
      cnt: 3,
      ins: [{ k: 1, p: 100.5, q: 2, s: 'B' }]
    });
    expect(book.snapshot().providerLevelCount).toBe(3);

    book.apply({
      i: 'AAPL.US',
      n: 0,
      cnt: 2,
      ins: [
        { k: 0, p: 102, q: 3, s: 'S' },
        { k: 1, p: 101, q: 4, s: 'B' }
      ]
    });
    expect(book.snapshot()).toMatchObject({
      sequence: 0,
      updateCount: 1,
      reportedDepth: 2,
      initialSequence: 0,
      initialRawInsertionCount: 2,
      providerLevelCount: 2,
      asks: [{ position: 0, price: 102, quantity: 3 }],
      bids: [{ position: 1, price: 101, quantity: 4 }]
    });
  });

  it('keeps sanitized output free of raw broker and account fields', () => {
    const sanitized = sanitizeFreedomMarketDepth({
      i: 'AAPL.US',
      n: 1,
      ins: [
        { k: 0, p: 100, q: 1, s: 'S', account_id: 'private' },
        { k: 1, p: 99, q: 2, s: 'B' }
      ]
    }, 'AAPL.US');
    expect(sanitized.bids).toEqual([{ position: 1, price: 99, quantity: 2 }]);
    expect(sanitized.asks).toEqual([{ position: 0, price: 100, quantity: 1 }]);
    expect(JSON.stringify(sanitized)).not.toContain('private');
  });
});
