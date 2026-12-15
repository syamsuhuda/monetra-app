import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppUpdateModal } from "./AppUpdateModal";

describe("AppUpdateModal", () => {
  it("renders nothing when isOpen is false", () => {
    const { container } = render(
      <AppUpdateModal
        isOpen={false}
        isUpdating={false}
        onUpdate={vi.fn()}
        onLater={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders centered modal with exact Indonesian copy and handles button clicks", () => {
    const onUpdate = vi.fn();
    const onLater = vi.fn();

    render(
      <AppUpdateModal
        isOpen={true}
        isUpdating={false}
        onUpdate={onUpdate}
        onLater={onLater}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.parentElement?.className).toContain("items-center");
    expect(dialog.parentElement?.className).toContain("justify-center");

    expect(screen.getByText("Versi Baru Tersedia")).toBeInTheDocument();
    expect(
      screen.getByText("Muat ulang aplikasi untuk memakai versi terbaru."),
    ).toBeInTheDocument();

    const laterBtn = screen.getByRole("button", { name: "Nanti" });
    const updateBtn = screen.getByRole("button", { name: "Perbarui" });

    expect(laterBtn).not.toBeDisabled();
    expect(updateBtn).not.toBeDisabled();

    fireEvent.click(laterBtn);
    expect(onLater).toHaveBeenCalledTimes(1);

    fireEvent.click(updateBtn);
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it("shows 'Memperbarui...' and disables actions while updating", () => {
    const onUpdate = vi.fn();
    const onLater = vi.fn();

    render(
      <AppUpdateModal
        isOpen={true}
        isUpdating={true}
        onUpdate={onUpdate}
        onLater={onLater}
      />,
    );

    const laterBtn = screen.getByRole("button", { name: "Nanti" });
    const updatingBtn = screen.getByRole("button", {
      name: /Memperbarui\.\.\./,
    });

    expect(laterBtn).toBeDisabled();
    expect(updatingBtn).toBeDisabled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onLater).not.toHaveBeenCalled();
  });
});
