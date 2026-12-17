import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../lib/api/client";
import { PIN_LOCKOUT_STORAGE_KEY } from "../lib/countdownUtils";
import { PinLoginScreen } from "./PinLoginScreen";

const apiMocks = vi.hoisted(() => ({
  getAuthStatus: vi.fn(),
  loginWithPin: vi.fn(),
  getWebAuthnLoginOptions: vi.fn(),
  verifyWebAuthnLogin: vi.fn(),
  requestResetPinOtp: vi.fn(),
  verifyResetPinOtp: vi.fn(),
  confirmResetPinOtp: vi.fn(),
}));

const webauthnBrowserMocks = vi.hoisted(() => ({
  browserSupportsWebAuthn: vi.fn(),
  startAuthentication: vi.fn(),
}));

vi.mock("@simplewebauthn/browser", () => ({
  browserSupportsWebAuthn: webauthnBrowserMocks.browserSupportsWebAuthn,
  startAuthentication: webauthnBrowserMocks.startAuthentication,
}));

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    getAuthStatus: apiMocks.getAuthStatus,
    loginWithPin: apiMocks.loginWithPin,
    getWebAuthnLoginOptions: apiMocks.getWebAuthnLoginOptions,
    verifyWebAuthnLogin: apiMocks.verifyWebAuthnLogin,
    requestResetPinOtp: apiMocks.requestResetPinOtp,
    verifyResetPinOtp: apiMocks.verifyResetPinOtp,
    confirmResetPinOtp: apiMocks.confirmResetPinOtp,
  };
});

function enterPinAndSubmit(pin: string) {
  for (const ch of pin) {
    fireEvent.click(screen.getByRole("button", { name: ch }));
  }
  fireEvent.click(screen.getByRole("button", { name: "Masuk" }));
}

