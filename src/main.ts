import '../style.css';
import { h, render } from 'preact';
import { PwaShell } from './PwaShell';
import { registerSW } from 'virtual:pwa-register';
import { addUiEventListener, emitUiEvent } from './ui/uiEventBus';
import { createStartupRecoveryWatchdog } from './services/startupRecoveryWatchdog';
import { pwaUpdateRuntime } from './services/pwaUpdateRuntime';
import { createPwaSafeUpdateRuntime } from './services/pwaSafeUpdateRuntime';
import {
  areAllOpenAppClientsSafeToReload,
  PWA_UPDATE_CLIENT_READINESS_REQUEST,
  PWA_UPDATE_CLIENT_READINESS_RESPONSE
} from './services/pwaRefreshUpdate';
import {
  isPwaInitializationInProgress,
  preparePwaStartupUpdate,
  waitForInitialPwaUpdateCheck
} from './services/pwaStartupUpdateRuntime';
import { logSafeDiagnostic } from './services/safeDiagnostics';
import {
  consumeAutomaticRepairAttemptMarker,
  repairCurrentBrowserAppCache
} from './services/browserProfileRepairRuntime';

type AppRuntime = typeof import('../app');
type ApiRuntime = typeof import('./services/api');

let startupOverlayDismissed = false;
let initialWorkspaceSyncSettled = false;
let initialServiceWorkerUpdateCheckPending =
  typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
let initialServiceWorkerUpdateCheckSettled = false;
let resolveInitialServiceWorkerUpdateCheck: (() => void) | null = null;
const initialServiceWorkerUpdateCheck = new Promise<void>((resolve) => {
  resolveInitialServiceWorkerUpdateCheck = resolve;
});

function settleInitialServiceWorkerUpdateCheck(): void {
  if (initialServiceWorkerUpdateCheckSettled) return;
  initialServiceWorkerUpdateCheckSettled = true;
  initialServiceWorkerUpdateCheckPending = false;
  resolveInitialServiceWorkerUpdateCheck?.();
  resolveInitialServiceWorkerUpdateCheck = null;
}

let appRuntimePromise: Promise<AppRuntime> | null = null;
let apiRuntimePromise: Promise<ApiRuntime> | null = null;
let registeredServiceWorker: ServiceWorkerRegistration | null = null;

function loadAppRuntime(): Promise<AppRuntime> {
  if (!appRuntimePromise) {
    appRuntimePromise = import('../app').catch((error) => {
      appRuntimePromise = null;
      throw error;
    });
  }
  return appRuntimePromise;
}

function loadApiRuntime(): Promise<ApiRuntime> {
  if (!apiRuntimePromise) {
    apiRuntimePromise = import('./services/api').catch((error) => {
      apiRuntimePromise = null;
      throw error;
    });
  }
  return apiRuntimePromise;
}

const handleSaveGatewaySecret = (secret: string): Promise<boolean> =>
  loadAppRuntime().then((runtime) => runtime.handleSaveGatewaySecret(secret));

const startFreedomAccountStreamForSession = (sessionKey: string): Promise<boolean> =>
  loadAppRuntime().then((runtime) => runtime.startFreedomAccountStreamForSession(sessionKey));
let applyStagedServiceWorkerUpdate: ((reloadPage?: boolean) => Promise<void>) | null = null;

const pwaActivityEvents = ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel', 'input', 'change'] as const;

function isPwaInteractionBlocked(): boolean {
  const activeElement = document.activeElement;
  if (activeElement instanceof HTMLElement && activeElement.matches(
    'input:not([readonly]):not([disabled]), textarea:not([readonly]):not([disabled]), select:not([disabled]), [contenteditable]:not([contenteditable="false"]), [role="textbox"]'
  )) return true;

  const hasOpenDialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open]'))
    .some((dialog) => dialog.getClientRects().length > 0 && window.getComputedStyle(dialog).visibility !== 'hidden');
  if (hasOpenDialog) return true;

  // Read the raw sync state, not the delayed visual spinner class.
  return document.querySelector('[data-cloud-sync-pending="true"]') !== null;
}

