import type { BoardState, PositionRecord } from '../types/portfolio';

function finitePositiveInput(value: unknown): number | null {
  if (typeof value === 'boolean' || value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' ? Number(value.trim()) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function finiteNonNegativeInput(value: unknown): number | null {
  if (typeof value === 'boolean' || value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' ? Number(value.trim()) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export interface MarginPositionCostBasisResolution {
  status: 'complete' | 'unavailable';
  shares: number | null;
  totalQuantity: number | null;
  costBasis: number | null;
  averageEntryPrice: number | null;
  reason: string | null;
}

/** Resolve open-lot cost basis only when every lot is valid and quantity matches the position. */
export function resolveMarginPositionCostBasis(
  position: PositionRecord | null | undefined
): MarginPositionCostBasisResolution {
  if (!position) {
    return { status: 'unavailable', shares: null, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'position-unavailable' };
  }
  const shares = finitePositiveInput(position.shares);
  if (shares === null) {
    return { status: 'unavailable', shares: null, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'open-shares-unavailable' };
  }
  const tranches = Array.isArray(position.tranches) ? position.tranches : [];
  if (tranches.length === 0) {
    return { status: 'unavailable', shares, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'open-lots-unavailable' };
  }

  let totalQuantity = 0;
  let costBasis = 0;
  for (const tranche of tranches) {
    const quantity = finitePositiveInput(tranche?.qty);
    const entryPrice = finitePositiveInput(tranche?.price);
    if (quantity === null || entryPrice === null) {
      return { status: 'unavailable', shares, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'invalid-open-lot' };
    }
    const lotCost = quantity * entryPrice;
    if (!Number.isFinite(lotCost) || lotCost <= 0) {
      return { status: 'unavailable', shares, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'invalid-open-lot' };
    }
    totalQuantity += quantity;
    costBasis += lotCost;
    if (!Number.isFinite(totalQuantity) || !Number.isFinite(costBasis)) {
      return { status: 'unavailable', shares, totalQuantity: null, costBasis: null, averageEntryPrice: null, reason: 'invalid-cost-basis' };
    }
  }

  const tolerance = Math.max(1e-8, shares * 1e-8);
  if (Math.abs(totalQuantity - shares) > tolerance) {
    return { status: 'unavailable', shares, totalQuantity, costBasis: null, averageEntryPrice: null, reason: 'lot-quantity-mismatch' };
  }
  const averageEntryPrice = costBasis / shares;
  if (!Number.isFinite(costBasis) || costBasis <= 0 || !Number.isFinite(averageEntryPrice) || averageEntryPrice <= 0) {
    return { status: 'unavailable', shares, totalQuantity, costBasis: null, averageEntryPrice: null, reason: 'invalid-cost-basis' };
  }
  return { status: 'complete', shares, totalQuantity, costBasis, averageEntryPrice, reason: null };
}

export interface MarginPositionAllocationBasisResolution {
  status: 'complete' | 'unavailable';
  selectedCostBasis: number | null;
  portfolioCostBasis: number | null;
  selectedWeight: number | null;
  reason: string | null;
}

/** Resolve existing invested-cost weights only when every position contributing saved lots is complete. */
export function resolveMarginPositionAllocationBasis(
  positions: BoardState['positions'],
  selectedTicker: string
): MarginPositionAllocationBasisResolution {
  const selected = resolveMarginPositionCostBasis(positions?.[selectedTicker]);
  if (selected.status !== 'complete' || selected.costBasis === null) {
    return {
      status: 'unavailable',
      selectedCostBasis: null,
      portfolioCostBasis: null,
      selectedWeight: null,
      reason: selected.reason || 'selected-position-cost-basis-incomplete'
    };
  }

  let portfolioCostBasis = 0;
  let selectedFound = false;
  for (const [ticker, position] of Object.entries(positions || {})) {
    if (!position) {
      return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis: null, selectedWeight: null, reason: 'portfolio-open-lots-incomplete' };
    }
    const shares = finiteNonNegativeInput(position.shares);
    if (shares === null) {
      return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis: null, selectedWeight: null, reason: 'portfolio-open-shares-unavailable' };
    }
    if (shares === 0) {
      const retainedLots = Array.isArray(position.tranches) ? position.tranches : [];
      if (retainedLots.length > 0) {
        return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis: null, selectedWeight: null, reason: 'zero-share-position-retains-lots' };
      }
      continue;
    }
    const resolved = resolveMarginPositionCostBasis(position);
    if (resolved.status !== 'complete' || resolved.costBasis === null) {
      return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis: null, selectedWeight: null, reason: 'portfolio-open-lots-incomplete' };
    }
    portfolioCostBasis += resolved.costBasis;
    if (!Number.isFinite(portfolioCostBasis)) {
      return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis: null, selectedWeight: null, reason: 'portfolio-cost-basis-invalid' };
    }
    if (ticker === selectedTicker) selectedFound = true;
  }
  if (!selectedFound || !Number.isFinite(portfolioCostBasis) || portfolioCostBasis <= 0) {
    return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis: null, selectedWeight: null, reason: 'selected-position-not-in-open-allocation' };
  }
  const selectedWeight = selected.costBasis / portfolioCostBasis;
  if (!Number.isFinite(selectedWeight) || selectedWeight <= 0 || selectedWeight > 1 + 1e-8) {
    return { status: 'unavailable', selectedCostBasis: selected.costBasis, portfolioCostBasis, selectedWeight: null, reason: 'portfolio-allocation-weight-invalid' };
  }
  return {
    status: 'complete',
    selectedCostBasis: selected.costBasis,
    portfolioCostBasis,
    selectedWeight: Math.min(1, selectedWeight),
    reason: null
  };
}
