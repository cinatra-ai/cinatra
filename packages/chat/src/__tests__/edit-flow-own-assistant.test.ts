// An edited message follows the rule of a sent one (cinatra#7877), in the
// default layout as well: the named assistant, else the one of the chat.
import { beforeEach, describe, expect, it, vi } from "vitest";

let edits = 0;
vi.mock("../ag-ui-chat-client", () => ({
  saveChatThreadInOrder: vi.fn(async () => {}),
  generateId: () => `edited-${(edits += 1)}`,
  deriveThreadTitle: (s: string) => s,
}));
const resolveMessageRouting = vi.fn();
vi.mock("../actions", () => ({
  resolveMessageRouting: (...a: unknown[]) => resolveMessageRouting(...a),
}));

import { editAndResend, type EditAndResendDeps } from "../message-edit-flow";
import type { MessageRoutingResult } from "../chat-routing";
import { decideMessageRouting, type RoutingBroadcastContext } from "../route-decision";
import type { UiMessage as Message } from "../types";

const CONTAINER = { assistantPackage: "@acme/own-assistant", instanceId: null };
const mention = (handle: string) => ({ handle, assistantUserId: `id-${handle}`, offset: 0, length: 0 });
const hostRuntime = (handle: string): MessageRoutingResult => ({
  shouldCallLlm: true,
  activeHandle: handle,
  chatEndpoint: "/api/assistants/chat",
  hostRuntimeMention: mention(handle),
});

async function edit(text: string, over: Partial<EditAndResendDeps> = {}, messageId = "u1") {
  let transcript = [
    { id: messageId, role: "user", content: "first" },
    { id: "a1", role: "assistant", content: "answer" },
  ] as Message[];
  const streamResponse = vi.fn(async () => {});
  const tagAssistants = vi.fn();
  const showWaitingFor = vi.fn();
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
      showWaitingFor,
      ...over,
    } as EditAndResendDeps,
    messageId,
    text,
  );
  return { streamResponse, tagAssistants, showWaitingFor, transcript };
}

beforeEach(() => {
  resolveMessageRouting.mockReset();
  edits = 0;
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

  it("is left pending for an assistant that answers through an outside service", async () => {
    resolveMessageRouting.mockResolvedValue({
      shouldCallLlm: false, activeHandle: "acme", externalMentions: [mention("acme")],
    });
    const { streamResponse, tagAssistants, showWaitingFor, transcript } = await edit("again", { isSlackMode });
    expect(streamResponse).not.toHaveBeenCalled();
    expect(tagAssistants).toHaveBeenCalledWith(["id-acme"]);
    expect(showWaitingFor).toHaveBeenCalledExactlyOnceWith({ kind: "wait-external", handle: "acme" }, "edited-1");
    expect(transcript.at(-1)?.mentionState).toEqual({ "id-acme": "pending" });
  });

  it.each([
    ["the assistant of the chat", true, [], ["id-acme"]],
    ["Cinatra, and another one takes part", false, ["id-other"], ["id-host"]],
  ] as const)("gets no answer while the one that would answer is paused: %s", async (_who, own, takePart, arePaused) => {
    // The real decision, from what the edit really asks.
    resolveMessageRouting.mockImplementation(async (...asked: unknown[]) => decideMessageRouting({
      classified: [], deliveryFor: () => "host-runtime", cinatraHostId: "id-host",
      broadcastContext: asked[3] as RoutingBroadcastContext,
      ownAssistant: own ? { kind: "assistant", assistantUserId: "id-acme", handle: "acme", packageName: null } : null,
    }));
    const { streamResponse, showWaitingFor } = await edit("again", {
      isSlackMode, taggedAssistantUserIds: [...takePart], pausedParticipants: [...arePaused],
    });
    expect(streamResponse).not.toHaveBeenCalled();
    expect(showWaitingFor).not.toHaveBeenCalled();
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
      const own = `edited-${(edits = 100 + (answer ? 1 : 2) + (isSlackMode ? 10 : 0)) + 1}`;
      resolveMessageRouting.mockImplementationOnce(async () => {
        resolveMessageRouting.mockResolvedValue({ shouldCallLlm: false, isBroadcast: true });
        await edit("and again", { isSlackMode }, own);
        if (answer) return answer;
        throw new Error("offline");
      });
      const { streamResponse, transcript } = await edit("again", { isSlackMode });
      expect(resolveMessageRouting).toHaveBeenCalledTimes(2);
      expect(streamResponse).not.toHaveBeenCalled();
      expect(transcript.map((m) => m.id)).toEqual([own]);
    });

  it("leaves the choice to the server when the question who answers fails", async () => {
    resolveMessageRouting.mockRejectedValue(new Error("offline"));
    const { streamResponse } = await edit("again", { isSlackMode });
    expect(streamResponse).toHaveBeenCalledWith(
      expect.anything(), undefined, undefined, undefined, undefined, "edited-1",
    );
  });
});
