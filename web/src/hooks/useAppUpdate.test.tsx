import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RegisterSWOptions } from "vite-plugin-pwa/types";

const pwaMockState = vi.hoisted(() => ({
  needRefresh: false,
  updateServiceWorker: vi.fn(async (_reloadPage?: boolean) => {}),
  capturedOptions: undefined as RegisterSWOptions | undefined,
}));

vi.mock("virtual:pwa-register/react", () => ({
  useRegisterSW: (options?: RegisterSWOptions) => {
    pwaMockState.capturedOptions = options;
    return {
      needRefresh: [pwaMockState.needRefresh, vi.fn()],
      offlineReady: [false, vi.fn()],
      updateServiceWorker: pwaMockState.updateServiceWorker,
    };
  },
}));

import {
  UPDATE_RELOAD_GUARD_KEY,
  useAppUpdate,
} from "./useAppUpdate";

type SwListener = () => void;

function mockServiceWorkerEnvironment(options: {
  hasInitialController: boolean;
  waitingPostMessage?: ReturnType<typeof vi.fn>;
  registrationUpdate?: ReturnType<typeof vi.fn>;
}) {
  const listeners = new Map<string, Set<SwListener>>();
  const regUpdate =
    options.registrationUpdate ?? vi.fn(async () => undefined);
  const waiting = options.waitingPostMessage
    ? { postMessage: options.waitingPostMessage }
    : null;
  const registration = {
    waiting,
    update: regUpdate,
  } as unknown as ServiceWorkerRegistration;

  const swContainer = {
    controller: options.hasInitialController ? ({} as ServiceWorker) : null,
    addEventListener: vi.fn((type: string, cb: SwListener) => {
      const set = listeners.get(type) ?? new Set<SwListener>();
      set.add(cb);
      listeners.set(type, set);
    }),
    removeEventListener: vi.fn((type: string, cb: SwListener) => {
      listeners.get(type)?.delete(cb);
    }),
    getRegistration: vi.fn(async () => registration),
  };

  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: swContainer,
  });

  return {
    registration,
    regUpdate,
    dispatchControllerChange: () => {
      const set = listeners.get("controllerchange");
      set?.forEach((cb) => cb());
    },
  };
}

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe("useAppUpdate", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    pwaMockState.needRefresh = false;
    pwaMockState.updateServiceWorker = vi.fn(async () => {});
    pwaMockState.capturedOptions = undefined;
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      value: createMemoryStorage(),
    });
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: createMemoryStorage(),
    });
    setVisibilityState("visible");
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it("opens modal when useRegisterSW reports needRefresh = true", () => {
    pwaMockState.needRefresh = true;
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ buildId: "build-v1" }), { status: 200 }),
    );
    mockServiceWorkerEnvironment({ hasInitialController: true });

    const { result } = renderHook(() =>
      useAppUpdate({ currentBuildId: "build-v1", onReload: vi.fn() }),
    );

    expect(result.current.hasUpdate).toBe(true);
    expect(result.current.isModalOpen).toBe(true);
  });

  it("opens modal when /version.json returns a newer buildId and calls registration.update()", async () => {
    const swEnv = mockServiceWorkerEnvironment({ hasInitialController: true });
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ buildId: "build-v2" }), { status: 200 }),
    );

    const { result } = renderHook(() =>
      useAppUpdate({ currentBuildId: "build-v1", onReload: vi.fn() }),
    );

    await waitFor(() => {
      expect(result.current.hasUpdate).toBe(true);
      expect(result.current.isModalOpen).toBe(true);
    });

    expect(result.current.remoteBuildId).toBe("build-v2");
    expect(swEnv.regUpdate).toHaveBeenCalled();
  });

  it("dismisses temporarily on 'Nanti' without localStorage and reappears when returning to visible tab", async () => {
    mockServiceWorkerEnvironment({ hasInitialController: true });
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ buildId: "build-v2" }), { status: 200 }),
    );

    const { result } = renderHook(() =>
      useAppUpdate({ currentBuildId: "build-v1", onReload: vi.fn() }),
    );

    await waitFor(() => {
      expect(result.current.isModalOpen).toBe(true);
    });

    act(() => {
      result.current.dismissTemporarily();
    });

    expect(result.current.isModalOpen).toBe(false);
    expect(result.current.hasUpdate).toBe(true);
    expect(window.localStorage.length).toBe(0);

    // User leaves tab and comes back -> modal MUST reappear
    act(() => {
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => {
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(result.current.isModalOpen).toBe(true);
  });

  it("calls updateServiceWorker(true), prevents double-click, and reloads once on controllerchange while keeping localStorage intact", async () => {
    pwaMockState.needRefresh = true;
    window.localStorage.setItem("monetra_auth_session", "keep-me-logged-in");
    const waitingPostMessage = vi.fn();
    const swEnv = mockServiceWorkerEnvironment({
      hasInitialController: true,
      waitingPostMessage,
    });
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ buildId: "build-v2" }), { status: 200 }),
    );

    const onReload = vi.fn();
    const { result } = renderHook(() =>
      useAppUpdate({ currentBuildId: "build-v1", onReload }),
    );

    await act(async () => {
      // Simulate rapid double-click on 'Perbarui'
      await Promise.all([
        result.current.applyUpdate(),
        result.current.applyUpdate(),
      ]);
    });

    expect(result.current.isUpdating).toBe(true);
    expect(pwaMockState.updateServiceWorker).toHaveBeenCalledTimes(1);
    expect(pwaMockState.updateServiceWorker).toHaveBeenCalledWith(true);

    // Multi-event controllerchange must still reload strictly once
    act(() => {
      swEnv.dispatchControllerChange();
      swEnv.dispatchControllerChange();
    });

    expect(onReload).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem("monetra_auth_session")).toBe(
      "keep-me-logged-in",
    );
    expect(window.sessionStorage.getItem(UPDATE_RELOAD_GUARD_KEY)).toBeTruthy();
  });

  it("blocks infinite reload loop via sessionStorage guard within guard window", async () => {
    window.sessionStorage.setItem(
      UPDATE_RELOAD_GUARD_KEY,
      JSON.stringify({ buildId: "build-v2", ts: Date.now() }),
    );
    const swEnv = mockServiceWorkerEnvironment({ hasInitialController: true });
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ buildId: "build-v2" }), { status: 200 }),
    );

    const onReload = vi.fn();
    const { result } = renderHook(() =>
      useAppUpdate({
        currentBuildId: "build-v1",
        reloadGuardWindowMs: 15_000,
        onReload,
      }),
    );

    await waitFor(() => {
      expect(result.current.remoteBuildId).toBe("build-v2");
    });

    act(() => {
      swEnv.dispatchControllerChange();
    });

    expect(onReload).not.toHaveBeenCalled();
  });

  it("ignores first-time service worker installation controllerchange (no initial controller)", () => {
    const swEnv = mockServiceWorkerEnvironment({ hasInitialController: false });
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ buildId: "build-v1" }), { status: 200 }),
    );

    const onReload = vi.fn();
    renderHook(() =>
      useAppUpdate({ currentBuildId: "build-v1", onReload }),
    );

    // First install claims client -> must NOT reload
    act(() => {
      swEnv.dispatchControllerChange();
    });
    expect(onReload).not.toHaveBeenCalled();

    // Subsequent update controllerchange -> reloads once
    act(() => {
      swEnv.dispatchControllerChange();
      swEnv.dispatchControllerChange();
    });
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("fails silently when offline or /version.json fetch rejects", async () => {
    mockServiceWorkerEnvironment({ hasInitialController: true });
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });

    const onReload = vi.fn();
    const { result } = renderHook(() =>
      useAppUpdate({ currentBuildId: "build-v1", onReload }),
    );

    await act(async () => {
      await result.current.checkForUpdate({ force: true });
    });

    expect(result.current.hasUpdate).toBe(false);
    expect(result.current.isModalOpen).toBe(false);
    expect(onReload).not.toHaveBeenCalled();
  });

  it("handles vite:preloadError by preventing default and opening update modal", () => {
    mockServiceWorkerEnvironment({ hasInitialController: true });
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ buildId: "build-v1" }), { status: 200 }),
    );

    const { result } = renderHook(() =>
      useAppUpdate({ currentBuildId: "build-v1", onReload: vi.fn() }),
    );

    const preloadEvent = new Event("vite:preloadError", { cancelable: true });
    act(() => {
      window.dispatchEvent(preloadEvent);
    });

    expect(preloadEvent.defaultPrevented).toBe(true);
    expect(result.current.hasUpdate).toBe(true);
    expect(result.current.isModalOpen).toBe(true);
  });
});
