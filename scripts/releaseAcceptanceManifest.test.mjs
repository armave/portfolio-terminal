import { describe, expect, it } from 'vitest';
import { parseReleaseAcceptanceManifestFromBody } from './releaseAcceptanceManifest.mjs';

const manifest = {
  schemaVersion: 1,
  candidateSha: 'a'.repeat(40),
  environment: 'production',
  gates: []
};

describe('production release acceptance PR description', () => {
  it('extracts the single fenced JSON manifest', () => {
    const body = 'Release notes\n\n\x60\x60\x60release-acceptance\n' +
      JSON.stringify(manifest, null, 2) +
      '\n\x60\x60\x60\n';
    expect(parseReleaseAcceptanceManifestFromBody(body)).toEqual(manifest);
  });

  it('rejects a missing or duplicate manifest block', () => {
    expect(() => parseReleaseAcceptanceManifestFromBody('No evidence attached.'))
      .toThrow('Add exactly one');
    const block = '\x60\x60\x60release-acceptance\n{}\n\x60\x60\x60';
    expect(() => parseReleaseAcceptanceManifestFromBody(block + '\n' + block))
      .toThrow('exactly one');
  });

  it('rejects oversized pull request descriptions before parsing', () => {
    expect(() => parseReleaseAcceptanceManifestFromBody('x'.repeat(65_537)))
      .toThrow('exceeds the supported size');
  });

  it('rejects malformed JSON without exposing the submitted body', () => {
    expect(() => parseReleaseAcceptanceManifestFromBody('\x60\x60\x60release-acceptance\n{bad}\n\x60\x60\x60'))
      .toThrow('not valid JSON');
  });
});
