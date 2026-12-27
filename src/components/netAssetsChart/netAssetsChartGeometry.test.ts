import { describe, expect, it } from 'vitest';
import {
  buildNetAssetsSvgPolylinePoints,
  getNetAssetsChartViewBoxWidth,
  getNetAssetsSeriesSummary,
  mapNetAssetsChartPointer,
  scaleNetAssetsChartXAxisCoordinate
} from './netAssetsChartGeometry';

describe('Net Assets SVG geometry helpers', () => {
  it('keeps desktop and narrow viewBox/axis coordinates aligned', () => {
    expect(getNetAssetsChartViewBoxWidth(false)).toBe(880);
    expect(getNetAssetsChartViewBoxWidth(true)).toBe(440);
    expect(scaleNetAssetsChartXAxisCoordinate(511, false)).toBe(511);
    expect(scaleNetAssetsChartXAxisCoordinate(511, true)).toBe(255.5);
  });

  it('serializes SVG segment points without changing coordinate precision', () => {
    expect(buildNetAssetsSvgPolylinePoints([
      { x: 160, y: 18.25 },
      { x: 511, y: 98 },
      { x: 862, y: 178 }
    ])).toBe('160,18.25 511,98 862,178');
    expect(buildNetAssetsSvgPolylinePoints([])).toBe('');
  });

  it('summarizes the ordered series and preserves an actual zero value', () => {
    const observations = [
      { timestamp: 100, netAssets: 0 },
      { timestamp: 200, netAssets: 125 }
    ];
    expect(getNetAssetsSeriesSummary(observations)).toEqual({
      brokerObservationCount: 2,
      first: observations[0],
      latest: observations[1]
    });
    expect(getNetAssetsSeriesSummary([])).toEqual({
      brokerObservationCount: 0,
      first: null,
      latest: null
    });
  });

  it('maps desktop pointer coordinates to the nearest observation and container anchor', () => {
    const mapped = mapNetAssetsChartPointer({
      clientX: 521,
      clientY: 120,
      svgRect: { left: 10, top: 20, width: 880, height: 212 },
      containerRect: { left: 5, top: 10, width: 900, height: 240 },
      isNarrowViewport: false,
      plotBounds: { startAt: 100, endAt: 300 },
      observations: [
        { timestamp: 100 },
        { timestamp: 200 },
        { timestamp: 300 }
      ],
      chartInput: [
        { timestamp: 100, equity: 10 },
        { timestamp: 200, equity: 20 },
        { timestamp: 300, equity: 30 }
      ]
    });
    expect(mapped).toEqual({
      timestamp: 200,
      anchor: { x: 516, y: 110 }
    });
  });

  it('maps narrow-screen pointer coordinates through the half-width viewBox', () => {
    const mapped = mapNetAssetsChartPointer({
      clientX: 265.5,
      clientY: 120,
      svgRect: { left: 10, top: 20, width: 440, height: 212 },
      containerRect: { left: 5, top: 10, width: 460, height: 240 },
      isNarrowViewport: true,
      plotBounds: { startAt: 100, endAt: 300 },
      observations: [
        { timestamp: 100 },
        { timestamp: 200 },
        { timestamp: 300 }
      ],
      chartInput: [
        { timestamp: 100, equity: 10 },
        { timestamp: 200, equity: 20 },
        { timestamp: 300, equity: 30 }
      ]
    });
    expect(mapped?.timestamp).toBe(200);
  });

  it('keeps missing range/observation data unavailable', () => {
    expect(mapNetAssetsChartPointer({
      clientX: 0,
      clientY: 0,
      svgRect: { left: 0, top: 0, width: 0, height: 0 },
      containerRect: { left: 0, top: 0, width: 0, height: 0 },
      isNarrowViewport: false,
      plotBounds: null,
      observations: [],
      chartInput: []
    })).toBeNull();
  });
});
