import { readAppShellSource } from './appShell/sourceContractTestUtils';
import { readStylesheet } from '../ui/stylesheetTestUtils';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  formatExactSyncTimestamp,
  formatRelativeSyncTime,
  resolveCloudSyncDisplayTone,
  resolveCloudSyncLabel,
  resolveCloudSyncTone,
  CLOUD_SYNC_PENDING_VISIBILITY_DELAY_MS,
  CLOUD_SYNC_PENDING_MIN_VISIBLE_MS
} from './CloudSyncIndicator';
import { loadRussianTranslations } from '../services/i18n';
beforeAll(() => loadRussianTranslations());

const status = (value: string, text = '') => ({ status: value, text });
const stylesheet = readStylesheet();
const indicatorSource = readFileSync(new URL('./CloudSyncIndicator.tsx', import.meta.url), 'utf8');

describe('shared operation activity indicator integration', () => {
  it('uses the shared spinner for visible cloud work while retaining the existing cloud status lifecycle', () => {
    expect(indicatorSource).toContain('<OperationActivityIndicator');
    expect(indicatorSource).toContain("displayTone === 'pending'");
    expect(indicatorSource).toContain('announce={false}');
    expect(indicatorSource).toContain('showLabel={false}');
    expect(CLOUD_SYNC_PENDING_VISIBILITY_DELAY_MS).toBe(700);
    expect(CLOUD_SYNC_PENDING_MIN_VISIBLE_MS).toBe(650);
  });
});

describe('resolveCloudSyncTone', () => {
  it('prioritizes sync failures over successful KV connectivity', () => {
    expect(resolveCloudSyncTone(status('synced', 'UPDATED'), status('error', 'Sync failed'))).toBe('error');
    expect(resolveCloudSyncTone(status('error', 'FAIL'), status('synced', 'Synced'))).toBe('error');
  });

  it('surfaces revision conflicts separately from ordinary failures and success', () => {
    expect(resolveCloudSyncTone(status('synced', 'UPDATED'), status('conflict', 'Recovery required'))).toBe('conflict');
    expect(resolveCloudSyncLabel(status('conflict'), 'conflict', 'en')).toBe('Conflict');
    expect(resolveCloudSyncLabel(status('conflict'), 'conflict', 'ru')).toBe('Конфликт');
  });

  it('marks active writes as pending', () => {
    expect(resolveCloudSyncTone(status('syncing', 'WRITING...'), status('idle'))).toBe('pending');
    expect(resolveCloudSyncTone(status('pending'), status('idle'))).toBe('pending');
  });

  it('marks completed cloud and sync states as successful', () => {
    expect(resolveCloudSyncTone(status('synced', 'UPDATED'), status('synced', 'Synced'))).toBe('success');
  });

  it('warns when setup requires a gateway secret', () => {
    expect(resolveCloudSyncTone(status('idle', 'ADD SECRET'), status('idle'))).toBe('warning');
  });

  it('keeps ordinary offline state neutral rather than presenting it as a failure', () => {
    expect(resolveCloudSyncTone(status('offline', 'OFFLINE'), status('idle'))).toBe('neutral');
  });
});

describe('resolveCloudSyncLabel', () => {
  it('uses short state labels rather than the old verbose KV text', () => {
    expect(resolveCloudSyncLabel(status('synced'), 'success', 'en')).toBe('Saved');
    expect(resolveCloudSyncLabel(status('syncing'), 'pending', 'en')).toBe('Syncing…');
    expect(resolveCloudSyncLabel(status('pending'), 'pending', 'en')).toBe('Pending');
    expect(resolveCloudSyncLabel(status('error'), 'error', 'en')).toBe('Failed');
    expect(resolveCloudSyncLabel(status('offline'), 'neutral', 'en')).toBe('Offline');
    expect(resolveCloudSyncLabel(status('online'), 'neutral', 'en')).toBe('Connected');
  });
});

