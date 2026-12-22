// @ts-check

export const MAX_FREEDOM_MARKET_DEPTH_LEVELS_PER_SIDE = 1000;
const MAX_BOOK_POSITIONS = MAX_FREEDOM_MARKET_DEPTH_LEVELS_PER_SIDE * 2;
const MAX_UPDATE_ROWS = MAX_BOOK_POSITIONS;

/** @typedef {"B" | "S"} MarketDepthSide */
/** @typedef {{side: MarketDepthSide, position: number, price?: number, quantity?: number}} NormalizedMarketDepthRow */
/** @typedef {{position: number, side?: MarketDepthSide, price?: number, quantity?: number}} NormalizedMarketDepthDeletion */
/** @typedef {{side: MarketDepthSide, position: number, price: number, quantity: number}} MarketDepthBookLevel */
/** @typedef {{position: number, price: number, quantity: number}} MarketDepthSnapshotLevel */
/** @typedef {{sequence: number | "?", del: string, ins: string, upd: string}} RecentMarketDepthUpdate */
/**
 * @typedef {{
 *   symbol: string,
 *   sequence?: number,
 *   reportedDepth?: number,
 *   providerFeedLevel: number,
 *   minStep?: number,
 *   stepPrice?: number,
 *   providerLevelCount: number,
 *   providerBidRowCount: number,
 *   providerAskRowCount: number,
 *   initialSequence?: number,
 *   initialReportedDepth?: number,
 *   initialRawInsertionCount?: number,
 *   initialAcceptedInsertionCount?: number,
 *   initialRejectedInsertionCount?: number,
 *   initialBidInsertionCount?: number,
 *   initialAskInsertionCount?: number,
 *   updateCount: number,
 *   insertionsApplied: number,
 *   rowUpdatesApplied: number,
 *   deletionsApplied: number,
 *   captureDurationMs?: number,
 *   bids: MarketDepthSnapshotLevel[],
 *   asks: MarketDepthSnapshotLevel[]
 * }} FreedomMarketDepthBookSnapshot
 */

/**
 * @param {NormalizedMarketDepthRow | null} row
 * @returns {row is MarketDepthBookLevel}
 */
function isBookLevel(row) {
  return row !== null && typeof row.price === "number" &&
    typeof row.quantity === "number";
}

export class FreedomMarketDepthOutOfSyncError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "FreedomMarketDepthOutOfSyncError";
    /** @type {"BOOK_OUT_OF_SYNC"} */
    this.code = "BOOK_OUT_OF_SYNC";
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @returns {unknown[]} */
function rows(value) {
  return Array.isArray(value) ? value : isRecord(value) ? [value] : [];
}

/**
 * Stateful accumulator for TradeNet's single, shared bid/ask position space.
 * @param {unknown} requestedSymbol
 * @returns {{apply: (payload: unknown) => number, snapshot: (captureDurationMs?: number) => FreedomMarketDepthBookSnapshot, readonly updateCount: number}}
 */
