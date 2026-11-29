import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SplitBillSharePayload, WebChatMessage } from "../../types/chat";
import { MessageActionMenu } from "../chat/MessageActionMenu";
import type { MessageActionMenuState } from "../chat/chatMessageUtils";
import { SplitBillShareSheet } from "../sheets/SplitBillShareSheet";
import { ImageLightboxModal } from "./ImageLightboxModal";

const apiMocks = vi.hoisted(() => ({
  fetchPaymentAccounts: vi.fn(),
}));

vi.mock("../../lib/api", () => ({
  fetchPaymentAccounts: apiMocks.fetchPaymentAccounts,
}));

const SAMPLE_MESSAGE: WebChatMessage = {
  id: "11111111-1111-4111-8111-111111111111",
  role: "assistant",
  text: "Pengeluaran Rp45.000 sudah dicatat.",
  createdAt: "2026-04-12T08:30:00.000Z",
};

const SAMPLE_MENU_STATE: MessageActionMenuState = {
  message: SAMPLE_MESSAGE,
  rect: {
    top: 120,
    bottom: 180,
    left: 24,
    right: 280,
    width: 256,
    height: 60,
  },
};

const SAMPLE_SPLIT_PAYLOAD: SplitBillSharePayload = {
  title: "Makan Siang Tim",
  dateIso: "2026-04-12",
  splitMode: "equal",
  grandTotal: 150000,
  hostName: "Saya",
  participants: [
    { name: "Saya", isHost: true, totalAmount: 50000 },
    { name: "Budi", isHost: false, totalAmount: 50000 },
    { name: "Sari", isHost: false, totalAmount: 50000 },
  ],
};

