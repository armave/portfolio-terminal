import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('PwaShell app brand', () => {
  it('centers the complete brand on mobile and returns to left alignment at desktop widths', () => {
    const source = readFileSync(new URL('./PwaShell.tsx', import.meta.url), 'utf8');
    const headerStart = source.indexOf('<header');
    const headerEnd = source.indexOf('>', headerStart);
    const brandHeader = source.slice(headerStart, headerEnd + 1);
    expect(brandHeader).toContain('justify-center');
    expect(brandHeader).toContain('md:justify-start');
  });
});
