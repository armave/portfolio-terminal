import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  buildNetAssetsPeriodBounds,
  buildNetAssetsTrendGeometry,
  downsampleNetAssetsTrendInput,
  findNearestNetAssetsTrendInputIndex,
  inspectNearestNetAssetsObservation
} from '../../domain/portfolioNetAssetsChart';
import {
  createNetAssetsChartInspectionState,
  reduceNetAssetsChartInspection,
  type NetAssetsChartInspectionAction
} from '../../ui/netAssetsChartInspection';
import {
  getPortfolioPerformancePeriodPreference,
  savePortfolioPerformancePeriodPreference,
  type PortfolioPerformancePeriodPreference
} from '../../services/storage';
import type { BrokerNetAssetsObservation } from '../../types/portfolio';
import { useApplicationRuntime } from '../../ui/ApplicationRuntimeContext';
import {
  NET_ASSETS_DAY_MS,
  NET_ASSETS_PLOT_LEFT,
  NET_ASSETS_PLOT_RIGHT,
  clamp,
  defaultCustomNetAssetsRange,
  mapTimestampToNavigatorX,
  rangeForPreference,
  utcDateInputValue
} from '../portfolioNetAssetsChartFormatting';
import type { NetAssetsRangeBounds } from '../portfolioNetAssetsChartFormatting';
import { getNetAssetsSeriesSummary, mapNetAssetsChartPointer } from './netAssetsChartGeometry';

interface NavigatorDragState {
  kind: 'start' | 'end' | 'pan';
  pointerId: number;
  startClientX: number;
  initialBounds: NetAssetsRangeBounds;
  overallBounds: NetAssetsRangeBounds;
  width: number;
}

export interface SvgPointerEvent {
  pointerId: number;
  pointerType: string;
  button?: number;
  clientX: number;
  clientY: number;
  currentTarget: SVGSVGElement;
  target: EventTarget | null;
  preventDefault: () => void;
}

