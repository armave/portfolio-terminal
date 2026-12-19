import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import preact from '@preact/preset-vite';

function findRootWithIndexHtml(startPath: string): string {
  let current = path.resolve(startPath);
  try {
    if (path.extname(startPath) || (fs.existsSync(current) && fs.statSync(current).isFile())) {
      current = path.dirname(current);
    }
    while (current) {
      if (fs.existsSync(path.join(current, 'index.html'))) {
        return current;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    // Fall back to current directory
  }
  return path.resolve('.');
}

function normalizeRootPlugin(): Plugin {
  return {
    name: 'normalize-root-arg',
    config(config) {
      const rootDir = findRootWithIndexHtml(config.root || '.');
      config.root = rootDir;
      return {
        root: rootDir,
        build: {
          rollupOptions: {
            input: path.resolve(rootDir, 'index.html')
          }
        }
      };
    },
    configResolved(resolvedConfig) {
      const rootDir = findRootWithIndexHtml(resolvedConfig.root || '.');
      Object.assign(resolvedConfig, { root: rootDir });
      if (resolvedConfig.build?.rollupOptions) {
        resolvedConfig.build.rollupOptions.input = path.resolve(rootDir, 'index.html');
      }
    }
  };
}

function startupCriticalCssPlugin(): Plugin {
  return {
    name: 'startup-critical-css',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        const rootDir = findRootWithIndexHtml('.');
        const cssPath = path.resolve(rootDir, 'startup-critical.css');
        const css = fs.readFileSync(cssPath, 'utf8');
        const marker = '<!-- STARTUP_CRITICAL_CSS -->';
        if (!html.includes(marker)) {
          throw new Error('Missing STARTUP_CRITICAL_CSS marker in index.html');
        }
        return html.replace(marker, '<style id="startup-critical-styles">\n' + css + '\n</style>');
      }
    }
  };
}

export default defineConfig({
  base: '/portfolio-terminal/',
  optimizeDeps: {
    rolldownOptions: {
      // Resolve this plugin-owned module at runtime, not in Vite's static dep scan.
      external: ['virtual:pwa-register']
    }
  },
  appType: 'spa',
  plugins: [
    preact(),
    normalizeRootPlugin(),
    startupCriticalCssPlugin(),
    VitePWA({
      registerType: 'prompt',
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
        globIgnores: ['**/i18n-ru-*.js', '**/legacy-crypto-*.js']
      },
      includeAssets: ['ico.svg', 'pwa-180.png', 'pwa-192.png'],
      manifest: {
        name: 'Portfolio Navigator',
        short_name: 'Navigator',
        id: '/portfolio-terminal/',
        description: 'Investment intelligence workspace for portfolio tracking, risk visibility, and scenario analysis',
        theme_color: '#0f172a',
        background_color: '#0f172a',
        display: 'standalone',
        start_url: '/portfolio-terminal/',
        scope: '/portfolio-terminal/',
        icons: [
          {
            src: 'pwa-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: 'ico.svg',
            sizes: '512x512',
            type: 'image/svg+xml',
            purpose: 'any maskable'
          }
        ],
        shortcuts: [
          {
            name: 'Portfolio Overview',
            short_name: 'Portfolio',
            url: '/portfolio-terminal/?pt-shortcut=overview',
            icons: [{ src: 'pwa-192.png', sizes: '192x192', type: 'image/png' }]
          },
          {
            name: 'Balance',
            short_name: 'Balance',
            url: '/portfolio-terminal/?pt-shortcut=balance',
            icons: [{ src: 'pwa-192.png', sizes: '192x192', type: 'image/png' }]
          },
          {
            name: 'History',
            short_name: 'History',
            url: '/portfolio-terminal/?pt-shortcut=activity',
            icons: [{ src: 'pwa-192.png', sizes: '192x192', type: 'image/png' }]
          },
          {
            name: 'Settings',
            short_name: 'Settings',
            url: '/portfolio-terminal/?pt-shortcut=settings',
            icons: [{ src: 'pwa-192.png', sizes: '192x192', type: 'image/png' }]
          }
        ]
      },
    })
  ],
  server: {
    watch: process.env.CHOKIDAR_USEPOLLING === '1'
      ? { usePolling: true, interval: 100 }
      : {}
  },
  build: {
    target: 'es2022',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Keep the extracted transport boundary out of the initial application
        // entry chunk. The browser loads this shared chunk when api.ts imports
        // its adapters, and it remains independently cacheable across UI edits.
        manualChunks(id) {
          if (id.endsWith('/src/services/i18n-ru.ts')) {
            return 'i18n-ru';
          }
          if (id.includes('/node_modules/crypto-js/')) {
            return 'legacy-crypto';
          }
          if (/\/src\/services\/(authTransportRuntime|freedomBrokerTransportRuntime|marketDataTransportRuntime|cloudStateSyncRuntime)\.ts$/.test(id)) {
            return 'transport-runtime';
          }
          // The immutable transaction journal is shared by the store, backup,
          // cloud validation and parity paths. Keep it cacheable outside the entry chunk.
          if (id.endsWith('/src/domain/portfolioTransactionJournal.ts')) {
            return 'transaction-journal';
          }
          if (id.endsWith('/src/services/marketDataContracts.ts')) {
            return 'market-data-contracts';
          }
          // Keep the on-demand reconciliation review and its deterministic
          // matching engine out of the initial Trades/portfolio entry bundle.
          if (id.endsWith('/src/domain/brokerTransactionReconciliation.ts')) {
            return 'broker-reconciliation-domain';
          }
          // Keep quote reconciliation rules independently cacheable with the on-demand UI.
          if (id.endsWith('/src/domain/brokerQuoteReconciliation.ts')) {
            return 'broker-quote-reconciliation-domain';
          }
          if (id.endsWith('/src/components/BrokerTransactionReconciliation.tsx')) {
            return 'broker-reconciliation-ui';
          }
          if (id.endsWith('/src/features/trades/brokerReconciliationCopy.ts')) {
            return 'broker-reconciliation-copy';
          }
          return undefined;
        }
      }
    }
  }
});
