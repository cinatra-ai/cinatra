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
  resolveDispatchPlan,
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
    cardWaits?: boolean;
  } = {},
) {
  return decideMessageRouting({
    classified: await classifyMentions(text, registry),
    deliveryFor: (ref) => over.delivery?.[ref.assistantUserId],
    cinatraHostId: HOST.assistantUserId,
    broadcastContext: over.broadcastContext,
    ownAssistant: over.ownAssistant === undefined ? own : over.ownAssistant,
    cardWaits: over.cardWaits,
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
  it("is answered by the assistant of the chat as if it had been named, but names nobody for the answers without an author", async () => {
    // red-first-expect: expected undefined to be 'id-own'
    const r = await route("what is new?");
    expect(r.hostRuntimeMention?.assistantUserId).toBe("id-own");
    expect(r).toEqual({ ...(await route("@acme what is new?")), activeHandle: undefined, nobodyNamed: true });
    // The request says a name only when the message did: a pause that comes meanwhile stops this one.
    expect(turnSelector(r)).toBeUndefined();
    expect(turnSelector(await route("@acme what is new?"))).toBe("acme");
    expect(resolveDispatchPlan(r, r.activeHandle)).toMatchObject({ kind: "stream", authorUserId: "id-own" });
  });

  it("is answered by it too when the message names only an agent, or nobody known", async () => {
    for (const text of ["use @acme/report-agent for this", "ask @nobody-here"]) {
      const r = await route(text);
      expect(r.hostRuntimeMention?.assistantUserId, text).toBe("id-own");
      expect(r.shouldCallLlm, text).toBe(true);
    }
  });

  it("has Cinatra answer where the chat has no assistant of its own", async () => {
    const r = await route("what is new?", { ownAssistant: null });
    expect(r).toEqual({ shouldCallLlm: true, hostAssistantUserId: "id-host" });
    expect(turnSelector(r)).toBeUndefined();
  });

  it("names and tells nobody when this person may not use the chat, so the server refuses the turn", async () => {
    for (const text of ["what is new?", "@acme hi", "@helper hi", "@cinatra hi"]) {
      const r = await route(text, { ownAssistant: { kind: "nobody" }, delivery: { "id-second": "webhook" }, broadcastContext: participants(["id-second"]) });
      expect(r, text).toEqual({ shouldCallLlm: true });
      expect(turnSelector(r), text).toBeUndefined();
      expect(resolveDispatchPlan(r, undefined), text).toMatchObject({ kind: "stream", authorUserId: undefined });
    }
  });
});

describe("a name counts for its own message", () => {
  it("the second assistant answers its message, the next one goes back to the chat's own", async () => {
    const named = await route("@helper look at this");
    expect(turnSelector(named)).toBe("helper");
    const next = await route("and now?");
    expect(next.hostRuntimeMention?.assistantUserId).toBe("id-own");
    expect(turnSelector(next)).toBeUndefined();
  });

  it("Cinatra answers when it is named, and the request says so", async () => {
    const named = await route("@cinatra look at this");
    expect(named.hostAssistantUserId).toBe("id-host");
    expect(turnSelector(named)).toBe("cinatra");
    expect(turnSelector(await route("and now?"))).toBeUndefined();
  });

  // Others can have joined and Cinatra can be paused since the page read the chat: the
  // request says what the person wrote, whatever the page knows.
  it.each([
    ["knows of nobody else", undefined],
    ["knows that others take part and that Cinatra is paused", participants(["id-second"], ["cinatra"])],
  ])("the request names Cinatra in its own chat when the message does, and the page %s", async (_what, broadcastContext) => {
    // red-first-expect: is not a function
    const r = await route("@cinatra hi", { ownAssistant: null, broadcastContext });
    expect(turnSelector(r)).toBe("cinatra");
    expect(r.shouldCallLlm).toBe(true);
    expect(turnSelector(await route("hi", { ownAssistant: null }))).toBeUndefined();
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

  it("the message carries all of them, and only the outside ones are waited for", async () => {
    const message: UiMessage = { id: "u1", role: "user", content: "what is new?" };
    const r = await route("what is new?", { broadcastContext: participants(["id-own", "id-second"]) });
    const [sent] = attachRoutingMentionsToMessage([message], "u1", r);
    expect(sent.mentions?.map((m) => m.assistantUserId)).toEqual(["id-second", "id-own"]);
    expect(sent.mentionState).toEqual({ "id-second": "pending" });
  });
});

describe("the chat of an assistant that answers through an outside service", () => {
  const outside = { "id-own": "webhook" as const, "id-second": "webhook" as const };

  it.each(["what is new?", "@acme what is new?", "@helper hi", "@cinatra hi", "@acme and @cinatra hi", "use @acme/report-agent"])(
    "is routed like a chat of Cinatra: %s", async (text) => {
      for (const broadcastContext of [
        undefined, participants([]), participants(["id-own", "id-second"]), participants(["id-second"], ["id-own"]), participants(["id-own"], ["id-host"]),
      ]) {
        const ofCinatra = await route(text, { ownAssistant: null, delivery: outside, broadcastContext });
        expect(await route(text, { delivery: outside, broadcastContext })).toStrictEqual(ofCinatra);
      }
    },
  );
});

it.each(["what is new?", "@acme what is new?", "@helper hi", "@cinatra hi", "use @acme/report-agent"])(
  "while a card waits, a message is routed like in a chat of Cinatra: %s", async (text) => {
    for (const broadcastContext of [undefined, participants(["id-own", "id-second"]), participants([], ["id-own"])]) {
      expect(await route(text, { cardWaits: true, broadcastContext })).toStrictEqual(await route(text, { ownAssistant: null, broadcastContext }));
    }
    expect(await route(text, { cardWaits: true, ownAssistant: { kind: "nobody" } })).toEqual({ shouldCallLlm: true });
  },
);
