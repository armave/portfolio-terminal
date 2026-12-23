// @ts-check
import { requestTradeNet } from "../src/services/freedomTradeNet.js";
import { createTradeNetSafeError } from "./tradenetErrors.js";

const TRADE_NET_CASHFLOW_PAGE_SIZE = 1_000;
const MAX_TRADE_NET_CASHFLOW_ROWS = 50_000;

/** @typedef {Parameters<typeof requestTradeNet>[0]} TradeNetWorkerEnv */

/**
 * Read every TradeNet cashflow page before returning history to the client.
 * The API defaults to 1,000 rows; treating its first page as a full snapshot
 * silently truncates long account histories. The reader is injectable so the
 * pagination contract can be tested without making a broker request.
 *
 * @param {TradeNetWorkerEnv} env
 * @param {string | undefined} fromDate
 * @param {typeof requestTradeNet} requestTradeNetImpl
 * @returns {Promise<Record<string, unknown>>}
 */
export async function fetchAllTradeNetCashflows(
  env,
  fromDate,
  requestTradeNetImpl = requestTradeNet
) {
  /** @type {unknown[]} */
  const cashflowRows = [];
  /** @type {Record<string, unknown> | null} */
  let firstPage = null;
  /** @type {number | null} */
  let expectedTotal = null;
  let skip = 0;

  while (expectedTotal === null || skip < expectedTotal) {
    const params = {
      page: { take: TRADE_NET_CASHFLOW_PAGE_SIZE, skip },
      // Ascending order keeps newly posted latest-dated rows at the end
      // while pagination is in progress, reducing offset movement.
      sort: { field: "datetime", dir: "ASC" },
      ...(fromDate ? {
        filters: [{ field: "date", operator: "eqormore", value: fromDate }]
      } : {})
    };
    const page = await requestTradeNetImpl(env, "getUserCashFlows", params);
    if (!page || typeof page !== "object" || Array.isArray(page)) {
      throw new Error("TradeNet returned an invalid cashflow page. Existing history was left unchanged.");
    }

    const pageRows = Array.isArray(page.cashflow)
      ? page.cashflow
      : Array.isArray(page.cashflows) ? page.cashflows : null;
    const pageTotal = page.total;
    if (typeof pageTotal !== "number" || !Number.isSafeInteger(pageTotal) ||
        pageTotal < 0 || !pageRows) {
      throw new Error("TradeNet cashflow pagination metadata is missing or invalid. Existing history was left unchanged.");
    }

    if (expectedTotal === null) {
      expectedTotal = pageTotal;
      firstPage = page;
      if (expectedTotal > MAX_TRADE_NET_CASHFLOW_ROWS) {
        throw createTradeNetSafeError("cashflow_retrieval_limit");
      }
    } else if (pageTotal !== expectedTotal) {
      throw createTradeNetSafeError("cashflow_pagination_changed");
    }

    if (pageRows.length > TRADE_NET_CASHFLOW_PAGE_SIZE ||
        pageRows.length > expectedTotal - cashflowRows.length) {
      throw new Error("TradeNet returned an inconsistent cashflow page size. Existing history was left unchanged.");
    }
    if (pageRows.length === 0 && cashflowRows.length < expectedTotal) {
      throw new Error("TradeNet returned an empty cashflow page before history was complete. Existing history was left unchanged.");
    }

    cashflowRows.push(...pageRows);
    if (cashflowRows.length === expectedTotal) break;
    if (pageRows.length !== TRADE_NET_CASHFLOW_PAGE_SIZE) {
      throw new Error("TradeNet returned fewer cashflows than its total count. Existing history was left unchanged.");
    }
    skip += pageRows.length;
  }

  if (!firstPage || expectedTotal === null) {
    throw new Error("TradeNet returned an incomplete cashflow history. Existing history was left unchanged.");
  }
  const collectionKey = Array.isArray(firstPage.cashflow) ? "cashflow" : "cashflows";
  return { ...firstPage, [collectionKey]: cashflowRows, total: cashflowRows.length };
}

/**
 * Format a provider history timestamp as UTC DD.MM.YYYY HH:mm.
 *
 * @param {number} timestamp
 * @returns {string}
 */
export function formatTradeNetHistoryDate(timestamp) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) {
    throw new Error("Historical date range is invalid.");
  }
  const pad = value => String(value).padStart(2, "0");
  return pad(date.getUTCDate()) + "." +
    pad(date.getUTCMonth() + 1) + "." +
    date.getUTCFullYear() + " " +
    pad(date.getUTCHours()) + ":" +
    pad(date.getUTCMinutes());
}
