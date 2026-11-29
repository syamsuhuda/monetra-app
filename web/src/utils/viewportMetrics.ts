export const KEYBOARD_HEIGHT_DELTA_PX = 140;
export const KEYBOARD_BLUR_GRACE_MS = 150;
export const NEAR_BOTTOM_THRESHOLD_PX = 80;
export const SHOW_SCROLL_BUTTON_THRESHOLD_PX = 120;

export interface KeyboardDetectionInput {
  layoutHeight: number;
  visualHeight: number;
  isTouchOrCompact: boolean;
  isTextInputFocused: boolean;
}

/**
 * Determines whether a mobile virtual keyboard is currently open based on
 * visualViewport height shrinkage relative to the full layout viewport height.
 * Always returns `false` on desktop (non-touch/non-compact) devices.
 */
export function detectMobileKeyboardOpen(input: KeyboardDetectionInput): boolean {
  if (!input.isTouchOrCompact) return false;
  if (input.layoutHeight <= 0 || input.visualHeight <= 0) return false;

  const heightDelta = input.layoutHeight - input.visualHeight;
  if (input.isTextInputFocused) {
    return heightDelta >= KEYBOARD_HEIGHT_DELTA_PX;
  }

  return false;
}

/**
 * Prevents synchronous layout shifts (e.g. re-mounting Bottom Navigation Bar)
 * when an input blurs during a tap on the Send button while the mobile keyboard
 * is still physically open (`visualHeight` still shrunk by >= KEYBOARD_HEIGHT_DELTA_PX).
 */
export function resolveEffectiveKeyboardOpen(params: {
  detectedOpen: boolean;
  wasOpen: boolean;
  isWithinBlurGrace: boolean;
  layoutHeight: number;
  visualHeight: number;
  isTouchOrCompact: boolean;
}): boolean {
  if (params.detectedOpen) return true;
  if (!params.wasOpen || !params.isWithinBlurGrace) return false;
  if (!params.isTouchOrCompact) return false;
  if (params.layoutHeight <= 0 || params.visualHeight <= 0) return false;

  return params.layoutHeight - params.visualHeight >= KEYBOARD_HEIGHT_DELTA_PX;
}

export function computeDistanceFromBottom(metrics: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
}

export interface ScrollAnchorEvaluation {
  isNearBottom: boolean;
  shouldShowScrollButton: boolean;
  shouldPinToBottom: boolean;
}

/**
 * Evaluates chat scroll state while distinguishing container height shrinkage
 * (e.g. mobile virtual keyboard opening, reply bar appearing, multiline textarea)
 * from deliberate user scrolling upward.
 */
export function evaluateScrollAnchor(params: {
  distanceFromBottom: number;
  prevClientHeight: number;
  nextClientHeight: number;
  wasNearBottom: boolean;
}): ScrollAnchorEvaluation {
  const { distanceFromBottom, prevClientHeight, nextClientHeight, wasNearBottom } =
    params;

  const containerShrank =
    prevClientHeight > 0 && nextClientHeight > 0 && nextClientHeight < prevClientHeight;

  if (containerShrank) {
    return {
      isNearBottom: wasNearBottom,
      shouldPinToBottom: wasNearBottom,
      shouldShowScrollButton:
        !wasNearBottom && distanceFromBottom > SHOW_SCROLL_BUTTON_THRESHOLD_PX,
    };
  }

  const isNearBottom = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
  const shouldShowScrollButton =
    distanceFromBottom > SHOW_SCROLL_BUTTON_THRESHOLD_PX;

  return {
    isNearBottom,
    shouldShowScrollButton,
    shouldPinToBottom: false,
  };
}
