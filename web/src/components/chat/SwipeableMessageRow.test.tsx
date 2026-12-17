import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SplitBillSharePayload, WebChatMessage } from "../../types/chat";
import { SwipeableMessageRow } from "./SwipeableMessageRow";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

function createBaseMessage(
  overrides: Partial<WebChatMessage> = {},
): WebChatMessage {
  return {
    id: VALID_UUID,
    role: "assistant",
    text: "Catatan makan siang Rp35.000 berhasil disimpan.",
    createdAt: "2026-04-12T05:00:00.000Z",
    ...overrides,
  };
}

function renderRow(
  msg: WebChatMessage,
  overrides: Partial<Parameters<typeof SwipeableMessageRow>[0]> = {},
) {
  const callbacks = {
    onTriggerReply: vi.fn(),
    onCopyMessage: vi.fn(),
    onOpenActionMenu: vi.fn(),
    onJumpToMessage: vi.fn(),
    onOpenFullscreenImage: vi.fn(),
    onRefreshExpiredImage: vi.fn(),
    onRetryMessage: vi.fn(),
    onActionClick: vi.fn(),
    onShareSplitBill: vi.fn(),
    onEditTransaction: vi.fn(),
    onCancelTransaction: vi.fn(),
  };

  const utils = render(
    <SwipeableMessageRow
      msg={msg}
      isFirstInGroup={true}
      isLastInGroup={true}
      shouldAnimate={false}
      isHighlighted={false}
      isCopied={false}
      isMenuSelected={false}
      isSending={false}
      isActionsDisabled={false}
      hasAnyPendingAction={false}
      pendingActionIndex={null}
      {...callbacks}
      {...overrides}
    />,
  );

  return { ...utils, callbacks };
}

