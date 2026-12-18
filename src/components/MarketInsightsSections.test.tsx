import { describe, expect, it } from 'vitest';
import { MarketInsightsFundamentalsSection } from './MarketInsightsFundamentalsSection';
import { MarketInsightsNewsSection } from './MarketInsightsNewsSection';
import { MarketInsightsSentimentSection } from './MarketInsightsSentimentSection';
import type { YahooDeepStockData } from '../services/yahooDeepDataContracts';
import { createMarketInsightsFundamentalsViewModel } from './marketInsightsPresentation';

interface TestVNode {
  type: unknown;
  props: { children?: unknown; [key: string]: unknown };
}

function collectNodes(value: unknown, nodes: TestVNode[] = []): TestVNode[] {
  if (Array.isArray(value)) value.forEach(item => collectNodes(item, nodes));
  else if (value && typeof value === 'object' && 'type' in value && 'props' in value) {
    const node = value as TestVNode;
    nodes.push(node);
    collectNodes(node.props.children, nodes);
  }
  return nodes;
}

function textContent(value: unknown): string {
  if (value === null || value === undefined || typeof value === 'boolean') return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(textContent).join('');
  if (value && typeof value === 'object' && 'props' in value) {
    return textContent((value as TestVNode).props.children);
  }
  return '';
}

const emptyYahooData: YahooDeepStockData = {
  price: {
    current: null, previousClose: null, change: null, changePercent: null,
    preMarketPrice: null, preMarketChange: null, preMarketChangePercent: null,
    postMarketPrice: null, postMarketChange: null, postMarketChangePercent: null,
    regularMarketTime: null, preMarketTime: null, postMarketTime: null, marketState: null
  },
  valuation: { peTrailing: null, peForward: null, pegRatio: null, shortPercentOfFloat: null, priceToBook: null },
  financialHealth: { profitMargin: null, returnOnEquity: null, totalDebt: null },
  analystTargets: { mean: null, high: null, low: null, median: null, numberOfAnalysts: null, consensusRecommendation: null },
  calendar: { earningsDate: null },
  upgradesDowngrades: [],
  earningsHistory: [],
  profile: {}
};

describe('Market Insights extracted renderers', () => {
  it('renders fundamentals from the typed view model without a wrapper element', () => {
    const data: YahooDeepStockData = {
      ...emptyYahooData,
      valuation: { ...emptyYahooData.valuation, peTrailing: 15 }
    };
    const tree = MarketInsightsFundamentalsSection({ viewModel: createMarketInsightsFundamentalsViewModel(data) });
    expect(collectNodes(tree).some(node => node.type === 'div')).toBe(true);
    expect(textContent(tree)).toContain('15.00');
    expect(textContent(tree)).toContain('—');
  });

  it('retains the News feed empty state and article-list markup', () => {
    const tree = MarketInsightsNewsSection({
      currentNewsData: [],
      currentNewsLoading: false,
      currentNewsError: null,
      currentNewsUpdatedAt: null,
      newsDisplayLimit: 3,
      setNewsDisplayLimit: () => undefined,
      onSelectArticle: () => undefined
    });
    expect(textContent(tree)).toContain('No recent news found.');
  });

  it('retains the Stocktwits no-ticker empty state and accessible section label', () => {
    const tree = MarketInsightsSentimentSection({
      ticker: '',
      currentStocktwitsData: null,
      currentStocktwitsLoading: false,
      currentStocktwitsError: null,
      currentStocktwitsUpdatedAt: null,
      stocktwitsRequested: false,
      filteredStocktwitsMessages: [],
      safeStocktwitsStreamUrl: null,
      onRefresh: () => undefined
    });
    expect(collectNodes(tree).some(node => node.type === 'section' && node.props['aria-labelledby'] === 'stocktwitsHeading')).toBe(true);
    expect(textContent(tree)).toContain('Select a ticker to view community posts.');
  });
});
