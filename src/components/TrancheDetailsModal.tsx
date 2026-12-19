import { createPortal } from 'preact/compat';
import { useRef } from 'preact/hooks';
import type { TrancheItem } from '../types/portfolio';
import { FREEDOM_BROKER_TIME_ZONE } from '../domain/brokerAssumptions';
import { formatTrancheDate, formatUSD } from '../utils/formatters';
import { getAppLanguage, translateText } from '../services/i18n';
import { useDialogFocus } from '../ui/dialogFocus';
import { ModalFrame } from './ModalFrame';
import { getDateTimeFormatter, getNumberFormatter } from '../utils/intlFormatters';

export interface TrancheDetailsRow {
  key: string;
  date: string;
  quantity: number | null;
  entryPrice: number | null;
  costBasis: number | null;
  buyCommission: number | null;
}

type CompatibleTranche = TrancheItem & {
  entryPrice?: unknown;
  averagePrice?: unknown;
  purchaseDate?: string;
  entryDate?: string;
};

function positiveFinite(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function optionalFinite(value: unknown): number | null {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && value.trim() === '')
  ) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatAcquiredAt(value: number, language: 'en' | 'ru'): string {
  return getDateTimeFormatter(language === 'ru' ? 'ru-RU' : 'en-US', {
    dateStyle: 'medium',
    timeZone: FREEDOM_BROKER_TIME_ZONE
  }).format(new Date(value));
}

/** Converts saved purchase lots and broker-resolved quantities into display rows without changing source data. */
export function buildTrancheDetailsRows(
  tranches: TrancheItem[],
  resolvedQuantities: Array<number | null>,
  language: 'en' | 'ru' = getAppLanguage()
): TrancheDetailsRow[] {
  return tranches.map((tranche, index) => {
    const compatible = tranche as CompatibleTranche;
    const quantity = positiveFinite(resolvedQuantities[index]);
    const entryPrice = positiveFinite(tranche.price ?? compatible.entryPrice ?? compatible.averagePrice);
    const rawCostBasis = quantity !== null && entryPrice !== null ? quantity * entryPrice : null;
    const rawDate = tranche.date ?? compatible.purchaseDate ?? compatible.entryDate;
    const date = typeof rawDate === 'string' && rawDate.trim()
      ? formatTrancheDate(rawDate)
      : typeof tranche.acquiredAt === 'number' && Number.isFinite(tranche.acquiredAt) && tranche.acquiredAt > 0
        ? formatAcquiredAt(tranche.acquiredAt, language)
        : translateText('Date unavailable', language);

    return {
      key: tranche.lotId || `tranche-${index + 1}`,
      date,
      quantity,
      entryPrice,
      costBasis: rawCostBasis !== null && Number.isFinite(rawCostBasis) ? rawCostBasis : null,
      buyCommission: optionalFinite(tranche.buyCommission)
    };
  });
}

function formatQuantity(value: number, language: 'en' | 'ru'): string {
  return getNumberFormatter(language === 'ru' ? 'ru-RU' : 'en-US', {
    maximumFractionDigits: 6
  }).format(value);
}

function formatOptionalMoney(value: number | null): string {
  return value === null ? '—' : formatUSD(value);
}

export function TrancheDetailsModal({
  ticker,
  tranches,
  quantities,
  restoreFocusRef,
  onClose
}: {
  ticker: string;
  tranches: TrancheItem[];
  quantities: Array<number | null>;
  restoreFocusRef: { current: HTMLButtonElement | null };
  onClose: () => void;
}) {
  const language = getAppLanguage();
  const rows = buildTrancheDetailsRows(tranches, quantities, language);
  const hasBuyCommission = rows.some((row) => row.buyCommission !== null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const requestClose = () => { closeRef.current?.(); };

  useDialogFocus(dialogRef, {
    initialFocusRef: closeButtonRef,
    restoreFocusRef,
    onEscape: requestClose
  });

  if (typeof document === 'undefined') return null;

  return createPortal(
    <ModalFrame
      backdropClassName="tranche-details-backdrop"
      dialogClassName="tranche-details-dialog"
      dialogRef={dialogRef}
      dialogId="trancheDetailsDialog"
      ariaLabelledBy="trancheDetailsTitle"
      ariaDescribedBy="trancheDetailsDescription"
      closeRef={closeRef}
      onClose={onClose}
    >
      <p id="trancheDetailsDescription" class="sr-only">{translateText('Review available quantities and recorded acquisition details for this position.', language)}</p>
      <header class="tranche-details-header">
        <div class="min-w-0">
          <p class="tranche-details-eyebrow">{translateText('Position tranches', language)}</p>
          <h2 id="trancheDetailsTitle">{ticker}</h2>
        </div>
        <button
          ref={closeButtonRef}
          type="button"
          class="tranche-details-close"
          aria-label={translateText('Close', language)}
          onClick={requestClose}
        >
          ×
        </button>
      </header>

      <div class="tranche-details-content" data-tranche-count={tranches.length}>
        {rows.length > 0 ? (
          <div class="tranche-details-table-scroll" role="region" aria-label={translateText('Position tranches', language)} tabIndex={0}>
            <table
              class="tranche-details-table"
              role="table"
              data-has-buy-commission={hasBuyCommission ? 'true' : 'false'}
            >
              <caption class="sr-only">{translateText('Position tranches', language)} · {ticker}</caption>
              <thead role="rowgroup">
                <tr role="row">
                  <th scope="col" role="columnheader" aria-label={translateText('Date', language)}>{translateText('Date', language)}</th>
                  <th scope="col" role="columnheader" aria-label={translateText('Quantity', language)} title={translateText('Quantity', language)}>{translateText('Qty', language)}</th>
                  <th scope="col" role="columnheader" aria-label={translateText('Entry price', language)} title={translateText('Entry price', language)}>{translateText('Entry', language)}</th>
                  <th scope="col" role="columnheader" aria-label={translateText('Cost basis', language)} title={translateText('Cost basis', language)}>{translateText('Cost', language)}</th>
                  {hasBuyCommission && (
                    <th scope="col" role="columnheader" aria-label={translateText('Buy commission', language)} title={translateText('Buy commission', language)}>
                      {translateText('Buy fee', language)}
                    </th>
                  )}
                </tr>
              </thead>
              <tbody role="rowgroup">
                {rows.map((row) => (
                  <tr key={row.key} role="row" data-tranche-row>
                    <th scope="row" role="rowheader" data-label={translateText('Date', language)}>{row.date}</th>
                    <td role="cell" data-label={translateText('Qty', language)} class="tranche-details-number">{row.quantity === null ? '—' : formatQuantity(row.quantity, language)}</td>
                    <td role="cell" data-label={translateText('Entry', language)} class="tranche-details-number">{formatOptionalMoney(row.entryPrice)}</td>
                    <td role="cell" data-label={translateText('Cost', language)} class="tranche-details-number">{formatOptionalMoney(row.costBasis)}</td>
                    {hasBuyCommission && (
                      <td role="cell" data-label={translateText('Buy fee', language)} class="tranche-details-number">
                        {formatOptionalMoney(row.buyCommission)}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p class="tranche-details-empty">{translateText('No active tranche details available.', language)}</p>
        )}
      </div>
    </ModalFrame>,
    document.body
  );
}
