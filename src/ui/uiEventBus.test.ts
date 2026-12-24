import { describe, expect, it } from 'vitest';
import { addUiEventListener, emitUiEvent, removeUiEventListener } from './uiEventBus';

describe('typed transient UI event bus', () => {
  it('delivers market intelligence requests with their typed details', () => {
    const received: unknown[] = [];
    const listener = (event: { detail: { ticker?: string; refresh?: boolean } }) => received.push(event.detail);
    addUiEventListener('margin:intelligence-request', listener);
    emitUiEvent('margin:intelligence-request', { ticker: 'AAPL', refresh: true });
    expect(received).toEqual([{ ticker: 'AAPL', refresh: true }]);
    removeUiEventListener('margin:intelligence-request', listener);
    emitUiEvent('margin:intelligence-request', { ticker: 'MSFT' });
    expect(received).toHaveLength(1);
  });

  it('delivers modal and contextual interaction requests', () => {
    const received: Array<{ kind: string; detail: unknown }> = [];
    const depth = (event: { detail: { ticker: string } }) => received.push({ kind: 'depth', detail: event.detail });
    const exit = (event: { detail: { ticker?: string } }) => received.push({ kind: 'exit', detail: event.detail });
    const buy = (event: { detail: { ticker?: string } }) => received.push({ kind: 'buy', detail: event.detail });
    const backup = () => received.push({ kind: 'backup', detail: undefined });
    addUiEventListener('market:depth-request', depth);
    addUiEventListener('scenario:exit-comparison-request', exit);
    addUiEventListener('scenario:buy-more-request', buy);
    addUiEventListener('settings:backup-import-request', backup);
    emitUiEvent('market:depth-request', { ticker: 'AAPL.US' });
    emitUiEvent('scenario:exit-comparison-request', { ticker: 'GOOGL' });
    emitUiEvent('scenario:buy-more-request', {});
    emitUiEvent('settings:backup-import-request');
    expect(received).toEqual([
      { kind: 'depth', detail: { ticker: 'AAPL.US' } },
      { kind: 'exit', detail: { ticker: 'GOOGL' } },
      { kind: 'buy', detail: {} },
      { kind: 'backup', detail: undefined }
    ]);
    removeUiEventListener('market:depth-request', depth);
    removeUiEventListener('scenario:exit-comparison-request', exit);
    removeUiEventListener('scenario:buy-more-request', buy);
    removeUiEventListener('settings:backup-import-request', backup);
  });

  it('delivers transient authentication and startup state notifications', () => {
    const received: string[] = [];
    const auth = (event: { detail: { isOpen: boolean } }) => received.push(event.detail.isOpen ? 'auth-open' : 'auth-close');
    const startup = (event: { detail: { visible: boolean; failed: boolean } }) =>
      received.push(`startup:${event.detail.visible}:${event.detail.failed}`);
    const settled = () => received.push('settled');
    addUiEventListener('auth:visibility', auth);
    addUiEventListener('app:startup-state', startup);
    addUiEventListener('app:initial-workspace-sync-settled', settled);
    emitUiEvent('auth:visibility', { isOpen: true });
    emitUiEvent('app:startup-state', { visible: true, failed: false });
    emitUiEvent('app:initial-workspace-sync-settled');
    expect(received).toEqual(['auth-open', 'startup:true:false', 'settled']);
    removeUiEventListener('auth:visibility', auth);
    removeUiEventListener('app:startup-state', startup);
    removeUiEventListener('app:initial-workspace-sync-settled', settled);
  });

  it('delivers the updated refresh preference as a transient presentation notification', () => {
    const received: number[] = [];
    const listener = (event: { detail: { intervalMs: number } }) => received.push(event.detail.intervalMs);
    addUiEventListener('settings:refresh-interval-changed', listener);
    emitUiEvent('settings:refresh-interval-changed', { intervalMs: 30_000 });
    expect(received).toEqual([30_000]);
    removeUiEventListener('settings:refresh-interval-changed', listener);
  });
});
