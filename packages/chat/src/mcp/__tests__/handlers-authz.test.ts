import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Authz regression for the two RETAINED chat MCP handlers after the PR2 CUTOVER
// final teardown (owner ruling 2026-07-21): the broad chat_thread_* tools are
// retired; only chat_mentions_poll + chat_mention_reply survive, both reading
// the AUTHORITATIVE structured store.
//
//   - chat_mentions_poll   requires an ASSISTANT user context.
//   - chat_mention_reply   requires an assistant identity AND a 'pending'
//     mention for THAT assistant on THE EXACT (threadId, messageId). Authz is
//     the mention's audience — no thread-ownership/grant is consulted; a
//     handled/absent/foreign mention is rejected.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  actorUserId: undefined as string | undefined,
  actorUserType: undefined as "human" | "assistant" | undefined,
  thread: null as Record<string, unknown> | null,
  pending: [] as Array<Record<string, unknown>>,
  answers: [] as Array<Record<string, unknown>>,
  /** What another call left on the mention before this one is stored. */
  meanwhile: null as (() => void) | null,
}));

vi.mock("../actor-context", () => ({
  resolveActorFromRequest: async () => ({
    actorType: "model",
    source: "agent",
    userId: h.actorUserId,
    userType: h.actorUserType,
  }),
}));

vi.mock("@/lib/assistant-thread-store", () => ({
  reconstructThreadPayload: () => h.thread,
  scanPendingMentionsForAssistant: () => h.pending,
  answerWaitingMention: (answer: Record<string, unknown>) => {
    h.meanwhile?.();
    if (h.meanwhile) return false;
    h.answers.push(answer);
    return true;
  },
}));

import { createChatPrimitiveHandlers } from "../handlers";

const handlers = createChatPrimitiveHandlers();
const ASSISTANT = "assistant-1";
const OTHER = "assistant-2";

const req = (input: Record<string, unknown>) => ({
  primitiveName: "x",
  input,
  actor: { actorType: "model", source: "agent" },
  mode: "run",
});

/** The id under which the assistant is offered the message `m1` with this text. */
async function offered(content = "@a please"): Promise<string> {
  h.actorUserId = ASSISTANT;
  h.actorUserType = "assistant";
  h.pending = [{ threadId: "t1", messageId: "m1", content }];
  const { items } = (await handlers.chat_mentions_poll(req({}))) as { items: { messageId: string }[] };
  return items[0].messageId;
}

beforeEach(() => {
  h.actorUserId = undefined;
  h.actorUserType = undefined;
  h.thread = null;
  h.pending = [];
  h.answers = [];
  h.meanwhile = null;
});

describe("chat_mentions_poll authz", () => {
  it("DENIES a non-assistant (human) caller", async () => {
    h.actorUserId = "human-1";
    h.actorUserType = "human";
    const res = (await handlers.chat_mentions_poll(req({}))) as { error?: string };
    expect(res.error).toContain("assistant user context");
  });

  it("returns the assistant's pending mentions from the structured store", async () => {
    h.actorUserId = ASSISTANT;
    h.actorUserType = "assistant";
    h.pending = [{ threadId: "t1", messageId: "m1", content: "hi", createdAt: "", threadTitle: "", mentions: [] }];
    const res = (await handlers.chat_mentions_poll(req({}))) as { items?: unknown[]; total?: number };
    expect(res.total).toBe(1);
    expect(res.items).toHaveLength(1);
  });
});

