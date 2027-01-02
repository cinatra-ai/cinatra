"use client";

import { PromptField } from "@cinatra-ai/sdk-ui/prompt-field";
import { LIFECYCLE_CHAT_COMPOSER_PLACEHOLDER } from "./lifecycle-composer-fixture-data";
import { ReplyingToReviewRow } from "./lifecycle-composer-fixtures";

const EXAMPLES = ["empty", "one", "three", "answering", "pending-run", "pending-text", "disabled", "start", "chat", "review", "run", "rows"];

// The longest sentence of the run window. Only the run page may import that window (cinatra#3487).
const RUN_SENTENCE = "Ask Cinatra about this review, or ask for changes to the work…";

const noop = () => {};

export function PromptFieldFixtures() {
  return (
    <section className="grid min-w-0 gap-4">
      {EXAMPLES.map((id) => {
        const run = id === "run" || id.startsWith("pending-");
        const box = (
          <div
            key={id}
            data-prompt-example={id}
            data-conversation-composer={id === "chat" || id === "review" ? "" : undefined}
            data-run-window-field={run ? "" : undefined}
          >
            <PromptField
              storageKey={`conformance-prompt-${id}`}
              placeholder={id === "start" ? LIFECYCLE_CHAT_COMPOSER_PLACEHOLDER : id === "run" ? RUN_SENTENCE : "…"}
              defaultValue={id === "three" ? "…\n…\n…" : id === "one" || id === "pending-text" ? "…" : ""}
              onAttachmentsSelected={id === "run" ? undefined : noop}
              rows={id === "rows" ? 3 : 1}
              pending={id === "answering" || id.startsWith("pending-")}
              onStop={id === "answering" ? noop : undefined}
              disabled={id === "disabled"}
              onSubmit={noop}
            />
          </div>
        );
        if (id !== "review") return box;
        return (
          <div key={id} data-prompt-review className="grid min-w-0 gap-4">
            <ReplyingToReviewRow />
            {box}
          </div>
        );
      })}
    </section>
  );
}
