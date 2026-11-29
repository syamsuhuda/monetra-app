import { useEffect, useRef, useState } from "react";
import {
  KEYBOARD_BLUR_GRACE_MS,
  detectMobileKeyboardOpen,
  resolveEffectiveKeyboardOpen,
} from "../utils/viewportMetrics";

function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (el as HTMLInputElement).type?.toLowerCase();
    return !["checkbox", "radio", "button", "submit", "reset", "file"].includes(
      type,
    );
  }
  return el.isContentEditable;
}

function isTouchOrCompactViewport(): boolean {
  if (typeof window === "undefined") return false;
  const coarse =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches;
  return coarse || window.innerWidth < 768;
}

export interface VisualViewportState {
  viewportHeight: number;
  isKeyboardOpen: boolean;
}

/**
 * Synchronizes CSS custom properties (`--app-height`, `--app-vh`) with the live
 * `window.visualViewport` height, detects mobile virtual keyboard state, and
 * prevents mobile viewport panning (`offsetTop > 0`) from pushing the chat header offscreen.
 */
export function useVisualViewportHeight(options?: {
  lockViewportPan?: boolean;
}): VisualViewportState {
  const lockViewportPan = options?.lockViewportPan ?? false;

  const [state, setState] = useState<VisualViewportState>(() => {
    if (typeof window === "undefined") {
      return { viewportHeight: 0, isKeyboardOpen: false };
    }
    const initialHeight = Math.round(
      window.visualViewport?.height ?? window.innerHeight,
    );
    return { viewportHeight: initialHeight, isKeyboardOpen: false };
  });

  const baselineHeightRef = useRef<number>(
    typeof window !== "undefined" ? window.innerHeight : 0,
  );
  const panResetRafRef = useRef<number | null>(null);
  const blurGraceTimerRef = useRef<number | null>(null);
  const wasKeyboardOpenRef = useRef<boolean>(false);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const vv = window.visualViewport;
    const root = document.documentElement;

    const clearBlurGraceTimer = () => {
      if (blurGraceTimerRef.current !== null) {
        window.clearTimeout(blurGraceTimerRef.current);
        blurGraceTimerRef.current = null;
      }
    };

    const applyViewportMetrics = () => {
      const innerH = window.innerHeight;
      const visualH = vv ? vv.height : innerH;
      const roundedH = Math.max(200, Math.round(visualH));

      const touchOrCompact = isTouchOrCompactViewport();
      const inputFocused = isEditableElement(document.activeElement);

      if (inputFocused) {
        clearBlurGraceTimer();
      }

      // Keep baseline full-screen height updated when keyboard is closed or on orientation change
      if (!inputFocused || innerH > baselineHeightRef.current) {
        baselineHeightRef.current = Math.max(innerH, roundedH);
      } else if (Math.abs(innerH - baselineHeightRef.current) > 300 && !vv) {
        baselineHeightRef.current = innerH;
      }

      const layoutRefHeight = Math.max(baselineHeightRef.current, innerH);
      const detectedOpen = detectMobileKeyboardOpen({
        layoutHeight: layoutRefHeight,
        visualHeight: roundedH,
        isTouchOrCompact: touchOrCompact,
        isTextInputFocused: inputFocused,
      });

      const keyboardOpen = resolveEffectiveKeyboardOpen({
        detectedOpen,
        wasOpen: wasKeyboardOpenRef.current,
        isWithinBlurGrace: blurGraceTimerRef.current !== null,
        layoutHeight: layoutRefHeight,
        visualHeight: roundedH,
        isTouchOrCompact: touchOrCompact,
      });
      wasKeyboardOpenRef.current = keyboardOpen;

      const px = `${roundedH}px`;
      root.style.setProperty("--app-height", px);
      root.style.setProperty("--app-vh", px);

      // Counteract iOS/Android visual viewport panning so the header never scrolls offscreen
      if (lockViewportPan && vv && vv.offsetTop > 0) {
        if (panResetRafRef.current === null) {
          panResetRafRef.current = window.requestAnimationFrame(() => {
            panResetRafRef.current = null;
            if (window.scrollY !== 0 || (window.visualViewport?.offsetTop ?? 0) > 0) {
              window.scrollTo(0, 0);
            }
          });
        }
      }

      setState((prev) =>
        prev.viewportHeight === roundedH && prev.isKeyboardOpen === keyboardOpen
          ? prev
          : { viewportHeight: roundedH, isKeyboardOpen: keyboardOpen },
      );
    };

    // Delay keyboard-close evaluation briefly on focusout so tapping Send or composer
    // buttons never triggers a synchronous Bottom Nav mount / layout shift mid-tap.
    const handleFocusOut = () => {
      clearBlurGraceTimer();
      blurGraceTimerRef.current = window.setTimeout(() => {
        blurGraceTimerRef.current = null;
        applyViewportMetrics();
      }, KEYBOARD_BLUR_GRACE_MS);
    };

    applyViewportMetrics();

    vv?.addEventListener("resize", applyViewportMetrics);
    vv?.addEventListener("scroll", applyViewportMetrics);
    window.addEventListener("resize", applyViewportMetrics);
    document.addEventListener("focusin", applyViewportMetrics);
    document.addEventListener("focusout", handleFocusOut);

    return () => {
      vv?.removeEventListener("resize", applyViewportMetrics);
      vv?.removeEventListener("scroll", applyViewportMetrics);
      window.removeEventListener("resize", applyViewportMetrics);
      document.removeEventListener("focusin", applyViewportMetrics);
      document.removeEventListener("focusout", handleFocusOut);
      clearBlurGraceTimer();
      if (panResetRafRef.current !== null) {
        window.cancelAnimationFrame(panResetRafRef.current);
        panResetRafRef.current = null;
      }
    };
  }, [lockViewportPan]);

  return state;
}
