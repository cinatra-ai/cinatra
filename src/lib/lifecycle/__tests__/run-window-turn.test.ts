// THE ONE ROAD for a prompt window outside the chat (cinatra#2933, W5b).
//
// AC1 (answered by the assistant, stored per turn), AC2 (a non-administrator
// run owner types and IS answered), AC3 (a person without respond access never
// sees the box), AC4 (the tool-less message when the model cannot act).

import { describe, it, expect, vi, beforeEach } from "vitest";
// The ref codec derives its key from the app secret; a window with no secret
// mints no ref at all, which is a different case from the one below.
process.env.BETTER_AUTH_SECRET ??= "test-secret-for-run-window-turn";
import { readFileSync } from "node:fs";
import {
  decodeScheduleFormRef,
  decodeScheduleRunRef,
} from "../lifecycle-card-ref";
import { join } from "node:path";

type EnforceRunAccess = (
  run: unknown,
  actor: unknown,
  op: string,
  hints: Record<string, unknown>,
) => Promise<void>;
const noop: EnforceRunAccess = async () => {};
const enforceRunAccess = vi.fn<EnforceRunAccess>(noop);
// THE RUN ROW the frame is built from (cinatra#3016). A run has a status and a
// name; a window that does not carry them cannot answer "what is this step
// waiting for?" without the person naming the run.
const RUN_ROW = {
  id: "run-1",
  templateId: "t-1",
  orgId: "org-1",
  status: "pending_approval",
  title: "Blog draft",
  inputParams: {},
};
const readAgentRunById = vi.fn(async () => RUN_ROW as Record<string, unknown>);
// The two GATE READS the frame makes, per run id, so a cross-run negative can
// assert what was read as well as what was said.
const hitlReads: string[] = [];
const triggerReads: string[] = [];
const hitlByRun: Record<string, unknown> = {
  "run-1": {
    xRenderer: "campaign-setup",
    childRunId: null,
    reviewTaskId: "task-9",
    inputSchema: { properties: { callToAction: {}, senderName: {} } },
    currentValues: { callToAction: "Book a demo", senderName: "Rita" },
  },
  "run-2": {
    xRenderer: "other-renderer",
    childRunId: null,
    reviewTaskId: "task-other",
    inputSchema: { properties: { secretField: {} } },
    currentValues: { secretField: "the other run's business" },
  },
};
const triggerByRun: Record<string, unknown> = {};
// THE RUN'S ARTIFACT REVIEW GATES — the third gate read the frame makes, and
// the one whose absence made the review page's window answer "Waiting on
// Nothing" while the review it sits on was open.
const gateReads: string[] = [];
const artifactReads: string[] = [];
const reviewGatesByRun: Record<string, unknown[]> = {};
const artifactsById: Record<string, { artifactId: string; title: string; objectType: string }> = {
  "art-1": {
    artifactId: "art-1",
    title: "Q3 launch announcement",
    objectType: "@cinatra-ai/email:draft",
  },
};
// THE FILES OF THE WINDOW, as rows with their ownership columns: one for each of the five scopes, and some of other
// people. Who may read one is decided by the ownership rule of the reads, for the actor that the window hands over.
const fileRow = (ownerLevel: string, ownerId: string, visibility: string, projectId: string | null = null, orgId = "org-1") =>
  ({ ownerLevel, ownerId, visibility, projectId, orgId });
const fileRows: Record<string, ReturnType<typeof fileRow>> = {
  "file-personal": fileRow("user", "u-owner", "owner"),
  "file-team": fileRow("team", "team-7", "owner"),
  "file-project": fileRow("project", "p-1", "owner", "p-1"),
  "file-organization": fileRow("organization", "org-1", "organization"),
  "file-workspace": fileRow("workspace", "workspace", "public"),
  "file-other": fileRow("user", "u-other", "owner"),
  "file-elsewhere": fileRow("organization", "org-2", "organization", null, "org-2"),
};
// A person's standing where it differs from the usual one below: a team and a project less, or gone (null).
const standings: Record<string, { teamIds: string[]; projectIds: string[] } | null> = {};
const appended: Array<{ role: string; text: string; surface: string; replyToSequence: number | null; attachments?: readonly Record<string, unknown>[] | null }> = [];
const stored: Array<{ role: "user" | "assistant"; text: string; surface: string; id: string; runId: string; sequence: number; replyToSequence: number | null; createdAt: Date; attachments?: readonly Record<string, unknown>[] | null; writerReadableFiles?: readonly string[] }> = [];
let session: unknown = { user: { id: "u-owner", role: "user" }, session: { activeOrganizationId: "org-1" } };
let turnBehaviour: (send: (e: string, d: unknown) => void) => void | Promise<void> = (send) => {
  send("text", { content: "Here is what I found." });
};
let lastTurnArgs: Record<string, unknown> | null = null;