export function createFreedomMarketDepthBook(requestedSymbol) {
  const symbol = String(requestedSymbol || "").trim().toUpperCase();
  if (!symbol) throw new Error("TradeNet market-depth update did not match the requested symbol.");

  // TradeNet k is a global order-book index, not an index local to each side.
  /** @type {Map<number, MarketDepthBookLevel>} */
  const levels = new Map();
  let maxPosition = -1;
  let updateCount = 0;
  /** @type {number | undefined} */
  let sequence;
  /** @type {number | undefined} */
  let reportedDepth;
  // TradeNet documents a missing `level` as feed level 1.
  let providerFeedLevel = 1;
  /** @type {number | undefined} */
  let minStep;
  /** @type {number | undefined} */
  let stepPrice;
  let deletionsApplied = 0;
  let insertionsApplied = 0;
  let rowUpdatesApplied = 0;
  // Retain a compact, bounded update trail so position drift can be traced to the first bad delta.
  /** @type {RecentMarketDepthUpdate[]} */
  const recentUpdates = [];
  /** @type {number | undefined} */
  let initialSequence;
  /** @type {number | undefined} */
  let initialReportedDepth;
  /** @type {number | undefined} */
  let initialRawInsertionCount;
  /** @type {number | undefined} */
  let initialAcceptedInsertionCount;
  /** @type {number | undefined} */
  let initialRejectedInsertionCount;
  /** @type {number | undefined} */
  let initialBidInsertionCount;
  /** @type {number | undefined} */
  let initialAskInsertionCount;

  // TradeNet sends n=0 as a complete replacement snapshot, including after a resubscription.
  const reset = () => {
    levels.clear();
    maxPosition = -1;
    updateCount = 0;
    sequence = undefined;
    reportedDepth = undefined;
    providerFeedLevel = 1;
    minStep = undefined;
    stepPrice = undefined;
    deletionsApplied = 0;
    insertionsApplied = 0;
    rowUpdatesApplied = 0;
    recentUpdates.length = 0;
    initialSequence = undefined;
    initialReportedDepth = undefined;
    initialRawInsertionCount = undefined;
    initialAcceptedInsertionCount = undefined;
    initialRejectedInsertionCount = undefined;
    initialBidInsertionCount = undefined;
    initialAskInsertionCount = undefined;
  };

  // Tradernet payloads can encode numeric fields as JSON numbers or numeric strings.
  /** @param {unknown} value @returns {number | null} */
  const finiteNumber = value => {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value !== "string" || value.trim() === "") return null;
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  };
  /** @param {unknown} value @returns {number | null} */
  const normalizePosition = value => {
    const position = finiteNumber(value);
    return typeof position === "number" && Number.isSafeInteger(position) && position >= 0 ? position : null;
  };
  /** @param {unknown} value @returns {number | null} */
  const normalizeProviderFeedLevel = value => {
    const level = finiteNumber(value);
    return typeof level === "number" && Number.isSafeInteger(level) && level >= 1 ? level : null;
  };
  /** @param {unknown} value @returns {MarketDepthSide | null} */
  const normalizeSide = value => {
    if (typeof value === "boolean") return value ? "B" : "S";
    if (typeof value === "number" && Number.isFinite(value)) {
      return value > 0 ? "B" : value < 0 ? "S" : null;
    }
    const sideValue = String(value ?? "").trim().toUpperCase();
    return sideValue === "B" || sideValue === "BUY"
      ? "B"
      : sideValue === "S" || sideValue === "SELL" ? "S" : null;
  };

  /** @param {unknown} value @param {boolean} [requireValues=true] @returns {NormalizedMarketDepthRow | null} */
  const normalizeRow = (value, requireValues = true) => {
    if (!isRecord(value)) return null;
    const side = normalizeSide(value.s);
    const position = normalizePosition(value.k);
    const price = finiteNumber(value.p);
    const quantity = finiteNumber(value.q);
    if (!side || position === null ||
        (requireValues && (price === null || price <= 0 ||
          quantity === null || quantity < 0))) return null;
    return {
      side,
      position,
      ...(price !== null && price > 0 ? { price } : {}),
      ...(quantity !== null && quantity >= 0 ? { quantity } : {})
    };
  };

  // Some live TradeNet del rows contain only a position (or a numeric k).
  // A delete needs the global position; side/price/quantity are optional hints.
  /** @param {unknown} value @returns {NormalizedMarketDepthDeletion | null} */
  const normalizeDeletion = value => {
    const numericPosition = typeof value === "number" || typeof value === "string"
      ? normalizePosition(value)
      : null;
    if (numericPosition !== null) return { position: numericPosition };
    if (!isRecord(value)) return null;
    const position = normalizePosition(value.k);
    if (position === null) return null;
    /** @type {MarketDepthSide | null} */
    let side = null;
    if (value.s !== undefined && value.s !== null && String(value.s).trim() !== "") {
      side = normalizeSide(value.s);
      if (!side) return null;
    }
    const price = finiteNumber(value.p);
    const quantity = finiteNumber(value.q);
    return {
      position,
      ...(side ? { side } : {}),
      ...(price !== null && price > 0 ? { price } : {}),
      ...(quantity !== null && quantity >= 0 ? { quantity } : {})
    };
  };

  /**
   * @param {string} operation
   * @param {Record<string, unknown>} update
   * @param {{position: number, side?: MarketDepthSide, price?: number}} row
   * @param {MarketDepthBookLevel} existing
   * @returns {string}
   */
  const describePositionConflict = (operation, update, row, existing) => {
    /** @param {unknown} value @param {boolean} [deletion=false] */
    const compactRows = (value, deletion = false) => rows(value).slice(0, 24).map(item => {
      const normalized = deletion ? normalizeDeletion(item) : normalizeRow(item, false);
      return normalized
        ? `${normalized.position}${normalized.side ? `:${normalized.side}` : ""}${Number.isFinite(normalized.price) ? `@${normalized.price}` : ""}`
        : "invalid";
    }).join(",");
    const nearby = [];
    for (let position = Math.max(0, row.position - 2); position <= row.position + 2; position += 1) {
      const level = levels.get(position);
      nearby.push(level
        ? `${position}:${level.side}@${level.price}`
        : `${position}:empty`);
    }
    const history = recentUpdates.map(entry =>
      `n${entry.sequence}[d:${entry.del};i:${entry.ins};u:${entry.upd}]`
    ).join("|");
    const message = `TradeNet Market Depth ${operation} side mismatch at k=${row.position}: incoming=${row.side}${Number.isFinite(row.price) ? `@${row.price}` : ""}, existing=${existing.side}${Number.isFinite(existing.price) ? `@${existing.price}` : ""}, n=${normalizePosition(update.m ?? update.n) ?? "unknown"}, del=[${compactRows(update.del, true)}], ins=[${compactRows(update.ins)}], upd=[${compactRows(update.upd)}], nearby=[${nearby.join(",")}], history=[${history}]`;
    return message.length > 5000 ? message.slice(0, 4997) + "..." : message;
  };

  // Delete one global position and shift every later row, including the other side.
  /** @param {number} position @returns {MarketDepthBookLevel | null} */
  const deleteAt = position => {
    const removed = levels.get(position);
    if (!removed) return null;
    levels.delete(position);
    for (let index = position + 1; index <= maxPosition; index += 1) {
      const following = levels.get(index);
      if (!following) continue;
      levels.delete(index);
      following.position = index - 1;
      levels.set(index - 1, following);
    }
    maxPosition -= 1;
    return removed;
  };

  /** @param {unknown} payload @returns {number} */
  const apply = payload => {
    /** @type {Array<Record<string, unknown>>} */
    const updates = [];
    /** @param {unknown} value */
    const collectUpdates = value => {
      if (Array.isArray(value)) {
        for (const item of value) collectUpdates(item);
        return;
      }
      if (!isRecord(value)) return;
      // TradeNet's documented "b" event wraps its per-ticker update blocks in dom[].
      if (Array.isArray(value.dom)) {
        collectUpdates(value.dom);
        return;
      }
      updates.push(value);
    };
    collectUpdates(payload);
    let applied = 0;

    for (const update of updates) {
      if (!isRecord(update)) continue;
      const responseSymbol = typeof update.i === "string" ? update.i.trim().toUpperCase() : symbol;
      if (responseSymbol !== symbol) {
        throw new Error("TradeNet market-depth update did not match the requested symbol.");
      }

      // Current DomInfoBlock uses m; accept legacy n as well. n/m=0 always replaces the book.
      const updateSequence = normalizePosition(update.m ?? update.n);
      if (updateSequence === 0 && updateCount > 0) reset();
      const updateDepth = normalizePosition(update.cnt);
      const nextProviderFeedLevel = update.level === undefined ? 1 : normalizeProviderFeedLevel(update.level);
      if (nextProviderFeedLevel === null) {
        throw new Error("TradeNet Market Depth feed level was invalid.");
      }
      const rawDeletions = rows(update.del);
      const normalizedDeletions = rawDeletions.map(normalizeDeletion);
      if (normalizedDeletions.some(row => row === null)) {
        throw new Error("TradeNet Market Depth deletion row did not contain a valid global position.");
      }
      const deletions = normalizedDeletions.filter(
        (row) => row !== null
      );
      const rawInsertions = rows(update.ins);
      const insertions = rawInsertions.map((row) => normalizeRow(row)).filter(isBookLevel);
      const rawRowUpdates = rows(update.upd);
      const rowUpdates = rawRowUpdates.map((row) => normalizeRow(row)).filter(isBookLevel);

      // Capture the first provider snapshot before any normalization/aggregation so a shallow
      // account feed can be distinguished from rows rejected by the parser or grouped by price.
      if (updateCount === 0) {
        initialSequence = updateSequence ?? undefined;
        initialReportedDepth = updateDepth ?? undefined;
        initialRawInsertionCount = rawInsertions.length;
        initialAcceptedInsertionCount = insertions.length;
        initialRejectedInsertionCount = rawInsertions.length - insertions.length;
        initialBidInsertionCount = insertions.filter(row => row.side === "B").length;
        initialAskInsertionCount = insertions.filter(row => row.side === "S").length;
      }
      const rowCount = deletions.length + insertions.length + rowUpdates.length;
      if (rowCount > MAX_UPDATE_ROWS) {
        throw new Error("TradeNet sent more Market Depth rows than this stream can safely process.");
      }

      /** @param {unknown} value @param {boolean} [deletion=false] */
      const historyRows = (value, deletion = false) => rows(value).slice(0, 24).map(item => {
        const normalized = deletion ? normalizeDeletion(item) : normalizeRow(item, false);
        return normalized
          ? `${normalized.position}${normalized.side ? `:${normalized.side}` : ""}${Number.isFinite(normalized.price) ? `@${normalized.price}` : ""}`
          : "invalid";
      }).join(",");
      recentUpdates.push({
        sequence: updateSequence ?? "?",
        del: historyRows(update.del, true),
        ins: historyRows(update.ins),
        upd: historyRows(update.upd)
      });
      if (recentUpdates.length > 12) recentUpdates.shift();

      // m is the current per-ticker ordinal; n is accepted for legacy payloads. A gap means deltas were missed.
      if (updateSequence !== null && sequence !== undefined && updateSequence !== sequence + 1) {
        throw new FreedomMarketDepthOutOfSyncError("TradeNet Market Depth sequence gap detected; a fresh snapshot is required.");
      }

      updateCount += 1;
      applied += 1;
      if (updateDepth !== null) reportedDepth = updateDepth;
      providerFeedLevel = nextProviderFeedLevel;
      const nextMinStep = finiteNumber(update.min_step);
      const nextStepPrice = finiteNumber(update.step_price);
      if (nextMinStep !== null && nextMinStep > 0) minStep = nextMinStep;
      if (nextStepPrice !== null && nextStepPrice > 0) stepPrice = nextStepPrice;

      // TradeNet requires each operation array to be applied in the exact order received.
      // Row indices refer to the current list after each preceding operation in that array.
      for (const row of deletions) {
        if (row.position >= MAX_BOOK_POSITIONS) continue;
        const existing = levels.get(row.position);
        if (!existing) {
          throw new FreedomMarketDepthOutOfSyncError("TradeNet Market Depth deletion referenced a missing book position.");
        }
        if (row.side && existing.side !== row.side) {
          throw new FreedomMarketDepthOutOfSyncError(describePositionConflict("deletion", update, row, existing));
        }
        if (row.price !== undefined && existing.price !== row.price) {
          throw new FreedomMarketDepthOutOfSyncError("TradeNet Market Depth deletion price did not match the local book.");
        }
        deleteAt(row.position);
        deletionsApplied += 1;
      }

      // Preserve provider order. Multiple insertions at the same position are valid sequential inserts.
      for (const row of insertions) {
        if (row.position >= MAX_BOOK_POSITIONS) continue;
        if (row.position > maxPosition + 1) {
          throw new FreedomMarketDepthOutOfSyncError("TradeNet Market Depth insertion referenced a missing book position.");
        }
        for (let position = maxPosition; position >= row.position; position -= 1) {
          const displaced = levels.get(position);
          if (!displaced) continue;
          levels.delete(position);
          const nextPosition = position + 1;
          if (nextPosition < MAX_BOOK_POSITIONS) {
            displaced.position = nextPosition;
            levels.set(nextPosition, displaced);
          }
        }
        levels.set(row.position, row);
        maxPosition = Math.min(maxPosition + 1, MAX_BOOK_POSITIONS - 1);
        insertionsApplied += 1;
      }

      // Updates replace rows after all deletes and inserts and must still match local position/price.
      for (const row of rowUpdates) {
        if (row.position >= MAX_BOOK_POSITIONS) continue;
        const existing = levels.get(row.position);
        if (!existing) {
          throw new FreedomMarketDepthOutOfSyncError("TradeNet Market Depth update referenced a missing book position.");
        }
        if (existing.side !== row.side) {
          throw new FreedomMarketDepthOutOfSyncError(describePositionConflict("update", update, row, existing));
        }
        if (existing.price !== row.price) {
          throw new FreedomMarketDepthOutOfSyncError("TradeNet Market Depth update price did not match the local book.");
        }
        levels.set(row.position, row);
        rowUpdatesApplied += 1;
      }

      // cnt is the number of rows after this update has been applied.
      if (updateDepth !== null && updateDepth !== levels.size) {
        throw new FreedomMarketDepthOutOfSyncError(
          `TradeNet Market Depth row count mismatch (cnt=${updateDepth}, local=${levels.size}).`
        );
      }
      if (updateDepth !== null) reportedDepth = updateDepth;

      // Commit the ordinal only after the entire delta was applied successfully.
      if (updateSequence !== null) sequence = updateSequence;
    }
    return applied;
  };

  /** @param {number | undefined} [captureDurationMs] @returns {FreedomMarketDepthBookSnapshot} */
  const snapshot = (captureDurationMs = undefined) => {
    /** @param {MarketDepthSide} side @returns {MarketDepthSnapshotLevel[]} */
    const collectSide = side => {
      const result = [];
      for (let position = 0; position <= maxPosition && result.length < MAX_FREEDOM_MARKET_DEPTH_LEVELS_PER_SIDE; position += 1) {
        const level = levels.get(position);
        if (level?.side === side) {
          result.push({
            position: level.position,
            price: level.price,
            quantity: level.quantity
          });
        }
      }
      return result;
    };
    const bids = collectSide("B");
    const asks = collectSide("S");
    return {
      symbol,
      ...(Number.isSafeInteger(sequence) ? { sequence } : {}),
      ...(typeof reportedDepth === "number" && Number.isSafeInteger(reportedDepth) && reportedDepth >= 0 ? { reportedDepth } : {}),
      providerFeedLevel,
      ...(typeof minStep === "number" && Number.isFinite(minStep) && minStep > 0 ? { minStep } : {}),
      ...(typeof stepPrice === "number" && Number.isFinite(stepPrice) && stepPrice > 0 ? { stepPrice } : {}),
      providerLevelCount: bids.length + asks.length,
      providerBidRowCount: bids.length,
      providerAskRowCount: asks.length,
      ...(Number.isSafeInteger(initialSequence) ? { initialSequence } : {}),
      ...(Number.isSafeInteger(initialReportedDepth) ? { initialReportedDepth } : {}),
      ...(Number.isSafeInteger(initialRawInsertionCount) ? { initialRawInsertionCount } : {}),
      ...(Number.isSafeInteger(initialAcceptedInsertionCount) ? { initialAcceptedInsertionCount } : {}),
      ...(Number.isSafeInteger(initialRejectedInsertionCount) ? { initialRejectedInsertionCount } : {}),
      ...(Number.isSafeInteger(initialBidInsertionCount) ? { initialBidInsertionCount } : {}),
      ...(Number.isSafeInteger(initialAskInsertionCount) ? { initialAskInsertionCount } : {}),
      updateCount,
      insertionsApplied,
      rowUpdatesApplied,
      deletionsApplied,
      ...(typeof captureDurationMs === "number" && Number.isFinite(captureDurationMs) && captureDurationMs >= 0 ? { captureDurationMs } : {}),
      bids,
      asks
    };
  };

  return { apply, snapshot, get updateCount() { return updateCount; } };
}

