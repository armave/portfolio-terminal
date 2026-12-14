import '../style.css';
import { h, render } from 'preact';
import { PwaShell } from './PwaShell';
type AppRuntime = typeof import('../app');
type ApiRuntime = typeof import('./services/api');
import { registerSW } from 'virtual:pwa-register';
import { addUiEventListener, emitUiEvent } from './ui/uiEventBus';
import { createStartupRecoveryWatchdog } from './services/startupRecoveryWatchdog';
import { pwaUpdateRuntime } from './services/pwaUpdateRuntime';
import { createPwaSafeUpdateRuntime } from './services/pwaSafeUpdateRuntime';
import { isOnlyOpenAppClient } from './services/pwaRefreshUpdate';
import { preparePwaStartupUpdate, waitForPwaStartupUpdateCheck } from './services/pwaStartupUpdateRuntime';
import { logSafeDiagnostic } from './services/safeDiagnostics';
import {
  consumeAutomaticRepairAttemptMarker,
  repairCurrentBrowserAppCache
} from './services/browserProfileRepairRuntime';

let startupOverlayDismissed = false;
let initialWorkspaceSyncSettled = false;
let initialServiceWorkerUpdateCheckSettled = false;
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

function markInitialServiceWorkerUpdateCheckSettled(): void {
  if (initialServiceWorkerUpdateCheckSettled) return;
  initialServiceWorkerUpdateCheckSettled = true;
}

const pwaActivityEvents = ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel', 'input', 'change'] as const;
const pwaSafeUpdateRuntime = createPwaSafeUpdateRuntime({
  setInterval: (callback, delayMs) => globalThis.setInterval(callback, delayMs),
  clearInterval: (handle) => globalThis.clearInterval(handle),
  now: () => Date.now(),
  isVisible: () => document.visibilityState === 'visible',
  isInteractionBlocked: () => {
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement.matches(
      'input:not([readonly]):not([disabled]), textarea:not([readonly]):not([disabled]), select:not([disabled]), [contenteditable]:not([contenteditable="false"]), [role="textbox"]'
    )) return true;

    const hasOpenDialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open]'))
      .some((dialog) => dialog.getClientRects().length > 0 && window.getComputedStyle(dialog).visibility !== 'hidden');
    if (hasOpenDialog) return true;

    // Read the raw sync state, not the delayed visual spinner class.
    return document.querySelector('[data-cloud-sync-pending="true"]') !== null;
  },
  isOnlyAppClient: async () => {
    const registration = registeredServiceWorker;
    const waitingWorker = registration?.waiting;
    if (!registration || !waitingWorker || !navigator.serviceWorker.controller) return false;
    const isOnlyClient = await isOnlyOpenAppClient(waitingWorker);
    return isOnlyClient &&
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
  const detectedDuringInitialization =
    !initialServiceWorkerUpdateCheckSettled ||
    !startupOverlayDismissed ||
    !initialWorkspaceSyncSettled;

  pwaUpdateRuntime.markUpdateAvailable();
  pwaSafeUpdateRuntime.markUpdateAvailable({ immediate: detectedDuringInitialization });
}

