import { useCallback, useRef, useState, type RefObject } from "react";
import type { LlmAttachmentRef } from "@cinatra-ai/llm";
import { uploadChatAttachments, type ChatAttachmentRefusal } from "./ag-ui-chat-client";
import { ChatAttachmentRefusalNotice } from "./chat-attachment-refusal-notice";
import type { ConversationServiceTransport } from "./conversation-services";

type Conversation = { threadId: string | null };

// Owns the paperclip upload concern (cinatra#1218) plus the cinatra#1890
// visible-refusal surface, keeping ChatPage under its file-size ratchet. The
// active thread id is read from a ref at upload time (state would be stale in a
// []-dep handler) so the server can find the place of the chat, to which the file
// belongs, and its last messages, and refused uploads are surfaced instead of swallowed.
//
// cinatra#2683 (epic #2564 S8f) gave it the TRANSPORT seam, and that is the only
// change: the widget's composer draws the same upload row and refuses files the
// same way, because it runs this hook with broker headers instead of a cookie.
// One upload path, one refusal surface, one place to change either.
//
// Every file and every refusal belongs to the conversation that was open when the
// file was chosen (cinatra#8212), also when its upload ends after the reader has
// opened another one. A new chat has no id before its first message.
export function useChatAttachments(
  activeThreadIdRef: RefObject<string | null>,
  /** Absent ⇒ the first-party cookie upload, byte-identical to before. */
  transport?: ConversationServiceTransport,
) {
  const newChat = useRef<Conversation>({ threadId: null });
  const pending = useRef<Array<{ of: Conversation; ref: LlmAttachmentRef }>>([]);
  const [refused, setRefused] = useState<Array<{ of: Conversation; refusal: ChatAttachmentRefusal }>>([]);
  const handleAttachmentsSelected = useCallback(
    async (files: File[]) => {
      const threadId = activeThreadIdRef.current ?? undefined;
      const of = threadId ? { threadId } : newChat.current;
      // One after the other: each file is ready when its own upload has ended.
      for (const file of files) {
        const { refs, refusals } = await uploadChatAttachments([file], {
          threadId,
          ...(transport
            ? {
                authHeaders: transport.authHeaders,
                credentialsMode: transport.credentialsMode,
              }
            : {}),
        });
        if (!of.threadId && of !== newChat.current) continue; // that new chat was left without a message
        pending.current.push(...refs.map((ref) => ({ of, ref })));
        if (refusals.length > 0) setRefused((prev) => [...prev, ...refusals.map((refusal) => ({ of, refusal }))]);
      }
    },
    [activeThreadIdRef, transport],
  );
  /** The files for the message that is sent now. `isFirst`: that message gave the new chat this id. */
  const takeAttachments = useCallback((threadId: string, isFirst = false) => {
    if (isFirst) {
      newChat.current.threadId = threadId;
      newChat.current = { threadId: null };
    }
    const taken = pending.current.filter(({ of }) => of.threadId === threadId);
    pending.current = pending.current.filter(({ of }) => of.threadId !== threadId);
    return taken.map(({ ref }) => ref);
  }, []);
  /** A new chat is opened: it starts without the files of one that was left without a message. */
  const startNewChat = useCallback(() => {
    newChat.current = { threadId: null };
    pending.current = pending.current.filter(({ of }) => of.threadId);
    setRefused((prev) => prev.filter(({ of }) => of.threadId));
  }, []);
  const refusalNoticeOf = (threadId: string | null) => (
    <ChatAttachmentRefusalNotice
      refusals={refused.filter(({ of }) => of.threadId === threadId).map(({ refusal }) => refusal)}
      onDismiss={() => setRefused((prev) => prev.filter(({ of }) => of.threadId !== threadId))}
      // The notice stands outside the message list that declares the broker
      // credential, so the transport says which host this is, not AppRouteLink.
      openLinksInNewTab={transport !== undefined}
    />
  );
  return { takeAttachments, startNewChat, handleAttachmentsSelected, refusalNoticeOf };
}
