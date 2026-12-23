import { readStylesheet } from './stylesheetTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const stylesheet = readStylesheet();

describe('shared UI palette tokens', () => {
  it('defines neutral, accent and status palette tokens at the root design-system boundary', () => {
    for (const token of [
      '--palette-slate-50:', '--palette-slate-100:', '--palette-slate-200:',
      '--palette-slate-300:', '--palette-slate-400:', '--palette-slate-500:',
      '--palette-cyan-300:', '--palette-cyan-400:', '--palette-emerald-400:',
      '--palette-rose-400:', '--palette-amber-400:', '--palette-teal-300:'
    ]) expect(stylesheet, token).toContain(token);
  });

  it('uses the shared palette for repeated interface colors outside the token declarations', () => {
    const rootEnd = stylesheet.indexOf('}\n\nhtml');
    expect(rootEnd).toBeGreaterThan(-1);
    const applicationStyles = stylesheet.slice(rootEnd + 1);
    expect(applicationStyles).toContain('var(--palette-slate-400)');
    expect(applicationStyles).toContain('var(--palette-cyan-400)');
    expect(applicationStyles).toContain('var(--palette-emerald-400)');
    expect(applicationStyles).not.toContain('#94a3b8');
  });
});
