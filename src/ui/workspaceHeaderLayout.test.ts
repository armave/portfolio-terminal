import { readAppShellSource } from '../components/appShell/sourceContractTestUtils';
import { readStylesheet } from './stylesheetTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const appSource = readAppShellSource();
const stylesheet = readStylesheet();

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
    expect(rules).toMatch(/.main-terminal-view\s*\{[^}]*--workspace-sticky-header-offset:\s*4\.75rem;/s);
    expect(rules).toMatch(/#boardHeaderBanner\.board-header-banner\s*\{[^}]*padding:\s*0\.4rem clamp\(0\.55rem, 1vw, 0\.9rem\);/s);
    expect(rules).toMatch(/\.workspace-header-controls\s*\{[^}]*min-height:\s*3\.75rem;[^}]*padding:\s*0\.15rem 0\.3rem;/s);
    expect(rules).toMatch(/#boardHeaderBanner #tickerTabs\s*\{[^}]*flex:\s*1 1 auto;[^}]*width:\s*auto;[^}]*gap:\s*0\.75rem;/s);
  });
});
