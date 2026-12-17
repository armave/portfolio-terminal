import { useEffect, useRef, useState } from 'preact/hooks';
import { getAppLanguage, translateText } from '../services/i18n';
import type { CloudStatus } from '../ui/uiStateStore';
import { OperationActivityIndicator } from './OperationActivityIndicator';
import {
  ACTIVITY_INDICATOR_MIN_VISIBLE_MS,
  WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS,
  useDelayedActivityVisibility
} from '../ui/delayedActivityVisibility';
import { getDateTimeFormatter } from '../utils/intlFormatters';

export type CloudSyncTone = 'neutral' | 'success' | 'pending' | 'warning' | 'conflict' | 'error';

/** Avoid flashing the header activity dot for short cloud checkpoints. */
export const CLOUD_SYNC_PENDING_VISIBILITY_DELAY_MS = WORKSPACE_ACTIVITY_INDICATOR_SHOW_DELAY_MS;
export const CLOUD_SYNC_PENDING_MIN_VISIBLE_MS = ACTIVITY_INDICATOR_MIN_VISIBLE_MS;

export function resolveCloudSyncDisplayTone(
  tone: CloudSyncTone,
  pendingIndicatorVisible: boolean
): CloudSyncTone {
  if (tone === 'pending') return pendingIndicatorVisible ? 'pending' : 'neutral';
  // Keep adjacent successful operations visually continuous. Failure and conflict
  // states always take precedence over this presentation-only minimum duration.
  if (tone === 'success' && pendingIndicatorVisible) return 'pending';
  return tone;
}

export function resolveCloudSyncTone(
  cloudStatus: CloudStatus,
  cloudSyncStatus: CloudStatus
): CloudSyncTone {
  const cloudState = String(cloudStatus.status || '').toLowerCase();
  const syncState = String(cloudSyncStatus.status || '').toLowerCase();
  const cloudText = String(cloudStatus.text || '').toLowerCase();

  if (cloudState === 'conflict' || syncState === 'conflict') return 'conflict';
  if (cloudState === 'error' || syncState === 'error') return 'error';
  if (['syncing', 'pending'].includes(cloudState) || ['syncing', 'pending'].includes(syncState)) return 'pending';
  if (cloudState === 'synced' || syncState === 'synced') return 'success';
  if (cloudText.includes('secret') || cloudText.includes('fail')) return 'warning';
  return 'neutral';
}

export function resolveCloudSyncLabel(
  cloudStatus: CloudStatus,
  tone: CloudSyncTone,
  language: ReturnType<typeof getAppLanguage>
): string {
  if (tone === 'success') return translateText('Saved', language);
  if (tone === 'conflict') return translateText('Conflict', language);
  const cloudState = String(cloudStatus.status || '').toLowerCase();
  if (tone === 'pending' || (tone === 'neutral' && ['syncing', 'pending'].includes(cloudState))) {
    const isPending = cloudState === 'pending';
    return translateText(isPending ? 'Pending' : 'Syncing…', language);
  }
  if (tone === 'warning') return translateText('Setup needed', language);
  if (tone === 'error') return translateText('Failed', language);

  const cloudText = String(cloudStatus.text || '').toLowerCase();
  if (cloudState === 'online' || cloudText.includes('connected')) {
    return translateText('Connected', language);
  }
  return translateText('Offline', language);
}

/** Format the last successful sync as a short, automatically aging relative time. */
export function formatRelativeSyncTime(
  timestamp: number | null | undefined,
  now = Date.now(),
  language: ReturnType<typeof getAppLanguage> = getAppLanguage()
): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return '';
  const elapsed = Math.max(0, now - timestamp);
  if (elapsed < 60_000) return translateText('Just now', language);
  if (elapsed < 60 * 60_000) return `${Math.floor(elapsed / 60_000)}${translateText('m ago', language)}`;
  if (elapsed < 24 * 60 * 60_000) return `${Math.floor(elapsed / (60 * 60_000))}${translateText('h ago', language)}`;
  return `${Math.floor(elapsed / (24 * 60 * 60_000))}${translateText('d ago', language)}`;
}

