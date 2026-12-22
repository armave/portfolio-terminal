import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearFreedomSocketData,
  clearFreedomTradeNetLoginCooldown,
  flushFreedomSocketData,
  queueFreedomSocketData,
  readFreedomTradeNetLoginCooldown,
  scheduleFreedomSocketFlush,
  sendFreedomSocketPong,
  writeFreedomTradeNetLoginCooldown
} from "../../worker/freedomSocketBroker.js";

function createState() {
  const values = new Map();
  return {
    values,
    freedomSocketPendingData: new Map(),
    freedomSocketFlushTimers: new Map(),
    freedomSocketLastDataSentAt: new Map(),
    freedomSocketLastPongSentAt: new Map(),
    freedomTradeNetLoginCooldown: null,
    freedomTradeNetLoginCooldownLoaded: false,
    ctx: {
      storage: {
        get: vi.fn(async (key) => values.get(key)),
        put: vi.fn(async (key, value) => { values.set(key, value); }),
        delete: vi.fn(async (key) => { values.delete(key); })
      }
    },
    closeFreedomMarketDepthSession: vi.fn()
  };
}

function createClient(attachment: Record<string, unknown> = { batchProtocolVersion: 1 }) {
  const send = vi.fn<(data: string) => void>();
  const close = vi.fn<(code?: number, reason?: string) => void>();
  return {
    readyState: 1,
    send,
    close,
    deserializeAttachment: vi.fn(() => attachment)
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TradeNet WebSocket broker helpers", () => {
  it("batches keyed messages and merges partial quote ticks", () => {
    vi.useFakeTimers();
    const state = createState();
    const client = createClient();
    queueFreedomSocketData(state, client, "quote:AAPL.US", {
      type: "quote", data: { price: 100, change: 1 }
    });
    queueFreedomSocketData(state, client, "quote:AAPL.US", {
      type: "quote", data: { price: 101 }
    });
    queueFreedomSocketData(state, client, "portfolio", { type: "portfolio", data: { cash: 10 } });

    expect(client.send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(client.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(client.send.mock.calls[0][0])).toEqual({
      type: "batch",
      messages: [
        { type: "quote", data: { price: 101, change: 1 } },
        { type: "portfolio", data: { cash: 10 } }
      ]
    });
    expect(state.freedomSocketPendingData.has(client)).toBe(false);
  });

  it("keeps a one-second send floor and avoids duplicate flush timers", () => {
    vi.useFakeTimers();
    const state = createState();
    const client = createClient();
    queueFreedomSocketData(state, client, "one", { type: "one" });
    vi.advanceTimersByTime(0);
    queueFreedomSocketData(state, client, "two", { type: "two" });
    scheduleFreedomSocketFlush(state, client);
    expect(state.freedomSocketFlushTimers.size).toBe(1);
    vi.advanceTimersByTime(999);
    expect(client.send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(client.send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(client.send.mock.calls[1][0])).toEqual({ type: "two" });
  });

  it("keeps legacy clients on the immediate one-message wire format", () => {
    const state = createState();
    const client = createClient({ batchProtocolVersion: 0 });
    queueFreedomSocketData(state, client, "quote:AAPL.US", { type: "quote", data: { price: 1 } });
    expect(client.send).toHaveBeenCalledWith(JSON.stringify({ type: "quote", data: { price: 1 } }));
    expect(state.freedomSocketPendingData.size).toBe(0);
  });

  it("cleans queued socket state when a client is not open", () => {
    const state = createState();
    const client = createClient();
    client.readyState = 3;
    state.freedomSocketPendingData.set(client, new Map([["queued", { type: "queued" }]]));
    state.freedomSocketLastDataSentAt.set(client, Date.now());
    flushFreedomSocketData(state, client);
    expect(state.freedomSocketPendingData.has(client)).toBe(false);
    expect(state.freedomSocketLastDataSentAt.has(client)).toBe(false);
  });

  it("closes regular clients after a failed send and closes scoped depth sessions", () => {
    const state = createState();
    const regular = createClient({ batchProtocolVersion: 0 });
    regular.send.mockImplementation(() => { throw new Error("closed"); });
    queueFreedomSocketData(state, regular, "message", { type: "event" });
    // Legacy delivery is immediate; no pending timer is needed.
    expect(regular.close).toHaveBeenCalledWith(1011, "WebSocket data delivery failed");

    const depth = createClient({ batchProtocolVersion: 1, stream: "market-depth", streamId: "stream-1" });
    depth.send.mockImplementation(() => { throw new Error("closed"); });
    state.freedomSocketPendingData.set(depth, new Map([["depth", { type: "depth" }]]));
    flushFreedomSocketData(state, depth);
    expect(state.closeFreedomMarketDepthSession).toHaveBeenCalledWith(
      "stream-1", "Market Depth client disconnected"
    );
    expect(depth.close).not.toHaveBeenCalled();
  });

  it("clears per-client timers and pacing state", () => {
    vi.useFakeTimers();
    const state = createState();
    const client = createClient();
    queueFreedomSocketData(state, client, "queued", { type: "queued" });
    state.freedomSocketLastPongSentAt.set(client, Date.now());
    clearFreedomSocketData(state, client);
    expect(state.freedomSocketPendingData.has(client)).toBe(false);
    expect(state.freedomSocketFlushTimers.has(client)).toBe(false);
    expect(state.freedomSocketLastDataSentAt.has(client)).toBe(false);
    expect(state.freedomSocketLastPongSentAt.has(client)).toBe(false);
  });

  it("throttles WebSocket pongs to the same bounded interval", () => {
    vi.useFakeTimers();
    const state = createState();
    const client = createClient();
    sendFreedomSocketPong(state, client);
    sendFreedomSocketPong(state, client);
    expect(client.send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    sendFreedomSocketPong(state, client);
    expect(client.send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(client.send.mock.calls[0][0]).type).toBe("pong");
  });

  it("loads, expires, persists and clears the durable login cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T00:00:00.000Z"));
    const state = createState();

    expect(await readFreedomTradeNetLoginCooldown(state)).toBeNull();
    expect(state.ctx.storage.get).toHaveBeenCalledTimes(1);
    const blocked = await writeFreedomTradeNetLoginCooldown(state, "login_blocked", 2_500);
    expect(blocked).toEqual({ kind: "login_blocked", until: Date.now() + 2_500 });
    expect(await readFreedomTradeNetLoginCooldown(state)).toEqual(blocked);

    vi.advanceTimersByTime(2_500);
    expect(await readFreedomTradeNetLoginCooldown(state)).toBeNull();
    expect(state.ctx.storage.delete).toHaveBeenCalledTimes(1);

    const indefinite = await writeFreedomTradeNetLoginCooldown(state, "rate_limited", null);
    expect(indefinite).toEqual({ kind: "rate_limited", until: null });
    expect(await readFreedomTradeNetLoginCooldown(state)).toEqual(indefinite);
    await clearFreedomTradeNetLoginCooldown(state);
    expect(state.freedomTradeNetLoginCooldown).toBeNull();
    expect(await readFreedomTradeNetLoginCooldown(state)).toBeNull();
  });

  it("rejects malformed stored cooldown values without treating them as active", async () => {
    const state = createState();
    state.values.set("freedom:tradenet-login-cooldown:v1", { kind: "unknown", until: null });
    expect(await readFreedomTradeNetLoginCooldown(state)).toBeNull();
    expect(state.freedomTradeNetLoginCooldownLoaded).toBe(true);
  });
});
