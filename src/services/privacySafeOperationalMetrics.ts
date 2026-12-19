type PrivacySafeMetricCategory = 'cloud-sync' | 'cloud-sync-snapshot' | 'provider' | 'reconciliation' | 'pwa' | 'runtime' | 'legacy-crypto';
type PrivacySafeMetricOutcome = 'success' | 'conflict' | 'error' | 'timeout';

interface PrivacySafeMetric {
  timestamp: number;
  category: PrivacySafeMetricCategory;
  outcome: PrivacySafeMetricOutcome;
  durationBucket: 'under-100ms' | 'under-1s' | 'under-10s' | 'over-10s';
}

export interface PrivacySafeMetricsStore {
  getSnapshot: () => PrivacySafeMetric[];
  record: (category: PrivacySafeMetricCategory, outcome: PrivacySafeMetricOutcome, durationMs: number, timestamp?: number) => PrivacySafeMetric;
  clear: () => void;
}

const STORAGE_KEY = 'portfolio_privacy_safe_metrics_v1';
const MAX_METRICS = 100;
const CATEGORIES = new Set<PrivacySafeMetricCategory>(['cloud-sync', 'cloud-sync-snapshot', 'provider', 'reconciliation', 'pwa', 'runtime', 'legacy-crypto']);
const OUTCOMES = new Set<PrivacySafeMetricOutcome>(['success', 'conflict', 'error', 'timeout']);

function browserSessionStorage(): Storage | null {
  try { return typeof sessionStorage === 'undefined' ? null : sessionStorage; } catch { return null; }
}

function durationBucket(durationMs: number): PrivacySafeMetric['durationBucket'] {
  const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  if (duration < 100) return 'under-100ms';
  if (duration < 1_000) return 'under-1s';
  if (duration < 10_000) return 'under-10s';
  return 'over-10s';
}

export function createPrivacySafeMetricsStore(getStorage: () => Storage | null = browserSessionStorage): PrivacySafeMetricsStore {
  let metrics: PrivacySafeMetric[] = [];
  try {
    const parsed = JSON.parse(getStorage()?.getItem(STORAGE_KEY) || '[]');
    if (Array.isArray(parsed)) {
      metrics = parsed.filter((entry) => entry && typeof entry === 'object' &&
        CATEGORIES.has(entry.category) && OUTCOMES.has(entry.outcome) &&
        ['under-100ms', 'under-1s', 'under-10s', 'over-10s'].includes(entry.durationBucket) &&
        Number.isSafeInteger(entry.timestamp) && entry.timestamp > 0 &&
        Object.keys(entry).every((key) => ['timestamp', 'category', 'outcome', 'durationBucket'].includes(key)))
        .map((entry) => ({ timestamp: entry.timestamp, category: entry.category, outcome: entry.outcome, durationBucket: entry.durationBucket }))
        .slice(0, MAX_METRICS);
    }
  } catch {
    metrics = [];
  }

  const persist = () => {
    try { getStorage()?.setItem(STORAGE_KEY, JSON.stringify(metrics)); } catch { /* Metrics are best effort. */ }
  };

  return {
    getSnapshot: () => metrics.map((entry) => ({ ...entry })),
    record: (category, outcome, durationMs, timestamp = Date.now()) => {
      if (!CATEGORIES.has(category) || !OUTCOMES.has(outcome)) throw new TypeError('Invalid operational metric.');
      const entry: PrivacySafeMetric = { timestamp, category, outcome, durationBucket: durationBucket(durationMs) };
      metrics = [entry, ...metrics].slice(0, MAX_METRICS);
      persist();
      return { ...entry };
    },
    clear: () => {
      metrics = [];
      try { getStorage()?.removeItem(STORAGE_KEY); } catch { /* Clearing metrics is best effort. */ }
    }
  };
}

export const privacySafeOperationalMetrics = createPrivacySafeMetricsStore();