describe("History API & Body Scroll Lock Modals", () => {
  beforeEach(() => {
    document.body.style.overflow = "";
    apiMocks.fetchPaymentAccounts.mockResolvedValue([]);
  });

  describe("ImageLightboxModal", () => {
    it("pushes history state once, locks body overflow, and closes cleanly on popstate without double history.back()", () => {
      const pushStateSpy = vi.spyOn(window.history, "pushState");
      const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
      const onClose = vi.fn();

      const { unmount } = render(
        <ImageLightboxModal
          imageUrl="https://example.com/receipt.jpg"
          onClose={onClose}
        />,
      );

      expect(pushStateSpy).toHaveBeenCalledTimes(1);
      expect(pushStateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ monetraLightbox: true }),
        "",
      );
      expect(document.body.style.overflow).toBe("hidden");

      fireEvent(window, new PopStateEvent("popstate"));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(backSpy).not.toHaveBeenCalled();

      unmount();
      expect(document.body.style.overflow).toBe("");
    });

    it("calls window.history.back() exactly once when closed via UI close button or Escape", () => {
      const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
      const onClose = vi.fn();

      const { rerender } = render(
        <ImageLightboxModal
          imageUrl="https://example.com/receipt.jpg"
          onClose={onClose}
        />,
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Tutup pratinjau foto" }),
      );
      expect(backSpy).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);

      // Re-open with a new image and close with Escape
      rerender(<ImageLightboxModal imageUrl={null} onClose={onClose} />);
      expect(document.body.style.overflow).toBe("");

      rerender(
        <ImageLightboxModal
          imageUrl="https://example.com/receipt-2.jpg"
          onClose={onClose}
        />,
      );
      expect(document.body.style.overflow).toBe("hidden");

      fireEvent.keyDown(window, { key: "Escape" });
      expect(backSpy).toHaveBeenCalledTimes(2);
      expect(onClose).toHaveBeenCalledTimes(2);
    });

    it("skips History API and body overflow management when manageHistory is false", () => {
      const pushStateSpy = vi.spyOn(window.history, "pushState");
      const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
      const onClose = vi.fn();

      render(
        <ImageLightboxModal
          imageUrl="https://example.com/receipt.jpg"
          onClose={onClose}
          manageHistory={false}
        />,
      );

      expect(pushStateSpy).not.toHaveBeenCalled();
      expect(document.body.style.overflow).toBe("");

      fireEvent.click(
        screen.getByRole("button", { name: "Tutup pratinjau foto" }),
      );
      expect(backSpy).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe("MessageActionMenu", () => {
    it("pushes history state, locks overflow, and closes on popstate without calling history.back()", () => {
      const pushStateSpy = vi.spyOn(window.history, "pushState");
      const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
      const onClose = vi.fn();

      const { unmount } = render(
        <MessageActionMenu
          menuState={SAMPLE_MENU_STATE}
          onClose={onClose}
          onReply={vi.fn()}
          onCopy={vi.fn()}
          onViewImage={vi.fn()}
        />,
      );

      expect(pushStateSpy).toHaveBeenCalledTimes(1);
      expect(pushStateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ monetraActionMenu: true }),
        "",
      );
      expect(document.body.style.overflow).toBe("hidden");

      fireEvent(window, new PopStateEvent("popstate"));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(backSpy).not.toHaveBeenCalled();

      unmount();
      expect(document.body.style.overflow).toBe("");
    });

    it("calls window.history.back() once when dismissed via Escape or backdrop click", () => {
      const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
      const onClose = vi.fn();

      const { unmount } = render(
        <MessageActionMenu
          menuState={SAMPLE_MENU_STATE}
          onClose={onClose}
          onReply={vi.fn()}
          onCopy={vi.fn()}
          onViewImage={vi.fn()}
        />,
      );

      fireEvent.keyDown(window, { key: "Escape" });
      expect(backSpy).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
      unmount();

      // Backdrop click on a fresh mount
      const onCloseBackdrop = vi.fn();
      render(
        <MessageActionMenu
          menuState={SAMPLE_MENU_STATE}
          onClose={onCloseBackdrop}
          onReply={vi.fn()}
          onCopy={vi.fn()}
          onViewImage={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByRole("dialog", { name: "Pilihan pesan" }));
      expect(backSpy).toHaveBeenCalledTimes(2);
      expect(onCloseBackdrop).toHaveBeenCalledTimes(1);
    });
  });

  describe("SplitBillShareSheet", () => {
    it("pushes history state once, locks overflow, and handles popstate vs Escape cleanly", async () => {
      const pushStateSpy = vi.spyOn(window.history, "pushState");
      const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
      const onClose = vi.fn();

      const { unmount } = render(
        <SplitBillShareSheet
          isOpen={true}
          target={{ kind: "split_bill", payload: SAMPLE_SPLIT_PAYLOAD }}
          token="test-token"
          onUnauthorized={vi.fn()}
          onClose={onClose}
        />,
      );

      await waitFor(() => {
        expect(pushStateSpy).toHaveBeenCalledTimes(1);
      });
      expect(pushStateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ monetraSplitShareSheet: true }),
        "",
      );
      expect(document.body.style.overflow).toBe("hidden");

      // Closing via mobile Back (popstate) must NOT call window.history.back()
      fireEvent(window, new PopStateEvent("popstate"));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(backSpy).not.toHaveBeenCalled();

      unmount();
      expect(document.body.style.overflow).toBe("");

      // Fresh mount closed via close button MUST call history.back() once
      const onCloseUi = vi.fn();
      const { unmount: unmount2 } = render(
        <SplitBillShareSheet
          isOpen={true}
          target={{ kind: "split_bill", payload: SAMPLE_SPLIT_PAYLOAD }}
          token="test-token"
          onUnauthorized={vi.fn()}
          onClose={onCloseUi}
        />,
      );

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Tutup format tagihan WhatsApp" }),
        ).toBeInTheDocument();
      });

      fireEvent.click(
        screen.getByRole("button", { name: "Tutup format tagihan WhatsApp" }),
      );
      expect(backSpy).toHaveBeenCalledTimes(1);
      expect(onCloseUi).toHaveBeenCalledTimes(1);

      unmount2();
      expect(document.body.style.overflow).toBe("");
    });
  });
});