/**
 * Aggregate multiple broker rows at the same price into market-by-price levels.
 * @template {{bids: MarketDepthSnapshotLevel[], asks: MarketDepthSnapshotLevel[]}} T
 * @param {T} snapshot
 * @returns {T}
 */
export function groupFreedomMarketDepthByPrice(snapshot) {
  /** @param {MarketDepthSnapshotLevel[]} levels @returns {MarketDepthSnapshotLevel[]} */
  const group = levels => {
    const quantities = new Map();
    for (const level of levels) {
      quantities.set(level.price, (quantities.get(level.price) || 0) + level.quantity);
    }
    return [...quantities.entries()]
      .sort((left, right) => right[0] - left[0])
      .map(([price, quantity], position) => ({ position, price, quantity }));
  };
  return {
    ...snapshot,
    bids: group(snapshot.bids),
    asks: group(snapshot.asks).reverse().map((level, position) => ({ ...level, position }))
  };
}

/**
 * @param {unknown} payload
 * @param {unknown} requestedSymbol
 * @param {number | undefined} [captureDurationMs]
 * @returns {FreedomMarketDepthBookSnapshot}
 */
export function sanitizeFreedomMarketDepth(payload, requestedSymbol, captureDurationMs = undefined) {
  const book = createFreedomMarketDepthBook(requestedSymbol);
  book.apply(payload);
  if (book.updateCount === 0) throw new Error("TradeNet returned an invalid market-depth update.");
  return book.snapshot(captureDurationMs);
}
