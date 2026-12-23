import { logSafeDiagnostic } from './safeDiagnostics';
import type { BrokerAssumptions } from '../types/portfolio';
import { STORAGE_KEY_RULES,STORAGE_KEY_RULES_RECOVERY,STORAGE_KEY_REFRESH_INTERVAL,STORAGE_KEY_GUEST_REFRESH_INTERVAL,STORAGE_KEY_WORKSPACE_DISCLOSURES,STORAGE_KEY_PORTFOLIO_PERFORMANCE_PERIOD,getBrowserStorage,scopedStorageKey,parseJsonRecord } from './portfolioStorageContext';
import { DEFAULT_ADMIN_REFRESH_INTERVAL_MS,isSupportedQuoteRefreshInterval,normalizeQuoteRefreshInterval } from './portfolioAutoRefresh';
export function loadBrokerRules(): unknown {
  const storage = getBrowserStorage();
  if (!storage) return null;
  const key = scopedStorageKey(STORAGE_KEY_RULES);
  const recoveryKey = scopedStorageKey(STORAGE_KEY_RULES_RECOVERY);
  try {
    const raw = storage.getItem(key);
    if (raw) {
      const parsed = parseJsonRecord(raw);
      if (parsed) {
        try {
          if (!parseJsonRecord(storage.getItem(recoveryKey))) {
            storage.setItem(recoveryKey, raw);
          }
        } catch {
          // Seed the last-known-good settings copy best-effort.
        }
        return parsed;
      }
      try {
        JSON.parse(raw);
        console.warn('Saved broker rules have an invalid root shape; trying the recovery copy.');
      } catch (err) {
        logSafeDiagnostic('warn', 'browser-storage', err);
      }
    }

    const recoveryRaw = storage.getItem(recoveryKey);
    if (!recoveryRaw) return null;
    const recovered = parseJsonRecord(recoveryRaw);
    if (!recovered) return null;
    try {
      storage.setItem(key, recoveryRaw);
      console.warn('Recovered broker assumptions from a scoped local recovery copy.');
    } catch (error) {
      logSafeDiagnostic('warn', 'browser-storage', error);
    }
    return recovered;
  } catch (err) {
    logSafeDiagnostic('warn', 'browser-storage', err);
    return null;
  }
}

/** Save normalized broker assumptions in the active workspace scope. */
export function saveBrokerRules(rules: BrokerAssumptions): void {
  const storage = getBrowserStorage();
  if (!storage) return;
  const key = scopedStorageKey(STORAGE_KEY_RULES);
  try {
    const previous = storage.getItem(key);
    if (previous && previous !== JSON.stringify(rules)) {
      if (parseJsonRecord(previous)) {
        try {
          storage.setItem(scopedStorageKey(STORAGE_KEY_RULES_RECOVERY), previous);
        } catch {
          // Do not block the current settings write when recovery storage is full.
        }
      }
    }
    storage.setItem(key, JSON.stringify(rules));
  } catch (err) {
    logSafeDiagnostic('error', 'browser-storage', err);
  }
}

export function clearBrokerRules(): void {
  const storage = getBrowserStorage();
  if (!storage) return;
  try {
    storage.removeItem(scopedStorageKey(STORAGE_KEY_RULES));
    storage.removeItem(scopedStorageKey(STORAGE_KEY_RULES_RECOVERY));
  } catch (err) {
    logSafeDiagnostic('error', 'browser-storage', err);
  }
}

export type QuoteRefreshIntervalScope = 'admin' | 'guest';

/**
 * Gets the quote refresh interval for one account role. Guests have their own
 * preference so an administrator's saved polling interval cannot override the
 * guest's 15-second default on a shared browser.
 */
export function getQuoteRefreshInterval(
  fallback = DEFAULT_ADMIN_REFRESH_INTERVAL_MS,
  scope: QuoteRefreshIntervalScope = 'admin'
): number {
  const safeFallback = normalizeQuoteRefreshInterval(fallback, DEFAULT_ADMIN_REFRESH_INTERVAL_MS);
  const storage = getBrowserStorage();
  if (!storage) return safeFallback;
  try {
    const key = scope === 'guest' ? STORAGE_KEY_GUEST_REFRESH_INTERVAL : STORAGE_KEY_REFRESH_INTERVAL;
    const raw = storage.getItem(key);
    return raw === null || raw === undefined
      ? safeFallback
      : normalizeQuoteRefreshInterval(raw, safeFallback);
  } catch {
    return safeFallback;
  }
}

/** Saves a quote refresh preference separately for admins and guests. */
export function saveQuoteRefreshInterval(
  interval: number,
  scope: QuoteRefreshIntervalScope = 'admin'
): void {
  if (!isSupportedQuoteRefreshInterval(interval)) return;
  const storage = getBrowserStorage();
  if (!storage) return;
  try {
    const key = scope === 'guest' ? STORAGE_KEY_GUEST_REFRESH_INTERVAL : STORAGE_KEY_REFRESH_INTERVAL;
    storage.setItem(key, String(interval));
  } catch (err) {
    logSafeDiagnostic('error', 'browser-storage', err);
  }
}


export interface WorkspaceDisclosurePreferences {
  performanceOpen?: boolean;
  projectionsOpen?: boolean;
  researchOpen?: boolean;
  [preferenceKey: string]: boolean | undefined;
}

const MAX_WORKSPACE_DISCLOSURE_PREFERENCES = 96;