vi.mock("@cinatra-ai/agents/auth-policy", () => ({
  enforceRunAccess: (...a: Parameters<EnforceRunAccess>) => enforceRunAccess(...a),
  resolveEffectivePolicy: () => ({ runDataVisibility: "owner" }),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentRunById: (...a: unknown[]) => readAgentRunById(...(a as [])),
  readAgentTemplateById: async () => ({ id: "t-1", packageName: "@x/y" }),
  readRunCoOwners: async () => [],
}));
vi.mock("@cinatra-ai/agents/run-window-conversation-store", () => ({
  appendRunWindowMessage: async (input: {
    runId: string;
    role: "user" | "assistant";
    surface: string;
    text: string;
    replyToSequence?: number | null;
    attachments?: readonly Record<string, unknown>[] | null;
    writerReadableFiles?: readonly string[];
  }) => {
    appended.push({
      role: input.role,
      text: input.text,
      surface: input.surface,
      replyToSequence: input.replyToSequence ?? null,
      attachments: input.attachments ?? null,
    });
    const row = {
      id: `m${stored.length + 1}`,
      runId: input.runId,
      sequence: stored.length + 1,
      role: input.role,
      surface: input.surface as never,
      text: input.text,
      replyToSequence: input.replyToSequence ?? null,
      createdAt: new Date(),
      attachments: input.attachments ?? null,
      writerReadableFiles: input.writerReadableFiles,
    };
    stored.push(row);
    return row;
  },
  readRunWindowMessages: async () => [...stored],
}));
// THE FRAME BUILDER, real by default. One switch makes it THROW, so the road's
// own fail-soft is exercised rather than asserted: with it on, the turn must
// still answer and must simply carry no frame.
let frameThrows = false;
vi.mock("../run-window-frame", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../run-window-frame")>();
  return {
    ...actual,
    buildRunWindowFrame: async (...args: Parameters<typeof actual.buildRunWindowFrame>) => {
      if (frameThrows) throw new Error("the frame could not be assembled");
      return actual.buildRunWindowFrame(...args);
    },
  };
});
vi.mock("@cinatra-ai/agents/hitl-context", () => ({
  deriveRunHitlContext: async (run: { id: string }) => {
    hitlReads.push(run.id);
    return hitlByRun[run.id] ?? null;
  },
}));
// Whether the run waits at its publish card (cinatra#7458). Default: it does not.
const readPublishStepWait = vi.fn<(run: unknown, who: unknown) => Promise<unknown>>(async () => null);
vi.mock("@cinatra-ai/agents/publish-decision-card-core", () => ({
  readPublishStepWait: (run: unknown, who: unknown) => readPublishStepWait(run, who),
}));
vi.mock("@cinatra-ai/agents/trigger-store", () => ({
  readRunTriggerByRunId: async (runId: string) => {
    triggerReads.push(runId);
    return triggerByRun[runId] ?? null;
  },
}));
vi.mock("@cinatra-ai/agents/artifact-review-gate-store", () => ({
  listReviewGatesForRun: async (runId: string) => {
    gateReads.push(runId);
    return reviewGatesByRun[runId] ?? [];
  },
}));
vi.mock("@/lib/artifacts/artifact-service", () => ({
  readArtifactForDetail: (input: { artifactId: string }) => {
    artifactReads.push(input.artifactId);
    const artifact = artifactsById[input.artifactId];
    return artifact ? { kind: "ok", artifact } : { kind: "not-found" };
  },
}));
// The row read of the artifact page, over the rows above. Like the real one it takes a missing actor for a trusted caller.
vi.mock("@/lib/artifacts/artifact-read", async () => {
  const { evaluateOwnershipVisibility, vantageFromActor } = await import("@/lib/derived-store-ownership");
  return {
    readArtifactRowForActor: (input: { artifactId: string; orgId: string | null; actor?: Parameters<typeof vantageFromActor>[0] }) => {
      if (input.artifactId === "file-broken") throw new Error("the store is away");
      const row = fileRows[input.artifactId];
      if (!row || row.orgId !== input.orgId) return null;
      return !input.actor || evaluateOwnershipVisibility(vantageFromActor(input.actor), row) ? { id: input.artifactId } : null;
    },
  };
});
vi.mock("@/lib/authz/build-actor-context", async (importOriginal) => ({
  actorFromSession: (s: { user: { id: string } }) => ({ actorType: "human", source: "ui", userId: s.user.id, organizationId: "org-1", roles: [] }),
  // The kernel actor the frame reads a reviewed target as, and a file of the
  // window is read as — the same translation every other review surface makes.
  buildActorContextFromPrimitive: (await importOriginal<typeof import("@/lib/authz/build-actor-context")>())
    .buildActorContextFromPrimitive,
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => session,
  resolveUserContextForUserId: async () => ({
    actorContext: { actorType: "human", userId: "u-owner" },
    platformRole: "member",
    sessionOrgId: "org-1",
  }),
}));
// The LIVE STANDING leaf (W5a). A run owner who is NOT a platform administrator
// is exactly this: an ordinary member of the org, holding the run by ownership.
vi.mock("../bound-turn-actor", () => ({
  resolveBoundTurnActor: async ({ userId, orgId }: { userId?: string | null; orgId?: string | null }) =>
    userId && orgId && standings[userId] !== null
      ? {
          actor: { actorType: "human", source: "agent", userId, orgId },
          orgId,
          roleHints: {
            platformRole: "member",
            orgRole: "member",
            actorOrganizationId: orgId,
            teamIds: standings[userId]?.teamIds ?? ["team-7"],
            projectGrants: (standings[userId]?.projectIds ?? ["p-1"]).map((projectId) => ({ projectId, role: "editor" })),
          },
        }
      : null,
}));
vi.mock("@/lib/assistant-runtime/cinatra-assistant-config", () => ({
  getCinatraAssistantRuntimeConfig: async () => ({ skillIdNamespace: "@cinatra-ai/chat" }),
}));
vi.mock("@/lib/assistant-runtime/runtime", () => ({
  runAssistantTurn: async (_cfg: unknown, args: Record<string, unknown>) => {
    lastTurnArgs = args;
    await turnBehaviour(args.send as (e: string, d: unknown) => void);
  },
}));

const mod = await import("../run-window-turn");

beforeEach(() => {
  enforceRunAccess.mockClear().mockImplementation(noop);
  readAgentRunById.mockClear().mockImplementation(async () => RUN_ROW as Record<string, unknown>);
  hitlReads.length = 0;
  triggerReads.length = 0;
  gateReads.length = 0;
  artifactReads.length = 0;
  frameThrows = false;
  readPublishStepWait.mockReset().mockResolvedValue(null);
  for (const key of Object.keys(triggerByRun)) delete triggerByRun[key];
  for (const key of Object.keys(reviewGatesByRun)) delete reviewGatesByRun[key];
  for (const key of Object.keys(standings)) delete standings[key];
  appended.length = 0;
  stored.length = 0;
  lastTurnArgs = null;
  session = { user: { id: "u-owner", role: "user" }, session: { activeOrganizationId: "org-1" } };
  turnBehaviour = (send) => send("text", { content: "Here is what I found." });
});

