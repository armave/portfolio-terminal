import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('shared modal frame accessibility and viewport contract', () => {
  it('applies safe-area padding to the existing backdrop and supports accessible descriptions', () => {
    const source = read('./ModalFrame.tsx');
    expect(source).toContain('ariaDescribedBy?: string');
    expect(source).toContain('aria-describedby={ariaDescribedBy}');
    expect(source).toContain('env(safe-area-inset-top)');
    expect(source).toContain('env(safe-area-inset-right)');
    expect(source).toContain('env(safe-area-inset-bottom)');
    expect(source).toContain('env(safe-area-inset-left)');
    expect(source).toContain("overscrollBehavior: 'contain'");
  });

  it('keeps all secondary workflow dialogs on the shared focus and close lifecycle', () => {
    const paths = [
      './ExitComparisonModal.tsx',
      './BuyMoreModal.tsx',
      './MarginRiskOverviewModal.tsx',
      './MarginIntelligenceModal.tsx',
      './MarketDepthModal.tsx',
      './TrancheDetailsModal.tsx',
      './MarketNewsArticleDialog.tsx'
    ];
    for (const path of paths) {
      const source = read(path);
      expect(source, path).toContain('<ModalFrame');
      expect(source, path).toContain('ariaDescribedBy=');
      expect(source, path).toContain('useDialogFocus');
    }
  });
});