describe("chat_mention_reply authz — the mention's audience", () => {
  const seedThreadWithPendingMentionFor = (assistantUserId: string) => {
    h.thread = {
      id: "t1",
      title: "secret",
      messages: [
        {
          id: "m1",
          role: "user",
          content: "@a please",
          createdAt: "2026-01-01T00:00:00Z",
          mentionState: { [assistantUserId]: "pending" },
        },
      ],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
  };

  it("DENIES a non-assistant caller", async () => {
    const messageId = await offered();
    h.actorUserId = "human-1";
    h.actorUserType = "human";
    seedThreadWithPendingMentionFor(ASSISTANT);
    const res = (await handlers.chat_mention_reply(
      req({ threadId: "t1", messageId, message: "reply" }),
    )) as { error?: string };
    expect(res.error).toContain("assistant identity");
    expect(h.answers).toHaveLength(0);
  });

  it("DENIES when the pending mention is for a DIFFERENT assistant", async () => {
    h.actorUserId = ASSISTANT;
    h.actorUserType = "assistant";
    seedThreadWithPendingMentionFor(OTHER); // pending is for someone else
    const res = (await handlers.chat_mention_reply(
      req({ threadId: "t1", messageId: await offered(), message: "reply" }),
    )) as { error?: string };
    expect(res.error).toContain("No pending mention");
    expect(h.answers).toHaveLength(0);
  });

  it("DENIES a missing thread", async () => {
    h.actorUserId = ASSISTANT;
    h.actorUserType = "assistant";
    h.thread = null;
    const res = (await handlers.chat_mention_reply(
      req({ threadId: "gone", messageId: await offered(), message: "reply" }),
    )) as { error?: string };
    expect(res.error).toContain("Thread not found");
    expect(h.answers).toHaveLength(0);
  });

  // The writer is supplied here. What it stores is proven in outside-answer-save.integration.test.ts.
  it.each([undefined, "org-1"])("ALLOWS the mentioned assistant and hands its reply over once, for the organization %s", async (orgId) => {
    h.actorUserId = ASSISTANT;
    h.actorUserType = "assistant";
    seedThreadWithPendingMentionFor(ASSISTANT);
    const call = req({ threadId: "t1", messageId: await offered(), message: "here you go" });
    const res = (await handlers.chat_mention_reply({ ...call, actor: { ...call.actor, orgId } })) as { handled?: boolean; assistantMessage?: string };
    expect(res.handled).toBe(true);
    expect(res.assistantMessage).toBe("here you go");
    expect(h.answers).toEqual([
      { threadId: "t1", messageId: "m1", question: "@a please", assistantUserId: ASSISTANT, text: "here you go", orgId: orgId ?? null },
    ]);
  });

  it("does not take a reply to one text for an answer to another text under the same id", async () => {
    const [first, second] = [await offered(), await offered("@a something else")];
    seedThreadWithPendingMentionFor(ASSISTANT);
    const [asked] = h.thread!.messages as Array<Record<string, unknown>>;
    h.thread = { ...h.thread, messages: [{ id: "m0", role: "user" }, { ...asked, content: "@a something else" }] };
    const reply = (messageId: string) => handlers.chat_mention_reply(req({ threadId: "t1", messageId, message: "an answer" }));
    // red-first-expect: to deeply equal
    expect(await reply(first)).toEqual({ error: expect.stringContaining("No pending mention") });
    expect(h.answers).toEqual([]);
    expect(await reply(second)).toMatchObject({ handled: true, messageId: second });
    expect(h.answers).toMatchObject([{ messageId: "m1", question: "@a something else" }]);
  });

  const mark = (mentionState?: Record<string, string>) => {
    const messages = h.thread!.messages as Array<Record<string, unknown>>;
    h.thread = { ...h.thread, messages: mentionState ? [{ ...messages[0], mentionState }] : [] };
  };

  it.each([
    ["was answered before", () => mark({ [ASSISTANT]: "handled" }), null, "answered already"],
    ["is answered by another call at the same moment", null, () => mark({ [ASSISTANT]: "handled" }), "answered already"],
    ["is taken away with its message at the same moment", null, () => mark(), "No pending mention"],
    ["is still there though nothing was stored", null, () => {}, "was not stored"],
  ])("says so when the mention %s", async (_when, before, meanwhile, said) => {
    h.actorUserId = ASSISTANT;
    h.actorUserType = "assistant";
    seedThreadWithPendingMentionFor(ASSISTANT);
    before?.();
    h.meanwhile = meanwhile;
    const res = (await handlers.chat_mention_reply(req({ threadId: "t1", messageId: await offered(), message: "late" }))) as Record<string, unknown>;
    // red-first-expect: to deeply equal
    expect(res).toEqual({ error: expect.stringContaining(said) });
    expect(h.answers).toEqual([]);
  });
});
