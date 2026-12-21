import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const stylesheet = readFileSync(new URL('../../style.css', import.meta.url), 'utf8');

describe('workspace header vertical alignment', () => {
  it('does not add asymmetric bottom padding to the sticky header container', () => {
    expect(appSource).toContain('id="boardHeaderBanner"');
    expect(appSource).toMatch(/id="boardHeaderBanner"[\s\S]{0,180}class="board-header-banner[^"]*"/);
    expect(appSource).not.toMatch(/class="board-header-banner[^"]*\bpb-3\b/);
  });

  it('centers navigation and market/sync status controls in the desktop header row', () => {
    const start = stylesheet.lastIndexOf('/* Workspace header: center navigation and status controls in one balanced row. */');
    const rules = stylesheet.slice(start);
    expect(start).toBeGreaterThan(-1);
    expect(rules).toContain('@media (min-width: 1101px)');
    expect(rules).toMatch(/\.workspace-header-controls\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*space-between;/s);
    expect(rules).toMatch(/#boardHeaderBanner\s+#tickerTabs\s*\{[^}]*align-items:\s*center;/s);
    expect(rules).toMatch(/\.workspace-header-status\s*\{[^}]*align-self:\s*center;[^}]*align-items:\s*center;/s);
  });
});
