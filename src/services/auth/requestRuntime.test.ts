import { describe, expect, it, vi } from 'vitest';
import { createAuthCacheRuntime } from './cache';
import { createAuthRequestRuntime } from './requestRuntime';

describe('auth request runtime', () => {
  it('deduplicates concurrent authenticated reads and removes the settled entry', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 })) as unknown as typeof fetch;
    const cache = createAuthCacheRuntime(() => 100);
    const { authRequest } = createAuthRequestRuntime('https://portfolio.example.test', fetchImpl, cache.state);

    const first = authRequest<{ status: string }>('/api/auth/users', { token: 'account-a' });
    const second = authRequest<{ status: string }>('/api/auth/users', { token: 'account-a' });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { status: 'ok' },
      { status: 'ok' }
    ]);

    await authRequest('/api/auth/users', { token: 'account-a' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps authenticated writes independent and forwards the JSON body without caching', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ success: true }), { status: 200 })
    );
    const cache = createAuthCacheRuntime(() => 100);
    const { authRequest } = createAuthRequestRuntime(
      'https://portfolio.example.test',
      fetchImpl as unknown as typeof fetch,
      cache.state
    );
    const options = {
      method: 'POST' as const,
      token: 'account-a',
      body: { action: 'update', id: 'user-1' }
    };

    await Promise.all([
      authRequest('/api/auth/users', options),
      authRequest('/api/auth/users', options)
    ]);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const requestInit = fetchImpl.mock.calls[0]?.[1] as RequestInit;
    const headers = new Headers(requestInit.headers);
    expect(requestInit.method).toBe('POST');
    expect(requestInit.cache).toBe('no-store');
    expect(headers.get('Authorization')).toBe('Bearer account-a');
    expect(headers.get('X-App-Auth')).toBe('account-a');
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(requestInit.body))).toEqual(options.body);
    expect(cache.state.authReadRequests.size).toBe(0);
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
