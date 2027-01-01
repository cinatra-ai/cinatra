// Who answers in a chat that belongs to another assistant than Cinatra (cinatra#7877):
// a message without a name goes to that assistant, a name counts for its message only.
import { describe, expect, it } from "vitest";
import * as chatRouting from "../chat-routing";
import { classifyMentions, type AudienceScopedAssistantResolver } from "../classify-mentions";
import { decideMessageRouting, type ChatOwnAssistant, type RoutingBroadcastContext } from "../route-decision";

const HOST = { assistantUserId: "id-host", handle: "cinatra-2", packageName: "@cinatra-ai/cinatra-assistant" };
const OWN = { assistantUserId: "id-own", handle: "acme", packageName: "@acme/own-assistant" };
const HELPER = { assistantUserId: "id-helper", handle: "helper", packageName: "@acme/helper-assistant" };
const OUTSIDE = { assistantUserId: "id-outside", handle: "outside", packageName: "@acme/outside-assistant" };
const ALL = [HOST, OWN, HELPER, OUTSIDE];
const resolver: AudienceScopedAssistantResolver = {
  byPackageRef: async (ref) => ALL.find((a) => a.packageName === ref) ?? null,
  byHandle: async (handle) => (handle === "cinatra" ? HOST : (ALL.find((a) => a.handle === handle) ?? null)),
};

async function route(text: string, ownAssistant: ChatOwnAssistant | null = { kind: "assistant", ...OWN }, broadcastContext?: RoutingBroadcastContext) {
  return decideMessageRouting({
    classified: await classifyMentions(text, resolver),
    deliveryFor: (ref) => (ref.assistantUserId === OUTSIDE.assistantUserId ? "webhook" : "host-runtime"),
    cinatraHostId: HOST.assistantUserId,
    broadcastContext,
    ownAssistant,
  });
}
const participants = (tagged: string[], paused: string[] = []): RoutingBroadcastContext => ({
  taggedAssistantUserIds: tagged,
  pausedParticipants: paused,
  handleMap: Object.fromEntries(ALL.map((a) => [a.assistantUserId, a.handle])),
});
/** Everybody who answers a message. */
const whoAnswers = (r: chatRouting.MessageRoutingResult) =>
  [r.hostRuntimeMention?.assistantUserId, r.hostAssistantUserId, ...(r.externalMentions ?? []).map((m) => m.assistantUserId)].filter(Boolean);

describe("a message that names no assistant", () => {
  it.each(["what is new?", "use @acme/report-agent for this", "ask @nobody-here"])("goes to the assistant of the chat: %s", async (text) => {
    // red-first-expect: to deeply equal
    const r = await route(text);
    expect(whoAnswers(r)).toEqual(["id-own"]);
    expect(chatRouting.resolveDispatchPlan(r, undefined)).toEqual({ kind: "stream", endpoint: "/api/assistants/chat", authorUserId: "id-own" });
  });

  it("goes to Cinatra where the chat has no assistant of its own", async () => {
    // red-first-pin: goes to Cinatra where the chat has no assistant of its own
    expect(await route("what is new?", null)).toEqual({ shouldCallLlm: true, hostAssistantUserId: "id-host" });
  });

  it("names nobody, Cinatra neither, when the assistant is not available: the server refuses the turn", async () => {
    // red-first-expect: to deeply equal
    expect(await route("what is new?", { kind: "unavailable" })).toEqual({ shouldCallLlm: true });
  });

  it("asks no participant either when the assistant is not available", async () => {
    // red-first-expect: to deeply equal
    expect(await route("what is new?", { kind: "unavailable" }, participants(["id-outside"]))).toEqual({ shouldCallLlm: true });
  });
});

describe("a name counts for its own message", () => {
  it.each([["@helper", "helper"], ["@cinatra", "cinatra"]])("%s answers its message, the next turn names nobody: it is for the assistant of the chat", async (name, selector) => {
    // red-first-expect: to deeply equal
    const turns = [await route(`${name} look at this`), await route("and now?")];
    expect(turns.map((r) => chatRouting.turnSelector?.(r))).toEqual([selector, undefined]);
  });

  it("Cinatra is named in the request also where the chat has no assistant of its own yet: another request can give it one", async () => {
    // red-first-expect: to deeply equal
    const named = await route("@cinatra hi", null);
    expect([named.shouldCallLlm, chatRouting.turnSelector?.(named)]).toEqual([true, "cinatra"]);
  });
});

describe("several take part in the chat", () => {
  it("each answers once, the assistant of the chat too when it is a participant, and Cinatra does not", async () => {
    // red-first-expect: to deeply equal
    expect(whoAnswers(await route("what is new?", undefined, participants(["id-own", "id-outside"])))).toEqual(["id-own", "id-outside"]);
  });

  it("a paused assistant of the chat does not answer, nor does Cinatra; the others do", async () => {
    // red-first-expect: to deeply equal
    const r = await route("what is new?", undefined, participants(["id-own", "id-outside"], ["id-own"]));
    expect([r.shouldCallLlm, whoAnswers(r)]).toEqual([false, ["id-outside"]]);
  });

  it("a paused participant does not answer", async () => {
    // red-first-expect: to deeply equal
    expect(whoAnswers(await route("what is new?", undefined, participants(["id-outside"], ["id-outside"])))).toEqual(["id-own"]);
  });

  it("nobody answers when the assistant of the chat is paused and alone", async () => {
    // red-first-expect: to deeply equal
    const r = await route("what is new?", undefined, participants([], ["id-own"]));
    expect(chatRouting.resolveDispatchPlan(r, undefined)).toEqual({ kind: "none" });
  });
});

it("an answer has the name of the assistant that gave it, also where no message names it", () => {
  // red-first-expect: to deeply equal
  const map = chatRouting.buildAssistantHandleMap?.(
    [{ id: "u1", role: "user", content: "@old hi", mentions: [{ handle: "old", assistantUserId: "id-old", offset: 0, length: 4 }] }],
    [
      { id: "id-host", handle: "cinatra-2", type: "assistant", name: "cinatra" },
      { id: "id-own", handle: "acme", type: "assistant", name: "Acme" },
      { id: "id-person", handle: "grace", type: "user", name: "Grace" },
    ],
  );
  expect([...(map ?? [])]).toEqual([["id-host", "cinatra"], ["id-own", "acme"], ["id-old", "old"]]);
});
