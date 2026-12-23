import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  buildNetAssetsObservedPlotBounds,
  buildNetAssetsPeriodBounds,
  buildNetAssetsTrendGeometry,
  downsampleNetAssetsTrendInput,
  findNearestNetAssetsTrendInputIndex,
  inspectNearestNetAssetsObservation
} from '../domain/portfolioNetAssetsChart';
import {
  createNetAssetsChartInspectionState,
  positionNetAssetsChartTooltip,
  reduceNetAssetsChartInspection,
  type NetAssetsChartInspectionAction
} from '../ui/netAssetsChartInspection';
import {
  getPortfolioPerformancePeriodPreference,
  savePortfolioPerformancePeriodPreference,
  type PortfolioPerformancePeriod,
  type PortfolioPerformancePeriodPreference
} from '../services/storage';
import type { BrokerNetAssetsObservation } from '../types/portfolio';
import { getAppLanguage } from '../services/i18n';
import { getDateTimeFormatter } from '../utils/intlFormatters';
import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import { addUiEventListener, emitUiEvent, removeUiEventListener } from '../ui/uiEventBus';

interface PortfolioNetAssetsChartProps {
  observations: readonly BrokerNetAssetsObservation[];
  label: (value: string) => string;
  formatMoney: (value: number, currency: string) => string;
}

interface NetAssetsRangeBounds {
  startAt: number;
  endAt: number;
}

interface NavigatorDragState {
  kind: 'start' | 'end' | 'pan';
  pointerId: number;
  startClientX: number;
  initialBounds: NetAssetsRangeBounds;
  overallBounds: NetAssetsRangeBounds;
  width: number;
}

interface SvgPointerEvent {
  pointerId: number;
  pointerType: string;
  button?: number;
  clientX: number;
  clientY: number;
  currentTarget: SVGSVGElement;
  target: EventTarget | null;
  preventDefault: () => void;
}

const NET_ASSETS_DAY_MS = 86_400_000;
const NET_ASSETS_PLOT_LEFT = 160;
const NET_ASSETS_PLOT_RIGHT = 862;
const NET_ASSETS_TOOLTIP_MAX_WIDTH = 188;
const NET_ASSETS_TOOLTIP_AXIS_INSET = 26;

const NET_ASSETS_PERIODS: ReadonlyArray<{
  period: PortfolioPerformancePeriod;
  title: string;
  accessibleLabel: string;
}> = [
  { period: 'week', title: '1W', accessibleLabel: 'One week' },
  { period: 'month', title: '1M', accessibleLabel: 'One month' },
  { period: 'quarter', title: '3M', accessibleLabel: 'Three months' },
  { period: 'half-year', title: '6M', accessibleLabel: 'Six months' },
  { period: 'ytd', title: 'YTD', accessibleLabel: 'Year to date' },
  { period: 'year', title: '1Y', accessibleLabel: 'One year' },
  { period: 'three-years', title: '3Y', accessibleLabel: 'Three years' },
  { period: 'all', title: 'ALL', accessibleLabel: 'All available history' }
];

function utcDateInputValue(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function defaultCustomNetAssetsRange(now = Date.now()): Pick<PortfolioPerformancePeriodPreference, 'startDate' | 'endDate'> {
  const endAt = Math.max(0, Math.floor(now));
  return {
    startDate: utcDateInputValue(Math.max(0, endAt - 29 * NET_ASSETS_DAY_MS)),
    endDate: utcDateInputValue(endAt)
  };
}

function formatUtcDate(timestamp: number): string {
  return getDateTimeFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC'
  }).format(new Date(timestamp));
}

function formatUtcDateAxisTick(timestamp: number, selectedSpanMs: number): string {
  const options = selectedSpanMs < 2 * NET_ASSETS_DAY_MS
    ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } as const
    : selectedSpanMs <= 120 * NET_ASSETS_DAY_MS
      ? { month: 'short', day: 'numeric' } as const
      : { month: 'short', year: '2-digit' } as const;
  return getDateTimeFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    ...options,
    timeZone: 'UTC'
  }).format(new Date(timestamp));
}

function formatCompactAxisMoney(value: number, currency: string): string {
  const compact = Math.abs(value) >= 1_000;
  return new Intl.NumberFormat(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    style: 'currency',
    currency,
    notation: compact ? 'compact' : 'standard',
    maximumFractionDigits: compact ? 1 : 2
  }).format(value);
}

