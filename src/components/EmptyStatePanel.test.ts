import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadRussianTranslations, translateText } from '../services/i18n';
beforeAll(() => loadRussianTranslations());

const source = readFileSync(new URL('./EmptyStatePanel.tsx', import.meta.url), 'utf8');

describe('Combined workspace empty-state guidance', () => {
  it('distinguishes cash-only, not-yet-loaded, failed-refresh and confirmed-empty states', () => {
    expect(source).toContain('hasCashHoldings');
    expect(source).toContain('brokerSnapshotLoaded');
    expect(source).toContain("brokerSnapshotStatus === 'stale' || brokerSnapshotStatus === 'error'");
    expect(source).toContain("role={snapshotNeedsAttention ? 'alert' : 'status'}");
    expect(source).toContain("aria-live={snapshotNeedsAttention ? 'assertive' : 'polite'}");
    for (const label of [
      'No active Margin positions',
      'Waiting for the first broker snapshot',
      'Broker refresh needs attention',
      'The first broker snapshot could not be loaded. No holdings are confirmed yet; open Balance to review status and retry.',
      'No active positions yet'
    ]) expect(source).toContain(label);
  });

  it('routes users to Balance and keeps backup import as a separate action', () => {
    expect(source).toContain("emitUiEvent('portfolio:set-active-view', { view: 'BALANCE' })");
    expect(source).toContain("emitUiEvent('settings:backup-import-request')");
    expect(source).toContain("translateText('Review account holdings', language)");
    expect(source).toContain("translateText('Import Backup', language)");
    expect(translateText('Review account holdings', 'ru')).not.toBe('Review account holdings');
  });

  it('provides Russian copy for every new empty-state message', () => {
    for (const label of [
      'No active Margin positions',
      'Waiting for the first broker snapshot',
      'No Margin positions are confirmed yet. Check Balance for broker loading and data status.',
      'There are no active Margin positions. Your cash-funded holdings remain available in Balance.',
      'Broker refresh needs attention',
      'The latest broker refresh failed. Your saved snapshot is still available; open Balance to review status and retry.',
      'The first broker snapshot could not be loaded. No holdings are confirmed yet; open Balance to review status and retry.',
      'No active positions yet',
      'No active Margin or cash-funded holdings appear in the latest accepted snapshot. You can review Balance or restore a saved backup.',
      'Review account holdings'
    ]) expect(translateText(label, 'ru'), label).not.toBe(label);
  });
});
