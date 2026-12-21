export type PageDataRole = 'admin' | 'guest' | null;
export type PageDataDomain =
  | 'quotes'
  | 'broker-account'
  | 'closed-history'
  | 'guest-projection'
  | 'portfolio-checkpoint';
type PageDataTrigger = 'startup' | 'navigation' | 'section' | 'scheduled' | 'visibility' | 'refresh';

interface InFlightPageDataRequest {
  trigger: PageDataTrigger;
  promise: Promise<boolean>;
}
export type PageDataSection =
  | 'performance-history'
  | 'market-insights'
  | 'cash-activity'
  | 'broker-reconciliation'
  | 'settings-user-management';

const PAGE_DATA_SUPPLEMENTAL_REFRESH_INTERVAL_MS = 60_000;

export interface PageDataLoadingDependencies {
  getRole: () => PageDataRole;
  getSessionKey: () => string | null;
  getActiveView: () => string;
  isVisible: () => boolean;
  isWorkspaceReady: () => boolean;
  getQuoteRefreshInterval: () => number;
  loaders: Partial<Record<PageDataDomain, (trigger: PageDataTrigger) => void | boolean | Promise<void | boolean>>>;
  now?: () => number;
  onError?: (domain: PageDataDomain, error: unknown) => void;
}

export interface PageDataLoadingCoordinator {
  requestPage: (view: string, trigger?: PageDataTrigger, section?: PageDataSection) => Promise<boolean>;
  refreshActivePage: (trigger: 'scheduled' | 'visibility') => Promise<boolean>;
  markResourceFresh: (domain: PageDataDomain) => void;
  getLastSuccessfulAt: (domain: PageDataDomain) => number | null;
  clear: () => void;
}

export function getRequiredPageDataDomains(
  role: PageDataRole,
  view: string,
  section?: PageDataSection
): PageDataDomain[] {
  if (role === null) return [];
  if (section) {
    if (section === 'cash-activity' && role === 'admin' && view === 'CLOSED_HISTORY') {
      return ['closed-history'];
    }
    if (section === 'broker-reconciliation' && role === 'admin' && view === 'CLOSED_HISTORY') {
      return ['broker-account', 'closed-history'];
    }
    return [];
  }
  if (role === 'guest') {
    if (view === 'BALANCE' || view === 'CASH_CUSHION') return ['guest-projection', 'quotes'];
    if (view === 'GUEST_HISTORY') return ['guest-projection'];
    return [];
  }
  if (view === 'SETTINGS' || view === 'GUEST_HISTORY') return [];
  if (view === 'CLOSED_HISTORY') return ['closed-history'];
  if (view === 'COMBINED') return ['quotes', 'portfolio-checkpoint'];
  if (view === 'BALANCE' || view === 'CASH_CUSHION') {
    return ['quotes', 'broker-account', 'portfolio-checkpoint'];
  }
  return ['quotes', 'portfolio-checkpoint'];
}