const pwaSafeUpdateRuntime = createPwaSafeUpdateRuntime({
  setInterval: (callback, delayMs) => globalThis.setInterval(callback, delayMs),
  clearInterval: (handle) => globalThis.clearInterval(handle),
  now: () => Date.now(),
  isVisible: () => document.visibilityState === 'visible',
  isInteractionBlocked: isPwaInteractionBlocked,
  areAllAppClientsSafeToReload: async () => {
    const registration = registeredServiceWorker;
    const waitingWorker = registration?.waiting;
    if (!registration || !waitingWorker || !navigator.serviceWorker.controller) return false;
    const allClientsSafe = await areAllOpenAppClientsSafeToReload(waitingWorker);
    return allClientsSafe &&
      registration.waiting === waitingWorker &&
      registeredServiceWorker === registration;
  },
  activate: async () => {
    const registration = registeredServiceWorker;
    if (
      !registration?.waiting ||
      !navigator.serviceWorker.controller ||
      !applyStagedServiceWorkerUpdate
    ) return false;
    await applyStagedServiceWorkerUpdate();
    return true;
  },
  addActivityListener: (listener) => {
    pwaActivityEvents.forEach((eventType) => document.addEventListener(eventType, listener, {
      capture: true,
      passive: true
    }));
    document.addEventListener('scroll', listener, { capture: true, passive: true });
  },
  removeActivityListener: (listener) => {
    pwaActivityEvents.forEach((eventType) => document.removeEventListener(eventType, listener, true));
    document.removeEventListener('scroll', listener, true);
  },
  addVisibilityChangeListener: (listener) => document.addEventListener('visibilitychange', listener),
  removeVisibilityChangeListener: (listener) => document.removeEventListener('visibilitychange', listener)
});

function markPwaUpdateStartupReadyIfSettled(): void {
  if (startupOverlayDismissed && initialWorkspaceSyncSettled) {
    pwaSafeUpdateRuntime.markStartupReady();
  }
}

function markPwaUpdateAvailable(): void {
  const detectedDuringInitialization = isPwaInitializationInProgress({
    startupOverlayDismissed,
    initialWorkspaceSyncSettled,
    initialServiceWorkerUpdateCheckPending
  });

  pwaUpdateRuntime.markUpdateAvailable();
  pwaSafeUpdateRuntime.markUpdateAvailable({ immediate: detectedDuringInitialization });
}

let serviceWorkerReloadRequested = false;
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  // A first controller acquisition is normal PWA installation and can happen
  // while the user is creating an account. Never reload that in-flight session.
  // Only reload when an already-controlled page receives a replacement worker.
  let hasExistingController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (!event.data || typeof event.data !== 'object') return;
    const message = event.data as { type?: unknown };
    if (message.type !== PWA_UPDATE_CLIENT_READINESS_REQUEST) return;
    const replyPort = event.ports[0];
    if (!replyPort) return;
    replyPort.postMessage({
      type: PWA_UPDATE_CLIENT_READINESS_RESPONSE,
      safeToReload: pwaSafeUpdateRuntime.canSafelyReloadClient()
    });
    replyPort.close();
  });

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hasExistingController) {
      hasExistingController = true;
      return;
    }
    if (serviceWorkerReloadRequested) return;
    serviceWorkerReloadRequested = true;
    window.location.reload();
  });
}

if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
  pwaUpdateRuntime.markUnsupported();
  settleInitialServiceWorkerUpdateCheck();
}

applyStagedServiceWorkerUpdate = registerSW({
  immediate: true,
  onNeedRefresh: () => {
    markPwaUpdateAvailable();
  },
  onNeedReload: () => {
    // The guarded controllerchange listener above owns the single page reload.
  },
  onRegisteredSW: (_serviceWorkerUrl, registration) => {
    if (!registration) {
      pwaUpdateRuntime.markUnsupported();
      settleInitialServiceWorkerUpdateCheck();
      return;
    }
    registeredServiceWorker = registration;
    initialServiceWorkerUpdateCheckPending = true;
    if (registration.waiting) {
      markPwaUpdateAvailable();
      settleInitialServiceWorkerUpdateCheck();
      return;
    }
    // First discovery is bounded by startApplication. Later checks run in the
    // background and retry network failures through pwaUpdateRuntime.
    pwaUpdateRuntime.start(async () => {
      try {
        await registration.update();
      } catch (error) {
        logSafeDiagnostic('warn', 'startup', error);
        throw error;
      } finally {
        if (registration.waiting) markPwaUpdateAvailable();
        settleInitialServiceWorkerUpdateCheck();
      }
    });
  },
  onRegisterError: (error) => {
    pwaUpdateRuntime.markError();
    settleInitialServiceWorkerUpdateCheck();
    logSafeDiagnostic('warn', 'startup', error);
  }
});

const automaticRepairAlreadyAttempted = typeof window !== 'undefined'
  ? consumeAutomaticRepairAttemptMarker(window.location.href, (url) => {
    window.history.replaceState(window.history.state, '', url);
  })
  : false;

const startupRecoveryWatchdog = createStartupRecoveryWatchdog({
  automaticRepairAlreadyAttempted,
  repairBrowserAppCache: () => repairCurrentBrowserAppCache({ automatic: true }),
  onManualRecoveryRequired: () => {
    console.error('[Startup Watchdog]: Startup is still blocked after its one automatic browser repair.');
    emitUiEvent('app:startup-state', { visible: true, failed: true });
  },
  onRepairError: (error) => {
    logSafeDiagnostic('error', 'startup', error);
  }
});