describe("the window's turn is answered by the conversation's assistant", () => {
  it("stores the person's message and the assistant's answer with the run, per turn", async () => {
    const out = await mod.runWindowTurn({
      runId: "run-1",
      surface: "run-page",
      prompt: "what is waiting here?",
    });
    // ANSWERED BY THE ASSISTANT: the one road, not a second model.
    expect(lastTurnArgs).not.toBeNull();
    expect((lastTurnArgs as { messages: Array<{ content: string }> }).messages.at(-1)?.content)
      .toBe("what is waiting here?");
    // STORED PER TURN, and the person's words are committed BEFORE the model
    // runs, so a turn that dies in the model still leaves what was typed.
    expect(appended.map((a) => [a.role, a.text])).toEqual([
      ["user", "what is waiting here?"],
      ["assistant", "Here is what I found."],
    ]);
    expect(out.entries.map((e) => e.text)).toEqual([
      "what is waiting here?",
      "Here is what I found.",
    ]);
  });

  it("records WHICH message the answer answered, rather than leaving it to adjacency", async () => {
    await mod.runWindowTurn({ runId: "run-1", surface: "run-page", prompt: "first" });
    const answer = appended.at(-1);
    expect(answer?.role).toBe("assistant");
    // The person's row is sequence 1; the answer says so, so two turns landing
    // interleaved can never present one answer as the other's.
    expect(answer?.replyToSequence).toBe(1);
    expect(appended[0]?.replyToSequence).toBeNull();
  });

  it("hands the model everything said BEFORE the person's own message, and no more", async () => {
    // A turn that raced in and landed while this one was being prepared.
    stored.push({
      id: "m0",
      runId: "run-1",
      sequence: 1,
      role: "user",
      surface: "run-page" as never,
      text: "the other person's message",
      replyToSequence: null,
      createdAt: new Date(),
    });
    await mod.runWindowTurn({ runId: "run-1", surface: "run-page", prompt: "mine" });
    const msgs = (lastTurnArgs as { messages: Array<{ content: string }> }).messages;
    // The prefix is read AFTER this turn's own row lands and cut at it, so it is
    // the same on every read — never "whatever the table held a moment ago".
    expect(msgs.map((m) => m.content)).toEqual([
      "the other person's message",
      "mine",
    ]);
  });

  it("carries the bound card as W5a's CLAIM and mints nothing of its own", async () => {
    await mod.runWindowTurn({
      runId: "run-1",
      surface: "review",
      prompt: "tighten the opening paragraph",
      boundCard: { candidateRefs: ["ref-a"], focusedRef: "ref-a" },
    });
    expect((lastTurnArgs as { boundCard?: unknown }).boundCard).toEqual({
      candidateRefs: ["ref-a"],
      focusedRef: "ref-a",
    });
    // No grant, no resolved reference, no decision is produced HERE: the claim
    // is handed to the runtime, which re-checks it under the person's access.
    expect(JSON.stringify(lastTurnArgs)).not.toContain("grant");
  });

  it("bounds the browser's claim instead of forwarding whatever arrived", async () => {
    await mod.runWindowTurn({
      runId: "run-1",
      surface: "review",
      prompt: "x",
      boundCard: {
        candidateRefs: Array.from({ length: 40 }, (_, i) => `ref-${i}`),
        focusedRef: "ref-not-offered",
      },
    });
    const claim = (lastTurnArgs as { boundCard?: { candidateRefs: string[]; focusedRef: string | null } })
      .boundCard;
    expect(claim?.candidateRefs).toHaveLength(8);
    // A focus the page did not also offer is not a binding it can have seen.
    expect(claim?.focusedRef).toBeNull();
  });

  it("drops a claim with nothing usable in it rather than passing an empty one", async () => {
    await mod.runWindowTurn({
      runId: "run-1",
      surface: "review",
      prompt: "x",
      boundCard: { candidateRefs: ["", "x".repeat(9000)], focusedRef: null },
    });
    expect((lastTurnArgs as { boundCard?: unknown }).boundCard).toBeUndefined();
  });

  it("gives the run's history to the turn so a follow-up resolves", async () => {
    await mod.runWindowTurn({ runId: "run-1", surface: "run-page", prompt: "first" });
    await mod.runWindowTurn({ runId: "run-1", surface: "run-page", prompt: "and the other one" });
    const msgs = (lastTurnArgs as { messages: Array<{ role: string; content: string }> }).messages;
    expect(msgs.map((m) => m.content)).toEqual([
      "first",
      "Here is what I found.",
      "and the other one",
    ]);
  });
});

describe("every window takes the run's access", () => {
  it("answers a run owner who is NOT a platform administrator", async () => {
    session = { user: { id: "u-owner", role: "user" }, session: { activeOrganizationId: "org-1" } };
    const out = await mod.runWindowTurn({
      runId: "run-1",
      surface: "schedule",
      prompt: "every monday at 9",
    });
    expect(out.entries.at(-1)?.text).toBe("Here is what I found.");
    // The right asked for is the RUN's respond right — never the platform tier.
    expect(enforceRunAccess.mock.calls[0]?.[2]).toBe("respondToHitl");
    const hints = enforceRunAccess.mock.calls[0]?.[3] ?? {};
    expect(hints.platformRole).toBe("member");
    expect(await mod.canRespondInRunWindow("run-1")).toBe(true);
  });

  it("asks with the person's LIVE standing, teams and project grants included", async () => {
    await mod.runWindowTurn({ runId: "run-1", surface: "run-page", prompt: "hi" });
    const hints = (enforceRunAccess.mock.calls[0]?.[3] ?? {}) as {
      teamIds?: string[];
      projectGrants?: unknown[];
    };
    // Hand-built hints would deny a person who holds the run through a team or
    // a project grant; the window asks the same leaf the lent action asks.
    expect(hints.teamIds).toEqual(["team-7"]);
    expect(hints.projectGrants).toHaveLength(1);
  });

  it("refuses, and answers NO to the box, for a person without respond access", async () => {
    const deny: EnforceRunAccess = async () => {
      throw new Error("denied");
    };
    enforceRunAccess.mockImplementation(deny);
    await expect(
      mod.runWindowTurn({ runId: "run-1", surface: "armed-trigger", prompt: "hello" }),
    ).rejects.toBeInstanceOf(mod.RunWindowAccessDenied);
    // Nothing was written and nothing was asked of a model.
    expect(appended).toHaveLength(0);
    expect(lastTurnArgs).toBeNull();
    // …and the window is told not to draw itself at all.
    expect(await mod.canRespondInRunWindow("run-1")).toBe(false);
  });

  it("refuses a caller with no org standing at all", async () => {
    session = { user: { id: "u-owner", role: "user" }, session: { activeOrganizationId: null } };
    await expect(
      mod.runWindowTurn({ runId: "run-1", surface: "review", prompt: "hi" }),
    ).rejects.toBeInstanceOf(mod.RunWindowAccessDenied);
  });

  it("refuses a caller with no session and a run that is not there", async () => {
    session = null;
    await expect(
      mod.runWindowTurn({ runId: "run-1", surface: "review", prompt: "hi" }),
    ).rejects.toBeInstanceOf(mod.RunWindowAccessDenied);
    session = { user: { id: "u-owner", role: "user" }, session: { activeOrganizationId: "org-1" } };
    readAgentRunById.mockImplementation(async () => null as never);
    expect(await mod.canRespondInRunWindow("run-1")).toBe(false);
  });

  it("refuses a run that is not the template the caller named", async () => {
    // The two identifiers are independent on a template-scoped route: without
    // this, a person could authorize with a run they may answer and operate on
    // somebody else's template.
    expect(await mod.canRespondInRunWindow("run-1", "t-1")).toBe(true);
    expect(await mod.canRespondInRunWindow("run-1", "t-someone-else")).toBe(false);
  });

  it("reads the exchange under the run's READ right, not its respond right", async () => {
    await mod.runWindowTurn({ runId: "run-1", surface: "run-page", prompt: "x" });
    enforceRunAccess.mockClear();
    await mod.readRunWindowConversation("run-1");
    expect(enforceRunAccess.mock.calls[0]?.[2]).toBe("read");
  });
});

