import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const APPLICATION_ROOT = dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = resolve(APPLICATION_ROOT, '..');
const REPOSITORY_ROOT = resolve(SOURCE_ROOT, '..');
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/;
const IMPORT_SPECIFIER = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function collectApplicationSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return collectApplicationSources(path);
    return SOURCE_EXTENSION.test(entry.name) ? [path] : [];
  });
}

function relativeSourcePath(path: string): string {
  return relative(SOURCE_ROOT, path).split(sep).join('/');
}

describe('application architecture boundaries', () => {
  it('keeps use cases independent from presentation and the root composition module', () => {
    const violations: string[] = [];

    for (const file of collectApplicationSources(APPLICATION_ROOT)) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(IMPORT_SPECIFIER)) {
        const specifier = match[1] || match[2] || match[3];
        if (!specifier) continue;
        if (/^preact(?:\/|$)/.test(specifier)) {
          violations.push([relativeSourcePath(file), 'imports', specifier].join(' '));
          continue;
        }
        if (!specifier.startsWith('.')) continue;

        const target = relativeSourcePath(resolve(dirname(file), specifier)).replace(SOURCE_EXTENSION, '');
        if (
          target === '../app' ||
          target === 'App' ||
          target === 'PwaShell' ||
          target.startsWith('components/') ||
          target.startsWith('ui/')
        ) {
          violations.push([relativeSourcePath(file), 'imports', specifier].join(' '));
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('keeps root app.ts as the composition root for application workflows', () => {
    const appSource = readFileSync(join(REPOSITORY_ROOT, 'app.ts'), 'utf8');
    expect(appSource).toContain("from './src/application/portfolioDataLoadingRuntime'");
    expect(appSource).toContain("from './src/application/history/adminClosedHistorySyncOperation'");
    expect(appSource).toContain("from './src/application/history/tradesHistorySyncRuntime'");
    expect(appSource).toContain("from './src/application/backup/backupImport'");
    const syncRuntime = readFileSync(join(SOURCE_ROOT, 'services/portfolioSyncRuntime.ts'), 'utf8');
    expect(syncRuntime).toContain("from '../application/portfolio/manualPortfolioSync'");
  });

  it('keeps legacy service import paths as compatibility-only re-exports', () => {
    const operationFacade = readFileSync(
      join(SOURCE_ROOT, 'services/adminClosedHistorySyncOperation.ts'),
      'utf8'
    );
    const coordinatorFacade = readFileSync(
      join(SOURCE_ROOT, 'services/tradesHistorySyncRuntime.ts'),
      'utf8'
    );

    expect(operationFacade).toContain('../application/history/adminClosedHistorySyncOperation');
    expect(coordinatorFacade).toContain('../application/history/tradesHistorySyncRuntime');
    const manualSyncFacade = readFileSync(join(SOURCE_ROOT, 'services/manualPortfolioSync.ts'), 'utf8');
    const backupImportFacade = readFileSync(join(SOURCE_ROOT, 'services/backupImport.ts'), 'utf8');
    expect(manualSyncFacade).toContain('../application/portfolio/manualPortfolioSync');
    expect(backupImportFacade).toContain('../application/backup/backupImport');
    expect(operationFacade.split('\n').length).toBeLessThan(10);
    expect(coordinatorFacade.split('\n').length).toBeLessThan(15);
  });
});
