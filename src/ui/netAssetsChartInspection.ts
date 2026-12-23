interface NetAssetsChartAnchor {
  x: number;
  y: number;
}

interface PointerSession {
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  wasPinned: boolean;
  previousTimestamp: number | null;
  previousAnchor: NetAssetsChartAnchor | null;
}

export interface NetAssetsChartInspectionState {
  timestamp: number | null;
  anchor: NetAssetsChartAnchor | null;
  pinned: boolean;
  pointer: PointerSession | null;
}

export type NetAssetsChartInspectionAction =
  | { type: 'hover'; timestamp: number; anchor: NetAssetsChartAnchor }
  | { type: 'pointer-down'; pointerId: number; timestamp: number; anchor: NetAssetsChartAnchor; clientX: number; clientY: number }
  | { type: 'pointer-move'; pointerId: number; timestamp: number; anchor: NetAssetsChartAnchor; clientX: number; clientY: number }
  | { type: 'pointer-up'; pointerId: number; timestamp: number; anchor: NetAssetsChartAnchor; clientX: number; clientY: number; retainOnRelease: boolean }
  | { type: 'pointer-cancel'; pointerId: number }
  | { type: 'pointer-leave' }
  | { type: 'keyboard-select'; timestamp: number }
  | { type: 'range-change' }
  | { type: 'clear' };

export function createNetAssetsChartInspectionState(): NetAssetsChartInspectionState {
  return { timestamp: null, anchor: null, pinned: false, pointer: null };
}

export function reduceNetAssetsChartInspection(
  state: NetAssetsChartInspectionState,
  action: NetAssetsChartInspectionAction
): NetAssetsChartInspectionState {
  if (action.type === 'clear' || action.type === 'range-change') return createNetAssetsChartInspectionState();

  if (action.type === 'hover') {
    if (state.pinned || state.pointer) return state;
    return { ...state, timestamp: action.timestamp, anchor: action.anchor };
  }

  if (action.type === 'pointer-down') {
    return {
      timestamp: action.timestamp,
      anchor: action.anchor,
      pinned: false,
      pointer: {
        pointerId: action.pointerId,
        startX: action.clientX,
        startY: action.clientY,
        moved: false,
        wasPinned: state.pinned,
        previousTimestamp: state.timestamp,
        previousAnchor: state.anchor
      }
    };
  }

  if (action.type === 'pointer-move') {
    if (!state.pointer || state.pointer.pointerId !== action.pointerId) {
      if (state.pinned || state.pointer) return state;
      return { ...state, timestamp: action.timestamp, anchor: action.anchor };
    }
    const moved = state.pointer.moved ||
      Math.hypot(action.clientX - state.pointer.startX, action.clientY - state.pointer.startY) >= 3;
    return {
      ...state,
      timestamp: action.timestamp,
      anchor: action.anchor,
      pinned: false,
      pointer: { ...state.pointer, moved }
    };
  }

  if (action.type === 'pointer-up') {
    if (!state.pointer || state.pointer.pointerId !== action.pointerId) return state;
    const moved = state.pointer.moved ||
      Math.hypot(action.clientX - state.pointer.startX, action.clientY - state.pointer.startY) >= 3;
    return {
      timestamp: action.timestamp,
      anchor: action.anchor,
      pinned: action.retainOnRelease || moved || !state.pointer.wasPinned,
      pointer: null
    };
  }

  if (action.type === 'pointer-cancel') {
    if (!state.pointer || state.pointer.pointerId !== action.pointerId) return state;
    return state.pointer.wasPinned
      ? {
        timestamp: state.pointer.previousTimestamp,
        anchor: state.pointer.previousAnchor,
        pinned: true,
        pointer: null
      }
      : createNetAssetsChartInspectionState();
  }

  if (action.type === 'pointer-leave') {
    return state.pinned || state.pointer ? state : createNetAssetsChartInspectionState();
  }

  return {
    timestamp: action.timestamp,
    anchor: null,
    pinned: true,
    pointer: null
  };
}

type NetAssetsChartTooltipSide = 'above' | 'below' | 'left' | 'right';

export interface NetAssetsChartTooltipPositionInput {
  containerWidth: number;
  containerHeight: number;
  anchorX: number;
  anchorY: number;
  pointX: number;
  pointY: number;
  tooltipWidth: number;
  tooltipHeight: number;
  padding?: number;
  gap?: number;
  bottomInset?: number;
}

export interface NetAssetsChartTooltipPosition {
  left: number;
  top: number;
  side: NetAssetsChartTooltipSide;
}

/** Choose the best cursor-adjacent side, keeping the tooltip clear of reserved chart-axis space. */
export function positionNetAssetsChartTooltip(
  input: NetAssetsChartTooltipPositionInput
): NetAssetsChartTooltipPosition {
  const width = Math.max(1, input.containerWidth);
  const height = Math.max(1, input.containerHeight);
  const padding = Math.max(0, input.padding ?? 8);
  const gap = Math.max(0, input.gap ?? 12);
  const bottomInset = Math.min(
    Math.max(0, input.bottomInset ?? 0),
    Math.max(0, height - padding * 2 - 1)
  );
  const bottomBoundary = height - padding - bottomInset;
  const tooltipWidth = Math.min(Math.max(1, input.tooltipWidth), Math.max(1, width - padding * 2));
  const tooltipHeight = Math.min(Math.max(1, input.tooltipHeight), Math.max(1, bottomBoundary - padding));
  const anchorX = Math.min(width - padding, Math.max(padding, input.anchorX));
  const anchorY = Math.min(height - padding, Math.max(padding, input.anchorY));
  const candidates: Array<{ side: NetAssetsChartTooltipSide; left: number; top: number; rank: number }> = [
    { side: 'above', left: anchorX - tooltipWidth / 2, top: anchorY - tooltipHeight - gap, rank: 0 },
    { side: 'below', left: anchorX - tooltipWidth / 2, top: anchorY + gap, rank: 1 },
    { side: 'right', left: anchorX + gap, top: anchorY - tooltipHeight / 2, rank: 2 },
    { side: 'left', left: anchorX - tooltipWidth - gap, top: anchorY - tooltipHeight / 2, rank: 3 }
  ];
  const score = (candidate: typeof candidates[number]): number => {
    const overflow =
      Math.max(0, padding - candidate.left) +
      Math.max(0, padding - candidate.top) +
      Math.max(0, candidate.left + tooltipWidth - (width - padding)) +
      Math.max(0, candidate.top + tooltipHeight - bottomBoundary);
    const radius = 14;
    const overlapWidth = Math.max(0,
      Math.min(candidate.left + tooltipWidth, input.pointX + radius) -
      Math.max(candidate.left, input.pointX - radius)
    );
    const overlapHeight = Math.max(0,
      Math.min(candidate.top + tooltipHeight, input.pointY + radius) -
      Math.max(candidate.top, input.pointY - radius)
    );
    return overflow * 10_000 + overlapWidth * overlapHeight * 100 + candidate.rank;
  };
  candidates.sort((left, right) => score(left) - score(right));
  const selected = candidates[0];
  return {
    left: Math.max(padding, Math.min(width - padding - tooltipWidth, selected.left)),
    top: Math.max(padding, Math.min(bottomBoundary - tooltipHeight, selected.top)),
    side: selected.side
  };
}
