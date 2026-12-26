import { afterEach, describe, expect, it, vi } from "vitest";
import { requestTradeNet } from "./freedomTradeNet";

const env = {
  FREEDOM_PUBLIC_KEY: "public-key",
  FREEDOM_PRIVATE_KEY: "private-key"
};

function stubCrypto(): void {
  vi.stubGlobal("crypto", {
    subtle: {
      importKey: vi.fn().mockResolvedValue({} as CryptoKey),
      sign: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    }
  } as unknown as Crypto);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("TradeNet request timeout policy", () => {
  it("uses the longer caller-provided timeout for broker reports", async () => {
    stubCrypto();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout")
      .mockImplementation(() => new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ result: { data: {} } }), { status: 200 })
    ));

    await requestTradeNet(env, "getBrokerReport", { date_end: "2026-12-23" }, 30_000);

    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
  });

  it("keeps the existing 12-second timeout for other TradeNet commands", async () => {
    stubCrypto();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout")
      .mockImplementation(() => new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ result: {} }), { status: 200 })
    ));

    await requestTradeNet(env, "getPositionJson");

    expect(timeoutSpy).toHaveBeenCalledWith(12_000);
  });

  it("treats response-body timeouts as retryable transport failures", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout")
      .mockImplementation(() => new AbortController().signal);
    const timedOutResponse = {
      ok: true,
      json: vi.fn().mockRejectedValue(new DOMException("response body timeout", "TimeoutError"))
    } as unknown as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(timedOutResponse));

    await expect(requestTradeNet(env, "getBrokerReport", {}, 30_000))
      .rejects.toMatchObject({
        code: "broker_report_timeout",
        status: 504,
        diagnostics: { phase: "broker_report_request", reason: "timeout" }
      });
  });

  it("returns a safe timeout classification without retaining transport details", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout")
      .mockImplementation(() => new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(
      new DOMException("upstream timeout detail", "TimeoutError")
    ));

    await expect(requestTradeNet(env, "getBrokerReport", {}, 30_000))
      .rejects.toMatchObject({
        code: "broker_report_timeout",
        status: 504,
        diagnostics: { phase: "broker_report_request", reason: "timeout" }
      });
  });
});
