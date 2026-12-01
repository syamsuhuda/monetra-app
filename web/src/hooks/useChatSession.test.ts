import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WebChatMessage, WebChatReplyPreview } from "../types/chat";
import { useChatSession } from "./useChatSession";

const apiMocks = vi.hoisted(() => ({
  fetchHistory: vi.fn(),
  sendChatMessage: vi.fn(),
  sendReceiptImage: vi.fn(),
  sendAction: vi.fn(),
}));

vi.mock("../lib/api", () => {
  class MockApiError extends Error {
    status: number;
    code?: string;
    duplicateOf?: { messageId: string; uploadedAtWib: string; summary: string };
    constructor(
      message: string,
      status: number,
      meta?: {
        code?: string;
        duplicateOf?: { messageId: string; uploadedAtWib: string; summary: string };
      },
    ) {
      super(message);
      this.status = status;
      this.code = meta?.code;
      this.duplicateOf = meta?.duplicateOf;
    }
  }
  return {
    ApiError: MockApiError,
    fetchHistory: apiMocks.fetchHistory,
    sendChatMessage: apiMocks.sendChatMessage,
    sendReceiptImage: apiMocks.sendReceiptImage,
    sendAction: apiMocks.sendAction,
    toFriendlyErrorMessage: (err: unknown, fallback: string) =>
      err instanceof Error && err.message ? err.message : fallback,
  };
});

vi.mock("../utils/imageCompress", () => ({
  compressReceiptImage: vi.fn(async (file: File) => ({
    blob: file,
    fileName: file.name,
    previewUrl: "blob:mock-receipt",
    width: 800,
    height: 1200,
    mimeType: "image/jpeg",
  })),
}));

const HISTORY_MSG: WebChatMessage = {
  id: "11111111-1111-4111-8111-111111111111",
  role: "assistant",
  text: "Halo Bos! Ada transaksi apa hari ini?",
  createdAt: "2026-04-12T01:00:00.000Z",
};

