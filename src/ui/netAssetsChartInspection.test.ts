import { describe, expect, it } from 'vitest';
import {
  createNetAssetsChartInspectionState,
  positionNetAssetsChartTooltip,
  reduceNetAssetsChartInspection
} from './netAssetsChartInspection';

const anchor = (x: number, y: number) => ({ x, y });

describe('Net Assets chart inspection interaction state', () => {
  it('inspects the nearest selected report on hover and clears transient inspection on pointer leave', () => {
    let state = createNetAssetsChartInspectionState();
    state = reduceNetAssetsChartInspection(state, {
      type: 'hover', timestamp: 10, anchor: anchor(40, 60)
    });
    expect(state).toMatchObject({ timestamp: 10, pinned: false, anchor: { x: 40, y: 60 } });
    state = reduceNetAssetsChartInspection(state, { type: 'pointer-leave' });
    expect(state).toEqual(createNetAssetsChartInspectionState());
  });

  it('pins a clicked report, then unpins on a click elsewhere and resumes hover', () => {
    let state = createNetAssetsChartInspectionState();
    state = reduceNetAssetsChartInspection(state, {
      type: 'pointer-down', pointerId: 1, timestamp: 10, anchor: anchor(40, 60), clientX: 40, clientY: 60
    });
    state = reduceNetAssetsChartInspection(state, {
      type: 'pointer-up', pointerId: 1, timestamp: 10, anchor: anchor(40, 60), clientX: 40, clientY: 60, retainOnRelease: false
    });
    expect(state).toMatchObject({ timestamp: 10, pinned: true, pointer: null });

    state = reduceNetAssetsChartInspection(state, {
      type: 'pointer-down', pointerId: 2, timestamp: 20, anchor: anchor(90, 60), clientX: 90, clientY: 60
    });
    state = reduceNetAssetsChartInspection(state, {
      type: 'pointer-up', pointerId: 2, timestamp: 20, anchor: anchor(90, 60), clientX: 90, clientY: 60, retainOnRelease: false
    });
    expect(state).toMatchObject({ timestamp: 20, pinned: false, pointer: null });
    state = reduceNetAssetsChartInspection(state, {
      type: 'hover', timestamp: 30, anchor: anchor(130, 60)
    });
    expect(state).toMatchObject({ timestamp: 30, pinned: false });
  });

  it('tracks drag continuously and retains the final report after release', () => {
    let state = createNetAssetsChartInspectionState();
    state = reduceNetAssetsChartInspection(state, {
      type: 'pointer-down', pointerId: 7, timestamp: 10, anchor: anchor(30, 50), clientX: 30, clientY: 50
    });
    state = reduceNetAssetsChartInspection(state, {
      type: 'pointer-move', pointerId: 7, timestamp: 20, anchor: anchor(80, 50), clientX: 80, clientY: 50
    });
    expect(state).toMatchObject({ timestamp: 20, pinned: false, pointer: { moved: true } });
    state = reduceNetAssetsChartInspection(state, {
      type: 'pointer-up', pointerId: 7, timestamp: 30, anchor: anchor(110, 50), clientX: 110, clientY: 50, retainOnRelease: false
    });
    expect(state).toMatchObject({ timestamp: 30, pinned: true, pointer: null });
  });

  it('keeps a pinned report visible when the mouse leaves the chart', () => {
    let state = reduceNetAssetsChartInspection(createNetAssetsChartInspectionState(), {
      type: 'keyboard-select', timestamp: 10
    });
    state = reduceNetAssetsChartInspection(state, { type: 'pointer-leave' });
    expect(state).toMatchObject({ timestamp: 10, pinned: true });
  });

  it('retains touch inspection on release and restores a previous pin if a pointer is cancelled', () => {
    let state = createNetAssetsChartInspectionState();
    state = reduceNetAssetsChartInspection(state, {
      type: 'pointer-down', pointerId: 9, timestamp: 10, anchor: anchor(30, 50), clientX: 30, clientY: 50
    });
    state = reduceNetAssetsChartInspection(state, {
      type: 'pointer-up', pointerId: 9, timestamp: 10, anchor: anchor(30, 50), clientX: 30, clientY: 50, retainOnRelease: true
    });
    expect(state.pinned).toBe(true);

    state = reduceNetAssetsChartInspection(state, {
      type: 'pointer-down', pointerId: 10, timestamp: 20, anchor: anchor(90, 50), clientX: 90, clientY: 50
    });
    state = reduceNetAssetsChartInspection(state, { type: 'pointer-cancel', pointerId: 10 });
    expect(state).toMatchObject({ timestamp: 10, pinned: true, pointer: null });
  });

  it('clears stale pins and active pointer sessions after a range change or Escape', () => {
    let state = reduceNetAssetsChartInspection(createNetAssetsChartInspectionState(), { type: 'keyboard-select', timestamp: 10 });
    expect(state.pinned).toBe(true);
    state = reduceNetAssetsChartInspection(state, { type: 'range-change' });
    expect(state).toEqual(createNetAssetsChartInspectionState());

    state = reduceNetAssetsChartInspection(createNetAssetsChartInspectionState(), {
      type: 'pointer-down', pointerId: 12, timestamp: 20, anchor: anchor(90, 50), clientX: 90, clientY: 50
    });
    expect(state.pointer?.pointerId).toBe(12);
    state = reduceNetAssetsChartInspection(state, { type: 'range-change' });
    expect(state).toEqual(createNetAssetsChartInspectionState());

    state = reduceNetAssetsChartInspection(state, { type: 'keyboard-select', timestamp: 10 });
    state = reduceNetAssetsChartInspection(state, { type: 'clear' });
    expect(state).toEqual(createNetAssetsChartInspectionState());
  });

  it('keeps the tooltip inside the chart at all four edges', () => {
    const edges = [
      { anchorX: 4, anchorY: 4, pointX: 4, pointY: 4, expectedSide: 'right' as const },
      { anchorX: 296, anchorY: 4, pointX: 296, pointY: 4, expectedSide: 'left' as const },
      { anchorX: 4, anchorY: 196, pointX: 4, pointY: 196, expectedSide: 'right' as const },
      { anchorX: 296, anchorY: 196, pointX: 296, pointY: 196, expectedSide: 'left' as const }
    ];
    for (const edge of edges) {
      const position = positionNetAssetsChartTooltip({
        containerWidth: 300,
        containerHeight: 200,
        tooltipWidth: 180,
        tooltipHeight: 82,
        ...edge
      });
      expect(position.side).toBe(edge.expectedSide);
      expect(position.left).toBeGreaterThanOrEqual(8);
      expect(position.top).toBeGreaterThanOrEqual(8);
      expect(position.left + 180).toBeLessThanOrEqual(292);
      expect(position.top + 82).toBeLessThanOrEqual(192);
    }
  });

  it('keeps the tooltip above the chart date-axis label band', () => {
    const padding = 8;
    const bottomInset = 28;
    const bottomBoundary = 212 - padding - bottomInset;
    const position = positionNetAssetsChartTooltip({
      containerWidth: 320,
      containerHeight: 212,
      anchorX: 160,
      anchorY: 190,
      pointX: 160,
      pointY: 170,
      tooltipWidth: 180,
      tooltipHeight: 112,
      padding,
      bottomInset
    });
    expect(position.top).toBeGreaterThanOrEqual(padding);
    expect(position.top + 112).toBeLessThanOrEqual(bottomBoundary);
  });

  it('shrinks its layout bounds for a narrow surface when tooltip size exceeds the chart', () => {
    const position = positionNetAssetsChartTooltip({
      containerWidth: 150,
      containerHeight: 90,
      anchorX: 75,
      anchorY: 45,
      pointX: 75,
      pointY: 45,
      tooltipWidth: 260,
      tooltipHeight: 140,
      padding: 6
    });
    expect(position.left).toBe(6);
    expect(position.top).toBe(6);
  });
});
