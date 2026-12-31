import { describe, expect, it } from 'vitest';
import { getFreedomStreamLoginBlock } from './freedomStreamRetryPolicy';

describe('TradeNet stream login retry policy', () => {
  it('pauses an explicit provider login lockout for the response Retry-After interval', () => {
    const result = getFreedomStreamLoginBlock({
      status: 423,
      message: 'TradeNet login is blocked.',
      headers: new Headers({ 'Retry-After': '32400' })
    }, 1_800_000_000_000);
    expect(result).toEqual({
      retryAfterMs: 9 * 60 * 60 * 1000,
      message: expect.stringContaining('Backup REST refreshes continue')
    });
  });

  it('supports an HTTP-date Retry-After value', () => {
    const now = Date.parse('2026-12-07T12:00:00Z');
    const result = getFreedomStreamLoginBlock({
      status: 423,
      message: 'TradeNet login is blocked.',
      headers: new Headers({ 'Retry-After': 'Mon, 07 Dec 2026 21:00:00 GMT' })
    }, now);
    expect(result?.retryAfterMs).toBe(9 * 60 * 60 * 1000);
  });

  it('does not invent a retry countdown when TradeNet supplies no usable Retry-After value', () => {
    expect(getFreedomStreamLoginBlock({
      status: 423,
      message: 'TradeNet login is blocked.'
    })).toEqual({
      retryAfterMs: null,
      message: expect.stringContaining('TradeNet did not provide a retry time')
    });

    expect(getFreedomStreamLoginBlock({
      status: 429,
      message: 'TradeNet login is rate limited.',
      headers: new Headers({ 'Retry-After': 'not-a-date' })
    })?.retryAfterMs).toBeNull();
  });

  it('keeps provider-authorized immediate retries out of a zero-delay timer loop', () => {
    expect(getFreedomStreamLoginBlock({
      status: 423,
      message: 'TradeNet login is blocked.',
      headers: new Headers({ 'Retry-After': '0' })
    })?.retryAfterMs).toBe(1_000);

    expect(getFreedomStreamLoginBlock({
      status: 423,
      message: 'TradeNet login is blocked.',
      headers: new Headers({ 'Retry-After': 'Mon, 07 Dec 2026 11:59:00 GMT' })
    }, Date.parse('2026-12-07T12:00:00Z'))?.retryAfterMs).toBe(1_000);
  });

  it('does not turn unrepresentable provider durations into an overflowing timer', () => {
    expect(getFreedomStreamLoginBlock({
      status: 423,
      message: 'TradeNet login is blocked.',
      headers: new Headers({ 'Retry-After': '1e308' })
    })?.retryAfterMs).toBeNull();
  });

  it('classifies provider rate limits but not unrelated 429 ticket-capacity responses', () => {
    expect(getFreedomStreamLoginBlock({
      status: 429,
      message: 'TradeNet login is rate limited.',
      headers: new Headers({ 'Retry-After': '90' })
    })?.retryAfterMs).toBe(90_000);

    expect(getFreedomStreamLoginBlock({
      status: 429,
      message: 'The maximum number of live Market Depth sessions is already open.',
      headers: new Headers({ 'Retry-After': '90' })
    })).toBeNull();
  });

  it('pauses only the explicit TradeNet Cloudflare edge-denial contract', () => {
    const edgeDenied = getFreedomStreamLoginBlock({
      status: 403,
      code: 'access_forbidden',
      diagnostics: { phase: 'login_edge_denied_cooldown' },
      message: 'TradeNet access is forbidden.'
    });
    expect(edgeDenied).toEqual({
      retryAfterMs: null,
      message: expect.stringContaining('not evidence of an incorrect password')
    });
    expect(edgeDenied?.message).toContain('Signed REST refreshes continue');

    expect(getFreedomStreamLoginBlock({
      status: 403,
      code: 'access_forbidden',
      diagnostics: { phase: 'login_http_response' },
      message: 'TradeNet access is forbidden.'
    })).toBeNull();
    expect(getFreedomStreamLoginBlock({
      status: 403,
      code: 'access_forbidden',
      message: 'Guest accounts have read-only access.'
    })).toBeNull();
  });

  it('leaves application authentication failures outside the broker retry policy', () => {
    expect(getFreedomStreamLoginBlock({
      status: 401,
      message: 'Unauthorized gateway access.'
    })).toBeNull();
    expect(getFreedomStreamLoginBlock({
      status: 403,
      message: 'Guest accounts have read-only access.'
    })).toBeNull();
  });
});
