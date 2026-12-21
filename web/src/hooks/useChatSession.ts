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
const CHAT_HISTORY_PAGE_LIMIT = 30;
const IN_PROGRESS_MAX_RETRIES = 2;
const DEFAULT_IN_PROGRESS_DELAY_MS = 1500;

/**
 * Deterministically merges freshly fetched server messages (up to latest 30)
 * into current chat state while:
 * - detecting remote /reset (empty or zero overlap when under page cap),
 * - preserving older paginated messages loaded above the fresh window,
 * - refreshing metadata/signed URLs for existing canonical message IDs,
 * - deduplicating by canonical ID, and
 * - preserving local unsent (`sending` / `error`) messages.
 */
export function mergeSyncedChatMessages(
  prev: WebChatMessage[],
  freshHistory: WebChatMessage[],
  previousServerIds: Set<string>,
): WebChatMessage[] {
  const localUnsent = prev.filter(
    (m) => m.status === "sending" || m.status === "error",
  );

  const isRemoteReset =
    freshHistory.length === 0 ||
    (previousServerIds.size > 0 &&
      freshHistory.length < CHAT_HISTORY_PAGE_LIMIT &&
      !freshHistory.some((m) => previousServerIds.has(m.id)));

  if (isRemoteReset) {
    const freshIds = new Set(freshHistory.map((m) => m.id));
    const uniqueUnsent = localUnsent.filter((m) => !freshIds.has(m.id));
    return [...freshHistory, ...uniqueUnsent];
  }

  const freshById = new Map(freshHistory.map((m) => [m.id, m]));
  const oldestFreshMs = freshHistory.reduce((minMs, m) => {
    const parsed = Date.parse(m.createdAt);
    return Number.isNaN(parsed) ? minMs : Math.min(minMs, parsed);
  }, Number.POSITIVE_INFINITY);

  const retainedOlder = prev.filter((m) => {
    if (m.status === "sending" || m.status === "error") return false;
    if (freshById.has(m.id)) return false;
    if (!Number.isFinite(oldestFreshMs)) return false;
    const msgMs = Date.parse(m.createdAt);
    return !Number.isNaN(msgMs) && msgMs < oldestFreshMs;
  });

  const prevById = new Map(prev.map((m) => [m.id, m]));
  const mergedFresh = freshHistory.map((freshMsg) => {
    const existing = prevById.get(freshMsg.id);
    if (!existing) return freshMsg;
    return {
      ...existing,
      ...freshMsg,
      imageUrl: freshMsg.imageUrl,
      imagePath: freshMsg.imagePath ?? existing.imagePath,
      imagePruned: freshMsg.imagePruned,
      txMeta: freshMsg.txMeta ?? existing.txMeta,
      splitBillPayload: freshMsg.splitBillPayload ?? existing.splitBillPayload,
    };
  });

  const seen = new Set<string>();
  const combined: WebChatMessage[] = [];
  for (const m of [...retainedOlder, ...mergedFresh, ...localUnsent]) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    combined.push(m);
  }
  return combined;
}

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
  chatVersion?: number;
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
  chatVersion,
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
  const isCompressingRef = useRef<boolean>(false);
  const isActionPendingRef = useRef<boolean>(false);
  const pendingRemoteSyncRef = useRef<boolean>(false);
  const historySyncSeqRef = useRef<number>(0);
  const latestAppliedSyncSeqRef = useRef<number>(0);
  const historySyncAbortRef = useRef<AbortController | null>(null);
  const lastHandledChatVersionRef = useRef<number>(chatVersion ?? 0);
  const localChatBumpIgnoreRef = useRef<number>(0);
  const chatVersionRef = useRef<number | undefined>(chatVersion);
  chatVersionRef.current = chatVersion;
  const messagesRef = useRef<WebChatMessage[]>(messages);
  messagesRef.current = messages;

  const notifyAfterLocalChatMutation = useCallback(() => {
    if (chatVersionRef.current !== undefined) {
      localChatBumpIgnoreRef.current += 1;
    }
    notifyDataChanged();
  }, [notifyDataChanged]);

  const revokeSentBlobUrls = useCallback(() => {
    for (const url of sentBlobUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    sentBlobUrlsRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      revokeSentBlobUrls();
      historySyncAbortRef.current?.abort();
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

  const syncHistoryFromServer = useCallback(async () => {
    if (
      isSendingRef.current ||
      isActionPendingRef.current ||
      isCompressingRef.current
    ) {
      pendingRemoteSyncRef.current = true;
      return;
    }

    historySyncAbortRef.current?.abort();
    const controller = new AbortController();
    historySyncAbortRef.current = controller;
    const seq = ++historySyncSeqRef.current;

    try {
      const freshHistory = await fetchHistory(
        token,
        onUnauthorized,
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        seq < latestAppliedSyncSeqRef.current ||
        isSendingRef.current ||
        isActionPendingRef.current ||
        isCompressingRef.current
      ) {
        if (
          isSendingRef.current ||
          isActionPendingRef.current ||
          isCompressingRef.current
        ) {
          pendingRemoteSyncRef.current = true;
        }
        return;
      }
      latestAppliedSyncSeqRef.current = seq;
      lastHistorySyncAtRef.current = Date.now();

      const prevServerIds = historyIdsRef.current;
      const isRemoteReset =
        freshHistory.length === 0 ||
        (prevServerIds.size > 0 &&
          freshHistory.length < CHAT_HISTORY_PAGE_LIMIT &&
          !freshHistory.some((m) => prevServerIds.has(m.id)));

      if (isRemoteReset) {
        revokeSentBlobUrls();
        setDisabledMessageIds(new Set());
        onResetSuccess?.();
      }

      historyIdsRef.current = new Set(freshHistory.map((m) => m.id));
      setMessages((prev) =>
        mergeSyncedChatMessages(prev, freshHistory, prevServerIds),
      );
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        return;
      }
      // Silent fail-open on background chat sync
    } finally {
      if (historySyncAbortRef.current === controller) {
        historySyncAbortRef.current = null;
      }
    }
  }, [onResetSuccess, onUnauthorized, revokeSentBlobUrls, token]);

  const flushPendingRemoteSync = useCallback(() => {
    if (
      pendingRemoteSyncRef.current &&
      !isSendingRef.current &&
      !isActionPendingRef.current &&
      !isCompressingRef.current
    ) {
      pendingRemoteSyncRef.current = false;
      void syncHistoryFromServer();
    }
  }, [syncHistoryFromServer]);

  const refreshSignedImageUrls = useCallback(
    async (force: boolean = false) => {
      if (
        isSendingRef.current ||
        isActionPendingRef.current ||
        isRefreshingUrlsRef.current
      ) {
        return;
      }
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
        await syncHistoryFromServer();
      } finally {
        isRefreshingUrlsRef.current = false;
      }
    },
    [syncHistoryFromServer],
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

  // Remote Smart Versioned Sync trigger for chat domain
  useEffect(() => {
    if (chatVersion === undefined || isLoadingHistory) return;
    if (chatVersion <= lastHandledChatVersionRef.current) return;
    lastHandledChatVersionRef.current = chatVersion;

    if (localChatBumpIgnoreRef.current > 0) {
      localChatBumpIgnoreRef.current -= 1;
      return;
    }

    void syncHistoryFromServer();
  }, [chatVersion, isLoadingHistory, syncHistoryFromServer]);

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
          if (result.userMessageId) historyIdsRef.current.add(result.userMessageId);
          if (result.assistantMessageId) {
            historyIdsRef.current.add(result.assistantMessageId);
          }
          notifyAfterLocalChatMutation();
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
        flushPendingRemoteSync();
      }
    },
    [
      flushPendingRemoteSync,
      inProgressRetryDelayMs,
      notifyAfterLocalChatMutation,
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
        if (result.userMessageId) historyIdsRef.current.add(result.userMessageId);
        if (result.assistantMessageId) {
          historyIdsRef.current.add(result.assistantMessageId);
        }
        notifyAfterLocalChatMutation();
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
        flushPendingRemoteSync();
      }
    },
    [
      flushPendingRemoteSync,
      inProgressRetryDelayMs,
      notifyAfterLocalChatMutation,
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
        for (const rm of replyMessages) {
          historyIdsRef.current.add(rm.id);
        }
        if (btn.action !== "cancel_balance_adjustment") {
          notifyAfterLocalChatMutation();
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return;
        setErrorBanner(
          toFriendlyErrorMessage(err, "Ada gangguan sebentar, coba lagi ya."),
        );
      } finally {
        isActionPendingRef.current = false;
        setPendingActionKey(null);
        flushPendingRemoteSync();
      }
    },
    [
      disabledMessageIds,
      flushPendingRemoteSync,
      inProgressRetryDelayMs,
      isSending,
      notifyAfterLocalChatMutation,
      onBeforeSend,
      onUnauthorized,
      pendingActionKey,
      token,
    ],
  );

  const selectReceiptFile = useCallback(async (file: File) => {
    isCompressingRef.current = true;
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
      isCompressingRef.current = false;
      setIsCompressing(false);
      flushPendingRemoteSync();
    }
  }, [flushPendingRemoteSync]);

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
