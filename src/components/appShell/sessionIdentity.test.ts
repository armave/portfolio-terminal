import { describe, expect, it } from 'vitest';
import { getAppShellUserIdentity } from './sessionIdentity';

describe('app shell session identity', () => {
  it('produces a role-scoped identity and preserves anonymous state', () => {
    expect(getAppShellUserIdentity({ id: 'account-1', role: 'admin' })).toBe('admin:account-1');
    expect(getAppShellUserIdentity(null)).toBeNull();
  });
});
