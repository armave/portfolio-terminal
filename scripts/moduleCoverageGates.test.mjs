import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { evaluateModuleCoverage } from './moduleCoverageGates.mjs';

const policy = JSON.parse(readFileSync(new URL('../docs/ci/module-coverage-gates.json', import.meta.url), 'utf8'));
const metrics = policy.metrics;

function createSummary() {
  const summary = {
    total: Object.fromEntries(metrics.map((metric) => [metric, { pct: 90 }]))
  };
  for (const [modulePath, gate] of Object.entries(policy.modules)) {
    summary['/home/runner/work/portfolio-terminal/portfolio-terminal/' + modulePath] =
      Object.fromEntries(metrics.map((metric) => [metric, { pct: gate.minimum[metric] }]));
  }
  return summary;
}

describe('per-module financial and store coverage gates', () => {
  it('accepts every configured module at its exact minimum', () => {
    const result = evaluateModuleCoverage(createSummary(), policy);
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.rows).toHaveLength(Object.keys(policy.modules).length);
  });

  it('fails when any individual module drops below one metric minimum', () => {
    const summary = createSummary();
    const workerPath = '/home/runner/work/portfolio-terminal/portfolio-terminal/worker.js';
    summary[workerPath].branches.pct = policy.modules['worker.js'].minimum.branches - 0.01;

    const result = evaluateModuleCoverage(summary, policy);
    expect(result.ok).toBe(false);
    expect(result.failures).toContain(
      'worker.js branches coverage ' +
      (policy.modules['worker.js'].minimum.branches - 0.01).toFixed(2) +
      '% is below its ' + policy.modules['worker.js'].minimum.branches.toFixed(2) + '% minimum.'
    );
  });

  it('fails closed when a configured module is missing from the coverage report', () => {
    const summary = createSummary();
    delete summary['/home/runner/work/portfolio-terminal/portfolio-terminal/state-store.js'];

    const result = evaluateModuleCoverage(summary, policy);
    expect(result.ok).toBe(false);
    expect(result.failures).toContain('Coverage report is missing configured module state-store.js.');
  });

  it('rejects ambiguous duplicate source entries rather than choosing one', () => {
    const summary = createSummary();
    summary['/another/checkout/portfolio-terminal/worker.js'] =
      summary['/home/runner/work/portfolio-terminal/portfolio-terminal/worker.js'];

    const result = evaluateModuleCoverage(summary, policy);
    expect(result.ok).toBe(false);
    expect(result.failures).toContain(
      'Coverage report contains ambiguous duplicate entries for worker.js.'
    );
  });

  it('normalizes Windows-style source paths', () => {
    const summary = createSummary();
    const windowsSummary = Object.fromEntries(
      Object.entries(summary).map(([path, entry]) => [
        path === 'total' ? path : path.replaceAll('/', String.fromCharCode(92)),
        entry
      ])
    );

    const result = evaluateModuleCoverage(windowsSummary, policy);
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
  });

  it('rejects missing or malformed policy baseline metadata', () => {
    const invalidPolicy = structuredClone(policy);
    delete invalidPolicy.baseline;

    const result = evaluateModuleCoverage(createSummary(), invalidPolicy);
    expect(result.ok).toBe(false);
    expect(result.failures).toContain('Module coverage policy is missing or has an unsupported schema.');
  });

  it('rejects nonnumeric percentages and invalid policy minima', () => {
    const summary = createSummary();
    summary['/home/runner/work/portfolio-terminal/portfolio-terminal/worker.js'].lines.pct = null;
    const result = evaluateModuleCoverage(summary, policy);
    expect(result.ok).toBe(false);
    expect(result.failures).toContain('Coverage report is missing a valid lines percentage for worker.js.');

    const invalidPolicy = structuredClone(policy);
    invalidPolicy.modules['worker.js'].minimum.branches = 101;
    const invalidResult = evaluateModuleCoverage(createSummary(), invalidPolicy);
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.failures).toContain(
      'Module coverage policy has an invalid branches baseline or minimum for worker.js.'
    );
  });

  it('keeps module gates aligned with the measured Vitest coverage source set and CI entry points', () => {
    const vitestConfig = readFileSync(new URL('../vitest.config.ts', import.meta.url), 'utf8');
    const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const localCi = readFileSync(new URL('./ci-local.mjs', import.meta.url), 'utf8');
    const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

    for (const modulePath of Object.keys(policy.modules)) {
      expect(vitestConfig).toContain("'" + modulePath + "'");
    }
    expect(packageJson.scripts['check:module-coverage']).toBe('node scripts/check-module-coverage.mjs');
    expect(workflow).toContain('name: Enforce per-module financial and store coverage floors');
    expect(workflow).toContain('run: npm run check:module-coverage');
    expect(localCi).toContain("npm('run', 'check:module-coverage')");
  });
});