describe("SwipeableMessageRow", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens action menu after ~450ms long-press and cancels when finger lifts early or moves >10px", () => {
    vi.useFakeTimers();
    const msg = createBaseMessage();
    const { container, callbacks } = renderRow(msg);
    const row = container.querySelector(`#chat-msg-${msg.id}`)!;

    // 1. Short tap (<450ms) must NOT trigger menu
    fireEvent.touchStart(row, { touches: [{ clientX: 50, clientY: 100 }] });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    fireEvent.touchEnd(row);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(callbacks.onOpenActionMenu).not.toHaveBeenCalled();

    // 2. Finger move >10px cancels long-press timer
    fireEvent.touchStart(row, { touches: [{ clientX: 50, clientY: 100 }] });
    fireEvent.touchMove(row, { touches: [{ clientX: 50, clientY: 120 }] });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    fireEvent.touchEnd(row);
    expect(callbacks.onOpenActionMenu).not.toHaveBeenCalled();

    // 3. Steady hold >=450ms triggers onOpenActionMenu with msg and anchor rect
    fireEvent.touchStart(row, { touches: [{ clientX: 50, clientY: 100 }] });
    act(() => {
      vi.advanceTimersByTime(450);
    });
    expect(callbacks.onOpenActionMenu).toHaveBeenCalledTimes(1);
    expect(callbacks.onOpenActionMenu).toHaveBeenCalledWith(
      msg,
      expect.objectContaining({
        top: expect.any(Number),
        bottom: expect.any(Number),
        left: expect.any(Number),
        right: expect.any(Number),
      }),
    );
    fireEvent.touchEnd(row);
  });

  it("does not trigger long-press menu when touching an interactive child button", () => {
    vi.useFakeTimers();
    const payload: SplitBillSharePayload = {
      title: "Kopi Bareng",
      dateIso: "2026-04-12",
      splitMode: "equal",
      grandTotal: 60000,
      participants: [
        { name: "Saya", isHost: true, totalAmount: 30000 },
        { name: "Budi", isHost: false, totalAmount: 30000 },
      ],
    };
    const msg = createBaseMessage({ splitBillPayload: payload });
    const { callbacks } = renderRow(msg);

    const shareButton = screen.getByRole("button", {
      name: "Format Tagihan WA",
    });
    fireEvent.touchStart(shareButton, {
      touches: [{ clientX: 50, clientY: 100 }],
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    fireEvent.touchEnd(shareButton);
    expect(callbacks.onOpenActionMenu).not.toHaveBeenCalled();

    fireEvent.click(shareButton);
    expect(callbacks.onShareSplitBill).toHaveBeenCalledWith(payload);
  });

  it("triggers reply on horizontal right-swipe beyond threshold, ignores vertical scroll, and blocks non-UUID temp IDs", () => {
    const msg = createBaseMessage();
    const { container, callbacks, unmount } = renderRow(msg);
    const row = container.querySelector(`#chat-msg-${msg.id}`)!;

    // Vertical scroll must NOT trigger reply
    fireEvent.touchStart(row, { touches: [{ clientX: 20, clientY: 100 }] });
    fireEvent.touchMove(row, { touches: [{ clientX: 25, clientY: 190 }] });
    fireEvent.touchEnd(row);
    expect(callbacks.onTriggerReply).not.toHaveBeenCalled();

    // Horizontal swipe right: deltaX = 110 -> damped offset = min(68, 110 * 0.55 = 60.5) >= 46
    fireEvent.touchStart(row, { touches: [{ clientX: 20, clientY: 100 }] });
    fireEvent.touchMove(row, { touches: [{ clientX: 130, clientY: 102 }] });
    fireEvent.touchEnd(row);
    expect(callbacks.onTriggerReply).toHaveBeenCalledTimes(1);
    expect(callbacks.onTriggerReply).toHaveBeenCalledWith(msg);

    unmount();

    // Optimistic temporary ID (non-UUID) cannot be replied to via swipe
    const tempMsg = createBaseMessage({ id: "user-1700000000-abc" });
    const { container: tempContainer, callbacks: tempCallbacks } =
      renderRow(tempMsg);
    const tempRow = tempContainer.querySelector(`#chat-msg-${tempMsg.id}`)!;
    fireEvent.touchStart(tempRow, { touches: [{ clientX: 20, clientY: 100 }] });
    fireEvent.touchMove(tempRow, { touches: [{ clientX: 130, clientY: 100 }] });
    fireEvent.touchEnd(tempRow);
    expect(tempCallbacks.onTriggerReply).not.toHaveBeenCalled();
  });

  it("renders Monetra avatar on bot first-in-group editorial header only, and omits it for non-first or user messages", () => {
    const botMsg = createBaseMessage({ role: "assistant" });
    const { rerender } = renderRow(botMsg, { isFirstInGroup: true });

    const avatar = screen.getByRole("img", { name: "Monetra" });
    expect(avatar).toBeInTheDocument();
    expect(avatar.querySelector("svg")).not.toBeNull();

    rerender(
      <SwipeableMessageRow
        msg={botMsg}
        isFirstInGroup={false}
        isLastInGroup={true}
        shouldAnimate={false}
        isHighlighted={false}
        isCopied={false}
        isMenuSelected={false}
        isSending={false}
        isActionsDisabled={false}
        hasAnyPendingAction={false}
        pendingActionIndex={null}
        onTriggerReply={vi.fn()}
        onCopyMessage={vi.fn()}
        onOpenActionMenu={vi.fn()}
        onJumpToMessage={vi.fn()}
        onOpenFullscreenImage={vi.fn()}
        onRefreshExpiredImage={vi.fn()}
        onRetryMessage={vi.fn()}
        onActionClick={vi.fn()}
      />,
    );
    expect(screen.queryByRole("img", { name: "Monetra" })).not.toBeInTheDocument();

    const userMsg = createBaseMessage({ role: "user", text: "halo" });
    renderRow(userMsg, { isFirstInGroup: true });
    expect(screen.queryByRole("img", { name: "Monetra" })).not.toBeInTheDocument();
  });

  it("renders friendly fallback placeholder when receipt image is pruned (no broken receipt img)", () => {
    const prunedMsg = createBaseMessage({
      role: "user",
      text: "Struk Alfamart",
      imagePruned: true,
      imageUrl: undefined,
      imagePreviewUrl: undefined,
    });

    renderRow(prunedMsg);

    expect(
      screen.getByText(
        "Foto struk dihapus otomatis untuk hemat penyimpanan. Detail catatan tetap tersimpan.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("shows error banner with Coba Lagi button for failed optimistic messages and calls onRetryMessage", () => {
    const failedMsg = createBaseMessage({
      id: "user-temp-1",
      role: "user",
      text: "beli bensin 50rb",
      status: "error",
      errorMessage: "Koneksi terputus.",
      retryPayload: { kind: "text", text: "beli bensin 50rb" },
    });

    const { callbacks } = renderRow(failedMsg);

    expect(screen.getByText("Koneksi terputus.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Coba Lagi" }));
    expect(callbacks.onRetryMessage).toHaveBeenCalledTimes(1);
    expect(callbacks.onRetryMessage).toHaveBeenCalledWith(failedMsg);
  });

  it("renders amber warning badge and 1-tap Edit / Batalkan controls for recorded transaction audit strip", async () => {
    const txMeta = {
      transactionId: "22222222-2222-4222-8222-222222222222",
      type: "expense" as const,
      amount: 25000,
      description: "Kopi",
      categoryId: "cat-1",
      categoryName: "Makanan & Minuman",
      walletId: "w-cash",
      walletName: "Cash",
      transactionDate: "2026-11-24T05:00:00.000Z",
      usedDefaultWallet: true,
      warnings: ["Pakai dompet default: Cash"],
    };

    const msg = createBaseMessage({
      txMeta,
      buttons: [
        {
          label: "❌ Batalkan",
          action: "tx_undo",
          payload: txMeta.transactionId,
        },
      ],
    });

    const { callbacks, rerender } = renderRow(msg);

    // Amber warning badge shown
    expect(screen.getByText("Pakai dompet default: Cash")).toBeInTheDocument();

    // Duplicate legacy tx_undo button is hidden when txMeta strip handles it
    expect(screen.queryByRole("button", { name: "❌ Batalkan" })).not.toBeInTheDocument();

    // 1-tap Edit invokes onEditTransaction
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(callbacks.onEditTransaction).toHaveBeenCalledWith(msg.id, txMeta);

    // 1-tap Batalkan asks brief inline confirmation, then calls onCancelTransaction
    fireEvent.click(screen.getByRole("button", { name: "Batalkan" }));
    expect(screen.getByText("Batalkan transaksi ini?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ya, Batalkan" }));
    expect(callbacks.onCancelTransaction).toHaveBeenCalledWith(msg.id, txMeta);

    // When cancelled: true, shows "Dibatalkan" badge and hides Edit/Batalkan
    rerender(
      <SwipeableMessageRow
        msg={{ ...msg, txMeta: { ...txMeta, cancelled: true } }}
        isFirstInGroup={true}
        isLastInGroup={true}
        shouldAnimate={false}
        isHighlighted={false}
        isCopied={false}
        isMenuSelected={false}
        isSending={false}
        isActionsDisabled={false}
        hasAnyPendingAction={false}
        pendingActionIndex={null}
        {...callbacks}
      />,
    );
    expect(screen.getByText("Dibatalkan")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });

  it("renders double-newline breaks as comfortable paragraph spacers and **bold** spans cleanly", () => {
    const msg = createBaseMessage({
      text: "💸 **Pengeluaran Tercatat**\n\n• Keterangan: **Kopi**\n• Nominal: **-Rp18.000**\n\nTotal saldo dompet: **Rp500.000**",
    });
    const { container } = renderRow(msg);
    const spacers = container.querySelectorAll("div.h-2\\.5");
    expect(spacers.length).toBe(2);
    expect(container.querySelector("strong")?.textContent).toBe("Pengeluaran Tercatat");
  });
});
