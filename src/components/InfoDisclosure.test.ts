import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('InfoDisclosure', () => {
  const source = readFileSync(new URL('./InfoDisclosure.tsx', import.meta.url), 'utf8');

  it('uses a native disclosure that is collapsed by default and visibly marked', () => {
    expect(source).toContain('<details');
    expect(source).toContain('<summary');
    expect(source).toContain('<InfoMarker />');
    expect(source).toContain('min-h-11');
    expect(source).toContain('group-open:rotate-180');
    expect(source).not.toContain('open={');
  });
});
