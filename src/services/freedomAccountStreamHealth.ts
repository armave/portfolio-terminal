export type FreedomAccountStreamChannel = 'portfolio' | 'orders';
export type FreedomAccountStreamConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'blocked';

interface FreedomAccountStreamHealthState {
  sessionKey: string;
  connectionStatus: FreedomAccountStreamConnectionStatus;
  connected: boolean;
  everConnected: boolean;
  portfolioReceived: boolean;
  ordersReceived: boolean;
  portfolioRevision: number;
  ordersRevision: number;
  recoveryPending: boolean;
  backupRestActive: boolean;
  lastPortfolioEventAt: number;
  lastOrdersEventAt: number;
  nextRestProbeAt: number;
  lastRestProbeAt: number;
}

const emptyState = (): FreedomAccountStreamHealthState => ({
  sessionKey: '',
  connectionStatus: 'disconnected',
  connected: false,
  everConnected: false,
  portfolioReceived: false,
  ordersReceived: false,
  portfolioRevision: 0,
  ordersRevision: 0,
  recoveryPending: false,
  backupRestActive: false,
  lastPortfolioEventAt: 0,
  lastOrdersEventAt: 0,
  nextRestProbeAt: 0,
  lastRestProbeAt: 0
});

let state = emptyState();
const healthListeners = new Set<(sessionKey: string) => void>();

function notifyHealthListeners(): void {
  healthListeners.forEach((listener) => listener(state.sessionKey));
}

/** Subscribe to in-memory stream health changes; notifications carry the session key, not broker or portfolio payloads. */
export function subscribeFreedomAccountStreamHealth(listener: (sessionKey: string) => void): () => void {
  healthListeners.add(listener);
  listener(state.sessionKey);
  return () => healthListeners.delete(listener);
}

/** Return a defensive, account-session-scoped health snapshot for presentation. */
export function getFreedomAccountStreamHealth(sessionKey: string): Readonly<FreedomAccountStreamHealthState> {
  if (!sessionKey || state.sessionKey !== sessionKey) {
    return { ...emptyState(), sessionKey };
  }
  return { ...state };
}

function ensureSession(sessionKey: string): void {
  if (state.sessionKey !== sessionKey) {
    state = { ...emptyState(), sessionKey };
  }
}

/** Tracks only validated events for the active administrator account session. */
export function setFreedomAccountStreamStatus(
  sessionKey: string,
  status: FreedomAccountStreamConnectionStatus
): void {
  if (!sessionKey) return;
  ensureSession(sessionKey);

  if (status === 'connected') {
    const connectionResumed = !state.connected || state.connectionStatus !== 'connected';
    if (connectionResumed) state.lastRestProbeAt = 0;
    state.connectionStatus = 'connected';
    state.connected = true;
    state.backupRestActive = false;
    state.everConnected = true;
    // Authentication/handshake is not a complete account snapshot. Keep one
    // bounded catch-up available until both validated channels arrive.
    state.recoveryPending = !(state.portfolioReceived && state.ordersReceived);
    notifyHealthListeners();
    return;
  }

  if (status === 'connecting') {
    if (!state.connected) state.connectionStatus = 'connecting';
    notifyHealthListeners();
    return;
  }

  if (status === 'reconnecting') {
    // The browser socket may still answer pings while the broker upstream is
    // unavailable. Treat this as a data-channel outage and open one catch-up.
    if (state.connected && state.everConnected) state.recoveryPending = true;
    state.connectionStatus = 'reconnecting';
    state.connected = false;
    state.portfolioReceived = false;
    state.ordersReceived = false;
    state.lastPortfolioEventAt = 0;
    state.lastOrdersEventAt = 0;
    state.nextRestProbeAt = 0;
    state.lastRestProbeAt = 0;
    notifyHealthListeners();
    return;
  }

  if (status === 'blocked') {
    // Keep the signed API-key REST backup active independently of the SID lockout.
    state.connectionStatus = 'blocked';
    state.backupRestActive = true;
    state.connected = false;
    state.portfolioReceived = false;
    state.ordersReceived = false;
    state.recoveryPending = false;
    state.lastPortfolioEventAt = 0;
    state.lastOrdersEventAt = 0;
    state.nextRestProbeAt = 0;
    state.lastRestProbeAt = 0;
    notifyHealthListeners();
    return;
  }

  if (status === 'blocked') {
    // Keep the signed API-key REST backup active independently of the SID lockout.
    state.connectionStatus = 'blocked';
    state.backupRestActive = true;
    state.connected = false;
    state.portfolioReceived = false;
    state.ordersReceived = false;
    state.recoveryPending = false;
    notifyHealthListeners();
    return;
  }

  if (status === 'disconnected') {
    // Only the connected -> disconnected transition opens a new recovery
    // window; repeated reconnect notices during one outage must not restart it.
    if (state.connected && state.everConnected) state.recoveryPending = true;
    state.connectionStatus = 'disconnected';
    state.connected = false;
    state.portfolioReceived = false;
    state.ordersReceived = false;
    state.lastPortfolioEventAt = 0;
    state.lastOrdersEventAt = 0;
    state.nextRestProbeAt = 0;
    state.lastRestProbeAt = 0;
    notifyHealthListeners();
  }
}

