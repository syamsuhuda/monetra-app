import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  fetchHistory,
  sendAction,
  sendChatMessage,
  sendReceiptImage,
  toFriendlyErrorMessage,
} from "../lib/api";
import type {
  DuplicateReceiptInfo,
  WebChatButton,
  WebChatMessage,
  WebChatReplyPreview,
} from "../types/chat";
import { generateIdempotencyKey } from "../utils/idempotency";
import {
  type CompressedImageResult,
  compressReceiptImage,
} from "../utils/imageCompress";

const SIGNED_URL_REFRESH_THRESHOLD_MS = 45 * 60 * 1000; // 45 minutes (signed URL TTL = 60 minutes)
const IN_PROGRESS_MAX_RETRIES = 2;
const DEFAULT_IN_PROGRESS_DELAY_MS = 1500;

export interface DuplicateReceiptPromptState {
  tempId: string;
  blob: Blob;
  fileName: string;
  caption: string;
  localPreviewUrl?: string;
  replyTo?: WebChatReplyPreview | null;
  duplicateOf: DuplicateReceiptInfo;
}

function sanitizeActionIdempotencyKey(
  messageId: string,
  action: string,
  index: number,
): string {
  const cleanMsg = messageId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48);
  const cleanAct = action.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
  return `act:${cleanMsg || "msg"}:${cleanAct || "btn"}:${index}`;
}

function makeTempId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function insertRepliesAfterMessage(
  prev: WebChatMessage[],
  triggerId: string,
  replies: WebChatMessage[],
  triggerPatch?: Partial<WebChatMessage>,
): WebChatMessage[] {
  const idx = prev.findIndex((m) => m.id === triggerId);
  if (idx === -1) return [...prev, ...replies];

  const updatedTrigger: WebChatMessage = {
    ...prev[idx],
    ...triggerPatch,
    status: "sent",
    errorMessage: undefined,
    retryPayload: undefined,
  };

  return [
    ...prev.slice(0, idx),
    updatedTrigger,
    ...replies,
    ...prev.slice(idx + 1),
  ];
}

interface UseChatSessionOptions {
  token: string;
  isActive: boolean;
  onUnauthorized: () => void;
  notifyDataChanged: () => void;
  queuedMessage: string | null;
  onConsumeQueuedMessage: () => void;
  onHistoryLoaded?: () => void;
  onBeforeSend?: () => void;
  onResetSuccess?: () => void;
  onImageUrlReplaced?: (localPreviewUrl: string, serverImageUrl: string) => void;
  inProgressRetryDelayMs?: number;
}

