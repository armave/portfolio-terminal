import { readdir, readFile, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { build } from 'vite';
import { assertEntryBundleBudget, ENTRY_BUNDLE_BUDGET, BROKER_RECONCILIATION_UI_BUDGET } from './bundleBudget.js';

try {
  await build();

  const assetsDirectory = path.resolve('dist/assets');
  const assets = await readdir(assetsDirectory);
  const entryAssets = assets.filter((name) => /^index-[\w-]+\.js$/.test(name));
  if (entryAssets.length !== 1) {
    throw new Error(`Expected exactly one application entry chunk, found ${entryAssets.length}.`);
  }

  const entryName = entryAssets[0];
  const entryPath = path.join(assetsDirectory, entryName);
  const [entryStats, entryContents] = await Promise.all([stat(entryPath), readFile(entryPath)]);
  const gzipBytes = gzipSync(entryContents).byteLength;
  assertEntryBundleBudget({
    assetName: entryName,
    bytes: entryStats.size,
    gzipBytes
  });

  console.log(
    `[bundle budget] ${entryName}: ${entryStats.size.toLocaleString()} / ${ENTRY_BUNDLE_BUDGET.maxBytes.toLocaleString()} bytes; ${gzipBytes.toLocaleString()} / ${ENTRY_BUNDLE_BUDGET.maxGzipBytes.toLocaleString()} gzip bytes.`
  );
  
  const reconciliationName = assets.find((name) => /^broker-reconciliation-ui-[\w-]+\.js$/.test(name));
  if (!reconciliationName) {
    throw new Error('Expected a broker reconciliation UI chunk.');
  }
  const reconciliationPath = path.join(assetsDirectory, reconciliationName);
  const reconciliationContents = await readFile(reconciliationPath);
  const reconciliationStats = await stat(reconciliationPath);
  const reconciliationGzipBytes = gzipSync(reconciliationContents).byteLength;
  assertEntryBundleBudget({
    assetName: reconciliationName,
    bytes: reconciliationStats.size,
    gzipBytes: reconciliationGzipBytes
  }, BROKER_RECONCILIATION_UI_BUDGET);
  console.log(
    `[reconciliation bundle budget] ${reconciliationName}: ${reconciliationStats.size.toLocaleString()} / ${BROKER_RECONCILIATION_UI_BUDGET.maxBytes.toLocaleString()} bytes; ${reconciliationGzipBytes.toLocaleString()} / ${BROKER_RECONCILIATION_UI_BUDGET.maxGzipBytes.toLocaleString()} gzip bytes.`
  );
} catch (error) {
  console.error(error);
  process.exit(1);
}