export function formatExactSyncTimestamp(
  timestamp: number | null | undefined,
  language: ReturnType<typeof getAppLanguage> = getAppLanguage()
): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return '';
  const locale = language === 'ru' ? 'ru-RU' : 'en-US';
  return getDateTimeFormatter(locale, {
    dateStyle: 'medium',
    timeStyle: 'medium'
  }).format(new Date(timestamp));
}

export function CloudSyncIndicator({
  cloudStatus,
  cloudSyncStatus,
  compact = false
}: {
  cloudStatus: CloudStatus;
  cloudSyncStatus: CloudStatus;
  compact?: boolean;
}) {
  const language = getAppLanguage();
  const tone = resolveCloudSyncTone(cloudStatus, cloudSyncStatus);
  const lastSyncedAt = cloudSyncStatus.lastSyncedAt ?? null;
  const [now, setNow] = useState(() => Date.now());
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pendingIndicatorVisible = useDelayedActivityVisibility(tone === 'pending', {
    showDelayMs: CLOUD_SYNC_PENDING_VISIBILITY_DELAY_MS,
    minimumVisibleMs: CLOUD_SYNC_PENDING_MIN_VISIBLE_MS
  });

  useEffect(() => {
    const intervalId = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(intervalId);
  }, []);

  useEffect(() => {
    if (!detailsOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setDetailsOpen(false);
      detailsTriggerRef.current?.focus();
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [detailsOpen]);

  const displayTone = resolveCloudSyncDisplayTone(tone, pendingIndicatorVisible);
  const statusLabel = resolveCloudSyncLabel(cloudStatus, displayTone, language);

  const relativeTime = tone === 'success' || lastSyncedAt
    ? formatRelativeSyncTime(lastSyncedAt, now, language)
    : '';
  const exactTime = formatExactSyncTimestamp(lastSyncedAt, language);
  const detailsText = cloudSyncStatus.status === 'conflict'
    ? translateText('Cloud sync conflict — recovery required', language)
    : exactTime
      ? `${translateText('Last synced', language)}: ${exactTime}`
      : translateText(cloudSyncStatus.text || cloudStatus.text || 'Offline', language);
  const accessibleText = [
    translateText('Cloud', language),
    statusLabel,
    relativeTime,
    exactTime ? `${translateText('Last synced', language)}: ${exactTime}` : ''
  ].filter(Boolean).join('. ');

  return (
    <div
      id="cloudStatus"
      class={`workspace-header-sync cloud-sync-indicator cloud-sync-indicator--${displayTone}${compact ? ' cloud-sync-indicator--compact' : ''}${detailsOpen ? ' cloud-sync-indicator--details-open' : ''}`}
      data-cloud-sync-pending={tone === 'pending' ? 'true' : 'false'}
    >
      <button
        ref={detailsTriggerRef}
        type="button"
        class="cloud-sync-indicator__trigger"
        aria-label={accessibleText}
        aria-expanded={detailsOpen}
        aria-describedby={exactTime ? 'cloudStatusExactTime' : undefined}
        onClick={() => setDetailsOpen((open) => !open)}
      >
        {displayTone === 'pending'
          ? <OperationActivityIndicator visible label={statusLabel} size="compact" tone="cyan" announce={false} showLabel={false} />
          : <span class="cloud-sync-indicator__dot" aria-hidden="true" />}
        <span class="cloud-sync-indicator__primary">{translateText('Cloud', language)}</span>
        <span class="cloud-sync-indicator__state">{statusLabel}</span>
        {relativeTime && <span class="cloud-sync-indicator__time">{relativeTime}</span>}
      </button>
      {detailsText && (
        <span id="cloudStatusExactTime" class="cloud-sync-indicator__timestamp" role="tooltip">
          {detailsText}
        </span>
      )}
    </div>
  );
}
