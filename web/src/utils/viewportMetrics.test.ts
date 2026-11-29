import { describe, expect, it } from "vitest";
import {
  KEYBOARD_BLUR_GRACE_MS,
  KEYBOARD_HEIGHT_DELTA_PX,
  NEAR_BOTTOM_THRESHOLD_PX,
  SHOW_SCROLL_BUTTON_THRESHOLD_PX,
  computeDistanceFromBottom,
  detectMobileKeyboardOpen,
  evaluateScrollAnchor,
  resolveEffectiveKeyboardOpen,
} from "./viewportMetrics";

describe("Mobile Keyboard & Sticky-to-Bottom Scroll Metrics", () => {
  it("detects mobile keyboard open only on touch/compact devices when focused input shrinks viewport >= 140px", () => {
    expect(KEYBOARD_HEIGHT_DELTA_PX).toBe(140);

    // Desktop never triggers mobile keyboard mode
    expect(
      detectMobileKeyboardOpen({
        layoutHeight: 900,
        visualHeight: 500,
        isTouchOrCompact: false,
        isTextInputFocused: true,
      }),
    ).toBe(false);

    // Mobile without focused text input stays false
    expect(
      detectMobileKeyboardOpen({
        layoutHeight: 844,
        visualHeight: 520,
        isTouchOrCompact: true,
        isTextInputFocused: false,
      }),
    ).toBe(false);

    // Minor browser URL bar shift (< 140px) does NOT count as keyboard
    expect(
      detectMobileKeyboardOpen({
        layoutHeight: 844,
        visualHeight: 740,
        isTouchOrCompact: true,
        isTextInputFocused: true,
      }),
    ).toBe(false);

    // Real mobile keyboard (>= 140px shrinkage with focused input) -> true
    expect(
      detectMobileKeyboardOpen({
        layoutHeight: 844,
        visualHeight: 520,
        isTouchOrCompact: true,
        isTextInputFocused: true,
      }),
    ).toBe(true);
  });

  it("pins to bottom when container shrinks (keyboard/reply bar) if user was near bottom, without flipping isNearBottom or showing down-arrow", () => {
    expect(NEAR_BOTTOM_THRESHOLD_PX).toBe(80);
    expect(SHOW_SCROLL_BUTTON_THRESHOLD_PX).toBe(120);

    const distAfterShrink = computeDistanceFromBottom({
      scrollHeight: 2000,
      scrollTop: 1320,
      clientHeight: 360,
    });
    expect(distAfterShrink).toBe(320);

    const evalRes = evaluateScrollAnchor({
      distanceFromBottom: distAfterShrink,
      prevClientHeight: 680,
      nextClientHeight: 360,
      wasNearBottom: true,
    });

    expect(evalRes).toEqual({
      isNearBottom: true,
      shouldPinToBottom: true,
      shouldShowScrollButton: false,
    });
  });

  it("does NOT hijack scroll when user intentionally scrolled far up reading history and opens keyboard", () => {
    const evalRes = evaluateScrollAnchor({
      distanceFromBottom: 600,
      prevClientHeight: 680,
      nextClientHeight: 360,
      wasNearBottom: false,
    });

    expect(evalRes).toEqual({
      isNearBottom: false,
      shouldPinToBottom: false,
      shouldShowScrollButton: true,
    });
  });

  it("tracks near-bottom (<= 80px) and floating scroll-down button (> 120px) accurately on normal manual scroll", () => {
    expect(
      evaluateScrollAnchor({
        distanceFromBottom: 50,
        prevClientHeight: 680,
        nextClientHeight: 680,
        wasNearBottom: true,
      }),
    ).toEqual({
      isNearBottom: true,
      shouldPinToBottom: false,
      shouldShowScrollButton: false,
    });

    expect(
      evaluateScrollAnchor({
        distanceFromBottom: 100,
        prevClientHeight: 680,
        nextClientHeight: 680,
        wasNearBottom: true,
      }),
    ).toEqual({
      isNearBottom: false,
      shouldPinToBottom: false,
      shouldShowScrollButton: false,
    });

    expect(
      evaluateScrollAnchor({
        distanceFromBottom: 150,
        prevClientHeight: 680,
        nextClientHeight: 680,
        wasNearBottom: false,
      }),
    ).toEqual({
      isNearBottom: false,
      shouldPinToBottom: false,
      shouldShowScrollButton: true,
    });
  });

  it("keeps keyboardOpen=true during blur grace window while visualViewport is still shrunk to prevent swallowed Send tap", () => {
    expect(KEYBOARD_BLUR_GRACE_MS).toBe(150);

    expect(
      resolveEffectiveKeyboardOpen({
        detectedOpen: false,
        wasOpen: true,
        isWithinBlurGrace: true,
        layoutHeight: 844,
        visualHeight: 520,
        isTouchOrCompact: true,
      }),
    ).toBe(true);

    expect(
      resolveEffectiveKeyboardOpen({
        detectedOpen: false,
        wasOpen: true,
        isWithinBlurGrace: false,
        layoutHeight: 844,
        visualHeight: 520,
        isTouchOrCompact: true,
      }),
    ).toBe(false);

    expect(
      resolveEffectiveKeyboardOpen({
        detectedOpen: false,
        wasOpen: true,
        isWithinBlurGrace: true,
        layoutHeight: 844,
        visualHeight: 830,
        isTouchOrCompact: true,
      }),
    ).toBe(false);
  });
});
