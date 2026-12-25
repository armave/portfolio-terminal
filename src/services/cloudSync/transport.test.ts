import { describe, expect, it, vi } from 'vitest';
import { createCloudSyncTransport } from './transport';
import type { CloudStateSyncRuntimeDependencies } from '../cloudWorkspaceSyncRuntime';

describe('cloud sync transport', () => {
  it('retains authenticated headers, endpoint construction and idempotent write identity', async () => {
    const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      calls.push({ input, init });
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { ETag: '"4"' }
      });
    };
    const dependencies = {
      workerProxyUrl: 'https://portfolio.example.test/base/',
      fetchImpl,
      requestTimeoutMs: 1_000,
      cloudWriteTimeoutMs: 1_500,
      now: () => 123
    } as unknown as CloudStateSyncRuntimeDependencies;
    const transport = createCloudSyncTransport(dependencies);

    expect(transport.apiUrl('/api/state')).toBe('https://portfolio.example.test/api/state');
    expect(transport.authHeaders('secret', '"3"')).toEqual({
      'Content-Type': 'application/json',
      'X-App-Auth': 'secret',
      Authorization: 'Bearer secret',
      'If-Match': '"3"'
    });
    expect(transport.now()).toBe(123);

    const response = await transport.pushCloudWrite(
      transport.apiUrl('/api/state'),
      { method: 'POST', headers: transport.authHeaders('secret', '"3"'), body: '{}' },
      () => true
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    const requestHeaders = new Headers(calls[0]?.init?.headers);
    expect(requestHeaders.get('If-Match')).toBe('"3"');
    expect(requestHeaders.get('Idempotency-Key')).toMatch(/^cloud:/);
    expect(await response.json()).toEqual({ success: true });
  });

  it('coerces malformed JSON error bodies to the HTTP status fallback', async () => {
    const fetchImpl = vi.fn(async () => new Response('not-json', { status: 502 }));
    const dependencies = {
      workerProxyUrl: 'https://portfolio.example.test',
      fetchImpl,
      requestTimeoutMs: 1_000
    } as unknown as CloudStateSyncRuntimeDependencies;
    const transport = createCloudSyncTransport(dependencies);
    const response = await transport.fetchWithTimeout(transport.apiUrl('/api/state'));
    await expect(transport.responseError(response)).resolves.toBe('HTTP 502');
  });

  it('stringifies a non-string provider error and keeps injected storage absence distinct', async () => {
    const dependencies = {
      workerProxyUrl: 'https://portfolio.example.test',
      fetchImpl: async () => new Response(JSON.stringify({ error: 17 }), { status: 502 }),
      storage: null
    } as unknown as CloudStateSyncRuntimeDependencies;
    const transport = createCloudSyncTransport(dependencies);

    expect(transport.getLocalStorage()).toBeNull();
    const response = await transport.fetchWithTimeout(transport.apiUrl('/api/state'));
    await expect(transport.responseError(response)).resolves.toBe('17');
  });

});
