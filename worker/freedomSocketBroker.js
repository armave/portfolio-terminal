// @ts-check

export const FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY = "freedom:tradenet-login-cooldown:v1";
export const FREEDOM_TRADENET_API_KEY_EDGE_DENIAL_KEY = "freedom:tradenet-api-key-edge-denial:v1";
const FREEDOM_SOCKET_DATA_MIN_INTERVAL_MS = 1_000;

/** @typedef {Record<string, unknown>} SocketAttachment */
/** @typedef {Record<string, unknown>} SocketMessage */
/**
 * @typedef {{
 *   readyState: number,
 *   send: (data: string) => void,
 *   close: (code?: number, reason?: string) => void,
 *   deserializeAttachment?: () => unknown
 * }} FreedomSocketClient
 */
/**
 * @typedef {{
 *   get: (key: string) => Promise<unknown>,
 *   put: (key: string, value: unknown) => Promise<unknown>,
 *   delete: (key: string) => Promise<unknown>
 * }} FreedomSocketStorage
 */
/** @typedef {{kind: "login_blocked" | "rate_limited" | "login_edge_denied" | "edge_denied", until: number | null}} FreedomTradeNetLoginCooldown */
/**
 * @typedef {{
 *   freedomSocketPendingData: Map<FreedomSocketClient, Map<string, SocketMessage>>,
 *   freedomSocketFlushTimers: Map<FreedomSocketClient, ReturnType<typeof setTimeout>>,
 *   freedomSocketLastDataSentAt: Map<FreedomSocketClient, number>,
 *   freedomSocketLastPongSentAt: Map<FreedomSocketClient, number>,
 *   freedomTradeNetLoginCooldown: FreedomTradeNetLoginCooldown | null,
 *   freedomTradeNetLoginCooldownLoaded: boolean,
 *   ctx: {storage: FreedomSocketStorage},
 *   closeFreedomMarketDepthSession: (streamId: string, reason: string) => unknown
 * }} FreedomSocketBrokerState
 */

/**
 * @param {unknown} value
 * @returns {value is SocketAttachment}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {FreedomSocketBrokerState} state
 * @param {FreedomSocketClient} client
 * @returns {void}
 */
export function clearFreedomSocketData(state, client) {
  const timer = state.freedomSocketFlushTimers.get(client);
  if (timer !== undefined) clearTimeout(timer);
  state.freedomSocketFlushTimers.delete(client);
  state.freedomSocketPendingData.delete(client);
  state.freedomSocketLastDataSentAt.delete(client);
  state.freedomSocketLastPongSentAt.delete(client);
}

/**
 * @param {FreedomSocketBrokerState} state
 * @param {FreedomSocketClient} client
 * @returns {void}
 */
export function scheduleFreedomSocketFlush(state, client) {
  if (state.freedomSocketFlushTimers.has(client)) return;
  const now = Date.now();
  const lastSentAt = state.freedomSocketLastDataSentAt.get(client);
  const delay = typeof lastSentAt === "number" && Number.isFinite(lastSentAt)
    ? Math.max(0, lastSentAt + FREEDOM_SOCKET_DATA_MIN_INTERVAL_MS - now)
    : 0;
  const timer = setTimeout(() => {
    state.freedomSocketFlushTimers.delete(client);
    flushFreedomSocketData(state, client);
  }, delay);
  state.freedomSocketFlushTimers.set(client, timer);
}

/**
 * @param {FreedomSocketBrokerState} state
 * @param {FreedomSocketClient} client
 * @returns {void}
 */
export function flushFreedomSocketData(state, client) {
  const queued = state.freedomSocketPendingData.get(client);
  if (!queued || queued.size === 0) {
    state.freedomSocketPendingData.delete(client);
    return;
  }
  if (!client || client.readyState !== 1) {
    clearFreedomSocketData(state, client);
    return;
  }

  const lastSentAt = state.freedomSocketLastDataSentAt.get(client);
  const delay = typeof lastSentAt === "number" && Number.isFinite(lastSentAt)
    ? Math.max(0, lastSentAt + FREEDOM_SOCKET_DATA_MIN_INTERVAL_MS - Date.now())
    : 0;
  if (delay > 0) {
    scheduleFreedomSocketFlush(state, client);
    return;
  }

  const timer = state.freedomSocketFlushTimers.get(client);
  if (timer !== undefined) clearTimeout(timer);
  state.freedomSocketFlushTimers.delete(client);

  const messages = [...queued.values()];
  queued.clear();
  const frame = messages.length === 1
    ? messages[0]
    : { type: "batch", messages };
  try {
    client.send(JSON.stringify(frame));
    state.freedomSocketLastDataSentAt.set(client, Date.now());
    state.freedomSocketPendingData.delete(client);
  } catch {
    clearFreedomSocketData(state, client);
    const attachment = client.deserializeAttachment?.();
    if (isRecord(attachment) && attachment.stream === "market-depth" &&
        typeof attachment.streamId === "string") {
      state.closeFreedomMarketDepthSession(attachment.streamId, "Market Depth client disconnected");
    } else {
      try { client.close(1011, "WebSocket data delivery failed"); } catch { /* already closed */ }
    }
  }
}

