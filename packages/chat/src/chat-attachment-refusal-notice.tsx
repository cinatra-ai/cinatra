import Link from "next/link";
import {
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import { StatusAlert } from "@/components/status-alert";
import { Button } from "@/components/ui/button";
import type { ChatAttachmentRefusal } from "./ag-ui-chat-client";

// ---------------------------------------------------------------------------
// Visible upload-refusal surface for /chat (cinatra#1890, epic #1883 A2 / D3+D6).
//
// Before this, a chat upload the server refused (415 for an unsupported MIME,
// 413 too large, a 5xx, or a network error) disappeared silently — the epic's
// named "chat silent-drop failure". This notice makes each refusal VISIBLE with
// recourse: it names the file + reason, and for a MIME-not-accepted refusal it
// links to the marketplace ("install a type that accepts this"). The full
// in-app type picker is slice A4 — this is only the honest surface + link.
//
// Presentation-only: the wording + marketplaceHref are decided upstream (the
// transport module / server), so this component never string-matches statuses.
// ---------------------------------------------------------------------------

export type ChatAttachmentRefusalNoticeProps = {
  refusals: ChatAttachmentRefusal[];
  /** Dismiss the whole notice (clears the refusal list upstream). */
  onDismiss: () => void;
  /** The embedded conversation: an app page must not open inside the frame. */
  openLinksInNewTab?: boolean;
};

export function ChatAttachmentRefusalNotice({
  refusals,
  onDismiss,
  openLinksInNewTab = false,
}: ChatAttachmentRefusalNoticeProps) {
  if (refusals.length === 0) return null;
  return (
    <StatusAlert tone="destructive" aria-label="Attachment not added" className="mb-2">
      <AlertTitle>
        {refusals.length === 1
          ? "1 file wasn't attached"
          : `${refusals.length} files weren't attached`}
      </AlertTitle>
      <AlertDescription>
        <ul className="flex flex-col gap-1">
          {refusals.map((refusal, i) => (
            <li key={`${refusal.filename}-${refusal.status}-${i}`}>
              <span className="break-words">{refusal.message}</span>
              {refusal.marketplaceHref && (
                <>
                  {" "}
                  <Link
                    href={refusal.marketplaceHref}
                    className="whitespace-nowrap"
                    {...(openLinksInNewTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                  >
                    Install a type that accepts this<span aria-hidden="true" className="inline-block whitespace-pre"> →</span>
                  </Link>
                </>
              )}
            </li>
          ))}
        </ul>
      </AlertDescription>
      <AlertAction>
        <Button type="button" variant="link" size="xs" onClick={onDismiss} aria-label="Dismiss">
          Dismiss
        </Button>
      </AlertAction>
    </StatusAlert>
  );
}
