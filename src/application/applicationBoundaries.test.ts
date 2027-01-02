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

  it('keeps root app.ts as a compatibility façade and the bootstrap module as the composition root', () => {
    const appSource = readFileSync(join(REPOSITORY_ROOT, 'app.ts'), 'utf8').replace(/\r\n/g, '\n');
    const bootstrapSource = readFileSync(join(SOURCE_ROOT, 'bootstrap/portfolioApplicationRuntime.ts'), 'utf8');
    const syncController = readFileSync(join(APPLICATION_ROOT, 'syncController.ts'), 'utf8');
    const navigationController = readFileSync(join(APPLICATION_ROOT, 'navigationController.ts'), 'utf8');

    expect(appSource.trim()).toBe("/** Lazy compatibility entry point. Runtime composition is implemented in src/bootstrap. */\nexport * from './src/bootstrap/portfolioApplicationRuntime';");
    expect(bootstrapSource).toContain("import { createAuthSessionController, createAuthSessionStateStore } from '../application/authSessionController';");
    expect(bootstrapSource).toContain('createPortfolioSyncController({');
    expect(bootstrapSource).toContain('createSyncController({');
    expect(bootstrapSource).toContain('createNavigationController({');
    expect(bootstrapSource).toContain("from '../application/history/adminClosedHistorySyncOperation'");
    expect(bootstrapSource).toContain("from '../application/history/tradesHistorySyncRuntime'");
    expect(bootstrapSource).toContain("from '../application/backup/backupImport'");
    expect(syncController).toContain("from './portfolio/manualPortfolioSync'");
    expect(navigationController).toContain('canAccessPortfolioView');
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
