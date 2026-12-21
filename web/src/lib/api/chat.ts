import type { WebChatMessage, WebChatReplyPreview } from "../../types/chat";
import { authedRequest } from "./client";

export interface SendChatMessageResult {
  messages: WebChatMessage[];
  userMessageId?: string;
  assistantMessageId?: string;
  replyTo?: WebChatReplyPreview;
}

export interface SendReceiptImageResult {
  messages: WebChatMessage[];
  userMessageId?: string;
  assistantMessageId?: string;
  imageUrl?: string;
  imagePath?: string;
  replyTo?: WebChatReplyPreview;
}

export async function fetchHistory(
  token: string,
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<WebChatMessage[]> {
  const data = await authedRequest<{ messages: WebChatMessage[] }>(
    "/api/v1/web/history",
    token,
    { method: "GET", signal },
    onUnauthorized,
  );
  return Array.isArray(data.messages) ? data.messages : [];
}

export async function sendChatMessage(
  token: string,
  text: string,
  onUnauthorized: () => void,
  replyToMessageId?: string | null,
  idempotencyKey?: string,
): Promise<SendChatMessageResult> {
  const payload = replyToMessageId ? { text, replyToMessageId } : { text };
  const data = await authedRequest<{
    messages: WebChatMessage[];
    userMessageId?: string;
    assistantMessageId?: string;
    replyTo?: WebChatReplyPreview;
  }>(
    "/api/v1/web/chat",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    onUnauthorized,
    idempotencyKey ? { idempotencyKey } : undefined,
  );
  return {
    messages: Array.isArray(data.messages) ? data.messages : [],
    userMessageId:
      typeof data.userMessageId === "string" && data.userMessageId.trim()
        ? data.userMessageId
        : undefined,
    assistantMessageId:
      typeof data.assistantMessageId === "string" &&
      data.assistantMessageId.trim()
        ? data.assistantMessageId
        : undefined,
    replyTo: data.replyTo,
  };
}

export async function sendAction(
  token: string,
  action: string,
  payload: string | undefined,
  onUnauthorized: () => void,
  idempotencyKey?: string,
): Promise<WebChatMessage[]> {
  const data = await authedRequest<{ messages: WebChatMessage[] }>(
    "/api/v1/web/action",
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload ? { action, payload } : { action }),
    },
    onUnauthorized,
    idempotencyKey ? { idempotencyKey } : undefined,
  );
  return Array.isArray(data.messages) ? data.messages : [];
}

export async function sendReceiptImage(
  token: string,
  imageBlob: Blob,
  fileName: string,
  caption: string | undefined,
  onUnauthorized: () => void,
  replyToMessageId?: string | null,
  options?: { idempotencyKey?: string; forceDuplicate?: boolean },
): Promise<SendReceiptImageResult> {
  const form = new FormData();
  form.append("image", imageBlob, fileName);
  if (caption && caption.trim()) {
    form.append("caption", caption.trim());
  }
  if (replyToMessageId && replyToMessageId.trim()) {
    form.append("replyToMessageId", replyToMessageId.trim());
  }
  if (options?.forceDuplicate) {
    form.append("forceDuplicate", "true");
  }

  const data = await authedRequest<{
    messages: WebChatMessage[];
    userMessageId?: string;
    assistantMessageId?: string;
    imageUrl?: string | null;
    imagePath?: string | null;
    replyTo?: WebChatReplyPreview;
  }>(
    "/api/v1/web/receipt",
    token,
    {
      method: "POST",
      body: form,
    },
    onUnauthorized,
    options?.idempotencyKey
      ? { idempotencyKey: options.idempotencyKey }
      : undefined,
  );
  return {
    messages: Array.isArray(data.messages) ? data.messages : [],
    userMessageId:
      typeof data.userMessageId === "string" && data.userMessageId.trim()
        ? data.userMessageId
        : undefined,
    assistantMessageId:
      typeof data.assistantMessageId === "string" &&
      data.assistantMessageId.trim()
        ? data.assistantMessageId
        : undefined,
    imageUrl:
      typeof data.imageUrl === "string" && data.imageUrl.trim()
        ? data.imageUrl
        : undefined,
    imagePath:
      typeof data.imagePath === "string" && data.imagePath.trim()
        ? data.imagePath
        : undefined,
    replyTo: data.replyTo,
  };
}
