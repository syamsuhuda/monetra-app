import type { WebChatMessage, WebChatReplyPreview } from "../../types/chat";

export const MESSAGE_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BubbleRectSnapshot {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface MessageActionMenuState {
  message: WebChatMessage;
  rect: BubbleRectSnapshot;
}

export function formatFullDateTimeWIB(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const formatted = new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
  return `${formatted} WIB`;
}

export function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("id-ID", {
    timeZone: "Asia/Jakarta",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function getMessageActiveImageUrl(msg: WebChatMessage): string | null {
  if (msg.imagePruned) return null;
  return msg.imageUrl || msg.imagePreviewUrl || null;
}

export function canReplyToMessage(msg: WebChatMessage): boolean {
  if (msg.status === "sending" || msg.status === "error") return false;
  return MESSAGE_UUID_REGEX.test(msg.id);
}

export function toReplyPreview(msg: WebChatMessage): WebChatReplyPreview {
  const collapsed = msg.text.replace(/\s+/g, " ").trim();
  const contentPreview =
    collapsed.length > 160 ? `${collapsed.slice(0, 159).trimEnd()}…` : collapsed;
  return {
    id: msg.id,
    role: msg.role,
    contentPreview,
    createdAt: msg.createdAt,
    hasImage: Boolean(msg.imageUrl || msg.imagePreviewUrl || msg.imagePath),
  };
}

export function getBubbleRadiusClass(
  isUser: boolean,
  isFirstInGroup: boolean,
  isLastInGroup: boolean,
): string {
  if (isUser) {
    if (isFirstInGroup && isLastInGroup) return "rounded-2xl rounded-br-sm";
    if (isFirstInGroup) return "rounded-2xl rounded-br-sm";
    if (isLastInGroup) return "rounded-2xl rounded-tr-md rounded-br-sm";
    return "rounded-2xl rounded-r-md";
  }

  if (isFirstInGroup && isLastInGroup) return "rounded-2xl rounded-bl-sm";
  if (isFirstInGroup) return "rounded-2xl rounded-bl-sm";
  if (isLastInGroup) return "rounded-2xl rounded-tl-md rounded-bl-sm";
  return "rounded-2xl rounded-l-md";
}
