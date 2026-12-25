import { readAppShellSource } from './components/appShell/sourceContractTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readStylesheet } from './ui/stylesheetTestUtils';

describe('responsive app shell width', () => {
  const styles = readStylesheet();
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const app = readAppShellSource();
  const settings = readFileSync(new URL('./components/SettingsDesk.tsx', import.meta.url), 'utf8');

  it('keeps the desktop workspace fluid while retaining its readable maximum width', () => {
    expect(html).toContain('id="root" class="max-w-6xl mx-auto pt-10"');
    const fluidLayoutStart = styles.indexOf('/* Fluid workspace layout: adapt to the space each desk actually receives. */');
    const rootStart = styles.indexOf('#root {', fluidLayoutStart);
    const rootRule = styles.slice(rootStart, styles.indexOf('}', rootStart));
    expect(rootRule).toContain('max-width: none;');
    expect(rootRule).toContain('box-sizing: border-box;');
    expect(styles).toMatch(/\.main-terminal-view\s*\{[^}]*width:\s*min\(100%,\s*96rem\);[^}]*max-width:\s*96rem;/s);
    expect(app).toMatch(/id="mainTerminalView"[\s\S]*?class="main-terminal-view/);
    expect(app).toContain('projection-table-container table-scroll-wrapper');
    expect(settings).toContain('id="settingsDesk" class="settings-desk min-w-0"');
  });

  it('stretches the body, root, and workspace to the mobile viewport without changing phone gutters', () => {
    const mobileShellStart = styles.indexOf('/* Mobile shell: stretch the workspace across narrow viewports. */');
    expect(mobileShellStart).toBeGreaterThanOrEqual(0);
    const mobileShell = styles.slice(mobileShellStart);

    expect(mobileShell).toMatch(/@media \(max-width: 767px\)/);
    expect(mobileShell).toMatch(/body\s*\{[^}]*padding-left:\s*env\(safe-area-inset-left\)/);
    expect(mobileShell).toMatch(/#root\s*\{[^}]*width:\s*100%[^}]*max-width:\s*none[^}]*margin-inline:\s*0/);
    expect(mobileShell).toMatch(/.main-terminal-view\s*\{[^}]*width:\s*100%[^}]*max-width:\s*none/);
  });
});
