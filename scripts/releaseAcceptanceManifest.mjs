const RELEASE_ACCEPTANCE_FENCE = /\x60\x60\x60release-acceptance[ \t]*\r?\n([\s\S]*?)\r?\n\x60\x60\x60/gi;

export function parseReleaseAcceptanceManifestFromBody(body) {
  if (typeof body !== 'string') {
    throw new Error('Production release acceptance JSON block is missing from the pull request description.');
  }
  if (body.length > 65_536) {
    throw new Error('The release-acceptance pull request description exceeds the supported size.');
  }
  const blocks = [...body.matchAll(RELEASE_ACCEPTANCE_FENCE)];
  if (blocks.length === 0) {
    throw new Error('Add exactly one release-acceptance JSON block to the pull request description.');
  }
  if (blocks.length !== 1) {
    throw new Error('The pull request description must contain exactly one release-acceptance JSON block.');
  }
  try {
    return JSON.parse(blocks[0][1]);
  } catch {
    throw new Error('The release-acceptance block is not valid JSON.');
  }
}
