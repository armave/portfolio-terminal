import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const cliPath = fileURLToPath(new URL('./releaseAcceptanceCli.mjs', import.meta.url));
const candidateSha = 'a'.repeat(40);
const gateIds = ['live-broker', 'live-market-depth', 'production-csp', 'account-switch', 'account-deletion'];

function createManifest() {
  const date = new Date().toISOString().slice(0, 10);
  return {
    schemaVersion: 1,
    candidateSha,
    environment: 'production',
    gates: gateIds.map(id => ({
      id,
      status: 'PASS',
      date,
      environment: 'production verification',
      evidence: 'https://example.com/evidence/' + id
    }))
  };
}

function runCli({ body = '', manifestFile = null } = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'release-acceptance-cli-'));
  const summaryPath = path.join(directory, 'summary.md');
  try {
    if (manifestFile) writeFileSync(manifestFile, JSON.stringify(createManifest()));
    const args = manifestFile ? [cliPath, manifestFile] : [cliPath];
    const result = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: {
        ...process.env,
        RELEASE_CANDIDATE_SHA: candidateSha,
        RELEASE_ACCEPTANCE_EVIDENCE_FILE: '',
        RELEASE_ACCEPTANCE_PR_BODY: body,
        GITHUB_STEP_SUMMARY: summaryPath
      }
    });
    return {
      ...result,
      summary: readFileSync(summaryPath, 'utf8')
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('production release acceptance CLI', () => {
  it('validates a PR-description manifest and publishes a passing summary', () => {
    const body = 'Release notes\n\n\x60\x60\x60release-acceptance\n' +
      JSON.stringify(createManifest(), null, 2) +
      '\n\x60\x60\x60';
    const result = runCli({ body });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('complete and current');
    expect(result.summary).toContain('| Result | PASS |');
    expect(result.summary).toContain(candidateSha);
  });

  it('fails closed and publishes a blocked summary when the PR block is missing', () => {
    const result = runCli({ body: 'No release evidence attached.' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Add exactly one release-acceptance JSON block');
    expect(result.summary).toContain('| Result | BLOCKED |');
  });

  it('preserves local manifest-file validation for manual diagnostics', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'release-acceptance-manifest-'));
    const manifestPath = path.join(directory, 'manifest.json');
    try {
      writeFileSync(manifestPath, JSON.stringify(createManifest()));
      const result = runCli({ manifestFile: manifestPath });
      expect(result.status).toBe(0);
      expect(result.summary).toContain('local manifest file');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
