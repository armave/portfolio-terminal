import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('PWA update registration policy', () => {
  it('keeps staged updates safe without gating startup on network discovery', () => {
    const entry = readFileSync(new URL('../main.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const handler = entry.match(/onNeedRefresh: \(\) => \{([\s\S]*?)\n  \},\n  onNeedReload:/)?.[1];
    const availabilityHelper = entry.match(/function markPwaUpdateAvailable\(\): void \{([\s\S]*?)\n\}/)?.[1];
    const viteConfig = readFileSync(new URL('../../vite.config.ts', import.meta.url), 'utf8');
    const serviceWorker = readFileSync(new URL('../sw.ts', import.meta.url), 'utf8');
    const runtime = readFileSync(new URL('./pwaSafeUpdateRuntime.ts', import.meta.url), 'utf8');
    const updateStatus = readFileSync(new URL('../components/PwaUpdateStatus.tsx', import.meta.url), 'utf8');
    const startupUpdateRuntime = readFileSync(new URL('./pwaStartupUpdateRuntime.ts', import.meta.url), 'utf8');
    const startupUpdateTest = readFileSync(new URL('./pwaStartupUpdateRuntime.test.ts', import.meta.url), 'utf8');
    const startupGateStart = entry.indexOf('async function startApplication(');
    const startupGateSignatureEnd = entry.indexOf('): Promise<void> {', startupGateStart);
    const startupGateBodyEnd = entry.indexOf('\n}', startupGateSignatureEnd);
    const startupGate = startupGateStart >= 0 && startupGateSignatureEnd >= 0 && startupGateBodyEnd > startupGateSignatureEnd
      ? entry.slice(startupGateSignatureEnd + '): Promise<void> {'.length, startupGateBodyEnd)
      : undefined;
    const bootstrap = entry.match(/async function bootstrapApplication\(\) \{([\s\S]*?)\n\}/)?.[1];

    expect(handler).toContain('markPwaUpdateAvailable()');
    expect(availabilityHelper).not.toContain('initialServiceWorkerUpdateCheckSettled');
    expect(availabilityHelper).toContain('isPwaInitializationInProgress({');
    expect(availabilityHelper).toContain('initialServiceWorkerUpdateCheckPending');
    expect(availabilityHelper).toContain('immediate: detectedDuringInitialization');
    expect(entry).toContain('initialServiceWorkerUpdateCheckPending = true;');
    expect(entry).toContain('initialServiceWorkerUpdateCheckPending = false;');
    expect(entry).not.toContain('initialServiceWorkerUpdateCheckSettled');
    expect(entry).not.toContain('waitForPwaStartupUpdateCheck');
    expect(entry).toContain('window.requestAnimationFrame(() => {');
    expect(entry).toContain('preparePwaStartupUpdate<ServiceWorker>');
    expect(startupGate).toBeDefined();
    expect(startupGate!.indexOf('await preparePwaStartupUpdate')).toBeLessThan(startupGate!.indexOf('runtime.prepareStartup()'));
    expect(startupGate!.indexOf('runtime.prepareStartup()')).toBeLessThan(startupGate!.indexOf('await runtime.initApp('));
    expect(startupGate).toContain('if (updateActivationRequested) return;');
    expect(bootstrap).toBeDefined();
    expect(bootstrap!.indexOf('mountPreactApplication()')).toBeLessThan(bootstrap!.indexOf('window.requestAnimationFrame'));
    expect(bootstrap!.indexOf('window.requestAnimationFrame')).toBeLessThan(bootstrap!.indexOf('void startApplication(runtimePromise)'));
    expect(bootstrap).not.toContain('runtime.prepareStartup()');
    expect(startupUpdateRuntime).not.toContain('PWA_STARTUP_UPDATE_CHECK_TIMEOUT_MS');
    expect(startupUpdateRuntime).not.toContain('waitForInitialCheck');
    expect(startupUpdateRuntime).toContain('environment.isOnlyAppClient(waitingWorker)');
    expect(startupUpdateRuntime).toContain('environment.isWaitingWorkerCurrent(waitingWorker)');
    expect(startupUpdateRuntime).toContain('environment.activateWaitingUpdate()');
    expect(startupUpdateTest).toContain('continues startup when another app tab is open');
    expect(startupUpdateTest).toContain('fails closed when the waiting worker changes during the client probe');
    expect(entry).toContain('startupOverlayDismissed');
    expect(entry).toContain('initialWorkspaceSyncSettled');
    expect(entry).toContain('pwaSafeUpdateRuntime.markStartupReady()');
    expect(entry).toContain('isOnlyOpenAppClient(waitingWorker)');
    expect(entry).toContain('[data-cloud-sync-pending="true"]');
    expect(entry).toContain('window.location.reload()');
    expect(entry).toContain("'pointermove'");
    expect(updateStatus).toContain('snapshot.lastCheckedAt !== null');
    expect(updateStatus).toContain('Updates detected after startup also wait for 30 seconds without activity.');
    expect(entry).not.toContain('isPageRefreshNavigation');
    expect(entry).not.toContain('applyWaitingUpdateAfterRefresh');
    expect(runtime).toContain('PWA_SAFE_UPDATE_IDLE_MS = 30_000');
    expect(runtime).toContain('PWA_SAFE_UPDATE_RECHECK_MS = 10_000');
    expect(runtime).toContain('options?.immediate === true');
    expect(runtime).toContain('activityRevision !== activityRevisionAtProbeStart');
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
