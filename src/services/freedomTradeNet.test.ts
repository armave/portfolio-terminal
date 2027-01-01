import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requestTradeNet,
  requestTradeNetSessionInfo,
  TRADE_NET_COMMAND_METHODS
} from "./freedomTradeNet";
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


  it("uses an explicit API V3 HTTP method for every read command", () => {
    expect(TRADE_NET_COMMAND_METHODS).toEqual({
      getSidInfo: "GET",
      getPositionJson: "GET",
      getOPQ: "GET",
      getTradingLimits: "POST",
      getTradesHistory: "POST",
      getStockQuotesJson: "POST",
      getNews: "POST",
      getHloc: "POST",
      getUserCashFlows: "POST",
      getNotifyOrderJson: "POST",
      getCrossRatesForDate: "POST",
      getBrokerReport: "POST"
    });
  });

  it("sends GET commands without a body or Content-Type and signs only the timestamp", async () => {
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
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ result: {} }), { status: 200 }))
    );
    vi.stubGlobal("fetch", fetchMock);

    for (const command of ["getSidInfo", "getPositionJson", "getOPQ"] as const) {
      await requestTradeNet(env, command);
    }

    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (let index = 0; index < fetchMock.mock.calls.length; index += 1) {
      const [requestUrl, requestInit] = fetchMock.mock.calls[index] as [string, RequestInit];
      const headers = new Headers(requestInit.headers);
      expect(new URL(requestUrl).pathname).toBe(
        `/api/${["getSidInfo", "getPositionJson", "getOPQ"][index]}`
      );
      expect(requestInit.method).toBe("GET");
      expect(Object.prototype.hasOwnProperty.call(requestInit, "body")).toBe(false);
      expect(headers.has("Content-Type")).toBe(false);
      expect(headers.get("Accept")).toBe("application/json");
      expect(headers.get("User-Agent")).toBe("PortfolioNavigator/1.0.0 (+https://github.com/armave/portfolio-terminal)");
      expect(headers.get("X-NtApi-PublicKey")).toBe("public-key");
      expect(headers.get("X-NtApi-Sig")).toBe("010203");
      expect(signedMessages[index]).toBe(headers.get("X-NtApi-Timestamp"));
    }
  });

  it("serializes only documented GET account selectors into the query string", async () => {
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
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: {} }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await requestTradeNet(env, "getOPQ", { client_auth_login: "broker+test@example.com" });

    const [requestUrl, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const url = new URL(requestUrl);
    const headers = new Headers(requestInit.headers);
    expect(url.searchParams.get("client_auth_login")).toBe("broker+test@example.com");
    expect(requestInit.method).toBe("GET");
    expect(Object.prototype.hasOwnProperty.call(requestInit, "body")).toBe(false);
    expect(headers.has("Content-Type")).toBe(false);
    expect(signedMessages).toEqual([headers.get("X-NtApi-Timestamp")]);
  });

  it("rejects unsupported GET query shapes and parameters on getSidInfo before fetching", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(requestTradeNet(env, "getSidInfo", { client_user_id: 123 }))
      .rejects.toThrow("getSidInfo does not accept parameters");
    await expect(requestTradeNet(env, "getOPQ", { arbitrary: "value" }))
      .rejects.toThrow("Unsupported TradeNet GET query parameter");
    await expect(requestTradeNet(env, "getOPQ", { client_user_id: { nested: 123 } }))
      .rejects.toThrow("finite scalar values");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("recovers the latest active SID using a GET request and timestamp-only HMAC", async () => {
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
    const [requestUrl, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(requestInit.headers);
    expect(requestUrl).toBe("https://tradernet.com/api/getSidInfo");
    expect(requestInit.method).toBe("GET");
    expect(Object.prototype.hasOwnProperty.call(requestInit, "body")).toBe(false);
    expect(headers.has("Content-Type")).toBe(false);
    expect(headers.get("X-NtApi-PublicKey")).toBe("public-key");
    expect(headers.get("X-NtApi-Sig")).toBe("010203");
    const timestamp = headers.get("X-NtApi-Timestamp");
    expect(timestamp).not.toBeNull();
    expect(signedMessages).toEqual([timestamp]);
  });

  it("signs POST requests over the exact JSON body and timestamp", async () => {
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
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ result: {} }), { status: 200 }))
    );
    vi.stubGlobal("fetch", fetchMock);

    await requestTradeNet(env, "getTradesHistory", { sort: 0 });
    await requestTradeNet(env, "getNotifyOrderJson", { active_only: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const expectedBodies = ['{"sort":0}', '{"active_only":true}'];
    for (let index = 0; index < fetchMock.mock.calls.length; index += 1) {
      const [requestUrl, requestInit] = fetchMock.mock.calls[index] as [string, RequestInit];
      const headers = new Headers(requestInit.headers);
      expect(new URL(requestUrl).pathname).toBe(
        index === 0 ? "/api/getTradesHistory" : "/api/getNotifyOrderJson"
      );
      expect(requestInit.method).toBe("POST");
      expect(requestInit.body).toBe(expectedBodies[index]);
      expect(headers.get("Content-Type")).toBe("application/json");
      expect(headers.get("Accept")).toBe("application/json");
      expect(headers.get("User-Agent")).toBe("PortfolioNavigator/1.0.0 (+https://github.com/armave/portfolio-terminal)");
      const timestamp = headers.get("X-NtApi-Timestamp");
      expect(timestamp).not.toBeNull();
      expect(headers.get("X-NtApi-Sig")).toBe("010203");
      expect(signedMessages[index]).toBe(expectedBodies[index] + timestamp);
    }
  });

  it("keeps empty POST parameter payloads as JSON objects", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: {} }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await requestTradeNet(env, "getBrokerReport", {});

    const requestInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(requestInit.method).toBe("POST");
    expect(requestInit.body).toBe("{}");
    expect(new Headers(requestInit.headers).get("Content-Type")).toBe("application/json");
  });

  it("accepts a digit-only numeric-string user_id from getSidInfo", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        SID: "0123456789abcdef0123456789abcdef",
        user_id: "11100000111"
      }), { status: 200 })
    ));

    await expect(requestTradeNetSessionInfo(env)).resolves.toEqual({
      sid: "0123456789abcdef0123456789abcdef",
      userId: 11100000111
    });
  });

  it("rejects malformed, non-digit and unsafe user_id values", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    const invalidUserIds: unknown[] = [
      " 123", "+123", "-123", "1.23", "1e3", "9007199254740992", "0", 1.5, 0,
      Number.MAX_SAFE_INTEGER + 1
    ];
    const fetchMock = vi.fn();
    for (const userId of invalidUserIds) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
        SID: "0123456789abcdef0123456789abcdef",
        user_id: userId
      }), { status: 200 }));
    }
    vi.stubGlobal("fetch", fetchMock);

    for (let index = 0; index < invalidUserIds.length; index += 1) {
      await expect(requestTradeNetSessionInfo(env)).rejects.toMatchObject({
        code: "invalid_response",
        status: 502,
        diagnostics: { phase: "sid_recovery", reason: "invalid_payload", requestCommand: "getSidInfo" }
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(invalidUserIds.length);
  });

  it("does not treat getSidInfo HTTP 401 or 403 as an inactive session", async () => {
    stubCrypto();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Authorization error", code: null }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Authorization error", code: null }), { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(requestTradeNetSessionInfo(env)).rejects.toMatchObject({
      status: 401,
      diagnostics: { phase: "api_response", reason: "upstream_http_error", requestCommand: "getSidInfo" }
    });
    await expect(requestTradeNetSessionInfo(env)).rejects.toMatchObject({
      status: 403,
      diagnostics: { phase: "api_response", reason: "upstream_http_error", requestCommand: "getSidInfo" }
    });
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
