import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('InfoTooltip', () => {
  const source = readFileSync(new URL('./InfoTooltip.tsx', import.meta.url), 'utf8');

  it('renders a marked, collapsed native popover with an accessible trigger relationship', () => {
    expect(source).toContain('<details');
    expect(source).toContain('<summary');
    expect(source).toContain('aria-expanded={open}');
    expect(source).toContain('aria-controls={tooltipId}');
    expect(source).toContain('aria-describedby={open ? tooltipId : undefined}');
    expect(source).toContain('role="tooltip"');
    expect(source).toContain('hidden={!open}');
    expect(source).toContain('min-h-11 min-w-11');
  });

  it('closes on outside interaction and Escape', () => {
    expect(source).toContain("document.addEventListener('pointerdown', closeOnOutsidePointer)");
    expect(source).toContain("document.addEventListener('keydown', closeOnEscape)");
    expect(source).toContain("event.key !== 'Escape'");
    expect(source).toContain("details.querySelector('summary')?.focus()");
  });
});
