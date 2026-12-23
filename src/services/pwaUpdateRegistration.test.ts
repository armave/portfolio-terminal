import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('PWA update registration policy', () => {
  it('bounds initial discovery and coordinates safe activation across app tabs', () => {
    const entry = readFileSync(new URL('../main.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const handler = entry.match(/onNeedRefresh: \(\) => \{([\s\S]*?)\n  \},\n  onNeedReload:/)?.[1];
    const availabilityHelper = entry.match(/function markPwaUpdateAvailable\(\): void \{([\s\S]*?)\n\}/)?.[1];
    const viteConfig = readFileSync(new URL('../../vite.config.ts', import.meta.url), 'utf8');
    const serviceWorker = readFileSync(new URL('../sw.ts', import.meta.url), 'utf8');
    const runtime = readFileSync(new URL('./pwaSafeUpdateRuntime.ts', import.meta.url), 'utf8');
    const updateStatus = readFileSync(new URL('../components/PwaUpdateStatus.tsx', import.meta.url), 'utf8');
    const startupUpdateRuntime = readFileSync(new URL('./pwaStartupUpdateRuntime.ts', import.meta.url), 'utf8');
    const startupUpdateTest = readFileSync(new URL('./pwaStartupUpdateRuntime.test.ts', import.meta.url), 'utf8');

    expect(handler).toContain('markPwaUpdateAvailable()');
    expect(availabilityHelper).toContain('isPwaInitializationInProgress({');
    expect(availabilityHelper).toContain('initialServiceWorkerUpdateCheckPending');
    expect(availabilityHelper).toContain('immediate: detectedDuringInitialization');
    expect(entry).toContain('initialServiceWorkerUpdateCheckSettled');
    expect(entry).toContain('waitForInitialPwaUpdateCheck(initialServiceWorkerUpdateCheck)');
    expect(entry).toContain('settleInitialServiceWorkerUpdateCheck()');
    expect(entry).toContain('PWA_UPDATE_CLIENT_READINESS_REQUEST');
    expect(entry).toContain('canSafelyReloadClient()');
    expect(entry).toContain('await preparePwaStartupUpdate<ServiceWorker>');
    expect(startupUpdateRuntime).toContain('PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS = 3_000');
    expect(startupUpdateRuntime).toContain('waitForInitialPwaUpdateCheck');
    expect(startupUpdateRuntime).toContain('environment.areAllAppClientsSafeToReload(waitingWorker)');
    expect(startupUpdateTest).toContain('does not block startup beyond the three-second initial-check budget');
    expect(startupUpdateTest).toContain('continues startup when any peer tab is not safe to reload');

    expect(runtime).toContain('PWA_SAFE_UPDATE_IDLE_MS = 30_000');
    expect(runtime).toContain('PWA_SAFE_UPDATE_RECHECK_MS = 10_000');
    expect(runtime).toContain('options?.immediate === true');
    expect(runtime).toContain('activityRevision !== activityRevisionAtProbeStart');
    expect(runtime).toContain('environment.areAllAppClientsSafeToReload()');
    expect(runtime).toContain('canSafelyReloadClient');
    expect(updateStatus).toContain('all open app tabs confirm');
    expect(viteConfig).toMatch(/registerType:\s*'prompt'/);
    expect(viteConfig).toMatch(/strategies:\s*'injectManifest'/);
    expect(viteConfig).toContain("filename: 'sw.ts'");
    expect(serviceWorker).toContain("message?.type === 'SKIP_WAITING'");
    expect(serviceWorker).toContain('self.clients.matchAll');
    expect(serviceWorker).toContain('requestClientReloadReadiness');
    expect(serviceWorker).toContain('PWA_UPDATE_CLIENT_READINESS_QUERY');
    expect(serviceWorker).toContain('self.clients.claim()');
  });
});
