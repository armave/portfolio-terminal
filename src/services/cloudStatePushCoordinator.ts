export interface CloudStatePushOperationOptions {
  announceProgress: boolean;
}

export type CloudStatePushOperation = (
  options: CloudStatePushOperationOptions
) => Promise<boolean>;

interface ActiveCloudStatePush {
  promise: Promise<boolean>;
  pendingOperation: CloudStatePushOperation | null;
  pendingAnnounceProgress: boolean;
}

/**
 * Coalesces overlapping state checkpoints within one authenticated session.
 * A burst creates at most one trailing operation, which reads the latest
 * canonical store snapshot when it is dispatched. Different sessions remain
 * completely independent.
 */
export function createCloudStatePushCoordinator() {
  const activePushes = new Map<string, ActiveCloudStatePush>();

  const run = (
    sessionKey: string,
    operation: CloudStatePushOperation,
    announceProgress = false
  ): Promise<boolean> => {
    if (!sessionKey) return Promise.resolve(false);

    const existing = activePushes.get(sessionKey);
    if (existing) {
      existing.pendingOperation = operation;
      // A foreground/manual request must keep its progress intent even when
      // another quiet scheduled checkpoint arrives before the trailing pass.
      existing.pendingAnnounceProgress =
        existing.pendingAnnounceProgress || announceProgress;
      return existing.promise;
    }

    const active: ActiveCloudStatePush = {
      promise: Promise.resolve(false),
      pendingOperation: null,
      pendingAnnounceProgress: false
    };

    const request = Promise.resolve().then(async () => {
      // If another trigger arrived before this microtask dispatched the
      // first operation, skip the superseded callback and start from the latest.
      const initialFollowUp = active.pendingOperation;
      let nextOperation: CloudStatePushOperation | null = initialFollowUp || operation;
      let nextAnnounceProgress = initialFollowUp
        ? active.pendingAnnounceProgress || announceProgress
        : announceProgress;
      active.pendingOperation = null;
      active.pendingAnnounceProgress = false;
      let result = false;
      let lastError: unknown;
      let lastAttemptFailed = false;

      while (nextOperation) {
        active.pendingOperation = null;
        active.pendingAnnounceProgress = false;

        try {
          result = await nextOperation({ announceProgress: nextAnnounceProgress });
          lastAttemptFailed = false;
          lastError = undefined;
        } catch (error) {
          result = false;
          lastAttemptFailed = true;
          lastError = error;
        }

        nextOperation = active.pendingOperation;
        nextAnnounceProgress = active.pendingAnnounceProgress;
      }

      if (lastAttemptFailed) throw lastError;
      return result;
    }).finally(() => {
      if (activePushes.get(sessionKey) === active) activePushes.delete(sessionKey);
    });

    active.promise = request;
    activePushes.set(sessionKey, active);
    return request;
  };

  return { run };
}
