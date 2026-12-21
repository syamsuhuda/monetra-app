import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FinancialDataProvider } from "../context/FinancialDataContext";
import * as api from "../lib/api";
import { SettingsSheet } from "./SettingsSheet";

const webauthnMocks = vi.hoisted(() => ({
  browserSupportsWebAuthn: vi.fn(() => true),
  startAuthentication: vi.fn(),
}));

vi.mock("@simplewebauthn/browser", () => ({
  browserSupportsWebAuthn: webauthnMocks.browserSupportsWebAuthn,
  startAuthentication: webauthnMocks.startAuthentication,
}));

function renderSettings(opts: {
  onLogout: () => void;
  onUnauthorized?: () => void;
  biometricEnabled?: boolean;
}) {
  vi.spyOn(api, "fetchManagedWallets").mockResolvedValue({
    wallets: [],
    defaultWalletId: null,
  });
  vi.spyOn(api, "fetchPaymentAccounts").mockResolvedValue([]);

  return render(
    <FinancialDataProvider>
      <SettingsSheet
        isOpen
        mode="page"
        onClose={vi.fn()}
        token="active-session-token"
        onUnauthorized={opts.onUnauthorized ?? vi.fn()}
        securityStatus={{
          maskedEmail: "ow***@example.com",
          emailConfigured: true,
          hasCustomPin: true,
          webauthnEnabled: Boolean(opts.biometricEnabled),
          webauthnCount: opts.biometricEnabled ? 1 : 0,
        }}
        biometricStatus={{
          enabled: Boolean(opts.biometricEnabled),
          count: opts.biometricEnabled ? 1 : 0,
        }}
        notifPermission="default"
        urgentDebtCount={0}
        isResettingChat={false}
        onOpenBiometric={vi.fn()}
        onOpenChangePin={vi.fn()}
        onOpenChangeEmail={vi.fn()}
        onOpenExportCsv={vi.fn()}
        onRequestNotifications={vi.fn()}
        onConfirmResetChat={vi.fn()}
        onLogout={opts.onLogout}
      />
    </FinancialDataProvider>,
  );
}

describe("SettingsSheet — Keluar dari Semua Perangkat (#2)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps local session intact when PIN step-up fails (401 INVALID_PIN) or server returns 503", async () => {
    const user = userEvent.setup();
    const onLogout = vi.fn();
    const onUnauthorized = vi.fn();
    const logoutAllSpy = vi
      .spyOn(api, "logoutAllDevices")
      .mockRejectedValueOnce(
        new api.ApiError("PIN salah. Sisa 4 percobaan.", 401, {
          code: "INVALID_PIN",
          remainingAttempts: 4,
        }),
      )
      .mockRejectedValueOnce(
        new api.ApiError("Gagal mencabut sesi di server.", 503, {
          code: "REVOKE_SERVICE_UNAVAILABLE",
        }),
      );

    renderSettings({ onLogout, onUnauthorized });

    await user.click(
      screen.getByRole("button", { name: /Keluar dari Semua Perangkat/i }),
    );
    await user.type(screen.getByLabelText(/PIN Monetra \(6 Digit\)/i), "000000");
    await user.click(screen.getByRole("button", { name: /^Keluar Semua$/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/PIN salah/i);
    });
    expect(onLogout).not.toHaveBeenCalled();
    expect(onUnauthorized).not.toHaveBeenCalled();

    // Retry with valid PIN but 503 server error -> still does NOT log out locally
    await user.type(screen.getByLabelText(/PIN Monetra \(6 Digit\)/i), "654321");
    await user.click(screen.getByRole("button", { name: /^Keluar Semua$/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/Gagal mencabut sesi/i);
    });
    expect(logoutAllSpy).toHaveBeenCalledTimes(2);
    expect(onLogout).not.toHaveBeenCalled();
  });

  it("calls onLogout only after logoutAllDevices succeeds via PIN", async () => {
    const user = userEvent.setup();
    const onLogout = vi.fn();
    const logoutAllSpy = vi
      .spyOn(api, "logoutAllDevices")
      .mockResolvedValueOnce({ ok: true, revokedAll: true, tokenVersion: 2 });

    renderSettings({ onLogout });

    await user.click(
      screen.getByRole("button", { name: /Keluar dari Semua Perangkat/i }),
    );
    await user.type(screen.getByLabelText(/PIN Monetra \(6 Digit\)/i), "654321");
    await user.click(screen.getByRole("button", { name: /^Keluar Semua$/i }));

    await waitFor(() => {
      expect(logoutAllSpy).toHaveBeenCalledWith(
        "active-session-token",
        { pin: "654321" },
        expect.any(Function),
      );
      expect(onLogout).toHaveBeenCalledTimes(1);
    });
  });

  it("supports Passkey step-up for logout-all when biometric is enabled", async () => {
    const user = userEvent.setup();
    const onLogout = vi.fn();
    webauthnMocks.browserSupportsWebAuthn.mockReturnValue(true);
    webauthnMocks.startAuthentication.mockResolvedValueOnce({
      id: "cred-1",
      rawId: "cred-1",
      type: "public-key",
      response: {
        clientDataJSON: "abc",
        authenticatorData: "def",
        signature: "ghi",
      },
      clientExtensionResults: {},
    });
    vi.spyOn(api, "getWebAuthnLoginOptions").mockResolvedValueOnce({
      challenge: "chal-1",
      rpId: "monetra.msh.my.id",
    });
    const logoutAllSpy = vi
      .spyOn(api, "logoutAllDevices")
      .mockResolvedValueOnce({ ok: true, revokedAll: true, tokenVersion: 5 });

    renderSettings({ onLogout, biometricEnabled: true });

    await user.click(
      screen.getByRole("button", { name: /Keluar dari Semua Perangkat/i }),
    );
    await user.click(
      screen.getByRole("button", { name: /Gunakan Sidik Jari \/ Passkey/i }),
    );

    await waitFor(() => {
      expect(logoutAllSpy).toHaveBeenCalledWith(
        "active-session-token",
        { webauthnResponse: expect.objectContaining({ id: "cred-1" }) },
        expect.any(Function),
      );
      expect(onLogout).toHaveBeenCalledTimes(1);
    });
  });
});