export function createPageDataLoadingCoordinator(
  dependencies: PageDataLoadingDependencies
): PageDataLoadingCoordinator {
  const now = dependencies.now ?? (() => Date.now());
  const inFlight = new Map<string, InFlightPageDataRequest>();
  const lastSuccess = new Map<string, number>();
  let activeSessionKey: string | null = null;

  const captureSession = (): { role: Exclude<PageDataRole, null>; key: string } | null => {
    const role = dependencies.getRole();
    const key = dependencies.getSessionKey();
    if (!role || !key) return null;
    if (activeSessionKey !== key) {
      activeSessionKey = key;
      lastSuccess.clear();
    }
    return { role, key };
  };

  const isCurrentSession = (session: { role: Exclude<PageDataRole, null>; key: string }): boolean =>
    dependencies.getRole() === session.role && dependencies.getSessionKey() === session.key;

  const freshnessWindow = (domain: PageDataDomain): number => {
    if (domain === 'quotes' || domain === 'portfolio-checkpoint') {
      const interval = dependencies.getQuoteRefreshInterval();
      return Number.isFinite(interval) && interval > 0
        ? interval
        : PAGE_DATA_SUPPLEMENTAL_REFRESH_INTERVAL_MS;
    }
    return PAGE_DATA_SUPPLEMENTAL_REFRESH_INTERVAL_MS;
  };

  const runResource = (
    domain: PageDataDomain,
    trigger: PageDataTrigger,
    session: { role: Exclude<PageDataRole, null>; key: string }
  ): Promise<boolean> => {
    const key = session.key + ':' + domain;
    const existing = inFlight.get(key);
    if (existing) {
      // An explicit refresh must not inherit weaker navigation or scheduled work.
      // Wait for that request to settle, then revalidate under the captured session.
      // Concurrent refreshes still coalesce, and weaker requests can join a refresh.
      if (trigger !== 'refresh' || existing.trigger === 'refresh') return existing.promise;
      return existing.promise.then(() =>
        isCurrentSession(session) ? runResource(domain, 'refresh', session) : false
      );
    }
    const previousSuccess = lastSuccess.get(key);
    if (trigger !== 'visibility' && trigger !== 'refresh' && previousSuccess !== undefined &&
      now() - previousSuccess < freshnessWindow(domain)) {
      return Promise.resolve(true);
    }
    const loader = dependencies.loaders[domain];
    if (!loader) return Promise.resolve(false);

    let flight!: InFlightPageDataRequest;
    const request = Promise.resolve()
      .then(() => {
        if (!isCurrentSession(session) || !dependencies.isVisible()) return false;
        return loader(trigger);
      })
      .then((result) => {
        if (!isCurrentSession(session)) return false;
        const succeeded = result !== false;
        if (succeeded) lastSuccess.set(key, now());
        return succeeded;
      })
      .catch((error) => {
        dependencies.onError?.(domain, error);
        return false;
      })
      .finally(() => {
        if (inFlight.get(key) === flight) inFlight.delete(key);
      });
    flight = { trigger, promise: request };
    inFlight.set(key, flight);
    return request;
  };

  const requestPage = async (
    view: string,
    trigger: PageDataTrigger = 'navigation',
    section?: PageDataSection
  ): Promise<boolean> => {
    const session = captureSession();
    if (!session || !dependencies.isVisible()) return false;
    if (trigger !== 'startup' && !dependencies.isWorkspaceReady()) return false;
    const requiredDomains = getRequiredPageDataDomains(session.role, view, section);
    // The accepted-snapshot startup callback is intentionally quote-only. The
    // full page resource set is requested after the complete workspace-ready gate.
    const domains = trigger === 'startup'
      ? requiredDomains.filter((domain) => domain === 'quotes')
      : requiredDomains;
    if (domains.length === 0) return true;

    if (session.role === 'guest') {
      const projectionKey = session.key + ':guest-projection';
      const previousProjectionSuccess = lastSuccess.get(projectionKey);
      const projectionNeedsRefresh = domains.includes('guest-projection') && (
        (trigger === 'visibility' || trigger === 'refresh') || previousProjectionSuccess === undefined ||
        now() - previousProjectionSuccess >= freshnessWindow('guest-projection')
      );
      const projectionSucceeded = domains.includes('guest-projection')
        ? await runResource('guest-projection', trigger, session)
        : true;
      if (!projectionSucceeded || !isCurrentSession(session)) return false;
      if (projectionNeedsRefresh && domains.includes('quotes')) {
        // An assignment refresh can change the ticker set. Wait for older quote
        // work, then invalidate its freshness before fetching the new assigned set.
        const priorQuoteRequest = inFlight.get(session.key + ':quotes')?.promise;
        if (priorQuoteRequest) await priorQuoteRequest;
        if (!isCurrentSession(session)) return false;
        lastSuccess.delete(session.key + ':quotes');
      }
      const quotesSucceeded = domains.includes('quotes')
        ? await runResource('quotes', trigger, session)
        : true;
      return isCurrentSession(session) && quotesSucceeded;
    }

    const primaryDomains = domains.filter((domain) => domain !== 'portfolio-checkpoint');
    const primaryNeedsRefresh = primaryDomains.map((domain) => {
      const previousSuccess = lastSuccess.get(session.key + ':' + domain);
      return trigger === 'visibility' || trigger === 'refresh' || previousSuccess === undefined ||
        now() - previousSuccess >= freshnessWindow(domain);
    });
    const primaryResults = await Promise.all(
      primaryDomains.map((domain) => runResource(domain, trigger, session))
    );
    if (!isCurrentSession(session)) return false;

    let checkpointSucceeded = true;
    const primaryDataChanged = primaryResults.some((succeeded, index) => succeeded && primaryNeedsRefresh[index]);
    if (
      domains.includes('portfolio-checkpoint') &&
      primaryResults.some(Boolean) &&
      (trigger === 'scheduled' || trigger === 'visibility')
    ) {
      // Navigation fetches data but must not create a cloud snapshot as a side
      // effect of opening a page. Durable store mutations and Manual Sync retain
      // their own write owners. Scheduled/visibility refreshes checkpoint any
      // newly accepted broker/quote changes even when the checkpoint TTL is fresh.
      const checkpointTrigger = primaryDataChanged ? 'visibility' : trigger;
      checkpointSucceeded = await runResource('portfolio-checkpoint', checkpointTrigger, session);
    }
    return primaryResults.every(Boolean) && checkpointSucceeded;
  };

  return {
    requestPage,
    refreshActivePage: (trigger) => requestPage(dependencies.getActiveView(), trigger),
    markResourceFresh: (domain) => {
      const session = captureSession();
      if (session) lastSuccess.set(session.key + ':' + domain, now());
    },
    getLastSuccessfulAt: (domain) => {
      const session = captureSession();
      return session ? lastSuccess.get(session.key + ':' + domain) ?? null : null;
    },
    clear: () => {
      lastSuccess.clear();
      activeSessionKey = null;
    }
  };
}