describe("when the model cannot use tools, the window says so", () => {
  it.each(["I cannot reach the tools, but I think it is approved.", ""])(
    "stores and returns only the platform notice after platform tools are lost (%j)",
    async (answer) => {
      turnBehaviour = (send) => {
        send("turn_capability", { conversationOnly: false });
        send("turn_capability", { platformToolsUnavailable: true });
        send("text", { content: answer });
      };
      const out = await mod.runWindowTurn({
        runId: "run-1", surface: "run-page", prompt: "approve it for me",
      });
      expect(out.entries.at(-1)?.text).toBe(mod.RUN_WINDOW_TOOL_LESS_NOTICE);
      expect(appended.at(-1)?.text).toBe(mod.RUN_WINDOW_TOOL_LESS_NOTICE);
      expect(stored.at(-1)?.text).toBe(mod.RUN_WINDOW_TOOL_LESS_NOTICE);
    },
  );

  it.each([
    ["the platform tools were lost", { platformToolsUnavailable: true }, ""],
    ["the model has no tools", { conversationOnly: true }, "\n\nI think it is approved."],
  ])("a stopped answer says so too when %s", async (_label, capability, rest) => {
    const turnKey = "message-key-1";
    expect(mod.stopRunWindowTurn, "the box has a stop").toBeTypeOf("function");
    turnBehaviour = async (send) => {
      send("turn_capability", capability);
      send("text", { content: "I think it is approved." });
      expect(await mod.stopRunWindowTurn({ runId: "run-1", turnKey })).toBe(true);
      send("error", { message: "The answer was stopped." });
    };
    const out = await mod.runWindowTurn({ runId: "run-1", surface: "run-page", prompt: "approve it for me", turnKey });
    expect(out.stopped).toBe(true);
    expect(appended.at(-1)?.text).toBe(`${mod.RUN_WINDOW_TOOL_LESS_NOTICE}${rest}`);
  });

  it("a refused message with the same name leaves the stop of the running answer", async () => {
    const message = { runId: "run-1", surface: "run-page" as const, prompt: "go on", turnKey: "message-key-1" };
    turnBehaviour = async (send) => {
      enforceRunAccess.mockImplementationOnce(async () => { throw new Error("denied"); });
      await expect(mod.runWindowTurn(message)).rejects.toThrow();
      expect(await mod.stopRunWindowTurn(message)).toBe(true);
      send("text", { content: "So far." });
    };
    expect((await mod.runWindowTurn(message)).stopped).toBe(true);
    // Nothing of the ended or the refused message is left to stop.
    expect(await mod.stopRunWindowTurn(message)).toBe(false);
    enforceRunAccess.mockImplementationOnce(async () => { throw new Error("denied"); });
    await expect(mod.runWindowTurn(message)).rejects.toThrow();
    expect(await mod.stopRunWindowTurn(message)).toBe(false);
  });

  it("keeps the model's missing-tools claim when no reduction was reported", async () => {
    const answer = "I cannot reach the tools, but I think it is approved.";
    turnBehaviour = (send) => {
      send("turn_capability", { conversationOnly: false });
      send("text", { content: answer });
    };
    const out = await mod.runWindowTurn({
      runId: "run-1", surface: "run-page", prompt: "approve it for me",
    });
    expect(out.toolLess).toBe(false);
    expect(out.entries.at(-1)?.text).toBe(answer);
    expect(appended.at(-1)?.text).toBe(answer);
    expect(stored.at(-1)?.text).toBe(answer);
    expect(out.entries.at(-1)?.text).not.toContain(mod.RUN_WINDOW_TOOL_LESS_NOTICE);
  });

  it("keeps the error sentence when the reduced attempt fails after partial text", async () => {
    turnBehaviour = (send) => {
      send("turn_capability", { platformToolsUnavailable: true });
      send("text", { content: "An unfinished answer" });
      send("error", { message: "private provider failure" });
    };
    const out = await mod.runWindowTurn({
      runId: "run-1", surface: "review", prompt: "approve it for me",
    });
    const expected = "The assistant could not answer just now — please try again.";
    expect(out.entries.at(-1)?.text).toBe(expected);
    expect(appended.at(-1)?.text).toBe(expected);
    expect(stored.at(-1)?.text).toBe(expected);
  });

  it("puts the platform's own sentence first, and still shows the answer", async () => {
    turnBehaviour = (send) => {
      send("turn_capability", { conversationOnly: true });
      send("text", { content: "I can tell you what it says." });
    };
    const out = await mod.runWindowTurn({
      runId: "run-1",
      surface: "run-page",
      prompt: "approve it for me",
    });
    expect(out.toolLess).toBe(true);
    const answer = out.entries.at(-1)?.text ?? "";
    expect(answer.startsWith(mod.RUN_WINDOW_TOOL_LESS_NOTICE)).toBe(true);
    expect(answer).toContain("I can tell you what it says.");
    // NEVER a silent no-op: the notice is stored with the run like any answer.
    expect(appended.at(-1)?.role).toBe("assistant");
  });

  it("says it even when the model produced nothing at all", () => {
    expect(
      mod.composeWindowAnswer({ text: "", toolLess: true, runtimeError: null }),
    ).toBe(mod.RUN_WINDOW_TOOL_LESS_NOTICE);
  });

  it("adds no notice for a tool-capable turn", () => {
    expect(
      mod.composeWindowAnswer({ text: "Done.", toolLess: false, runtimeError: null }),
    ).toBe("Done.");
  });

  it("answers in the platform's words when the turn failed", async () => {
    turnBehaviour = (send) => send("error", { message: "provider exploded: key sk-live-..." });
    const out = await mod.runWindowTurn({
      runId: "run-1",
      surface: "review",
      prompt: "hello",
    });
    const answer = out.entries.at(-1)?.text ?? "";
    expect(answer).toBe("The assistant could not answer just now — please try again.");
    expect(answer).not.toContain("sk-live");
  });
});

// ---------------------------------------------------------------------------
// THE WINDOW KNOWS ITS RUN, ON EVERY MOUNT (cinatra#3016).
//
// The plan: "Outside the chat, the prompt window is the person's conversation with
// the assistant about the run it sits under — on the run page, the step-by-step
// screen, the schedule screen, the armed-trigger tab and the review page." A
// window whose assistant answers "which step do you mean?" is not that
// conversation, and the person naming a run id to the window that is already
// mounted under it is the defect these pin.
// ---------------------------------------------------------------------------

const FIVE_SURFACES = [
  "run-page",
  "step-by-step",
  "schedule",
  "armed-trigger",
  "review",
] as const;

/** One artifact review gate, PENDING, on the run every case here answers on. */
const PENDING_REVIEW_GATE = {
  id: "gate-1",
  runId: "run-1",
  orgId: "org-1",
  reviewTaskId: "lg-run-1",
  status: "pending" as const,
  pinnedTargets: [{ artifactId: "art-1", representationRevisionId: "rev-1" }],
  disposition: null,
  fingerprint: null,
  resolvedBy: null,
  resolvedAt: null,
  createdAt: new Date("2026-08-01T00:00:00Z"),
};