describe('formatRelativeSyncTime', () => {
  const now = Date.UTC(2026, 10, 8, 20, 0, 0);

  it('uses compact relative time across seconds, minutes, hours and days', () => {
    expect(formatRelativeSyncTime(now - 25_000, now, 'en')).toBe('Just now');
    expect(formatRelativeSyncTime(now - 2 * 60_000, now, 'en')).toBe('2m ago');
    expect(formatRelativeSyncTime(now - 3 * 60 * 60_000, now, 'en')).toBe('3h ago');
    expect(formatRelativeSyncTime(now - 2 * 24 * 60 * 60_000, now, 'en')).toBe('2d ago');
  });

  it('handles future, missing and invalid timestamps safely', () => {
    expect(formatRelativeSyncTime(now + 60_000, now, 'en')).toBe('Just now');
    expect(formatRelativeSyncTime(null, now, 'en')).toBe('');
    expect(formatRelativeSyncTime(Number.NaN, now, 'en')).toBe('');
  });

  it('localizes the compact relative time', () => {
    expect(formatRelativeSyncTime(now - 2 * 60_000, now, 'ru')).toBe('2 мин. назад');
    expect(formatRelativeSyncTime(now - 3 * 60 * 60_000, now, 'ru')).toBe('3 ч назад');
  });
});

describe('formatExactSyncTimestamp', () => {
  it('provides an exact localized date and time for the tooltip', () => {
    const timestamp = Date.UTC(2026, 10, 8, 19, 55, 34);
    expect(formatExactSyncTimestamp(timestamp, 'en')).toContain('Nov 8, 2026');
    expect(formatExactSyncTimestamp(null, 'en')).toBe('');
  });
});


describe('resolveCloudSyncDisplayTone', () => {
  it('suppresses short pending writes until the visibility delay elapses', () => {
    expect(CLOUD_SYNC_PENDING_VISIBILITY_DELAY_MS).toBe(700);
    expect(CLOUD_SYNC_PENDING_MIN_VISIBLE_MS).toBe(650);
    expect(resolveCloudSyncDisplayTone('pending', false)).toBe('neutral');
    expect(resolveCloudSyncDisplayTone('pending', true)).toBe('pending');
  });

  it('holds a visible pending state briefly after a successful operation completes', () => {
    expect(resolveCloudSyncDisplayTone('success', false)).toBe('success');
    expect(resolveCloudSyncDisplayTone('success', true)).toBe('pending');
  });

  it('does not label an in-flight cloud request Offline while its spinner is debounced', () => {
    expect(resolveCloudSyncDisplayTone('pending', false)).toBe('neutral');
    expect(resolveCloudSyncLabel(status('syncing', 'WRITING...'), 'neutral', 'en')).toBe('Syncing…');
    expect(resolveCloudSyncLabel(status('pending'), 'neutral', 'en')).toBe('Pending');
    expect(resolveCloudSyncLabel(status('syncing', 'WRITING...'), 'neutral', 'ru')).toBe('Синхронизация…');
  });

  it('does not delay warning, error, or conflict states', () => {
    expect(resolveCloudSyncDisplayTone('warning', true)).toBe('warning');
    expect(resolveCloudSyncDisplayTone('error', true)).toBe('error');
    expect(resolveCloudSyncDisplayTone('conflict', true)).toBe('conflict');
  });
});

describe('compact administrator cloud status', () => {
  it('hides redundant visible label and relative time while preserving the accessible detail', () => {
    expect(indicatorSource).toContain('compact?: boolean;');
    expect(indicatorSource).toContain("compact ? ' cloud-sync-indicator--compact' : ''");
    expect(indicatorSource).toContain('aria-label={accessibleText}');
    expect(indicatorSource).toContain("data-cloud-sync-pending={tone === 'pending' ? 'true' : 'false'}");
    expect(stylesheet).toContain('.cloud-sync-indicator--compact .cloud-sync-indicator__primary');
    expect(stylesheet).toContain('.cloud-sync-indicator--compact .cloud-sync-indicator__time');
    expect(stylesheet).toContain('min-height: 1.9rem;');

    const appSource = readAppShellSource();
    expect(appSource).toContain('<CloudSyncIndicator compact={permissions.isAdmin}');
  });
});