export function useChatSession({
  token,
  isActive,
  onUnauthorized,
  notifyDataChanged,
  queuedMessage,
  onConsumeQueuedMessage,
  onHistoryLoaded,
  onBeforeSend,
  onResetSuccess,
  onImageUrlReplaced,
  inProgressRetryDelayMs = DEFAULT_IN_PROGRESS_DELAY_MS,
}: UseChatSessionOptions) {
  const [messages, setMessages] = useState<WebChatMessage[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(true);
  const [isSending, setIsSending] = useState(false);
  const [isCompressing, setIsCompressing] = useState(false);
  const [pendingActionKey, setPendingActionKey] = useState<string | null>(null);
  const [disabledMessageIds, setDisabledMessageIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [pendingReceipt, setPendingReceipt] =
    useState<CompressedImageResult | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [replyingTo, setReplyingTo] = useState<WebChatReplyPreview | null>(
    null,
  );
  const [duplicateReceiptPrompt, setDuplicateReceiptPrompt] =
    useState<DuplicateReceiptPromptState | null>(null);

  const historyIdsRef = useRef<Set<string>>(new Set());
  const pendingReceiptRef = useRef<CompressedImageResult | null>(null);
  pendingReceiptRef.current = pendingReceipt;
  const sentBlobUrlsRef = useRef<Set<string>>(new Set());
  const lastHistorySyncAtRef = useRef<number>(0);
  const isRefreshingUrlsRef = useRef<boolean>(false);
  const isSendingRef = useRef<boolean>(false);
  isSendingRef.current = isSending;
  const isActionPendingRef = useRef<boolean>(false);
  const messagesRef = useRef<WebChatMessage[]>(messages);
  messagesRef.current = messages;

  const revokeSentBlobUrls = useCallback(() => {
    for (const url of sentBlobUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    sentBlobUrlsRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      revokeSentBlobUrls();
    };
  }, [revokeSentBlobUrls]);

  useEffect(() => {
    const receiptToRevoke = pendingReceipt;
    return () => {
      if (receiptToRevoke && receiptToRevoke === pendingReceiptRef.current) {
        URL.revokeObjectURL(receiptToRevoke.previewUrl);
      }
    };
  }, [pendingReceipt]);

  const refreshSignedImageUrls = useCallback(
    async (force: boolean = false) => {
      if (isSendingRef.current || isRefreshingUrlsRef.current) return;
      if (
        !force &&
        lastHistorySyncAtRef.current > 0 &&
        Date.now() - lastHistorySyncAtRef.current <
          SIGNED_URL_REFRESH_THRESHOLD_MS
      ) {
        return;
      }

      isRefreshingUrlsRef.current = true;
      try {
        const freshHistory = await fetchHistory(token, onUnauthorized);
        lastHistorySyncAtRef.current = Date.now();
        const freshById = new Map(freshHistory.map((m) => [m.id, m]));
        const freshByPath = new Map(
          freshHistory
            .filter((m) => Boolean(m.imagePath))
            .map((m) => [m.imagePath as string, m]),
        );

        setMessages((prev) =>
          prev.map((msg) => {
            const matched =
              freshById.get(msg.id) ??
              (msg.imagePath ? freshByPath.get(msg.imagePath) : undefined);
            if (!matched) return msg;
            return {
              ...msg,
              imageUrl: matched.imageUrl,
              imagePath: matched.imagePath ?? msg.imagePath,
              imagePruned: matched.imagePruned,
            };
          }),
        );
      } catch {
        // Silent fail-open on background signed URL refresh
      } finally {
        isRefreshingUrlsRef.current = false;
      }
    },
    [onUnauthorized, token],
  );

  // Initial history load
  useEffect(() => {
    let active = true;
    let rafId: number | null = null;
    setIsLoadingHistory(true);
    setErrorBanner(null);

    fetchHistory(token, onUnauthorized)
      .then((history) => {
        if (!active) return;
        lastHistorySyncAtRef.current = Date.now();
        historyIdsRef.current = new Set(history.map((m) => m.id));
        setMessages(history);
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          onHistoryLoaded?.();
        });
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) return;
        setErrorBanner(
          toFriendlyErrorMessage(err, "Gagal memuat obrolan. Coba lagi ya."),
        );
      })
      .finally(() => {
        if (active) setIsLoadingHistory(false);
      });

    return () => {
      active = false;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [token, onUnauthorized, onHistoryLoaded]);

  // Refresh 1-hour signed image URLs cleanly when returning from another tab or backgrounded PWA
  useEffect(() => {
    if (isActive && !isLoadingHistory) {
      void refreshSignedImageUrls(false);
    }
  }, [isActive, isLoadingHistory, refreshSignedImageUrls]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible" && isActive) {
        void refreshSignedImageUrls(false);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [isActive, refreshSignedImageUrls]);

  const disablePreviousActionMessages = useCallback(
    (currentMessages: WebChatMessage[]) => {
      setDisabledMessageIds((prev) => {
        const next = new Set(prev);
        for (const msg of currentMessages) {
          if (msg.buttons && msg.buttons.length > 0) {
            next.add(msg.id);
          }
        }
        return next;
      });
    },
    [],
  );

  const executeTextRequest = useCallback(
    async (
      text: string,
      tempId: string,
      replyTo: WebChatReplyPreview | null | undefined,
      clientRequestId: string,
    ) => {
      setIsSending(true);
      try {
        let result;
        for (let attempt = 0; attempt <= IN_PROGRESS_MAX_RETRIES; attempt++) {
          try {
            result = await sendChatMessage(
              token,
              text,
              onUnauthorized,
              replyTo?.id ?? null,
              clientRequestId,
            );
            break;
          } catch (err) {
            if (
              err instanceof ApiError &&
              err.status === 409 &&
              err.code === "REQUEST_IN_PROGRESS" &&
              attempt < IN_PROGRESS_MAX_RETRIES
            ) {
              await new Promise((r) =>
                window.setTimeout(r, inProgressRetryDelayMs),
              );
              continue;
            }
            throw err;
          }
        }
        if (!result) return;
        if (text.toLowerCase() === "/reset") {
          historyIdsRef.current = new Set();
          pendingReceiptRef.current = null;
          revokeSentBlobUrls();
          setReplyingTo(null);
          setDuplicateReceiptPrompt(null);
          setPendingReceipt((prev) => {
            if (prev) URL.revokeObjectURL(prev.previewUrl);
            return null;
          });
          setErrorBanner(null);
          onResetSuccess?.();
          setMessages(result.messages);
          setDisabledMessageIds(new Set());
        } else {
          setReplyingTo(null);
          const triggerPatch: Partial<WebChatMessage> = {
            ...(result.userMessageId ? { id: result.userMessageId } : {}),
            ...(result.replyTo ? { replyTo: result.replyTo } : {}),
          };
          const syncedReplies =
            result.assistantMessageId && result.messages.length === 1
              ? [{ ...result.messages[0], id: result.assistantMessageId }]
              : result.messages;
          setMessages((prev) =>
            insertRepliesAfterMessage(
              prev,
              tempId,
              syncedReplies,
              Object.keys(triggerPatch).length > 0 ? triggerPatch : undefined,
            ),
          );
          notifyDataChanged();
        }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      const msg = toFriendlyErrorMessage(
        err,
        "Gagal mengirim pesan, Bos. Coba lagi ya.",
      );
      setMessages((prev) =>
        prev.map((m) =>
          m.id === tempId
            ? {
                ...m,
                status: "error" as const,
                errorMessage: msg,
                retryPayload: {
                  kind: "text",
                  text,
                  clientRequestId,
                  ...(replyTo ? { replyTo } : {}),
                },
              }
            : m,
        ),
      );
    } finally {
      isSendingRef.current = false;
      setIsSending(false);
    }
  },
  [
    inProgressRetryDelayMs,
    notifyDataChanged,
    onResetSuccess,
    onUnauthorized,
    revokeSentBlobUrls,
    token,
  ],
);

  const sendText = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text || isSendingRef.current) return;
      isSendingRef.current = true;

      const activeReply = replyingTo;
      const clientRequestId = generateIdempotencyKey();
      setErrorBanner(null);
      onBeforeSend?.();

      const tempId = makeTempId("user");
      const tempUserMsg: WebChatMessage = {
        id: tempId,
        role: "user",
        text,
        ...(activeReply ? { replyTo: activeReply } : {}),
        createdAt: new Date().toISOString(),
        status: "sending",
        retryPayload: {
          kind: "text",
          text,
          clientRequestId,
          ...(activeReply ? { replyTo: activeReply } : {}),
        },
      };

      disablePreviousActionMessages(messagesRef.current);
      setMessages((prev) => [...prev, tempUserMsg]);

      await executeTextRequest(text, tempId, activeReply, clientRequestId);
    },
    [
      disablePreviousActionMessages,
      executeTextRequest,
      onBeforeSend,
      replyingTo,
    ],
  );

  // Consume queued prompt from Dashboard/History tabs
  useEffect(() => {
    if (queuedMessage && !isLoadingHistory && !isSending) {
      const msg = queuedMessage;
      onConsumeQueuedMessage();
      void sendText(msg);
    }
  }, [
    isLoadingHistory,
    isSending,
    onConsumeQueuedMessage,
    queuedMessage,
    sendText,
  ]);

  const executeReceiptRequest = useCallback(
    async (
      blob: Blob,
      fileName: string,
      caption: string,
      tempId: string,
      localPreviewUrl: string | undefined,
      replyTo: WebChatReplyPreview | null | undefined,
      clientRequestId: string,
      forceDuplicate: boolean = false,
    ) => {
      setIsSending(true);
      try {
        let result;
        for (let attempt = 0; attempt <= IN_PROGRESS_MAX_RETRIES; attempt++) {
          try {
            result = await sendReceiptImage(
              token,
              blob,
              fileName,
              caption,
              onUnauthorized,
              replyTo?.id ?? null,
              { idempotencyKey: clientRequestId, forceDuplicate },
            );
            break;
          } catch (err) {
            if (
              err instanceof ApiError &&
              err.status === 409 &&
              err.code === "REQUEST_IN_PROGRESS" &&
              attempt < IN_PROGRESS_MAX_RETRIES
            ) {
              await new Promise((r) =>
                window.setTimeout(r, inProgressRetryDelayMs),
              );
              continue;
            }
            throw err;
          }
        }
        if (!result) return;
        setReplyingTo(null);
        setDuplicateReceiptPrompt(null);
        const serverImageUrl = result.imageUrl;
        const triggerPatch: Partial<WebChatMessage> = {
          ...(result.userMessageId ? { id: result.userMessageId } : {}),
          ...(result.replyTo ? { replyTo: result.replyTo } : {}),
          ...(serverImageUrl
            ? {
                imageUrl: serverImageUrl,
                imagePath: result.imagePath,
                imagePreviewUrl: undefined,
              }
            : result.imagePath
              ? { imagePath: result.imagePath }
              : {}),
        };

        const syncedReplies =
          result.assistantMessageId && result.messages.length === 1
            ? [{ ...result.messages[0], id: result.assistantMessageId }]
            : result.messages;
        setMessages((prev) =>
          insertRepliesAfterMessage(
            prev,
            tempId,
            syncedReplies,
            Object.keys(triggerPatch).length > 0 ? triggerPatch : undefined,
          ),
        );

        if (serverImageUrl && localPreviewUrl) {
          onImageUrlReplaced?.(localPreviewUrl, serverImageUrl);
          if (localPreviewUrl.startsWith("blob:")) {
            URL.revokeObjectURL(localPreviewUrl);
            sentBlobUrlsRef.current.delete(localPreviewUrl);
          }
        }
        notifyDataChanged();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return;
        if (
          err instanceof ApiError &&
          err.status === 409 &&
          err.code === "DUPLICATE_RECEIPT_IMAGE"
        ) {
          setMessages((prev) => prev.filter((m) => m.id !== tempId));
          setDuplicateReceiptPrompt({
            tempId,
            blob,
            fileName,
            caption,
            localPreviewUrl,
            replyTo,
            duplicateOf: err.duplicateOf ?? {
              messageId: "",
              uploadedAtWib: "baru saja",
              summary: "Foto struk sebelumnya",
            },
          });
          return;
        }
        const msg = toFriendlyErrorMessage(
          err,
          "Gagal membaca foto struk, Bos. Coba lagi ya.",
        );
        setMessages((prev) =>
          prev.map((m) =>
            m.id === tempId
              ? {
                  ...m,
                  status: "error" as const,
                  errorMessage: msg,
                  retryPayload: {
                    kind: "receipt",
                    blob,
                    fileName,
                    caption,
                    clientRequestId,
                    ...(forceDuplicate ? { forceDuplicate: true } : {}),
                    ...(replyTo ? { replyTo } : {}),
                  },
                }
              : m,
          ),
        );
      } finally {
        isSendingRef.current = false;
        setIsSending(false);
      }
    },
    [
      inProgressRetryDelayMs,
      notifyDataChanged,
      onImageUrlReplaced,
      onUnauthorized,
      token,
    ],
  );

  const sendReceipt = useCallback(
    async (rawCaption: string) => {
      if (!pendingReceipt || isSendingRef.current) return;
      isSendingRef.current = true;

      const receipt = pendingReceipt;
      const caption = rawCaption.trim();
      const activeReply = replyingTo;
      const clientRequestId = generateIdempotencyKey();

      pendingReceiptRef.current = null;
      if (receipt.previewUrl.startsWith("blob:")) {
        sentBlobUrlsRef.current.add(receipt.previewUrl);
      }
      setErrorBanner(null);
      setDuplicateReceiptPrompt(null);
      setPendingReceipt(null);
      onBeforeSend?.();

      const tempId = makeTempId("receipt");
      const tempUserMsg: WebChatMessage = {
        id: tempId,
        role: "user",
        text: caption || "📸 Kirim foto struk",
        imagePreviewUrl: receipt.previewUrl,
        ...(activeReply ? { replyTo: activeReply } : {}),
        createdAt: new Date().toISOString(),
        status: "sending",
        retryPayload: {
          kind: "receipt",
          blob: receipt.blob,
          fileName: receipt.fileName,
          caption,
          clientRequestId,
          ...(activeReply ? { replyTo: activeReply } : {}),
        },
      };

      disablePreviousActionMessages(messagesRef.current);
      setMessages((prev) => [...prev, tempUserMsg]);

      await executeReceiptRequest(
        receipt.blob,
        receipt.fileName,
        caption,
        tempId,
        receipt.previewUrl,
        activeReply,
        clientRequestId,
        false,
      );
    },
    [
      disablePreviousActionMessages,
      executeReceiptRequest,
      onBeforeSend,
      pendingReceipt,
      replyingTo,
    ],
  );

  const confirmDuplicateReceipt = useCallback(async () => {
    if (!duplicateReceiptPrompt || isSendingRef.current || isActionPendingRef.current) return;
    isSendingRef.current = true;
    const prompt = duplicateReceiptPrompt;
    const freshKey = generateIdempotencyKey();
    const tempId = makeTempId("receipt");
    setDuplicateReceiptPrompt(null);
    setErrorBanner(null);

    const tempUserMsg: WebChatMessage = {
      id: tempId,
      role: "user",
      text: prompt.caption || "📸 Kirim foto struk",
      imagePreviewUrl: prompt.localPreviewUrl,
      ...(prompt.replyTo ? { replyTo: prompt.replyTo } : {}),
      createdAt: new Date().toISOString(),
      status: "sending",
      retryPayload: {
        kind: "receipt",
        blob: prompt.blob,
        fileName: prompt.fileName,
        caption: prompt.caption,
        clientRequestId: freshKey,
        forceDuplicate: true,
        ...(prompt.replyTo ? { replyTo: prompt.replyTo } : {}),
      },
    };
    disablePreviousActionMessages(messagesRef.current);
    setMessages((prev) => [...prev, tempUserMsg]);

    await executeReceiptRequest(
      prompt.blob,
      prompt.fileName,
      prompt.caption,
      tempId,
      prompt.localPreviewUrl,
      prompt.replyTo,
      freshKey,
      true,
    );
  }, [disablePreviousActionMessages, duplicateReceiptPrompt, executeReceiptRequest]);

  const dismissDuplicateReceipt = useCallback(() => {
    setDuplicateReceiptPrompt(null);
  }, []);

  const retryMessage = useCallback(
    async (msg: WebChatMessage) => {
      if (isSendingRef.current || isActionPendingRef.current || !msg.retryPayload) return;
      isSendingRef.current = true;
      const clientRequestId =
        msg.retryPayload.clientRequestId || generateIdempotencyKey();
      setErrorBanner(null);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msg.id
            ? { ...m, status: "sending", errorMessage: undefined }
            : m,
        ),
      );
      if (msg.retryPayload.kind === "text") {
        await executeTextRequest(
          msg.retryPayload.text,
          msg.id,
          msg.retryPayload.replyTo,
          clientRequestId,
        );
      } else {
        await executeReceiptRequest(
          msg.retryPayload.blob,
          msg.retryPayload.fileName,
          msg.retryPayload.caption,
          msg.id,
          msg.imagePreviewUrl,
          msg.retryPayload.replyTo,
          clientRequestId,
          Boolean(msg.retryPayload.forceDuplicate),
        );
      }
    },
    [executeReceiptRequest, executeTextRequest],
  );

  const handleActionClick = useCallback(
    async (messageId: string, btn: WebChatButton, index: number) => {
      if (
        isSendingRef.current ||
        isActionPendingRef.current ||
        isSending ||
        pendingActionKey ||
        disabledMessageIds.has(messageId)
      ) {
        return;
      }

      isActionPendingRef.current = true;
      const key = `${messageId}:${index}`;
      const actionIdempotencyKey = sanitizeActionIdempotencyKey(
        messageId,
        btn.action,
        index,
      );
      setPendingActionKey(key);
      setErrorBanner(null);
      onBeforeSend?.();

      try {
        let replyMessages: WebChatMessage[] | null = null;
        for (let attempt = 0; attempt <= IN_PROGRESS_MAX_RETRIES; attempt++) {
          try {
            replyMessages = await sendAction(
              token,
              btn.action,
              btn.payload,
              onUnauthorized,
              actionIdempotencyKey,
            );
            break;
          } catch (err) {
            const isInProgressConflict =
              err instanceof ApiError &&
              err.status === 409 &&
              err.code === "REQUEST_IN_PROGRESS";
            if (isInProgressConflict && attempt < IN_PROGRESS_MAX_RETRIES) {
              await new Promise((r) =>
                window.setTimeout(r, inProgressRetryDelayMs),
              );
              continue;
            }
            throw err;
          }
        }
        if (!replyMessages) return;
        setDisabledMessageIds((prev) => {
          const next = new Set(prev);
          next.add(messageId);
          return next;
        });
        setMessages((prev) => [...prev, ...replyMessages]);
        if (btn.action !== "cancel_balance_adjustment") {
          notifyDataChanged();
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return;
        setErrorBanner(
          toFriendlyErrorMessage(err, "Ada gangguan sebentar, coba lagi ya."),
        );
      } finally {
        isActionPendingRef.current = false;
        setPendingActionKey(null);
      }
    },
    [
      disabledMessageIds,
      isSending,
      notifyDataChanged,
      onBeforeSend,
      onUnauthorized,
      pendingActionKey,
      token,
    ],
  );

  const selectReceiptFile = useCallback(async (file: File) => {
    setErrorBanner(null);
    setIsCompressing(true);
    try {
      const compressed = await compressReceiptImage(file);
      setPendingReceipt((prev) => {
        if (prev) URL.revokeObjectURL(prev.previewUrl);
        return compressed;
      });
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Gagal menyiapkan gambar struk.",
      );
    } finally {
      setIsCompressing(false);
    }
  }, []);

  const clearPendingReceipt = useCallback(() => {
    setPendingReceipt((prev) => {
      if (prev) URL.revokeObjectURL(prev.previewUrl);
      return null;
    });
  }, []);

  const updateMessageTxMeta = useCallback(
    (
      messageId: string,
      updater: (
        prev: NonNullable<WebChatMessage["txMeta"]>,
      ) => NonNullable<WebChatMessage["txMeta"]>,
    ) => {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId && m.txMeta
            ? { ...m, txMeta: updater(m.txMeta) }
            : m,
        ),
      );
    },
    [],
  );

  return {
    messages,
    isLoadingHistory,
    isSending,
    isCompressing,
    pendingActionKey,
    disabledMessageIds,
    pendingReceipt,
    errorBanner,
    setErrorBanner,
    replyingTo,
    setReplyingTo,
    historyIdsRef,
    refreshSignedImageUrls,
    sendText,
    sendReceipt,
    retryMessage,
    handleActionClick,
    selectReceiptFile,
    clearPendingReceipt,
    updateMessageTxMeta,
    duplicateReceiptPrompt,
    confirmDuplicateReceipt,
    dismissDuplicateReceipt,
  };
}
