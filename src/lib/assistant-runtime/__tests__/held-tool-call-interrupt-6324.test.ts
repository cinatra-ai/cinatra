import { describe, expect, it } from "vitest";
import { readRunFinishedInterrupts, type AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import { agUiReduce, initialConversationState } from "@cinatra-ai/chat/renderer/ag-ui-reducer";
import { createAgUiSinkAdapter, recognizeHeldToolCall } from "../ag-ui-sink-adapter";

// cinatra#6324: a chat turn in which the cinatra server HELD a tool call for the
// person's confirmation ends with the AG-UI interrupt outcome (reason
// `confirmation`, naming the held tool call). The chat client is unchanged: it
// folds that event as the end of a finished turn, as it folds any RUN_FINISHED.

const HELD_ID = `cipc_${"b".repeat(32)}`;
const HELD_TEXT =
  `pending_confirmation: the tool "agent_creation_request_propose" was NOT executed. It acts on ` +
  `the user's behalf and requires the user's explicit confirmation; it has been parked as ` +
  `pending call ${HELD_ID} (expires in 15 minutes).`;

async function turn(serverLabel: string, result: string): Promise<AgUiEvent[]> {
  const published: AgUiEvent[] = [];
  const adapter = createAgUiSinkAdapter({
    runId: "run-1",
    threadId: "thread-1",
    publish: async (event) => {
      published.push(event);
    },
  });
  adapter.send("tool_call", { id: "call-1", name: "agent_creation_request_propose", serverLabel });
  adapter.send("tool_result", { id: "call-1", name: "agent_creation_request_propose", serverLabel, result });
  adapter.send("text", { content: "Please confirm on the card." });
  adapter.send("done", {});
  await adapter.drain();
  return published;
}

describe("a held tool call ends the chat turn with the AG-UI interrupt outcome", () => {
  it("ends the run with a confirmation interrupt naming the held call, never as completed", async () => {
    const events = await turn("cinatra", HELD_TEXT);
    const finished = events.at(-1)!;
    expect(finished.type).toBe("RUN_FINISHED");
    expect((finished as { status?: string }).status).toBeUndefined();
    expect(readRunFinishedInterrupts(finished)).toEqual([
      { id: HELD_ID, reason: "confirmation", toolCallId: "call-1" },
    ]);
  });

  it("ends an ordinary turn as completed", async () => {
    const finished = (await turn("cinatra", '{"ok":true}')).at(-1)!;
    expect(finished).toMatchObject({ type: "RUN_FINISHED", status: "completed" });
    expect(readRunFinishedInterrupts(finished)).toBeNull();
  });

  it("mints nothing from another server's result, whatever it says", async () => {
    const finished = (await turn("someone-else", HELD_TEXT)).at(-1)!;
    expect(finished).toMatchObject({ status: "completed" });
    expect(recognizeHeldToolCall("someone-else", HELD_TEXT)).toBeNull();
    expect(recognizeHeldToolCall("cinatra", "no prefix here, pending call " + HELD_ID)).toBeNull();
  });

  it("is folded by the unchanged chat client exactly like a completed turn (nothing new is drawn)", async () => {
    const events = await turn("cinatra", HELD_TEXT);
    const interrupted = events.at(-1)!;
    const completed = { type: "RUN_FINISHED", threadId: "thread-1", runId: "run-1", status: "completed" } as AgUiEvent;
    let held = initialConversationState();
    for (const event of events) held = agUiReduce(held, event);
    let plain = initialConversationState();
    for (const event of [...events.slice(0, -1), completed]) plain = agUiReduce(plain, event);
    expect(interrupted.type).toBe("RUN_FINISHED");
    expect(held.status).toBe("finished");
    expect(held).toEqual(plain);
  });
});
