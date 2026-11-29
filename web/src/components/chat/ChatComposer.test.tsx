import { createRef, useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { WebChatReplyPreview } from "../../types/chat";
import type { CompressedImageResult } from "../../utils/imageCompress";
import { ChatComposer } from "./ChatComposer";

function mockMatchMedia(matchesCoarse: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query === "(pointer: coarse)" ? matchesCoarse : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

interface HarnessProps {
  initialText?: string;
  isSending?: boolean;
  isCompressing?: boolean;
  replyingTo?: WebChatReplyPreview | null;
  pendingReceipt?: CompressedImageResult | null;
  onPrimarySend?: () => void;
  onCancelReply?: () => void;
  onQuickAction?: (text: string) => void;
  onRemovePendingReceipt?: () => void;
  onSelectReceiptFile?: (file: File) => void;
  onInputFocus?: () => void;
}

function ComposerHarness({
  initialText = "",
  isSending = false,
  isCompressing = false,
  replyingTo = null,
  pendingReceipt = null,
  onPrimarySend = vi.fn(),
  onCancelReply = vi.fn(),
  onQuickAction = vi.fn(),
  onRemovePendingReceipt = vi.fn(),
  onSelectReceiptFile = vi.fn(),
  onInputFocus = vi.fn(),
}: HarnessProps) {
  const [inputText, setInputText] = useState(initialText);
  const dockRef = createRef<HTMLDivElement>();
  const textareaRef = createRef<HTMLTextAreaElement>();

  return (
    <ChatComposer
      dockRef={dockRef}
      textareaRef={textareaRef}
      inputText={inputText}
      onInputChange={setInputText}
      isSending={isSending}
      isCompressing={isCompressing}
      replyingTo={replyingTo}
      onCancelReply={onCancelReply}
      pendingReceipt={pendingReceipt}
      onRemovePendingReceipt={onRemovePendingReceipt}
      onSelectReceiptFile={onSelectReceiptFile}
      onQuickAction={onQuickAction}
      onPrimarySend={onPrimarySend}
      onInputFocus={onInputFocus}
    />
  );
}

describe("ChatComposer", () => {
  it("prevents focus steal on Send mousedown and triggers onPrimarySend on first click", () => {
    const onPrimarySend = vi.fn();
    render(
      <ComposerHarness initialText="beli kopi 25rb" onPrimarySend={onPrimarySend} />,
    );

    const textarea = screen.getByLabelText("Tulis catatan atau tanya Monetra");
    const sendButton = screen.getByRole("button", { name: "Kirim pesan" });

    textarea.focus();
    expect(document.activeElement).toBe(textarea);

    // Prevent default on mousedown stops mobile keyboard blur / swallowed click
    const mouseDownEvent = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    sendButton.dispatchEvent(mouseDownEvent);
    expect(mouseDownEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(textarea);

    fireEvent.click(sendButton);
    expect(onPrimarySend).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textarea);
  });

  it("also prevents focus steal on quick action chips, receipt button, and cancel-reply button", () => {
    const replyingTo: WebChatReplyPreview = {
      id: "11111111-1111-4111-8111-111111111111",
      role: "assistant",
      contentPreview: "Total pengeluaran hari ini Rp50.000",
      createdAt: "2026-04-10T10:00:00.000Z",
      hasImage: false,
    };

    render(<ComposerHarness initialText="" replyingTo={replyingTo} />);

    const buttons = [
      screen.getByRole("button", { name: "Saldo" }),
      screen.getByRole("button", { name: "Kirim foto struk" }),
      screen.getByRole("button", { name: "Batalkan balasan" }),
    ];

    for (const btn of buttons) {
      const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      btn.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
    }
  });

  it("disables Send when input is empty or whitespace-only, and enables when text or receipt is present", async () => {
    const user = userEvent.setup();
    render(<ComposerHarness initialText="" />);

    const sendButton = screen.getByRole("button", { name: "Kirim pesan" });
    const textarea = screen.getByLabelText("Tulis catatan atau tanya Monetra");

    expect(sendButton).toBeDisabled();

    await user.type(textarea, "   ");
    expect(sendButton).toBeDisabled();

    await user.type(textarea, "makan siang 30k");
    expect(sendButton).toBeEnabled();
  });

  it("enables Send when a pendingReceipt is attached even with empty text", () => {
    const pendingReceipt: CompressedImageResult = {
      blob: new Blob(["img"], { type: "image/jpeg" }),
      fileName: "struk.jpg",
      previewUrl: "blob:receipt-preview",
      width: 800,
      height: 1200,
      mimeType: "image/jpeg",
    };

    render(<ComposerHarness initialText="" pendingReceipt={pendingReceipt} />);

    expect(screen.getByRole("button", { name: "Kirim pesan" })).toBeEnabled();
    expect(screen.getByText("Struk siap dibaca Monetra")).toBeInTheDocument();
  });

  it("uses readOnly (never disabled) on textarea during isSending so mobile keyboard stays attached", () => {
    render(<ComposerHarness initialText="cek saldo" isSending={true} />);

    const textarea = screen.getByLabelText("Tulis catatan atau tanya Monetra");
    const sendButton = screen.getByRole("button", { name: "Kirim pesan" });

    expect(textarea).toHaveAttribute("readonly");
    expect(textarea).toHaveAttribute("aria-disabled", "true");
    expect(textarea).not.toBeDisabled();
    expect(textarea).toHaveAttribute("enterkeyhint", "send");
    expect(sendButton).toBeDisabled();
  });

  it("submits on Enter (not Shift+Enter) for fine pointer desktop, and allows newline on coarse pointer mobile", () => {
    mockMatchMedia(false);
    const onPrimarySend = vi.fn();
    const { unmount } = render(
      <ComposerHarness initialText="halo" onPrimarySend={onPrimarySend} />,
    );

    const textarea = screen.getByLabelText("Tulis catatan atau tanya Monetra");

    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(onPrimarySend).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    expect(onPrimarySend).toHaveBeenCalledTimes(1);

    unmount();

    // Mobile touch pointer: Enter should insert newline instead of submitting
    mockMatchMedia(true);
    const onMobileSend = vi.fn();
    render(<ComposerHarness initialText="halo" onPrimarySend={onMobileSend} />);
    const mobileTextarea = screen.getByLabelText(
      "Tulis catatan atau tanya Monetra",
    );
    fireEvent.keyDown(mobileTextarea, { key: "Enter", shiftKey: false });
    expect(onMobileSend).not.toHaveBeenCalled();
  });

  it("renders reply preview bar and invokes onCancelReply when cancel button is clicked", async () => {
    const user = userEvent.setup();
    const onCancelReply = vi.fn();
    const replyingTo: WebChatReplyPreview = {
      id: "22222222-2222-4222-8222-222222222222",
      role: "assistant",
      contentPreview: "Saldo BCA sekarang Rp1.250.000",
      createdAt: "2026-04-10T10:00:00.000Z",
      hasImage: false,
    };

    render(
      <ComposerHarness
        initialText=""
        replyingTo={replyingTo}
        onCancelReply={onCancelReply}
      />,
    );

    expect(screen.getByText("Membalas Monetra")).toBeInTheDocument();
    expect(
      screen.getByText("Saldo BCA sekarang Rp1.250.000"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Batalkan balasan" }));
    expect(onCancelReply).toHaveBeenCalledTimes(1);
  });
});
