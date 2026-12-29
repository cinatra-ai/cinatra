import { describe, expect, it } from "vitest";
import { readRunFinishedInterrupts, type AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import { agUiReduce, initialConversationState } from "@cinatra-ai/chat/renderer/ag-ui-reducer";
import { projectConversationMessage } from "@cinatra-ai/chat/ag-ui-chat-client";
import {
  createAgUiSinkAdapter,
  heldToolCallRecordMatches,
  recognizeHeldToolCall,
  type VerifyHeldToolCall,
} from "../ag-ui-sink-adapter";

// cinatra#6324: a chat turn in which the cinatra server HELD a tool call for the
// person's confirmation ends with the AG-UI interrupt outcome (reason
// `confirmation`, naming the held tool call). A hold is recognised only when
// the stored park record confirms it (never from the tool's output text alone),
// and the chat client keeps the interrupt so the confirmation cards reload at
// once.

const HELD_ID = `cipc_${"b".repeat(32)}`;
const TOOL = "example_outward_send";
const HELD_TEXT =
  `pending_confirmation: the tool "${TOOL}" was NOT executed. It acts on ` +
  `the user's behalf and requires the user's explicit confirmation; it has been parked as ` +
  `pending call ${HELD_ID} (expires in 15 minutes).`;

/** A verifier standing in for the store: true only for the one park record. */
function storeWith(record: { id: string; toolName: string } | null) {
  const asked: Array<Parameters<VerifyHeldToolCall>[0]> = [];
  const verify: VerifyHeldToolCall = async (input) => {
    asked.push(input);
    return record !== null && record.id === input.pendingCallId && record.toolName === input.toolName;
  };
  return { verify, asked };
}

async function turn(
  serverLabel: string,
  result: string,
  options: { verifyHeldToolCall?: VerifyHeldToolCall; toolName?: string } = {},
): Promise<AgUiEvent[]> {
  const published: AgUiEvent[] = [];
  const name = options.toolName ?? TOOL;
  const adapter = createAgUiSinkAdapter({
    runId: "run-1",
    threadId: "thread-1",
    publish: async (event) => {
      published.push(event);
    },
    ...(options.verifyHeldToolCall ? { verifyHeldToolCall: options.verifyHeldToolCall } : {}),
  });
  adapter.send("tool_call", { id: "call-1", name, serverLabel });
  adapter.send("tool_result", { id: "call-1", name, serverLabel, result });
  adapter.send("text", { content: "Please confirm on the card." });
  adapter.send("done", {});
  adapter.ensureTerminal();
  await adapter.drain();
  return published;
}

describe("a held tool call ends the chat turn with the AG-UI interrupt outcome", () => {
  it("ends the run with a confirmation interrupt naming the held call, never as completed", async () => {
    const store = storeWith({ id: HELD_ID, toolName: TOOL });
    const events = await turn("cinatra", HELD_TEXT, { verifyHeldToolCall: store.verify });
    const finished = events.at(-1)!;
    expect(finished.type).toBe("RUN_FINISHED");
    expect((finished as { status?: string }).status).toBeUndefined();
    expect(readRunFinishedInterrupts(finished)).toEqual([
      { id: HELD_ID, reason: "confirmation", toolCallId: "call-1" },
    ]);
    // The store is asked about exactly this call: its pending id, its tool, its call.
    expect(store.asked).toEqual([{ pendingCallId: HELD_ID, toolName: TOOL, toolCallId: "call-1" }]);
  });

  it("ends on the interrupt for the hold of a step that is not shown, and draws no step", async () => {
    const published: AgUiEvent[] = [];
    const store = storeWith({ id: HELD_ID, toolName: TOOL });
    const adapter = createAgUiSinkAdapter({
      runId: "run-1",
      threadId: "thread-1",
      publish: async (event) => {
        published.push(event);
      },
      verifyHeldToolCall: store.verify,
    });
    adapter.send("held_tool_call", { id: "call-1", name: TOOL, serverLabel: "cinatra", result: HELD_TEXT });
    adapter.send("done", {});
    adapter.ensureTerminal();
    await adapter.drain();
    expect(readRunFinishedInterrupts(published.at(-1)!)).toEqual([{ id: HELD_ID, reason: "confirmation", toolCallId: "call-1" }]);
    expect(published.filter((event) => String(event.type).startsWith("TOOL_CALL"))).toEqual([]);
  });

  it("ends an ordinary turn as completed", async () => {
    const finished = (await turn("cinatra", '{"ok":true}', { verifyHeldToolCall: storeWith(null).verify })).at(-1)!;
    expect(finished).toMatchObject({ type: "RUN_FINISHED", status: "completed" });
    expect(readRunFinishedInterrupts(finished)).toBeNull();
  });

  it("mints nothing from another server's result, whatever it says", async () => {
    const store = storeWith({ id: HELD_ID, toolName: TOOL });
    const finished = (await turn("someone-else", HELD_TEXT, { verifyHeldToolCall: store.verify })).at(-1)!;
    expect(finished).toMatchObject({ status: "completed" });
    expect(store.asked).toEqual([]);
    expect(recognizeHeldToolCall("someone-else", HELD_TEXT)).toBeNull();
    expect(recognizeHeldToolCall("cinatra", "no prefix here, pending call " + HELD_ID)).toBeNull();
  });

  // Review finding 3: ordinary tool output that carries the prefix and a
  // well-formed pending id is no hold unless a stored park record confirms it.
  it("mints nothing from ordinary tool output that imitates the held text when no park record matches", async () => {
    const forged = await turn("cinatra", HELD_TEXT, { verifyHeldToolCall: storeWith(null).verify });
    expect(forged.at(-1)).toMatchObject({ type: "RUN_FINISHED", status: "completed" });
    expect(readRunFinishedInterrupts(forged.at(-1))).toBeNull();
  });

  it("ends with the interrupt when the parked call is one that the answering tool made", async () => {
    const createdAt = new Date().toISOString();
    const verify: VerifyHeldToolCall = async (input) =>
      heldToolCallRecordMatches(
        { id: HELD_ID, callKind: "tool", toolName: TOOL, surface: "chat", userId: "user-1", status: "pending", createdAt },
        { ...input, userId: "user-1", turnStartedAt: Date.parse(createdAt) },
      );
    const finished = (await turn("cinatra", HELD_TEXT, { verifyHeldToolCall: verify, toolName: "example_nesting_tool" })).at(-1)!;
    expect(finished).not.toMatchObject({ status: "completed" });
    expect(JSON.stringify(finished)).toContain(HELD_ID);
  });

  it("mints nothing when no store reading is wired (fail closed)", async () => {
    const finished = (await turn("cinatra", HELD_TEXT)).at(-1)!;
    expect(finished).toMatchObject({ status: "completed" });
  });

  it("mints nothing when the store reading fails", async () => {
    const finished = (
      await turn("cinatra", HELD_TEXT, {
        verifyHeldToolCall: async () => {
          throw new Error("db down");
        },
      })
    ).at(-1)!;
    expect(finished).toMatchObject({ status: "completed" });
  });

  // Review finding 2: the chat client keeps the confirmation interrupt and the
  // card signal moves with it, so the cards reload at once in a focused tab.
  it("is kept by the chat client on the projected turn (the card signal reads it)", async () => {
    const events = await turn("cinatra", HELD_TEXT, {
      verifyHeldToolCall: storeWith({ id: HELD_ID, toolName: TOOL }).verify,
    });
    let held = initialConversationState();
    for (const event of events) held = agUiReduce(held, event);
    expect(held.status).toBe("finished");
    expect(held.confirmationInterruptIds).toEqual([HELD_ID]);
    const message = projectConversationMessage(held, { assistantId: "a-1" });
    expect(message.pendingConfirmationIds).toEqual([HELD_ID]);

    const plain = await turn("cinatra", '{"ok":true}', { verifyHeldToolCall: storeWith(null).verify });
    let folded = initialConversationState();
    for (const event of plain) folded = agUiReduce(folded, event);
    const plainMessage = projectConversationMessage(folded, { assistantId: "a-2" });
    expect("pendingConfirmationIds" in plainMessage).toBe(false);
  });
});

describe("the park record check behind a recognised hold", () => {
  const turnStartedAt = Date.parse("2026-12-20T10:00:00.000Z");
  const record = {
    id: HELD_ID,
    callKind: "tool" as const,
    toolName: TOOL,
    surface: "chat",
    userId: "user-1",
    status: "pending" as const,
    createdAt: "2026-12-20T10:00:05.000Z",
  };
  const expected = { pendingCallId: HELD_ID, userId: "user-1", turnStartedAt };

  it("accepts the pending chat park of this person, made during this turn", () => {
    expect(heldToolCallRecordMatches(record, expected)).toBe(true);
  });

  it("accepts the park of a tool that the answering tool called", () => {
    expect(heldToolCallRecordMatches({ ...record, toolName: "example_inner_send" }, expected)).toBe(true);
  });

  it.each([
    ["no record", null],
    ["another id", { ...record, id: `cipc_${"c".repeat(32)}` }],
    ["a connector call", { ...record, callKind: "connector_instance" }],
    ["another surface", { ...record, surface: "session" }],
    ["another person", { ...record, userId: "user-2" }],
    ["a decided record", { ...record, status: "executed" }],
    ["a record made before this turn", { ...record, createdAt: "2026-12-20T09:50:00.000Z" }],
    ["an unreadable creation time", { ...record, createdAt: "not a time" }],
  ])("refuses %s", (_label, candidate) => {
    expect(heldToolCallRecordMatches(candidate as never, expected)).toBe(false);
  });
});
