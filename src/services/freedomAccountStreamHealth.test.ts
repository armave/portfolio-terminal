import { afterEach, describe, expect, it } from 'vitest';
import {
  consumeFreedomAccountStreamRecovery,
  getFreedomAccountStreamHealth,
  FREEDOM_ACCOUNT_QUIET_REST_PROBE_AFTER_MS,
  FREEDOM_ACCOUNT_REST_PROBE_INTERVAL_MS,
  FREEDOM_ACCOUNT_REST_PROBE_RETRY_MS,
  recordFreedomAccountRestProbeResult,
  getFreedomAccountStreamSnapshotRevision,
  hasFreedomAccountStreamSnapshot,
  isFreedomAccountStreamHealthy,
  markFreedomAccountStreamSnapshot,
  resetFreedomAccountStreamHealth,
  resolveFreedomAccountRefreshMode,
  subscribeFreedomAccountStreamHealth,
  setFreedomAccountStreamStatus
} from './freedomAccountStreamHealth';

describe('Freedom account stream health', () => {
  afterEach(() => resetFreedomAccountStreamHealth());

  it('requires a connected stream and valid events from both private channels', () => {
    const session = 'admin:account-1';
    setFreedomAccountStreamStatus(session, 'connected');

    markFreedomAccountStreamSnapshot(session, 'portfolio');
    expect(hasFreedomAccountStreamSnapshot(session, 'portfolio')).toBe(true);
    expect(isFreedomAccountStreamHealthy(session)).toBe(false);

    markFreedomAccountStreamSnapshot(session, 'orders');
    expect(hasFreedomAccountStreamSnapshot(session, 'orders')).toBe(true);
    expect(isFreedomAccountStreamHealthy(session)).toBe(true);
  });

  it('allows one recovery during an outage and clears it when the socket reconnects', () => {
    const session = 'admin:account-1';
    setFreedomAccountStreamStatus(session, 'connected');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    markFreedomAccountStreamSnapshot(session, 'orders');
    expect(isFreedomAccountStreamHealthy(session)).toBe(true);

    setFreedomAccountStreamStatus(session, 'disconnected');
    expect(isFreedomAccountStreamHealthy(session)).toBe(false);
    expect(hasFreedomAccountStreamSnapshot(session, 'portfolio')).toBe(false);
    // Repeated reconnect notices before the connection recovers are one outage.
    setFreedomAccountStreamStatus(session, 'disconnected');

    // A recovered persistent socket takes over immediately without a REST catch-up.
    setFreedomAccountStreamStatus(session, 'connected');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    markFreedomAccountStreamSnapshot(session, 'orders');
    expect(isFreedomAccountStreamHealthy(session)).toBe(true);
    expect(consumeFreedomAccountStreamRecovery(session)).toBe(false);

    // A later disconnect is a distinct outage and opens exactly one new recovery.
    setFreedomAccountStreamStatus(session, 'disconnected');
    expect(consumeFreedomAccountStreamRecovery(session)).toBe(true);
    expect(consumeFreedomAccountStreamRecovery(session)).toBe(false);
  });

  it('uses bounded REST verification when a connected account stream becomes quiet', () => {
    const session = 'admin:account-quiet';
    const connectedAt = 1_800_000_000_000;
    setFreedomAccountStreamStatus(session, 'connected');
    markFreedomAccountStreamSnapshot(session, 'portfolio', connectedAt);
    markFreedomAccountStreamSnapshot(session, 'orders', connectedAt);

    expect(resolveFreedomAccountRefreshMode(
      session, connectedAt + FREEDOM_ACCOUNT_QUIET_REST_PROBE_AFTER_MS - 1
    )).toBe('live');

    const probeAt = connectedAt + FREEDOM_ACCOUNT_QUIET_REST_PROBE_AFTER_MS;
    expect(resolveFreedomAccountRefreshMode(session, probeAt)).toBe('probe');
    expect(resolveFreedomAccountRefreshMode(session, probeAt + 1)).toBe('live');

    recordFreedomAccountRestProbeResult(session, false, probeAt + 2);
    expect(getFreedomAccountStreamHealth(session).lastRestProbeAt).toBe(0);
    expect(resolveFreedomAccountRefreshMode(
      session, probeAt + 2 + FREEDOM_ACCOUNT_REST_PROBE_RETRY_MS - 1
    )).toBe('live');
    expect(resolveFreedomAccountRefreshMode(
      session, probeAt + 2 + FREEDOM_ACCOUNT_REST_PROBE_RETRY_MS
    )).toBe('probe');

    const succeededAt = probeAt + 2 + FREEDOM_ACCOUNT_REST_PROBE_RETRY_MS;
    recordFreedomAccountRestProbeResult(session, true, succeededAt);
    expect(resolveFreedomAccountRefreshMode(
      session, succeededAt + FREEDOM_ACCOUNT_REST_PROBE_INTERVAL_MS - 1
    )).toBe('live');
    expect(getFreedomAccountStreamHealth(session).lastRestProbeAt).toBe(succeededAt);

    setFreedomAccountStreamStatus(session, 'disconnected');
    expect(getFreedomAccountStreamHealth(session).lastRestProbeAt).toBe(0);
    setFreedomAccountStreamStatus(session, 'connected');
    markFreedomAccountStreamSnapshot(session, 'portfolio', succeededAt + 1);
    markFreedomAccountStreamSnapshot(session, 'orders', succeededAt + 1);
    expect(getFreedomAccountStreamHealth(session).lastRestProbeAt).toBe(0);
  });

  it('does not schedule recovery for a stream that never connected', () => {
    const session = 'admin:account-1';
    setFreedomAccountStreamStatus(session, 'connecting');
    setFreedomAccountStreamStatus(session, 'disconnected');
    expect(consumeFreedomAccountStreamRecovery(session)).toBe(false);
  });

  it('opens a single REST catch-up when the broker upstream reconnects behind an open browser socket', () => {
    const session = 'admin:account-1';
    expect(resolveFreedomAccountRefreshMode(session)).toBe('fallback');

    setFreedomAccountStreamStatus(session, 'connecting');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('fallback');

    setFreedomAccountStreamStatus(session, 'connected');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('recover');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('inactive');

    markFreedomAccountStreamSnapshot(session, 'orders');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('live');

    setFreedomAccountStreamStatus(session, 'reconnecting');
    expect(getFreedomAccountStreamHealth(session)).toMatchObject({
      connected: false,
      connectionStatus: 'reconnecting',
      portfolioReceived: false,
      ordersReceived: false
    });
    expect(resolveFreedomAccountRefreshMode(session)).toBe('recover');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('inactive');

    // Duplicate upstream reconnect notices during the same outage do not
    // reopen the catch-up window or reclassify the browser socket as live.
    setFreedomAccountStreamStatus(session, 'reconnecting');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('inactive');
  });

  it('allows one broker catch-up while disconnected and drops it if the socket recovers first', () => {
    const session = 'admin:account-1';
    setFreedomAccountStreamStatus(session, 'connected');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    markFreedomAccountStreamSnapshot(session, 'orders');
    setFreedomAccountStreamStatus(session, 'disconnected');

    expect(resolveFreedomAccountRefreshMode(session)).toBe('recover');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('inactive');

    setFreedomAccountStreamStatus(session, 'connected');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('recover');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    markFreedomAccountStreamSnapshot(session, 'orders');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('live');
  });

  it('waits for both validated channel snapshots after the persistent socket reconnects', () => {
    const session = 'admin:account-1';
    setFreedomAccountStreamStatus(session, 'connected');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    markFreedomAccountStreamSnapshot(session, 'orders');
    setFreedomAccountStreamStatus(session, 'disconnected');
    setFreedomAccountStreamStatus(session, 'connected');

    expect(resolveFreedomAccountRefreshMode(session)).toBe('recover');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('inactive');
    markFreedomAccountStreamSnapshot(session, 'orders');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('live');
  });

  it('keeps bounded backup REST refreshes active while broker login is blocked', () => {
    const session = 'admin:account-1';
    setFreedomAccountStreamStatus(session, 'blocked');

    expect(getFreedomAccountStreamHealth(session).connectionStatus).toBe('blocked');
    expect(getFreedomAccountStreamHealth(session).connected).toBe(false);
    // Each scheduled supplemental refresh can use signed API-key REST reads;
    // the stream runtime independently pauses socket ticket attempts.
    expect(resolveFreedomAccountRefreshMode(session)).toBe('fallback');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('fallback');

    // The same backup mode applies if a previously healthy stream is locked out.
    setFreedomAccountStreamStatus(session, 'connected');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    markFreedomAccountStreamSnapshot(session, 'orders');
    setFreedomAccountStreamStatus(session, 'blocked');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('fallback');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('fallback');

    setFreedomAccountStreamStatus(session, 'connecting');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('fallback');
    setFreedomAccountStreamStatus(session, 'connected');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('recover');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('inactive');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    markFreedomAccountStreamSnapshot(session, 'orders');
    expect(resolveFreedomAccountRefreshMode(session)).toBe('live');
  });

  it('does not activate broker refresh work without an account session', () => {
    expect(resolveFreedomAccountRefreshMode('')).toBe('inactive');
  });

  it('publishes session-scoped connection and validated-channel state for UX', () => {
    const session = 'admin:account-1';
    const notifications: string[] = [];
    const unsubscribe = subscribeFreedomAccountStreamHealth((key) => notifications.push(key));
    setFreedomAccountStreamStatus(session, 'connecting');
    expect(getFreedomAccountStreamHealth(session).connectionStatus).toBe('connecting');
    setFreedomAccountStreamStatus(session, 'connected');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    expect(getFreedomAccountStreamHealth(session).portfolioReceived).toBe(true);
    expect(getFreedomAccountStreamHealth(session).ordersReceived).toBe(false);
    markFreedomAccountStreamSnapshot(session, 'orders');
    expect(getFreedomAccountStreamHealth(session).connectionStatus).toBe('connected');
    expect(getFreedomAccountStreamHealth(session).connected).toBe(true);
    expect(getFreedomAccountStreamHealth(session).portfolioReceived).toBe(true);
    expect(getFreedomAccountStreamHealth(session).ordersReceived).toBe(true);
    expect(getFreedomAccountStreamHealth('admin:account-2').connected).toBe(false);
    expect(notifications).toContain(session);
    unsubscribe();
  });

  it('keeps event revisions across disconnects so late snapshots can be discarded', () => {
    const session = 'admin:account-1';
    setFreedomAccountStreamStatus(session, 'connected');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    const revision = getFreedomAccountStreamSnapshotRevision(session, 'portfolio');

    setFreedomAccountStreamStatus(session, 'disconnected');
    expect(getFreedomAccountStreamSnapshotRevision(session, 'portfolio')).toBe(revision);
    setFreedomAccountStreamStatus(session, 'connected');
    markFreedomAccountStreamSnapshot(session, 'portfolio');
    expect(getFreedomAccountStreamSnapshotRevision(session, 'portfolio')).toBe(revision + 1);
  });

  it('isolates health state by account session', () => {
    setFreedomAccountStreamStatus('admin:account-1', 'connected');
    markFreedomAccountStreamSnapshot('admin:account-1', 'portfolio');
    markFreedomAccountStreamSnapshot('admin:account-1', 'orders');

    expect(isFreedomAccountStreamHealthy('admin:account-1')).toBe(true);
    expect(isFreedomAccountStreamHealthy('admin:account-2')).toBe(false);
    expect(consumeFreedomAccountStreamRecovery('admin:account-2')).toBe(false);
  });
});