function formatSignedMoney(value: number, currency: string, formatMoney: (value: number, currency: string) => string): string {
  return (value > 0 ? '+' : '') + formatMoney(value, currency);
}

function formatPercentageChange(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const formatted = new Intl.NumberFormat(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    maximumFractionDigits: 2
  }).format(value);
  return (value > 0 ? '+' : '') + formatted + '%';
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function rangeForPreference(
  preference: PortfolioPerformancePeriodPreference,
  observations: readonly BrokerNetAssetsObservation[]
): NetAssetsRangeBounds | null {
  const periodBounds = buildNetAssetsPeriodBounds(preference);
  if (!periodBounds || observations.length === 0) return null;
  return buildNetAssetsObservedPlotBounds(
    periodBounds,
    observations[0].timestamp,
    observations[observations.length - 1].timestamp
  );
}

function mapTimestampToNavigatorX(timestamp: number, bounds: NetAssetsRangeBounds): number {
  const span = bounds.endAt - bounds.startAt;
  if (span <= 0) return (NET_ASSETS_PLOT_LEFT + NET_ASSETS_PLOT_RIGHT) / 2;
  return NET_ASSETS_PLOT_LEFT +
    ((timestamp - bounds.startAt) / span) * (NET_ASSETS_PLOT_RIGHT - NET_ASSETS_PLOT_LEFT);
}

