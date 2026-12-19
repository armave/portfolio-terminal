import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('InfoTooltip', () => {
  const source = readFileSync(new URL('./InfoTooltip.tsx', import.meta.url), 'utf8');

  it('renders a marked, closed popover with a semantic button and accessible relationship', () => {
    expect(source).toContain('<button');
    expect(source).toContain('type="button"');
    expect(source).toContain('aria-expanded={open}');
    expect(source).toContain('aria-controls={tooltipId}');
    expect(source).toContain('aria-describedby={open ? tooltipId : undefined}');
    expect(source).toContain('role="tooltip"');
    expect(source).toContain('hidden={!open}');
    expect(source).toContain('min-h-11 min-w-11');
    expect(source).not.toContain('<details');
    expect(source).not.toContain('<summary');
  });

  it('keeps the shared information marker centered and nonshrinking in inline and flex layouts', () => {
    expect(source).toContain("class={'inline-block h-3.5 w-3.5 shrink-0 align-middle self-center ' + className}");
  });

  it('supports hover, keyboard focus, tap and dismissal without nesting native disclosures', () => {
    expect(source).toContain('onMouseEnter={() => setOpen(true)}');
    expect(source).toContain('onMouseLeave={() => {');
    expect(source).toContain('onFocus={() => setOpen(true)}');
    expect(source).toContain('onClick={() => setOpen(true)}');
    expect(source).toContain("document.addEventListener('pointerdown', closeOnOutsidePointer)");
    expect(source).toContain("document.addEventListener('keydown', closeOnEscape)");
    expect(source).toContain("event.key !== 'Escape'");
    expect(source).toContain('triggerRef.current?.focus()');
    const escapeHandler = source.slice(source.indexOf('const closeOnEscape'), source.indexOf("document.addEventListener('pointerdown'"));
    expect(escapeHandler.indexOf('triggerRef.current?.focus()')).toBeLessThan(escapeHandler.indexOf('setOpen(false)'));
  });
});