let serviceWorkerReloadRequested = false;
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  // A first controller acquisition is normal PWA installation and can happen
  // while the user is creating an account. Never reload that in-flight session.
  // Only reload when an already-controlled page receives a replacement worker.
  let hasExistingController = Boolean(navigator.serviceWorker.controller);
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
  markInitialServiceWorkerUpdateCheckSettled();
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
      markInitialServiceWorkerUpdateCheckSettled();
      return;
    }
    registeredServiceWorker = registration;
    if (registration.waiting) {
      markPwaUpdateAvailable();
      markInitialServiceWorkerUpdateCheckSettled();
    }
    // Update discovery runs in the background. A worker staged after app startup
    // is still applied by pwaSafeUpdateRuntime once the workspace is safe.
    pwaUpdateRuntime.start(async () => {
      try {
        await registration.update();
      } catch (error) {
        logSafeDiagnostic('warn', 'startup', error);
        throw error;
      } finally {
        if (registration.waiting) markPwaUpdateAvailable();
        markInitialServiceWorkerUpdateCheckSettled();
      }
    });
  },
  onRegisterError: (error) => {
    pwaUpdateRuntime.markError();
    logSafeDiagnostic('warn', 'startup', error);
    markInitialServiceWorkerUpdateCheckSettled();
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

/**
 * Ask browser autofill and common password managers to ignore ordinary app
 * fields. The gateway secret is deliberately excluded so authentication still
 * works with the user's credential manager.
 *
 * Note: a site cannot reliably suppress prompts injected by every installed
 * password-manager app/extension; manager-specific site settings may still
 * be needed.
 */
function disableAutofillForNonAuthFields() {
  const authFieldSelector = '#gatewaySecretInput, #authUserName, #authPassword, #bootstrapSecret';
  const fieldSelector = 'input, textarea, select';

  const configureField = (field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) => {
    if (field.matches(authFieldSelector)) return;

    // Do not use autocomplete="new-password" here: that token can itself
    // trigger password-manager generation/save UI. These are not credentials.
    if (field.getAttribute('autocomplete') !== 'off') {
      field.setAttribute('autocomplete', 'off');
    }

    // Password-manager-specific opt-out hints (ignored by managers that do not
    // support them). Keep the values stable to avoid MutationObserver loops.
    const ignoreAttributes: Record<string, string> = {
      'data-lpignore': 'true',
      'data-1p-ignore': 'true',
      'data-bwignore': 'true',
      'data-protonpass-ignore': 'true',
      'data-form-type': 'other'
    };
    for (const [name, value] of Object.entries(ignoreAttributes)) {
      if (field.getAttribute(name) !== value) field.setAttribute(name, value);
    }

    if (!(field instanceof HTMLSelectElement)) {
      if (field.getAttribute('autocorrect') !== 'off') field.setAttribute('autocorrect', 'off');
      if (field.getAttribute('autocapitalize') !== 'off') field.setAttribute('autocapitalize', 'off');
      if (field.getAttribute('spellcheck') !== 'false') field.setAttribute('spellcheck', 'false');
    }
  };

  const configureFields = (root: ParentNode) => {
    root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(fieldSelector)
      .forEach(configureField);
    if (root instanceof HTMLInputElement || root instanceof HTMLTextAreaElement || root instanceof HTMLSelectElement) {
      configureField(root);
    }
  };

  configureFields(document);

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof HTMLElement) configureFields(node);
      }
      if (
        record.type === 'attributes' &&
        (record.target instanceof HTMLInputElement ||
          record.target instanceof HTMLTextAreaElement ||
          record.target instanceof HTMLSelectElement)
      ) {
        configureField(record.target);
      }
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['type', 'autocomplete', 'name']
  });
}

if (typeof document !== 'undefined') {
  disableAutofillForNonAuthFields();
}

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

async function startApplication(): Promise<void> {
  const updateActivationRequested = await preparePwaStartupUpdate<ServiceWorker>({
    isVisible: () => document.visibilityState === 'visible',
    hasController: () => Boolean(navigator.serviceWorker?.controller),
    getWaitingWorker: () => registeredServiceWorker?.waiting ?? null,
    isWaitingWorkerCurrent: (waitingWorker) =>
      registeredServiceWorker?.waiting === waitingWorker,
    isOnlyAppClient: (waitingWorker) => isOnlyOpenAppClient(waitingWorker),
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
    const runtime = await loadAppRuntime();
    startupRuntimeImportFailed = false;
    await runtime.initApp(startupPreparation ?? runtime.prepareStartup());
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
  startupPreparation = loadAppRuntime().then((runtime) => runtime.prepareStartup());
  void startupPreparation.catch(() => undefined);
  void startApplication();
});

async function bootstrapApplication() {
  // Mount the recovery-capable shell first. A blocked profile database must not
  // prevent the app from rendering its retry/repair controls.
  mountPreactApplication();
  armStartupWatchdog();

  // The root orchestration module is fetched only after the shell has had its
  // first paint. Credential restoration then overlaps the rest of bootstrap.
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      startupPreparation = loadAppRuntime().then((runtime) => runtime.prepareStartup());
      void startupPreparation.catch(() => undefined);
      void startApplication();
    });
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { void bootstrapApplication(); }, { once: true });
} else {
  void bootstrapApplication();
}
