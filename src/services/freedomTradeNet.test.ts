import { afterEach, describe, expect, it, vi } from "vitest";
import { requestTradeNet, requestTradeNetSessionInfo } from "./freedomTradeNet";
import { TRADE_NET_UPSTREAM_TIMEOUT_MS } from "./tradeNetTimeouts.js";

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
  it("classifies ordinary REST transport failures without leaking provider text", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed token=private-sentinel")));

    const error = await requestTradeNet(env, "getTradesHistory", { sort: 0 }).catch(value => value);
    expect(error).toMatchObject({
      code: "api_request_network_error",
      status: 502,
      diagnostics: {
        phase: "api_request",
        reason: "network_error",
        requestCommand: "getTradesHistory"
      }
    });
    expect(JSON.stringify(error)).not.toContain("private-sentinel");
  });

  it("returns 504 for an ordinary API request timeout", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("private timeout", "TimeoutError")));

    await expect(requestTradeNet(env, "getPositionJson"))
      .rejects.toMatchObject({
        code: "api_request_timeout",
        status: 504,
        diagnostics: { phase: "api_request", reason: "timeout", requestCommand: "getPositionJson" }
      });
  });

  it("reports missing API secrets as a configuration failure, not an upstream 502", async () => {
    await expect(requestTradeNet({}, "getPositionJson"))
      .rejects.toMatchObject({
        code: "api_secrets_missing",
        status: 503,
        diagnostics: { phase: "api_signing", reason: "credentials_missing", requestCommand: "getPositionJson" }
      });
  });

  it("classifies signing failures without exposing cryptographic implementation errors", async () => {
    vi.stubGlobal("crypto", {
      subtle: { importKey: vi.fn().mockRejectedValue(new Error("private crypto implementation detail")) }
    } as unknown as Crypto);

    await expect(requestTradeNet(env, "getPositionJson"))
      .rejects.toMatchObject({
        code: "api_signing_failed",
        status: 502,
        diagnostics: { phase: "api_signing", reason: "signing_failed", requestCommand: "getPositionJson" }
      });
  });


  it("identifies signed TradeNet API requests with the Portfolio Navigator User-Agent", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ result: {} }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);

    await requestTradeNet(env, "getPositionJson");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://tradernet.com/api/getPositionJson",
      expect.objectContaining({
        headers: expect.objectContaining({
          "Accept": "application/json",
          "Content-Type": "application/json",
          "User-Agent": "PortfolioNavigator/1.0.0 (+https://github.com/armave/portfolio-terminal)"
        })
      })
    );
  });

  it("recovers the latest active SID with an empty body and timestamp-only HMAC", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    const signedMessages: string[] = [];
    vi.stubGlobal("crypto", {
      subtle: {
        importKey: vi.fn().mockResolvedValue({} as CryptoKey),
        sign: vi.fn(async (_algorithm: AlgorithmIdentifier, _key: CryptoKey, data: BufferSource) => {
          signedMessages.push(new TextDecoder().decode(data));
          return new Uint8Array([1, 2, 3]).buffer;
        })
      }
    } as unknown as Crypto);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ SID: "0123456789abcdef0123456789abcdef", user_id: 123456 }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(requestTradeNetSessionInfo(env)).resolves.toEqual({
      sid: "0123456789abcdef0123456789abcdef",
      userId: 123456
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://tradernet.com/api/getSidInfo",
      expect.objectContaining({
        method: "POST",
        body: "",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-NtApi-PublicKey": "public-key",
          "X-NtApi-Sig": "010203",
          "X-NtApi-Timestamp": expect.any(String)
        })
      })
    );
    const requestInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const timestamp = new Headers(requestInit.headers).get("X-NtApi-Timestamp");
    expect(timestamp).not.toBeNull();
    expect(signedMessages).toEqual([timestamp]);
  });

  it("signs parameterized requests over the exact JSON body and timestamp", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    const signedMessages: string[] = [];
    vi.stubGlobal("crypto", {
      subtle: {
        importKey: vi.fn().mockResolvedValue({} as CryptoKey),
        sign: vi.fn(async (_algorithm: AlgorithmIdentifier, _key: CryptoKey, data: BufferSource) => {
          signedMessages.push(new TextDecoder().decode(data));
          return new Uint8Array([1, 2, 3]).buffer;
        })
      }
    } as unknown as Crypto);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ result: { trades: [] } }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);

    await requestTradeNet(env, "getTradesHistory", { sort: 0 });

    const requestInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const timestamp = new Headers(requestInit.headers).get("X-NtApi-Timestamp");
    expect(requestInit.body).toBe('{"sort":0}');
    expect(timestamp).not.toBeNull();
    expect(signedMessages).toEqual(['{"sort":0}' + timestamp]);
  });

  it("classifies rejected SID-recovery responses without exposing upstream bodies", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("<html>challenge private-marker</html>", {
        status: 403,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Server": "cloudflare",
          "CF-Mitigated": "challenge",
          "CF-Ray": "a71fac816c702af4-EVN"
        }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: "provider-private-message",
        code: "AUTH_DENIED"
      }), {
        status: 403,
        headers: {
          "Content-Type": "application/json",
          "Server": "cloudflare",
          "CF-Ray": "a71fac816c702af5-EVN"
        }
      }));
    vi.stubGlobal("fetch", fetchMock);

    const htmlFailure = await requestTradeNetSessionInfo(env).catch(value => value);
    expect(htmlFailure).toMatchObject({
      code: "access_forbidden",
      status: 403,
      diagnostics: {
        phase: "api_response",
        reason: "upstream_http_error",
        requestCommand: "getSidInfo",
        upstreamHttpStatus: 403,
        responseContentType: "html",
        responseBodyFormat: "html",
        upstreamServer: "cloudflare",
        cloudflareMitigated: "challenge",
        cloudflareRay: "a71fac816c702af4-EVN"
      }
    });
    expect(JSON.stringify(htmlFailure)).not.toContain("challenge private-marker");

    const jsonFailure = await requestTradeNetSessionInfo(env).catch(value => value);
    expect(jsonFailure).toMatchObject({
      code: "access_forbidden",
      status: 403,
      diagnostics: {
        phase: "api_response",
        reason: "upstream_http_error",
        requestCommand: "getSidInfo",
        upstreamHttpStatus: 403,
        responseContentType: "json",
        responseBodyFormat: "json",
        upstreamServer: "cloudflare",
        cloudflareRay: "a71fac816c702af5-EVN"
      }
    });
    expect(JSON.stringify(jsonFailure)).not.toContain("provider-private-message");
  });

  it("distinguishes an explicit no-active-session response from malformed session data", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ SID: null, user_id: null }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ SID: null, user_id: 123456 }), { status: 200 })));

    await expect(requestTradeNetSessionInfo(env)).resolves.toEqual({ sid: null, userId: null });
    await expect(requestTradeNetSessionInfo(env)).rejects.toMatchObject({
      code: "invalid_response",
      status: 502,
      diagnostics: { phase: "sid_recovery", reason: "invalid_payload", requestCommand: "getSidInfo" }
    });
  });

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

  it("uses the shared upstream timeout for ordinary TradeNet commands", async () => {
    stubCrypto();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout")
      .mockImplementation(() => new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ result: {} }), { status: 200 })
    ));

    await requestTradeNet(env, "getPositionJson");

    expect(timeoutSpy).toHaveBeenCalledWith(TRADE_NET_UPSTREAM_TIMEOUT_MS);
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
