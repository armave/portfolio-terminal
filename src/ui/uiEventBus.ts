import type { ManualPortfolioSyncResult } from '../services/manualPortfolioSync';
import type { PortfolioSettings } from '../domain/portfolioSettings';

/** Typed in-process UI channel. Runtime/UI messages must not leak through window DOM events. */
export interface UiEventPayloads {
  'auth:logout': undefined;
  'auth:user-changed': { user: { id: string; name: string; role: "guest" | "admin"; language: "en" | "ru"; createdAt: string; isImpersonating?: boolean; impersonatedById?: string; impersonatedByName?: string } | null };
  'auth:admin-preview-start': { userId: string; resolve: (error?: string) => void };
  'auth:admin-preview-return': { resolve: (error?: string) => void };
  'auth:visibility': { isOpen: boolean };
  'settings:backup-import-request': undefined;
  'settings:backup-import-file': { file: File };
  'market:depth-request': { ticker: string };
  'margin:intelligence-request': { ticker?: string; refresh?: boolean };
  'scenario:exit-comparison-request': { ticker?: string };
  'scenario:buy-more-request': { ticker?: string };
  'app:startup-offline': undefined;
  'app:startup-repair': undefined;
  'app:startup-retry': undefined;
  'app:startup-state': { visible: boolean; failed: boolean };
  'app:startup-overlay-dismissed': undefined;
  'app:initial-workspace-sync-settled': undefined;
  'app:scroll-workspace': undefined;
  'portfolio:set-active-view': { view: string };
  'portfolio:page-data-demand': {
    view: string;
    trigger: 'navigation' | 'section' | 'refresh';
    section?: 'performance-history' | 'market-insights' | 'cash-activity' | 'broker-reconciliation' | 'settings-user-management';
    resolve?: (succeeded: boolean) => void;
  };
  'portfolio:refresh-live-prices': { resolve: () => void };
  'portfolio:sync-request': { resolve: (result: ManualPortfolioSyncResult) => void };
  'portfolio:net-assets-period-changed': {
    period: 'week' | 'month' | 'quarter' | 'half-year' | 'ytd' | 'year' | 'three-years' | 'all' | 'custom';
    startDate?: string;
    endDate?: string;
  };
  'portfolio:net-assets-backfill-status-request': undefined;
  'portfolio:net-assets-backfill-status': { syncing: boolean; remainingCount: number };
  'settings:gateway-secret-authenticated': { secret: string };
  'settings:save-broker-rules': { values: { annualRate: string; dayCountBasis: string; maintenanceMargin: string; stopOutRatio: string; rolloverTime: string; commPerShare: string; commVolumePct: string; minCommOrder: string } };
  'settings:reset-broker-rules': undefined;
  'settings:save-portfolio-settings': { settings: PortfolioSettings };
  'settings:reset-portfolio-settings': undefined;
  'settings:save-api-keys': { secret: string; resolve: (saved: boolean) => void };
  'settings:pull-cloud-state': undefined;
  'settings:change-refresh-interval': { intervalMs: string; refreshNow?: boolean };
  'settings:refresh-interval-changed': { intervalMs: number };
  'settings:export-backup': undefined;
  'settings:reset-to-blank-state': undefined;
}

export type UiEventName = keyof UiEventPayloads;

export interface UiEvent<Detail = unknown> {
  readonly type: UiEventName;
  readonly detail: Detail;
}

type AnyUiEventListener = (event: UiEvent<unknown>) => void;
const listeners = new Map<UiEventName, Set<AnyUiEventListener>>();

/** Publish a typed application message to a snapshot of the active subscribers. */
export function emitUiEvent<K extends UiEventName>(
  type: K,
  ...args: UiEventPayloads[K] extends undefined ? [detail?: undefined] : [detail: UiEventPayloads[K]]
): void {
  const bucket = listeners.get(type);
  if (!bucket?.size) return;

  const detail = args[0] as UiEventPayloads[K];
  const event: UiEvent<UiEventPayloads[K]> = { type, detail };
  [...bucket].forEach((listener) => listener(event as UiEvent<unknown>));
}

export function addUiEventListener<K extends UiEventName>(
  type: K,
  listener: (event: UiEvent<UiEventPayloads[K]>) => void
): void {
  const bucket = listeners.get(type) ?? new Set<AnyUiEventListener>();
  bucket.add(listener as unknown as AnyUiEventListener);
  listeners.set(type, bucket);
}

export function removeUiEventListener<K extends UiEventName>(
  type: K,
  listener: (event: UiEvent<UiEventPayloads[K]>) => void
): void {
  const bucket = listeners.get(type);
  if (!bucket) return;
  bucket.delete(listener as unknown as AnyUiEventListener);
  if (bucket.size === 0) listeners.delete(type);
}
