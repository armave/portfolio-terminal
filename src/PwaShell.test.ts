import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('PwaShell app brand', () => {
  it('centers the complete brand on mobile and returns to left alignment at desktop widths', () => {
    const source = readFileSync(new URL('./PwaShell.tsx', import.meta.url), 'utf8');
    expect(source).toMatch(/<header\\s+class="[^"]*justify-center[^"]*md:justify-start/);
  });
});