describe("PinLoginScreen (AUD-07 PIN Lockout UX)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    try {
      localStorage.removeItem(PIN_LOCKOUT_STORAGE_KEY);
    } catch {
      // Ignore environments without localStorage
    }
    webauthnBrowserMocks.browserSupportsWebAuthn.mockReturnValue(true);
    apiMocks.getAuthStatus.mockResolvedValue({
      webauthnEnabled: false,
      webauthnCount: 0,
      pinLocked: false,
      lockedUntil: null,
      retryAfterSeconds: 0,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("displays remaining attempts clearly when server returns 401 INVALID_PIN", async () => {
    apiMocks.loginWithPin.mockRejectedValueOnce(
      new ApiError("PIN salah. Sisa 2 percobaan.", 401, {
        code: "INVALID_PIN",
        remainingAttempts: 2,
        maxAttempts: 5,
      }),
    );

    render(<PinLoginScreen onSuccess={vi.fn()} />);

    enterPinAndSubmit("111111");

    expect(
      await screen.findByText(
        "PIN salah. Sisa 2 percobaan sebelum terkunci sementara.",
      ),
    ).toBeInTheDocument();
  });

  it("locks keypad, renders live mm:ss countdown + level on 423 PIN_LOCKED, keeps recovery actions enabled, and auto-unlocks at 00:00", async () => {
    vi.useFakeTimers();
    const baseNow = Date.UTC(2026, 10, 24, 1, 0, 0);
    vi.setSystemTime(baseNow);

    apiMocks.getAuthStatus.mockResolvedValue({
      webauthnEnabled: true,
      webauthnCount: 1,
      pinLocked: false,
      isHardLocked: false,
      lockoutLevel: 0,
      lockedUntil: null,
      retryAfterSeconds: 0,
    });

    const lockedUntilIso = new Date(baseNow + 65_000).toISOString();
    apiMocks.loginWithPin.mockRejectedValueOnce(
      new ApiError("Terlalu banyak percobaan PIN salah. Coba lagi dalam 5 menit.", 423, {
        code: "PIN_LOCKED",
        lockoutLevel: 1,
        lockedUntil: lockedUntilIso,
        retryAfterSeconds: 65,
        attemptsRemainingBeforeHardLock: 15,
      }),
    );

    render(<PinLoginScreen onSuccess={vi.fn()} />);

    // Flush initial getAuthStatus promise
    await act(async () => {
      await Promise.resolve();
    });

    enterPinAndSubmit("999999");

    await act(async () => {
      await Promise.resolve();
    });

    // Lock banner with level + mm:ss countdown + remaining before hard lock appears and keypad digits are disabled
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Login PIN terkunci sementara \(Level 1\)\. Coba lagi dalam 01:05/,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Sisa 15 percobaan sebelum pembekuan permanen/,
    );
    expect(screen.getByRole("button", { name: "1" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "0" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Masuk" })).toBeDisabled();

    // Recovery escape hatches stay active while PIN is locked
    const biometricBtn = screen.getByRole("button", {
      name: "Masuk dengan Sidik Jari",
    });
    const resetLink = screen.getByRole("button", {
      name: "Lupa PIN? Reset via Email",
    });
    expect(biometricBtn).toBeEnabled();
    expect(resetLink).toBeEnabled();

    // Advance 5 seconds -> countdown updates in real time to 01:00
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("01:00");

    // Advance past remaining 60 seconds -> keypad unlocks automatically without manual refresh
    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "1" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "0" })).toBeEnabled();
  });

  it("renders dedicated Hard Lockout recovery UI on 423 PIN_HARD_LOCKED, hides PIN keypad, and opens Reset PIN Email OTP sheet", async () => {
    apiMocks.getAuthStatus.mockResolvedValueOnce({
      webauthnEnabled: true,
      webauthnCount: 1,
      pinLocked: false,
      isHardLocked: false,
      lockoutLevel: 0,
      lockedUntil: null,
      retryAfterSeconds: 0,
    });

    apiMocks.loginWithPin.mockRejectedValueOnce(
      new ApiError(
        "Login PIN dibekukan demi keamanan karena terlalu banyak percobaan salah.",
        423,
        {
          code: "PIN_HARD_LOCKED",
          isHardLocked: true,
          lockoutLevel: 4,
          recoveryMethods: ["passkey", "otp_email"],
        },
      ),
    );

    render(<PinLoginScreen onSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Masuk dengan Sidik Jari" }),
      ).toBeInTheDocument();
    });

    enterPinAndSubmit("999999");

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Login PIN Dibekukan Otomatis/i,
      );
    });

    // PIN numpad is completely hidden during Hard Lockout
    expect(screen.queryByRole("button", { name: "1" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Masuk" })).not.toBeInTheDocument();

    // Both Passkey and Reset PIN lewat Email OTP recovery buttons are prominent & active
    expect(
      screen.getByRole("button", { name: "Masuk dengan Passkey" }),
    ).toBeEnabled();
    const resetOtpBtn = screen.getByRole("button", {
      name: "Reset PIN lewat Email OTP",
    });
    expect(resetOtpBtn).toBeEnabled();

    fireEvent.click(resetOtpBtn);
    expect(screen.getByRole("dialog", { name: "Reset PIN" })).toBeInTheDocument();
  });

  it("immediately enters Hard Lockout recovery state on reload when GET /api/v1/auth/status returns isHardLocked: true", async () => {
    apiMocks.getAuthStatus.mockResolvedValueOnce({
      webauthnEnabled: false,
      webauthnCount: 0,
      pinLocked: true,
      isHardLocked: true,
      lockoutLevel: 4,
      lockedUntil: null,
      retryAfterSeconds: 0,
      recoveryMethods: ["passkey", "otp_email"],
    });

    render(<PinLoginScreen onSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Login PIN Dibekukan Otomatis/i,
      );
    });

    expect(screen.queryByRole("button", { name: "5" })).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Reset PIN lewat Email OTP" }),
    ).toBeEnabled();
  });

  it("immediately enters locked state on reload when GET /api/v1/auth/status returns pinLocked: true and opens Email Reset sheet on click", async () => {
    const lockedUntilIso = new Date(Date.now() + 120_000).toISOString();
    apiMocks.getAuthStatus.mockResolvedValueOnce({
      webauthnEnabled: false,
      webauthnCount: 0,
      pinLocked: true,
      isHardLocked: false,
      lockoutLevel: 2,
      lockedUntil: lockedUntilIso,
      retryAfterSeconds: 120,
      attemptsRemainingBeforeHardLock: 10,
    });

    render(<PinLoginScreen onSuccess={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Login PIN terkunci sementara \(Level 2\)\. Coba lagi dalam/,
      );
    });

    expect(screen.getByRole("button", { name: "5" })).toBeDisabled();

    const resetBtn = screen.getByRole("button", {
      name: "Lupa PIN? Reset via Email",
    });
    expect(resetBtn).toBeEnabled();
    fireEvent.click(resetBtn);

    expect(screen.getByRole("dialog", { name: "Reset PIN" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Reset PIN" }),
    ).not.toBeInTheDocument();
  });
});
