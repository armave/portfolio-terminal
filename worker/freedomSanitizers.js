// @ts-check

import { createTradeNetSafeError } from "./tradenetErrors.js";

export function sanitizeFreedomActiveOrders(response) {
    const candidates = [
        response,
        response?.data?.result?.orders,
        response?.result?.orders,
        response?.data?.orders,
        response?.orders,
        response?.data?.result,
        response?.result,
        response?.data
    ];
    const envelope = candidates.find(value => Array.isArray(value) ||
        (value && typeof value === "object"
            && (Array.isArray(value.order) || Array.isArray(value.orders) || Array.isArray(value.items))));
    const rows = Array.isArray(envelope) ? envelope
        : Array.isArray(envelope?.order) ? envelope.order
            : Array.isArray(envelope?.orders) ? envelope.orders
                : Array.isArray(envelope?.items) ? envelope.items
                    : [];
    const numberOrNull = value => {
        if (value === null || value === undefined || value === "") return null;
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    };
    const order = rows.map(row => ({
        order_id: String(row?.order_id ?? row?.id ?? ""),
        instr: String(row?.instr ?? row?.instr_nm ?? row?.i ?? row?.ticker ?? row?.symbol ?? row?.instrument ?? ""),
        oper: numberOrNull(row?.oper ?? row?.operation),
        type: numberOrNull(row?.type ?? row?.order_type),
        p: numberOrNull(row?.p ?? row?.price ?? row?.limit_price),
        q: numberOrNull(row?.q ?? row?.quantity),
        leaves_qty: numberOrNull(row?.leaves_qty ?? row?.remaining_qty ?? row?.remainingQuantity ?? row?.q ?? row?.quantity),
        stat: String(row?.stat ?? row?.status ?? "")
    })).filter(row => row.order_id && row.instr);

    // The documented orders event embeds actual executions in each order's
    // trade array. Forward only the execution contract consumed by
    // normalizeFreedomTrades; never expose owner/login/account/raw order fields.
    const sideForOrderOperation = value => {
        const operation = numberOrNull(value);
        if (operation === 1 || operation === 2) return "BUY";
        if (operation === 3) return "SELL";
        if (operation === 4) return "SELL_SHORT";
        return "Unknown";
    };
    const trade = rows.flatMap(row => {
        const executions = Array.isArray(row?.trade) ? row.trade : [];
        const instrument = String(row?.instr ?? row?.instr_nm ?? row?.i ?? row?.ticker ?? row?.symbol ?? row?.instrument ?? "").slice(0, 64);
        if (!instrument) return [];
        return executions.flatMap(execution => {
            if (!execution || typeof execution !== "object" || Array.isArray(execution)) return [];
            const normalized = {
                order_id: String(row?.order_id ?? row?.id ?? ""),
                instr: instrument,
                side: sideForOrderOperation(row?.oper ?? row?.operation),
                curr: String(row?.cur ?? row?.currency ?? ""),
                date: typeof execution.date === "string" ? execution.date.slice(0, 64) : "",
                p: numberOrNull(execution.p),
                q: numberOrNull(execution.q),
                v: numberOrNull(execution.v),
                profit: numberOrNull(execution.profit),
                acd: numberOrNull(execution.acd),
                fv: numberOrNull(execution.fv),
                go_sum: numberOrNull(execution.go_sum)
            };
            if (execution.id !== null && execution.id !== undefined && String(execution.id).trim() !== "") {
                normalized.id = String(execution.id);
            }
            return [normalized];
        });
    });
    return { orders: { order }, trades: { trade } };
}

export function normalizeFreedomUsMarketPhase(value) {
    const code = String(value || "").trim().toUpperCase().replaceAll(" ", "").replaceAll("_", "").replaceAll("-", "");
    if (["PREV", "PRE", "PREPRE", "PREMARKET"].includes(code)) return "PREMARKET";
    if (["OPEN", "REGULAR", "MARKET", "TRADING"].includes(code)) return "MARKET";
    if (["POST", "POSTPOST", "POSTMARKET", "AFTER", "AFTERHOURS"].includes(code)) return "POSTMARKET";
    if (["CLOSE", "CLOSED"].includes(code)) return "CLOSED";
    return null;
}

