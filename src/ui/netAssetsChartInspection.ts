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
