import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('PWA update registration policy', () => {
  it('automatically applies detected updates only after safe startup and single-tab idle checks', () => {
    const entry = readFileSync(new URL('../main.ts', import.meta.url), 'utf8');
    const handler = entry.match(/onNeedRefresh: \(\) => \{([\s\S]*?)\n  \},\n  onNeedReload:/)?.[1];
    const viteConfig = readFileSync(new URL('../../vite.config.ts', import.meta.url), 'utf8');
    const serviceWorker = readFileSync(new URL('../sw.ts', import.meta.url), 'utf8');
    const runtime = readFileSync(new URL('./pwaSafeUpdateRuntime.ts', import.meta.url), 'utf8');

    expect(handler).toBeDefined();
    expect(handler).toContain('pwaUpdateRuntime.markUpdateAvailable()');
    expect(handler).toContain('pwaSafeUpdateRuntime.markUpdateAvailable()');
    expect(entry).toContain('startupOverlayDismissed');
    expect(entry).toContain('initialWorkspaceSyncSettled');
    expect(entry).toContain('pwaSafeUpdateRuntime.markStartupReady()');
    expect(entry).toContain('isOnlyOpenAppClient(waitingWorker)');
    expect(entry).toContain('[data-cloud-sync-pending="true"]');
    expect(entry).toContain('window.location.reload()');
    expect(entry).not.toContain('isPageRefreshNavigation');
    expect(entry).not.toContain('applyWaitingUpdateAfterRefresh');
    expect(runtime).toContain('PWA_SAFE_UPDATE_IDLE_MS = 30_000');
    expect(runtime).toContain('PWA_SAFE_UPDATE_RECHECK_MS = 10_000');
    expect(runtime).toContain('environment.isOnlyAppClient()');
    expect(runtime).toContain('!canApply()');

    expect(viteConfig).toMatch(/registerType:\s*'prompt'/);
    expect(viteConfig).toMatch(/strategies:\s*'injectManifest'/);
    expect(viteConfig).toContain("filename: 'sw.ts'");
    expect(serviceWorker).toContain("message?.type === 'SKIP_WAITING'");
    expect(serviceWorker).toContain('self.clients.matchAll');
    expect(serviceWorker).toContain('includeUncontrolled: true');
    expect(serviceWorker).toContain('self.clients.claim()');
  });
});
