// Who answers in a chat that belongs to another assistant than Cinatra
// (cinatra#7877): a message without a name goes to that assistant, a name counts
// for its own message only.
import { describe, expect, it } from "vitest";
import {
  decideMessageRouting,
  type ChatOwnAssistant,
  type RoutingBroadcastContext,
} from "../route-decision";
import { classifyMentions, type AudienceScopedAssistantResolver } from "../classify-mentions";
import {
  attachRoutingMentionsToMessage,
  isWaitOver, resolveDispatchPlan,
  turnSelector,
} from "../chat-routing";
import type { AssistantDeliveryKind } from "../dispatch-planner";
import type { UiMessage } from "../types";

const HOST = { assistantUserId: "id-host", handle: "cinatra-2", packageName: "@cinatra-ai/cinatra-assistant" };
const OWN = { assistantUserId: "id-own", handle: "acme", packageName: "@acme/own-assistant" };
const SECOND = { assistantUserId: "id-second", handle: "helper", packageName: "@acme/helper-assistant" };
const own: ChatOwnAssistant = { kind: "assistant", ...OWN };

const registry: AudienceScopedAssistantResolver = {
  async byPackageRef(ref) {
    return [HOST, OWN, SECOND].find((a) => a.packageName === ref) ?? null;
  },
  async byHandle(handle) {
    if (handle === "cinatra") return HOST;
    return [HOST, OWN, SECOND].find((a) => a.handle === handle) ?? null;
  },
};

async function route(
  text: string,
  over: {
    ownAssistant?: ChatOwnAssistant | null;
    broadcastContext?: RoutingBroadcastContext;
    delivery?: Record<string, AssistantDeliveryKind>;
  } = {},
) {
  return decideMessageRouting({
    classified: await classifyMentions(text, registry),
    deliveryFor: (ref) => over.delivery?.[ref.assistantUserId],
    cinatraHostId: HOST.assistantUserId,
    broadcastContext: over.broadcastContext,
    ownAssistant: over.ownAssistant === undefined ? own : over.ownAssistant,
  });
}

const participants = (
  tagged: string[],
  paused: string[] = [],
): RoutingBroadcastContext => ({
  taggedAssistantUserIds: tagged,
  pausedParticipants: paused,
  handleMap: { [OWN.assistantUserId]: OWN.handle, [SECOND.assistantUserId]: SECOND.handle },
});

describe("a message that names no assistant, in the chat of another assistant", () => {
  it("is answered by the assistant of the chat, exactly as if it had been named", async () => {
    // red-first-expect: expected undefined to be 'id-own'
    const r = await route("what is new?");
    expect(r.hostRuntimeMention?.assistantUserId).toBe("id-own");
    expect(r).toEqual(await route("@acme what is new?"));
    expect(turnSelector(r)).toBe("acme");
    expect(resolveDispatchPlan(r, r.activeHandle)).toMatchObject({ kind: "stream", authorUserId: "id-own" });
  });

  it("is answered by it too when the message names only an agent, or nobody known", async () => {
    for (const text of ["use @acme/report-agent for this", "ask @nobody-here"]) {
      const r = await route(text);
      expect(r.hostRuntimeMention?.assistantUserId, text).toBe("id-own");
      expect(r.shouldCallLlm, text).toBe(true);
    }
  });

  it("goes to an assistant that answers through an outside service as a pending message", async () => {
    const r = await route("what is new?", { delivery: { "id-own": "webhook" } });
    expect(r.externalMentions?.map((m) => m.assistantUserId)).toEqual(["id-own"]);
    expect(resolveDispatchPlan(r, r.activeHandle)).toEqual({ kind: "wait-external", handle: "acme", answerFrom: "id-own" });
  });

  it("has Cinatra answer where the chat has no assistant of its own", async () => {
    const r = await route("what is new?", { ownAssistant: null });
    expect(r).toEqual({ shouldCallLlm: true, hostAssistantUserId: "id-host" });
    expect(turnSelector(r)).toBeUndefined();
  });

  it("names nobody when the assistant is not available, so the server refuses the turn", async () => {
    const r = await route("what is new?", { ownAssistant: { kind: "unavailable" } });
    expect(r.hostAssistantUserId).toBeUndefined();
    expect(turnSelector(r)).toBeUndefined();
    expect(resolveDispatchPlan(r, undefined)).toMatchObject({ kind: "stream", authorUserId: undefined });
  });
});

