type ProviderHealthStatus = 'unknown' | 'healthy' | 'degraded' | 'unavailable';

export interface ProviderHealthSnapshot {
  providerId: string;
  /** Optional ticker scope: one symbol's failures must not disable unrelated instruments. */
  scopeKey?: string;
  status: ProviderHealthStatus;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  retryAfter: number | null;
}

interface ProviderState {
  providerId: string;
  scopeKey: string;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  retryAfter: number | null;
}

export function createMarketDataProviderHealth(options: {
  now?: () => number;
  failureThreshold?: number;
  cooldownMs?: number;
} = {}) {
  const now = options.now ?? Date.now;
  const threshold = Math.max(1, Math.floor(options.failureThreshold ?? 3));
  const cooldownMs = Math.max(0, Math.floor(options.cooldownMs ?? 30_000));
  const states = new Map<string, ProviderState>();
  const normalizeId = (value: string) => value.trim().toUpperCase();
  const normalizeScope = (value?: string) => typeof value === 'string' ? value.trim().toUpperCase() : '';
  const stateFor = (providerId: string, scopeKey?: string): ProviderState => {
    const id = normalizeId(providerId);
    if (!id) throw new Error('A provider ID is required.');
    const scope = normalizeScope(scopeKey);
    const key = JSON.stringify([id, scope]);
    let state = states.get(key);
    if (!state) {
      state = {
        providerId: id,
        scopeKey: scope,
        successes: 0,
        failures: 0,
        consecutiveFailures: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        retryAfter: null
      };
      states.set(key, state);
    }
    return state;
  };

  const snapshot = (state: ProviderState, at: number): ProviderHealthSnapshot => {
    const status: ProviderHealthStatus = state.successes === 0 && state.failures === 0
      ? 'unknown'
      : state.retryAfter !== null && at < state.retryAfter
        ? 'unavailable'
        : state.consecutiveFailures > 0 ? 'degraded' : 'healthy';
    return {
      providerId: state.providerId,
      ...(state.scopeKey ? { scopeKey: state.scopeKey } : {}),
      status,
      successes: state.successes,
      failures: state.failures,
      consecutiveFailures: state.consecutiveFailures,
      lastSuccessAt: state.lastSuccessAt,
      lastFailureAt: state.lastFailureAt,
      retryAfter: state.retryAfter
    };
  };

  const getSnapshot = (providerId: string, at = now(), scopeKey?: string): ProviderHealthSnapshot =>
    snapshot(stateFor(providerId, scopeKey), at);

  return {
    recordSuccess(providerId: string, at = now(), scopeKey?: string): ProviderHealthSnapshot {
      const state = stateFor(providerId, scopeKey);
      state.successes += 1;
      state.consecutiveFailures = 0;
      state.lastSuccessAt = at;
      state.retryAfter = null;
      return snapshot(state, at);
    },
    recordFailure(providerId: string, at = now(), scopeKey?: string): ProviderHealthSnapshot {
      const state = stateFor(providerId, scopeKey);
      state.failures += 1;
      state.consecutiveFailures += 1;
      state.lastFailureAt = at;
      state.retryAfter = state.consecutiveFailures >= threshold ? at + cooldownMs : null;
      return snapshot(state, at);
    },
    canAttempt(providerId: string, at = now(), scopeKey?: string): boolean {
      const retryAfter = stateFor(providerId, scopeKey).retryAfter;
      return retryAfter === null || at >= retryAfter;
    },
    getSnapshot,
    list(at = now()): ProviderHealthSnapshot[] {
      return [...states.values()]
        .sort((a, b) => a.providerId.localeCompare(b.providerId) || a.scopeKey.localeCompare(b.scopeKey))
        .map((state) => snapshot(state, at));
    },
    reset(providerId?: string): void {
      if (!providerId) {
        states.clear();
        return;
      }
      const id = normalizeId(providerId);
      for (const [key, state] of states) {
        if (state.providerId === id) states.delete(key);
      }
    }
  };
}

export const marketDataProviderHealth = createMarketDataProviderHealth();
