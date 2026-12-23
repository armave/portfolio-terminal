type NetAssetsChartPeriod = 'week' | 'month' | 'ytd' | 'year' | 'all' | 'custom';

interface NetAssetsChartPeriodPreference {
  period: NetAssetsChartPeriod;
  startDate?: string;
  endDate?: string;
}

interface NetAssetsTrendInput {
  timestamp: number;
  equity: number;
}

interface NetAssetsTrendCoordinate extends NetAssetsTrendInput {
  x: number;
  y: number;
}

interface NetAssetsTrendGridline {
  value: number;
  y: number;
}

interface NetAssetsDateAxisTick {
  timestamp: number;
  x: number;
}

interface NetAssetsTrendGeometry {
  points: NetAssetsTrendCoordinate[];
  gridlines: NetAssetsTrendGridline[];
  dateAxisTicks: NetAssetsDateAxisTick[];
}

interface NetAssetsPeriodBounds {
  startAt: number;
  endAt: number;
}

const NET_ASSETS_DAY_MS = 86_400_000;

/** Validate strict UTC date-only inputs without relying on the host timezone. */
function parseUtcDateInput(value: string | undefined): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const timestamp = Date.parse(value + 'T00:00:00.000Z');
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) return null;
  return timestamp;
}

/** Resolve chart period boundaries using UTC calendar dates, never host-local dates. */
export function buildNetAssetsPeriodBounds(
  preference: NetAssetsChartPeriodPreference,
  now = Date.now()
): NetAssetsPeriodBounds | null {
  if (!Number.isFinite(now) || now < 0) return null;
  const endAt = Math.floor(now);
  const current = new Date(endAt);
  let startAt: number;

  if (preference.period === 'week') {
    startAt = Math.max(0, endAt - 7 * NET_ASSETS_DAY_MS);
  } else if (preference.period === 'month') {
    startAt = Math.max(0, endAt - 30 * NET_ASSETS_DAY_MS);
  } else if (preference.period === 'ytd') {
    startAt = Date.UTC(current.getUTCFullYear(), 0, 1);
  } else if (preference.period === 'year') {
    startAt = Math.max(0, endAt - 365 * NET_ASSETS_DAY_MS);
  } else if (preference.period === 'all') {
    startAt = 0;
  } else {
    const start = parseUtcDateInput(preference.startDate);
    const end = parseUtcDateInput(preference.endDate);
    if (start === null || end === null || start > end) return null;
    return { startAt: start, endAt: end + NET_ASSETS_DAY_MS - 1 };
  }

  return { startAt, endAt };
}

/** Project account-currency equity observations into chart coordinates without changing the values. */
export function buildNetAssetsTrendGeometry(
  input: readonly NetAssetsTrendInput[],
  selectedBounds?: NetAssetsPeriodBounds
): NetAssetsTrendGeometry | null {
  if (input.length === 0 || input.some(point =>
    !Number.isSafeInteger(point.timestamp) ||
    point.timestamp <= 0 ||
    typeof point.equity !== 'number' ||
    !Number.isFinite(point.equity)
  )) return null;

  const points = input.slice().sort((a, b) => a.timestamp - b.timestamp);
  if (points.some((point, index) => index > 0 && point.timestamp === points[index - 1].timestamp)) return null;

  const values = points.map(point => point.equity);
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const spread = maximum - minimum;
  const padding = spread > 0
    ? spread * 0.1
    : Math.max(Math.abs(maximum) * 0.04, 1);
  const lowerBound = minimum - padding;
  const upperBound = maximum + padding;
  const left = 160;
  const right = 862;
  const top = 18;
  const bottom = 178;
  const domainStart = selectedBounds?.startAt ?? points[0].timestamp;
  const domainEnd = selectedBounds?.endAt ?? points[points.length - 1].timestamp;
  if (!Number.isFinite(domainStart) || !Number.isFinite(domainEnd) || domainEnd < domainStart) return null;
  const domainSpan = domainEnd - domainStart;
  const xFor = (timestamp: number) => domainSpan === 0
    ? (left + right) / 2
    : left + ((right - left) * (timestamp - domainStart)) / domainSpan;
  const yFor = (value: number) =>
    bottom - ((value - lowerBound) / (upperBound - lowerBound)) * (bottom - top);
  const dateAxisTimestamps = domainSpan === 0
    ? [domainStart]
    : Array.from({ length: 5 }, (_, index) =>
      Math.round(domainStart + (domainSpan * index) / 4)
    );

  return {
    points: points.map(point => ({
      ...point,
      x: xFor(point.timestamp),
      y: yFor(point.equity)
    })),
    gridlines: Array.from({ length: 5 }, (_, index) => {
      const value = upperBound - ((upperBound - lowerBound) * index) / 4;
      return { value, y: yFor(value) };
    }),
    dateAxisTicks: dateAxisTimestamps.map(timestamp => ({
      timestamp,
      x: xFor(timestamp)
    }))
  };
}


/** Clamp a selected period to the actual broker observations it contains. */
export function buildNetAssetsObservedPlotBounds(
  selectedBounds: NetAssetsPeriodBounds,
  firstObservationAt: number,
  latestObservationAt: number
): NetAssetsPeriodBounds | null {
  if (!Number.isSafeInteger(firstObservationAt) || !Number.isSafeInteger(latestObservationAt) ||
      firstObservationAt <= 0 || latestObservationAt < firstObservationAt ||
      !Number.isSafeInteger(selectedBounds.startAt) || !Number.isSafeInteger(selectedBounds.endAt) ||
      selectedBounds.endAt < selectedBounds.startAt) return null;
  const startAt = Math.max(selectedBounds.startAt, firstObservationAt);
  const endAt = Math.min(selectedBounds.endAt, latestObservationAt);
  return endAt < startAt ? null : { startAt, endAt };
}
