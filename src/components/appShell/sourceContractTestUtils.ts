import { readFileSync } from 'node:fs';

const appShellSources = [
  new URL('../../App.tsx', import.meta.url),
  new URL('./useAppShellState.ts', import.meta.url),
  new URL('./AppShellView.tsx', import.meta.url),
  new URL('./AppModalHost.tsx', import.meta.url)
];

export function readAppShellSource(): string {
  return appShellSources
    .map((url) => readFileSync(url, 'utf8'))
    .join('\n')
    .replace(/\r\n/g, '\n');
}
