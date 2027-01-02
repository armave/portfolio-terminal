import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DIST = path.join(ROOT, 'dist');
const DEFAULT_ALLOWLIST = path.join(ROOT, 'scripts', 'browser-artifact-security-allowlist.json');
const APP_ORIGIN = 'https://portfolio-navigator.invalid';
const APP_PATH = '/portfolio-terminal/';
const EXTENSIONS = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.webmanifest']);
const HEADER_ONLY = new Set(['frame-ancestors', 'sandbox', 'report-uri', 'report-to']);
const CSP_EXPECTED = {
  'default-src': ["'self'"], 'script-src': ["'self'"],
  'style-src': ["'self'", "'unsafe-inline'"], 'img-src': ["'self'", 'data:'],
  'font-src': ["'self'", 'data:'], 'worker-src': ["'self'"],
  'frame-src': ["'none'"], 'media-src': ["'none'"],
  'manifest-src': ["'self'"], 'object-src': ["'none'"],
  'base-uri': ["'self'"], 'form-action': ["'self'"]
};
const CSP_DIRECTIVES = new Set([...Object.keys(CSP_EXPECTED), 'connect-src', 'upgrade-insecure-requests']);
const BROAD_CSP = new Set(['*', 'http:', 'https:', 'ws:', 'wss:', 'blob:', "'unsafe-eval'"]);
const DYNAMIC_SINKS = [
  ['window-open', /\b(?:window|globalThis|self)\.open\s*\(/g],
  ['location-assign', /\b(?:window\.)?location\.assign\s*\(/g],
  ['location-replace', /\b(?:window\.)?location\.replace\s*\(/g],
  ['location-object-assignment', /\b(?:window\.)?location\s*=\s*(?!=)/g],
  ['history-state-mutation', /\b(?:window\.)?history\.(?:pushState|replaceState)\s*\(/g],
  ['anchor-href-assignment', /\b[A-Za-z_$][\w$]*\.href\s*=(?!=)/g],
  ['resource-src-assignment', /\b[A-Za-z_$][\w$]*\.src\s*=(?!=)/g],
  ['document-create-anchor', /\bdocument\.createElement\s*\(\s*(['"])a\1\s*\)/gi],
  ['embedded-context-create', /\bdocument\.createElement\s*\(\s*(['"])(?:iframe|frame|object|embed)\1\s*\)/gi],
  ['active-resource-create', /\bdocument\.createElement\s*\(\s*(['"])(?:script|link|img|image|video|audio|source|track)\1\s*\)/gi],
  ['set-attribute-destination', /\.setAttribute\s*\(\s*(['"])(?:href|src|srcdoc|action|formaction)\1/gi],
  ['worker-constructor', /\bnew\s+(?:SharedWorker|Worker)\s*\(/g],
  ['websocket-constructor', /\bnew\s+WebSocket\s*\(/g],
  ['service-worker-register', /\bserviceWorker\.register\s*\(/g],
  ['object-url-create', /\bURL\.createObjectURL\s*\(/g]
];

function fail(message) {
  throw new Error(message);
}

function relativePath(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function parseAttributes(tag) {
  const attrs = new Map();
  const body = tag.replace(/^<[\w:-]+|\/?\s*>$/g, '');
  const pattern = /([:\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let match;
  while ((match = pattern.exec(body))) {
    attrs.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

export function loadBrowserArtifactAllowlist(input = DEFAULT_ALLOWLIST) {
  const data = typeof input === 'string' ? JSON.parse(readFileSync(input, 'utf8')) : input;
  if (!data || data.schemaVersion !== 1 || data.applicationBasePath !== APP_PATH ||
      !Array.isArray(data.origins) || !Array.isArray(data.dynamicSinks)) {
    fail('Browser artifact allowlist must use schemaVersion 1 and declare the application base path, origins and dynamic sinks.');
  }
  const origins = new Map();
  for (const entry of data.origins) {
    if (!entry || typeof entry.origin !== 'string' || typeof entry.reason !== 'string' ||
        !entry.reason.trim() || !Array.isArray(entry.uses) || entry.uses.length === 0) {
      fail('Every browser origin allowlist entry requires an origin, reason and non-empty uses array.');
    }
    let url;
    try { url = new URL(entry.origin); } catch { fail('Invalid browser origin in allowlist.'); }
    if (!['https:', 'wss:'].includes(url.protocol) || url.origin !== entry.origin ||
        url.pathname !== '/' || url.search || url.hash || url.username || url.password ||
        origins.has(entry.origin)) {
      fail('Browser origin entries must be unique canonical HTTPS/WSS origins.');
    }
    if (entry.uses.some((use) => !['connect', 'preconnect', 'navigation', 'source-reference', 'javascript-literal'].includes(use))) {
      fail('Browser origin allowlist contains an unsupported use.');
    }
    origins.set(entry.origin, { ...entry, uses: new Set(entry.uses) });
  }
  const dynamicSinks = new Map();
  for (const entry of data.dynamicSinks) {
    if (!entry || typeof entry.kind !== 'string' || typeof entry.reason !== 'string' || !entry.reason.trim()) {
      fail('Every approved dynamic browser sink must include a category and a non-empty review reason.');
    }
    if (!DYNAMIC_SINKS.some(([kind]) => kind === entry.kind)) fail('Unknown approved dynamic browser sink kind: ' + entry.kind);
    if (dynamicSinks.has(entry.kind)) fail('Duplicate dynamic sink allowlist entry: ' + entry.kind);
    dynamicSinks.set(entry.kind, entry.reason.trim());
  }
  return { applicationBasePath: APP_PATH, origins, dynamicSinks };
}

function collectArtifactFiles(directory, violations) {
  const root = path.resolve(directory);
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) fail('Production artifact root must be a real directory.');
  const files = [];
  let totalBytes = 0;
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(current, entry.name);
      const info = lstatSync(fullPath);
      if (info.isSymbolicLink()) {
        violations.push(relativePath(root, fullPath) + ': symbolic links are not permitted in the production artifact.');
      } else if (info.isDirectory()) {
        visit(fullPath);
      } else if (info.isFile() && EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        files.push({ fullPath, path: relativePath(root, fullPath), size: info.size });
        totalBytes += info.size;
        if (files.length > 2_000 || totalBytes > 100 * 1024 * 1024) fail('Production artifact exceeds the audit file or byte budget.');
      }
    }
  };
  visit(root);
  return { root, files: files.sort((a, b) => a.path.localeCompare(b.path)) };
}

function addOriginUsage(usage, origin, file, context) {
  const item = usage.get(origin) || { origin, files: new Set(), contexts: new Set() };
  item.files.add(file);
  item.contexts.add(context);
  usage.set(origin, item);
}

function checkStaticUrl(raw, context, allowlist, violations, originUsage) {
  const value = String(raw ?? '').trim();
  let hasControlCharacter = false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      hasControlCharacter = true;
      break;
    }
  }
  if (hasControlCharacter || value.startsWith('//') ||
      /^(?:javascript|vbscript|file):/i.test(value)) {
    violations.push(context.file + ': unsafe or protocol-relative URL in ' + context.attribute + '.');
    return;
  }
  if (/^(?:mailto|tel):/i.test(value)) {
    if (context.requiredUse !== 'navigation') violations.push(context.file + ': mailto/tel URL is navigation-only.');
    return;
  }
  if (/^data:/i.test(value)) {
    const image = context.kind === 'image' && /^data:image\/(?:png|gif|jpe?g|webp|avif|svg\+xml);/i.test(value);
    const font = context.kind === 'font' && /^data:font\//i.test(value);
    if (!image && !font) violations.push(context.file + ': data URL is not allowed in ' + context.attribute + '.');
    return;
  }
  if (/^blob:/i.test(value)) {
    violations.push(context.file + ': static blob URL is not permitted in ' + context.attribute + '.');
    return;
  }
  let url;
  try { url = new URL(value, context.baseUrl); } catch {
    violations.push(context.file + ': malformed URL in ' + context.attribute + '.');
    return;
  }
  if (url.username || url.password) {
    violations.push(context.file + ': URL credentials are not permitted in ' + context.attribute + '.');
    return;
  }
  if (url.origin === APP_ORIGIN) {
    if (!url.pathname.startsWith(APP_PATH)) violations.push(context.file + ': same-origin URL escapes application base path in ' + context.attribute + '.');
    return;
  }
  if (!['https:', 'wss:'].includes(url.protocol)) {
    const namespacePath = url.hostname.toLowerCase() === 'www.w3.org' ? ' (path ' + url.pathname + ')' : '';
    violations.push(`${context.file}: unsupported external URL scheme ${url.protocol} for origin ${url.origin}${namespacePath} in ${context.attribute}.`);
    return;
  }
  const entry = allowlist.origins.get(url.origin);
  if (!entry) {
    violations.push(context.file + ': unreviewed external origin ' + url.origin + ' in ' + context.attribute + '.');
    return;
  }
  if (context.requiredUse && !entry.uses.has(context.requiredUse)) {
    violations.push(context.file + ': origin ' + url.origin + ' is not approved for ' + context.requiredUse + ' use in ' + context.attribute + '.');
    return;
  }
  addOriginUsage(originUsage, url.origin, context.file, context.attribute);
}

function auditCsp(html, allowlist, violations) {
  const metas = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => parseAttributes(m[0]))
    .filter((attrs) => (attrs.get('http-equiv') || '').toLowerCase() === 'content-security-policy');
  if (metas.length !== 1) {
    violations.push('index.html: expected exactly one enforcing CSP meta element; found ' + metas.length + '.');
    return [];
  }
  const directives = new Map();
  for (const section of (metas[0].get('content') || '').split(';')) {
    const tokens = section.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const name = tokens.shift().toLowerCase();
    if (!CSP_DIRECTIVES.has(name)) violations.push('index.html: unreviewed CSP directive ' + name + '.');
    if (directives.has(name)) violations.push('index.html: duplicate CSP directive ' + name + '.');
    if (HEADER_ONLY.has(name)) violations.push("index.html: CSP meta cannot enforce response-header-only '" + name + "'.");
    if (tokens.some((token) => BROAD_CSP.has(token.toLowerCase()))) {
      violations.push("index.html: CSP directive '" + name + "' contains an unrestricted or executable source.");
    }
    if (tokens.includes('data:') && !['img-src', 'font-src'].includes(name)) {
      violations.push('index.html: data: is not permitted in CSP directive ' + name + '.');
    }
    directives.set(name, tokens);
  }
  for (const [name, expected] of Object.entries(CSP_EXPECTED)) {
    const actual = directives.get(name);
    if (!actual || [...actual].sort().join(' ') !== [...expected].sort().join(' ')) {
      violations.push('index.html: CSP ' + name + ' must remain exactly ' + expected.join(' ') + '.');
    }
  }
  const expectedConnect = ["'self'", ...[...allowlist.origins.values()]
    .filter((entry) => entry.uses.has('connect')).map((entry) => entry.origin).sort()];
  const actualConnect = directives.get('connect-src');
  if (!actualConnect || [...actualConnect].sort().join(' ') !== [...expectedConnect].sort().join(' ')) {
    violations.push('index.html: connect-src must contain only self and reviewed connection origins.');
  }
  if (!directives.has('upgrade-insecure-requests') || directives.get('upgrade-insecure-requests').length !== 0) {
    violations.push('index.html: CSP must retain the empty upgrade-insecure-requests directive.');
  }
  return [...directives.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function scanCss(file, css, baseUrl, allowlist, violations, originUsage) {
  const patterns = [
    ['css-import', /@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s;)]+))\s*\)?/gi],
    ['css-url', /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)]*?))\s*\)/gi]
  ];
  for (const [attribute, pattern] of patterns) {
    for (const match of css.matchAll(pattern)) {
      const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (value) checkStaticUrl(value, { file, attribute, kind: /^data:font\//i.test(value) ? 'font' : 'image', requiredUse: 'resource', baseUrl }, allowlist, violations, originUsage);
    }
  }
}

function scanHtml(file, html, allowlist, violations, originUsage) {
  const dir = path.posix.dirname(file);
  const baseUrl = new URL(dir === '.' ? APP_PATH : APP_PATH + dir + '/', APP_ORIGIN);
  for (const match of html.matchAll(/<([a-z][\w:-]*)\b[^>]*>/gi)) {
    const tag = match[1].toLowerCase();
    const attrs = parseAttributes(match[0]);
    if (tag === 'base') violations.push(file + ': base elements are not permitted.');
    if (['iframe', 'frame', 'object', 'embed'].includes(tag)) violations.push(file + ': embedded browsing/object element is not permitted.');
    if (attrs.has('srcdoc')) violations.push(file + ': srcdoc is not permitted.');
    for (const name of attrs.keys()) if (/^on[a-z]+$/i.test(name)) violations.push(file + ': inline event handler ' + name + ' is not permitted.');
    if (tag === 'meta' && (attrs.get('http-equiv') || '').toLowerCase() === 'refresh') violations.push(file + ': meta refresh navigation is not permitted.');
    if (tag === 'script' && !attrs.has('src')) violations.push(file + ': inline script is not permitted.');
    if (tag === 'a' && (attrs.get('target') || '').toLowerCase() === '_blank') {
      const rel = new Set((attrs.get('rel') || '').toLowerCase().split(/\s+/));
      if (!rel.has('noopener') || !rel.has('noreferrer')) violations.push(file + ': target=_blank requires rel=noopener noreferrer.');
    }
    const destinations = [
      ['href', tag === 'a' ? 'navigation' : 'resource'], ['src', 'resource'], ['poster', 'resource'],
      ['action', 'resource'], ['formaction', 'resource'], ['data', 'resource'],
      ['background', 'resource'], ['xlink:href', 'resource']
    ];
    for (const [attribute, defaultUse] of destinations) {
      if (!attrs.has(attribute)) continue;
      const preconnect = tag === 'link' && attribute === 'href' &&
        (attrs.get('rel') || '').toLowerCase().split(/\s+/).includes('preconnect');
      const requiredUse = preconnect ? 'preconnect' : defaultUse;
      const kind = ['img', 'image'].includes(tag) || attribute === 'poster' ? 'image' : 'resource';
      checkStaticUrl(attrs.get(attribute), { file, attribute, kind, requiredUse, baseUrl }, allowlist, violations, originUsage);
    }
    if (attrs.has('srcset')) for (const candidate of attrs.get('srcset').split(',')) {
      const value = candidate.trim().split(/\s+/)[0];
      if (value) checkStaticUrl(value, { file, attribute: 'srcset', kind: 'image', requiredUse: 'resource', baseUrl }, allowlist, violations, originUsage);
    }
    if (attrs.has('ping')) for (const value of attrs.get('ping').split(/\s+/)) {
      checkStaticUrl(value, { file, attribute: 'ping', kind: 'resource', requiredUse: 'resource', baseUrl }, allowlist, violations, originUsage);
    }
    if (attrs.has('style')) scanCss(file, attrs.get('style'), baseUrl, allowlist, violations, originUsage);
    if (tag === 'meta' && attrs.has('content')) {
      const key = (attrs.get('property') || attrs.get('name') || '').toLowerCase();
      if (['og:url', 'og:image', 'og:image:url', 'twitter:image'].includes(key)) {
        const navigation = key === 'og:url';
        checkStaticUrl(attrs.get('content'), {
          file,
          attribute: 'meta-content',
          kind: navigation ? 'navigation' : 'image',
          requiredUse: navigation ? 'navigation' : 'resource',
          baseUrl
        }, allowlist, violations, originUsage);
      }
    }
  }
  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    scanCss(file, match[1], baseUrl, allowlist, violations, originUsage);
  }
}

function* javascriptStringLiterals(contents) {
  let index = 0;
  while (index < contents.length) {
    const current = contents[index];
    const next = contents[index + 1];

    if (current === '/' && next === '/') {
      index += 2;
      while (index < contents.length && contents[index] !== '\n' && contents[index] !== '\r') index += 1;
      continue;
    }
    if (current === '/' && next === '*') {
      index += 2;
      while (index < contents.length && !(contents[index] === '*' && contents[index + 1] === '/')) index += 1;
      index = Math.min(contents.length, index + 2);
      continue;
    }
    if (current !== "'" && current !== '"' && current !== String.fromCharCode(96)) {
      index += 1;
      continue;
    }

    const quote = current;
    index += 1;
    let value = '';
    while (index < contents.length) {
      const character = contents[index];
      if (character === '\\') {
        const escaped = contents[index + 1];
        if (escaped === undefined) {
          index += 1;
          break;
        }
        if (escaped === '\n' || escaped === '\r') {
          index += escaped === '\r' && contents[index + 2] === '\n' ? 3 : 2;
          continue;
        }
        value += escaped;
        index += 2;
        continue;
      }
      if (character === quote) {
        index += 1;
        break;
      }
      value += character;
      index += 1;
    }
    yield value;
  }
}

function isStandardXmlNamespaceUrl(value) {
  try {
    const url = new URL(value);
    const namespacePath = url.pathname.replace(/\/+$/, '').toLowerCase();
    return url.protocol === 'http:' &&
      url.hostname.toLowerCase() === 'www.w3.org' &&
      url.port === '' &&
      !url.username && !url.password && !url.search && !url.hash &&
      ['/2000/svg', '/1999/xhtml', '/1999/xlink', '/1998/math/mathml'].includes(namespacePath);
  } catch {
    return false;
  }
}

function scanJavaScript(file, contents, allowlist, violations, originUsage, sinkUsage) {
  const absoluteUrl = /\b(?:https?|wss?):\/\/[a-z0-9.-]+(?::\d+)?(?:\/[^\s"'<>]*)?/gi;
  for (const literal of javascriptStringLiterals(contents)) {
    for (const match of literal.matchAll(absoluteUrl)) {
      const value = match[0];
      // Standard XML namespaces in serialized SVG/markup are inert identifiers, not browser destinations.
      if (isStandardXmlNamespaceUrl(value)) continue;
      checkStaticUrl(value, {
        file, attribute: 'javascript-url-literal', kind: 'resource', requiredUse: 'javascript-literal',
        baseUrl: new URL(APP_PATH, APP_ORIGIN)
      }, allowlist, violations, originUsage);
    }
  }
  for (const [kind, pattern] of DYNAMIC_SINKS) {
    pattern.lastIndex = 0;
    const count = [...contents.matchAll(pattern)].length;
    if (!count) continue;
    const item = sinkUsage.get(kind) || { kind, count: 0, files: new Set() };
    item.count += count;
    item.files.add(file);
    sinkUsage.set(kind, item);
    if (!allowlist.dynamicSinks.has(kind)) {
      violations.push(file + ": unreviewed dynamic browser sink '" + kind + "' (" + count + " occurrences).");
    }
  }
}

function scanManifest(file, contents, violations) {
  let manifest;
  try { manifest = JSON.parse(contents); } catch {
    violations.push(file + ': production web manifest is invalid JSON.');
    return;
  }
  const values = [manifest.id, manifest.start_url, manifest.scope, ...(manifest.icons || []).map((icon) => icon?.src),
    ...(manifest.shortcuts || []).flatMap((shortcut) => [shortcut?.url, ...(shortcut?.icons || []).map((icon) => icon?.src)])];
  for (const value of values) {
    if (typeof value !== 'string') {
      violations.push(file + ': manifest navigation and icon entries must be strings.');
      continue;
    }
    let url;
    try { url = new URL(value, APP_ORIGIN + APP_PATH); } catch {
      violations.push(file + ': manifest contains a malformed navigation or icon URL.');
      continue;
    }
    if (url.origin !== APP_ORIGIN || !url.pathname.startsWith(APP_PATH)) {
      violations.push(file + ': manifest URL must remain on the application origin and inside ' + APP_PATH + '.');
    }
  }
}

export function auditBrowserArtifact({ directory = DEFAULT_DIST, allowlist = DEFAULT_ALLOWLIST } = {}) {
  const approved = loadBrowserArtifactAllowlist(allowlist);
  const violations = [];
  const { root, files } = collectArtifactFiles(directory, violations);
  const originUsage = new Map();
  const sinkUsage = new Map();
  const byPath = new Map(files.map((file) => [file.path, file]));
  const htmlEntry = byPath.get('index.html');
  if (!htmlEntry) fail('Production artifact is missing dist/index.html.');
  if (!files.some((file) => ['.js', '.mjs'].includes(path.extname(file.path).toLowerCase()))) fail('Production artifact contains no JavaScript assets.');
  const manifests = files.filter((file) => file.path.endsWith('.webmanifest'));
  if (manifests.length !== 1) violations.push('Production artifact must contain exactly one web manifest; found ' + manifests.length + '.');
  const cspDirectives = auditCsp(readFileSync(htmlEntry.fullPath, 'utf8'), approved, violations);
  for (const file of files) {
    const extension = path.extname(file.path).toLowerCase();
    const contents = readFileSync(file.fullPath, 'utf8');
    if (extension === '.html' || extension === '.svg') scanHtml(file.path, contents, approved, violations, originUsage);
    if (extension === '.css') {
      const dir = path.posix.dirname(file.path);
      const baseUrl = new URL(dir === '.' ? APP_PATH : APP_PATH + dir + '/', APP_ORIGIN);
      scanCss(file.path, contents, baseUrl, approved, violations, originUsage);
    }
    if (extension === '.js' || extension === '.mjs') scanJavaScript(file.path, contents, approved, violations, originUsage, sinkUsage);
    if (extension === '.webmanifest') scanManifest(file.path, contents, violations);
  }
  const report = {
    schemaVersion: 1,
    artifact: 'GitHub Pages production build',
    applicationBasePath: APP_PATH,
    filesAudited: files.map((file) => file.path),
    origins: [...originUsage.values()].map((entry) => ({
      origin: entry.origin, files: [...entry.files].sort(), contexts: [...entry.contexts].sort()
    })).sort((a, b) => a.origin.localeCompare(b.origin)),
    dynamicSinks: [...sinkUsage.values()].map((entry) => ({
      kind: entry.kind, count: entry.count, files: [...entry.files].sort()
    })).sort((a, b) => a.kind.localeCompare(b.kind)),
    cspDirectives
  };
  return { report, violations: [...new Set(violations)].sort(), artifactRoot: root };
}

function runCli() {
  const result = auditBrowserArtifact({
    directory: process.env.BROWSER_ARTIFACT_DIRECTORY || DEFAULT_DIST,
    allowlist: process.env.BROWSER_ARTIFACT_ALLOWLIST || DEFAULT_ALLOWLIST
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.violations.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    runCli();
  } catch (error) {
    console.error('[browser artifact security audit] ' + (error instanceof Error ? error.message : 'Audit failed.'));
    process.exitCode = 1;
  }
}
