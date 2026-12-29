// Which assistant a conversation belongs to (cinatra#7877): the stored
// conversation says it, the request only while nothing is stored.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { DEFAULT_ASSISTANT_PACKAGE } from "@cinatra-ai/chat/chat-path-codec";
import type { AssistantThread } from "@/lib/assistant-thread-store";

const STORED = "@acme/stored-assistant";
const ASSERTED = "@acme/asserted-assistant";
const actor = { userId: "user-1", orgId: "org-1", isAdmin: false };

function thread(over: Partial<AssistantThread> = {}): AssistantThread {
  return {
    id: "th-1",
    ownerUserId: "user-1",
    orgId: "org-1",
    teamId: null,
    assistantPackage: null,
    instanceId: null,
    ...over,
  } as AssistantThread;
}

describe("the assistant a conversation belongs to", () => {
  let ownAssistantPackageOfChat: typeof import("../chat-thread-access").ownAssistantPackageOfChat;
  beforeEach(async () => {
    // red-first-expect: ownAssistantPackageOfChat is not a function
    ({ ownAssistantPackageOfChat } = await import("../chat-thread-access"));
  });

  it("is the stored one, whatever the request names", () => {
    expect(
      ownAssistantPackageOfChat({ thread: thread({ assistantPackage: STORED }), assertedPackage: ASSERTED, actor }),
    ).toBe(STORED);
  });

  it("stays Cinatra in a stored chat of Cinatra, whatever the request names", () => {
    expect(
      ownAssistantPackageOfChat({
        thread: thread({ assistantPackage: DEFAULT_ASSISTANT_PACKAGE }),
        assertedPackage: ASSERTED,
        actor,
      }),
    ).toBeNull();
  });

  it("is the one the request names while the conversation is not stored, or stored without one", () => {
    expect(ownAssistantPackageOfChat({ thread: null, assertedPackage: ASSERTED, actor })).toBe(ASSERTED);
    expect(ownAssistantPackageOfChat({ thread: thread(), assertedPackage: ASSERTED, actor })).toBe(ASSERTED);
  });

  it("is Cinatra when nothing is stored and the request names nobody or Cinatra", () => {
    expect(ownAssistantPackageOfChat({ thread: null, assertedPackage: null, actor })).toBeNull();
    expect(
      ownAssistantPackageOfChat({ thread: null, assertedPackage: DEFAULT_ASSISTANT_PACKAGE, actor }),
    ).toBeNull();
  });

  it("is not taken from the request for a conversation the turn does not bind", () => {
    expect(
      ownAssistantPackageOfChat({ thread: thread({ teamId: "team-1" }), assertedPackage: ASSERTED, actor }),
    ).toBeNull();
  });

  it("is Cinatra in the chat of a team, for its members and for an admin, also when it is stored with another one", () => {
    const team = thread({ ownerUserId: null, teamId: "team-1", assistantPackage: STORED });
    for (const isAdmin of [false, true]) {
      expect(ownAssistantPackageOfChat({ thread: team, assertedPackage: ASSERTED, actor: { ...actor, isAdmin } })).toBeNull();
    }
  });

  it("is not told to a person who does not own the conversation", () => {
    const foreign = thread({ ownerUserId: "user-2", assistantPackage: STORED });
    expect(ownAssistantPackageOfChat({ thread: foreign, assertedPackage: null, actor })).toBeNull();
    expect(
      ownAssistantPackageOfChat({ thread: foreign, assertedPackage: null, actor: { ...actor, isAdmin: true } }),
    ).toBe(STORED);
  });
});
