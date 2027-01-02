import { readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const STYLES_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), '../styles');
const ENTRY_PATH = resolve(STYLES_DIRECTORY, 'index.css');
const IMPORT_PATTERN = /^@import\s+["']\.\/([^"']+\.css)["'](?:\s+layer\(app\))?;\s*$/gm;

export interface StylesheetModule {
  path: string;
  content: string;
}

/** Reads local stylesheet imports in index.css order, preserving the production cascade. */
export function readStylesheetModules(): StylesheetModule[] {
  const entry = readFileSync(ENTRY_PATH, 'utf8');
  const paths = [...entry.matchAll(IMPORT_PATTERN)].map(match => match[1]);
  if (paths.length === 0) throw new Error('No application CSS modules are registered in src/styles/index.css.');

  return paths.map(modulePath => {
    if (modulePath.startsWith('/') || modulePath.split('/').includes('..')) {
      throw new Error('Stylesheet module import escapes src/styles/.');
    }
    const absolutePath = resolve(STYLES_DIRECTORY, modulePath);
    if (!absolutePath.startsWith(STYLES_DIRECTORY + sep)) {
      throw new Error('Stylesheet module import escapes src/styles/.');
    }
    return {
      path: modulePath,
      content: readFileSync(absolutePath, 'utf8').replace(/\r\n/g, '\n')
    };
  });
}

export function readStylesheet(): string {
  return readStylesheetModules().map(module => module.content).join('\n');
}

export function readStylesheetEntry(): string {
  return readFileSync(ENTRY_PATH, 'utf8').replace(/\r\n/g, '\n');
}