export function selectFreedomUsMarketStatus(eventSummary) {
    const rows = Array.isArray(eventSummary?.marketPreview) ? eventSummary.marketPreview : [];
    const normalizedCode = value => String(value || "").trim().toUpperCase();
    const safeValue = value => typeof value === "string"
        ? value.slice(0, 64)
        : typeof value === "number" && Number.isFinite(value) ? value : null;
    const toMarket = row => ({
        name: safeValue(row?.n),
        code: safeValue(row?.n2),
        providerStatus: safeValue(row?.s),
        openTime: safeValue(row?.o),
        closeTime: safeValue(row?.c),
        timezoneOffset: safeValue(row?.dt)
    });
    const providerTime = typeof eventSummary?.serverTime === "string"
        ? eventSummary.serverTime.slice(0, 40)
        : null;
    const fixRow = rows.find(row =>
        normalizedCode(row?.n2) === "FIX" || normalizedCode(row?.n) === "FIX"
    );
    const fixStatus = normalizeFreedomUsMarketPhase(fixRow?.s);
    if (fixStatus) {
        return {
            market: "US equities",
            ...toMarket(fixRow),
            code: "FIX",
            status: fixStatus,
            source: "FIX",
            providerTime
        };
    }

    const usRows = rows.filter(row => {
        const name = normalizedCode(row?.n);
        const code = normalizedCode(row?.n2);
        return name === "NASDAQ" || name === "NYSE" || code === "NASDAQ" || code === "NYSE";
    });
    const nasdaq = usRows.find(row => normalizedCode(row?.n2) === "NASDAQ" || normalizedCode(row?.n) === "NASDAQ");
    const nyse = usRows.find(row => normalizedCode(row?.n2) === "NYSE" || normalizedCode(row?.n) === "NYSE");
    const nasdaqStatus = normalizeFreedomUsMarketPhase(nasdaq?.s);
    const nyseStatus = normalizeFreedomUsMarketPhase(nyse?.s);
    if (nasdaqStatus && nyseStatus && nasdaqStatus !== nyseStatus) {
        return {
            market: "US equities",
            code: "US",
            status: "MIXED",
            source: "US_EXCHANGES",
            name: "NASDAQ / NYSE",
            providerStatus: "MIXED",
            openTime: null,
            closeTime: null,
            timezoneOffset: null,
            providerTime,
            exchanges: [toMarket(nasdaq), toMarket(nyse)]
        };
    }
    const selectedRow = nasdaqStatus ? nasdaq : nyseStatus ? nyse : null;
    const selectedStatus = nasdaqStatus || nyseStatus;
    if (!selectedRow || !selectedStatus) return null;
    return {
        market: "US equities",
        ...toMarket(selectedRow),
        code: "US",
        status: selectedStatus,
        source: "US_EXCHANGES",
        providerTime,
        exchanges: [nasdaq, nyse].filter(Boolean).map(toMarket)
    };
}

export function sanitizeFreedomPositions(response) {
    // A portfolio snapshot is a single atomic account+positions envelope.
    // Missing one array is not an empty array: reject it so callers retain the
    // last known-good snapshot rather than accidentally clearing exposure.
    const candidates = [
        response?.data?.result?.ps,
        response?.result?.ps,
        response?.data?.ps,
        response?.ps,
        response?.data?.result,
        response?.result
    ];
    const ps = candidates.find(value => value && typeof value === "object"
        && Array.isArray(value.acc) && Array.isArray(value.pos));
    const loaded = ps?.loaded === true || ps?.loaded === 1 || ps?.loaded === "1" || ps?.loaded === "true";
    if (!ps || (ps.loaded !== undefined && ps.loaded !== null && !loaded)) {
        throw new Error("TradeNet returned an invalid or unloaded portfolio snapshot.");
    }

    const numberOrNull = value => {
        if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    };
    const usdRows = rows => rows.filter(row =>
        row && typeof row === "object" && !Array.isArray(row) &&
        String(row.curr ?? row.base_currency ?? "").toUpperCase() === "USD"
    );

    const acc = usdRows(ps.acc).map(row => {
        const amount = numberOrNull(row.s);
        if (amount === null) {
            throw new Error("TradeNet returned a USD account row without a valid balance amount.");
        }
        return {
            curr: "USD",
            s: amount,
            currval: numberOrNull(row.currval),
            forecast_in: numberOrNull(row.forecast_in),
            forecast_out: numberOrNull(row.forecast_out),
            t2_in: numberOrNull(row.t2_in),
            t2_out: numberOrNull(row.t2_out)
        };
    });

    const pos = usdRows(ps.pos).map(row => {
        const quantity = numberOrNull(row.q);
        if (quantity === null) {
            throw new Error("TradeNet returned a USD position without a valid signed quantity.");
        }
        const ticker = String(row.i ?? row.base_contract_code ?? "").trim();
        if (!ticker) {
            throw new Error("TradeNet returned a USD position without an instrument ticker.");
        }
        const instrumentId = row.instr_id === undefined || row.instr_id === null
            ? null
            : String(row.instr_id).slice(0, 120);
        const issueNumber = row.issue_nb === undefined || row.issue_nb === null
            ? null
            : String(row.issue_nb).slice(0, 120);
        const type = typeof row.t === "string" || typeof row.t === "number" ? row.t : null;
        const kind = typeof row.k === "string" || typeof row.k === "number" ? row.k : null;
        return {
            i: ticker.slice(0, 40),
            name: String(row.name ?? row.name2 ?? row.i ?? "Unknown instrument").slice(0, 160),
            q: quantity,
            curr: "USD",
            mkt_price: numberOrNull(row.mkt_price),
            // TradeNet documents pos[].market_value and pos[].s as position market values.
            market_value: numberOrNull(row.market_value) ?? numberOrNull(row.s),
            bal_price_a: numberOrNull(row.bal_price_a),
            profit_close: numberOrNull(row.profit_close),
            acc_pos_id: numberOrNull(row.acc_pos_id),
            instr_id: instrumentId,
            issue_nb: issueNumber,
            t: type,
            k: kind,
            go: numberOrNull(row.go),
            vm: numberOrNull(row.vm)
        };
    });

    return {
        data: {
            result: {
                ps: { loaded: true, acc, pos }
            }
        }
    };
}

