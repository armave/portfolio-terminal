export interface PortfolioMethodologySection {
  id: string;
  title: string;
  description: string;
  points: readonly string[];
  note?: string;
}

/**
 * User-facing explanations of calculations and limitations that are already
 * present in the current financial baseline. This is descriptive content only:
 * it must not become a second source of formulas or mutate portfolio state.
 */
export const PORTFOLIO_METHODOLOGY_SECTIONS: readonly PortfolioMethodologySection[] = [
  {
    id: 'valuation',
    title: 'Portfolio value and equity',
    description: 'The current valuation combines the signed broker account balance, separately tracked free cash, and the market value of recorded holdings.',
    points: [
      'A positive signed account balance is cash; a negative signed account balance represents margin debt.',
      'Positive account cash and positive free cash are added. Margin debt is subtracted from cash and holdings to calculate equity.',
      'A holding market value is its positive quantity multiplied by a valid positive market price. Cash holdings may use the saved price as a fallback when the current price is unavailable.'
    ],
    note: 'The valuation function returns account-balance and free-cash availability as well as unpriced-holding counts. A numeric fallback must not be presented as complete equity when required inputs are missing.'
  },
  {
    id: 'reliability',
    title: 'Current, provisional, and incomplete values',
    description: 'The reliability label describes input quality separately from the numeric estimate.',
    points: [
      'Current means the broker account snapshot is loaded and current with complete USD balance quality, the account balance is available, every positive-quantity holding has a usable price, and no required source is stale, delayed, unknown, or unavailable.',
      'Provisional means a finite estimate can be calculated, but the broker snapshot is missing, not loaded/current, or not complete, or at least one quote source is stale, delayed, has an unknown observation time, or is otherwise not fully current.',
      'Incomplete takes precedence when the signed account balance or an explicitly supplied free-cash amount is invalid, or any positive-quantity holding cannot be priced.'
    ],
    note: 'A recently received quote is not necessarily a recently observed market price. Observation time and receipt time are different facts.'
  },
  {
    id: 'unrealized',
    title: 'Unrealized P&L versus target projections',
    description: 'Current unrealized P&L and a target-price projection answer different questions and must remain separate.',
    points: [
      'For an open margin position, gross unrealized P&L is current market value minus the cost basis of its open acquisition tranches.',
      'Gross unrealized P&L excludes commissions, financing fees or interest, taxes, and estimated future selling costs. It is not net liquidation value.',
      'A target-price projection uses the configured target price and may subtract projected sell commission and modeled margin charges. It is not current unrealized P&L.'
    ],
    note: 'When a positive-quantity holding cannot be priced, combined unrealized P&L is unavailable rather than a partial total presented as complete.'
  },
  {
    id: 'commission',
    title: 'Trading commissions',
    description: 'The configured commission model combines a per-share charge, a percentage of transaction value, and a minimum per order.',
    points: [
      'For a positive-quantity order, commission is the greater of the minimum order commission and the per-share charge plus the transaction-value charge.',
      'The percentage setting is stored as a decimal multiplier. For example, 0.0012 represents 0.12%, not 1.2%.',
      'Where commissions are calculated per tranche or order, the minimum can apply independently to each one before the amounts are added.'
    ],
    note: 'Different existing call sites have different rounding points. Do not assume every commission result is rounded at the same stage.'
  },
  {
    id: 'financing',
    title: 'Margin financing and risk estimates',
    description: 'Financing and margin-risk figures depend on the broker assumptions configured in Settings.',
    points: [
      'Margin interest uses the configured annual borrowing rate and day-count basis, eligible tranche principal, margin utilization, and daily compounding.',
      'The rollover calculation uses the configured Asia/Yerevan time; the documented default is 04:00. Runtime and legacy-import paths have distinct time-boundary and rounding behavior.',
      'Margin-call and stop-out displays are estimates derived from configured maintenance and stop-out equity thresholds. They are not live broker risk indicators or guaranteed liquidation prices.'
    ],
    note: 'Confirm borrowing rates, day-count conventions, maintenance requirements, and stop-out rules with the broker. The application settings are assumptions, not broker confirmation.'
  },
  {
    id: 'provenance',
    title: 'Broker data and market quote provenance',
    description: 'Broker-reported facts, app-maintained accounting, and market observations are related but are not interchangeable.',
    points: [
      'Broker-reported balances and aggregate positions remain separate from app-owned acquisition lots, cost basis, and funding classifications.',
      'A partial or malformed broker snapshot must not replace the last accepted account snapshot; the last-known-good data is retained and marked stale.',
      'Quote observation time is the provider timestamp when available. Receipt time records when this application received the quote and must not be used as a substitute for observation time.'
    ],
    note: 'Unknown, delayed, stale, missing, and unavailable data are distinct states. A numeric price alone does not prove that a quote is current.'
  },
  {
    id: 'performance',
    title: 'Cash-flow-adjusted portfolio performance',
    description: 'The Performance panel combines accepted daily valuation snapshots with transaction-journal flows and normalized cashflow history when coverage is complete.',
    points: [
      'Time-weighted return links Modified Dietz subperiod returns between accepted observations. It is flow-adjusted, but it is an approximation when valuations around each individual cash flow are unavailable; it is not exact subperiod TWR.',
      'Money-weighted return uses an ACT/365 XIRR calculation and is shown only when the dated investor cash-flow series produces a unique root.',
      'At least two compatible daily valuation observations and continuous complete cashflow-history coverage are required. Missing, ambiguous, mixed-currency, or incomplete inputs make the report unavailable rather than zero.',
      'The report also presents monthly performance, latest-period attribution, and income/cost summaries. Dividends, fees, commissions, and financing already represented in valuations are explanatory totals and are not added to returns a second time.',
      'Historical FX conversion and a production benchmark provider are not enabled. Synthetic CI fixtures do not prove live broker-verified performance.'
    ],
    note: 'The report can be provisional when accepted observations or flows are provisional. Do not describe linked Modified Dietz as exact subperiod TWR.'
  },
  {
    id: 'limitations',
    title: 'Current methodology limitations',
    description: 'Some portfolio-wide capabilities require additional contracts and are not part of the verified current valuation baseline.',
    points: [
      'The current portfolio valuation API has no currency or FX conversion contract. Do not add values denominated in different currencies or invent an exchange rate.',
      'Historical FX requires an explicit base currency, pair direction, provider, observation timestamp, and stale-rate policy before consolidated multi-currency valuation is valid.',
      'Portfolio return reporting is implemented with linked Modified Dietz time-weighted return (TWR) and ACT/365 XIRR money-weighted return (MWR). Linked Modified Dietz is an approximation, not exact subperiod TWR.'
    ],
    note: 'Historical FX conversion and a production benchmark source remain disabled until their data contracts are implemented, reviewed, and validated.'
  }
] as const;


