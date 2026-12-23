import { readStylesheet } from '../ui/stylesheetTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const component = readFileSync(new URL('./AuthModal.tsx', import.meta.url), 'utf8');
const stylesheet = readStylesheet();

describe('authentication form presentation', () => {
  it('renders a vector password visibility icon with an accessible toggle name', () => {
    const toggleStart = component.indexOf('<button type="button" disabled={submitting} onClick');
    const toggleEnd = component.indexOf('</button>', toggleStart);
    const toggle = component.slice(toggleStart, toggleEnd);

    expect(toggleStart).toBeGreaterThanOrEqual(0);
    expect(toggle).toContain('aria-pressed={showPassword}');
    expect(toggle).toContain('aria-label=');
    expect(toggle).toContain('<svg');
    expect(toggle).toContain('viewBox="0 0 24 24"');
    expect(toggle).not.toMatch(/[◉]/u);
  });

  it('does not apply submit-button spacing to the inline password control', () => {
    const sharedButtonRule = stylesheet.match(/\.auth-card button\s*\{([^}]*)\}/)?.[1] ?? '';
    const passwordToggleRule = stylesheet.match(/#auth-container \.auth-password-toggle\s*\{([^}]*)\}/)?.[1] ?? '';

    expect(sharedButtonRule).toContain('min-height: 2.75rem;');
    expect(sharedButtonRule).not.toContain('margin-top');
    expect(passwordToggleRule).toContain('margin-top: 0;');
  });

  it('keeps the sign-in backdrop opaque instead of revealing blurred workspace content', () => {
    const backdropRule = stylesheet.match(/#auth-container\s*\{([^}]*)\}/)?.[1] ?? '';

    expect(backdropRule).toContain('background-color: #020305;');
    expect(backdropRule).toContain('backdrop-filter: none;');
    expect(backdropRule).toContain('-webkit-backdrop-filter: none;');
  });
});
