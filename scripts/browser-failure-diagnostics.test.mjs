import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureBrowserFailureDiagnostics } from './browser-failure-diagnostics.mjs';

describe('browser failure diagnostics', () => {
  it('captures a screenshot, Playwright trace and synthetic-fixture metadata', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'portfolio-browser-diagnostics-'));
    const traceCalls = [];
    try {
      const page = {
        screenshot: async ({ path }) => writeFile(path, 'synthetic screenshot')
      };
      const tracing = {
        stop: async ({ path }) => {
          traceCalls.push(path);
          await writeFile(path, 'synthetic trace');
        }
      };

      const result = await captureBrowserFailureDiagnostics({
        page,
        tracing,
        traceStarted: true,
        error: new Error('Synthetic layout assertion failed.'),
        directory,
        prefix: 'operations-browser'
      });
      const report = JSON.parse(await readFile(join(directory, 'operations-browser-failure.json'), 'utf8'));

      expect(result).toEqual({
        screenshotSaved: true,
        traceSaved: true,
        reportSaved: true,
        captureErrors: []
      });
      expect(traceCalls).toHaveLength(1);
      expect(report.fixture).toContain('synthetic browser smoke data');
      expect(report.error.message).toBe('Synthetic layout assertion failed.');
      expect(report.artifacts.screenshot).toContain('operations-browser-failure.png');
      expect(report.artifacts.trace).toContain('operations-browser-failure-trace.zip');
      expect(report).not.toHaveProperty('stack');
      expect(report).not.toHaveProperty('tokens');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('writes a useful report when the preview fails before a browser page exists', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'portfolio-browser-diagnostics-'));
    try {
      const result = await captureBrowserFailureDiagnostics({
        error: new Error('Vite preview never became ready.'),
        directory,
        prefix: 'production-browser'
      });
      const report = JSON.parse(await readFile(join(directory, 'production-browser-failure.json'), 'utf8'));

      expect(result.reportSaved).toBe(true);
      expect(result.screenshotSaved).toBe(false);
      expect(result.traceSaved).toBe(false);
      expect(report.error.message).toBe('Vite preview never became ready.');
      expect(report.captureErrors).toContain('Screenshot unavailable because the browser page was not created.');
      expect(report.captureErrors).toContain('Playwright trace unavailable because tracing did not start.');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not replace the original smoke failure when screenshot or trace capture fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'portfolio-browser-diagnostics-'));
    try {
      const result = await captureBrowserFailureDiagnostics({
        page: { screenshot: async () => { throw new Error('screenshot unavailable'); } },
        tracing: { stop: async () => { throw new Error('trace unavailable'); } },
        traceStarted: true,
        error: new Error('Original browser assertion failed.'),
        directory,
        prefix: '../../unsafe prefix'
      });
      const report = JSON.parse(await readFile(join(directory, 'browser-failure.json'), 'utf8'));

      expect(result.reportSaved).toBe(true);
      expect(result.screenshotSaved).toBe(false);
      expect(result.traceSaved).toBe(false);
      expect(report.error.message).toBe('Original browser assertion failed.');
      expect(report.captureErrors.join(' ')).toContain('screenshot unavailable');
      expect(report.captureErrors.join(' ')).toContain('trace unavailable');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
