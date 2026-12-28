// An edited message follows the rule of a sent one (cinatra#7877), in the
// default layout as well: the named assistant, else the one of the chat.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../ag-ui-chat-client", () => ({
  saveChatThreadInOrder: vi.fn(async () => {}),
  generateId: () => "edited-1",
  deriveThreadTitle: (s: string) => s,
}));
const resolveMessageRouting = vi.fn();
vi.mock("../actions", () => ({
  resolveMessageRouting: (...a: unknown[]) => resolveMessageRouting(...a),
}));

import { editAndResend, type EditAndResendDeps } from "../message-edit-flow";
import type { MessageRoutingResult } from "../chat-routing";
import type { UiMessage as Message } from "../types";

const CONTAINER = { assistantPackage: "@acme/own-assistant", instanceId: null };
const mention = (handle: string) => ({ handle, assistantUserId: `id-${handle}`, offset: 0, length: 0 });
const hostRuntime = (handle: string): MessageRoutingResult => ({
  shouldCallLlm: true,
  activeHandle: handle,
  chatEndpoint: "/api/assistants/chat",
  hostRuntimeMention: mention(handle),
});

async function edit(text: string, over: Partial<EditAndResendDeps> = {}) {
  let transcript = [
    { id: "u1", role: "user", content: "first" },
    { id: "a1", role: "assistant", content: "answer" },
  ] as Message[];
  const streamResponse = vi.fn(async () => {});
  const waitForExternalReply = vi.fn();
  const endExternalWait = vi.fn();
  const tagAssistants = vi.fn();
  await editAndResend(
    {
      messages: transcript,
      currentMessages: () => transcript,
      setMessages: (next: unknown) => {
        transcript = typeof next === "function" ? (next as (m: Message[]) => Message[])(transcript) : (next as Message[]);
      },
      isSlackMode: false,
      hasActiveStream: false,
      removableTurnIds: () => [],
      removableRunIds: () => [],
      condemnedTurnIds: () => [],
      settleRemovableRunIds: async () => {},
      activeThreadId: "th1",
      currentThreadId: () => "th1",
      loadedThreadCreatedAt: () => null,
      threads: [],
      setActiveAssistantHandle: () => {},
      taggedAssistantUserIds: [],
      pausedParticipants: [],
      assistantHandleMap: new Map(),
      streamResponse,
      chatTurnContainer: () => CONTAINER,
      tagAssistants,
      waitForExternalReply,
      endExternalWait,
      isTakenBack: () => false,
      ...over,
    } as EditAndResendDeps,
    "u1",
    text,
  );
  return { streamResponse, waitForExternalReply, endExternalWait, tagAssistants, transcript };
}

beforeEach(() => {
  resolveMessageRouting.mockReset();
});

describe.each([false, true])("an edited message (Slack layout: %s)", (isSlackMode) => {
  it("without a name goes to the assistant of the chat", async () => {
    // red-first-expect: expected undefined to deeply equal
    resolveMessageRouting.mockResolvedValue(hostRuntime("acme"));
    const { streamResponse, transcript } = await edit("again", { isSlackMode });
    expect(resolveMessageRouting.mock.calls[0]?.[4]).toEqual(CONTAINER);
    expect(streamResponse).toHaveBeenCalledWith(
      expect.anything(), "acme", "/api/assistants/chat", "id-acme", "acme", "edited-1",
    );
    expect(transcript.at(-1)?.mentions?.map((m) => m.handle)).toEqual(["acme"]);
  });

  it("with a name goes to the assistant it names", async () => {
    resolveMessageRouting.mockResolvedValue(hostRuntime("helper"));
    const { streamResponse } = await edit("@helper again", { isSlackMode });
    expect(resolveMessageRouting.mock.calls[0]?.[0]).toBe("@helper again");
    expect(streamResponse).toHaveBeenCalledWith(
      expect.anything(), "helper", "/api/assistants/chat", "id-helper", "helper", "edited-1",
    );
  });

  it("names Cinatra in the request when the message named it", async () => {
    resolveMessageRouting.mockResolvedValue({
      shouldCallLlm: true, activeHandle: "cinatra", hostAssistantUserId: "id-host", hostSelector: "cinatra",
    });
    const { streamResponse } = await edit("@cinatra again", { isSlackMode });
    expect(streamResponse).toHaveBeenCalledWith(
      expect.anything(), "cinatra", "/api/assistants/chat", "id-host", "cinatra", "edited-1",
    );
  });

  it("waits for an assistant that answers through an outside service, as a sent message does", async () => {
    resolveMessageRouting.mockResolvedValue({
      shouldCallLlm: false, activeHandle: "acme", externalMentions: [mention("acme")],
    });
    const { streamResponse, waitForExternalReply, tagAssistants, transcript } = await edit("again", { isSlackMode });
    expect(streamResponse).not.toHaveBeenCalled();
    expect(waitForExternalReply).toHaveBeenCalledWith("acme", expect.anything(), "edited-1");
    expect(tagAssistants).toHaveBeenCalledWith(["id-acme"]);
    expect(transcript.at(-1)?.mentionState).toEqual({ "id-acme": "pending" });
  });

  it("gets no answer while the assistant of the chat is paused", async () => {
    resolveMessageRouting.mockResolvedValue({ shouldCallLlm: false, isBroadcast: true });
    const { streamResponse, waitForExternalReply } = await edit("again", { isSlackMode });
    expect(streamResponse).not.toHaveBeenCalled();
    expect(waitForExternalReply).not.toHaveBeenCalled();
  });

  it("ends the wait that belongs to a message it takes back", async () => {
    // red-first-expect: to be called 1 times
    resolveMessageRouting.mockResolvedValue({ shouldCallLlm: false, isBroadcast: true });
    const { endExternalWait } = await edit("again", { isSlackMode });
    expect(endExternalWait).toHaveBeenCalledTimes(1);
    expect([...endExternalWait.mock.calls[0]![0]]).toEqual(["u1", "a1"]);
  });

  it("gets no answer and says so when the question fails while somebody is paused", async () => {
    // red-first-expect: expected "vi.fn()" to not be called at all
    resolveMessageRouting.mockRejectedValue(new Error("offline"));
    const { streamResponse, transcript } = await edit("again", { isSlackMode, pausedParticipants: ["id-acme"] });
    expect(streamResponse).not.toHaveBeenCalled();
    expect(transcript.at(-1)?.error).toBe("Nobody answered, because it could not be checked who answers. Try again.");
  });

  it.each([["routing answers", hostRuntime("acme")], ["routing fails", null]])(
    "gets no answer when a later edit took it back before %s", async (_name, answer) => {
      // red-first-expect: expected "vi.fn()" to not be called at all
      if (answer) resolveMessageRouting.mockResolvedValue(answer);
      else resolveMessageRouting.mockRejectedValue(new Error("offline"));
      const { streamResponse, transcript } = await edit("again", { isSlackMode, isTakenBack: (id) => id === "edited-1" });
      expect(streamResponse).not.toHaveBeenCalled();
      expect(transcript.map((m) => m.id)).toEqual(["edited-1"]);
    });

  it("leaves the choice to the server when the question who answers fails", async () => {
    resolveMessageRouting.mockRejectedValue(new Error("offline"));
    const { streamResponse } = await edit("again", { isSlackMode });
    expect(streamResponse).toHaveBeenCalledWith(
      expect.anything(), undefined, undefined, undefined, undefined, "edited-1",
    );
  });
});