describe("useChatSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.fetchHistory.mockResolvedValue([HISTORY_MSG]);
  });

  it("loads initial chat history and transitions isLoadingHistory from true to false", async () => {
    const onUnauthorized = vi.fn();
    const notifyDataChanged = vi.fn();

    const { result } = renderHook(() =>
      useChatSession({
        token: "jwt-token",
        isActive: true,
        onUnauthorized,
        notifyDataChanged,
        queuedMessage: null,
        onConsumeQueuedMessage: vi.fn(),
      }),
    );

    expect(result.current.isLoadingHistory).toBe(true);

    await waitFor(() => {
      expect(result.current.isLoadingHistory).toBe(false);
    });

    expect(apiMocks.fetchHistory).toHaveBeenCalledWith(
      "jwt-token",
      onUnauthorized,
    );
    expect(result.current.messages).toEqual([HISTORY_MSG]);
  });

  it("sends optimistic user bubble with replyToMessageId, reconciles server UUIDs, and notifies data changed", async () => {
    const onUnauthorized = vi.fn();
    const notifyDataChanged = vi.fn();

    const replyTarget: WebChatReplyPreview = {
      id: HISTORY_MSG.id,
      role: "assistant",
      contentPreview: HISTORY_MSG.text,
      createdAt: HISTORY_MSG.createdAt,
      hasImage: false,
    };

    let resolveSend!: (val: {
      messages: WebChatMessage[];
      userMessageId: string;
      assistantMessageId: string;
      replyTo: WebChatReplyPreview;
    }) => void;
    apiMocks.sendChatMessage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );

    const { result } = renderHook(() =>
      useChatSession({
        token: "jwt-token",
        isActive: true,
        onUnauthorized,
        notifyDataChanged,
        queuedMessage: null,
        onConsumeQueuedMessage: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      result.current.setReplyingTo(replyTarget);
    });

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.sendText("  makan siang 45rb  ");
    });

    // Optimistic bubble appears immediately while request is in flight
    expect(result.current.isSending).toBe(true);
    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages[1].status).toBe("sending");
    expect(result.current.messages[1].text).toBe("makan siang 45rb");
    expect(result.current.messages[1].replyTo).toEqual(replyTarget);
    expect(apiMocks.sendChatMessage).toHaveBeenCalledWith(
      "jwt-token",
      "makan siang 45rb",
      onUnauthorized,
      HISTORY_MSG.id,
      expect.any(String),
    );

    await act(async () => {
      resolveSend({
        userMessageId: "22222222-2222-4222-8222-222222222222",
        assistantMessageId: "33333333-3333-4333-8333-333333333333",
        replyTo: replyTarget,
        messages: [
          {
            id: "temp-bot",
            role: "assistant",
            text: "Tercatat: Makan siang Rp45.000.",
            createdAt: "2026-04-12T05:01:00.000Z",
          },
        ],
      });
      await sendPromise;
    });

    expect(result.current.isSending).toBe(false);
    expect(result.current.replyingTo).toBeNull();
    expect(result.current.messages).toHaveLength(3);
    expect(result.current.messages[1].id).toBe(
      "22222222-2222-4222-8222-222222222222",
    );
    expect(result.current.messages[1].status).toBe("sent");
    expect(result.current.messages[2].id).toBe(
      "33333333-3333-4333-8333-333333333333",
    );
    expect(notifyDataChanged).toHaveBeenCalledTimes(1);
  });

  it("keeps failed bubble with retryPayload on error and recovers cleanly via retryMessage", async () => {
    const onUnauthorized = vi.fn();
    const notifyDataChanged = vi.fn();

    const replyTarget: WebChatReplyPreview = {
      id: HISTORY_MSG.id,
      role: "assistant",
      contentPreview: HISTORY_MSG.text,
      createdAt: HISTORY_MSG.createdAt,
      hasImage: false,
    };

    apiMocks.sendChatMessage.mockRejectedValueOnce(
      new Error("Server sedang sibuk"),
    );

    const { result } = renderHook(() =>
      useChatSession({
        token: "jwt-token",
        isActive: true,
        onUnauthorized,
        notifyDataChanged,
        queuedMessage: null,
        onConsumeQueuedMessage: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      result.current.setReplyingTo(replyTarget);
    });

    await act(async () => {
      await result.current.sendText("kopi 25k");
    });

    expect(result.current.messages).toHaveLength(2);
    const failedMsg = result.current.messages[1];
    expect(failedMsg.status).toBe("error");
    expect(failedMsg.errorMessage).toBe("Server sedang sibuk");
    expect(failedMsg.retryPayload).toEqual({
      kind: "text",
      text: "kopi 25k",
      replyTo: replyTarget,
      clientRequestId: expect.any(String),
    });
    const firstIdempotencyKey = failedMsg.retryPayload?.clientRequestId;
    expect(typeof firstIdempotencyKey).toBe("string");
    expect(firstIdempotencyKey!.length).toBeGreaterThanOrEqual(8);
    expect(notifyDataChanged).not.toHaveBeenCalled();

    // Retry succeeds and MUST reuse the EXACT SAME Idempotency-Key
    apiMocks.sendChatMessage.mockResolvedValueOnce({
      userMessageId: "44444444-4444-4444-8444-444444444444",
      assistantMessageId: "55555555-5555-4555-8555-555555555555",
      messages: [
        {
          id: "bot-reply",
          role: "assistant",
          text: "Siap, kopi Rp25.000 sudah dicatat!",
          createdAt: "2026-04-12T05:05:00.000Z",
        },
      ],
    });

    await act(async () => {
      await result.current.retryMessage(failedMsg);
    });

    expect(apiMocks.sendChatMessage).toHaveBeenLastCalledWith(
      "jwt-token",
      "kopi 25k",
      onUnauthorized,
      HISTORY_MSG.id,
      firstIdempotencyKey,
    );
    expect(result.current.messages).toHaveLength(3);
    expect(result.current.messages[1].id).toBe(
      "44444444-4444-4444-8444-444444444444",
    );
    expect(result.current.messages[1].status).toBe("sent");
    expect(result.current.messages[1].retryPayload).toBeUndefined();
    expect(notifyDataChanged).toHaveBeenCalledTimes(1);
  });

  it("handles /reset by replacing conversation state and calling onResetSuccess", async () => {
    const onUnauthorized = vi.fn();
    const notifyDataChanged = vi.fn();
    const onConsumeQueuedMessage = vi.fn();
    const onResetSuccess = vi.fn();
    const resetReply: WebChatMessage = {
      id: "66666666-6666-4666-8666-666666666666",
      role: "assistant",
      text: "Riwayat obrolan sudah dibersihkan.",
      createdAt: "2026-04-12T06:00:00.000Z",
    };
    apiMocks.sendChatMessage.mockResolvedValueOnce({
      messages: [resetReply],
    });

    const { result } = renderHook(() =>
      useChatSession({
        token: "jwt-token",
        isActive: true,
        onUnauthorized,
        notifyDataChanged,
        queuedMessage: null,
        onConsumeQueuedMessage,
        onResetSuccess,
      }),
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendText("/reset");
    });

    expect(onResetSuccess).toHaveBeenCalledTimes(1);
    expect(result.current.messages).toEqual([resetReply]);
    expect(result.current.replyingTo).toBeNull();
  });

  it("disables action buttons after handleActionClick and skips notifyDataChanged on cancel_balance_adjustment", async () => {
    const onUnauthorized = vi.fn();
    const notifyDataChanged = vi.fn();
    const onConsumeQueuedMessage = vi.fn();
    apiMocks.sendAction.mockResolvedValueOnce([
      {
        id: "77777777-7777-4777-8777-777777777777",
        role: "assistant",
        text: "Penyesuaian saldo dibatalkan.",
        createdAt: "2026-04-12T06:10:00.000Z",
      },
    ]);

    const { result } = renderHook(() =>
      useChatSession({
        token: "jwt-token",
        isActive: true,
        onUnauthorized,
        notifyDataChanged,
        queuedMessage: null,
        onConsumeQueuedMessage,
      }),
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.handleActionClick(
        HISTORY_MSG.id,
        { label: "Batal", action: "cancel_balance_adjustment", payload: "123" },
        0,
      );
    });

    expect(result.current.disabledMessageIds.has(HISTORY_MSG.id)).toBe(true);
    expect(result.current.messages).toHaveLength(2);
    expect(notifyDataChanged).not.toHaveBeenCalled();
  });

  it("prompts duplicate receipt confirmation on 409 DUPLICATE_RECEIPT_IMAGE and resends with forceDuplicate: true upon confirm", async () => {
    const onUnauthorized = vi.fn();
    const notifyDataChanged = vi.fn();
    const onConsumeQueuedMessage = vi.fn();

    const { ApiError: MockApiError } = await import("../lib/api");
    apiMocks.sendReceiptImage
      .mockRejectedValueOnce(
        new MockApiError("Foto struk duplikat", 409, {
          code: "DUPLICATE_RECEIPT_IMAGE",
          duplicateOf: {
            messageId: "msg-prev-1",
            uploadedAtWib: "2026-11-24 00:10 WIB",
            summary: "Kopi Kenangan (Rp35.000)",
          },
        }),
      )
      .mockResolvedValueOnce({
        userMessageId: "88888888-8888-4888-8888-888888888888",
        assistantMessageId: "99999999-9999-4999-8999-999999999999",
        messages: [
          {
            id: "bot-rcpt",
            role: "assistant",
            text: "🧾 Preview Struk",
            createdAt: "2026-11-24T00:15:00.000Z",
          },
        ],
      });

    const { result } = renderHook(() =>
      useChatSession({
        token: "jwt-token",
        isActive: true,
        onUnauthorized,
        notifyDataChanged,
        queuedMessage: null,
        onConsumeQueuedMessage,
      }),
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const file = new File(["img-bytes"], "struk.jpg", { type: "image/jpeg" });
    await act(async () => {
      await result.current.selectReceiptFile(file);
    });
    await act(async () => {
      await result.current.sendReceipt("struk kopi");
    });

    expect(result.current.duplicateReceiptPrompt).not.toBeNull();
    expect(result.current.duplicateReceiptPrompt?.duplicateOf.summary).toBe(
      "Kopi Kenangan (Rp35.000)",
    );

    await act(async () => {
      await result.current.confirmDuplicateReceipt();
    });

    expect(result.current.duplicateReceiptPrompt).toBeNull();
    expect(apiMocks.sendReceiptImage).toHaveBeenCalledTimes(2);
    expect(apiMocks.sendReceiptImage).toHaveBeenLastCalledWith(
      "jwt-token",
      expect.any(Blob),
      "struk.jpg",
      "struk kopi",
      onUnauthorized,
      null,
      {
        idempotencyKey: expect.any(String),
        forceDuplicate: true,
      },
    );
  });

  it("executes debt_delete quick-action Batalkan button on a debt confirmation bubble, disables it, and syncs Dashboard/Debts via notifyDataChanged", async () => {
    const onUnauthorized = vi.fn();
    const notifyDataChanged = vi.fn();
    const debtMsg: WebChatMessage = {
      id: "debt-msg-1",
      role: "assistant",
      text: "Piutang Wisnu Rp6.000.000 tercatat.",
      buttons: [
        { label: "❌ Batalkan", action: "debt_delete", payload: "debt-wisnu-1" },
      ],
      createdAt: "2026-11-24T06:00:00.000Z",
    };

    apiMocks.fetchHistory.mockResolvedValue([debtMsg]);
    apiMocks.sendAction.mockResolvedValue([
      {
        id: "debt-msg-cancel-reply",
        role: "assistant",
        text: "↩️ Catatan pinjaman dibatalkan. Saldo BCA dikembalikan menjadi Rp10.000.000.",
        createdAt: "2026-11-24T06:00:05.000Z",
      },
    ]);

    const { result } = renderHook(() =>
      useChatSession({
        token: "jwt-token",
        isActive: true,
        onUnauthorized,
        notifyDataChanged,
        queuedMessage: null,
        onConsumeQueuedMessage: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.handleActionClick(
        debtMsg.id,
        debtMsg.buttons![0],
        0,
      );
    });

    expect(apiMocks.sendAction).toHaveBeenCalledWith(
      "jwt-token",
      "debt_delete",
      "debt-wisnu-1",
      onUnauthorized,
      expect.any(String),
    );
    expect(result.current.disabledMessageIds.has(debtMsg.id)).toBe(true);
    expect(
      result.current.messages[result.current.messages.length - 1].text,
    ).toContain("Catatan pinjaman dibatalkan");
    expect(notifyDataChanged).toHaveBeenCalledTimes(1);
  });

  it("preserves forceDuplicate=true when retrying a failed duplicate-receipt confirmation", async () => {
    const onUnauthorized = vi.fn();
    const notifyDataChanged = vi.fn();
    const { ApiError } = await import("../lib/api");

    apiMocks.sendReceiptImage
      .mockRejectedValueOnce(new ApiError("AI busy", 503))
      .mockResolvedValueOnce({
        messages: [
          {
            id: "rcpt-reply-1",
            role: "assistant",
            text: "Ringkasan Struk",
            createdAt: "2026-12-01T08:00:00.000Z",
          },
        ],
      });

    const { result } = renderHook(() =>
      useChatSession({
        token: "jwt-token",
        isActive: true,
        onUnauthorized,
        notifyDataChanged,
        queuedMessage: null,
        onConsumeQueuedMessage: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const failedDupMsg: WebChatMessage = {
      id: "temp-rcpt-dup-1",
      role: "user",
      text: "📸 Kirim foto struk",
      createdAt: "2026-12-01T08:00:00.000Z",
      status: "error",
      retryPayload: {
        kind: "receipt",
        blob: new Blob(["fake-img"], { type: "image/jpeg" }),
        fileName: "struk.jpg",
        caption: "makan siang",
        clientRequestId: "dup-key-123",
        forceDuplicate: true,
      },
    };

    // First retry fails with 503 -> must preserve forceDuplicate: true on retryPayload
    await act(async () => {
      await result.current.retryMessage(failedDupMsg);
    });
    expect(apiMocks.sendReceiptImage).toHaveBeenNthCalledWith(
      1,
      "jwt-token",
      expect.any(Blob),
      "struk.jpg",
      "makan siang",
      onUnauthorized,
      null,
      { idempotencyKey: "dup-key-123", forceDuplicate: true },
    );

    // Second retry succeeds and still passes forceDuplicate: true with same key
    await act(async () => {
      await result.current.retryMessage(failedDupMsg);
    });
    expect(apiMocks.sendReceiptImage).toHaveBeenNthCalledWith(
      2,
      "jwt-token",
      expect.any(Blob),
      "struk.jpg",
      "makan siang",
      onUnauthorized,
      null,
      { idempotencyKey: "dup-key-123", forceDuplicate: true },
    );
  });
});
