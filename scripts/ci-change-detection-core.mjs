const FILES_PER_PAGE = 100;
const MAX_PULL_REQUEST_FILES = 300;
const MAX_COMPARE_FILES = 300;
const REQUEST_TIMEOUT_MS = 15_000;

function requestOptions(token) {
  return {
    headers: {
      Authorization: \`Bearer \${token}\`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  };
}

function readFileNames(records, source) {
  if (!Array.isArray(records)) {
    throw new Error(\`GitHub returned an invalid \${source} file list.\`);
  }

  const names = records.map((record) => record?.filename);
  if (names.some((name) => typeof name !== 'string' || !name.trim())) {
    throw new Error(\`GitHub returned an invalid filename in the \${source} file list.\`);
  }
  if (new Set(names).size !== names.length) {
    throw new Error(\`GitHub returned duplicate filenames in the \${source} file list.\`);
  }
  return names;
}

async function pullRequestFiles({ event, repository, apiUrl, token, fetchImpl }) {
  const pullNumber = event.pull_request?.number;
  const expectedCount = event.pull_request?.changed_files;
  if (!Number.isInteger(pullNumber) || !Number.isInteger(expectedCount) ||
      expectedCount < 1 || expectedCount > MAX_PULL_REQUEST_FILES || !token) {
    throw new Error('Pull request change metadata is incomplete or exceeds the safe pagination limit.');
  }

  const result = [];
  for (let page = 1; page <= Math.ceil(MAX_PULL_REQUEST_FILES / FILES_PER_PAGE); page += 1) {
    const response = await fetchImpl(
      \`\${apiUrl}/repos/\${repository}/pulls/\${pullNumber}/files?per_page=\${FILES_PER_PAGE}&page=\${page}\`,
      requestOptions(token)
    );
    if (!response.ok) {
      throw new Error(\`GitHub changed-file API returned HTTP \${response.status}.\`);
    }

    const pageFiles = await response.json();
    const pageNames = readFileNames(pageFiles, 'pull request');
    result.push(...pageNames);
    if (pageFiles.length < FILES_PER_PAGE) break;
  }

  if (result.length !== expectedCount || new Set(result).size !== expectedCount) {
    throw new Error('The changed-file list was incomplete; full validation is required.');
  }
  return result;
}

async function pushComparisonFiles({ event, repository, apiUrl, token, fetchImpl }) {
  const before = event.before;
  const after = event.after;
  const pushedCommits = event.commits;
  if (typeof before !== 'string' || /^0+$/.test(before) ||
      typeof after !== 'string' || /^0+$/.test(after) ||
      !Array.isArray(pushedCommits) || pushedCommits.length === 0) {
    throw new Error('Push metadata is incomplete; full validation is required.');
  }

  const response = await fetchImpl(
    \`\${apiUrl}/repos/\${repository}/compare/\${before}...\${after}\`,
    requestOptions(token)
  );
  if (!response.ok) {
    throw new Error(\`GitHub commit comparison API returned HTTP \${response.status}.\`);
  }

  const comparison = await response.json();
  if (!Array.isArray(comparison.files) || !Number.isInteger(comparison.total_commits) ||
      comparison.total_commits !== pushedCommits.length ||
      comparison.files.length === 0 || comparison.files.length >= MAX_COMPARE_FILES) {
    throw new Error('The push comparison was incomplete or exceeded the compare API 300-file limit.');
  }

  return readFileNames(comparison.files, 'commit comparison');
}

/**
 * Resolve the complete changed-file set for a GitHub event.
 *
 * Any unavailable, incomplete, malformed, or unsupported event metadata
 * returns forceFullValidation=true. The caller must never interpret a partial
 * file list as permission to skip validation.
 */
export async function detectChangedFiles({
  eventName,
  event = {},
  repository,
  apiUrl = 'https://api.github.com',
  token,
  fetchImpl = fetch
}) {
  const normalizedApiUrl = apiUrl.replace(/\/$/, '');

  try {
    if (eventName === 'pull_request') {
      const files = await pullRequestFiles({
        event, repository, apiUrl: normalizedApiUrl, token, fetchImpl
      });
      return {
        files,
        forceFullValidation: false,
        reason: 'Complete pull request file list retrieved from GitHub'
      };
    }

    if (eventName === 'push') {
      const files = await pushComparisonFiles({
        event, repository, apiUrl: normalizedApiUrl, token, fetchImpl
      });
      return {
        files,
        forceFullValidation: false,
        reason: 'Complete changed-file list retrieved from the exact push before/after comparison'
      };
    }

    return {
      files: [],
      forceFullValidation: true,
      reason: 'Manual, scheduled, or unsupported event; run the complete validation suite'
    };
  } catch (error) {
    return {
      files: [],
      forceFullValidation: true,
      reason: error instanceof Error
        ? \`Change detection fallback: \${error.message}\`
        : 'Change detection fallback: incomplete change metadata'
    };
  }
}
