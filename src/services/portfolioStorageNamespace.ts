export const STORAGE_KEY_STATE = 'margin_portfolio_state_dynamic_v2';
export const STORAGE_KEY_STATE_RECOVERY = 'margin_portfolio_state_dynamic_v2_recovery_v1';
export const STORAGE_KEY_CLOSED_HISTORY = 'portfolio_closed_history_v1';
export const STORAGE_KEY_CLOSED_HISTORY_RECOVERY = 'portfolio_closed_history_v1_recovery_v1';
export const STORAGE_KEY_LEGACY_STATE = 'portfolio_state';

const HISTORY_DATABASE_NAME = 'portfolio-terminal-history-cache';
export const HISTORY_DATABASE_VERSION = 1;
export const HISTORY_OBJECT_STORE = 'history';
export const HISTORY_RECORD_KEY = 'closed-history-v1';
export const HISTORY_RECORD_RECOVERY_KEY = 'closed-history-v1:last-known-good';
export const PORTFOLIO_STATE_RECORD_KEY = 'portfolio-state-v1';
export const PORTFOLIO_STATE_RECOVERY_RECORD_KEY = 'portfolio-state-v1:last-known-good';

export const LEGACY_PORTFOLIO_STORAGE_SCOPE = 'legacy';
export const QA_PORTFOLIO_STORAGE_SCOPE = 'qa';

export function isPortfolioStorageScope(value: string): boolean {
  return /^(legacy|offline|owner|qa|guest:.+)$/.test(value);
}

export function buildScopedStorageKey(key: string, scope: string): string {
  return scope === LEGACY_PORTFOLIO_STORAGE_SCOPE
    ? key
    : key + '::' + encodeURIComponent(scope);
}

export function buildScopedHistoryDatabaseName(scope: string): string {
  return scope === LEGACY_PORTFOLIO_STORAGE_SCOPE
    ? HISTORY_DATABASE_NAME
    : HISTORY_DATABASE_NAME + '::' + encodeURIComponent(scope);
}