/** @returns {import("../src/types/portfolio").BrokerNetAssetsObservation} */
/** @param {unknown} response @param {string} reportDate @param {number} [receivedAt] @returns {import("../src/types/portfolio").BrokerNetAssetsObservation} */
export function sanitizeFreedomBrokerReportNetAssets(response, reportDate, receivedAt = Date.now()) {
    const isDateOnly = value => {
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const timestamp = Date.parse(value + "T00:00:00.000Z");
        return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
    };
    if (!isDateOnly(reportDate)) throw new Error("TradeNet broker report date is invalid.");
    if (!Number.isSafeInteger(receivedAt) || receivedAt <= 0) throw new Error("TradeNet broker report receipt time is invalid.");
    /** @param {string} reason */
    const invalidReport = reason => {
        throw createTradeNetSafeError("broker_report_invalid", 502, {
            phase: "broker_report_validation", reason
        });
    };

    const asRecord = value => value !== null && typeof value === "object" && !Array.isArray(value)
        ? /** @type {Record<string, unknown>} */ (value)
        : {};
    const responseRecord = asRecord(response);
    const resultRecord = asRecord(responseRecord.result);
    const resultDataRecord = asRecord(resultRecord.data);
    const directDataRecord = asRecord(responseRecord.data);
    const report = asRecord(resultDataRecord.report).account !== undefined
        ? asRecord(resultDataRecord.report)
        : asRecord(directDataRecord.report).account !== undefined
            ? asRecord(directDataRecord.report)
            : asRecord(resultRecord.report).account !== undefined
                ? asRecord(resultRecord.report)
                : asRecord(responseRecord.report);
    const account = asRecord(report.account);
    const netAssetsValue = account.net_assets;
    if (netAssetsValue === null || netAssetsValue === undefined ||
        (typeof netAssetsValue === "string" && netAssetsValue.trim() === "")) {
        invalidReport("missing_net_assets");
    }

    let netAssets;
    if (typeof netAssetsValue === "number") {
        if (!Number.isFinite(netAssetsValue)) invalidReport("invalid_net_assets");
        netAssets = netAssetsValue;
    } else if (typeof netAssetsValue === "string") {
        const normalizedNetAssets = netAssetsValue.trim();
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(normalizedNetAssets)) {
            invalidReport("invalid_net_assets");
        }
        netAssets = Number(normalizedNetAssets);
        if (!Number.isFinite(netAssets)) invalidReport("invalid_net_assets");
    } else {
        // JavaScript coerces [] and false to zero; only numeric values or numeric strings are valid.
        invalidReport("invalid_net_assets");
    }

    const positionsFrom = asRecord(account.positions_from_ts);
    const snapshot = asRecord(positionsFrom.ps);
    if (!Array.isArray(snapshot.acc) || !Array.isArray(snapshot.pos)) {
        invalidReport("incomplete_account_snapshot");
    }
    const accountRows = /** @type {unknown[]} */ (snapshot.acc);
    // TradeNet places the account base currency in plainAccountInfoData.
    // Prefer a net-assets-specific currency when supplied, then the documented
    // account base currency, before legacy account-level currency aliases.
    const plainAccountInfoData = asRecord(report.plainAccountInfoData);
    const explicitCurrencyValue = [
        account.net_assets_currency,
        plainAccountInfoData.base_currency,
        account.currency,
        account.curr
    ].find(value => typeof value === "string" && value.trim() !== "");
    const explicitCurrency = typeof explicitCurrencyValue === "string"
        ? explicitCurrencyValue.trim().toUpperCase()
        : "";
    const balanceCurrencies = [...new Set(accountRows
        .map(row => {
            if (row === null || typeof row !== "object" || Array.isArray(row)) return "";
            const balance = /** @type {Record<string, unknown>} */ (row);
            return typeof balance.curr === "string" ? balance.curr.trim().toUpperCase() : "";
        })
        .filter(value => /^[A-Z]{3}$/.test(value)))];
    const currency = explicitCurrency || (balanceCurrencies.length === 1 ? balanceCurrencies[0] : "");
    if (!/^[A-Z]{3}$/.test(currency) || currency !== "USD") {
        invalidReport(currency ? "non_usd_currency" : "currency_unavailable");
    }

    return {
        reportDate,
        timestamp: Date.parse(reportDate + "T00:00:00.000Z"),
        netAssets,
        currency: "USD",
        source: "tradenet-broker-report",
        reportType: "account_at_end",
        timePeriod: "23:59:59",
        receivedAt
    };
}

