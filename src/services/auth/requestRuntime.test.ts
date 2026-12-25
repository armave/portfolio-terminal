import { describe, expect, it, vi } from 'vitest';
import { createAuthCacheRuntime } from './cache';
import { createAuthRequestRuntime } from './requestRuntime';

describe('auth request runtime', () => {
  it('deduplicates concurrent authenticated reads and removes the settled entry', async () => {
    const pending = { resolve: (_response: Response): void => undefined };
    const fetchImpl = vi.fn(() => new Promise<Response>((resolve) => {
      pending.resolve = resolve;
    })) as unknown as typeof fetch;
    const cache = createAuthCacheRuntime(() => 100);
    const { authRequest } = createAuthRequestRuntime('https://portfolio.example.test', fetchImpl, cache.state);

    const first = authRequest<{ status: string }>('/api/auth/users', { token: 'account-a' });
    const second = authRequest<{ status: string }>('/api/auth/users', { token: 'account-a' });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    pending.resolve(new Response(JSON.stringify({ status: 'ok' }), { status: 200 }));
    await expect(Promise.all([first, second])).resolves.toEqual([
      { status: 'ok' },
      { status: 'ok' }
    ]);

    await authRequest('/api/auth/users', { token: 'account-a' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps read deduplication isolated by the session token', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 })) as unknown as typeof fetch;
    const cache = createAuthCacheRuntime(() => 100);
    const { authRequest } = createAuthRequestRuntime('https://portfolio.example.test', fetchImpl, cache.state);

    await Promise.all([
      authRequest('/api/auth/status', { token: 'account-a' }),
      authRequest('/api/auth/status', { token: 'account-b' })
    ]);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