/** Feature-local Russian copy: kept in the lazy Settings chunk, not the startup dictionary. */
export const PORTFOLIO_METHODOLOGY_RU: Readonly<Record<string, string>> = {
  "Metric methodology and data notes": "Методика расчёта показателей и примечания к данным",
  "Review what current portfolio figures mean, which inputs they use, and where important limitations apply.": "Узнайте, что означают текущие показатели портфеля, какие данные используются и какие ограничения важно учитывать.",
  "Portfolio value and equity": "Стоимость портфеля и капитал",
  "The current valuation combines the signed broker account balance, separately tracked free cash, and the market value of recorded holdings.": "Текущая оценка объединяет знаковый денежный баланс брокерского счёта, отдельно учитываемые свободные средства и рыночную стоимость зарегистрированных активов.",
  "A positive signed account balance is cash; a negative signed account balance represents margin debt.": "Положительный знаковый баланс счёта означает денежные средства; отрицательный баланс отражает маржинальный долг.",
  "Positive account cash and positive free cash are added. Margin debt is subtracted from cash and holdings to calculate equity.": "Положительный денежный баланс счёта и положительные свободные средства складываются. Для расчёта капитала маржинальный долг вычитается из денежных средств и стоимости активов.",
  "A holding market value is its positive quantity multiplied by a valid positive market price. Cash holdings may use the saved price as a fallback when the current price is unavailable.": "Рыночная стоимость актива равна положительному количеству, умноженному на действительную положительную рыночную цену. Для денежных активов сохранённая цена может использоваться, если текущая котировка недоступна.",
  "The valuation function returns account-balance and free-cash availability as well as unpriced-holding counts. A numeric fallback must not be presented as complete equity when required inputs are missing.": "Функция оценки возвращает не только числовые значения, но и доступность баланса счёта и свободных средств, а также количество активов без котировки. Числовую резервную величину нельзя считать полным капиталом, если обязательные данные отсутствуют.",
  "Current, provisional, and incomplete values": "Текущие, предварительные и неполные значения",
  "The reliability label describes input quality separately from the numeric estimate.": "Статус надёжности описывает качество входных данных отдельно от числовой оценки.",
  "Current means the broker account snapshot is loaded and current with complete USD balance quality, the account balance is available, every positive-quantity holding has a usable price, and no required source is stale, delayed, unknown, or unavailable.": "Статус «Текущий» означает, что снимок брокерского счёта загружен, помечен как актуальный и имеет полное качество данных по балансу в USD; баланс доступен, для каждого актива с положительным количеством есть пригодная цена, а обязательные источники не устарели, не задержаны и доступны.",
  "Provisional means a finite estimate can be calculated, but the broker snapshot is missing, not loaded/current, or not complete, or at least one quote source is stale, delayed, has an unknown observation time, or is otherwise not fully current.": "Статус «Предварительный» означает, что числовую оценку рассчитать можно, но снимок брокера отсутствует, не загружен, не помечен как актуальный или имеет неполное качество либо хотя бы один источник котировок устарел, задержан, не имеет известного времени наблюдения или не является полностью актуальным.",
  "Incomplete takes precedence when the signed account balance or an explicitly supplied free-cash amount is invalid, or any positive-quantity holding cannot be priced.": "Статус «Неполный» имеет приоритет, если знаковый баланс счёта или явно заданная сумма свободных средств некорректны либо для актива с положительным количеством нельзя получить цену.",
  "A recently received quote is not necessarily a recently observed market price. Observation time and receipt time are different facts.": "Недавно полученная котировка не обязательно отражает недавнее наблюдение рынка. Время наблюдения и время получения — разные данные.",
  "Unrealized P&L versus target projections": "Нереализованный результат и целевые прогнозы",
  "Current unrealized P&L and a target-price projection answer different questions and must remain separate.": "Текущий нереализованный финансовый результат и прогноз по целевой цене отвечают на разные вопросы и должны отображаться отдельно.",
  "For an open margin position, gross unrealized P&L is current market value minus the cost basis of its open acquisition tranches.": "Для открытой маржинальной позиции валовой нереализованный результат равен текущей рыночной стоимости минус себестоимость открытых лотов покупки.",
  "Gross unrealized P&L excludes commissions, financing fees or interest, taxes, and estimated future selling costs. It is not net liquidation value.": "Валовой нереализованный результат не учитывает комиссии, расходы или проценты по финансированию, налоги и предполагаемые будущие расходы на продажу. Это не чистая ликвидационная стоимость.",
  "A target-price projection uses the configured target price and may subtract projected sell commission and modeled margin charges. It is not current unrealized P&L.": "Прогноз по целевой цене использует заданную целевую цену и может учитывать предполагаемую комиссию за продажу и расчётные маржинальные расходы. Это не текущий нереализованный результат.",
  "When a positive-quantity holding cannot be priced, combined unrealized P&L is unavailable rather than a partial total presented as complete.": "Если для актива с положительным количеством нет цены, общий нереализованный результат недоступен; частичная сумма не выдаётся за полный итог.",
  "Trading commissions": "Торговые комиссии",
  "The configured commission model combines a per-share charge, a percentage of transaction value, and a minimum per order.": "Настроенная модель комиссии объединяет плату за акцию, процент от суммы сделки и минимальную комиссию за заявку.",
  "For a positive-quantity order, commission is the greater of the minimum order commission and the per-share charge plus the transaction-value charge.": "Для заявки с положительным количеством комиссия равна большему из двух значений: минимальной комиссии за заявку или суммы платы за акции и комиссии от стоимости сделки.",
  "The percentage setting is stored as a decimal multiplier. For example, 0.0012 represents 0.12%, not 1.2%.": "Процентная ставка хранится как десятичный множитель. Например, 0,0012 означает 0,12%, а не 1,2%.",
  "Where commissions are calculated per tranche or order, the minimum can apply independently to each one before the amounts are added.": "Если комиссия рассчитывается отдельно по каждому лоту или заявке, минимальная комиссия может применяться к каждому из них до суммирования.",
  "Different existing call sites have different rounding points. Do not assume every commission result is rounded at the same stage.": "В существующих местах расчёта используются разные этапы округления. Не следует считать, что каждая комиссия округляется на одном и том же этапе.",
  "Margin financing and risk estimates": "Маржинальное финансирование и оценка риска",
  "Financing and margin-risk figures depend on the broker assumptions configured in Settings.": "Показатели финансирования и маржинального риска зависят от параметров брокера, заданных в настройках.",
  "Margin interest uses the configured annual borrowing rate and day-count basis, eligible tranche principal, margin utilization, and daily compounding.": "Маржинальные проценты рассчитываются с учётом заданной годовой ставки заёмных средств и базы дней, подходящей суммы лотов, использования маржи и ежедневного начисления сложных процентов.",
  "The rollover calculation uses the configured Asia/Yerevan time; the documented default is 04:00. Runtime and legacy-import paths have distinct time-boundary and rounding behavior.": "Расчёт переноса позиции использует заданное время часового пояса Asia/Yerevan; документированное значение по умолчанию — 04:00. Рабочий путь и устаревший путь импорта имеют разные правила временных границ и округления.",
  "Margin-call and stop-out displays are estimates derived from configured maintenance and stop-out equity thresholds. They are not live broker risk indicators or guaranteed liquidation prices.": "Показатели маржин-колла и стоп-аута являются оценками на основе заданных порогов поддерживающей маржи и капитала. Это не актуальные индикаторы риска брокера и не гарантированные цены ликвидации.",
  "Confirm borrowing rates, day-count conventions, maintenance requirements, and stop-out rules with the broker. The application settings are assumptions, not broker confirmation.": "Уточняйте у брокера ставки заёмных средств, базу расчёта дней, требования по поддерживающей марже и правила стоп-аута. Настройки приложения являются предположениями, а не подтверждением брокера.",
  "Broker data and market quote provenance": "Происхождение данных брокера и рыночных котировок",
  "Broker-reported facts, app-maintained accounting, and market observations are related but are not interchangeable.": "Данные брокера, собственный бухгалтерский учёт приложения и рыночные наблюдения связаны между собой, но не являются взаимозаменяемыми.",
  "Broker-reported balances and aggregate positions remain separate from app-owned acquisition lots, cost basis, and funding classifications.": "Баланс и агрегированные позиции, сообщённые брокером, хранятся отдельно от лотов покупки, себестоимости и классификации источника финансирования, которые ведёт приложение.",
  "A partial or malformed broker snapshot must not replace the last accepted account snapshot; the last-known-good data is retained and marked stale.": "Неполный или некорректный снимок брокера не должен заменять последний принятый снимок счёта; последние достоверные данные сохраняются и помечаются как устаревшие.",
  "Quote observation time is the provider timestamp when available. Receipt time records when this application received the quote and must not be used as a substitute for observation time.": "Время наблюдения котировки — это временная метка поставщика, если она доступна. Время получения фиксирует момент поступления котировки в приложение и не заменяет время наблюдения.",
  "Unknown, delayed, stale, missing, and unavailable data are distinct states. A numeric price alone does not prove that a quote is current.": "Неизвестные, задержанные, устаревшие, отсутствующие и недоступные данные — разные состояния. Само наличие числовой цены не доказывает актуальность котировки.",
  "Cash-flow-adjusted portfolio performance": "Доходность портфеля с учётом денежных потоков",
  "The Performance panel combines accepted daily valuation snapshots with transaction-journal flows and normalized cashflow history when coverage is complete.": "Раздел доходности объединяет принятые ежедневные снимки оценки портфеля, движения из журнала операций и нормализованную историю денежных потоков при полном покрытии истории.",
  "Time-weighted return links Modified Dietz subperiod returns between accepted observations. It is flow-adjusted, but it is an approximation when valuations around each individual cash flow are unavailable; it is not exact subperiod TWR.": "Доходность, взвешенная по времени, связывает доходности по методу Модифицированного Дитца между принятыми наблюдениями. Она учитывает денежные потоки, но является приближённой, если нет оценок непосредственно до и после каждого потока; это не точная субпериодная TWR.",
  "Money-weighted return uses an ACT/365 XIRR calculation and is shown only when the dated investor cash-flow series produces a unique root.": "Доходность, взвешенная по денежным потокам, рассчитывается через XIRR по ACT/365 и отображается только при наличии единственного корня для датированного ряда денежных потоков инвестора.",
  "At least two compatible daily valuation observations and continuous complete cashflow-history coverage are required. Missing, ambiguous, mixed-currency, or incomplete inputs make the report unavailable rather than zero.": "Необходимы как минимум два совместимых ежедневных наблюдения оценки и непрерывное полное покрытие истории денежных потоков. Отсутствующие, неоднозначные, мультивалютные или неполные входные данные делают отчёт недоступным, а не нулевым.",
  "The report also presents monthly performance, latest-period attribution, and income/cost summaries. Dividends, fees, commissions, and financing already represented in valuations are explanatory totals and are not added to returns a second time.": "Отчёт также показывает месячную доходность, атрибуцию последнего периода и сводку доходов и расходов. Дивиденды, сборы, комиссии и финансирование, уже отражённые в оценках, являются поясняющими суммами и не прибавляются к доходности повторно.",
  "Historical FX conversion and a production benchmark provider are not enabled. Synthetic CI fixtures do not prove live broker-verified performance.": "Историческая валютная конвертация и промышленный источник бенчмарка не подключены. Синтетические фикстуры CI не подтверждают доходность, проверенную в реальном брокерском счёте.",
  "The report can be provisional when accepted observations or flows are provisional. Do not describe linked Modified Dietz as exact subperiod TWR.": "Отчёт может иметь предварительный статус, если принятые наблюдения или денежные потоки предварительные. Связанный метод Модифицированного Дитца нельзя называть точной субпериодной TWR.",
  "Current methodology limitations": "Текущие ограничения методики",
  "Some portfolio-wide capabilities require additional contracts and are not part of the verified current valuation baseline.": "Для некоторых общепортфельных возможностей нужны дополнительные контракты; они пока не входят в проверенную базовую методику оценки.",
  "The current portfolio valuation API has no currency or FX conversion contract. Do not add values denominated in different currencies or invent an exchange rate.": "В текущем API оценки портфеля нет контракта валютной конвертации или обменного курса. Не складывайте значения в разных валютах и не придумывайте курс.",
  "Historical FX requires an explicit base currency, pair direction, provider, observation timestamp, and stale-rate policy before consolidated multi-currency valuation is valid.": "Для корректной сводной оценки в нескольких валютах нужны базовая валюта, направление валютной пары, поставщик, время наблюдения и правила использования устаревшего курса.",
  "Portfolio return reporting is implemented with linked Modified Dietz time-weighted return (TWR) and ACT/365 XIRR money-weighted return (MWR). Linked Modified Dietz is an approximation, not exact subperiod TWR.": "Расчёт доходности портфеля реализован с помощью связанного метода Модифицированного Дитца для доходности, взвешенной по времени (TWR), и XIRR по ACT/365 для доходности, взвешенной по денежным потокам (MWR). Связанный метод Модифицированного Дитца является приближённым, а не точной субпериодной TWR.",
  "Historical FX conversion and a production benchmark source remain disabled until their data contracts are implemented, reviewed, and validated.": "Историческая валютная конвертация и промышленный источник бенчмарка останутся отключёнными до реализации, проверки и подтверждения соответствующих контрактов данных.",
};

export function translatePortfolioMethodology(copy: string, language: string): string {
  return language === 'ru' ? PORTFOLIO_METHODOLOGY_RU[copy] ?? copy : copy;
}
