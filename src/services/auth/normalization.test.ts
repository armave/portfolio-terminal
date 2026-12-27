import { describe, expect, it } from 'vitest';
import { normalizeAuthSession, normalizeAuthUser, normalizeStartupBundle } from './normalization';

const user = {
  id: 'user-1',
  name: 'Example',
  role: 'admin',
  language: 'ru',
  createdAt: '2026-01-01T00:00:00.000Z'
};

describe('auth response normalization', () => {
  it('rejects incomplete identities and normalizes unsupported languages safely', () => {
    expect(normalizeAuthUser({ ...user, id: 4 })).toBeNull();
    expect(normalizeAuthUser({ ...user, role: 'owner' })).toBeNull();
    expect(normalizeAuthUser({ ...user, language: 'fr' })?.language).toBe('en');
  });

  it('rejects malformed sessions without weakening token or expiry validation', () => {
    expect(() => normalizeAuthSession({ token: '', user: user as never, expiresAt: 1 })).toThrow();
    expect(() => normalizeAuthSession({ token: 'token', user: user as never, expiresAt: Number.NaN })).toThrow();
  });

  it('normalizes administrator state bundles and rejects guest fields on administrator bundles', () => {
    expect(normalizeStartupBundle({
      user,
      cloudKey: 'cloud-key',
      state: { balance: 10 },
      stateRevision: 4
    })).toMatchObject({ user: { id: 'user-1' }, stateRevision: 4 });
    expect(normalizeStartupBundle({
      user,
      cloudKey: 'cloud-key',
      state: {},
      stateRevision: 4,
      guestPortfolio: {}
    })).toBeNull();
  });
  it('validates unchanged administrator snapshots and normalizes guest bundles separately', () => {
    expect(normalizeStartupBundle({
      user,
      cloudKey: 'cloud-key',
      state: null,
      stateRevision: 5,
      stateUnchanged: true,
      statePresent: true
    })).toMatchObject({
      state: null,
      stateRevision: 5,
      stateUnchanged: true,
      statePresent: true
    });

    expect(normalizeStartupBundle({
      user,
      cloudKey: 'cloud-key',
      state: { balance: 10 },
      stateRevision: 5,
      stateUnchanged: true,
      statePresent: true
    })).toBeNull();
    expect(normalizeStartupBundle({
      user,
      cloudKey: 'cloud-key',
      state: null,
      stateRevision: 5,
      statePresent: true
    })).toBeNull();

    const guestUser = { ...user, role: 'guest' };
    expect(normalizeStartupBundle({
      user: guestUser,
      guestPortfolio: {
        snapshot: { updatedAt: 'invalid', tranches: [] },
        ledger: [],
        ledgerUpdatedAt: 100,
        revision: 0
      }
    })).toMatchObject({
      user: { role: 'guest' },
      guestPortfolio: {
        snapshot: { updatedAt: 0, tranches: [] },
        ledger: [],
        ledgerUpdatedAt: 100,
        revision: 0
      }
    });
    expect(normalizeStartupBundle({
      user: guestUser,
      guestPortfolio: {
        snapshot: { updatedAt: 100, tranches: [] },
        ledger: [],
        ledgerUpdatedAt: 100,
        revision: -1
      }
    })).toBeNull();
  });
});