export function PortfolioNetAssetsChart({
  observations,
  label,
  formatMoney
}: PortfolioNetAssetsChartProps) {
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
  const tooltipRef = useRef<HTMLDivElement | null>(null);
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
    const statusListener = (event: { detail: { syncing: boolean; remainingCount: number } }) => {
      setBackfillStatus(event.detail);
    };
    const media = window.matchMedia('(max-width: 639px)');
    const updateViewport = () => setIsNarrowViewport(media.matches);
    addUiEventListener('portfolio:net-assets-backfill-status', statusListener);
    media.addEventListener('change', updateViewport);
    updateViewport();
    emitUiEvent('portfolio:net-assets-backfill-status-request');
    return () => {
      removeUiEventListener('portfolio:net-assets-backfill-status', statusListener);
      media.removeEventListener('change', updateViewport);
    };
  }, []);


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
    emitUiEvent('portfolio:net-assets-period-changed', {
      period: next.period,
      ...(next.startDate ? { startDate: next.startDate } : {}),
      ...(next.endDate ? { endDate: next.endDate } : {})
    });
  };

  const bounds = buildNetAssetsPeriodBounds(periodPreference);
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
  const basePlotBounds = rangeForPreference(periodPreference, allBrokerNetAssetsSnapshots);
  const plotBounds = navigatorDraftBounds || basePlotBounds;
  const brokerNetAssetsSnapshots = useMemo(() => plotBounds
    ? allBrokerNetAssetsSnapshots.filter(snapshot =>
      snapshot.timestamp >= plotBounds.startAt && snapshot.timestamp <= plotBounds.endAt)
    : [], [allBrokerNetAssetsSnapshots, plotBounds?.startAt, plotBounds?.endAt]);
  const currency = 'USD';
  const brokerObservationCount = brokerNetAssetsSnapshots.length;
  const latest = brokerNetAssetsSnapshots[brokerObservationCount - 1] || null;
  const first = brokerNetAssetsSnapshots[0] || null;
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
    const rect = event.currentTarget.getBoundingClientRect();
    const viewBoxWidth = isNarrowViewport ? 440 : 880;
    const scale = Math.min(rect.width / viewBoxWidth, rect.height / 212);
    const horizontalOffset = (rect.width - (viewBoxWidth * scale)) / 2;
    const svgX = clamp(
      (event.clientX - rect.left - horizontalOffset) / Math.max(0.001, scale),
      0,
      viewBoxWidth
    );
    const plotX = isNarrowViewport ? svgX * 2 : svgX;
    const fraction = clamp(
      (plotX - NET_ASSETS_PLOT_LEFT) / (NET_ASSETS_PLOT_RIGHT - NET_ASSETS_PLOT_LEFT),
      0,
      1
    );
    const timestamp = plotBounds.startAt + (fraction * (plotBounds.endAt - plotBounds.startAt));
    const index = findNearestNetAssetsTrendInputIndex(chartInput, timestamp);
    if (index < 0) return null;
    const containerRect = chartContainerRef.current?.getBoundingClientRect();
    if (!containerRect) return null;
    return {
      timestamp: brokerNetAssetsSnapshots[index].timestamp,
      anchor: {
        x: event.clientX - containerRect.left,
        y: event.clientY - containerRect.top
      }
    };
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

  return (
    <section id="portfolioNetAssetsChart" class="mt-4 rounded-xl border border-slate-800 bg-slate-950/40 p-3 sm:p-4" data-testid="portfolio-net-assets-trend">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 class="text-sm font-bold text-slate-100">{label('Net assets')}</h4>
          {latest && (
            <div class="mt-1 text-lg font-bold tabular-nums text-slate-100 sm:text-xl">
              {formatMoney(latest.netAssets, currency)}
              <span class="ml-2 text-[10px] font-medium text-slate-500">{label('As of')} {formatUtcDate(latest.timestamp)}</span>
            </div>
          )}
          {latest && (
            <div class="mt-1 text-[10px] text-slate-400" data-testid="net-assets-source">
              {label('Broker report')}
            </div>
          )}
        </div>
        {brokerObservationCount > 0 && (
          <span class="text-[10px] tabular-nums text-slate-500">
            {label('Broker observations')}: {brokerObservationCount}
          </span>
        )}
      </div>

      {backfillStatus.syncing && (
        <p class="mt-2 text-[10px] text-slate-400" role="status" aria-live="polite" data-testid="net-assets-backfill-status">
          {label('Loading older TradeNet broker reports in the background…')}
          {backfillStatus.remainingCount > 0 && (
            <span class="ml-1 tabular-nums">({backfillStatus.remainingCount})</span>
          )}
        </p>
      )}

      {brokerObservationCount > 0 && (
        <div class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[10px]" aria-label={label('Valuation source legend')} data-testid="net-assets-source-legend">
          <span class="text-emerald-300">{label('Broker report (plotted)')}: {brokerObservationCount}</span>
        </div>
      )}

      <div class="mt-3 flex flex-wrap gap-1.5" role="group" aria-label={label('Net assets period')} data-testid="net-assets-period-controls">
        {NET_ASSETS_PERIODS.map(({ period, title, accessibleLabel }) => (
          <button
            type="button"
            key={period}
            aria-label={label(accessibleLabel)}
            aria-pressed={periodPreference.period === period}
            class={periodPreference.period === period
              ? 'min-w-10 rounded-md border border-emerald-400 bg-emerald-500 px-2.5 py-2 text-xs font-semibold text-white shadow-sm'
              : 'min-w-10 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-medium text-slate-300 hover:border-slate-500'}
            onClick={() => updatePeriodPreference({ ...periodPreference, period })}
          >
            {label(title)}
          </button>
        ))}
        <button
          type="button"
          key="custom"
          aria-pressed={periodPreference.period === 'custom'}
          aria-label={label('Custom date range')}
          class={periodPreference.period === 'custom'
            ? 'rounded-md border border-emerald-400 bg-emerald-500 px-3 py-2 text-xs font-semibold text-white shadow-sm'
            : 'rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 hover:border-slate-500'}
          onClick={() => updatePeriodPreference({
            ...defaultCustomNetAssetsRange(),
            ...periodPreference,
            period: 'custom'
          })}
        >
          {label('Custom')}
        </button>
      </div>

      {periodPreference.period === 'custom' && (
        <div class="mt-3 grid grid-cols-1 gap-3 rounded-lg border border-slate-800 bg-slate-900/60 p-3 sm:grid-cols-2">
          <label class="flex flex-col gap-1 text-[10px] font-medium text-slate-400">
            {label('Start date')}
            <input
              type="date"
              value={periodPreference.startDate || ''}
              {...nonAuthFieldProps}
              class="min-h-9 rounded-md border border-slate-700 bg-slate-950 px-2 text-xs text-slate-100"
              onChange={event => updatePeriodPreference({
                ...periodPreference,
                period: 'custom',
                startDate: event.currentTarget.value
              })}
            />
          </label>
          <label class="flex flex-col gap-1 text-[10px] font-medium text-slate-400">
            {label('End date')}
            <input
              type="date"
              value={periodPreference.endDate || ''}
              {...nonAuthFieldProps}
              class="min-h-9 rounded-md border border-slate-700 bg-slate-950 px-2 text-xs text-slate-100"
              onChange={event => updatePeriodPreference({
                ...periodPreference,
                period: 'custom',
                endDate: event.currentTarget.value
              })}
            />
          </label>
        </div>
      )}

      {!bounds ? (
        <p class="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">
          {label('Select a valid date range.')}
        </p>
      ) : brokerNetAssetsSnapshots.length === 0 ? (
        <p class="mt-3 rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-xs text-slate-400" role="status">
          {label('No broker-reported net assets observations for this period.')}
        </p>
      ) : !geometry ? (
        <p class="mt-3 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">
          {label('Net assets history contains invalid or duplicate observations.')}
        </p>
      ) : (
        <>
          <div class="mt-3 min-w-0" role="region" aria-label={label('Net assets')}>
            <div class="net-assets-chart-surface min-w-0" ref={chartContainerRef} data-testid="net-assets-chart-surface">
            <svg
              ref={chartSvgRef}
              class="block h-52 min-w-0 w-full touch-pan-y text-fuchsia-300"
              viewBox={isNarrowViewport ? '0 0 440 212' : '0 0 880 212'}
              role="group"
              tabIndex={0}
              aria-label={label('Net assets chart. Use left and right arrow keys to inspect broker observations.')}
              data-testid="portfolio-net-assets-svg"
              onPointerDown={handleChartPointerDown}
              onPointerMove={handleChartPointerMove}
              onPointerUp={handleChartPointerUp}
              onPointerCancel={handleChartPointerCancel}
              onPointerLeave={() => dispatchInspection({ type: 'pointer-leave' })}
              onKeyDown={handleChartKeyDown}
            >
              <title>{label('Net assets')}</title>
              <g transform={isNarrowViewport ? 'scale(0.5 1)' : undefined}>
                {geometry.gridlines.map((line, index) => (
                  <line
                    key={index}
                    x1="160"
                    x2="862"
                    y1={line.y}
                    y2={line.y}
                    stroke="currentColor"
                    strokeDasharray="3 5"
                    class="text-slate-700"
                  />
                ))}
                {geometry.gaps.map(gap => (
                  <rect
                    key={gap.startAt + ':' + gap.endAt}
                    x={gap.startX}
                    y="18"
                    width={Math.max(2, gap.endX - gap.startX)}
                    height="160"
                    fill="#f59e0b"
                    opacity="0.08"
                    data-testid="net-assets-missing-gap"
                  >
                    <title>
                      {gap.missingTradingDays} {label('Missing broker reports on expected trading days')}
                    </title>
                  </rect>
                ))}
                {geometry.segments.map((segment, index) => segment.length > 1 ? (
                  <polyline
                    key={'segment-' + index}
                    points={segment.map(point => point.x + ',' + point.y).join(' ')}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    data-testid="net-assets-observation"
                    data-valuation-source="broker"
                  />
                ) : (
                  <circle
                    key={'single-' + index}
                    cx={segment[0].x}
                    cy={segment[0].y}
                    r="2.5"
                    fill="currentColor"
                    data-valuation-source="broker"
                  />
                ))}
                {activeGeometryPoint && (
                  <g data-testid="net-assets-crosshair" pointerEvents="none">
                    <line
                      x1={activeGeometryPoint.x}
                      x2={activeGeometryPoint.x}
                      y1="18"
                      y2="178"
                      stroke="#6ee7b7"
                      strokeDasharray="3 4"
                      strokeWidth="1.25"
                      opacity="0.9"
                    />
                    <line
                      x1="160"
                      x2="862"
                      y1={activeGeometryPoint.y}
                      y2={activeGeometryPoint.y}
                      stroke="#6ee7b7"
                      strokeDasharray="3 4"
                      strokeWidth="1.25"
                      opacity="0.75"
                    />
                    <circle
                      cx={activeGeometryPoint.x}
                      cy={activeGeometryPoint.y}
                      r="11"
                      fill="#f0abfc"
                      opacity="0.18"
                      class="net-assets-chart-active-marker-glow"
                    />
                    <circle
                      cx={activeGeometryPoint.x}
                      cy={activeGeometryPoint.y}
                      r="6.5"
                      fill="#f0abfc"
                      stroke="#fff"
                      strokeWidth="1.75"
                    />
                  </g>
                )}
                {geometry.dateAxisTicks.map(tick => (
                  <line
                    key={tick.timestamp}
                    x1={tick.x}
                    x2={tick.x}
                    y1="178"
                    y2="184"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    class="text-slate-400"
                  />
                ))}
              </g>
              <g aria-label={label('Net assets value axis')} data-testid="net-assets-value-axis">
                {geometry.gridlines.map((line, index) => (
                  <text
                    key={index}
                    x={isNarrowViewport ? 76 : 152}
                    y={line.y + 4}
                    textAnchor="end"
                    class="fill-slate-300"
                    fontSize={isNarrowViewport ? 12 : 11}
                    fontWeight="600"
                  >
                    {formatCompactAxisMoney(line.value, currency)}
                    <title>{formatMoney(line.value, currency)}</title>
                  </text>
                ))}
              </g>
              {activeObservation && activeGeometryPoint && (
                <g data-testid="net-assets-active-value-label" pointerEvents="none">
                  <rect
                    x={isNarrowViewport ? 2 : 82}
                    y={clamp(activeGeometryPoint.y - 10, 18, 160)}
                    width={isNarrowViewport ? 72 : 68}
                    height="20"
                    rx="4"
                    fill="#0f766e"
                    stroke="#5eead4"
                    strokeWidth="0.8"
                  />
                  <text
                    x={isNarrowViewport ? 38 : 116}
                    y={clamp(activeGeometryPoint.y + 4, 32, 174)}
                    textAnchor="middle"
                    fill="#f0fdfa"
                    fontSize={isNarrowViewport ? 10 : 9}
                    fontWeight="700"
                  >
                    {formatCompactAxisMoney(activeObservation.netAssets, currency)}
                  </text>
                </g>
              )}
              <g aria-label={label('Net assets date axis')} data-testid="net-assets-date-axis">
                {geometry.dateAxisTicks.map((tick, index) => (
                  <g key={tick.timestamp} data-testid="net-assets-date-tick">
                    <text
                      x={isNarrowViewport ? tick.x * 0.5 : tick.x}
                      y="200"
                      textAnchor={index === 0 ? 'start' : index === geometry.dateAxisTicks.length - 1 ? 'end' : 'middle'}
                      class="fill-slate-300"
                      fontSize={isNarrowViewport ? 12 : 11}
                      fontWeight="600"
                    >
                      {formatUtcDateAxisTick(tick.timestamp, (plotBounds?.endAt ?? tick.timestamp) - (plotBounds?.startAt ?? tick.timestamp))}
                      <title>{formatUtcDate(tick.timestamp)}</title>
                    </text>
                  </g>
                ))}
              </g>

            </svg>
            {activeObservation && observationInspection && (() => {
              const containerRect = chartContainerRef.current?.getBoundingClientRect();
              const svgRect = chartSvgRef.current?.getBoundingClientRect();
              let pointAnchor = inspectionState.anchor;
              const viewBoxWidth = isNarrowViewport ? 440 : 880;
              const scale = svgRect
                ? Math.min(svgRect.width / viewBoxWidth, svgRect.height / 212)
                : 1;
              const horizontalOffset = svgRect ? (svgRect.width - viewBoxWidth * scale) / 2 : 0;
              const verticalOffset = svgRect ? (svgRect.height - 212 * scale) / 2 : 0;
              const svgPointX = activeGeometryPoint
                ? (isNarrowViewport ? activeGeometryPoint.x * 0.5 : activeGeometryPoint.x)
                : 0;
              const pointX = containerRect && svgRect && activeGeometryPoint
                ? svgRect.left - containerRect.left + horizontalOffset + svgPointX * scale
                : pointAnchor?.x ?? 0;
              const pointY = containerRect && svgRect && activeGeometryPoint
                ? svgRect.top - containerRect.top + verticalOffset + activeGeometryPoint.y * scale
                : pointAnchor?.y ?? 0;
              if (!pointAnchor && activeGeometryPoint) pointAnchor = { x: pointX, y: pointY };
              if (!containerRect || !pointAnchor) return null;
              const tooltipWidth = tooltipRef.current?.offsetWidth || Math.min(NET_ASSETS_TOOLTIP_MAX_WIDTH, Math.max(1, containerRect.width - 16));
              const tooltipHeight = tooltipRef.current?.offsetHeight || 120;
              const position = positionNetAssetsChartTooltip({
                containerWidth: containerRect.width,
                containerHeight: containerRect.height,
                anchorX: pointAnchor.x,
                anchorY: pointAnchor.y,
                pointX,
                pointY,
                tooltipWidth,
                tooltipHeight,
                bottomInset: NET_ASSETS_TOOLTIP_AXIS_INSET
              });
              const absoluteChange = observationInspection.absoluteChange;
              const percentageChange = observationInspection.percentageChange;
              return (
                <div
                  ref={tooltipRef}
                  class="net-assets-inspection-tooltip"
                  style={{ left: position.left + 'px', top: position.top + 'px' }}
                  role="tooltip"
                  data-testid="net-assets-inspection-tooltip"
                  data-tooltip-side={position.side}
                >
                  <div class="text-[10px] font-semibold tracking-wide text-fuchsia-200">
                    {formatUtcDate(activeObservation.timestamp)}
                  </div>
                  <div class="mt-0.5 text-sm font-bold tabular-nums text-white">
                    {formatMoney(activeObservation.netAssets, currency)}
                  </div>
                  <div class="mt-1.5 grid grid-cols-2 gap-x-2 gap-y-1 border-t border-slate-700/80 pt-1.5">
                    <div>
                      <div class="text-[9px] text-slate-400">{label('Change')}</div>
                      <div class="text-[11px] font-semibold tabular-nums text-slate-100">
                        {absoluteChange === null ? '—' : formatSignedMoney(absoluteChange, currency, formatMoney)}
                      </div>
                    </div>
                    <div>
                      <div class="text-[9px] text-slate-400">{label('Change %')}</div>
                      <div class="text-[11px] font-semibold tabular-nums text-slate-100">
                        {formatPercentageChange(percentageChange)}
                      </div>
                    </div>
                  </div>
                  <div class="mt-0.5 text-[9px] text-slate-500">
                    {previousObservation
                      ? label('Previous report') + ': ' + formatUtcDate(previousObservation.timestamp)
                      : label('No previous broker report')}
                  </div>
                </div>
              );
            })()}
            </div>
          </div>

          {brokerObservationCount > 0 && (
            <div class="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500" data-testid="net-assets-observed-range">
              <span class="space-y-0.5">
                <span class="block">
                  {label('Available data')}: {formatUtcDate(first?.timestamp ?? latest?.timestamp ?? 0)} – {formatUtcDate(latest?.timestamp ?? 0)}
                </span>
                {periodPreference.period !== 'all' && bounds && (
                  <span class="block text-slate-500" data-testid="net-assets-selected-range">
                    {label('Selected period')}: {formatUtcDate(plotBounds?.startAt ?? bounds.startAt)} – {formatUtcDate(plotBounds?.endAt ?? bounds.endAt)}
                  </span>
                )}
                <span class="block text-slate-500">{label('Chart spans available broker observations only.')}</span>
              </span>
              {brokerObservationCount > 1 && (
                <span class="font-mono tabular-nums text-slate-300">
                  {formatMoney(first?.netAssets ?? 0, currency)} → {formatMoney(latest?.netAssets ?? 0, currency)}
                </span>
              )}
            </div>
          )}

          {geometry.gaps.length > 0 && (
            <p class="mt-2 text-[10px] text-amber-300/90" role="status" data-testid="net-assets-missing-observations">
              {label('Missing broker reports on expected trading days')}: {geometry.gaps.reduce((total, gap) => total + gap.missingTradingDays, 0)}.
              {' '}{label('Line breaks show incomplete report sequences; weekends and exchange holidays are excluded.')}
            </p>
          )}

          {navigatorGeometry && overallBounds && plotBounds && (
            <div class="mt-4 rounded-lg border border-slate-800 bg-slate-900/50 p-3" data-testid="net-assets-range-navigator">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div class="text-[10px] font-semibold text-slate-300">{label('Historical range navigator')}</div>
                  <div class="text-[10px] text-slate-500">{label('Drag the selection to move through history. Drag either edge to resize it.')}</div>
                </div>
                <div class="flex gap-1">
                  <button
                    type="button"
                    class="rounded border border-slate-700 px-2 py-1 text-[10px] text-slate-300 disabled:opacity-40"
                    disabled={plotBounds.startAt <= overallBounds.startAt}
                    onClick={() => navigateRange(-1)}
                  >
                    {label('Previous range')}
                  </button>
                  <button
                    type="button"
                    class="rounded border border-slate-700 px-2 py-1 text-[10px] text-slate-300 disabled:opacity-40"
                    disabled={plotBounds.endAt >= overallBounds.endAt}
                    onClick={() => navigateRange(1)}
                  >
                    {label('Next range')}
                  </button>
                  <button
                    type="button"
                    class="rounded border border-emerald-800 px-2 py-1 text-[10px] text-emerald-300 disabled:opacity-40"
                    disabled={plotBounds.endAt >= overallBounds.endAt}
                    onClick={() => navigateRange('latest')}
                  >
                    {label('Latest range')}
                  </button>
                </div>
              </div>
              <svg
                class="mt-2 block h-16 w-full touch-none select-none"
                viewBox="0 0 880 72"
                preserveAspectRatio="none"
                role="group"
                tabIndex={0}
                aria-label={label('Overview of all available broker observations. Use arrow keys to move the selected range.')}
                data-testid="net-assets-navigator-svg"
                onPointerDown={handleNavigatorPointerDown}
                onPointerMove={handleNavigatorPointerMove}
                onPointerUp={handleNavigatorPointerUp}
                onPointerCancel={handleNavigatorPointerCancel}
                onKeyDown={handleNavigatorKeyDown}
              >
                <rect x="160" y="3" width="702" height="66" rx="5" fill="#0f172a" stroke="#334155" />
                <g transform="translate(0 -2) scale(1 0.36)" pointerEvents="none">
                  {navigatorGeometry.segments.map((segment, index) => segment.length > 1 ? (
                    <polyline
                      key={'navigator-segment-' + index}
                      points={segment.map(point => point.x + ',' + point.y).join(' ')}
                      fill="none"
                      stroke="#64748b"
                      strokeWidth="4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  ) : null)}
                </g>
                <rect
                  x={navigatorStartX}
                  y="4"
                  width={navigatorSelectionWidth}
                  height={64}
                  rx="4"
                  fill="#10b981"
                  fillOpacity="0.14"
                  stroke="#34d399"
                  strokeWidth="1.5"
                  data-nav-drag="pan"
                  data-testid="net-assets-navigator-selection"
                  class="cursor-grab active:cursor-grabbing"
                />
                <rect
                  x={navigatorStartX - 4}
                  y="3"
                  width="10"
                  height={66}
                  rx="2"
                  fill="#34d399"
                  data-nav-drag="start"
                  role="slider"
                  aria-label={label('Start of selected range')}
                  aria-valuemin={overallBounds.startAt}
                  aria-valuemax={overallBounds.endAt}
                  aria-valuenow={plotBounds.startAt}
                  aria-valuetext={formatUtcDate(plotBounds.startAt)}
                  class="cursor-ew-resize"
                />
                <rect
                  x={navigatorEndX - 6}
                  y="3"
                  width="10"
                  height={66}
                  rx="2"
                  fill="#34d399"
                  data-nav-drag="end"
                  role="slider"
                  aria-label={label('End of selected range')}
                  aria-valuemin={overallBounds.startAt}
                  aria-valuemax={overallBounds.endAt}
                  aria-valuenow={plotBounds.endAt}
                  aria-valuetext={formatUtcDate(plotBounds.endAt)}
                  class="cursor-ew-resize"
                />
              </svg>
              <div class="mt-1 flex justify-between text-[10px] text-slate-500">
                <span>{formatUtcDate(overallBounds.startAt)}</span>
                <span>{formatUtcDate(overallBounds.endAt)}</span>
              </div>
            </div>
          )}
          {brokerObservationCount === 1 && (
            <p class="mt-2 text-[10px] text-slate-500" role="status" data-testid="net-assets-single-observation">
              {label('One broker observation is available; a trend requires at least two.')}
            </p>
          )}
        </>
      )}
    </section>
  );
}
