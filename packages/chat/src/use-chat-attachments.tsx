import { useCallback, useRef, useState, type RefObject } from "react";
import type { LlmAttachmentRef } from "@cinatra-ai/llm";
import { uploadChatAttachments, type ChatAttachmentRefusal } from "./ag-ui-chat-client";
import { ChatAttachmentRefusalNotice } from "./chat-attachment-refusal-notice";
import type { ConversationServiceTransport } from "./conversation-services";

// Owns the paperclip upload concern (cinatra#1218) plus the cinatra#1890
// visible-refusal surface, keeping ChatPage under its file-size ratchet. The
// active thread id is read from a ref at upload time (state would be stale in a
// []-dep handler) so the server can capture chat context into the upload's
// classifier signals, and refused uploads are surfaced instead of swallowed.
//
// cinatra#2683 (epic #2564 S8f) gave it the TRANSPORT seam, and that is the only
// change: the widget's composer draws the same upload row and refuses files the
// same way, because it runs this hook with broker headers instead of a cookie.
// One upload path, one refusal surface, one place to change either.
//
// A file goes only with a message from the box it was added in (cinatra#7835).
// Each conversation has its own box, and so has the start page (id `null`).

/** One prompt box, and the files that were added in it and not sent yet. */
type PromptBox = { id: string | null; files: LlmAttachmentRef[] };

export function useChatAttachments(
  activeThreadIdRef: RefObject<string | null>,
  /** Absent ⇒ the first-party cookie upload, byte-identical to before. */
  transport?: ConversationServiceTransport,
) {
  const boxesRef = useRef<PromptBox[]>([]);
  const [attachmentRefusals, setAttachmentRefusals] = useState<ChatAttachmentRefusal[]>([]);
  const handleAttachmentsSelected = useCallback(
    async (files: File[]) => {
      // The box is taken before the upload: the person may be elsewhere when it ends.
      const id = activeThreadIdRef.current;
      const box = boxesRef.current.find((b) => b.id === id) ?? { id, files: [] };
      if (!boxesRef.current.includes(box)) boxesRef.current.push(box);
      const threadId = id ?? undefined;
      const { refs, refusals } = await uploadChatAttachments(files, {
        threadId,
        ...(transport
          ? {
              authHeaders: transport.authHeaders,
              credentialsMode: transport.credentialsMode,
            }
          : {}),
      });
      box.files.push(...refs);
      if (refusals.length > 0) setAttachmentRefusals((prev) => [...prev, ...refusals]);
    },
    [activeThreadIdRef, transport],
  );
  /**
   * The files of the box a message is sent from; that box is empty afterwards.
   * `from` is `null` on the start page. Its message opens the conversation
   * `sentTo`, and its box becomes the box of that conversation: a file that is
   * still uploading then goes with the next message there.
   */
  const takePendingAttachments = useCallback((from: string | null, sentTo: string) => {
    const box = boxesRef.current.find((b) => b.id === from);
    if (!box) return [];
    box.id = sentTo;
    return box.files.splice(0);
  }, []);
  const refusalNotice = (
    <ChatAttachmentRefusalNotice
      refusals={attachmentRefusals}
      onDismiss={() => setAttachmentRefusals([])}
    />
  );
  return { takePendingAttachments, handleAttachmentsSelected, refusalNotice };
}