/** Records a normalized push event. Revisions survive reconnects to reject late stale snapshots. */
export function markFreedomAccountStreamSnapshot(
  sessionKey: string,
  channel: FreedomAccountStreamChannel,
  observedAt = Date.now()
): void {
  if (!sessionKey || state.sessionKey !== sessionKey || !state.connected) return;

  if (!Number.isFinite(observedAt) || observedAt < 0) return;
  if (channel === 'portfolio') {
    state.portfolioReceived = true;
    state.portfolioRevision += 1;
    state.lastPortfolioEventAt = observedAt;
  } else {
    state.ordersReceived = true;
    state.ordersRevision += 1;
    state.lastOrdersEventAt = observedAt;
  }
  if (state.portfolioReceived && state.ordersReceived) {
    state.recoveryPending = false;
  }
  notifyHealthListeners();
}

export function hasFreedomAccountStreamSnapshot(
  sessionKey: string,
  channel: FreedomAccountStreamChannel
): boolean {
  if (!sessionKey || state.sessionKey !== sessionKey || !state.connected) return false;
  return channel === 'portfolio' ? state.portfolioReceived : state.ordersReceived;
}

export function getFreedomAccountStreamSnapshotRevision(
  sessionKey: string,
  channel: FreedomAccountStreamChannel
): number {
  if (!sessionKey || state.sessionKey !== sessionKey) return 0;
  return channel === 'portfolio' ? state.portfolioRevision : state.ordersRevision;
}

/** Tracks whether both private channels have delivered validated snapshots. */
export function isFreedomAccountStreamHealthy(sessionKey: string): boolean {
  return Boolean(
    sessionKey &&
    state.sessionKey === sessionKey &&
    state.connected &&
    state.portfolioReceived &&
    state.ordersReceived
  );
}

/** Browser transport connectivity only; data health additionally requires both validated channel snapshots. */
export function isFreedomAccountStreamConnected(sessionKey: string): boolean {
  return Boolean(sessionKey && state.sessionKey === sessionKey && state.connected);
}

/** A single REST catch-up is allowed for each disconnect after a previously healthy connection. */
export function consumeFreedomAccountStreamRecovery(sessionKey: string): boolean {
  if (!sessionKey || state.sessionKey !== sessionKey || !state.recoveryPending) return false;
  state.recoveryPending = false;
  return true;
}

export type FreedomAccountRefreshMode = 'inactive' | 'live' | 'probe' | 'recover' | 'fallback';

export const FREEDOM_ACCOUNT_QUIET_REST_PROBE_AFTER_MS = 5 * 60 * 1000;
export const FREEDOM_ACCOUNT_REST_PROBE_INTERVAL_MS = 15 * 60 * 1000;
export const FREEDOM_ACCOUNT_REST_PROBE_RETRY_MS = 5 * 60 * 1000;

/** Record the result of a bounded REST verification while the socket remains transport-connected. */
export function recordFreedomAccountRestProbeResult(
  sessionKey: string,
  succeeded: boolean,
  completedAt = Date.now()
): void {
  if (!sessionKey || state.sessionKey !== sessionKey || !state.connected ||
      !Number.isFinite(completedAt) || completedAt < 0) return;
  state.nextRestProbeAt = completedAt + (
    succeeded ? FREEDOM_ACCOUNT_REST_PROBE_INTERVAL_MS : FREEDOM_ACCOUNT_REST_PROBE_RETRY_MS
  );
  // The health badge reflects the latest verification result, not an older
  // successful probe that predates a more recent failed check.
  state.lastRestProbeAt = succeeded ? completedAt : 0;
  notifyHealthListeners();
}

/**
 * Resolve the admin's supplemental broker-data policy once per scheduled
 * checkpoint. A broker reconnect gets one catch-up; an initial connection that
 * has never succeeded continues using the bounded REST fallback cadence.
 */
export function resolveFreedomAccountRefreshMode(
  sessionKey: string,
  now = Date.now()
): FreedomAccountRefreshMode {
  if (!sessionKey) return 'inactive';
  if (isFreedomAccountStreamHealthy(sessionKey)) {
    const lastValidatedEventAt = Math.min(state.lastPortfolioEventAt, state.lastOrdersEventAt);
    const channelsQuiet = lastValidatedEventAt > 0 &&
      now - lastValidatedEventAt >= FREEDOM_ACCOUNT_QUIET_REST_PROBE_AFTER_MS;
    if (channelsQuiet && now >= state.nextRestProbeAt) {
      // Claim a bounded probe window before returning control to the scheduler;
      // a completed result below sets the normal or failure retry interval.
      state.nextRestProbeAt = now + FREEDOM_ACCOUNT_REST_PROBE_INTERVAL_MS;
      return 'probe';
    }
    return 'live';
  }
  // Keep REST backups active throughout a provider lockout and its subsequent
  // socket handshake; only a confirmed socket connection restores stream-first.
  if (state.sessionKey === sessionKey && state.backupRestActive) return 'fallback';
  if (consumeFreedomAccountStreamRecovery(sessionKey)) return 'recover';
  // A production handshake without both validated channel snapshots is not
  // live. After the one catch-up, suppress repeated requests until it recovers.
  if (state.sessionKey === sessionKey && state.everConnected) return 'inactive';
  return 'fallback';
}

/** Test isolation and explicit account-session teardown. */
export function resetFreedomAccountStreamHealth(): void {
  const previousSessionKey = state.sessionKey;
  state = emptyState();
  if (previousSessionKey) healthListeners.forEach((listener) => listener(previousSessionKey));
}
