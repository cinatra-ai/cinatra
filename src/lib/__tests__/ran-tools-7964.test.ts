/** cinatra#7964: a tool of our own server that ran is in the answer, and only once. */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { RanTool } from "@/lib/assistant-answer-read";

// Loaded here, so a missing module is a failed test and not a file that does not load.
const read = (await import("@/lib/assistant-answer-read").catch(() => ({}))) as typeof import("@/lib/assistant-answer-read");

type Part = Record<string, unknown>;
const text = { kind: "text", content: "Half" };
const call = (id: string, more: Part = {}): Part => ({ kind: "tool_call", id, name: "save_it", status: "completed", ...more });
const ran = (id: string, more: Partial<RanTool> = {}): RanTool => ({ id, name: "save_it", ...more });

/** The answer after a reload, when `tools` ran for it. */
function shown(message: Part, tools: RanTool[], several = false): Part {
  expect(read.showRanTools, "what ran can be shown").toBeTypeOf("function");
  const question = { id: "q1", role: "user", content: "Save it" };
  const [ran] = read.ranAnswersOf([{ id: "turn-1", message_id: "a1", prompt_message_id: "q1", stopped: true, ran_tools: tools }]);
  const messages = read.showRanTools([question, { id: "a1", role: "assistant", content: "Half", ...message }], [ran!], several);
  expect(messages[0]).toBe(question);
  return messages[1]!;
}
/** The calls of its trace and of its summary: they always say the same. */
function calls(message: Part): unknown[] {
  const of = (list: unknown) => ((list ?? []) as Part[]).filter((one) => one.name).map((one) => [one.id, one.status]);
  const summary = of((message.thoughtGroups as Array<{ toolCalls: Part[] }> | undefined)?.[0]?.toolCalls);
  if (message.parts) expect(of(message.parts)).toEqual(summary);
  return summary;
}
/** An answer as the page saves it: the calls stand in its trace and in its summary. */
const saved = (...parts: Part[]): Part => ({
  parts: [text, ...parts],
  thoughtGroups: [{ id: "main", toolCalls: parts.map(({ kind: _, ...one }) => one) }],
});

describe("a tool of our own server that ran", () => {
  it("is added behind the text, with its end", () => {
    const message = shown({}, [ran("ran-1"), ran("ran-2", { name: "send_it", failed: true })]);
    expect(message.parts).toEqual([text, call("ran-1"), call("ran-2", { name: "send_it", status: "failed" })]);
    expect(calls(message)).toEqual([["ran-1", "completed"], ["ran-2", "failed"]]);
  });

  it("is not added when the provider reported it", () => {
    const message = { ...saved(call("mcp_1")) };
    expect(shown(message, [ran("ran-1")])).toMatchObject(message);
    expect(calls(shown(message, [ran("ran-1")]))).toEqual([["mcp_1", "completed"]]);
  });

  it("is added as often as it ran more than the provider reported", () => {
    expect(calls(shown(saved(call("mcp_1")), [ran("ran-1"), ran("ran-2"), ran("ran-3")])))
      .toEqual([["mcp_1", "completed"], ["ran-2", "completed"], ["ran-3", "completed"]]);
  });

  it("is not added again when the page has saved it", () => {
    const once = shown(saved(call("mcp_1")), [ran("ran-1"), ran("ran-2")]);
    expect(shown(once, [ran("ran-1"), ran("ran-2")])).toEqual(once);
    expect(calls(shown(once, [ran("ran-1"), ran("ran-2"), ran("ran-3", { failed: true })])))
      .toEqual([["mcp_1", "completed"], ["ran-2", "completed"], ["ran-3", "failed"]]);
  });

  it("does not take the error away that the page got before the first word", async () => {
    const { assembleThreadPayloadFromParts } = await import("@/lib/assistant-thread-store");
    expect(read.ranAnswersOf, "what ran can be read").toBeTypeOf("function");
    const turn = { threadId: "t-1", runId: null, assistantUserId: null, status: "completed" as const, createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z" };
    const payload = assembleThreadPayloadFromParts(
      { id: "t-1" } as never,
      [
        { ...turn, id: "legacy:t-1:q1", role: "user", content: { id: "q1", role: "user", content: "Save it" } },
        { ...turn, id: "legacy:t-1:a1", role: "assistant", content: { id: "a1", role: "assistant", content: "", error: "The connection was lost." } },
      ],
      [], null, new Map(),
      read.ranAnswersOf([{ id: "turn-1", message_id: "a1", prompt_message_id: "q1", stopped: false, ran_tools: [ran("ran-1")] }]),
    );
    const [, answer] = payload!.messages as Part[];
    expect(answer).toMatchObject({ id: "a1", error: "The connection was lost.", parts: [call("ran-1")] });
  });

  it("is added beside a tool of the same name on another server, and beside an agent", () => {
    const others = saved(call("mcp_1", { serverLabel: "other" }), call("mcp_2", { runId: "r-9" }));
    expect(calls(shown(others, [ran("ran-1")]))).toEqual([["mcp_1", "completed"], ["mcp_2", "completed"], ["ran-1", "completed"]]);
    expect(calls(shown(saved(call("mcp_1", { serverLabel: "cinatra" })), [ran("ran-1")]))).toEqual([["mcp_1", "completed"]]);
  });

  const open = { status: "running" };
  const failed = { failed: true };
  it.each([
    ["that is done", [open], [ran("ran-1")], ["completed"]],
    ["that failed", [open], [ran("ran-1", failed)], ["failed"]],
    ["and not the one that has an end", [{}, open], [ran("ran-1", failed), ran("ran-2")], ["completed", "failed"]],
    ["when its end was reported as another one", [{}, open], [ran("ran-1", failed)], ["completed", "failed"]],
  ])("ends the call that the answer had begun, %s", (_, begun, tools, ends) => {
    const message = shown(saved(...begun.map((more, at) => call(`mcp_${at}`, more))), tools);
    expect(calls(message)).toEqual(ends.map((end, at) => [`mcp_${at}`, end]));
  });

  it("keeps the calls of an answer that has only a summary, and is there once after a save", () => {
    const { parts: _, ...summary } = saved(call("mcp_1"));
    const once = shown(summary, [ran("ran-1"), ran("ran-2")]);
    expect(once.parts).toEqual([call("mcp_1"), text, call("ran-2")]);
    expect(shown(once, [ran("ran-1"), ran("ran-2")])).toEqual(once);
  });

  it("stands only in the summary where several assistants answer", () => {
    const message = shown({}, [ran("ran-1")], true);
    expect(message).not.toHaveProperty("parts");
    expect(calls(message)).toEqual([["ran-1", "completed"]]);
    const { parts: _, ...summary } = saved(call("mcp_1"));
    expect(calls(shown(summary, [ran("ran-1"), ran("ran-2")], true))).toEqual([["mcp_1", "completed"], ["ran-2", "completed"]]);
  });
});