function clearStartupWatchdog(): void {
  startupRecoveryWatchdog.cancel();
}

function armStartupWatchdog(): void {
  startupRecoveryWatchdog.arm();
}

addUiEventListener('app:startup-state', (event) => {
  if (event.detail.failed) {
    clearStartupWatchdog();
  } else if (event.detail.visible) {
    armStartupWatchdog();
  }
  // visible=false is only a request. App may keep the overlay mounted until
  // page-readiness checks finish, so keep the watchdog armed until that commit.
});
addUiEventListener('app:startup-overlay-dismissed', () => {
  clearStartupWatchdog();
  startupOverlayDismissed = true;
  markPwaUpdateStartupReadyIfSettled();
});
addUiEventListener('app:initial-workspace-sync-settled', () => {
  initialWorkspaceSyncSettled = true;
  markPwaUpdateStartupReadyIfSettled();
});

if (typeof window !== 'undefined') {
  const browserGlobal = window as unknown as Record<string, unknown>;
  browserGlobal.pullCloudState = (...args: unknown[]) =>
    loadApiRuntime().then((runtime) =>
      (runtime.pullCloudState as (...values: unknown[]) => unknown)(...args)
    );
  browserGlobal.pushCloudState = (...args: unknown[]) =>
    loadApiRuntime().then((runtime) =>
      (runtime.pushCloudState as (...values: unknown[]) => unknown)(...args)
    );
}


/** The application has exactly one Preact root. Runtime orchestration lives in app.ts;
 * component mounting and startup sequencing are owned by this entry point. */
function mountPreactApplication() {
  const root = document.getElementById('root');
  if (!root) throw new Error('Missing #root mount element');
  render(h(PwaShell, {
    onSaveGatewaySecret: handleSaveGatewaySecret,
    onStartFreedomAccountStream: startFreedomAccountStreamForSession
  }), root);
}

let startupPreparation: ReturnType<AppRuntime['prepareStartup']> | null = null;
let startupRuntimeImportFailed = false;

async function startApplication(runtimePromise: Promise<AppRuntime> = loadAppRuntime()): Promise<void> {
  await waitForInitialPwaUpdateCheck(initialServiceWorkerUpdateCheck);
  const updateActivationRequested = await preparePwaStartupUpdate<ServiceWorker>({
    isVisible: () => document.visibilityState === 'visible',
    hasController: () => Boolean(navigator.serviceWorker?.controller),
    canCurrentPageReload: () => !isPwaInteractionBlocked(),
    getWaitingWorker: () => registeredServiceWorker?.waiting ?? null,
    isWaitingWorkerCurrent: (waitingWorker) =>
      registeredServiceWorker?.waiting === waitingWorker,
    areAllAppClientsSafeToReload: (waitingWorker) =>
      areAllOpenAppClientsSafeToReload(waitingWorker),
    activateWaitingUpdate: async () => {
      if (
        !registeredServiceWorker?.waiting ||
        !navigator.serviceWorker?.controller ||
        !applyStagedServiceWorkerUpdate
      ) {
        throw new Error('The waiting service-worker update is no longer available.');
      }
      await applyStagedServiceWorkerUpdate();
    },
    onError: (error) => logSafeDiagnostic('warn', 'startup', error)
  });

  // Activating the replacement worker triggers the existing controllerchange
  // reload. Do not initialize the old application while that navigation starts.
  if (updateActivationRequested) return;

  try {
    const runtime = await runtimePromise;
    startupRuntimeImportFailed = false;
    startupPreparation = startupPreparation ?? runtime.prepareStartup();
    await runtime.initApp(startupPreparation);
  } catch (error) {
    // A transient chunk/network failure must leave the recovery shell usable.
    // The retry action below can request a fresh module load without a reload.
    startupRuntimeImportFailed = true;
    startupPreparation = null;
    logSafeDiagnostic('error', 'startup', error);
    emitUiEvent('app:startup-state', { visible: true, failed: true });
  }
}

addUiEventListener('app:startup-retry', () => {
  if (!startupRuntimeImportFailed) return;
  startupRuntimeImportFailed = false;
  void startApplication();
});

async function bootstrapApplication() {
  // Mount the recovery-capable shell first. A blocked profile database must not
  // prevent the app from rendering its retry/repair controls.
  mountPreactApplication();
  armStartupWatchdog();

  // Begin downloading the orchestration graph immediately. Its execution still
  // waits behind the first paint and PWA-safe update decision in startApplication.
  const runtimePromise = loadAppRuntime();
  void runtimePromise.catch(() => undefined);
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      void startApplication(runtimePromise);
    });
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { void bootstrapApplication(); }, { once: true });
} else {
  void bootstrapApplication();
}
