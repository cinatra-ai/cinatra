// @vitest-environment jsdom
// cinatra#7964: a "Stop" that did not get through changes nothing in the answer. The person
// reads one notice, also when several answers could not be stopped.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConversationColumn, useConversationColumnTurns } from "../conversation-column";
import { FIXTURE_THREAD_ID, WIDGET_LIFECYCLE_SURFACE, WIDGET_TRANSPORT } from "./conversation-column-harness";

const drive = vi.hoisted(() => vi.fn());
const notice = vi.hoisted(() => vi.fn());
vi.mock("../ag-ui-chat-client", async (original) => ({
  ...(await original<typeof import("../ag-ui-chat-client")>()), driveAssistantChatTurn: drive,
}));
vi.mock("@cinatra-ai/sdk-ui/toast", async (original) => ({
  ...(await original<typeof import("@cinatra-ai/sdk-ui/toast")>()), cinatraToast: { error: notice },
}));

type Turn = Parameters<typeof import("../ag-ui-chat-client").driveAssistantChatTurn>[0];
const HOST = { lifecycleSurface: WIDGET_LIFECYCLE_SURFACE };

/** The window on a public site, with one question that is being answered. */
function Page() {
  const turns = useConversationColumnTurns({ threadId: FIXTURE_THREAD_ID, transport: WIDGET_TRANSPORT, initialMessages: [] });
  return (
    <>
      <button onClick={() => turns.onSubmit("A question")}>Ask</button>
      <ConversationColumn
        {...turns}
        host={HOST}
        theme="github-light"
        sessionUser={{ name: "Ada Lovelace", image: null }}
        mentionables={[]}
        chatViews={{}}
        onActivateResource={() => {}}
        onActiveGateChange={() => {}}
        placeholder="Type a message..."
        promptStorageKey="stop-failed-7964"
        submitAriaLabel="Send message"
      />
    </>
  );
}

describe("a Stop that did not get through", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      new Response(null, { status: url.endsWith("/stop") ? 401 : 404 })));
    notice.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("leaves the half answer as it is drawn, and says it in one notice", async () => {
    drive.mockImplementation(async ({ assistantId, signal, ui }: Turn) => {
      ui.updateMessages((all) => [...all, { id: assistantId, role: "assistant", content: "Half an answer" }]);
      await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
    });
    const { container } = render(<Page />);
    await act(async () => { fireEvent.click(screen.getByText("Ask")); });
    expect(container.textContent).toContain("Half an answer");
    await act(async () => { fireEvent.click(screen.getByLabelText("Stop generating")); });
    // The server has not refused for the last time yet.
    const stopped = container.innerHTML;
    expect([stopped.includes("Half an answer"), notice.mock.calls]).toEqual([true, []]);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(container.innerHTML).toBe(stopped);
    expect(notice.mock.calls).toEqual([["The answer could not be stopped."]]);
  });
});
