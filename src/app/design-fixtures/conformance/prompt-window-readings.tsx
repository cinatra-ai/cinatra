"use client";

import { RunPageChrome, RUN_WINDOW_PLACEHOLDERS } from "@cinatra-ai/agents/run-page-chrome";
import { useRunWindowScreen } from "@cinatra-ai/agents/run-window-screen-context";

type Surface = keyof typeof RUN_WINDOW_PLACEHOLDERS;
const surfaces = Object.keys(RUN_WINDOW_PLACEHOLDERS) as Surface[];

const person = {
  id: 1, role: "user" as const,
  content: "Please tighten the opening paragraph and add a short closing summary before this continues.",
};
const assistant = {
  id: 2, role: "assistant" as const,
  content: "Changes requested. The reviewed work has been turned back for repair — a repair is now in flight.",
};
const turns = { populated: [person, assistant], loading: [person], empty: [] };

function Screen({ reading, exchange = "empty" }: {
  reading: Surface | "schedule-over";
  exchange?: keyof typeof turns;
}) {
  useRunWindowScreen({
    surface: reading === "schedule-over" ? "schedule" : reading,
    readOnlyNotice: reading === "schedule-over" ? "schedule-over" : undefined,
    runId: null,
    canManipulate: true,
    conversation: turns[exchange],
    storageKey: "conformance-window-" + reading,
    promptPending: exchange === "loading",
    onSubmit: async () => {},
  });
  return null;
}

function Exchange({ state }: { state: keyof typeof turns }) {
  return (
    <RunPageChrome>
      <Screen reading="review" exchange={state} />
    </RunPageChrome>
  );
}

export function PromptWindowReadings() {
  return (
    <>
      <div data-surface-id="prompt-window-readings" data-variant="populated">
        <div data-conformance-id="prompt-window-readings" className="flex max-w-[620px] flex-col">
          {([...surfaces, "schedule-over"] as const).map(reading => (
            <div key={reading} data-prompt-window-reading={reading}>
              <RunPageChrome>
                <Screen reading={reading} />
              </RunPageChrome>
            </div>
          ))}
        </div>
      </div>
      {(["populated", "empty", "loading"] as const).map(state => (
        <div key={state} data-surface-id="per-run-conversation" data-variant={state}>
          <div data-conformance-id="per-run-conversation" className="flex max-w-[620px] flex-col">
            <Exchange state={state} />
          </div>
        </div>
      ))}
      <div data-surface-id="per-run-conversation-pending" data-variant="populated">
        <div data-conformance-id="per-run-conversation-pending" className="flex max-w-[620px] flex-col">
          <Exchange state="loading" />
        </div>
      </div>
      <div data-surface-id="per-run-conversation-empty" data-variant="populated">
        <div data-conformance-id="per-run-conversation-empty" className="flex max-w-[620px] flex-col">
          <Exchange state="empty" />
        </div>
      </div>
    </>
  );
}