export function usePortfolioNetAssetsChart(
  observations: readonly BrokerNetAssetsObservation[]
) {
  const applicationRuntime = useApplicationRuntime();
  const [periodPreference, setPeriodPreference] = useState<PortfolioPerformancePeriodPreference>(() => {
    const saved = getPortfolioPerformancePeriodPreference();
    if (saved.period !== 'custom') return saved;
    return { ...defaultCustomNetAssetsRange(), ...saved };
  });
  const [backfillStatus, setBackfillStatus] = useState({ syncing: false, remainingCount: 0 });
  const [isNarrowViewport, setIsNarrowViewport] = useState(false);
  const [navigatorDraftBounds, setNavigatorDraftBounds] = useState<NetAssetsRangeBounds | null>(null);
  const [inspectionState, setInspectionState] = useState(createNetAssetsChartInspectionState);
  const inspectionStateRef = useRef(inspectionState);
  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const chartSvgRef = useRef<SVGSVGElement | null>(null);
  const inspectionFrameRef = useRef<number | null>(null);
  const navigatorDragRef = useRef<NavigatorDragState | null>(null);
  const navigatorDraftBoundsRef = useRef<NetAssetsRangeBounds | null>(null);

  const dispatchInspection = (action: NetAssetsChartInspectionAction) => {
    const current = inspectionStateRef.current;
    const next = reduceNetAssetsChartInspection(current, action);
    if (next === current) return;
    if (action.type === 'clear' || action.type === 'range-change') {
      const pointerId = current.pointer?.pointerId;
      const svg = chartSvgRef.current;
      if (pointerId !== undefined && svg?.hasPointerCapture(pointerId)) {
        svg.releasePointerCapture(pointerId);
      }
    }
    inspectionStateRef.current = next;
    if (action.type === 'hover' || action.type === 'pointer-move') {
      if (inspectionFrameRef.current === null) {
        inspectionFrameRef.current = window.requestAnimationFrame(() => {
          inspectionFrameRef.current = null;
          setInspectionState(inspectionStateRef.current);
        });
      }
      return;
    }
    if (inspectionFrameRef.current !== null) {
      window.cancelAnimationFrame(inspectionFrameRef.current);
      inspectionFrameRef.current = null;
    }
    setInspectionState(next);
  };

  useEffect(() => {
    const unsubscribeStatus = applicationRuntime.marketData.subscribeNetAssetsBackfillStatus(setBackfillStatus);
    const media = window.matchMedia('(max-width: 639px)');
    const updateViewport = () => setIsNarrowViewport(media.matches);
    media.addEventListener('change', updateViewport);
    updateViewport();
    return () => {
      unsubscribeStatus();
      media.removeEventListener('change', updateViewport);
    };
  }, [applicationRuntime]);


  useEffect(() => () => {
    if (inspectionFrameRef.current !== null) {
      window.cancelAnimationFrame(inspectionFrameRef.current);
      inspectionFrameRef.current = null;
    }
    const pointerId = inspectionStateRef.current.pointer?.pointerId;
    const svg = chartSvgRef.current;
    if (pointerId !== undefined && pointerId !== null && svg?.hasPointerCapture(pointerId)) {
      svg.releasePointerCapture(pointerId);
    }
  }, []);

  const updatePeriodPreference = (next: PortfolioPerformancePeriodPreference) => {
    setPeriodPreference(next);
    savePortfolioPerformancePeriodPreference(next);
    setNavigatorDraftBounds(null);
    navigatorDraftBoundsRef.current = null;
    dispatchInspection({ type: 'clear' });
    applicationRuntime.marketData.onNetAssetsPeriodChanged({
      period: next.period,
      ...(next.startDate ? { startDate: next.startDate } : {}),
      ...(next.endDate ? { endDate: next.endDate } : {})
    });
  };

  const rangeNow = Date.now();
  const bounds = buildNetAssetsPeriodBounds(periodPreference, rangeNow);
  const allBrokerNetAssetsSourceSnapshots = useMemo(() => observations
    .filter(snapshot => snapshot.currency === 'USD' &&
      Number.isSafeInteger(snapshot.timestamp) && snapshot.timestamp > 0)
    .slice()
    .sort((a, b) => a.timestamp - b.timestamp), [observations]);
  const allBrokerNetAssetsSnapshots = useMemo(() =>
    allBrokerNetAssetsSourceSnapshots.filter(snapshot =>
      typeof snapshot.netAssets === 'number' && Number.isFinite(snapshot.netAssets)
    ), [allBrokerNetAssetsSourceSnapshots]);
  const overallBounds = allBrokerNetAssetsSnapshots.length > 0
    ? {
      startAt: allBrokerNetAssetsSnapshots[0].timestamp,
      endAt: allBrokerNetAssetsSnapshots[allBrokerNetAssetsSnapshots.length - 1].timestamp
    }
    : null;
  const basePlotBounds = rangeForPreference(periodPreference, allBrokerNetAssetsSnapshots, rangeNow);
  const plotBounds = navigatorDraftBounds || basePlotBounds;
  const brokerNetAssetsSnapshots = useMemo(() => plotBounds
    ? allBrokerNetAssetsSnapshots.filter(snapshot =>
      snapshot.timestamp >= plotBounds.startAt && snapshot.timestamp <= plotBounds.endAt)
    : [], [allBrokerNetAssetsSnapshots, plotBounds?.startAt, plotBounds?.endAt]);
  const currency = 'USD';
  const { brokerObservationCount, latest, first } = getNetAssetsSeriesSummary(brokerNetAssetsSnapshots);
  const activeTimestamp = inspectionState.timestamp;
  const chartInput = useMemo(() => brokerNetAssetsSnapshots.map(snapshot => ({
    timestamp: snapshot.timestamp,
    equity: snapshot.netAssets
  })), [brokerNetAssetsSnapshots]);
  const allBrokerTrendInput = useMemo(() => allBrokerNetAssetsSourceSnapshots.map(snapshot => ({
    timestamp: snapshot.timestamp,
    equity: snapshot.netAssets
  })), [allBrokerNetAssetsSourceSnapshots]);
  const activeIndex = activeTimestamp === null
    ? -1
    : findNearestNetAssetsTrendInputIndex(chartInput, activeTimestamp);
  const activeObservation = activeIndex >= 0 &&
    chartInput[activeIndex]?.timestamp === activeTimestamp
    ? brokerNetAssetsSnapshots[activeIndex]
    : null;
  const observationInspection = useMemo(() => activeObservation && activeTimestamp !== null
    ? inspectNearestNetAssetsObservation(allBrokerTrendInput, activeTimestamp)
    : null, [activeObservation, activeTimestamp, allBrokerTrendInput]);
  const previousObservation = observationInspection?.previousObservation || null;
  const activeInput = activeObservation
    ? { timestamp: activeObservation.timestamp, equity: activeObservation.netAssets }
    : null;
  const sampledChartInput = useMemo(
    () => downsampleNetAssetsTrendInput(chartInput, isNarrowViewport ? 280 : 560),
    [chartInput, isNarrowViewport]
  );
  const renderedChartInput = useMemo(() => activeInput &&
    !sampledChartInput.some(point => point.timestamp === activeInput.timestamp)
    ? [...sampledChartInput, activeInput].sort((a, b) => a.timestamp - b.timestamp)
    : sampledChartInput, [activeInput?.timestamp, activeInput?.equity, sampledChartInput]);
  const geometry = useMemo(() => plotBounds
    ? buildNetAssetsTrendGeometry(
      renderedChartInput,
      { startAt: plotBounds.startAt, endAt: plotBounds.endAt },
      isNarrowViewport ? 4 : 6,
      chartInput
    )
    : null, [renderedChartInput, plotBounds?.startAt, plotBounds?.endAt, isNarrowViewport, chartInput]);
  const activeGeometryPoint = activeTimestamp === null
    ? null
    : geometry?.points.find(point => point.timestamp === activeObservation?.timestamp) || null;

  const navigatorInput = allBrokerTrendInput;
  const navigatorGeometry = useMemo(() => overallBounds && navigatorInput.length > 0
    ? buildNetAssetsTrendGeometry(
      downsampleNetAssetsTrendInput(navigatorInput, 220),
      { startAt: overallBounds.startAt, endAt: overallBounds.endAt },
      2,
      navigatorInput
    )
    : null, [overallBounds?.startAt, overallBounds?.endAt, navigatorInput]);
  const navigatorSelection = plotBounds || overallBounds;
  const navigatorStartX = navigatorSelection && overallBounds
    ? mapTimestampToNavigatorX(navigatorSelection.startAt, overallBounds)
    : NET_ASSETS_PLOT_LEFT;
  const navigatorEndX = navigatorSelection && overallBounds
    ? mapTimestampToNavigatorX(navigatorSelection.endAt, overallBounds)
    : NET_ASSETS_PLOT_RIGHT;
  const navigatorSelectionWidth = Math.max(8, navigatorEndX - navigatorStartX);

  useEffect(() => {
    if (activeTimestamp !== null &&
        !brokerNetAssetsSnapshots.some(snapshot => snapshot.timestamp === activeTimestamp)) {
      dispatchInspection({ type: 'range-change' });
    }
  }, [activeTimestamp, brokerNetAssetsSnapshots]);

  const commitNavigatorRange = (range: NetAssetsRangeBounds) => {
    updatePeriodPreference({
      period: 'custom',
      startDate: utcDateInputValue(Math.min(range.startAt, range.endAt)),
      endDate: utcDateInputValue(Math.max(range.startAt, range.endAt))
    });
  };

  const handleNavigatorPointerDown = (event: SvgPointerEvent) => {
    if (!overallBounds || !plotBounds || overallBounds.endAt <= overallBounds.startAt) return;
    const target = event.target as Element | null;
    const kind = target?.getAttribute('data-nav-drag');
    if (kind !== 'start' && kind !== 'end' && kind !== 'pan') return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const initialBounds = navigatorDraftBounds || plotBounds;
    navigatorDragRef.current = {
      kind,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      initialBounds,
      overallBounds,
      width: Math.max(1, rect.width)
    };
    navigatorDraftBoundsRef.current = initialBounds;
    setNavigatorDraftBounds(initialBounds);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleNavigatorPointerMove = (event: SvgPointerEvent) => {
    const drag = navigatorDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const totalSpan = drag.overallBounds.endAt - drag.overallBounds.startAt;
    const delta = ((event.clientX - drag.startClientX) / drag.width) * totalSpan;
    const initialSpan = drag.initialBounds.endAt - drag.initialBounds.startAt;
    const minimumSpan = Math.min(NET_ASSETS_DAY_MS, totalSpan);
    let next: NetAssetsRangeBounds;

    if (drag.kind === 'start') {
      next = {
        startAt: clamp(
          drag.initialBounds.startAt + delta,
          drag.overallBounds.startAt,
          drag.initialBounds.endAt - minimumSpan
        ),
        endAt: drag.initialBounds.endAt
      };
    } else if (drag.kind === 'end') {
      next = {
        startAt: drag.initialBounds.startAt,
        endAt: clamp(
          drag.initialBounds.endAt + delta,
          drag.initialBounds.startAt + minimumSpan,
          drag.overallBounds.endAt
        )
      };
    } else {
      const startAt = clamp(
        drag.initialBounds.startAt + delta,
        drag.overallBounds.startAt,
        drag.overallBounds.endAt - initialSpan
      );
      next = { startAt, endAt: startAt + initialSpan };
    }

    navigatorDraftBoundsRef.current = next;
    setNavigatorDraftBounds(next);
    if (inspectionStateRef.current.timestamp !== null) {
      dispatchInspection({ type: 'range-change' });
    }
  };

  const handleNavigatorPointerUp = (event: SvgPointerEvent) => {
    const drag = navigatorDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    navigatorDragRef.current = null;
    const selected = navigatorDraftBoundsRef.current || drag.initialBounds;
    navigatorDraftBoundsRef.current = null;
    commitNavigatorRange(selected);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleNavigatorPointerCancel = (event: SvgPointerEvent) => {
    const drag = navigatorDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    navigatorDragRef.current = null;
    navigatorDraftBoundsRef.current = null;
    setNavigatorDraftBounds(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const navigateRange = (direction: -1 | 1 | 'latest') => {
    if (!overallBounds) return;
    const current = plotBounds || overallBounds;
    const overallSpan = overallBounds.endAt - overallBounds.startAt;
    const currentSpan = Math.min(current.endAt - current.startAt, overallSpan);
    let startAt: number;
    if (direction === 'latest') {
      startAt = overallBounds.endAt - currentSpan;
    } else {
      startAt = clamp(
        current.startAt + (direction * Math.max(currentSpan, NET_ASSETS_DAY_MS)),
        overallBounds.startAt,
        overallBounds.endAt - currentSpan
      );
    }
    commitNavigatorRange({ startAt, endAt: startAt + currentSpan });
  };

  const handleNavigatorKeyDown = (event: { key: string; preventDefault: () => void }) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home') return;
    if (!overallBounds || !plotBounds) return;
    event.preventDefault();
    navigateRange(event.key === 'Home' ? 'latest' : event.key === 'ArrowLeft' ? -1 : 1);
  };

  const mapChartPointer = (event: SvgPointerEvent) => {
    if (!plotBounds || brokerNetAssetsSnapshots.length === 0) return null;
    const containerRect = chartContainerRef.current?.getBoundingClientRect();
    if (!containerRect) return null;
    return mapNetAssetsChartPointer({
      clientX: event.clientX,
      clientY: event.clientY,
      svgRect: event.currentTarget.getBoundingClientRect(),
      containerRect,
      isNarrowViewport,
      plotBounds,
      observations: brokerNetAssetsSnapshots,
      chartInput
    });
  };

  const handleChartPointerDown = (event: SvgPointerEvent) => {
    if (event.pointerType === 'mouse' && event.button !== undefined && event.button !== 0) return;
    const selected = mapChartPointer(event);
    if (!selected) return;
    dispatchInspection({
      type: 'pointer-down',
      pointerId: event.pointerId,
      timestamp: selected.timestamp,
      anchor: selected.anchor,
      clientX: event.clientX,
      clientY: event.clientY
    });
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleChartPointerMove = (event: SvgPointerEvent) => {
    const pointerActive = inspectionStateRef.current.pointer?.pointerId === event.pointerId;
    if (!pointerActive && event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
    if (!pointerActive && inspectionStateRef.current.pinned) return;
    const selected = mapChartPointer(event);
    if (!selected) return;
    dispatchInspection(pointerActive ? {
      type: 'pointer-move',
      pointerId: event.pointerId,
      timestamp: selected.timestamp,
      anchor: selected.anchor,
      clientX: event.clientX,
      clientY: event.clientY
    } : {
      type: 'hover',
      timestamp: selected.timestamp,
      anchor: selected.anchor
    });
  };

  const handleChartPointerUp = (event: SvgPointerEvent) => {
    const pointer = inspectionStateRef.current.pointer;
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    const selected = mapChartPointer(event);
    if (selected) {
      dispatchInspection({
        type: 'pointer-up',
        pointerId: event.pointerId,
        timestamp: selected.timestamp,
        anchor: selected.anchor,
        clientX: event.clientX,
        clientY: event.clientY,
        retainOnRelease: event.pointerType === 'touch'
      });
    } else {
      dispatchInspection({ type: 'pointer-cancel', pointerId: event.pointerId });
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleChartPointerCancel = (event: SvgPointerEvent) => {
    dispatchInspection({ type: 'pointer-cancel', pointerId: event.pointerId });
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleChartKeyDown = (event: { key: string; preventDefault: () => void }) => {
    if (brokerNetAssetsSnapshots.length === 0) return;
    if (event.key === 'Escape') {
      dispatchInspection({ type: 'clear' });
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const currentIndex = activeTimestamp === null
      ? brokerNetAssetsSnapshots.length - 1
      : findNearestNetAssetsTrendInputIndex(chartInput, activeTimestamp);
    const nextIndex = clamp(
      currentIndex + (event.key === 'ArrowLeft' ? -1 : 1),
      0,
      brokerNetAssetsSnapshots.length - 1
    );
    dispatchInspection({
      type: 'keyboard-select',
      timestamp: brokerNetAssetsSnapshots[nextIndex].timestamp
    });
  };


  return {
    periodPreference,
    backfillStatus,
    isNarrowViewport,
    inspectionState,
    chartContainerRef,
    chartSvgRef,
    bounds,
    brokerNetAssetsSnapshots,
    currency,
    brokerObservationCount,
    latest,
    first,
    activeTimestamp,
    activeObservation,
    observationInspection,
    previousObservation,
    geometry,
    activeGeometryPoint,
    navigatorGeometry,
    overallBounds,
    plotBounds,
    navigatorStartX,
    navigatorEndX,
    navigatorSelectionWidth,
    dispatchInspection,
    updatePeriodPreference,
    navigateRange,
    handleNavigatorPointerDown,
    handleNavigatorPointerMove,
    handleNavigatorPointerUp,
    handleNavigatorPointerCancel,
    handleNavigatorKeyDown,
    handleChartPointerDown,
    handleChartPointerMove,
    handleChartPointerUp,
    handleChartPointerCancel,
    handleChartKeyDown
  };
}

export type NetAssetsChartGeometry = NonNullable<ReturnType<typeof buildNetAssetsTrendGeometry>>;
export type NetAssetsChartViewModel = ReturnType<typeof usePortfolioNetAssetsChart>;