describe("a name counts for its own message", () => {
  it("the second assistant answers its message, the next one goes back to the chat's own", async () => {
    const named = await route("@helper look at this");
    expect(turnSelector(named)).toBe("helper");
    expect(turnSelector(await route("and now?"))).toBe("acme");
  });

  it("Cinatra answers when it is named, and the request says so", async () => {
    const named = await route("@cinatra look at this");
    expect(named.hostAssistantUserId).toBe("id-host");
    expect(turnSelector(named)).toBe("cinatra");
    expect(turnSelector(await route("and now?"))).toBe("acme");
  });

  it("the request stays as it was when Cinatra is named in its own chat", async () => {
    expect(turnSelector(await route("@cinatra hi", { ownAssistant: null }))).toBeUndefined();
  });
});

describe("other assistants take part in the chat", () => {
  it("each answers once, and Cinatra does not", async () => {
    const r = await route("what is new?", { broadcastContext: participants(["id-own", "id-second"]) });
    expect(r.hostRuntimeMention?.assistantUserId).toBe("id-own");
    expect(r.externalMentions?.map((m) => m.assistantUserId)).toEqual(["id-second"]);
    expect(r.hostAssistantUserId).toBeUndefined();
  });

  it("a paused assistant of the chat does not answer, nor does Cinatra; the others do", async () => {
    const r = await route("what is new?", { broadcastContext: participants(["id-second"], ["id-own"]) });
    expect(r.shouldCallLlm).toBe(false);
    expect(r.hostRuntimeMention).toBeUndefined();
    expect(r.externalMentions?.map((m) => m.assistantUserId)).toEqual(["id-second"]);
    expect(resolveDispatchPlan(r, undefined)).toEqual({ kind: "none" });
  });

  it("nobody answers when the assistant of the chat is paused and alone", async () => {
    const r = await route("what is new?", { broadcastContext: participants([], ["id-own"]) });
    expect(resolveDispatchPlan(r, undefined)).toEqual({ kind: "none" });
    expect(r.externalMentions).toBeUndefined();
  });

  it("Cinatra may go on for an assistant that an outside service answers for, unless it is paused", async () => {
    const outside = { delivery: { "id-own": "webhook" as const } };
    expect((await route("", { ...outside, broadcastContext: participants([]) })).hostMayStepIn).toBe(true);
    for (const paused of ["cinatra", "id-host"]) {
      expect((await route("", { ...outside, broadcastContext: participants([], [paused]) })).hostMayStepIn, paused).toBe(false);
    }
    expect((await route("", { ...outside, broadcastContext: participants(["id-second"], ["id-own"]) })).hostMayStepIn).toBeUndefined();
  });

  it("an outside assistant of the chat is waited for also when others take part", async () => {
    const r = await route("what is new?", { delivery: { "id-own": "webhook", "id-second": "webhook" }, broadcastContext: participants(["id-own", "id-second"]) });
    expect(r.externalMentions?.map((m) => m.assistantUserId)).toEqual(["id-own", "id-second"]);
    expect(r.hostMayStepIn).toBe(true);
    expect(resolveDispatchPlan(r, r.activeHandle)).toEqual({ kind: "wait-external", handle: "acme", answerFrom: "id-own" });
  });

  it("the wait is over when that assistant answered below the message, whoever else did", () => {
    const by = (id: string, authorUserId: string): UiMessage => ({ id, role: "assistant", content: "x", authorUserId });
    const message: UiMessage = { id: "u1", role: "user", content: "what is new?" };
    const wait = { messageId: "u1", answerFrom: "id-own" };
    const own = by("a1", "id-own"), second = by("a2", "id-second");
    expect(isWaitOver([own, message], wait)).toBe(false);
    expect(isWaitOver([own, message, second], wait)).toBe(false);
    expect(isWaitOver([message, own], wait)).toBe(true);
    expect(isWaitOver([message, own, second], wait)).toBe(true);
    expect(isWaitOver([message, own, { ...message, id: "u2" }], wait)).toBe(true);
    // The page shows another conversation, or the message was edited away.
    expect(isWaitOver([second], wait)).toBe(true);
  });

  it("the wait for an assistant that a message names is over with the next answer", () => {
    const message: UiMessage = { id: "u1", role: "user", content: "@acme hi" };
    expect(isWaitOver([message], { messageId: "u1" })).toBe(false);
    expect(isWaitOver([message, { id: "a1", role: "assistant", content: "x" }], { messageId: "u1" })).toBe(true);
  });

  it("the message carries all of them, and only the outside ones are waited for", async () => {
    const message: UiMessage = { id: "u1", role: "user", content: "what is new?" };
    const r = await route("what is new?", { broadcastContext: participants(["id-own", "id-second"]) });
    const [sent] = attachRoutingMentionsToMessage([message], "u1", r);
    expect(sent.mentions?.map((m) => m.assistantUserId)).toEqual(["id-second", "id-own"]);
    expect(sent.mentionState).toEqual({ "id-second": "pending" });
  });
});
