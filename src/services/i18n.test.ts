import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { h } from 'preact';
import { RU_TRANSLATIONS } from './i18n-ru';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getAppLanguage, loadRussianTranslations, setAppLanguage, subscribeAppLanguage, translateText } from './i18n';
import { formatMarginSourcesHeading } from '../features/ai/marginIntelligenceCopy';
import { PORTFOLIO_METHODOLOGY_RU } from '../domain/portfolioMethodology';


const COMPONENT_SOURCE_DIRECTORY = fileURLToPath(new URL('../components/', import.meta.url));

const COMPONENT_LOCAL_TRANSLATIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // This lazy Settings panel owns its methodology copy instead of using the global dictionary.
  'PortfolioMethodologyPanel.tsx': PORTFOLIO_METHODOLOGY_RU
};

function findComponentTsxFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return findComponentTsxFiles(path);
    return entry.isFile() && entry.name.endsWith('.tsx') && !entry.name.endsWith('.test.tsx')
      ? [path]
      : [];
  });
}

function staticStringsInArgument(expression: string): string[] {
  const value = expression.trim();
  const literal = value.match(/^(['"])((?:\\.|[^\\])*?)\1$/);
  if (literal) return [literal[2].replace(/\\(['"\\])/g, '$1')];

  let depth = 0;
  let ternaryDepth = 0;
  let questionIndex = -1;
  let colonIndex = -1;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const character = value.charAt(index);
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === '(' || character === '[' || character === '{') {
      depth += 1;
      continue;
    }
    if (character === ')' || character === ']' || character === '}') {
      depth -= 1;
      continue;
    }
    if (depth !== 0) continue;
    if (character === '?' && value.charAt(index + 1) !== '?' && value.charAt(index + 1) !== '.' && value.charAt(index - 1) !== '?') {
      if (questionIndex < 0) questionIndex = index;
      ternaryDepth += 1;
    } else if (character === ':' && questionIndex >= 0) {
      ternaryDepth -= 1;
      if (ternaryDepth === 0) {
        colonIndex = index;
        break;
      }
    }
  }

  return questionIndex >= 0 && colonIndex > questionIndex
    ? [
        ...staticStringsInArgument(value.slice(questionIndex + 1, colonIndex)),
        ...staticStringsInArgument(value.slice(colonIndex + 1))
      ]
    : [];
}

function staticTranslationKeys(source: string): string[] {
  const keys: string[] = [];
  const calls = /\b(?:t|translateText)\s*\(/g;

  for (const call of source.matchAll(calls)) {
    const open = (call.index ?? 0) + call[0].length - 1;
    let depth = 0;
    let quote: "'" | '"' | null = null;
    let escaped = false;
    let end = source.length;

    for (let index = open + 1; index < source.length; index += 1) {
      const character = source.charAt(index);
      if (quote !== null) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === quote) quote = null;
        continue;
      }
      if (character === "'" || character === '"') {
        quote = character;
        continue;
      }
      if (character === '(' || character === '[' || character === '{') {
        depth += 1;
        continue;
      }
      if (character === ')' && depth === 0 || character === ',' && depth === 0) {
        end = index;
        break;
      }
      if (character === ')' || character === ']' || character === '}') depth -= 1;
    }
    keys.push(...staticStringsInArgument(source.slice(open + 1, end)));
  }
  return keys;
}

beforeAll(() => loadRussianTranslations());
afterEach(() => setAppLanguage('en'));

describe('app localization', () => {
  it('does not allocate child arrays or mutate props while English is selected', () => {
    setAppLanguage('en');
    const children = ['Portfolio'];
    const props = { children, title: 'Portfolio' };
    const vnode = h('div', props);

    expect(vnode.props.children).toBe(children);
    expect(vnode.props.title).toBe('Portfolio');
    expect(props.children).toBe(children);
    expect(props.title).toBe('Portfolio');
  });

  it('translates direct children without revisiting already-translated nested VNodes', () => {
    setAppLanguage('ru');
    let nestedTitleWrites = 0;
    const childProps = new Proxy({ title: 'Портфель' }, {
      set(target, property, value) {
        if (property === 'title') nestedTitleWrites += 1;
        return Reflect.set(target, property, value);
      }
    });
    const child = { type: 'span', props: childProps } as unknown as import('preact').VNode;
    const parent = h('div', null, child, 'Portfolio');
    const children = parent.props.children as unknown[];

    expect(nestedTitleWrites).toBe(0);
    expect(children[0]).toBe(child);
    expect(children[1]).toBe(translateText('Portfolio', 'ru'));
    expect(childProps.title).toBe('Портфель');
  });

  it('keeps Russian dictionary entries non-empty and interpolation placeholders aligned', () => {
    const placeholders = (value: string): string[] =>
      Array.from(value.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g), match => match[1]).sort();

    for (const [english, russian] of Object.entries(RU_TRANSLATIONS)) {
      expect(russian.trim(), `Russian translation is empty for "${english}"`).not.toBe('');
      expect(placeholders(russian), `Interpolation placeholders differ for "${english}"`)
        .toEqual(placeholders(english));
    }
  });
  it('localizes the shared information marker and disclosure labels in Russian', () => {
    expect(translateText('More information about {label}', 'ru')).toBe('Дополнительная информация: {label}');
    for (const [english, russian] of [
      ['Synchronization details', 'Детали синхронизации'],
      ['Planning notes', 'Примечания к планированию'],
      ['AI data use and storage', 'Использование ИИ и хранение данных'],
      ['Feed diagnostics', 'Диагностика потока'],
      ['Performance methodology', 'Методология доходности'],
      ['Broker reports use the 23:59 New York cutoff; weekends and U.S. market holidays are skipped.', 'Отчёты брокера используют срез в 23:59 по Нью-Йорку; выходные и биржевые праздники США пропускаются.'],
      ['depth availability depends on TradeNet support for this instrument and session', 'доступность глубины рынка зависит от поддержки этого инструмента и сессии в TradeNet'],
      ['Estimate assumptions', 'Допущения оценки'],
      ['Stress scenario assumptions', 'Допущения стресс-сценария'],
      ['Estimate only · no broker order is placed', 'Только оценка · брокерский ордер не размещается'],
      ['Estimate only · no broker order is submitted', 'Только оценка · брокерский ордер не отправляется']
    ]) {
      expect(translateText(english, 'ru'), english).toBe(russian);
    }
  });

  it('localizes Margin Intelligence validity and recovery states in Russian', () => {
    const labels = [
      ['This generated review failed snapshot or evidence validation. Its conclusions and source evidence have been hidden; refresh to generate a current review.', 'Этот анализ не прошёл проверку снимка портфеля или актуальности данных. Выводы и источники скрыты; обновите анализ, чтобы получить актуальный результат.'],
      ['This saved review is from an earlier snapshot. It may not reflect the current portfolio or news.', 'Этот сохранённый анализ относится к более раннему снимку и может не отражать текущий портфель или новости.'],
      ['This is a previous saved review, not a current assessment.', 'Это предыдущий сохранённый анализ, а не текущая оценка.'],
      ['This review was validated against the current portfolio snapshot and available evidence.', 'Анализ проверен на соответствие текущему снимку портфеля и доступным данным.'],
      ['The AI review could not be refreshed. Findings shown below are deterministic application checks, not a new AI assessment.', 'Не удалось обновить анализ ИИ. Показанные ниже выводы основаны на детерминированных проверках приложения, а не на новой оценке ИИ.'],
      ['Portfolio data could not be refreshed. The saved review was not regenerated.', 'Не удалось обновить данные портфеля. Сохранённый анализ не был пересоздан.'],
      ['Refresh review', 'Обновить анализ']
    ] as const;
    for (const [english, russian] of labels) {
      expect(RU_TRANSLATIONS[english]).toBe(russian);
      expect(translateText(english, 'ru')).toBe(russian);
    }
  });

  it('localizes the AI review portfolio refresh progress copy in Russian', () => {
    expect(RU_TRANSLATIONS['Refreshing portfolio data, news and regenerating the review…'])
      .toBe('Обновление данных портфеля, новостей и повторная генерация анализа…');
    expect(translateText('Refreshing portfolio data, news and regenerating the review…', 'ru'))
      .toBe('Обновление данных портфеля, новостей и повторная генерация анализа…');
  });

  it('localizes authentication setup, sign-in, progress and app-owned fallback copy in Russian', () => {
    const authCopy = [
      'Create administrator account',
      'Portfolio Navigator sign in',
      'Initial setup is one-time. Use the Worker Gateway Secret to create the first admin account.',
      'Sign in with the account created by an administrator.',
      'Checking account setup…',
      'Name',
      'Password',
      'Use at least 6 characters.',
      'Gateway Secret',
      'Loading portfolio…',
      'Create admin account',
      'Sign in',
      'Loading your portfolio and assigned stocks. Please wait…',
      'Could not connect to the authentication service.',
      'The account was created, but this device could not establish its session.',
      'Authentication failed.'
    ];
    for (const copy of authCopy) {
      expect(RU_TRANSLATIONS[copy], copy).toBeTruthy();
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes notification dismissal and password visibility labels in Russian', () => {
    const labels = [
      ['Dismiss notification', 'Закрыть уведомление'],
      ['Show password', 'Показать пароль'],
      ['Hide password', 'Скрыть пароль']
    ] as const;

    for (const [english, russian] of labels) {
      expect(RU_TRANSLATIONS[english]).toBe(russian);
      expect(translateText(english, 'ru')).toBe(russian);
    }
  });

  it('localizes the refined Settings, performance and research workflow copy', () => {
    for (const copy of [
      'Cancel changes',
      'One or more requested sources could not be confirmed in this run. Successful sources may still have refreshed; review each source below. An unavailable result does not diagnose current connectivity.',
      'Reconnect to the internet before running application checks. Sign-in and authenticated portfolio data require a connection.',
      'Review the cloud synchronization and local persistence details below before choosing a recovery action. This check does not restore or repair portfolio records.',
      'A missing record may be expected in a first-use workspace; record presence does not validate contents or confirm a cloud copy.',
      'Published',
      'App received',
      'Provider-sourced fundamentals',
      'Provider analyst estimates · not a prediction',
      'Represented period',
      'Article details and source information for the selected market news item.',
      'This read-only overview separates broker-reported inputs from configured assumptions and estimates.',
      'Review available quantities and recorded acquisition details for this position.',
      'Community posts are user discussion, not verified market evidence.'
    ]) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes shared market-history provenance and correction labels in Russian', () => {
    for (const copy of [
      'Last successful refresh',
      'Observed at',
      'Received at',
      'Historical corrections applied'
    ]) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes the fixed logout recovery notice in Russian', () => {
    expect(translateText('Could not sign out cleanly.', 'ru')).not.toBe('Could not sign out cleanly.');
  });

  it('localizes fixed account-management failure notices in Russian', () => {
    for (const message of [
      'Could not load users.',
      'Could not create user.',
      'Could not update user.',
      'Could not update language.',
      'Could not open guest preview.',
      'Could not delete user.'
    ]) {
      expect(translateText(message, 'ru'), message).not.toBe(message);
    }
  });

  it('localizes the fixed guest verification failure notice in Russian', () => {
    expect(translateText('Could not verify guest account.', 'ru')).not.toBe('Could not verify guest account.');
  });

  it('localizes new workspace actions, source-card actions, mobile filters and lazy loading in Russian', () => {
    const copy = [
      'Cloud', 'Sync', 'Sync portfolio', 'Sync completed', 'Sync completed with issues',
      'Needs attention', '{count} sources need attention', 'Review the affected source below to see what needs attention.',
      'Open Balance', 'Check account stream', 'Open Trades', 'Review holdings', 'Open Settings',
      'Filters', '{count} active filters', 'No active filters', 'Active filters', 'Search',
      'Preparing market insights', 'Loading market data panels…', 'Preparing balance',
      'Preparing performance', 'Loading portfolio performance…', 'total records',
      'Refreshing balance…', 'Loading TradeNet execution history…',
      'Refreshing TradeNet execution history…', 'Refreshing history…',
      'Loading holdings and account allocations…', 'Preparing lots', 'Loading your assigned tranche history…',
      'Preparing settings', 'Loading account access and preferences…'
    ];
    for (const item of copy) expect(translateText(item, 'ru'), item).not.toBe(item);
  });

  it('localizes Balance holdings workbench controls in Russian', () => {
    const balanceWorkbenchCopy = [
      'Holdings controls', 'Search holdings', 'Search by ticker', 'Ticker', 'Sort by',
      'Sort descending', 'Sort ascending', 'Ascending', 'Descending', 'Market Value', 'Unrealized P/L', 'Allocation',
      'Unpriced only', 'Show unpriced holdings', 'Show all holdings',
      '{count} of {total} holding rows',
      'Holdings stay grouped by guest assignment; sorting is applied within each group.',
      'No holdings match the current search or filters.', 'Clear filters'
    ];
    for (const copy of balanceWorkbenchCopy) expect(translateText(copy, 'ru'), copy).not.toBe(copy);
  });

  it('localizes Guest History lifecycle and valuation scope explanations in Russian', () => {
    for (const copy of [
      'Assignment history is not the same as current holdings. Active assignment values and closed sale proceeds are reported separately.',
      'These figures reflect the current filters. Open cost basis and market value include active assignments only; closed proceeds and net profit remain separate.',
      'Current market value',
      'Sale proceeds',
      'P&L unavailable'
    ]) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes Closed Trades execution audit details in Russian', () => {
    const auditCopy = [
      'Execution and FIFO details', 'Sell executions ({count})',
      'These details show source executions and the existing FIFO matches; they do not change accounting.',
      'Execution ID', 'Executed at', 'Sold shares', 'Sell price',
      'Broker-reported gross P&L', 'Sell commission', 'Allocated buy commission',
      'Allocated financing', 'FIFO-matched purchase lots', 'Purchase execution',
      'Purchased at', 'Shares matched', 'Purchase price', 'Cash / margin shares',
      'No FIFO purchase lots are available in the loaded history.', 'Unmatched shares'
    ];
    for (const copy of auditCopy) expect(translateText(copy, 'ru'), copy).not.toBe(copy);
  });

  it('localizes local persistence and recovery diagnostics in Russian', () => {
    const persistenceCopy = [
      'Local persistence & recovery',
      'Portfolio snapshot',
      'Last-known-good copy',
      'Closed history',
      'History recovery',
      'Present',
      'Not found',
      'Unreadable',
      'Could not inspect',
      'Not initialized',
      'This check inspects record presence in the active workspace only. It does not modify portfolio or recovery records, repair or delete data, or upload results.',
      'Loading device diagnostics…',
      'Device diagnostics could not be loaded.'
    ];
    for (const copy of persistenceCopy) expect(translateText(copy, 'ru'), copy).not.toBe(copy);
  });

  it('localizes grouped Settings navigation labels in Russian', () => {
    const settingsNavigationLabels = [
      'Workspace',
      'Portfolio',
      'Management & help',
      'Jump to section',
      'Jump to Settings section',
      'Find a setting',
      'Search settings and fields',
      'Settings search results',
      'No matching settings found.',
      'Go to section'
    ];
    for (const label of settingsNavigationLabels) {
      expect(translateText(label, 'ru'), label).not.toBe(label);
    }
  });

  it('localizes the broker-capacity disclosure in Russian', () => {
    for (const copy of [
      'Broker capacity notice',
      'Broker capacity not verified',
      'Broker account buying power and instrument buy/sell quantity limits are not connected to this preview. Results remain app-side estimates; no broker order is placed.'
    ]) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes the read-only Cash Activity ledger in Russian', () => {
    const cashActivityCopy = [
      "Cash Activity",
      "Trades workspace views",
      "Closed trades",
      "Period",
      "Review deposits, withdrawals, dividends, interest and broker-reported cash activity.",
      "Cash Activity ledger",
      "Current cash and margin debt are account-state snapshots; history filters do not change them.",
      "Historical movement across all matching rows, not a full-account lifetime total.",
      "Current available USD cash",
      "Current margin debt",
      "Filtered verified inflows · USD",
      "Filtered verified outflows · USD",
      "Filtered net USD movement",
      "Filtered verified net USD movement",
      "verified USD cash movements included in totals.",
      "records are excluded from verified USD totals because their classification, amount, currency, date or source identity is incomplete or unverified, or because they are not settled cash movements.",
      "non-USD records are excluded from USD totals.",
      "Current cash and debt are account-state values. History totals include all records matching filters, not only the current page.",
      "Margin interest recorded separately",
      "records match filters",
      "Total records",
      "Deposit",
      "Withdrawal",
      "Dividend",
      "Interest income",
      "Commission",
      "Fee",
      "Tax",
      "Margin interest",
      "Transfer",
      "Adjustment",
      "Correction",
      "Corporate action",
      "Unclassified",
      "Activity date",
      "Search activity",
      "Search description, source, ID or type",
      "Category",
      "All categories",
      "All time",
      "Source",
      "All sources",
      "Data quality",
      "All qualities",
      "Verified",
      "Provisional",
      "Historical manual entry · unverified",
      "Clear filters",
      "Summary reflects current filters",
      "records shown",
      "No cash activity matches these filters.",
      "No cash activity is available yet.",
      "Remove a filter or clear all filters to see more activity.",
      "Remove filter",
      "Clear all",
      "Description",
      "Source / quality",
      "Currency",
      "Cash / debt impact",
      "Cash activity records",
      "records have incomplete classification, amount, currency, date or source identity. They remain visible and are excluded from USD totals.",
      "Other-currency records are shown but excluded from USD summary totals.",
      "Provider ID / app record",
      "Provisional source identity",
      "Missing currency · provisional",
      "Missing date · provisional",
      "Cash impact unavailable · provisional",
      "Provisional record",
      "Unclassified source row",
      "Trade settlement",
      "Order reservation",
      "Reservation only · no settled cash impact",
      "order reservations / releases",
      "Net cash result · USD",
      "Verified inflows less outflows across the current filters · not realized trading P&L",
      "Unclassified · provider ID",
      "Unclassified · provisional ID",
      "Broker-reported amount",
      "Show full description",
      "Data quality details:",
      "unclassified operations",
      "provisional records",
      "missing amounts",
      "missing dates",
      "missing currencies",
      "Data-quality reason counts may overlap.",
      "Debt only",
      "Evidence details",
      "Summary treatment",
      "Included in filtered USD cash summary.",
      "Included in native-currency subtotal; no FX conversion.",
      "Excluded from verified cash totals.",
      "Only selected source fields are shown; full provider payload and actor IDs are hidden.",
      "No source fields retained."
    ];
    for (const copy of cashActivityCopy) expect(translateText(copy, 'ru'), copy).not.toBe(copy);
  });
  it('localizes Cash Activity view controls and filtered summary context in Russian', () => {
    expect(translateText('Cards', 'ru')).toBe('Карточки');
    expect(translateText('Table', 'ru')).toBe('Таблица');
    expect(translateText('Filtered cash activity summary', 'ru')).toBe('Сводка движения денежных средств по фильтрам');
    expect(translateText('Verified totals across all filtered rows; not only the current page.', 'ru'))
      .toBe('Подтверждённые итоги по всем строкам, соответствующим фильтрам, а не только на текущей странице.');
  });

  it('localizes Portfolio Health Center source statuses and reconciliation entry in Russian', () => {
    const healthCopy = [
      'Portfolio health',
      'Source connectivity and confirmed update times. Quote quality and cloud synchronization are reported separately.',
      'TradeNet account stream', 'Market quotes', 'Trade history', 'Cloud portfolio',
      'Live', 'Waiting for snapshots', 'Connecting', 'REST fallback',
      'Connected · REST verified',
      'The private stream is connected; a recent authenticated REST check also verified account and order snapshots.',
      'Quote stream paused while the market is closed. Last-known-good prices are retained.',
      'Quote stream reconnecting; REST quote snapshots remain available.',
      'Quote stream is connecting; REST snapshots remain available.',
      'Quote stream authentication is blocked; REST quote fallbacks remain available.',
      'Quote transport is connected; each symbol’s observation freshness is tracked separately.',
      'Quote stream is unavailable; REST quote snapshots are the fallback.',
      'Account and active orders confirmed on the live stream.',
      'The socket is connected; waiting for validated account and order snapshots.',
      'Opening the private account stream.',
      'The stream is unavailable; REST snapshots are the fallback path.',
      'Current', 'Delayed', 'Attention', 'Unavailable', 'No tracked holdings to price.',
      'Provider-confirmed', 'Cached only', 'Not confirmed', 'Last provider refresh',
      'Saved execution history is available, but no provider refresh is confirmed.',
      'No provider refresh has been confirmed yet.', 'Last confirmed save',
      'The last confirmed cloud save is retained after a sync error.',
      'No confirmed cloud save yet.', 'Cloud sync conflict — recovery required', 'Broker reconciliation',
      'Compare broker executions, cashflows and quote evidence with app journal records. The review is read-only.',
      'Review broker activity', 'Reconcile broker activity', 'Hide reconciliation', 'Open reconciliation'
    ];
    for (const copy of healthCopy) expect(translateText(copy, 'ru'), copy).not.toBe(copy);
  });

  it('localizes cloud synchronization diagnostics in Russian', () => {
    const cloudDiagnosticCopy = [
      'Cloud synchronization diagnostics', 'Application API', 'Reachable', 'Cloud request', 'Last request confirmed', 'Last request failed', 'Request in progress', 'Cloud portfolio',
      'Cloud pull', 'Cloud write', 'Background reconciliation', 'Succeeded', 'Conflict', 'Failed',
      'HTTP status', 'Expected revision', 'Observed revision',
      'No cloud synchronization attempts have been recorded in this tab session.',
      'Diagnostics are kept only in this browser tab session and contain status metadata, not portfolio data, credentials, or encrypted payloads.',
      'Application API reachability checks the public status endpoint only; it does not confirm authenticated portfolio synchronization.',
      'Cloud operation was confirmed.',
      'Independent changes were reconciled automatically.',
      'The cloud request could not start because the session credential is unavailable.',
      'The cloud record is missing even though this device previously accepted a populated revision.',
      'The server rejected a stale revision because a newer cloud snapshot exists.',
      'This device and the cloud both changed protected portfolio data differently.',
      'The transaction journal contains conflicting event identity or history data.',
      'The cloud service rejected the session as unauthenticated.',
      'The current account is not authorized for this cloud operation.',
      'The application server returned an error while handling the cloud request.',
      'The application server rejected the cloud request.',
      'The cloud request timed out before a complete response was received.',
      'The browser could not complete the request to the cloud service.',
      'The encrypted cloud snapshot could not be decrypted or authenticated.',
      'The cloud response failed payload validation.',
      'The local browser store could not commit the accepted cloud snapshot.',
      'The portfolio store rejected the cloud snapshot; local data was retained.',
      'No accepted in-memory merge baseline was available for safe background recovery.',
      'The latest cloud revision could not be confirmed for a conditional retry.',
      'The cloud snapshot contains legacy history that requires the normal migration flow.',
      'Local data changed while a background merge was being prepared; the merge was cancelled.',
      'The conditional cloud write lost another revision race or was rejected.',
      'The cloud operation failed for an unclassified reason.'
    ];
    for (const copy of cloudDiagnosticCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes PWA installation, offline and app-shell diagnostics in Russian', () => {
    const pwaCopy = [
      'Install Portfolio Navigator',
      'Investment intelligence workspace',
      'Keep your workspace one tap away.',
      'Install app',
      'Add to Home Screen',
      'On iPhone or iPad, tap Share, then choose Add to Home Screen.',
      'Tap Add to finish.',
      'Not now',
      'No internet connection',
      'Only the application shell is cached. Sign-in and authenticated portfolio data require a connection.',
      'Checking application service…',
      'The application service is not responding. Portfolio, broker and quote availability is checked separately.',
      'Retry',
      'App shell cache',
      'Cached app shell available',
      'App shell cache incomplete',
      'Service worker not registered',
      'App updates',
      'Checking for updates…',
      'Up to date',
      'Update ready',
      'Update check failed',
      'Updates are not supported in this browser.',
      'Checks every 30 minutes; retries failures every 5 minutes',
      'Last checked',
      'Not checked yet',
      'The app applies this update automatically when it is safe: startup has settled, and all open app tabs confirm that they have no active edit, dialog, or cloud write and have been idle for 30 seconds.',
      'The app will retry automatically. You can also check again now.',
      'Check now',
      'Open the app again to retry update detection.'
    ];
    const startupCopy = [
      'WORKSPACE STARTUP',
      'STARTUP NEEDS ATTENTION',
      'Preparing your workspace',
      'Restoring saved data and preparing the active page.',
      'The app is checking its first page before opening.',
      'Repair app cache',
      'Repair clears only this app’s cached files. Your portfolio and sign-in data are kept.'
    ];
    for (const copy of startupCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
    for (const copy of pwaCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
    expect(translateText('PORTFOLIO NAVIGATOR', 'ru')).toBe('PORTFOLIO NAVIGATOR');
  });

  it('localizes the breakeven remaining-balance floor in Russian', () => {
    expect(translateText('No breakeven date with remaining balance ≥ −$450', 'ru'))
      .toBe('Нет даты безубыточности при остатке баланса не ниже −$450');
  });

  it('localizes portfolio planning controls in Russian', () => {
    const copy = [
      'No breakeven date satisfies the configured remaining-balance floor',
      'Estimated time until post-sale balance breaches the configured floor',
      'Post-sale balance estimate unavailable', 'Already below floor',
      'No projected floor breach within 10 years', 'BALANCE FLOOR',
      'Portfolio planning settings',
      'Configure app-side planning guardrails and defaults for newly observed broker positions.',
      'These are application planning settings, not broker-reported limits or liquidation guarantees. Broker rules remain separate below.',
      'Minimum post-sale account balance (USD)', 'Buy More minimum equity (%)',
      'Buy More maintenance reserve (percentage points)', 'Account equity health reference (%)',
      'New margin-position target uplift (%)', 'Default funding for new broker positions',
      'Save portfolio settings', 'Restore portfolio defaults', 'Portfolio settings saved.',
      'Portfolio settings could not be saved.', 'Portfolio settings restored to defaults.',
      'Portfolio settings could not be reset.', 'All portfolio settings saved.', 'Unsaved changes'
    ];
    for (const value of copy) expect(translateText(value, 'ru'), value).not.toBe(value);
  });

  it('localizes margin risk provenance, requirements and source freshness in Russian', () => {
    const marginRiskCopy = [
      'Margin input details', 'Long exposure', 'Short exposure', 'Cash balance', 'Margin debit', 'Equity ratio',
      'Eligible collateral', 'Initial margin requirement', 'Broker maintenance requirement',
      'Concentration add-on', 'Total maintenance requirement', 'Estimated annual financing',
      'Estimated daily financing', 'Input freshness', 'Source observation', 'Provider', 'Freshness', 'Last fetched', 'Last fetched time unavailable', 'Broker reported',
      'Configured assumption', 'Not reported', 'Source unknown', 'Fresh', 'Fresh input', 'Stale', 'Delayed',
      'Indicative', 'Unknown', 'Configured maintenance threshold', 'Configured stop-out buffer',
      'Base maintenance buffer (before concentration add-on)', 'Total maintenance buffer', 'Configured stop-out cushion'
    ];
    for (const copy of marginRiskCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes margin-risk confidence, allocation and shock-sensitivity disclosures', () => {
    const marginEstimateCopy = [
      'Provisional estimate',
      'Provisional estimate: at least one input or margin requirement is assumption-based, stale or unavailable.',
      'Single-ticker figures allocate account-level cash and debt by invested-cost weight. They are estimates, not broker-reported per-position margin.',
      'Price shock sensitivity',
      'Price decline',
      'Estimated equity',
      'Risk level',
      'Uniform declines across tracked long holdings; cash and margin debt stay constant. Uses configured maintenance and stop-out equity ratios; excludes FX changes, short exposure, changing broker requirements and liquidation rules.',
      'This sensitivity is illustrative, not a broker call price or liquidation forecast.',
      'Stress sensitivity is unavailable.',
      'Stress sensitivity is unavailable while short exposure is present because no broker-specific short-margin model is configured.',
      'Stress sensitivity inputs are invalid.',
      'Stress sensitivity requires valid configured maintenance and stop-out ratios.',
      'Stress shocks must be finite declines from zero up to, but not including, 100%.',
      'Stress sensitivity exceeds the finite calculation range.'
    ];
    for (const copy of marginEstimateCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes the unified ticker identity and target subheader in Russian', () => {
    const tickerHeaderCopy = [
      'Analyst target',
      'Analysts',
      'upside to target',
      'below current price',
      'At current price',
      'Current price unavailable',
      'Margin PT',
      'Margin and analyst target information',
      'share',
      'shares',
      'DAY'
    ];
    for (const copy of tickerHeaderCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes Trades background activity phases in Russian', () => {
    const tradesActivityCopy = [
      'Refreshing TradeNet execution history in the background…',
      'Restoring saved trade history in the background…',
      'Refreshing TradeNet cashflow history in the background…',
      'Recalculating trade fees in the background…'
    ];
    for (const copy of tradesActivityCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes Trades search, filters and mobile-history controls in Russian', () => {
    const tradesHistoryCopy = [
      'Trade history filters',
      'Filters',
      '{count} active filters',
      'No active filters',
      'Active filters',
      'Search ticker',
      'Search ticker or symbol',
      'Date range',
      'All time',
      'Last 7 days',
      'Last 30 days',
      'Last 90 days',
      'This year',
      'Performance',
      'All performance',
      'Profitable',
      'Losing',
      'Breakeven',
      'Unknown P&L',
      'Funding',
      'All funding',
      'Source',
      'All sources',
      'App records',
      'Summary reflects current filters',
      'records',
      'Clear filters',
      'Closed trade performance summary',
      'Refreshing TradeNet execution history…',
      'No trades match the current filters',
      'Funding and guest allocation',
      'Net P&L',
      'cash shares',
      'margin shares',
      'Funding type for trade',
      'Funding allocation cannot be changed because the trade quantity is unknown.',
      'Guest for cash shares',
      'hrs',
      'days'
    ];
    for (const copy of tradesHistoryCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes guest assigned-data refresh status in Russian', () => {
    const guestSyncCopy = [
      'Assigned data synchronization',
      'Assigned data refresh confirmed',
      'Assigned data refresh in progress',
      'Assigned data refresh failed',
      'Assigned data refresh status not checked',
      'Last successful assigned-data refresh'
    ];
    for (const copy of guestSyncCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('keeps authentication modal copy localized in Russian', () => {
    const authenticationCopy = [
      'Create administrator account',
      'Portfolio Navigator sign in',
      'Initial setup is one-time. Use the Worker Gateway Secret to create the first admin account.',
      'Sign in with the account created by an administrator.',
      'Could not connect to the authentication service.',
      'The account was created, but this device could not establish its session.',
      'Checking account setup…',
      'Name',
      'Password',
      'Use at least 6 characters.',
      'Gateway Secret',
      'Create admin account',
      'Sign in',
      'Loading portfolio…',
      'Loading your portfolio and assigned stocks. Please wait…',
      'Authentication failed.'
    ];

    for (const copy of authenticationCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes redesigned Market Tools sections and actions in Russian', () => {
    const marketToolsCopy = [
      'MARKET TOOLS', 'SCENARIO PLANNING', 'MARKET INTELLIGENCE', 'EXTERNAL RESEARCH',
      'Model trades, compare exits and research market conditions.',
      'Simulate Buy', 'Preview average entry, P&L and margin impact. No order is placed.',
      'Compare hypothetical exit dates, prices and net proceeds.',
      'AI Risk Review', 'AI Portfolio Review',
      'Review recent news and margin-position risks with Gemini',
      'Review recent news and risk across all margin positions with Gemini',
      'Live Order Book', 'Inspect live TradeNet bids and asks. Read-only.',
      'Market Closed', 'Checking market…', 'Market status unavailable'
    ];
    for (const copy of marketToolsCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });


  it('localizes the Market Tools two-period exit comparison experience', () => {
    const exitComparisonCopy = [
      'In {days} days', 'In {duration}', 'Choose a valid date', 'Period A', 'Period B', 'BEST RESULT',
      'Exit date', 'Expected exit price',
      'Use the latest available quote, or average entry if no quote is available',
      'Use reference', 'Exit date presets', 'shares', 'Reference price unavailable',
      'Reference', 'No open position selected', 'Compare Exits',
      'Compare two hypothetical exit periods by date and price.',
      'Compare two hypothetical exit periods by date and price. Results update as you edit.',
      'Close exit comparison', 'Position', 'Swap periods', 'Reset defaults',
      'There are no open positions with shares available to compare.',
      'Comparison results', 'All open shares · estimated after fees and financing',
      'Period B vs. Period A', 'Enter a valid positive price and exit date for both periods to calculate the comparison.',
      'This is the last saved estimate. Current inputs or portfolio data do not support a fresh calculation.',
      'Inputs and latest results are saved automatically in this browser for this account.',
      'Last saved',
      'Estimate only. The model uses your saved shares, cost basis, commission settings, account balance and estimated margin interest. Future prices are assumptions; nothing is changed and no broker order is submitted.'
    ];
    for (const copy of exitComparisonCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes the Market Tools Buy More calculator in Russian', () => {
    const buyMoreCopy = [
      'Buy More',
      'Preview how a hypothetical purchase changes average entry, P&L and margin exposure. No order is placed.',
      'Buy More Scenario', 'Additional shares', 'Purchase price', 'Projected target price', 'Current position', 'After purchase',
      'Current shares', 'Average entry', 'Market quote', 'Target price',
      'Purchase value · excl fees', 'Projected shares', 'Projected average entry',
      'Net P&L', 'Fees & comm.', 'Balance', 'Date',
      'Choose a position',
      'There are no open positions available for a buy-more preview.',
      'Enter positive shares, purchase price and projected target price to calculate this scenario.',
      'Use market quote', 'Use average entry', 'Reset defaults', 'Buy More results',
      'Inputs and latest results are saved automatically in this browser for this account.',
      'Last saved',
      'This is the last saved estimate. Current inputs or portfolio data do not support a fresh calculation.',
      'Close Buy More', 'Projection price', 'Scenario summary', 'Updated live',
      'Current position and after purchase projection amounts by date.',
      'Same projection schedule and columns as the main table, recalculated for the hypothetical post-purchase position at the selected projection price. Fees include buy/sell commissions and accrued margin interest; daily margin interest is shown in braces. Balance shows account cash after selling the position, net of sell commission and projected margin interest. No portfolio mutation or order placement occurs.',
      'Estimate only. The model uses your saved shares, cost basis, commission settings, account balance and estimated margin interest. Future prices are assumptions; nothing is changed and no broker order is submitted.'
    ];
    for (const copy of buyMoreCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes the complete margin intelligence evidence and stale-state copy', () => {
    const copy = [
      'This saved review may no longer match the current portfolio or news. Refresh it before relying on its conclusions.',
      'The portfolio facts have changed since this review was generated.',
      'The review instructions have changed since this analysis was generated.',
      'The news evidence is more than 24 hours old or its timestamp is unavailable.',
      'This review predates the current evidence and freshness metadata.',
      'available', 'reviewed', 'Fetched',
      'No server-synced digest yet', 'Portfolio snapshot', 'Sources cited', 'Evidence', 'Sources', 'Next check',
      'No material finding met the evidence requirements.',
      'Allocated position risk estimate is elevated',
      "The application's existing allocated-position risk model classifies this estimate as Elevated. It allocates account-level cash and debt using the existing invested-cost weight and configured assumptions; it is not broker-reported per-position margin or a broker liquidation assessment.",
      'Allocated position risk level', 'Allocated risk estimate quality', 'Allocated position equity ratio',
      'Verify the account cash and debt inputs, the complete position-lot allocation basis, and current broker margin requirements before relying on this estimate.',
      'The AI review response could not be validated. Refresh to try again.',
      'News feeds unavailable for',
      'App margin shares', 'App cash shares', 'Total app shares', 'Broker-reported shares',
      'Entry-lot shares', 'Latest quote', 'Target or active sell limit', 'Position value',
      'Average entry', 'Gross unrealized P&L (before costs)', 'Share of margin exposure',
      'Quote freshness', 'Quantity reconciliation', 'Account balance', 'Cash balance',
      'Free cash', 'Account equity', 'Gross assets', 'Equity ratio', 'Margin debt',
      'Margin holdings value', 'Cash holdings value', 'Unpriced holdings',
      'Valuation reliability', 'Modeled margin status', 'Margin-risk data quality',
      'Margin-risk freshness', 'Calculated equity ratio', 'Estimated maintenance state',
      'Eligible collateral source', 'Assumed eligible collateral', 'Estimated initial margin requirement',
      'Estimated maintenance requirement', 'Estimated concentration add-on',
      'Estimated maintenance buffer', 'Estimated stop-out buffer', 'Estimated margin-call buffer',
      'Estimated stop-out buffer share', 'Estimated daily borrowing cost',
      'Estimated annual borrowing cost', 'Configured annual borrowing rate',
      'Refresh margin intelligence', 'Close margin intelligence',
      'Switch to 7d', 'Lock 14d Best', 'Invert Comparison',
      'Portfolio context changed while the AI response was being prepared. No changes were made. Run the request again.',
      'Select or mention an active stock before requesting an AI simulation, comparison, or quote.'
    ];
    for (const value of copy) expect(translateText(value, 'ru'), value).not.toBe(value);
  });

  it('localizes the cited-source heading used by Margin Intelligence', () => {
    expect(formatMarginSourcesHeading(3, 'ru')).toBe('Цитируемые источники (3)');
    expect(formatMarginSourcesHeading(3)).toBe('Sources cited (3)');
  });

  it('localizes Margin risk and financial-summary copy with dynamic values', () => {
    expect(translateText('Margin risk and account equity', 'ru')).toBe('Маржинальный риск и собственный капитал счёта');
    expect(translateText('Estimate assumes the configured {threshold}% stop-out equity threshold and that the full allocated cushion qualifies as collateral. Actual broker requirements may differ.', 'ru'))
      .toContain('{threshold}%');
    expect(translateText('Estimated from portfolio equity and configured thresholds: {maintenance}% maintenance equity and {stopOut}% stop-out equity. Not a live broker risk indicator.', 'ru'))
      .toContain('{maintenance}%');
    expect(translateText('{value}% reference', 'ru').replace('{value}', '40')).toBe('Ориентир 40%');
    expect(translateText('Show {count} tranches', 'ru').replace('{count}', '7')).toBe('Показать лоты: 7');
    expect(translateText('View live market depth for {ticker}', 'ru').replace('{ticker}', 'GOOGL')).toBe('Открыть стакан заявок для GOOGL');
    expect(translateText('per day', 'ru')).toBe('в день');
  });

  it('localizes ticker market-volume labels and context', () => {
    expect(translateText('Volume', 'ru')).toBe('Объём');
    expect(translateText('Vol.', 'ru')).toBe('Объём');
    expect(translateText('Daily volume', 'ru')).toBe('За день');
    expect(translateText('Daily price movement details', 'ru')).toBe('Детали дневного движения цены');
    expect(translateText('Click to view quote source and freshness', 'ru'))
      .toBe('Нажмите, чтобы посмотреть источник котировки и её актуальность');
    expect(translateText('Ticker market data', 'ru')).toBe('Рыночные данные по тикеру');
    expect(translateText('Daily traded value reported by the data provider in USD.', 'ru'))
      .toBe('Денежный объём торгов за день в USD по данным поставщика.');
    expect(translateText('shares', 'ru')).toBe('акций');
    expect(translateText('Daily share volume reported by the data provider.', 'ru'))
      .toBe('Количество акций, проторгованных за день, по данным поставщика.');
    expect(translateText('upside to target', 'ru')).toBe('рост до целевой цены');
    expect(translateText('below current price', 'ru')).toBe('ниже текущей цены');
    expect(translateText('At current price', 'ru')).toBe('на уровне текущей цены');
    expect(translateText('Current price unavailable', 'ru')).toBe('Текущая цена недоступна');
    expect(translateText('Analysts', 'ru')).toBe('Аналитики');
    expect(translateText('Ticker market context', 'ru')).toBe('Рыночные данные по тикерам');
  });

  it('localizes the live-only Market Depth modal and status states in Russian', () => {
    const marketDepthCopy = [
      'TradeNet · Order Book', 'Market Depth',
      'Authenticated live book · read-only · depth availability depends on TradeNet support for this instrument and session',
      'Live', 'Connected · awaiting data', 'Connecting…', 'Disconnected', 'Stream error',
      'Opening the authenticated live book stream…',
      'Connection interrupted. Reconnecting to the live Market Depth stream…',
      'The live stream is connected. Waiting for the first TradeNet depth update…',
      'No live Market Depth data is available.', 'Retry connection', 'Last depth update',
      'Best bid', 'Best ask', 'Visible size', 'Book balance', 'Visible size imbalance',
      'Price-grouped liquidity ladder', 'Buyers · bids', 'Sellers · asks', 'Detailed level table',
      'Bid liquidity ladder', 'Ask liquidity ladder', 'Ladder rows per side', 'TradeNet feed level',
      'Feed level is provider metadata; the subscription does not request a specific number of rows.', 'All',
      'Displayed size is the quantity visible in this live book, not total exchange liquidity. Rows at identical prices are combined.',
      'Visible levels:', 'TradeNet reported book depth:', 'total positions in the combined book', 'Changes captured:',
      'TradeNet returned only one bid price and one ask price in this snapshot. This view combines orders at identical prices and displays every distinct price level received. Contact Freedom Broker to check whether deeper market-data access is available for this symbol.',
      'Current provider rows:', 'First payload:', 'raw rows', 'accepted', 'ignored', 'Initial provider depth:'
    ];
    for (const copy of marketDepthCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });

  it('localizes transaction journal backup and cloud restore conflicts', () => {
    expect(translateText('Backup transaction history conflicts with this device or is not supported.', 'ru'))
      .toBe('История транзакций резервной копии конфликтует с данными этого устройства или имеет неподдерживаемый формат.');
    expect(translateText('Cloud portfolio could not be merged because its transaction journal conflicts with this device. The local state was preserved.', 'ru'))
      .toBe('Не удалось объединить облачный портфель: журнал транзакций конфликтует с данными этого устройства. Локальное состояние сохранено.');
  });


  it('defaults to English', () => {
    expect(getAppLanguage()).toBe('en');
    expect(translateText('Sign out')).toBe('Sign out');
  });

  it('localizes the role-specific automatic refresh descriptions', () => {
    expect(translateText(
      'Quotes, portfolio cloud state, broker recovery data, trades, orders, cashflows and Closed History refresh on the selected interval. Returning to the app refreshes all data immediately.',
      'ru'
    )).toContain('Котировки, состояние портфеля в облаке, резервные данные брокера, сделки, заявки, денежные операции и история закрытых сделок обновляются с выбранным интервалом.');
    expect(translateText(
      'Your assigned holdings, LOTS history and their market quotes refresh at the selected interval. Returning to the app refreshes them immediately.',
      'ru'
    )).toContain('Назначенные вам активы, история ЛОТОВ и их рыночные котировки обновляются с выбранным интервалом.');
  });

  it('localizes the full portfolio sync button and outcome messages', () => {
    expect(translateText('Mandatory automatic portfolio sync interval', 'ru')).toBe('Обязательный интервал автоматической синхронизации портфеля');
    expect(translateText('Sync portfolio', 'ru')).toBe('Синхронизировать портфель');
    expect(translateText('Quotes, portfolio cloud state, broker recovery data, trades, orders, cashflows and Closed History refresh on the selected interval. Returning to the app refreshes all data immediately.', 'ru'))
      .toContain('Котировки, состояние портфеля в облаке, резервные данные брокера, сделки, заявки, денежные операции и история закрытых сделок обновляются с выбранным интервалом.');

    expect(translateText('Portfolio sync completed.', 'ru')).toBe('Синхронизация портфеля завершена.');
    expect(translateText('Portfolio sync completed with issues. Check the activity log.', 'ru'))
      .toBe('Синхронизация портфеля завершена не полностью. Проверьте журнал действий.');
    expect(translateText('Could not sync portfolio. Check your connection and try again.', 'ru'))
      .toBe('Не удалось синхронизировать портфель. Проверьте подключение и повторите попытку.');
  });

  it('translates Balance background sync states into Russian', () => {
    expect(translateText('Refreshing balance…', 'ru')).toBe('Обновление баланса…');
    expect(translateText('Syncing…', 'ru')).toBe('Синхронизация…');
    expect(translateText('Retry balance refresh', 'ru')).toBe('Повторить обновление баланса');
  });

  it('localizes Market Insights refresh and recovery actions', () => {
    expect(translateText('Failed to load insights: ', 'ru')).toBe('Не удалось загрузить рыночную аналитику: ');
    expect(translateText('Refresh market data', 'ru')).toBe('Обновить рыночные данные');
    expect(translateText('Retry market data refresh', 'ru')).toBe('Повторить обновление рыночных данных');
    expect(translateText('Refresh failed; showing previously loaded market data.', 'ru'))
      .toBe('Не удалось обновить данные; показаны ранее загруженные рыночные данные.');
    expect(translateText('Refresh failed; showing previously loaded events.', 'ru'))
      .toBe('Не удалось обновить события; показаны ранее загруженные данные.');
    expect(translateText('Refresh failed; showing previously loaded daily history.', 'ru'))
      .toBe('Не удалось обновить историю; показаны ранее загруженные данные.');
  });

  it('localizes all remaining Market Insights status labels and provider sentiment', () => {
    expect(translateText('Failed to load news:', 'ru')).toBe('Не удалось загрузить новости:');
    expect(translateText('Est:', 'ru')).toBe('Прогноз:');
    expect(translateText('Act:', 'ru')).toBe('Факт:');
    expect(translateText('Bullish', 'ru')).toBe('Бычий');
    expect(translateText('Bearish', 'ru')).toBe('Медвежий');
    expect(translateText('Neutral', 'ru')).toBe('Нейтральный');
    expect(translateText('Stocktwits unavailable: connection lost', 'ru')).toBe('Stocktwits недоступен: connection lost');
  });

  it('localizes Market Insights article controls and dynamic accessible headlines', () => {
    const expected: Array<[string, string]> = [
      ['Read full article ↗', 'Читать статью полностью ↗'],
      ['Untitled article', 'Статья без названия'],
      ['Company news articles', 'Новости компаний'],
      ['Refresh company news', 'Обновить новости компании'],
      ['Market insight categories', 'Категории рыночной аналитики'],
      ['Refresh Stocktwits messages', 'Обновить сообщения Stocktwits'],
      ['Stocktwits messages', 'Сообщения Stocktwits'],
      ['Close news article', 'Закрыть новость'],
      ['Open Stocktwits ↗', 'Открыть Stocktwits ↗']
    ];

    for (const [english, russian] of expected) {
      expect(translateText(english, 'ru'), english).toBe(russian);
    }
    expect(translateText('Read news: Smoke Test Market Update', 'ru'))
      .toBe('Читать новость: Smoke Test Market Update');
    expect(translateText('Read news: Untitled article', 'ru'))
      .toBe('Читать новость: Статья без названия');
  });

  it('localizes unpriced cash holding guidance', () => {
    expect(translateText('Unpriced holdings', 'ru')).toBe('Позиции без котировки');
    expect(translateText('Their market value and allocation are unavailable until a valid quote is received.', 'ru'))
      .toBe('Их рыночная стоимость и доля распределения недоступны до получения действительной котировки.');
    expect(translateText('Priced market value', 'ru')).toBe('Рыночная стоимость позиций с котировкой');
  });

  it('localizes the administrator equity badge description', () => {
    expect(translateText('Current portfolio equity from available market quotes and broker cash balance.', 'ru'))
      .toBe('Текущий капитал портфеля по доступным рыночным котировкам и денежному балансу брокера.');
  });

  it('localizes unavailable margin valuation guidance', () => {
    expect(translateText('Unrealized return unavailable', 'ru')).toBe('Нереализованная доходность недоступна');
    expect(translateText('Unpriced positions', 'ru')).toBe('Позиции без котировки');
    expect(translateText('Market valuation incomplete', 'ru')).toBe('Рыночная оценка неполная');
    expect(translateText('Margin risk estimate unavailable until every holding has a valid market quote.', 'ru'))
      .toBe('Оценка маржинального риска недоступна, пока для всех активов не получены корректные рыночные котировки.');
  });

  it('localizes portfolio quote coverage labels', () => {
    expect(translateText('Fresh', 'ru')).toBe('Свежие');
    expect(translateText('Stale', 'ru')).toBe('Устарело');
    expect(translateText('Delayed', 'ru')).toBe('С задержкой');
    expect(translateText('Time unknown', 'ru')).toBe('Время неизвестно');
    expect(translateText('Not fetched', 'ru')).toBe('Не получено');
    expect(translateText('Margin quote coverage', 'ru')).toBe('Покрытие котировками маржинальных позиций');
    expect(translateText('No margin positions', 'ru')).toBe('Нет маржинальных позиций');
  });

  it('localizes verified cloud encryption migration warnings and retry controls', () => {
    expect(translateText('Migrating…', 'ru')).toBe('Выполняется миграция…');
    expect(translateText('Retry encryption migration', 'ru')).toBe('Повторить миграцию шифрования');
    expect(translateText('Cloud encryption upgrade could not be verified. Your local portfolio is safe; retry cloud sync.', 'ru'))
      .toBe('Не удалось проверить переход на новое шифрование облака. Локальный портфель сохранён; повторите облачную синхронизацию.');
    expect(translateText('Closed History encryption upgrade could not be verified. Your saved history is still available; retry the migration.', 'ru'))
      .toBe('Не удалось проверить переход на новое шифрование истории сделок. Сохранённая история доступна; повторите миграцию.');
  });

  it('localizes portfolio persistence failures', () => {
    expect(translateText('Could not save portfolio changes. The current portfolio remains open; export a backup before reloading.', 'ru'))
      .toBe('Не удалось сохранить изменения портфеля. Текущий портфель остаётся открытым; экспортируйте резервную копию перед перезагрузкой.');
  });

  it('localizes valuation warnings and the cloud conflict recovery path', () => {
    expect(translateText(
      'Cloud data changed on another device. Export this device’s backup, pull the latest shared state, reconcile your changes, then sync again.',
      'ru'
    )).toContain('изменились на другом устройстве');
    expect(translateText(
      'Scenario interpretation is provisional because one or more account balances or quotes are stale, delayed, or lack a verified observation time.',
      'ru'
    )).toContain('Интерпретация сценария предварительная');
    expect(translateText('Quote sources and observation times', 'ru')).toBe('Источники котировок и время наблюдения');
  });

  it('localizes cost-basis sale rejection messaging into Russian', () => {
    expect(translateText(
      'Sale blocked because purchase lots are missing or inconsistent. Reconcile the cost basis before selling.',
      'ru'
    )).toBe('Продажа заблокирована: данные о покупках отсутствуют или противоречат друг другу. Восстановите себестоимость позиции перед продажей.');
  });

  it('translates known UI copy into Russian and leaves unknown text unchanged', () => {
    expect(translateText('Portfolio market', 'ru')).toBe('Рынок портфеля');
    expect(translateText('Your market', 'ru')).toBe('Ваш рынок');
    expect(translateText('US equities', 'ru')).toBe('Акции США');
    expect(translateText('Market open', 'ru')).toBe('Рынок открыт');
    expect(translateText('Market closed', 'ru')).toBe('Рынок закрыт');
    expect(translateText('Market Open', 'ru')).toBe('Рынок открыт');
    expect(translateText('Market Closed', 'ru')).toBe('Рынок закрыт');
    expect(translateText('Market Pre-market', 'ru')).toBe('До открытия рынка');
    expect(translateText('Market After-hours', 'ru')).toBe('После закрытия рынка');
    expect(translateText('Market Unavailable', 'ru')).toBe('Статус рынка недоступен');
    expect(translateText('Pre-market', 'ru')).toBe('Премаркет');
    expect(translateText('Pre-market session', 'ru')).toBe('Предторговая сессия');
    expect(translateText('Regular session', 'ru')).toBe('Основная сессия');
    expect(translateText('After-hours trading', 'ru')).toBe('Торги после закрытия');
    expect(translateText('Overnight', 'ru')).toBe('Ночная сессия');
    expect(translateText('Overnight trading session', 'ru')).toBe('Ночная торговая сессия');
    expect(translateText('Overnight session in {time}', 'ru')).toBe('До ночной сессии: {time}');
    expect(translateText('Pre-market in {time}', 'ru')).toBe('До премаркета: {time}');
    expect(translateText('Mixed status', 'ru')).toBe('Разные статусы бирж');
    expect(translateText('Exchanges differ', 'ru')).toBe('Биржи: разные статусы');
    expect(translateText('Status unavailable', 'ru')).toBe('Статус недоступен');
    expect(translateText('After-hours', 'ru')).toBe('После закрытия');
    expect(translateText('Premarket', 'ru')).toBe('Премаркет');
    expect(translateText('Market', 'ru')).toBe('Рынок открыт');
    expect(translateText('Postmarket', 'ru')).toBe('Постмаркет');
    expect(translateText('Unavailable', 'ru')).toBe('Недоступно');
    expect(translateText('Updated at', 'ru')).toBe('Обновлено');
    expect(translateText('Market status unavailable', 'ru')).toBe('Статус рынка недоступен');
    expect(translateText('Market Closed', 'ru')).toBe('Рынок закрыт');
    expect(translateText('Checking market…', 'ru')).toBe('Проверка состояния рынка…');
    expect(translateText('Loading market status', 'ru')).toBe('Загрузка статуса рынка');
    expect(translateText('Refresh failed', 'ru')).toBe('Ошибка обновления');
    expect(translateText('User management', 'ru')).toBe('Управление пользователями');
    expect(translateText('Settings', 'ru')).toBe('Настройки');
    expect(translateText('Unknown market symbol', 'ru')).toBe('Unknown market symbol');
    expect(translateText('Cash-funded stock holdings', 'ru')).toBe('Акции, приобретённые за денежные средства');
    expect(translateText('Active tranches and guest assignments', 'ru')).toBe('Активные лоты и назначения гостям');
    expect(translateText('User management table', 'ru')).toBe('Таблица управления пользователями');
  });

  it('localizes the keyboard-scrollable guest assignment table region', () => {
    setAppLanguage('ru');
    const region = h('div', {
      role: 'region',
      'aria-label': 'Stock history table',
      tabindex: 0
    });
    expect(region.props.role).toBe('region');
    expect(region.props['aria-label']).toBe('Таблица истории акций');
    expect(region.props.tabindex).toBe(0);
  });

  it('translates text and accessible labels when Preact nodes are created', () => {
    setAppLanguage('ru');
    const vnode = h('button', { title: 'Settings', 'aria-label': 'Settings' }, 'Settings');
    expect(vnode.props.children).toBe('Настройки');
    expect(vnode.props.title).toBe('Настройки');
    expect(vnode.props['aria-label']).toBe('Настройки');
  });

  it('translates dynamic accessibility labels, update text, and quantity counters', () => {
    expect(translateText('Updated 4m ago', 'ru')).toBe('Обновлено 4m ago');
    expect(translateText('Read news: Apple announces results', 'ru')).toBe('Читать новость: Apple announces results');
    expect(translateText('Stocktwits unavailable: Network error', 'ru')).toBe('Stocktwits недоступен: Network error');
    expect(translateText('Assigned stock value: ≥$1,200', 'ru')).toBe('Стоимость назначенных акций: ≥$1,200');
    expect(translateText('3 tranches', 'ru')).toBe('3 лота');
    expect(translateText('2 records', 'ru')).toBe('2 записи');
    expect(translateText('Show 4 tranches', 'ru')).toBe('Показать 4 лота');
    for (const [count, expected] of [
      [1, '1 лот'],
      [2, '2 лота'],
      [4, '4 лота'],
      [5, '5 лотов'],
      [11, '11 лотов'],
      [21, '21 лот']
    ] as const) {
      expect(translateText(`${count} tranches`, 'ru')).toBe(expected);
    }
    expect(translateText('Price per share', 'ru')).toBe('Цена за акцию');
  });

  it('localizes incomplete open-lot projection guidance', () => {
    expect(translateText('NET and fee projections are unavailable because open lots are incomplete or do not match saved position quantities. Reconcile cost basis before relying on projected returns.', 'ru')).toBe(
      'Прогноз чистого результата и комиссий недоступен: открытые лоты неполные или их количество не совпадает с сохранённым количеством акций. Сверьте себестоимость перед использованием прогнозируемой доходности.'
    );
  });

  it('localizes dynamic projection, sync, and risk labels', () => {
    expect(translateText('Synced: 12:30 PM', 'ru')).toBe('Синхронизировано: 12:30 PM');
    expect(translateText('Rows 1–8 of 16', 'ru')).toBe('Строки 1–8 из 16');
    expect(translateText('Page 2 of 4', 'ru')).toBe('Страница 2 из 4');
    expect(translateText('EOW · +3d', 'ru')).toBe('До конца недели · +3 дн.');
    expect(translateText('NTD · +1d', 'ru')).toBe('Следующий торговый день · +1 дн.');
    expect(translateText('Position value 90.00 (already10.0% below trigger)', 'ru')).toBe('Стоимость позиции 90.00 (уже на 10.0% ниже порога)');
  });

  it('localizes TradeNet history recovery and accessible table copy', () => {
    expect(translateText('TradeNet refresh failed. Showing saved history, which may be out of date.', 'ru'))
      .toBe('Не удалось обновить историю TradeNet. Показана сохранённая история, которая может быть устаревшей.');
    expect(translateText('Retry TradeNet history', 'ru')).toBe('Повторить загрузку истории TradeNet');
    expect(translateText('Refreshing TradeNet history…', 'ru')).toBe('Обновление истории TradeNet…');
    expect(translateText('Retrying…', 'ru')).toBe('Повторная попытка…');
    expect(translateText('Closed trade history with ticker, closing date, quantity, duration, fees, commissions, and net profit.', 'ru'))
      .toBe('История закрытых сделок с тикером, датой закрытия, количеством акций, сроком удержания, сборами, комиссиями и чистой прибылью.');
  });

  it('localizes the data-loss consequences of manual cloud pull and full reset', () => {
    expect(translateText("Pull cloud replaces this device's local portfolio with the shared KV cloud snapshot. Changes that have not synced can be lost.", 'ru'))
      .toBe('Загрузка из облака заменяет локальный портфель на этом устройстве общей версией из облака KV. Несинхронизированные изменения могут быть потеряны.');
    expect(translateText("Reset deletes saved portfolio and history data from this device and KV cloud. TradeNet records held by the broker are not deleted.", 'ru'))
      .toBe('Сброс удаляет сохранённые данные портфеля и историю на этом устройстве и в облаке KV. Записи TradeNet у брокера не удаляются.');
    expect(translateText("Export a JSON backup before pulling cloud state or resetting the portfolio.", 'ru'))
      .toBe('Перед загрузкой из облака или сбросом портфеля экспортируйте резервную копию JSON.');
    expect(translateText("Pulling cloud will replace this device's local portfolio with the shared KV cloud snapshot. Any changes that have not synced can be lost. Export a JSON backup first if you may need them. Continue?", 'ru'))
      .toBe('Загрузка из облака заменит локальный портфель на этом устройстве общей версией из облака KV. Несинхронизированные изменения могут быть потеряны. Сначала экспортируйте резервную копию JSON, если эти данные могут понадобиться. Продолжить?');
  });

  it('localizes account-deletion scope, verified cleanup results and external-copy limitations', () => {
    expect(translateText('Their server-side guest projection and assignment history will be deleted if present. Tenant memberships and grants will be revoked if present. Local copies and external backups on other devices are not remotely erased.', 'ru'))
      .toBe('Серверная проекция гостевой учётной записи и история назначений будут удалены, если они существуют. Членство в организациях и разрешения будут отозваны, если они существуют. Локальные копии и внешние резервные копии на других устройствах не удаляются удалённо.');
    expect(translateText('Their sessions and tenant memberships will be revoked. The shared owner portfolio is not deleted. A separate tenant owner account cannot be deleted until the tenant is transferred or archived. Local copies and external backups on other devices are not remotely erased.', 'ru'))
      .toBe('Сеансы этой учётной записи и членство в организациях будут отозваны. Общий портфель владельца не удаляется. Учётную запись владельца отдельной организации нельзя удалить, пока организация не будет передана другому владельцу или архивирована. Локальные копии и внешние резервные копии на других устройствах не удаляются удалённо.');
    expect(translateText('Account deleted.', 'ru')).toBe('Учётная запись удалена.');
    expect(translateText('Guest projection and its assignment history deleted.', 'ru')).toBe('Проекция гостевой учётной записи и история её назначений удалены.');
    expect(translateText('All account sessions revoked.', 'ru')).toBe('Все сеансы учётной записи отозваны.');
    expect(translateText('Tenant memberships and grants revoked.', 'ru')).toBe('Членство и разрешения в организациях отозваны.');
    expect(translateText('Local copies and external backups are not remotely erased.', 'ru')).toBe('Локальные копии и внешние резервные копии не удаляются удалённо.');
    expect(translateText('The account deletion response was invalid. Refresh the account list before retrying.', 'ru'))
      .toBe('Ответ об удалении учётной записи некорректен. Обновите список учётных записей перед повторной попыткой.');
    expect(translateText('This account owns a separate tenant. Transfer or archive that tenant before deleting its owner.', 'ru'))
      .toBe('Эта учётная запись является владельцем отдельной организации. Перед удалением владельца передайте организацию другому владельцу или архивируйте её.');
    expect(translateText('The account directory is unavailable; no changes were made.', 'ru'))
      .toBe('Каталог учётных записей недоступен; изменения не внесены.');
    expect(translateText('Tenant access records are unavailable or require recovery; no account data was deleted.', 'ru'))
      .toBe('Данные о доступе к организациям недоступны или требуют восстановления; данные учётной записи не удалены.');
    expect(translateText('Tenant access revision is exhausted; no account data was deleted.', 'ru'))
      .toBe('Исчерпан номер ревизии доступа к организации; данные учётной записи не удалены.');
    expect(translateText('Could not delete user.', 'ru')).toBe('Не удалось удалить пользователя.');
    expect(translateText('This action cannot be undone.', 'ru'))
      .toBe('Это действие нельзя отменить.');
  });

  it('clarifies that full reset does not delete broker-side TradeNet records', () => {
    expect(translateText(
      'Reset the terminal to a blank slate? This clears saved portfolio and history data locally and in KV cloud. It does not delete TradeNet records held by the broker; those read-only records may reappear when broker history is refreshed.',
      'ru'
    )).toBe('Сбросить терминал до пустого состояния? Сохранённые данные портфеля и история будут удалены локально и из облака KV. Записи TradeNet у брокера не удаляются; эта история доступна только для чтения и может появиться снова после обновления данных брокера.');
  });

  it('localizes full-reset history confirmation and failure messages', () => {
    expect(translateText('[System]: Closed trade history cleared from KV cloud.', 'ru'))
      .toBe('История закрытых сделок очищена в облаке KV.');
    expect(translateText('The portfolio was reset in memory, but some local data could not be cleared. Check browser storage before reloading.', 'ru'))
      .toBe('Портфель сброшен в памяти, но не удалось очистить часть локальных данных. Проверьте хранилище браузера перед перезагрузкой.');
    expect(translateText('The portfolio was reset locally, but cloud closed history could not be cleared. Restore cloud access and retry the reset.', 'ru'))
      .toBe('Портфель сброшен локально, но не удалось очистить историю сделок в облаке. Восстановите доступ к облаку и повторите сброс.');
  });

  it('localizes the guest LOTS workspace and assignment history', () => {
    expect(translateText('LOTS', 'ru')).toBe('ЛОТЫ');
    expect(translateText('Your cash-funded purchase allocations, including completed and removed assignments', 'ru'))
      .toBe('Ваши покупки за собственные средства, включая завершённые и снятые с назначения лоты');
    expect(translateText('Open cost basis', 'ru')).toBe('Себестоимость открытых лотов');
    expect(translateText('Open market value', 'ru')).toBe('Рыночная стоимость открытых лотов');
    expect(translateText('All statuses', 'ru')).toBe('Все статусы');
    expect(translateText('Date', 'ru')).toBe('Дата');
    expect(translateText('Date from', 'ru')).toBe('Дата с');
    expect(translateText('Date to', 'ru')).toBe('Дата по');
    expect(translateText('Value', 'ru')).toBe('Стоимость');
    expect(translateText('Net P&L', 'ru')).toBe('Чистая прибыль/убыток');
    expect(translateText('No assignments match these filters.', 'ru'))
      .toBe('Нет назначений, соответствующих выбранным фильтрам.');
    expect(translateText("Value shows current market value for open tranches and gross sale proceeds for closed trades. Net P&L appears only when the closed trade's net result is available.", 'ru'))
      .toBe('В столбце «Стоимость» показана текущая рыночная стоимость открытых лотов и валовая выручка от продажи закрытых сделок. Чистая прибыль/убыток отображается только при наличии итоговых данных закрытой сделки.');
  });

  it('localizes dynamic record counts, unassigned rows, and risk buffers', () => {
    expect(translateText('2 / 8 records', 'ru')).toBe('2 / 8 записей');
    expect(translateText('1 / 1 records', 'ru')).toBe('1 / 1 запись');
    expect(translateText('· 5 unassigned', 'ru')).toBe('· Без назначения: 5');
    expect(translateText('42.5% buffer', 'ru')).toBe('Запас: 42.5%');
  });

  it('localizes guest workspace tooltips and loading states', () => {
    expect(translateText('Partial value: holdings without a valid market quote are excluded.', 'ru'))
      .toBe('Частичная стоимость: активы без корректной рыночной котировки не учитываются.');
    expect(translateText('Current market value of your assigned cash-funded stocks.', 'ru'))
      .toBe('Текущая рыночная стоимость назначенных вам акций, приобретённых за денежные средства.');
    expect(translateText('Loading your assigned tranche history…', 'ru'))
      .toBe('Загрузка истории назначенных вам лотов…');
    expect(translateText('Workspace navigation','ru')).toBe('Навигация по разделам');
  });

  it('localizes remaining authentication, guest balance, and trade-history copy', () => {
    expect(translateText('Authentication failed.', 'ru')).toBe('Не удалось пройти аутентификацию.');
    expect(translateText('Could not load guest accounts.', 'ru')).toBe('Не удалось загрузить список гостевых учётных записей.');
    expect(translateText('Loading guest name', 'ru')).toBe('Загрузка имени гостя');
    expect(translateText('Loading holdings, trade activity and account allocations…', 'ru'))
      .toBe('Загрузка активов, истории сделок и распределения по счетам…');
    expect(translateText('No stocks are assigned to your account yet.', 'ru')).toBe('В вашей учётной записи пока нет назначенных акций.');
    expect(translateText('Market quote unavailable. Market value and unrealized P/L will appear when a valid quote is received.', 'ru'))
      .toBe('Рыночная котировка недоступна. Рыночная стоимость и нереализованная прибыль/убыток появятся после получения корректной котировки.');
    expect(translateText('Restoring saved trade history and loading the latest Freedom activity…', 'ru'))
      .toBe('Восстановление сохранённой истории сделок и загрузка последних операций Freedom…');
    expect(translateText('Known net P&L', 'ru')).toBe('Чистая прибыль/убыток по известным сделкам');
  });

  it('localizes dynamic margin position-review labels', () => {
    expect(translateText('AAPL · Position Review', 'ru')).toBe('AAPL · Анализ маржинальной позиции');
    expect(translateText('No active margin position was found for NVDA. Select an active margin ticker and try again.', 'ru'))
      .toBe('Не найдена активная маржинальная позиция NVDA. Выберите активный маржинальный тикер и повторите попытку.');
  });

  it('localizes active-order refresh warnings', () => {
    expect(translateText('Freedom active orders are unavailable — existing position targets are unchanged.', 'ru'))
      .toBe('Активные заявки Freedom недоступны — целевые цены позиций оставлены без изменений.');
    expect(translateText('[Freedom Warning] Active-order refresh failed; existing position targets were left unchanged.', 'ru'))
      .toBe('[Предупреждение Freedom] Не удалось обновить активные заявки; целевые цены позиций оставлены без изменений.');
  });

  it('localizes remaining broker and portfolio error messages', () => {
    expect(translateText('Unknown cashflow processing error.', 'ru')).toBe('Неизвестная ошибка обработки денежных потоков.');
    expect(translateText('Automatic Freedom cashflow sync failed: Network error', 'ru'))
      .toBe('Не удалось автоматически синхронизировать денежные потоки Freedom: Network error');
    expect(translateText('Unable to load active TradeNet orders: Timeout', 'ru'))
      .toBe('Не удалось загрузить активные заявки TradeNet: Timeout');
    expect(translateText('Something went wrong.', 'ru')).toBe('Что-то пошло не так.');
    expect(translateText('Portfolio-wide Margin Review', 'ru')).toBe('Обзор маржинального портфеля');
    expect(translateText('MARKET TOOLS', 'ru')).toBe('РЫНОЧНЫЕ ИНСТРУМЕНТЫ');
    expect(translateText('Analyze', 'ru')).toBe('Анализ');
    expect(translateText('Portfolio Review', 'ru')).toBe('Обзор портфеля');
    expect(translateText('Review recent news and risk across all margin positions with Gemini', 'ru'))
      .toBe('Анализ свежих новостей и рисков по всем маржинальным позициям с Gemini');
    expect(translateText('Review recent news and margin-position risks with Gemini', 'ru'))
      .toBe('Анализ свежих новостей и рисков маржинальной позиции с Gemini');
    expect(translateText('External market research links', 'ru')).toBe('Внешние ссылки для анализа рынка');
    expect(translateText('Untitled news item', 'ru')).toBe('Новость без заголовка');
  });

  it('localizes market-status badges, external links, and portfolio valuation summaries', () => {
    expect(translateText('ERROR', 'ru')).toBe('ОШИБКА');
    expect(translateText('INFO', 'ru')).toBe('ИНФО');
    expect(translateText('BROKER', 'ru')).toBe('БРОКЕР');
    expect(translateText('BALANCE', 'ru')).toBe('БАЛАНС');
    expect(translateText('TV Chart', 'ru')).toBe('График TradingView');
    expect(translateText('TV Ideas', 'ru')).toBe('Идеи TradingView');
    expect(translateText('Open AAPL on TV Chart in a new tab', 'ru'))
      .toBe('Открыть AAPL через График TradingView в новой вкладке');
    expect(translateText('Latest portfolio quote · Updated 1m ago', 'ru'))
      .toBe('Последняя котировка портфеля · Обновлено 1m ago');
    expect(translateText('$12,000 | Across 2 Assets', 'ru')).toBe('$12,000 | По 2 активам');
    expect(translateText('AAPL: 10sh @ PT $200 | MSFT: 5sh @ PT $450', 'ru'))
      .toBe('AAPL: 10 акц. @ ЦУ $200 | MSFT: 5 акц. @ ЦУ $450');
  });

  it('localizes remaining market-data hints and computed margin-risk summaries', () => {
    expect(translateText('Check that FREEDOM_PUBLIC_KEY and FREEDOM_PRIVATE_KEY are configured as Cloudflare Worker secrets. Never expose the private key in browser code.', 'ru'))
      .toBe('Проверьте, что FREEDOM_PUBLIC_KEY и FREEDOM_PRIVATE_KEY заданы как секреты Cloudflare Worker. Никогда не раскрывайте закрытый ключ в клиентском коде.');
    expect(translateText('TBD', 'ru')).toBe('Пока неизвестно');
    expect(translateText('No margin debt', 'ru')).toBe('Нет маржинального долга');
    expect(translateText('negative equity', 'ru')).toBe('отрицательный собственный капитал');
    expect(translateText('Healthy · 75.0% equity (25.0% maintenance)', 'ru'))
      .toBe('Норма · 75.0% собственного капитала (25.0% по нормативу поддерживающей маржи)');
    expect(translateText('Elevated · 32.0% equity (25.0% maintenance)', 'ru'))
      .toBe('Повышенный риск · 32.0% собственного капитала (25.0% по нормативу поддерживающей маржи)');
  });

  it('localizes application status and backup feedback while preserving file names', () => {
    expect(translateText('Only administrators can reset the portfolio.', 'ru'))
      .toBe('Только администраторы могут сбрасывать портфель.');
    expect(translateText('[System]: Live market quotes refreshed for 4 assets.', 'ru'))
      .toBe('[Система]: Обновлены актуальные рыночные котировки для 4 активов.');
    expect(translateText('[Backup]: Exported state to portfolio.json.', 'ru'))
      .toBe('[Резервная копия]: Состояние экспортировано в файл portfolio.json.');
    expect(translateText('[Backup Import]: Imported backup.json into this browser. Check KV cloud status for sync results.', 'ru'))
      .toBe('[Импорт резервной копии]: Файл backup.json импортирован в этот браузер. Проверьте состояние синхронизации с облаком KV.');
    expect(translateText('[Guest Portfolio Sync Error]: Assigned holdings and history could not be refreshed.', 'ru'))
      .toBe('Ошибка синхронизации гостевого портфеля: Не удалось обновить назначенные активы и историю.');
  });

  it('localizes detailed portfolio execution and synchronization logs', () => {
    expect(translateText('[Guest Portfolio Sync Error]: Assigned holdings and history could not be refreshed.', 'ru'))
      .toBe('Ошибка синхронизации гостевого портфеля: Не удалось обновить назначенные активы и историю.');
    expect(translateText('[Warning]: No quotes updated during batch fetch.', 'ru'))
      .toBe('[Предупреждение]: Не удалось обновить ни одной котировки в пакетном запросе.');
    expect(translateText('[Settings Error]: Could not load saved broker assumptions (network). Using defaults.', 'ru'))
      .toBe('[Ошибка настроек]: Не удалось загрузить сохранённые параметры брокера (network). Используются значения по умолчанию.');
  });

  it('localizes retained Market Tools calculation summaries', () => {
    expect(translateText('[EXIT COMPARISON: AAPL]', 'ru'))
      .toBe('[СРАВНЕНИЕ ВАРИАНТОВ ВЫХОДА: AAPL]');
    expect(translateText('[BUY MORE: MSFT]', 'ru')).toBe('[ДОПОЛНИТЕЛЬНАЯ ПОКУПКА: MSFT]');
    expect(translateText('Today · $190.00 → +$100.00 net P&L · BEST', 'ru'))
      .toBe('Сегодня · $190.00 → +$100.00 чистая прибыль/убыток · ЛУЧШИЙ');
    expect(translateText('BEST: today at $190.00 · +$100.00 net', 'ru'))
      .toBe('ЛУЧШИЙ: сегодня по цене $190.00 · +$100.00 чистыми');
    expect(translateText('Fees included: buy commission, sell commission, estimated margin interest.', 'ru'))
      .toBe('Учтённые расходы: комиссия за покупку, комиссия за продажу, расчётные проценты по марже.');
    expect(translateText('Today vs 14 Days', 'ru')).toBe('сегодня и 14 дн.');
    expect(translateText('Hypothetical projection after buying +5 shares at $180.00 · no order placed', 'ru'))
      .toBe('Гипотетический прогноз после покупки +5 акций по цене $180.00 · ордер не отправляется.');
    expect(translateText('NOW Net', 'ru')).toBe('Чистый результат сейчас');
    expect(translateText('Total Fee Friction', 'ru')).toBe('Общие комиссии и расходы');
    expect(translateText('Estimate only · no portfolio changes.', 'ru'))
      .toBe('Только оценка · портфель не изменяется.');
  });

  it('localizes Guest LOTS mixed status and valuation explanation', () => {
    expect(translateText('Mixed', 'ru')).toBe('Смешанный');
    expect(translateText(
      "Value shows current market value for open tranches and sale proceeds for closed trades. Net P&L appears only when the closed trade's net result is available.",
      'ru'
    )).toBe('Стоимость показывает текущую рыночную стоимость открытых лотов и выручку от закрытых сделок. Чистая прибыль или убыток отображается только при наличии итогового результата закрытой сделки.');
  });

  it('localizes every broker position-integrity warning in Russian', () => {
    const copy = [
      'Some broker positions need review',
      'The app retained the last accepted tracked values and did not guess long/short direction from unverified broker data.',
      'Broker reported a negative position quantity; its long/short sign convention is unverified.',
      'Broker position side indicates a short position; short valuation is not yet supported.',
      'Broker position side is not recognized; the position was not applied.',
      'A sell-short execution was detected; short positions are not yet supported.',
      'A buy-to-cover execution was detected; short positions are not yet supported.',
      'A sell execution exceeds the known long purchase history; short or incomplete history cannot be distinguished.',
      'An execution has an unknown side; its position effect cannot be safely classified.',
      'A broker execution has no verifiable instrument identifier.',
      'A broker position has invalid quantity or instrument details.',
      'Some broker position data could not be classified safely.',
      'Unknown instrument'
    ];
    for (const value of copy) expect(translateText(value, 'ru'), value).not.toBe(value);
  });

  it('localizes workspace cloud status labels and sync feedback', () => {
    expect(translateText('Cloud storage', 'ru')).toBe('Облачное хранилище');
    expect(translateText('OFFLINE', 'ru')).toBe('НЕ В СЕТИ');
    expect(translateText('ADD SECRET', 'ru')).toBe('ДОБАВЬТЕ СЕКРЕТ');
    expect(translateText('WRITING...', 'ru')).toBe('СОХРАНЕНИЕ...');
    expect(translateText('UPDATED', 'ru')).toBe('ОБНОВЛЕНО');
    expect(translateText('FAIL', 'ru')).toBe('ОШИБКА');
    expect(translateText('Sync failed', 'ru')).toBe('Ошибка синхронизации');
    expect(translateText('Synced', 'ru')).toBe('Синхронизировано');
  });

  it('notifies the app when the selected language changes', () => {
    const changes: string[] = [];
    const unsubscribe = subscribeAppLanguage((language) => changes.push(language));
    setAppLanguage('ru');
    setAppLanguage('en');
    unsubscribe();
    expect(changes).toEqual(['ru', 'en']);
  });

  it('localizes shared table pagination controls in Russian', () => {
    expect(translateText('Rows', 'ru')).toBe('Строки');
    expect(translateText('Rows per page for {table}', 'ru').replace('{table}', 'Closed history'))
      .toBe('Строк на странице: Closed history');
    expect(translateText('Rows {start}–{end} of {total}', 'ru')
      .replace('{start}', '11').replace('{end}', '20').replace('{total}', '78'))
      .toBe('Строки 11–20 из 78');
    expect(translateText('Previous page', 'ru')).toBe('Предыдущая страница');
    expect(translateText('Next page', 'ru')).toBe('Следующая страница');
  });

  it('localizes dynamic Closed History profit and pagination summaries', () => {
    expect(translateText('6 of 9 records with known profit profitable', 'ru'))
      .toBe('Прибыльные сделки: 6 из 9');
    expect(translateText('1 of 1 records with known profit profitable', 'ru'))
      .toBe('Прибыльные сделки: 1 из 1');
    expect(translateText('Showing 1–25 of 30 trades', 'ru'))
      .toBe('Показано 1–25 из 30 сделок');
    expect(translateText('Showing 1–25 of 1,250 trades', 'ru'))
      .toBe('Показано 1–25 из 1,250 сделок');
  });

  it('localizes incomplete margin valuation guidance', () => {
    expect(translateText('Account balance unavailable', 'ru')).toBe('Баланс счёта недоступен');
    expect(translateText(
      'Margin risk estimate unavailable until the account balance and every holding can be valued.',
      'ru'
    )).toBe('Оценка маржинального риска недоступна, пока не удастся оценить денежный баланс и все активы.');
  });
  
  it('localizes the active-tranche operation group accessible name', () => {
    expect(translateText('Operation type', 'ru')).toBe('Тип операции');
  });

  it('localizes workspace navigation labels and accessible names', () => {
    expect(translateText('Workspace navigation', 'ru')).toBe('Навигация по разделам');
    expect(translateText('MARGIN DESK', 'ru')).toBe('МАРЖИНАЛЬНЫЙ РАЗДЕЛ');
    expect(translateText('COMBINED PORTFOLIO', 'ru')).toBe('ОБЩИЙ ПОРТФЕЛЬ');
    expect(translateText('MARGIN', 'ru')).toBe('МАРЖА');
    expect(translateText('BALANCE', 'ru')).toBe('БАЛАНС');
    expect(translateText('LOTS', 'ru')).toBe('ЛОТЫ');
    expect(translateText('TRADES', 'ru')).toBe('СДЕЛКИ');
    expect(translateText('Trades', 'ru')).toBe('Сделки');
    expect(translateText('Settings', 'ru')).toBe('Настройки');
    expect(translateText('Sync portfolio', 'ru')).toBe('Синхронизировать портфель');
  });


  it('localizes fixed account-management failure notices in Russian', () => {
    for (const message of [
      'Could not load users.',
      'Could not create user.',
      'Could not update user.',
      'Could not update language.',
      'Could not open guest preview.',
      'Could not delete user.'
    ]) {
      expect(translateText(message, 'ru'), message).not.toBe(message);
    }
  });

  it('localizes Settings user-management and broker-rule controls in Russian', () => {
    const settingsCopy = [
      'WORKSPACE SETTINGS & SYNC',
      'Manage your account and mandatory portfolio sync preferences.',
      'Configure broker assumptions, mandatory portfolio synchronization, and account access.',
      'User management',
      'Admins share the owner workspace. Guests see only assigned read-only projections; they do not have independent portfolios.',
      'Admin controls',
      'User name',
      'Password (6+ characters)',
      'New user role',
      'New user language',
      'Guest',
      'Admin',
      'English',
      'Russian',
      'Add user',
      'User management table',
      'Name',
      'Role',
      'Language',
      'New password',
      'Actions',
      'Leave blank to keep',
      'Save',
      'Delete',
      'Only administrators can view or manage the user list.',
      'Broker Rules',
      'The horizon uses your PT, net sale proceeds after sell commission, and daily margin interest—not net-P&L breakeven.',
      'Margin and commission rules (USD)',
      'Annual margin rate (%)',
      'Interest day-count',
      '365 days',
      '360 days',
      'Maintenance equity (%)',
      'Stop-out equity (%)',
      'Rollover time (ARM)',
      'Commission / share ($)',
      'Commission by value (%)',
      'Min comm. / order ($)',
      'Save rules',
      'Restore defaults',
      'Saved in this browser. Confirm rates with your broker.'
    ];

    for (const copy of settingsCopy) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }

    expect(translateText('Name for Armen', 'ru')).toBe('Имя: Armen');
    expect(translateText('Role for Armen', 'ru')).toBe('Роль: Armen');
    expect(translateText('Language for Armen', 'ru')).toBe('Язык: Armen');
    expect(translateText('New password for Armen', 'ru')).toBe('Новый пароль: Armen');
  });

  it('translates nested Settings controls and their accessible attributes when Preact nodes are created', () => {
    setAppLanguage('ru');
    const userManagement = h('section', {
      'aria-label': 'User management table'
    },
      h('h3', {}, 'User management'),
      h('p', {}, 'Admins share the owner workspace. Guests see only assigned read-only projections; they do not have independent portfolios.'),
      h('button', {
        title: 'New user role',
        'aria-label': 'New user role'
      }, 'Add user')
    );

    const children = userManagement.props.children as unknown as Array<{ props: Record<string, unknown> }>;

    expect(userManagement.props['aria-label']).toBe('Таблица управления пользователями');
    expect(children[0].props.children).toBe('Управление пользователями');
    expect(children[1].props.children).toBe('Администраторы используют общее рабочее пространство владельца. Гости видят только назначенные им данные для чтения; отдельного портфеля у них нет.');
    expect(children[2].props.title).toBe('Роль нового пользователя');
    expect(children[2].props['aria-label']).toBe('Роль нового пользователя');
    expect(children[2].props.children).toBe('Добавить пользователя');
  });

  it('localizes the compact cloud sync indicator', () => {
    expect(translateText('Synced', 'ru')).toBe('Синхронизировано');
    expect(translateText('Syncing…', 'ru')).toBe('Синхронизация…');
    expect(translateText('Pending', 'ru')).toBe('Ожидает');
    expect(translateText('Failed', 'ru')).toBe('Ошибка');
    expect(translateText('Offline', 'ru')).toBe('Не в сети');
    expect(translateText('Just now', 'ru')).toBe('Только что');
    expect(translateText('m ago', 'ru')).toBe(' мин. назад');
    expect(translateText('Last synced', 'ru')).toBe('Последняя синхронизация');
  });

  it('localizes quote cache provenance labels', () => {
    expect(translateText('Cached', 'ru')).toBe('Из кэша');
    expect(translateText('Stale cached fallback', 'ru')).toBe('Устаревшая резервная котировка из кэша');
  });



  it('localizes tenant directory loading and recovery states', () => {
    expect(translateText('Loading portfolio ownership…', 'ru')).toBe('Загрузка раздела владения портфелями…');
    expect(translateText('Portfolio ownership could not be loaded.', 'ru')).toBe('Не удалось загрузить раздел владения портфелями.');
  });


  it('localizes the cached digest encryption-upgrade warning', () => {
    expect(translateText(
      'This saved Margin Intelligence review still needs an encryption upgrade. Retry the migration from Settings.',
      'ru'
    )).toBe('Сохранённый анализ Margin Intelligence ещё требует обновления шифрования. Повторите миграцию в настройках.');
  });

  it('discloses Gemini data processing for Margin Intelligence in Russian', () => {
    expect(translateText('When a Margin Intelligence review is generated, selected portfolio facts and up to 12 recent news headlines and summaries are sent to Google Gemini. The generated review and selected source metadata are saved as an encrypted cloud digest.', 'ru')).toBe(
      'При создании анализа Margin Intelligence выбранные факты портфеля и до 12 последних заголовков и кратких описаний новостей отправляются в Google Gemini. Сформированный анализ и метаданные выбранных источников сохраняются в зашифрованной облачной записи.'
    );
  });

  it('localizes the resumable Margin Intelligence encryption migration controls', () => {
    const migrationCopy = [
      'Continue migration',
      'Each run processes up to 500 records. Continue to resume from the last completed batch.',
      'Migration paused safely. Select Continue migration to resume from the last completed batch.'
    ];
    for (const value of migrationCopy) {
      expect(translateText(value, 'ru'), value).not.toBe(value);
    }
  });

  it('localizes Margin Intelligence migration conflict and legacy-record guidance', () => {
    const copy = [
      'Some records changed during migration. Run the migration again to retry remaining plaintext records.',
      'Records changed during migration:',
      'Older encrypted records are not processed by the batch tool. Open each saved review in Margin Intelligence to decrypt and upgrade it.',
      'Unreadable records are preserved. Review or recover them before deciding whether any retention or deletion action is appropriate.'
    ];
    for (const value of copy) expect(translateText(value, 'ru'), value).not.toBe(value);
  });



  it('localizes the bounded Closed History net P&L explanation in Russian', () => {
    expect(translateText(
      'Upper bound: some fee or commission inputs are missing; actual net P&L may be lower.',
      'ru'
    )).toBe('Верхняя граница: часть сборов или комиссий не указана; фактическая чистая прибыль может быть ниже.');
  });


});


describe('Gemini provider failure localization', () => {
  it('localizes curated provider diagnostics while retaining their HTTP and RPC status codes', () => {
    const diagnostic = `Gemini provider failure (HTTP 429, RESOURCE_EXHAUSTED). The project's Gemini quota or request-rate limit is exhausted. Check Google AI quota and billing, then retry after the quota window resets.`;
    expect(translateText(diagnostic, 'ru')).toBe(
      'Ошибка провайдера Gemini (HTTP 429, RESOURCE_EXHAUSTED). Квота Gemini или ограничение частоты запросов проекта исчерпаны. Проверьте квоты Google AI и оплату, затем повторите запрос после сброса квоты.'
    );
  });
});

describe('new financial header copy localization', () => {
  it('keeps shared financial header copy localized in Russian', () => {
    const copy = ["Portfolio key indicators","Post-sale balance floor","Allocated Equity","Margin Risk","Fees & accrued interest","of total debt"];
    for (const label of copy) {
      expect(translateText(label, 'ru'), label).not.toBe(label);
    }
  });
});

describe('portfolio action region accessibility copy', () => {
  it('provides a localized accessible group name for Market Tools actions', () => {
    expect(translateText('Portfolio actions', 'ru')).toBe('Действия портфеля');
  });
});

describe('standardized workspace navigation localization', () => {
  it('localizes the compact Portfolio destination and shared market/sync status region', () => {
    expect(translateText('Portfolio', 'ru')).toBe('Портфель');
    expect(translateText('Market and sync status', 'ru')).toBe('Состояние рынка и синхронизации');
  });
});

describe('standardized workspace navigation localization', () => {
  it('localizes compact navigation labels and the shared status region in Russian', () => {
    expect(translateText('Portfolio', 'ru')).toBe('Портфель');
    expect(translateText('Lots', 'ru')).toBe('Лоты');
    expect(translateText('Market and sync status', 'ru')).toBe('Состояние рынка и синхронизации');
  });
});

describe('Margin PT target information localization', () => {
  it('translates the Margin-specific target label while keeping analyst consensus distinct', () => {
    expect(translateText('Margin PT', 'ru')).toBe('Целевая цена маржинальной позиции');
    expect(translateText('Analyst target', 'ru')).toBe('Цель аналитиков');
    expect(translateText('Margin and analyst target information', 'ru')).toBe('Информация о целях маржи и аналитиков');
  });

  it('localizes the History destination, date filters and My Stocks overview in Russian', () => {
    expect(translateText('History', 'ru')).toBe('История');
    expect(translateText('records', 'ru')).toBe('записей');
    expect(translateText('Day:', 'ru')).toBe('За день:');
    expect(translateText('High', 'ru')).toBe('Максимум');
    expect(translateText('Low', 'ru')).toBe('Минимум');
    expect(translateText('· Some open holdings have no current quote', 'ru'))
      .toBe('· Для некоторых открытых активов нет актуальной котировки');
    expect(translateText('Stock history table', 'ru')).toBe('Таблица истории акций');
    expect(translateText('Active assignment', 'ru')).toBe('Активное назначение');
    expect(translateText('Active assignments', 'ru')).toBe('Активные назначения');
    expect(translateText('Closed assignment', 'ru')).toBe('Закрытое назначение');
    expect(translateText('Closed assignments', 'ru')).toBe('Закрытые назначения');
    const dateRangeLabels = ['Date range', 'All time', '7 days', '30 days', '90 days', 'This month'];
    for (const label of dateRangeLabels) {
      expect(translateText(label, 'ru'), label).not.toBe(label);
    }
    expect(translateText('My stocks overview', 'ru')).toBe('Обзор моих акций');
    expect(translateText('Market value', 'ru')).toBe('Рыночная стоимость');
    expect(translateText('Cost basis', 'ru')).toBe('Себестоимость');
    expect(translateText('Stocks', 'ru')).toBe('Акции');
    expect(translateText('priced stocks', 'ru')).toBe('акций с котировками');
    expect(translateText('Unpriced stocks', 'ru')).toBe('Акции без котировки');
    expect(translateText('Stock history table', 'ru')).toBe('Таблица истории акций');
    expect(translateText('No stock history yet.', 'ru')).toBe('История акций пока отсутствует.');
    expect(translateText('No stocks match these filters.', 'ru')).toBe('Нет акций, соответствующих выбранным фильтрам.');
    expect(translateText('You do not have any stocks yet.', 'ru')).toBe('У вас пока нет акций.');
    expect(translateText('Removed', 'ru')).toBe('Снято');
    expect(translateText('Shares', 'ru')).toBe('Акций');
    expect(translateText('Remaining shares', 'ru')).toBe('Остаток акций');
    expect(translateText('Average cost', 'ru')).toBe('Средняя стоимость');
    expect(translateText('Analyst price targets are third-party estimates, not forecasts or guaranteed outcomes.', 'ru'))
      .toBe('Целевые цены аналитиков — сторонние оценки, а не прогнозы или гарантированные результаты.');
  });


  it('localizes the Combined Market Insights selector in Russian', () => {
    for (const copy of [
      'Research ticker',
      'Select research ticker',
      'Company research applies to the selected ticker; AI Portfolio Review remains portfolio-wide.'
    ]) {
      expect(translateText(copy, 'ru'), copy).not.toBe(copy);
    }
  });


  it('localizes the Combined Margin page, comparison and disclosure UI in Russian', () => {
    const copy = [
      'Margin position value', 'Gross unrealized P&L', 'Some Margin positions are not priced',
      'Based on tracked Margin positions', 'Requires complete quotes and cost basis',
      'Gross unrealized P&L unavailable', 'on cost basis', 'Scenario outlook',
      'After modeled commissions and financing', 'Risk data quality', 'All tracked quote inputs are current.',
      'Missing or stale inputs are not treated as zero.', '{count} stale quotes', '{count} delayed quotes',
      '{count} quotes with unknown freshness', 'Broker balance stale', 'Review Balance holdings ({count})',
      'Risk is provisional because at least one valuation or broker margin input is assumption-based, stale, delayed or unknown.',
      'Risk & financing', 'Portfolio positions',
      'Compare current market value, gross unrealized P&L and target prices. Select a ticker to open its Margin page.',
      'No active Margin positions to compare.', 'Portfolio positions comparison table', 'Last price',
      'Return', 'Margin weight', 'Open Margin position {ticker}', 'positions',
      'Research ticker', 'Select research ticker',
      'Company research applies to the selected ticker; AI Portfolio Review remains portfolio-wide.',
      'Performance history', 'Cash-flow-adjusted portfolio returns', 'Projections',
      'Modeled net proceeds, fees, financing and account balance by date.', 'Market research',
      'Company news, fundamentals, earnings and analyst context.'
    ];
    for (const item of copy) expect(translateText(item, 'ru'), item).not.toBe(item);
  });

});


describe('Settings refinements localization', () => {
  it('translates the new recovery, synchronization and financial-group labels', () => {
    const copy = [
      'Backup & recovery',
      'Live status & cadence',
      'Last manual sync',
      'Manual sync reports the result of that request only; it is not a live connection monitor.',
      'Danger zone',
      'Reset portfolio data',
      'Portfolio risk guardrails',
      'New-position defaults',
      'Broker financing & rollover',
      'Margin risk thresholds',
      'Trading commissions',
      'Cloud recovery',
      'Replace local portfolio from cloud',
      'Manage automatic refresh preferences and review the last confirmed workspace synchronization.',
      'Understand how portfolio metrics are calculated, what data sources support them, and where model limitations apply.'
    ];
    for (const english of copy) {
      expect(RU_TRANSLATIONS[english], english).toBeTruthy();
      expect(translateText(english, 'ru'), english).not.toBe(english);
    }
  });
});
  it('localizes the Market Insights news count control in Russian', () => {
    expect(translateText('News count', 'ru')).toBe('Количество новостей');
  });



describe('Compare Exits localization parity', () => {
  it('localizes financial cost breakdown, result hierarchy, and quote provenance in Russian', () => {
    const copy = [
      'Latest quote', 'Average entry', 'Manual / trade price', 'Based on complete tracked lots',
      'Quote source unknown', 'Last fetched', 'Last fetched time unavailable', 'Observation time unknown', 'As of',
      'Use the latest available quote and show its freshness and last fetched time; only use average entry when tracked lots are complete',
      'Projected Cash / Debt Balance', 'Remaining margin debt', 'Available cash balance',
      'No remaining cash or margin debt', 'Buy Commission', 'Sell Commission', 'Estimated Margin Interest',
      'Period B vs. Period A · net P&L', 'BEST NET P&L',
      'Best period is selected by the highest net P&L after modeled fees and financing.',
      'Exit comparison by period',
      'Fee breakdown is unavailable for this older saved estimate. Recalculate to see the component costs.',
      'Projected cash/debt balance is not portfolio equity; negative values represent remaining margin debt.'
    ];
    for (const english of copy) {
      expect(RU_TRANSLATIONS[english], english).toBeTruthy();
      expect(translateText(english, 'ru'), english).not.toBe(english);
    }
  });
});

describe('Trades UX localization parity', () => {
  it('localizes cloud status, provider freshness, sorting and financial quality explanations', () => {
    const copy = [
      'Cloud','Saved','TradeNet history','Last REST history refresh','No provider refresh confirmed yet',
      'Refreshing history…','Refresh history','Sort by','Newest first','Oldest first','Highest net P&L',
      'Lowest net P&L','Largest position','Cashflow reconciliation','Needs attention','Complete','Pending','Stale','Not loaded',
      'Unknown or incomplete trade results are excluded from the net P&L total and win rate.',
      'Known fees and commissions are a lower bound; missing fee or commission inputs may increase actual costs.',
      'Net P&L unavailable because required trade or cost-basis data is incomplete.',
      'Closed History synchronization failed. Check the activity log and retry.',
      'Closed History refresh could not be confirmed. Your saved history is still available; check the activity log and retry.',
      'Risk data quality','Current','Provisional estimate','Incomplete','Unavailable','Refreshing history…',
      'Refreshing','Refreshing cashflows…','Preparing trades',
      'Restoring saved trade history and loading the latest Freedom activity…',
      'Restoring saved trades and broker activity…'
    ];
    for (const english of copy) {
      expect(RU_TRANSLATIONS[english], english).toBeTruthy();
      expect(translateText(english, 'ru'), english).not.toBe(english);
    }
  });
});


describe('Tranche details table localization', () => {
  it('localizes compact lot headers in Russian', () => {
    for (const label of ['Date', 'Qty', 'Entry', 'Cost', 'Buy fee']) {
      expect(translateText(label, 'ru'), label).not.toBe(label);
    }
    expect(translateText('Entry price', 'ru')).toBe('Цена входа');
    expect(translateText('Cost basis', 'ru')).toBe('Себестоимость');
    expect(translateText('Buy commission', 'ru')).toBe('Комиссия за покупку');
  });
});



describe('new Russian component copy localization', () => {
  it('translates all nine requested UI and warning strings to Russian', () => {
    const copy = [
      [
        'Margin risk is unavailable because broker position direction or execution history needs review.',
        'Оценка маржинального риска недоступна: необходимо проверить направление позиции у брокера или историю исполнений.'
      ],
      ['Projected cash/debt balance', 'Прогнозируемый денежный баланс / долг'],
      [
        "Pull cloud replaces this device's local portfolio with the shared KV cloud snapshot. Changes that have not synced can be lost.",
        'Загрузка из облака заменяет локальный портфель на этом устройстве общей версией из облака KV. Несинхронизированные изменения могут быть потеряны.'
      ],
      [
        "Pulling cloud will replace this device's local portfolio with the shared KV cloud snapshot. Any changes that have not synced can be lost. Export a JSON backup first if you may need them. Continue?",
        'Загрузка из облака заменит локальный портфель на этом устройстве общей версией из облака KV. Несинхронизированные изменения могут быть потеряны. Сначала экспортируйте резервную копию JSON, если эти данные могут понадобиться. Продолжить?'
      ],
      [
        'Review what current portfolio figures mean, which inputs they use, and where important limitations apply.',
        'Узнайте, что означают текущие показатели портфеля, какие данные используются и какие ограничения важно учитывать.'
      ],
      [
        'The model uses your saved shares, cost basis, commission settings, account balance and estimated margin interest. Future prices are assumptions; nothing is changed and no broker order is submitted.',
        'Модель использует сохранённое количество акций, себестоимость, настройки комиссий, баланс счёта и расчётные проценты по марже. Будущие цены являются предположениями; данные не изменяются, заявки брокеру не отправляются.'
      ],
      [
        'Use the latest available quote and show its freshness and observation time; only use average entry when tracked lots are complete',
        'Использовать последнюю доступную котировку с указанием её актуальности и времени наблюдения; среднюю цену входа использовать только при полноте данных по всем учтённым лотам'
      ],
      [
        "Value shows current market value for open tranches and sale proceeds for closed trades. Net P&L appears only when the closed trade's net result is available.",
        'Стоимость показывает текущую рыночную стоимость открытых лотов и выручку от закрытых сделок. Чистая прибыль или убыток отображается только при наличии итогового результата закрытой сделки.'
      ],
      ['View risk details', 'Просмотреть сведения о риске']
    ] as const;

    for (const [english, russian] of copy) {
      expect(RU_TRANSLATIONS[english], english).toBe(russian);
      expect(translateText(english, 'ru'), english).toBe(russian);
      expect(russian, english).not.toBe(english);
    }
  });

  it('keeps static component t/translateText strings covered by their owning Russian dictionary', () => {
    const missing = findComponentTsxFiles(COMPONENT_SOURCE_DIRECTORY).flatMap((filePath) => {
      const componentPath = relative(COMPONENT_SOURCE_DIRECTORY, filePath).replace(/\\/g, '/');
      const translations = componentPath === 'PortfolioMethodologyPanel.tsx'
        ? PORTFOLIO_METHODOLOGY_RU
        : RU_TRANSLATIONS;
      return staticTranslationKeys(readFileSync(filePath, 'utf8'))
        .filter((english) => !Object.prototype.hasOwnProperty.call(translations, english))
        .map((english) => componentPath + ': ' + english);
    });

    expect(missing).toEqual([]);
  });
});
