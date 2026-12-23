/// <reference lib="webworker" />

import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import {
  PWA_REFRESH_CLIENT_QUERY,
  PWA_REFRESH_CLIENT_QUERY_RESULT,
  PWA_UPDATE_CLIENT_READINESS_QUERY,
  PWA_UPDATE_CLIENT_READINESS_REQUEST,
  PWA_UPDATE_CLIENT_READINESS_RESPONSE,
  PWA_UPDATE_CLIENT_READINESS_RESULT
} from './services/pwaRefreshUpdate';

const UPDATE_CLIENT_READINESS_TIMEOUT_MS = 1_500;

function requestClientReloadReadiness(client: WindowClient): Promise<boolean> {
  const channel = new MessageChannel();
  return new Promise((resolve) => {
    let settled = false;
    const timeout = setTimeout(() => finish(false), UPDATE_CLIENT_READINESS_TIMEOUT_MS);
    const finish = (safeToReload: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      channel.port1.close();
      channel.port2.close();
      resolve(safeToReload);
    };

    channel.port1.onmessage = (messageEvent: MessageEvent<unknown>): void => {
      const response = messageEvent.data as { type?: unknown; safeToReload?: unknown } | null;
      finish(Boolean(
        response &&
        response.type === PWA_UPDATE_CLIENT_READINESS_RESPONSE &&
        response.safeToReload === true
      ));
    };

    try {
      client.postMessage({ type: PWA_UPDATE_CLIENT_READINESS_REQUEST }, [channel.port2]);
    } catch {
      finish(false);
    }
  });
}

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision?: string | null }>;
};

// Keep the static-only Workbox precache contract. No API, portfolio, account,
// credential, or broker response is added to runtime caching.
precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

// Preserve the generated worker's app-shell fallback for scoped SPA navigation.
registerRoute(new NavigationRoute(createHandlerBoundToURL('index.html')));

// When a replacement worker is explicitly activated, claim the refreshed page
// so the client receives controllerchange and reloads against the new shell.
self.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event: ExtendableMessageEvent) => {
  const message = event.data as { type?: unknown } | null;
  if (message?.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
    return;
  }

  const replyPort = event.ports[0];
  if (!replyPort) return;

  if (message?.type === PWA_REFRESH_CLIENT_QUERY) {
    event.waitUntil((async () => {
      const windows = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true
      });
      const appScope = self.registration.scope;
      const appClients = windows.filter((client) => client.url.startsWith(appScope));
      replyPort.postMessage({
        type: PWA_REFRESH_CLIENT_QUERY_RESULT,
        clientCount: appClients.length
      });
      replyPort.close();
    })());
    return;
  }

  if (message?.type !== PWA_UPDATE_CLIENT_READINESS_QUERY) return;
  event.waitUntil((async () => {
    let appClientCount = 0;
    let safeToReload = false;
    try {
      const windows = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true
      });
      const appScope = self.registration.scope;
      const appClients = windows.filter((client) => client.url.startsWith(appScope));
      appClientCount = appClients.length;
      const requestingClientId = event.source && 'id' in event.source
        ? event.source.id
        : null;
      const peers = requestingClientId
        ? appClients.filter((client) => client.id !== requestingClientId)
        : appClients;
      // The initiating tab passed its own startup/interaction gate before it
      // contacted the waiting worker. Ask every other app tab to confirm safety.
      const readiness = await Promise.all(peers.map(requestClientReloadReadiness));
      safeToReload = appClientCount > 0 && readiness.every(Boolean);
    } catch {
      safeToReload = false;
    }

    try {
      replyPort.postMessage({
        type: PWA_UPDATE_CLIENT_READINESS_RESULT,
        safeToReload,
        clientCount: appClientCount
      });
      replyPort.close();
    } catch {
      // A vanished requester must not prevent other clients from completing.
    }
  })());
});