describe("the window hands the assistant the run it sits under", () => {
  it.each(FIVE_SURFACES)(
    "the %s mount's turn carries the run's id, status, gate and gate fields",
    async (surface) => {
      // THE REVIEW GATE IS OPEN ON THIS RUN, on every one of the five mounts:
      // the exchange is one per run, so a person who reaches the same run from
      // the run page and from the review page must not get two different
      // answers about what it is waiting on.
      reviewGatesByRun["run-1"] = [PENDING_REVIEW_GATE];
      await mod.runWindowTurn({
        runId: "run-1",
        surface,
        prompt: "what is this step waiting for?",
      });
      const frame = (lastTurnArgs as { runFrame?: string }).runFrame ?? "";
      // The run's identity.
      expect(frame).toContain("run-1");
      expect(frame).toContain("pending_approval");
      // The gate it sits under, and that gate's current fields AND values.
      expect(frame).toContain("approval");
      expect(frame).toContain("campaign-setup");
      expect(frame).toContain("callToAction");
      expect(frame).toContain("Book a demo");
      // The screen the person is typing on, so the answer can be about it.
      expect(frame).toContain(surface);
      // THE REVIEW THE RUN IS HELD BY — the reading this frame used to miss
      // entirely, which is why the review page answered "Waiting on Nothing"
      // on the very screen waiting for the person's decision.
      expect(frame).toContain("- Waiting on: review, task lg-run-1");
      expect(frame).toContain("your review decision");
      // …and no more than is true: the bar's three affordances, the access a
      // terminal decision needs, and a request for changes that is typed rather
      // than pressed — never a control this reader's own screen does not offer.
      expect(frame).toContain("needing approve access on the run");
      expect(frame).toContain("Asking for CHANGES is not a button");
      expect(frame).toContain("Q3 launch announcement");
      expect(frame).toContain("Email");
      // Read by the run's own id, and the target as this reader.
      expect(gateReads).toEqual(["run-1"]);
      expect(artifactReads).toEqual(["art-1"]);
      // The message is still what the person typed — the frame is not folded
      // into their words.
      const msgs = (lastTurnArgs as { messages: Array<{ content: string }> }).messages;
      expect(msgs.at(-1)?.content).toBe("what is this step waiting for?");
    },
  );

  it("carries the SCHEDULE the window sits under, with its current values", async () => {
    triggerByRun["run-1"] = {
      runId: "run-1",
      triggerType: "recurring",
      scheduledAt: null,
      cronExpression: "0 9 * * 3",
      timezone: "UTC",
      enabled: true,
      releasedAt: null,
      lastFiredAt: null,
      stoppedAt: null,
    };
    await mod.runWindowTurn({
      runId: "run-1",
      surface: "armed-trigger",
      prompt: "what is this step waiting for?",
    });
    const frame = (lastTurnArgs as { runFrame?: string }).runFrame ?? "";
    expect(frame).toContain("schedule");
    expect(frame).toContain("0 9 * * 3");
    expect(frame).toContain("UTC");
  });

  it("reads the gate under the run the access check passed, and no other run", async () => {
    await mod.runWindowTurn({
      runId: "run-1",
      surface: "schedule",
      prompt: "what is this step waiting for?",
    });
    // Read by the run's own id, once, on the row that cleared the access check.
    expect(hitlReads).toEqual(["run-1"]);
    expect(triggerReads).toEqual(["run-1"]);
    expect(gateReads).toEqual(["run-1"]);
    const frame = (lastTurnArgs as { runFrame?: string }).runFrame ?? "";
    expect(frame).not.toContain("run-2");
    expect(frame).not.toContain("the other run's business");
  });

  it("gives a person without respond access no frame and no window", async () => {
    const deny: EnforceRunAccess = async () => {
      throw new Error("denied");
    };
    enforceRunAccess.mockImplementation(deny);
    await expect(
      mod.runWindowTurn({ runId: "run-1", surface: "step-by-step", prompt: "what is this step waiting for?" }),
    ).rejects.toBeInstanceOf(mod.RunWindowAccessDenied);
    // No model was asked, so no frame was assembled…
    expect(lastTurnArgs).toBeNull();
    // …and nothing about the run was read for one — its review gates included.
    expect(hitlReads).toEqual([]);
    expect(triggerReads).toEqual([]);
    expect(gateReads).toEqual([]);
    expect(artifactReads).toEqual([]);
    // …and the box is not drawn for them at all.
    expect(await mod.canRespondInRunWindow("run-1")).toBe(false);
  });

  it("lends the assistant nothing — the frame is state to read, not authority", async () => {
    await mod.runWindowTurn({
      runId: "run-1",
      surface: "run-page",
      prompt: "approve it for me",
    });
    // THE WHOLE ARGUMENT SET, not a substring search. The frame adds exactly
    // ONE argument to the turn and it is a string; a tool, a grant, an
    // allowlist or a control smuggled in beside it fails this line, which a
    // "does it contain the word grant" check would not.
    //
    // AMENDED for cinatra#2934 (lifecycle-b W5c): a form window now also names
    // the RUN whose waiting screen it sits under, so `boundCard` is present on
    // this surface. W5b withheld it because the road that binds a screen did
    // not exist; it does now. The set stays TOTAL, so a further argument fails
    // here as loudly as this one would have.
    expect(Object.keys(lastTurnArgs ?? {}).sort()).toEqual(
      [
        "actorContext",
        "boundCard",
        "messages",
        "platformRole",
        "runFrame",
        "send",
        "sessionOrgId",
        "turnIdentity",
        "userId",
      ].sort(),
    );
    expect(typeof (lastTurnArgs as { runFrame?: unknown }).runFrame).toBe("string");
    // WHAT THE WINDOW NAMES, EXHAUSTIVELY: the run its screen belongs to, and
    // nothing else. No ref it invented — the server mints the screen's ref from
    // the run's own durable row under this reader's access — no control, and no
    // grant: the grant is minted by the runtime, never here.
    expect((lastTurnArgs as { boundCard?: unknown }).boundCard).toEqual({
      candidateRefs: [],
      focusedRef: null,
      screenRunIds: ["run-1"],
    });
    expect(JSON.stringify(lastTurnArgs)).not.toContain("grant");
  });

  it("reaches the model through the system context and nowhere else", async () => {
    // WHAT THIS PINS, EXACTLY: the runtime mentions this argument at TWO sites
    // and no more — the declaration and the one composition into the turn's
    // system fragments. Counting every mention rather than one spelling is what
    // makes a bracket access, a rename or a destructure fail this line too.
    //
    // WHAT IT DOES NOT PIN, said plainly rather than left to be discovered: the
    // whole argument object is passed to helpers inside the runtime, and a
    // helper that read the frame out of it would add no mention here. The bound
    // that does hold against that is the one above — the exact set of arguments
    // the road passes — and neither line is a claim about what a provider does
    // with the text once it is in the system string.
    const runtimeSrc = readFileSync(
      join(__dirname, "..", "..", "assistant-runtime", "runtime.ts"),
      "utf8",
    );
    const mentions = (runtimeSrc.match(/\brunFrame\b/g) ?? []).length;
    expect(mentions).toBe(2);
    expect(runtimeSrc).toContain("runFrame?: string;");
    expect(runtimeSrc).toContain("runFrameContext: args.runFrame ?? \"\"");
  });

  it("names the run even when it is waiting on nothing", async () => {
    hitlByRun["run-1"] = undefined;
    const out = await mod.runWindowTurn({
      runId: "run-1",
      surface: "review",
      prompt: "what is this step waiting for?",
    });
    hitlByRun["run-1"] = {
      xRenderer: "campaign-setup",
      childRunId: null,
      reviewTaskId: "task-9",
      inputSchema: { properties: { callToAction: {}, senderName: {} } },
      currentValues: { callToAction: "Book a demo", senderName: "Rita" },
    };
    expect(out.entries.at(-1)?.text).toBe("Here is what I found.");
    const frame = (lastTurnArgs as { runFrame?: string }).runFrame ?? "";
    expect(frame).toContain("run-1");
    expect(frame).toContain("not waiting");
  });

  it("answers anyway when the frame itself cannot be assembled", async () => {
    // The road's own fail-soft, exercised: the builder THROWS. A frame that
    // cannot be built costs the answer its context, never the answer — and the
    // turn then carries no frame argument at all rather than an empty one.
    frameThrows = true;
    const out = await mod.runWindowTurn({
      runId: "run-1",
      surface: "step-by-step",
      prompt: "what is this step waiting for?",
    });
    expect(out.entries.at(-1)?.text).toBe("Here is what I found.");
    expect((lastTurnArgs as { runFrame?: unknown }).runFrame).toBeUndefined();
    // …and what the person typed is still stored with the run.
    expect(appended.map((a) => a.role)).toEqual(["user", "assistant"]);
  });
});

