import type { AuthSession, AuthStartupBundle, AuthUser } from '../authTransportRuntime';

export const normalizeAuthUser = (value: unknown): AuthUser | null => {
  if (!value || typeof value !== 'object') return null;
  const user = value as Partial<AuthUser>;
  if (typeof user.id !== 'string' || typeof user.name !== 'string' ||
      (user.role !== 'admin' && user.role !== 'guest') || typeof user.createdAt !== 'string') {
    return null;
  }
  return { ...user, language: user.language === 'ru' ? 'ru' : 'en' } as AuthUser;
};

export const normalizeAuthSession = (session: AuthSession): AuthSession => {
  const user = normalizeAuthUser(session?.user);
  if (!user || typeof session?.token !== 'string' || !session.token.trim() ||
      typeof session.expiresAt !== 'number' || !Number.isFinite(session.expiresAt)) {
    throw new Error('The authenticated user response was invalid.');
  }
  return { ...session, user };
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

export const normalizeStartupBundle = (value: unknown): AuthStartupBundle | null => {
  if (!isRecord(value)) return null;
  const user = normalizeAuthUser(value.user);
  if (!user) return null;
  if (user.role === 'admin') {
    if (typeof value.cloudKey !== 'string' || !value.cloudKey ||
        !Number.isSafeInteger(value.stateRevision) || Number(value.stateRevision) < 0 ||
        !(value.state === null || isRecord(value.state)) ||
        (value.stateUnchanged !== undefined && typeof value.stateUnchanged !== 'boolean') ||
        (value.statePresent !== undefined && typeof value.statePresent !== 'boolean') ||
        (value.stateUnchanged === true && (value.state !== null || typeof value.statePresent !== 'boolean')) ||
        (value.stateUnchanged !== true && value.statePresent !== undefined)) return null;
    if (Object.prototype.hasOwnProperty.call(value, 'guestPortfolio')) return null;
    return {
      user,
      cloudKey: value.cloudKey,
      state: value.state as Record<string, unknown> | null,
      stateRevision: Number(value.stateRevision),
      ...(value.stateUnchanged === true ? {
        stateUnchanged: true,
        statePresent: value.statePresent as boolean
      } : {})
    };
  }
  if (Object.prototype.hasOwnProperty.call(value, 'cloudKey') ||
      Object.prototype.hasOwnProperty.call(value, 'state') ||
      Object.prototype.hasOwnProperty.call(value, 'stateRevision') ||
      Object.prototype.hasOwnProperty.call(value, 'stateUnchanged') ||
      !isRecord(value.guestPortfolio) ||
      !isRecord(value.guestPortfolio.snapshot) ||
      !Array.isArray(value.guestPortfolio.snapshot.tranches) ||
      !Array.isArray(value.guestPortfolio.ledger) ||
      !Number.isFinite(value.guestPortfolio.ledgerUpdatedAt) ||
      !Number.isSafeInteger(value.guestPortfolio.revision) ||
      Number(value.guestPortfolio.revision) < 0) return null;
  return {
    user,
    guestPortfolio: {
      snapshot: {
        updatedAt: Number(value.guestPortfolio.snapshot.updatedAt) || 0,
        tranches: value.guestPortfolio.snapshot.tranches
      },
      ledger: value.guestPortfolio.ledger,
      ledgerUpdatedAt: Number(value.guestPortfolio.ledgerUpdatedAt),
      revision: Number(value.guestPortfolio.revision)
    }
  };
};