function isWorkspaceDisclosurePreferenceKey(value: string): boolean {
  return /^[a-z][A-Za-z0-9.-]{0,95}$/.test(value);
}

function normalizeWorkspaceDisclosurePreferences(value: unknown): WorkspaceDisclosurePreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key, open]) => isWorkspaceDisclosurePreferenceKey(key) && typeof open === 'boolean')
    .slice(-MAX_WORKSPACE_DISCLOSURE_PREFERENCES);
  return Object.fromEntries(entries) as WorkspaceDisclosurePreferences;
}

/** Read validated disclosure preferences from the active device/account storage scope. */
export function getWorkspaceDisclosurePreferences(): WorkspaceDisclosurePreferences {
  const storage = getBrowserStorage();
  if (!storage) return {};
  try {
    return normalizeWorkspaceDisclosurePreferences(
      parseJsonRecord(storage.getItem(scopedStorageKey(STORAGE_KEY_WORKSPACE_DISCLOSURES)))
    );
  } catch (error) {
    logSafeDiagnostic('warn', 'browser-storage', error);
    return {};
  }
}

export function getWorkspaceDisclosurePreference(key: string, defaultOpen = false): boolean {
  if (!isWorkspaceDisclosurePreferenceKey(key)) return defaultOpen;
  return getWorkspaceDisclosurePreferences()[key] ?? defaultOpen;
}

/** Persist a single presentation preference locally; it is never portfolio/cloud state. */
export function saveWorkspaceDisclosurePreference(key: string, open: boolean): void {
  if (!isWorkspaceDisclosurePreferenceKey(key) || typeof open !== 'boolean') return;
  const next = getWorkspaceDisclosurePreferences();
  next[key] = open;
  saveWorkspaceDisclosurePreferences(next);
}

/** Persist validated disclosure preferences in the active device/account storage scope. */
export function saveWorkspaceDisclosurePreferences(preferences: WorkspaceDisclosurePreferences): void {
  const storage = getBrowserStorage();
  if (!storage) return;
  const safePreferences = normalizeWorkspaceDisclosurePreferences(preferences);
  try {
    storage.setItem(scopedStorageKey(STORAGE_KEY_WORKSPACE_DISCLOSURES), JSON.stringify(safePreferences));
  } catch (error) {
    logSafeDiagnostic('warn', 'browser-storage', error);
  }
}


export type PortfolioPerformancePeriod = 'week' | 'month' | 'quarter' | 'half-year' | 'ytd' | 'year' | 'three-years' | 'all' | 'custom';

export interface PortfolioPerformancePeriodPreference {
  period: PortfolioPerformancePeriod;
  startDate?: string;
  endDate?: string;
}

const DEFAULT_PORTFOLIO_PERFORMANCE_PERIOD: PortfolioPerformancePeriodPreference = { period: 'ytd' };

function isPortfolioPerformancePeriod(value: unknown): value is PortfolioPerformancePeriod {
  return value === 'week' || value === 'month' || value === 'quarter' || value === 'half-year' ||
    value === 'ytd' || value === 'year' || value === 'three-years' || value === 'all' || value === 'custom';
}

function isValidPortfolioPerformanceDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function normalizePortfolioPerformancePeriodPreference(
  value: Record<string, unknown> | null
): PortfolioPerformancePeriodPreference {
  if (!value || !isPortfolioPerformancePeriod(value.period)) {
    return { ...DEFAULT_PORTFOLIO_PERFORMANCE_PERIOD };
  }
  const result: PortfolioPerformancePeriodPreference = { period: value.period };
  if (isValidPortfolioPerformanceDate(value.startDate)) result.startDate = value.startDate;
  if (isValidPortfolioPerformanceDate(value.endDate)) result.endDate = value.endDate;
  return result;
}

/** Read the Net Assets chart period from the active device/account namespace. */
export function getPortfolioPerformancePeriodPreference(): PortfolioPerformancePeriodPreference {
  const storage = getBrowserStorage();
  if (!storage) return { ...DEFAULT_PORTFOLIO_PERFORMANCE_PERIOD };
  try {
    return normalizePortfolioPerformancePeriodPreference(
      parseJsonRecord(storage.getItem(scopedStorageKey(STORAGE_KEY_PORTFOLIO_PERFORMANCE_PERIOD)))
    );
  } catch (error) {
    logSafeDiagnostic('warn', 'browser-storage', error);
    return { ...DEFAULT_PORTFOLIO_PERFORMANCE_PERIOD };
  }
}

/** Persist only chart presentation state locally; it is not portfolio or cloud state. */
export function savePortfolioPerformancePeriodPreference(
  preference: PortfolioPerformancePeriodPreference
): void {
  if (!preference || !isPortfolioPerformancePeriod(preference.period)) return;
  const normalized: PortfolioPerformancePeriodPreference = { period: preference.period };
  if (isValidPortfolioPerformanceDate(preference.startDate)) normalized.startDate = preference.startDate;
  if (isValidPortfolioPerformanceDate(preference.endDate)) normalized.endDate = preference.endDate;
  const storage = getBrowserStorage();
  if (!storage) return;
  try {
    storage.setItem(
      scopedStorageKey(STORAGE_KEY_PORTFOLIO_PERFORMANCE_PERIOD),
      JSON.stringify(normalized)
    );
  } catch (error) {
    logSafeDiagnostic('warn', 'browser-storage', error);
  }
}