// ---------------------------------------------------------------------------
// W5C ADDITIONS (cinatra#2934) — what the window is BOUND to, what travels with
// the message, and what the screen learns from the turn.
//
// AMENDED, and named: the append mock above now records `attachments`, because
// the row the turn writes carries them. Nothing W5b asserted changed.
// ---------------------------------------------------------------------------
describe("the window is bound to the run's own waiting screen", () => {
  // AMENDED TWICE (cinatra#2934). The SCHEDULE screen left this set after the
  // picture leg — the surface in front of the person there is the scheduler
  // form, not the run's waiting screen, and binding the run's HITL gate row to
  // it offered the setup step's fields on a screen that draws none of them. The
  // ARMED-TRIGGER tab left it for exactly the same reason, on the maintainer's
  // reading of this pull request's Deviation 1: its window sits under the ARMED
  // scheduler form, which carries a ref of its own. TWO remain.
  it("names the RUN for the two windows that sit under the run's own screen", async () => {
    for (const surface of ["run-page", "step-by-step"] as const) {
      lastTurnArgs = null;
      await mod.runWindowTurn({ runId: "run-1", surface, prompt: "make it say hello" });
      const claim = (lastTurnArgs as unknown as {
        boundCard?: { screenRunIds?: string[] };
      }).boundCard;
      expect(claim?.screenRunIds, surface).toEqual(["run-1"]);
    }
  });

  it("the ARMED-trigger tab carries its own card's ref and names no run screen", async () => {
    lastTurnArgs = null;
    await mod.runWindowTurn({
      runId: "run-1",
      surface: "armed-trigger",
      prompt: "move it to Tuesdays at 9",
    });
    const claim = (lastTurnArgs as unknown as {
      boundCard?: { screenRunIds?: string[]; candidateRefs?: string[] };
    }).boundCard;
    expect(claim?.screenRunIds ?? []).toEqual([]);
    expect(claim?.candidateRefs).toHaveLength(1);
    // It is the RUN-SCOPED SCHEDULE ref the card itself is drawn from — the box
    // and the form it is about name one thing.
    expect(decodeScheduleRunRef(claim!.candidateRefs![0]!)).toEqual({ runId: "run-1" });
  });

  it("the SCHEDULE screen carries its own form's ref and names no run screen", async () => {
    lastTurnArgs = null;
    await mod.runWindowTurn({
      runId: "run-1",
      surface: "schedule",
      prompt: "set it for tomorrow at 9 in the morning, Berlin time",
    });
    const claim = (lastTurnArgs as unknown as {
      boundCard?: { screenRunIds?: string[]; candidateRefs?: string[] };
    }).boundCard;
    expect(claim?.screenRunIds).toBeUndefined();
    expect(claim?.candidateRefs).toHaveLength(1);
    // The ref is the server's own, minted from this run — never a client claim.
    expect(decodeScheduleFormRef(claim!.candidateRefs![0]!)).toEqual({ runId: "run-1" });
  });

  it("leaves the REVIEW page's own claim alone — its card carries a ref of its own", async () => {
    await mod.runWindowTurn({
      runId: "run-1",
      surface: "review",
      prompt: "tighten the opening paragraph",
      boundCard: { candidateRefs: ["gate-ref"], focusedRef: "gate-ref" },
    });
    const claim = (lastTurnArgs as unknown as {
      boundCard?: { screenRunIds?: string[]; candidateRefs: string[]; focusedRef: string | null };
    }).boundCard;
    expect(claim?.screenRunIds).toBeUndefined();
    expect(claim?.candidateRefs).toEqual(["gate-ref"]);
    expect(claim?.focusedRef).toBe("gate-ref");
  });
});

// cinatra#7458. The run's stored question is the newest one it ASKED, so at the publish step it is an answered form
// (`hitlByRun["run-1"]`). The window must neither describe that form as the wait nor lend its controls.
describe("a run that waits at its publish card", () => {
  const sent = () => lastTurnArgs as unknown as {
    boundCard?: { screenRunIds?: string[]; candidateRefs: string[] };
    runFrame?: string;
  };

  it.each([
    ["an open request", { allowAgain: false, mayDecide: true }, "Allow or Do not allow"],
    ["a request this person may not decide", { allowAgain: false, mayDecide: false }, "may not decide it"],
    ["an allowed change that did not go on", { allowAgain: true, mayDecide: true }, "Allow again"],
  ])("%s: the assistant is told so and is lent no control", async (_name, wait, words) => {
    readPublishStepWait.mockResolvedValue(wait);
    for (const surface of ["run-page", "step-by-step"] as const) {
      const out = await mod.runWindowTurn({
        runId: "run-1",
        surface,
        prompt: "what is this step waiting for?",
        boundCard: { candidateRefs: ["ref-from-the-page"], focusedRef: "ref-from-the-page" },
      });
      expect(sent().boundCard, surface).toBeUndefined();
      expect(sent().runFrame).toContain("- Waiting on: publish card.");
      expect(sent().runFrame).toContain(words);
      expect(sent().runFrame).not.toContain("campaign-setup");
      expect(out.entries.at(-1)?.text).toBe("Here is what I found.");
    }
    expect(readPublishStepWait).toHaveBeenCalledWith(
      RUN_ROW,
      expect.objectContaining({
        actor: expect.objectContaining({ userId: "u-owner", source: "ui" }),
        roleHints: expect.objectContaining({ actorOrganizationId: "org-1" }),
      }),
    );
  });

  it("a read that fails lends no control either, and is told as a failed read", async () => {
    readPublishStepWait.mockRejectedValue(new Error("db down"));
    for (const surface of ["run-page", "step-by-step"] as const) {
      const out = await mod.runWindowTurn({ runId: "run-1", surface, prompt: "make it say hello" });
      expect(sent().boundCard, surface).toBeUndefined();
      expect(sent().runFrame).toContain("could not be read");
      expect(sent().runFrame).not.toContain("- Waiting on: nothing");
      expect(out.entries.at(-1)?.text).toBe("Here is what I found.");
    }
  });

  // The windows under another card keep that card, whether the publish step waits or could not be read.
  const bothReadings = async (surface: "schedule" | "armed-trigger" | "review", check: () => void) => {
    for (const [reading, words] of [
      [async () => ({ allowAgain: false, mayDecide: true }), "- Waiting on: publish card."],
      [async () => { throw new Error("db down"); }, "could not be read"],
    ] as const) {
      lastTurnArgs = null;
      readPublishStepWait.mockImplementation(reading);
      await mod.runWindowTurn({
        runId: "run-1",
        surface,
        prompt: "change it as I said",
        ...(surface === "review" ? { boundCard: { candidateRefs: ["gate-ref"], focusedRef: "gate-ref" } } : {}),
      });
      expect(sent().runFrame).toContain(words);
      expect(sent().boundCard?.screenRunIds).toBeUndefined();
      expect(sent().boundCard?.candidateRefs).toHaveLength(1);
      check();
    }
  };

  it("the SCHEDULE screen keeps its own form", async () => {
    await bothReadings("schedule", () =>
      expect(decodeScheduleFormRef(sent().boundCard!.candidateRefs[0]!)).toEqual({ runId: "run-1" }));
  });

  it("the ARMED-trigger tab keeps its own card", async () => {
    await bothReadings("armed-trigger", () =>
      expect(decodeScheduleRunRef(sent().boundCard!.candidateRefs[0]!)).toEqual({ runId: "run-1" }));
  });

  it("the REVIEW page keeps the card it names", async () => {
    await bothReadings("review", () => expect(sent().boundCard!.candidateRefs).toEqual(["gate-ref"]));
  });
});

