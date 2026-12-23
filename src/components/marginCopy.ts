import { getAppLanguage, translateText } from '../services/i18n';
import type { AppLanguage } from '../services/i18n';

// Margin-only copy stays in the lazy Margin feature bundle instead of expanding
// the app-wide locale dictionary pulled into the independently budgeted broker
// reconciliation entry chunk.
const MARGIN_RU_COPY: Record<string, string> = {
  "Margin section navigation": "Навигация по разделам маржи",
  "Summary": "Сводка",
  "Chart": "График",
  "Risk": "Риск",
  "Tools": "Инструменты",
  "Plan": "План",
  "Ideas": "Идеи",
  "Overview": "Обзор",
  "Actions": "Действия",
  "Projections": "Прогнозы",
  "Research": "Исследования",
  "Margin input quality": "Качество данных маржинальной позиции",
  "Position basis": "Себестоимость позиции",
  "Allocation basis": "Основа распределения",
  "Selected quote": "Котировка выбранной позиции",
  "Complete": "Полные данные",
  "Available": "Доступно",
  "Position risk estimate": "Оценка риска позиции",
  "Allocated equity": "Распределённый собственный капитал",
  "Allocated equity ratio": "Доля распределённого собственного капитала",
  "Allocated cash / collateral": "Распределённые денежные средства / обеспечение",
  "Allocated cash balance": "Распределённый денежный баланс",
  "Allocated margin debt": "Распределённый маржинальный долг",
  "Allocated long exposure": "Распределённая длинная позиция",
  "Allocated short exposure": "Распределённая короткая позиция",
  "Allocated eligible collateral": "Распределённое допустимое обеспечение",
  "Allocated equity unavailable": "Распределённый собственный капитал недоступен",
  "ALLOCATED POSITION RISK": "ОЦЕНОЧНЫЙ РИСК ПОЗИЦИИ",
  "View risk details": "Просмотреть сведения о риске",
  "Time to balance floor": "Время до достижения минимального баланса",
  "Target-sale scenario": "Сценарий продажи по целевой цене",
  "At configured target prices, after modeled sell commission and daily margin interest.": "По заданным целевым ценам, после расчётной комиссии за продажу и ежедневных процентов по марже.",
  "This is a target-sale scenario horizon, not current margin risk or net-P&L breakeven.": "Это горизонт сценария продажи по целевой цене, а не текущий маржинальный риск или безубыточность чистой прибыли/убытка.",
  "Selected position cost basis is unavailable because its open lots are missing or do not match the recorded shares.": "Себестоимость выбранной позиции недоступна: открытые лоты отсутствуют или их количество не совпадает с учтённым количеством акций.",
  "Position allocations require complete, quantity-matched open lots across all Margin positions.": "Для распределения по позициям нужны полные открытые лоты с совпадающим количеством акций по всем маржинальным позициям.",
  "Allocated position risk is unavailable because complete, quantity-matched cost basis is required for every open Margin position.": "Оценка риска позиции недоступна: для каждой открытой маржинальной позиции требуется полная себестоимость лотов с совпадающим количеством акций.",
  "Allocated initial margin requirement": "Распределённое требование к начальному обеспечению",
  "Allocated maintenance requirement": "Распределённое требование к поддерживающей марже",
  "Allocated concentration add-on": "Распределённая надбавка за концентрацию",
  "Allocated total maintenance requirement": "Распределённое общее требование к поддерживающей марже",
  "Allocated base maintenance buffer (before concentration add-on)": "Распределённый базовый запас поддерживающей маржи (до надбавки за концентрацию)",
  "Allocated total maintenance buffer": "Распределённый общий запас поддерживающей маржи",
  "Allocated configured stop-out cushion": "Распределённый расчётный запас до принудительного закрытия",
  "Estimated allocated annual financing": "Расчётные годовые расходы на распределённое финансирование",
  "Estimated allocated daily financing": "Расчётные ежедневные расходы на распределённое финансирование",
  "Configured stop-out threshold and allocated cash are used as assumptions for this estimate; actual broker requirements may differ.": "Для этой оценки используются заданный порог принудительного закрытия и распределённые денежные средства; фактические требования брокера могут отличаться.",
  "Estimated time until target-sale balance breaches the configured floor": "Расчётное время до нарушения минимального баланса при продаже по целевым ценам.",
  "Quote provenance": "Происхождение котировки",
  "Quote source": "Источник котировки",
  "Provider observation": "Наблюдение поставщика",
  "Client receipt": "Получение клиентом",
  "Source unavailable": "Источник недоступен",
  "Observation time unavailable": "Время наблюдения недоступно",
  "Receipt time unavailable": "Время получения недоступно"
};

export function translateMarginText(text: string, language: AppLanguage = getAppLanguage()): string {
  if (language === 'ru') return MARGIN_RU_COPY[text] || translateText(text, language);
  return translateText(text, language);
}
