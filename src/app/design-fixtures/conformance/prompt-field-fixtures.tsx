"use client";

import { RUN_WINDOW_PLACEHOLDERS } from "@cinatra-ai/agents/hitl-conversation-panel";
import { PromptField } from "@cinatra-ai/sdk-ui/prompt-field";
import { LIFECYCLE_CHAT_COMPOSER_PLACEHOLDER } from "./lifecycle-composer-fixture-data";
import { ReplyingToReviewRow } from "./lifecycle-composer-fixtures";

const EXAMPLES = ["empty", "one", "three", "answering", "pending-run", "disabled", "start", "chat", "review", "run", "rows"];

const noop = () => {};

export function PromptFieldFixtures() {
  return (
    <section className="grid min-w-0 gap-4">
      {EXAMPLES.map((id) => {
        const run = id === "run" || id === "pending-run";
        const box = (
          <div
            key={id}
            data-prompt-example={id}
            data-conversation-composer={id === "chat" || id === "review" ? "" : undefined}
            data-run-window-field={run ? "" : undefined}
          >
            <PromptField
              storageKey={`conformance-prompt-${id}`}
              placeholder={id === "start" ? LIFECYCLE_CHAT_COMPOSER_PLACEHOLDER : id === "run" ? RUN_WINDOW_PLACEHOLDERS.review : "…"}
              defaultValue={id === "three" ? "…\n…\n…" : id === "one" ? "…" : ""}
              onAttachmentsSelected={run ? undefined : noop}
              rows={id === "rows" ? 3 : 1}
              pending={id === "answering" || id === "pending-run"}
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