describe("the files travel with the message, and the screen learns what the turn did", () => {
  it("records the attached files on the person's own row and on no other", async () => {
    await mod.runWindowTurn({
      runId: "run-1",
      surface: "run-page",
      prompt: "use the brief I attached",
      attachments: [{ artifactId: "a1" }],
    });
    expect(appended[0]?.role).toBe("user");
    expect(appended[0]?.attachments).toEqual([{ artifactId: "a1" }]);
    expect(appended[1]?.attachments).toBeNull();
  });

  const file = (artifactId: string) => ({
    artifactId,
    representationRevisionId: `${artifactId}-r1`,
    digest: `sha-${artifactId}`,
    mime: "application/pdf",
    originKind: "upload",
    title: `${artifactId}.pdf`,
    filename: `${artifactId}.pdf`,
  });
  const messagesSent = () => (lastTurnArgs as { messages: Array<Record<string, unknown>> }).messages;
  const ask = (prompt: string, attachments?: unknown) =>
    mod.runWindowTurn({
      runId: "run-1",
      surface: "run-page",
      prompt,
      ...(attachments ? { attachments: attachments as Record<string, unknown>[] } : {}),
    });
  const askingAs = (userId: string) => {
    session = { user: { id: userId, role: "user" }, session: { activeOrganizationId: "org-1" } };
  };
  /** A message as the assistant gets it with all of its files. */
  const withFiles = (content: string, ...ids: string[]) => ({ role: "user", content, attachments: ids.map(file) });
  /** A message as the assistant gets it when a file of it is left out. */
  const leftOut = (content: string, ...ids: string[]) => ({
    role: "user",
    content: `${content}\n\n${mod.RUN_WINDOW_FILE_NOT_OPEN_NOTE}`,
    ...(ids.length > 0 ? { attachments: ids.map(file) } : {}),
  });

  it("gives the assistant the files of the message (cinatra#7570)", async () => {
    await ask("what does the brief say?", [{ ...file("file-personal"), size: 12 }, file("file-team")]);
    expect(messagesSent()).toEqual([withFiles("what does the brief say?", "file-personal", "file-team")]);
  });

  it("gives them again with the next question, on the message they belong to", async () => {
    await ask("here is the brief", [file("file-personal")]);
    await ask("and what is its second point?");
    expect(messagesSent()).toEqual([
      withFiles("here is the brief", "file-personal"),
      { role: "assistant", content: "Here is what I found." },
      { role: "user", content: "and what is its second point?" },
    ]);
  });

  it("leaves out a file the person who asks may not see, and names it to nobody", async () => {
    await ask("compare the two", [file("file-other"), file("file-personal")]);
    expect(messagesSent()).toEqual([leftOut("compare the two", "file-personal")]);
    expect(JSON.stringify(messagesSent())).not.toContain("file-other");
    // The stored message is what the person wrote.
    expect(appended[0]?.text).toBe("compare the two");
  });

  it.each([
    ["personal", "file-personal", false],
    ["team", "file-team", false],
    ["project", "file-project", false],
    ["organization", "file-organization", true],
    ["workspace", "file-workspace", true],
  ])("checks a %s file for whoever asks, at each question", async (_scope, id, openToSecond) => {
    standings["u-second"] = { teamIds: [], projectIds: [] };
    await ask("here is a file", [file(id)]);
    expect(messagesSent()[0]).toEqual(withFiles("here is a file", id));
    askingAs("u-second");
    await ask("what does it say?");
    expect(messagesSent()[0]).toEqual(openToSecond ? withFiles("here is a file", id) : leftOut("here is a file"));
    askingAs("u-owner");
    await ask("and again?");
    expect(messagesSent()[0]).toEqual(withFiles("here is a file", id));
  });

  it.each([
    ["organization", "file-elsewhere"],
    ["team", "file-team"],
    ["project", "file-project"],
  ])("leaves out an unreadable %s file from its first question on", async (_scope, id) => {
    standings["u-owner"] = { teamIds: [], projectIds: [] };
    await ask("read this", [file(id)]);
    expect(messagesSent()).toEqual([leftOut("read this")]);
    expect(JSON.stringify(messagesSent())).not.toContain(id);
  });

  it("closes a file on the next question to a person who has lost the right since", async () => {
    await ask("here is the team's brief", [file("file-team")]);
    standings["u-owner"] = { teamIds: [], projectIds: [] };
    await ask("and what is its second point?");
    expect(messagesSent()[0]).toEqual(leftOut("here is the team's brief"));
  });

  it("hands nobody a file that its writer could not read when writing", async () => {
    standings["u-second"] = { teamIds: [], projectIds: [] };
    askingAs("u-second");
    await ask("sum up the attached file", [file("file-team")]);
    // The one who asks now may read the file; the message still does not open it.
    askingAs("u-owner");
    await ask("what was asked for?");
    expect(messagesSent()[0]).toEqual(leftOut("sum up the attached file"));
    expect(JSON.stringify(messagesSent())).not.toContain("file-team");
  });

  it("keeps a file in the conversation when its writer has left", async () => {
    askingAs("u-second");
    await ask("here is the team's brief", [file("file-team")]);
    standings["u-second"] = null;
    askingAs("u-owner");
    await ask("and what is its second point?");
    expect(messagesSent()[0]).toEqual(withFiles("here is the team's brief", "file-team"));
  });

  it("opens no file of a message that does not say what its writer could read", async () => {
    stored.push({
      id: "m-unsaid",
      runId: "run-1",
      sequence: 1,
      role: "user",
      surface: "run-page",
      text: "an older message",
      replyToSequence: null,
      createdAt: new Date(),
      attachments: [file("file-organization")],
    });
    await ask("what was in it?");
    expect(messagesSent()[0]).toEqual(leftOut("an older message"));
  });

  it("gives at most 20 files of one message", async () => {
    await ask("read all", Array.from({ length: 21 }, () => file("file-organization")));
    expect(messagesSent()).toEqual([leftOut("read all", ...Array.from({ length: 20 }, () => "file-organization"))]);
  });

  const answerOf = (out: Awaited<ReturnType<typeof mod.runWindowTurn>>) => out.entries.at(-1)?.text;

  it("answers without a file whose check fails", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const out = await ask("read these", [file("file-broken"), file("file-personal")]);
      expect(answerOf(out)).toBe("Here is what I found.");
      expect(messagesSent()).toEqual([leftOut("read these", "file-personal")]);
    } finally {
      quiet.mockRestore();
    }
  });

  it("answers without a file whose reference is incomplete", async () => {
    const out = await ask("read this", [{ artifactId: "file-personal" }]);
    expect(answerOf(out)).toBe("Here is what I found.");
    expect(messagesSent()).toEqual([leftOut("read this")]);
  });

  it("answers when an entry is no reference at all, or the list is none", async () => {
    const out = await ask("read these", [null, "brief.pdf", 5, [], file("file-personal")]);
    expect(answerOf(out)).toBe("Here is what I found.");
    expect(messagesSent()).toEqual([leftOut("read these", "file-personal")]);
    // Not a list: there is no file, and nothing to say about one.
    const next = await ask("and this", { length: 1 });
    expect(answerOf(next)).toBe("Here is what I found.");
    expect(messagesSent().at(-1)).toEqual({ role: "user", content: "and this" });
  });

  it("reports a PRESS the turn actually made, read off the platform's own result", async () => {
    turnBehaviour = (send) => {
      send("tool_result", {
        name: "lifecycle_bound_card_decide",
        result: JSON.stringify({ ok: true, outcome: { kind: "changes-requested" } }),
      });
      send("text", { content: "Changes requested." });
    };
    const out = await mod.runWindowTurn({
      runId: "run-1",
      surface: "review",
      prompt: "tighten the opening paragraph",
    });
    expect(out.acted).toBe(true);
  });

  it("a review turn whose lent action answered stores the platform's sentence, never the record", async () => {
    const SENTENCE =
      "Changes requested. The reviewed work has been turned back for repair — a repair is now in flight.";
    turnBehaviour = (send) => {
      send("tool_result", {
        name: "lifecycle_bound_card_decide",
        result: JSON.stringify({
          ok: true,
          outcome: { kind: "changes-requested", status: "requested", idempotent: false },
          message: SENTENCE,
        }),
      });
      send("text", {
        content:
          '{"ok": true, "outcome": {"kind": "changes-requested", "status": "requested", "idempotent": false}}',
      });
    };
    const out = await mod.runWindowTurn({
      runId: "run-1",
      surface: "review",
      prompt: "Please tighten the opening paragraph.",
    });
    expect(appended.at(-1)?.text).toBe(SENTENCE);
    expect(out.entries.at(-1)?.text).toBe(SENTENCE);
    expect(SENTENCE).not.toMatch(/[{}]|"ok"/);
    expect(out.acted).toBe(true);
  });

  it("a refusal on the review window answers in the platform's own sentence", async () => {
    const SENTENCE = "This review is no longer open, so the comment was not added.";
    turnBehaviour = (send) => {
      send("tool_result", {
        name: "lifecycle_bound_card_decide",
        result: JSON.stringify({
          ok: false,
          outcome: { kind: "blocked", reason: "no-longer-pending" },
          message: SENTENCE,
        }),
      });
      send("text", { content: "I tried, but here is the raw result." });
    };
    const out = await mod.runWindowTurn({
      runId: "run-1",
      surface: "review",
      prompt: "Please tighten the opening paragraph.",
    });
    expect(appended.at(-1)?.text).toBe(SENTENCE);
    expect(out.entries.at(-1)?.text).toBe(SENTENCE);
    expect(out.acted).toBe(false);
  });

  it("only the review window takes the platform's sentence: every other road answers as before", async () => {
    const turns: Array<{
      surface: Parameters<typeof mod.runWindowTurn>[0]["surface"];
      tool: string;
      result: Record<string, unknown> | null;
      text: string;
    }> = [
      {
        surface: "run-page",
        tool: "lifecycle_bound_screen_fill",
        result: { ok: true, placed: ["subject"], message: "I have placed the subject." },
        text: "I put a subject in for you.",
      },
      {
        surface: "armed-trigger",
        tool: "lifecycle_bound_card_decide",
        result: { ok: true, outcome: { kind: "saved", rows: null } },
        text: "Saved the new time.",
      },
      {
        surface: "run-page",
        tool: "lifecycle_bound_card_decide",
        result: { ok: false, outcome: { kind: "nothing-placed" }, message: "Nothing has been filled in yet." },
        text: "Nothing was sent yet.",
      },
      { surface: "review", tool: "", result: null, text: "It is a draft about upgrades." },
    ];
    for (const t of turns) {
      turnBehaviour = (send) => {
        if (t.result) send("tool_result", { name: t.tool, result: JSON.stringify(t.result) });
        send("text", { content: t.text });
      };
      await mod.runWindowTurn({ runId: "run-1", surface: t.surface, prompt: "go" });
      expect(appended.at(-1)?.text).toBe(t.text);
    }
  });

  it("reports NO press for a turn that only answered, or whose press did nothing", async () => {
    turnBehaviour = (send) => send("text", { content: "It is waiting for a subject." });
    expect((await mod.runWindowTurn({ runId: "run-1", surface: "review", prompt: "what is this?" })).acted)
      .toBe(false);
    turnBehaviour = (send) => {
      send("tool_result", {
        name: "lifecycle_bound_card_decide",
        result: JSON.stringify({ ok: false, message: "not allowed" }),
      });
    };
    expect((await mod.runWindowTurn({ runId: "run-1", surface: "review", prompt: "file it" })).acted)
      .toBe(false);
  });

  it("a FILL is not a press: the screen fills, and nothing settles", async () => {
    turnBehaviour = (send) => {
      send("tool_result", {
        name: "lifecycle_bound_screen_fill",
        result: JSON.stringify({ ok: true, placed: ["subject"] }),
      });
      send("text", { content: "I put a subject in for you." });
    };
    const out = await mod.runWindowTurn({
      runId: "run-1",
      surface: "run-page",
      prompt: "give it a subject",
    });
    expect(out.acted).toBe(false);
  });
});

describe("what the window reads a press off", () => {
  it("the platform's own relayed result, never the assistant's sentence", () => {
    // "Where your sentence and the card disagree, the card is right", so the
    // sentence is not the evidence. Defensive by construction: the result
    // arrives as transport text and may be truncated, absent or something else.
    expect(mod.didPress(JSON.stringify({ ok: true }))).toBe(true);
    expect(mod.didPress(JSON.stringify({ ok: false }))).toBe(false);
    expect(mod.didPress('{"ok": true')).toBe(false);
    expect(mod.didPress("not json at all")).toBe(false);
    expect(mod.didPress(undefined)).toBe(false);
    expect(mod.didPress("")).toBe(false);
  });
});
