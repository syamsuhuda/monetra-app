import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatTab } from "../components/chat/ChatTab";
import { HistoryTab } from "../components/HistoryTab";
import {
  FinancialDataProvider,
  useFinancialData,
} from "./FinancialDataContext";
import { mergeSyncedChatMessages } from "../hooks/useChatSession";
import * as api from "../lib/api";
import * as clientApi from "../lib/api/client";
import type { WebChatMessage } from "../types/chat";

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Smart Versioned Sync & Anti-Race-Condition Guards", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
  });

  it("enforces single-flight polling, coalesces focus+visibilitychange, pauses when hidden, and backs off on errors", async () => {
    vi.useFakeTimers();
    const d1 = createDeferred<clientApi.SyncStateResponse>();
    const syncSpy = vi
      .spyOn(clientApi, "fetchSyncState")
      .mockReturnValueOnce(d1.promise)
      .mockResolvedValueOnce({
        financeVersion: "v1_fin_2",
        chatVersion: "v1_chat_1",
        settingsVersion: "v1_set_1",
      })
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce({
        financeVersion: "v1_fin_2",
        chatVersion: "v1_chat_2",
        settingsVersion: "v1_set_1",
      });

    let finVer = -1;
    let chatVer = -1;
    function Observer() {
      const { financeVersion, chatVersion } = useFinancialData();
      finVer = financeVersion ?? 0;
      chatVer = chatVersion ?? 0;
      return <span data-testid="versions">{`${finVer}:${chatVer}`}</span>;
    }

    render(
      <FinancialDataProvider authToken="tok-1" onUnauthorized={vi.fn()}>
        <Observer />
      </FinancialDataProvider>,
    );

    // Initial baseline request is in-flight
    expect(syncSpy).toHaveBeenCalledTimes(1);

    // Simultaneous focus + visibilitychange while request is still in-flight -> must NOT stack
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(syncSpy).toHaveBeenCalledTimes(1);

    // Resolve initial baseline -> queued wake-up follow-up immediately runs once and bumps financeVersion
    await act(async () => {
      d1.resolve({
        financeVersion: "v1_fin_1",
        chatVersion: "v1_chat_1",
        settingsVersion: "v1_set_1",
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Coalesced follow-up ran once -> financeVersion changed from v1_fin_1 to v1_fin_2
    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect(finVer).toBe(1);
    expect(chatVer).toBe(0);

    // Pause while hidden
    await act(async () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(syncSpy).toHaveBeenCalledTimes(2);

    // Resume visible -> triggers 3rd call which fails -> next poll backs off to 10s (not 5s)
    await act(async () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      vi.advanceTimersByTime(2_000);
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(syncSpy).toHaveBeenCalledTimes(3);

    // At 5s later (backoff is 10s) -> must NOT have polled yet
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(syncSpy).toHaveBeenCalledTimes(3);

    // At 10s total -> polls 4th time, chatVersion changes & bumps chat only
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      await Promise.resolve();
    });
    expect(syncSpy).toHaveBeenCalledTimes(4);
    expect(chatVer).toBe(1);
    expect(finVer).toBe(1);
  });

  it("stops polling immediately on 401 without looping", async () => {
    vi.useFakeTimers();
    const onUnauthorized = vi.fn();
    const syncSpy = vi
      .spyOn(clientApi, "fetchSyncState")
      .mockImplementationOnce(async (_tok, unauth) => {
        unauth();
        throw new clientApi.ApiError("Unauthorized", 401);
      });

    render(
      <FinancialDataProvider authToken="tok-expired" onUnauthorized={onUnauthorized}>
        <div>child</div>
      </FinancialDataProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledTimes(1);

    // Advancing timers and firing wake events must NOT re-poll after 401
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("online"));
    });
    expect(syncSpy).toHaveBeenCalledTimes(1);
  });

  it("discards late out-of-order fetchSyncState responses after hide/resume abort", async () => {
    vi.useFakeTimers();
    const d2Stale = createDeferred<clientApi.SyncStateResponse>();
    const syncSpy = vi
      .spyOn(clientApi, "fetchSyncState")
      .mockResolvedValueOnce({
        financeVersion: "v1_fin_1",
        chatVersion: "v1_chat_1",
        settingsVersion: "v1_set_1",
      })
      .mockReturnValueOnce(d2Stale.promise)
      .mockResolvedValueOnce({
        financeVersion: "v1_fin_3",
        chatVersion: "v1_chat_1",
        settingsVersion: "v1_set_1",
      })
      .mockResolvedValueOnce({
        financeVersion: "v1_fin_3",
        chatVersion: "v1_chat_1",
        settingsVersion: "v1_set_1",
      });

    let finVer = -1;
    let chatVer = -1;
    function Observer() {
      const { financeVersion, chatVersion } = useFinancialData();
      finVer = financeVersion ?? 0;
      chatVer = chatVersion ?? 0;
      return <span>{`${finVer}:${chatVer}`}</span>;
    }

    render(
      <FinancialDataProvider authToken="tok-ooo" onUnauthorized={vi.fn()}>
        <Observer />
      </FinancialDataProvider>,
    );

    // Initial baseline
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(finVer).toBe(0);

    // Poll #2 starts (slow request ignoring AbortSignal)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(syncSpy).toHaveBeenCalledTimes(2);

    // Hide tab (aborts #2), then resume after cooldown -> single-flight queues follow-up #3
    await act(async () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      vi.advanceTimersByTime(2_000);
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect(finVer).toBe(0);
    expect(chatVer).toBe(0);

    // Stale aborted #2 resolves late with different hashes -> MUST be discarded completely,
    // and queued follow-up #3 immediately runs and applies v1_fin_3
    await act(async () => {
      d2Stale.resolve({
        financeVersion: "v1_fin_2_stale",
        chatVersion: "v1_chat_stale",
        settingsVersion: "v1_set_stale",
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(syncSpy).toHaveBeenCalledTimes(3);
    expect(finVer).toBe(1);
    expect(chatVer).toBe(0);

    // Poll #4 matches #3 -> no spurious bump (baseline stayed v1_fin_3)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      await Promise.resolve();
    });
    expect(syncSpy).toHaveBeenCalledTimes(4);
    expect(finVer).toBe(1);
    expect(chatVer).toBe(0);
  });

  it("merges chat history deterministically without duplicates", () => {
    const olderMsg: WebChatMessage = {
      id: "m-old",
      role: "user",
      text: "pesan lama",
      createdAt: "2026-12-20T01:00:00Z",
    };
    const m1: WebChatMessage = {
      id: "m-1",
      role: "user",
      text: "kopi 20k",
      createdAt: "2026-12-22T01:00:00Z",
    };
    const m2: WebChatMessage = {
      id: "m-2",
      role: "assistant",
      text: "Tercatat Rp20.000",
      createdAt: "2026-12-22T01:00:05Z",
    };
    const m3: WebChatMessage = {
      id: "m-3",
      role: "user",
      text: "dari whatsapp",
      createdAt: "2026-12-22T01:01:00Z",
    };
    const unsent: WebChatMessage = {
      id: "temp-1",
      role: "user",
      text: "sedang dikirim",
      createdAt: "2026-12-22T01:02:00Z",
      status: "sending",
    };

    // Merge keeps paginated olderMsg, deduplicates m1/m2, appends m3, preserves unsent temp-1
    const merged = mergeSyncedChatMessages(
      [olderMsg, m1, m2, unsent],
      [m1, m2, m3],
      new Set(["m-old", "m-1", "m-2"]),
    );
    expect(merged.map((m) => m.id)).toEqual(["m-old", "m-1", "m-2", "m-3", "temp-1"]);

    // Remote reset (empty server list) clears prior synced messages
    const cleared = mergeSyncedChatMessages(
      [m1, m2],
      [],
      new Set(["m-1", "m-2"]),
    );
    expect(cleared).toEqual([]);

    // Remote reset followed by 1 new message (zero overlap, < 30) replaces old list cleanly
    const freshAfterReset: WebChatMessage = {
      id: "m-new-1",
      role: "user",
      text: "halo baru",
      createdAt: "2026-12-22T02:00:00Z",
    };
    const resetReplaced = mergeSyncedChatMessages(
      [m1, m2],
      [freshAfterReset],
      new Set(["m-1", "m-2"]),
    );
    expect(resetReplaced.map((m) => m.id)).toEqual(["m-new-1"]);
  });

  it("defers ChatTab background sync while sending locally and preserves user draft input", async () => {
    const user = userEvent.setup();
    const m1: WebChatMessage = {
      id: "m-1",
      role: "user",
      text: "halo awal",
      createdAt: "2026-12-22T01:00:00Z",
    };
    const mWa: WebChatMessage = {
      id: "m-wa",
      role: "assistant",
      text: "Pesan dari WhatsApp",
      createdAt: "2026-12-22T01:02:00Z",
    };
    const mWa2: WebChatMessage = {
      id: "m-wa-2",
      role: "assistant",
      text: "Pesan kedua dari WhatsApp",
      createdAt: "2026-12-22T01:03:00Z",
    };

    const sendDeferred = createDeferred<api.SendChatMessageResult>();
    const onUnauthorized = vi.fn();
    const onConsumeQueuedMessage = vi.fn();
    const historySpy = vi
      .spyOn(api, "fetchHistory")
      .mockResolvedValueOnce([m1])
      .mockResolvedValueOnce([m1, mWa])
      .mockResolvedValueOnce([m1, mWa, mWa2]);
    vi.spyOn(api, "sendChatMessage").mockReturnValueOnce(sendDeferred.promise);

    let triggerRemoteChatBump!: () => void;
    function Harness() {
      const { notifyDataChanged } = useFinancialData();
      triggerRemoteChatBump = () => notifyDataChanged("chat");
      return (
        <ChatTab
          token="tok-chat"
          isActive
          onUnauthorized={onUnauthorized}
          queuedMessage={null}
          onConsumeQueuedMessage={onConsumeQueuedMessage}
        />
      );
    }

    render(
      <FinancialDataProvider>
        <Harness />
      </FinancialDataProvider>,
    );

    await waitFor(() => expect(screen.getByText("halo awal")).toBeInTheDocument());
    expect(historySpy).toHaveBeenCalledTimes(1);

    // Send a message (kept in-flight)
    const input = screen.getByPlaceholderText(/Tulis catatan atau tanya Monetra/i);
    await user.type(input, "kopi 15k");
    await user.click(screen.getByRole("button", { name: /Kirim pesan/i }));

    // Remote chatVersion bump arrives DURING in-flight local send -> MUST be deferred!
    act(() => {
      triggerRemoteChatBump();
    });
    expect(historySpy).toHaveBeenCalledTimes(1);

    // Finish local send -> deferred sync immediately reconciles remote message
    await act(async () => {
      sendDeferred.resolve({
        userMessageId: "m-sent",
        assistantMessageId: "m-reply",
        messages: [
          {
            id: "m-reply",
            role: "assistant",
            text: "Kopi tercatat",
            createdAt: "2026-12-22T01:01:05Z",
          },
        ],
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(historySpy).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByText("Pesan dari WhatsApp")).toBeInTheDocument(),
    );

    // Remote chatVersion bump while user has an unsent draft -> merges message & preserves draft
    await user.type(input, "draft baru jangan hilang");
    act(() => {
      triggerRemoteChatBump();
    });

    await waitFor(() => expect(historySpy).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(screen.getByText("Pesan kedua dari WhatsApp")).toBeInTheDocument(),
    );
    expect(input).toHaveValue("draft baru jangan hilang");
  });

  it("HistoryTab silently refreshes on financeVersion without showing skeleton or closing active edit modal", async () => {
    const user = userEvent.setup();
    const tx1 = {
      id: "tx-1",
      walletId: "w-bca",
      walletName: "BCA",
      categoryId: "c-1",
      categoryName: "Makan",
      categorySlug: "makan",
      categoryIcon: "🍜",
      type: "expense" as const,
      amount: 25000,
      description: "Bakso Awal",
      source: "web",
      transactionDate: "2026-12-22T03:00:00Z",
      createdAt: "2026-12-22T03:00:00Z",
    };

    const fetchDeferred = createDeferred<Awaited<ReturnType<typeof api.fetchTransactions>>>();
    const txSpy = vi
      .spyOn(api, "fetchTransactions")
      .mockResolvedValueOnce({
        month: "2026-12",
        activeDaysInMonth: [22],
        summary: {
          totalIncome: 0,
          totalExpense: 25000,
          netCashflow: -25000,
          count: 1,
        },
        transactions: [tx1],
        wallets: [{ id: "w-bca", name: "BCA", balance: 500000 }],
        categories: [{ id: "c-1", name: "Makan", slug: "makan", icon: "🍜", type: "expense" }],
        pagination: { limit: 50, offset: 0, hasMore: false },
      })
      .mockReturnValueOnce(fetchDeferred.promise);

    const onUnauthorized = vi.fn();
    const onGoToChatWithPrompt = vi.fn();
    let bumpFinance!: () => void;
    function Harness() {
      const { notifyDataChanged } = useFinancialData();
      bumpFinance = () => notifyDataChanged("finance");
      return (
        <HistoryTab
          token="tok-hist"
          onUnauthorized={onUnauthorized}
          onGoToChatWithPrompt={onGoToChatWithPrompt}
        />
      );
    }

    render(
      <FinancialDataProvider>
        <Harness />
      </FinancialDataProvider>,
    );

    await waitFor(() => expect(screen.getByText("Bakso Awal")).toBeInTheDocument());

    // Open edit modal on tx-1
    await user.click(screen.getByText("Bakso Awal"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Simpan$/i })).toBeInTheDocument(),
    );

    // Trigger background finance sync while modal is open and fetch stays pending
    act(() => {
      bumpFinance();
    });
    expect(txSpy).toHaveBeenCalledTimes(2);
    // Existing list row AND edit modal MUST remain visible (no skeleton wipeout!)
    expect(screen.getByText("Bakso Awal")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Simpan$/i })).toBeInTheDocument();

    // Resolve updated transaction list silently
    await act(async () => {
      fetchDeferred.resolve({
        month: "2026-12",
        activeDaysInMonth: [22],
        summary: {
          totalIncome: 0,
          totalExpense: 30000,
          netCashflow: -30000,
          count: 1,
        },
        transactions: [
          {
            ...tx1,
            description: "Bakso Update WA",
            amount: 30000,
            createdAt: "2026-12-22T03:00:00Z",
          },
        ],
        wallets: [{ id: "w-bca", name: "BCA", balance: 495000 }],
        categories: [{ id: "c-1", name: "Makan", slug: "makan", icon: "🍜", type: "expense" }],
        pagination: { limit: 50, offset: 0, hasMore: false },
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByText("Bakso Update WA")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /^Simpan$/i })).toBeInTheDocument();
  });
});
