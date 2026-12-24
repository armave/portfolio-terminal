import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadRussianTranslations, setAppLanguage } from '../../../services/i18n';
import { CashCushionHoldingsSummary } from './CashCushionHoldingsSummary';
import { CashCushionGuestStocks } from './CashCushionGuestStocks';
import { CashCushionHoldingsTable } from '../../../components/CashCushionHoldingsTable';
import { CashCushionFundingAllocationEditor, type ActiveTrancheAllocationDraft } from './CashCushionFundingAllocationEditor';
import { getGuestHoldingValuation } from '../../../domain/guestPortfolio';
import { getCashHoldingDisplayMetrics } from '../domain/cashCushionModel';
import type { GuestCashHolding } from '../../../domain/guestPortfolio';
import type { CashStockHolding } from '../../../types/portfolio';
import type { GuestStockCardViewModel, CashHoldingTableRenderRow } from '../presentation/cashCushionPresentation';
beforeAll(() => loadRussianTranslations());
afterEach(() => setAppLanguage('en'));
interface TestVNode { type: unknown; props: { children?: unknown; [key:string]: unknown }; }
function nodesOf(value:unknown,nodes:TestVNode[]=[]):TestVNode[] {
 if(Array.isArray(value))value.forEach(v=>nodesOf(v,nodes));
 else if(value&&typeof value==='object'&&'type'in value&&'props'in value){const node=value as TestVNode;nodes.push(node);nodesOf(node.props.children,nodes);}
 return nodes;
}
function textOf(value:unknown):string {
 if(value===null||value===undefined||typeof value==='boolean')return '';
 if(typeof value==='string'||typeof value==='number')return String(value);
 if(Array.isArray(value))return value.map(textOf).join('');
 if(value&&typeof value==='object'&&'props'in value)return textOf((value as TestVNode).props.children);
 return '';
}
function buttonWithText(nodes:TestVNode[],label:string):TestVNode {
 const button=nodes.find(n=>n.type==='button'&&textOf(n).includes(label));
 if(!button)throw new Error('Missing button: '+label);return button;
}
describe('Cash Cushion extracted presentation components',()=>{
 it('keeps lower-bound cash value separate from funding attribution',()=>{
  const tree=CashCushionHoldingsSummary({holdings:[{ticker:'AAPL'},{ticker:'MSFT'}],pricedHoldingCount:1,unpricedHoldingCount:1,stocksTotal:250,balanceSync:{hasSnapshot:true,status:'ready'},fundingSummary:{cashPercent:65,marginPercent:35},showActiveTranches:false,brokerExecutionHistory:{status:'ready'},executedTradesCount:2,activeTrancheCount:2});
  const nodes=nodesOf(tree), section=nodes.find(n=>n.type==='section'&&n.props['aria-label']==='Holdings summary'), cashCard=nodes.find(n=>n.type==='article');
  expect(section).toBeDefined();
  expect(section!.props.class).toContain('cash-holdings-summary');
  expect(section!.props.class).toContain('grid-cols-2');
  expect(section!.props.class).toContain('md:grid-cols-3');
  expect(textOf(cashCard)).not.toMatch(/margin/i);
  expect(textOf(tree)).toContain('≥');expect(textOf(tree)).toContain('65.0%');expect(textOf(tree)).toContain('35.0%');
  expect(textOf(tree)).toContain('Priced holdings only; some quotes are unavailable.');
  const fundingBar=nodes.find(n=>n.type==='svg'&&n.props.role==='img');
  expect(fundingBar).toBeDefined();
  expect(fundingBar!.props.class).toContain('h-1.5');
 });
 it('distinguishes a failed first guest snapshot from a confirmed empty portfolio',()=>{
  const tree=CashCushionGuestStocks({guestCards:[],hasGuestPortfolioSnapshot:false,guestSyncStatus:{status:'error'},refreshIntervalMs:60_000,isAdmin:false});
  expect(textOf(tree)).toContain('Unable to load My Stocks.');expect(textOf(tree)).not.toContain('You do not have any stocks yet.');
 });
 it('keeps a missing guest quote unavailable rather than rendering a zero value',()=>{
  const holding:GuestCashHolding={ticker:'GOOGL',shares:2,averagePrice:100,currentPrice:null,price:null,marketValue:null};
  const card:GuestStockCardViewModel={holding,valuation:getGuestHoldingValuation(holding),relatedTranches:[],analystTarget:{status:'unavailable'}};
  const tree=CashCushionGuestStocks({guestCards:[card],hasGuestPortfolioSnapshot:true,guestSyncStatus:{status:'ready'},refreshIntervalMs:60_000,isAdmin:false});
  expect(textOf(tree)).toContain('GOOGL');expect(textOf(tree)).toContain('Market quote unavailable.');expect(textOf(tree)).toContain('—');expect(textOf(tree)).not.toContain('$0.00');
 });
 it('renders count-aware Russian lot badges and a natural per-share label',()=>{
  setAppLanguage('ru');
  const holding:GuestCashHolding={ticker:'GOOGL',shares:2,averagePrice:100,currentPrice:null,price:null,marketValue:null};
  const card:GuestStockCardViewModel={
   holding,
   valuation:getGuestHoldingValuation(holding),
   relatedTranches:[
    {id:'lot-1',purchasedAt:1_700_000_000_000,assignedShares:1,averagePrice:100},
    {id:'lot-2',purchasedAt:1_700_000_100_000,assignedShares:1,averagePrice:100}
   ],
   analystTarget:{status:'unavailable'}
  };
  const tree=CashCushionGuestStocks({guestCards:[card],hasGuestPortfolioSnapshot:true,guestSyncStatus:{status:'ready'},refreshIntervalMs:60_000,isAdmin:false});
  expect(textOf(tree)).toContain('2 лота');
  expect(textOf(tree)).toContain('Цена за акцию');
  expect(textOf(tree)).not.toContain('2 лотов');
 });
 it('forwards controlled search/sort input while preserving unavailable values',()=>{
  const searchChanged=vi.fn(),sortChanged=vi.fn(),pageChanged=vi.fn();
  const holding:CashStockHolding={ticker:'AAPL',shares:2,averagePrice:null};
  const row={group:{key:'unassigned',label:'Unassigned'},holding};
  const quoteMeta='Stale · Freedom TradeNet · Last fetched: 4:30 PM';
  const tableRow:CashHoldingTableRenderRow={type:'holding',key:'holding-unassigned-AAPL',holding,metrics:getCashHoldingDisplayMetrics(holding,0,1),dailyPnl:null,hasDailyPnl:false,hasTotalPnl:false,hasAnalystTarget:false,relatedTranches:[],quoteMeta,direction:'unknown',badgeText:'Unknown',hasAveragePrice:false,hasMarketComparison:false};
  const tree=CashCushionHoldingsTable({isAdmin:true,holdings:[holding],displayHoldingRows:[row],filteredDisplayHoldingRows:[row],visibleDisplayTableRows:[tableRow],cashHoldingsPagination:{currentPage:1,pageCount:1,pageSize:10,start:1,end:1,setPage:pageChanged,setPageSize:vi.fn()},holdingSearchInputRef:{current:null},holdingSearchQuery:'',holdingSortKey:'ticker',holdingSortDirection:'asc',unpricedOnly:false,hasActiveHoldingFilters:false,stocksTotal:0,pricedHoldingCount:0,unpricedHoldingCount:1,marketDepthAvailable:false,onSearchQueryChange:searchChanged,onSortKeyChange:sortChanged,onToggleSortDirection:vi.fn(),onToggleUnpricedOnly:vi.fn(),onResetFilters:vi.fn(),onMarketDepthRequest:vi.fn()});
  const nodes=nodesOf(tree),search=nodes.find(n=>n.type==='input'&&n.props.id==='cashCushionHoldingSearch'),sort=nodes.find(n=>n.type==='select'&&n.props.value==='ticker');
  expect(search).toBeDefined();expect(sort).toBeDefined();
  const controls=nodes.find(n=>n.type==='section'&&n.props['aria-label']==='Holdings controls');
  expect(controls).toBeDefined();
  expect(controls!.props.class).toContain('space-y-2');
  expect(controls!.props.class).toContain('p-2');
  expect(search!.props.class).toContain('min-h-11');
  (search!.props.onInput as (e:{currentTarget:{value:string}})=>void)({currentTarget:{value:'aapl'}});
  (sort!.props.onChange as (e:{currentTarget:{value:string}})=>void)({currentTarget:{value:'marketValue'}});
  expect(searchChanged).toHaveBeenCalledWith('aapl');expect(sortChanged).toHaveBeenCalledWith('marketValue');expect(pageChanged).toHaveBeenNthCalledWith(1,1);expect(pageChanged).toHaveBeenNthCalledWith(2,1);
  expect(textOf(tree)).toContain('—');expect(textOf(tree)).not.toContain('$0.00');
  const marketCell=nodes.find(n=>n.type==='td'&&String(n.props.class).includes('cash-holdings-market-cell'));
  const provenance=nodes.find(n=>n.type==='span'&&String(n.props.class).includes('cash-holdings-quote-provenance'));
  expect(marketCell).toBeDefined();
  expect(textOf(marketCell)).toContain('Unknown');
  const sentiment=nodes.find(n=>n.type==='span'&&n.props['data-sentiment']==='unknown'&&String(n.props.class).includes('cash-holdings-market-change'));
  expect(sentiment?.props.title).toBe('The selected data source did not provide a sentiment signal.');
  expect(provenance?.props.title).toBe(quoteMeta);
  expect(textOf(provenance)).toContain('Stale · Freedom TradeNet');
 });
 it('keeps allocation editor inputs callback-driven and blocks invalid saves',()=>{
  const draft:ActiveTrancheAllocationDraft={type:'mix',cash:'1.25',margin:'0.75',quantity:2,baseType:'mix',baseCash:1.25,baseMargin:0.75};
  const cashChanged=vi.fn(),save=vi.fn(),cancel=vi.fn(),chooseType=vi.fn();
  const tree=CashCushionFundingAllocationEditor({id:'allocation-editor-NVDA',ticker:'NVDA',draft,quantity:2,validMix:{cash:1.25,margin:0.75},canSave:false,error:'Cash and margin shares must add up to 2.',onChooseType:chooseType,onCashChange:cashChanged,onMarginChange:vi.fn(),onSave:save,onCancel:cancel});
  const nodes=nodesOf(tree),cashInput=nodes.find(n=>n.type==='input'&&n.props['aria-label']==='Cash shares: NVDA');
  const saveButton=buttonWithText(nodes,'Save allocation'),cancelButton=buttonWithText(nodes,'Cancel'),marginButton=buttonWithText(nodes,'Margin');
  (cashInput!.props.onInput as (e:{currentTarget:{value:string}})=>void)({currentTarget:{value:'1.5'}});
  (marginButton.props.onClick as ()=>void)();(cancelButton.props.onClick as ()=>void)();
  expect(cashChanged).toHaveBeenCalledWith('1.5');expect(chooseType).toHaveBeenCalledWith('margin');expect(cancel).toHaveBeenCalledOnce();
  expect(saveButton.props.disabled).toBe(true);expect(save).not.toHaveBeenCalled();expect(textOf(tree)).toContain('Cash and margin shares must add up to 2.');
 });
});
