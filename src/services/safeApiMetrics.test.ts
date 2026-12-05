import { describe, expect, it } from 'vitest';
import { createSafeApiMetricEntry } from './safeApiMetrics';

describe('safe browser API metrics', () => {
  it('keeps only allowlisted non-identifying provider and timing fields', () => {
    const entry = createSafeApiMetricEntry('provider_request', {
      provider: 'yahoo',
      operation: 'quote_batch',
      durationMs: 18.6,
      success: true,
      count: 5,
      symbol: 'AAPL',
      symbols: ['AAPL', 'MSFT'],
      ticker: 'AAPL',
      price: 123.45,
      amount: 10_000,
      accountId: 'account-secret',
      url: 'https://provider.example/private?token=secret',
      token: 'secret'
    });

    expect(entry).toEqual({
      type: 'api_metric',
      metric: 'provider_request',
      provider: 'yahoo',
      operation: 'quote_batch',
      durationMs: 19,
      success: true
    });
    expect(JSON.stringify(entry)).not.toMatch(/AAPL|MSFT|123\.45|10_000|account-secret|provider\.example|secret/);
  });

  it('omits ticker identity from stale fallback and cache metrics', () => {
    expect(createSafeApiMetricEntry('stale_fallback', {
      provider: 'yahoo',
      operation: 'quote_batch',
      symbol: 'GOOGL',
      lastKnownPrice: 175.25
    })).toEqual({
      type: 'api_metric',
      metric: 'stale_fallback',
      provider: 'yahoo',
      operation: 'quote_batch'
    });

    expect(createSafeApiMetricEntry('cache_hit', {
      cache: 'freedom_cashflows',
      accountId: 'account-secret'
    })).toEqual({
      type: 'api_metric',
      metric: 'cache_hit',
      cache: 'freedom_cashflows'
    });
  });

  it('drops unrecognized metric and field values and bounds duration', () => {
    expect(createSafeApiMetricEntry('private_metric', {
      provider: 'private-provider',
      operation: 'AAPL',
      symbol: 'AAPL',
      durationMs: 90_000,
      success: true
    })).toEqual({
      type: 'api_metric',
      metric: 'unknown'
    });

    expect(createSafeApiMetricEntry('provider_failure', {
      provider: 'yahoo',
      operation: 'deep_data',
      durationMs: 90_000,
      success: false,
      error: 'request failed for AAPL'
    })).toEqual({
      type: 'api_metric',
      metric: 'provider_failure',
      provider: 'yahoo',
      operation: 'deep_data',
      durationMs: 60_000,
      success: false
    });
  });
});