/**
 * @param {FreedomSocketBrokerState} state
 * @param {FreedomSocketClient} client
 * @param {string} key
 * @param {SocketMessage} message
 * @returns {void}
 */
export function queueFreedomSocketData(state, client, key, message) {
  if (!client || client.readyState !== 1) return;
  const attachment = client.deserializeAttachment?.();
  if (!isRecord(attachment) || attachment.batchProtocolVersion !== 1) {
    try {
      client.send(JSON.stringify(message));
    } catch {
      clearFreedomSocketData(state, client);
      if (isRecord(attachment) && attachment.stream === "market-depth" &&
          typeof attachment.streamId === "string") {
        state.closeFreedomMarketDepthSession(attachment.streamId, "Market Depth client disconnected");
      } else {
        try { client.close(1011, "WebSocket data delivery failed"); } catch { /* already closed */ }
      }
    }
    return;
  }

  let pending = state.freedomSocketPendingData.get(client);
  if (!pending) {
    pending = new Map();
    state.freedomSocketPendingData.set(client, pending);
  }
  const previous = pending.get(key);
  if (typeof key === "string" && key.startsWith("quote:") &&
      previous?.type === "quote" && message?.type === "quote" &&
      isRecord(previous.data) && isRecord(message.data)) {
    // q rows may be partial. Retain fields observed earlier in this
    // one-second window while allowing the newest tick to win per field.
    pending.set(key, {
      ...previous,
      ...message,
      data: { ...previous.data, ...message.data }
    });
  } else {
    pending.set(key, message);
  }
  scheduleFreedomSocketFlush(state, client);
}

/**
 * @param {FreedomSocketBrokerState} state
 * @param {FreedomSocketClient} client
 * @returns {void}
 */
export function sendFreedomSocketPong(state, client) {
  const now = Date.now();
  const lastSentAt = state.freedomSocketLastPongSentAt.get(client);
  if (typeof lastSentAt === "number" && Number.isFinite(lastSentAt) && now - lastSentAt < FREEDOM_SOCKET_DATA_MIN_INTERVAL_MS) return;
  state.freedomSocketLastPongSentAt.set(client, now);
  try { client.send(JSON.stringify({ type: "pong", at: now })); } catch { /* disconnected client */ }
}

/**
 * @param {FreedomSocketBrokerState} state
 * @returns {Promise<FreedomTradeNetLoginCooldown | null>}
 */
export async function readFreedomTradeNetLoginCooldown(state) {
  if (!state.freedomTradeNetLoginCooldownLoaded) {
    const stored = await state.ctx.storage.get(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY);
    const candidate = isRecord(stored) ? stored : null;
    const kind = candidate?.kind;
    const until = candidate?.until;
    state.freedomTradeNetLoginCooldown = candidate &&
      (until === null || (typeof until === "number" && Number.isFinite(until))) &&
      (kind === "login_blocked" || kind === "rate_limited" || kind === "login_edge_denied" || kind === "edge_denied")
      ? { kind, until }
      : null;
    state.freedomTradeNetLoginCooldownLoaded = true;
  }

  const cooldown = state.freedomTradeNetLoginCooldown;
  if (!cooldown) return null;
  // Null means TradeNet supplied no usable retry window: stay blocked and
  // do not create more login attempts until support confirms recovery.
  if (cooldown.until === null || cooldown.until > Date.now()) return cooldown;

  state.freedomTradeNetLoginCooldown = null;
  await state.ctx.storage.delete(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY);
  return null;
}

/**
 * @param {FreedomSocketBrokerState} state
 * @param {"login_blocked" | "rate_limited" | "login_edge_denied" | "edge_denied"} kind
 * @param {number | null} retryAfterMs
 * @returns {Promise<FreedomTradeNetLoginCooldown>}
 */
export async function writeFreedomTradeNetLoginCooldown(state, kind, retryAfterMs) {
  const cooldown = {
    kind,
    until: typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)
      ? Date.now() + Math.max(0, Math.ceil(retryAfterMs))
      : null
  };
  state.freedomTradeNetLoginCooldown = cooldown;
  state.freedomTradeNetLoginCooldownLoaded = true;
  await state.ctx.storage.put(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY, cooldown);
  return cooldown;
}

/**
 * @param {FreedomSocketBrokerState} state
 * @returns {Promise<void>}
 */
export async function clearFreedomTradeNetLoginCooldown(state) {
  state.freedomTradeNetLoginCooldown = null;
  state.freedomTradeNetLoginCooldownLoaded = true;
  await state.ctx.storage.delete(FREEDOM_TRADENET_LOGIN_COOLDOWN_KEY);
}
