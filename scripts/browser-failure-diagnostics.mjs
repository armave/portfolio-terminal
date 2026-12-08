import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function safePrefix(value) {
  return typeof value === 'string' && /^[a-z0-9-]{1,60}$/i.test(value)
    ? value
    : 'browser';
}

/**
 * Save bounded, synthetic-fixture browser diagnostics after a failed smoke run.
 * This helper is best-effort: capture errors must not replace the original test failure.
 */
export async function captureBrowserFailureDiagnostics({
  page,
  tracing,
  traceStarted = false,
  error,
  directory = 'artifacts/browser-diagnostics',
  prefix = 'browser'
}) {
  const base = safePrefix(prefix);
  const paths = {
    screenshot: join(directory, base + '-failure.png'),
    trace: join(directory, base + '-failure-trace.zip'),
    report: join(directory, base + '-failure.json')
  };
  const captureErrors = [];
  let screenshotSaved = false;
  let traceSaved = false;

  try {
    await mkdir(directory, { recursive: true });
  } catch (captureError) {
    return {
      screenshotSaved,
      traceSaved,
      reportSaved: false,
      captureErrors: [captureError instanceof Error ? captureError.message : 'Could not create diagnostics directory.']
    };
  }

  if (page && typeof page.screenshot === 'function') {
    try {
      await page.screenshot({
        path: paths.screenshot,
        fullPage: true,
        animations: 'disabled',
        timeout: 10_000
      });
      screenshotSaved = true;
    } catch (captureError) {
      captureErrors.push('Screenshot capture failed: ' +
        (captureError instanceof Error ? captureError.message : 'unknown error'));
    }
  } else {
    captureErrors.push('Screenshot unavailable because the browser page was not created.');
  }

  if (traceStarted && tracing && typeof tracing.stop === 'function') {
    try {
      await tracing.stop({ path: paths.trace });
      traceSaved = true;
    } catch (captureError) {
      captureErrors.push('Playwright trace capture failed: ' +
        (captureError instanceof Error ? captureError.message : 'unknown error'));
    }
  } else {
    captureErrors.push('Playwright trace unavailable because tracing did not start.');
  }

  const report = {
    schemaVersion: 1,
    fixture: 'synthetic browser smoke data; no live broker session is used',
    error: {
      name: error instanceof Error ? String(error.name).slice(0, 100) : 'Error',
      message: (error instanceof Error ? error.message : String(error ?? 'Unknown browser smoke failure'))
        .replace(/[\r\n]+/g, ' ')
        .slice(0, 4_000)
    },
    artifacts: {
      screenshot: screenshotSaved ? paths.screenshot : null,
      trace: traceSaved ? paths.trace : null
    },
    captureErrors
  };

  let reportSaved = false;
  try {
    await writeFile(paths.report, JSON.stringify(report, null, 2) + '\n', 'utf8');
    reportSaved = true;
  } catch (captureError) {
    captureErrors.push('Failure report could not be written: ' +
      (captureError instanceof Error ? captureError.message : 'unknown error'));
  }

  return { screenshotSaved, traceSaved, reportSaved, captureErrors };
}
