import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AI_FETCH_TIMEOUT_MS,
  ApiError,
  DEFAULT_FETCH_TIMEOUT_MS,
  FETCH_TIMEOUT_ERROR_MESSAGE,
  resolveDefaultTimeoutMs,
  safeFetch,
} from "./client";

describe("safeFetch timeout & AbortSignal composition", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("selects 45s default timeout for heavy AI endpoints and 15s for standard endpoints", () => {
    expect(resolveDefaultTimeoutMs("/api/v1/web/chat")).toBe(AI_FETCH_TIMEOUT_MS);
    expect(resolveDefaultTimeoutMs("/api/v1/web/receipt")).toBe(AI_FETCH_TIMEOUT_MS);
    expect(resolveDefaultTimeoutMs("/api/v1/web/receipt?retry=1")).toBe(AI_FETCH_TIMEOUT_MS);
    expect(resolveDefaultTimeoutMs("/api/v1/web/chat/history")).toBe(DEFAULT_FETCH_TIMEOUT_MS);
    expect(resolveDefaultTimeoutMs("/api/v1/web/transactions?month=2026-11")).toBe(
      DEFAULT_FETCH_TIMEOUT_MS,
    );
  });

  it("throws friendly retryable ApiError when request exceeds timeoutMs", async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const promise = safeFetch("/api/v1/web/chat", { method: "POST" }, { timeoutMs: 250 });
    const caught = promise.catch((e) => e);

    await vi.advanceTimersByTimeAsync(260);
    const err = await caught;

    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(0);
    expect((err as ApiError).code).toBe("REQUEST_TIMEOUT");
    expect((err as ApiError).message).toBe(FETCH_TIMEOUT_ERROR_MESSAGE);
  });

  it("propagates caller AbortError without converting it to timeout or network error", async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Caller cancelled");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const callerController = new AbortController();
    const promise = safeFetch(
      "/api/v1/web/dashboard?month=2026-11",
      { method: "GET", signal: callerController.signal },
      { timeoutMs: 15_000 },
    );

    callerController.abort();

    await expect(promise).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof Error && err.name === "AbortError" && !(err instanceof ApiError),
    );
  });
});