describe('cloud sync indicator workspace language', () => {
  it('uses clear cloud terminology and shows state plus last-confirmed age in the header', () => {
    expect(indicatorSource).toContain("translateText('Cloud', language)");
    expect(indicatorSource).toContain('class="cloud-sync-indicator__state">{statusLabel}');
    expect(indicatorSource).toContain('class="cloud-sync-indicator__time">{relativeTime}');
    expect(indicatorSource).not.toContain('>KV</span>');
  });
});

describe('cloud sync indicator motion', () => {
  it('keeps the pending dot steady and transitions only its status color', () => {
    const baseDotRule = stylesheet.match(/\.cloud-sync-indicator__dot\s*\{([^}]*)\}/s)?.[1] ?? '';
    const pendingDotRule = stylesheet.match(/\.cloud-sync-indicator--pending \.cloud-sync-indicator__dot\s*\{([^}]*)\}/s)?.[1] ?? '';

    expect(baseDotRule).toContain('transition: background-color 140ms ease-out;');
    expect(pendingDotRule).toContain('background: var(--color-info);');
    expect(pendingDotRule).not.toMatch(/\banimation\s*:/);
    expect(stylesheet).not.toContain('@keyframes cloud-sync-pulse');
  });
});

describe('cloud sync progress presentation', () => {
  it('keeps scheduled guest snapshot polling out of the global cloud-write progress state', () => {
    const source = readFileSync(new URL('../bootstrap/portfolioApplicationRuntime.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const start = source.indexOf('async function refreshGuestPortfolioSnapshot');
    const end = source.indexOf('async function pullGuestPortfolioSnapshot', start);
    const guestRefresh = source.slice(start, end);

    expect(guestRefresh).not.toContain("setCloudStatus('syncing'");
    expect(guestRefresh).not.toContain("setCloudSyncStatus(");
    expect(guestRefresh).toContain("getCloudSyncStatus().status !== 'syncing'");
    expect(guestRefresh).toContain("setCloudStatus('online', 'CONNECTED')");
  });

  it('does not create a timestamp-only portfolio mutation for cloud checkpoints', () => {
    const source = readFileSync(new URL('../bootstrap/portfolioApplicationRuntime.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const start = source.indexOf('async function pushStateToCloud');
    const end = source.indexOf('\nasync function pullCloudAndRewriteLocal', start);
    const checkpoint = source.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(checkpoint).not.toContain('state = portfolioStore.getState();');
    expect(checkpoint).not.toContain('portfolioStore.setState({ lastUpdated: Date.now() })');

    const syncStart = source.indexOf('async function syncCloudState');
    const syncEnd = source.indexOf('async function pullCloudAndRewriteLocal', syncStart);
    const sync = source.slice(syncStart, syncEnd);
    expect(sync).toContain('state: portfolioStore.getState(),');
    expect(sync).toContain('getState: () => portfolioStore.getState(),');
  });

  it('keeps scheduled checkpoints quiet while explicit sync operations announce progress', () => {
    const source = readFileSync(new URL('../bootstrap/portfolioApplicationRuntime.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(source).toContain('async function pushStateToCloud(forceImmediate = false, announceProgress = false)');
    expect(source).toContain("syncState: () => currentAccountRole === 'admin' ? pushStateToCloud(true, false) : undefined");
    expect(source).toContain('if (pullOptions.announceProgress !== true) return;');
    expect(source).toContain('pushCloud: () => pushStateToCloud(true, true)');
  });
});
