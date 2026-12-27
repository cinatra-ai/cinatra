"use client";

import { RunPageChrome, RUN_WINDOW_PLACEHOLDERS } from "@cinatra-ai/agents/run-page-chrome";
import { useRunWindowScreen } from "@cinatra-ai/agents/run-window-screen-context";

type Surface = keyof typeof RUN_WINDOW_PLACEHOLDERS;
const surfaces = Object.keys(RUN_WINDOW_PLACEHOLDERS) as Surface[];

function Screen({ reading }: { reading: Surface | "schedule-over" }) {
  useRunWindowScreen({
    surface: reading === "schedule-over" ? "schedule" : reading,
    readOnlyNotice: reading === "schedule-over" ? "schedule-over" : undefined,
    runId: null,
    canManipulate: true,
    conversation: [],
    storageKey: "conformance-window-" + reading,
    promptPending: false,
    onSubmit: async () => {},
  });
  return null;
}

export function PromptWindowReadings() {
  return (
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
  );
}
