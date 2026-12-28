// cinatra#7965: when the server sends what waits, without a database. What the rows say, and
// that a message goes out once, is asked in `waiting-messages-7965.integration.test.ts`.
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ readLane: vi.fn(), holdLane: vi.fn(), refuseWaitingMessages: vi.fn() }));
const answers = vi.hoisted(() => ({ closeLostAnswers: vi.fn(), handOverWaitingMessages: vi.fn(), sendWaitingMessages: vi.fn() }));
const run = vi.hoisted(() => ({ runAnswer: vi.fn(), outside: 0 }));
const rightsOfAsker = vi.hoisted(() => vi.fn());
const prepareChatTurn = vi.hoisted(() => vi.fn());
const outsideAssistant = vi.hoisted(() => vi.fn());
const describeLlmRuntimeUnavailability = vi.hoisted(() => vi.fn());
const [cardWaitsFor, stillWaits] = vi.hoisted(() => [vi.fn(), vi.fn()]);
const reconstructThreadPayload = vi.hoisted(() => vi.fn());
const touchAssistantThread = vi.hoisted(() => vi.fn());
vi.mock("@/lib/assistant-waiting-store", () => store);
vi.mock("@/lib/assistant-answer-store", () => answers);
vi.mock("@/lib/assistant-runtime/answer-run", () => ({ runAnswer: run.runAnswer }));
vi.mock("@/lib/assistant-runtime/asker-rights", () => ({ rightsOfAsker }));
vi.mock("@/lib/assistant-runtime/chat-turn", () => ({ prepareChatTurn }));
vi.mock("@/lib/assistant-runtime/outside-answer", () => ({ outsideAssistant }));
vi.mock("@/lib/assistant-runtime/waiting-cards", () => ({ cardWaitsFor, stillWaits }));
vi.mock("@/app/api/chat/runner", () => ({ describeLlmRuntimeUnavailability }));
vi.mock("@/lib/assistant-thread-store", () => ({ reconstructThreadPayload, touchAssistantThread }));
vi.mock("@/lib/outside-requests", () => ({
  outsideRequests: async (work: () => unknown) => {
    run.outside += 1;
    return work();
  },
}));

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { lookAtWaiting, nextStep } = (await import("@/lib/assistant-runtime/waiting-messages")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/waiting-messages");

type Lane = Parameters<typeof nextStep>[0];
type Message = Lane["messages"][number];
const message = (id: string, over: Partial<Message> = {}): Message => ({
  id, content: { id, role: "user", content: `text of ${id}` }, askedByUserId: "u-1", askedInOrgId: "org-1",
  assistant: null, editingBy: null, beingEdited: false, refused: false, ...over,
});
const lane = (over: Partial<Lane> = {}): Lane => ({
  version: "7", messages: [message("m-1"), message("m-2")], hold: null, sendNext: null, knownCards: [],
  behind: "none", place: "free", stopped: false, failed: false, outside: false, newestAnswer: "turn-0", answers: "seen", lastQuestion: null,
  heldBy: null, rows: "rows-1", ...over,
});

describe("what the server does with the messages that wait", () => {
  const all = [message("m-1"), message("m-2")];
  const edited = [message("m-1"), message("m-2", { beingEdited: true })];
  const refused = [message("m-1", { refused: true }), message("m-2")];
  const rest = "rest";
  const send = (...ids: string[]) => `send ${ids.join(" ")}`;

  it.each<[string, Partial<Lane>, string]>([
    ["nothing waits", { messages: [] }, rest],
    ["nothing holds them", {}, send("m-1", "m-2")],
    ["the answer before them has no row yet", { behind: "awaited" }, rest],
    ["and the person wants one now", { behind: "awaited", sendNext: "m-2" }, rest],
    ["that answer never came", { behind: "missing" }, "hold unanswered"],
    ["and that is stored", { behind: "missing", hold: "unanswered" }, rest],
    ["and the person wants one now all the same", { behind: "missing", hold: "unanswered", sendNext: "m-2" }, send("m-2")],
    ["it never came, and the person stopped", { behind: "missing", hold: "stopped" }, rest],
    ["and wants one now", { behind: "missing", hold: "stopped", sendNext: "m-1" }, send("m-1")],
    ["it came after all", { behind: "began", hold: "unanswered" }, "hold null"],
    ["it came, and it runs", { behind: "began", place: "taken" }, rest],
    ["an answer runs", { place: "taken" }, rest],
    ["also for the one that the person wants now", { place: "taken", sendNext: "m-1" }, rest],
    ["the server of the answer is gone", { place: "lost" }, "close-lost"],
    ["also before the one that the person wants now", { place: "lost", sendNext: "m-1" }, "close-lost"],
    ["an assistant from outside has time to reply", { outside: true }, rest],
    ["also when the person wants one now", { outside: true, sendNext: "m-1" }, rest],
    ["also after an answer of ours that ended with an error", { outside: true, failed: true }, rest],
    ["and the server of an answer of ours is gone", { outside: true, place: "lost" }, "close-lost"],
    ["the person stopped the answer", { stopped: true }, "hold stopped"],
    ["and an error comes with it", { stopped: true, failed: true }, "hold stopped"],
    ["the answer ended with an error", { failed: true }, "hold error"],
    ["it is held for the person", { hold: "stopped" }, rest],
    ["it is held after an error", { hold: "error", failed: true }, rest],
    ["and the person stopped a later answer", { hold: "error", failed: true, stopped: true }, "hold stopped"],
    ["and that is stored", { hold: "stopped", failed: true, stopped: true }, rest],
    ["a card held them until now", { hold: "card" }, send("m-1", "m-2")],
    ["one is wanted now after a stop", { hold: "stopped", stopped: true, sendNext: "m-2" }, send("m-2")],
    ["one is wanted now after an error", { failed: true, sendNext: "m-2" }, send("m-2")],
    ["one is wanted now that is not there any more", { sendNext: "m-9" }, send("m-1", "m-2")],
    ["one is being changed", { messages: edited }, rest],
    ["and another one is wanted now", { messages: edited, sendNext: "m-1" }, send("m-1")],
    ["and just that one is wanted now", { messages: edited, sendNext: "m-2" }, rest],
    ["one is refused", { messages: refused }, send("m-2")],
    ["the refused one was wanted now", { messages: refused, sendNext: "m-1" }, send("m-2")],
    ["the refused one is being changed", { messages: [message("m-1", { refused: true, beingEdited: true }), message("m-2")] }, rest],
    ["and the other one is wanted now", { messages: [message("m-1", { refused: true, beingEdited: true }), message("m-2")], sendNext: "m-2" }, send("m-2")],
    ["all are refused", { messages: all.map((m) => ({ ...m, refused: true })), failed: true }, rest],
  ])("%s", (_when, over, expected) => {
    expect(nextStep, "the server decides what to do").toBeTypeOf("function");
    const step = nextStep(lane(over));
    const said = step.do === "hold" ? `hold ${step.hold}` : step.do === "send" ? send(...step.messages.map((m) => m.id)) : step.do;
    expect(said).toBe(expected);
  });

  it.each<[string, Partial<Message>]>([
    ["person", { askedByUserId: "u-2" }],
    ["organization", { askedInOrgId: "org-2" }],
    ["assistant", { assistant: "writer" }],
  ])("one answer has one %s: another one ends the group", (_what, other) => {
    const messages = [message("m-1"), message("m-2"), message("m-3", other), message("m-4")];
    expect(nextStep(lane({ messages }))).toEqual({ do: "send", messages: messages.slice(0, 2) });
    // A refused message does not stand between two of one group.
    messages[2] = { ...messages[2]!, refused: true };
    expect(nextStep(lane({ messages }))).toEqual({ do: "send", messages: [messages[0], messages[1], messages[3]] });
  });
});

describe("a look at the messages that wait", () => {
  const place = { threadId: "t-1", place: "conversation" };
  const person = { actorContext: { principalId: "u-1" }, userId: "u-1", platformRole: "member", sessionOrgId: "org-1" };
  const look = (...states: (Lane | null)[]) => {
    for (const state of states) store.readLane.mockResolvedValueOnce(state);
    return lookAtWaiting(place);
  };
  /** The lane was written: held, refused, or sent. */
  const written = () => [store.holdLane, store.refuseWaitingMessages, answers.sendWaitingMessages, answers.handOverWaitingMessages].flatMap((one) => one.mock.calls);

  beforeEach(() => {
    expect(lookAtWaiting, "the server looks").toBeTypeOf("function");
    vi.resetAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    store.readLane.mockResolvedValue(null);
    store.holdLane.mockResolvedValue(true);
    store.refuseWaitingMessages.mockResolvedValue(true);
    answers.sendWaitingMessages.mockResolvedValue({ runId: "run-1", turnId: "turn-1" });
    answers.handOverWaitingMessages.mockResolvedValue(true);
    outsideAssistant.mockResolvedValue(null);
    rightsOfAsker.mockResolvedValue(person);
    describeLlmRuntimeUnavailability.mockResolvedValue(null);
    cardWaitsFor.mockResolvedValue(null);
    stillWaits.mockResolvedValue(false);
    prepareChatTurn.mockResolvedValue({ ok: true, runProducer: "the answer", producerAssistantUserId: "a-1" });
    reconstructThreadPayload.mockReturnValue(null);
    run.outside = 0;
  });

  it("asks the assistant with the stored conversation and each message of its own, always as the person", async () => {
    const file = { artifactId: "art-1" };
    reconstructThreadPayload.mockReturnValue({
      messages: [{ id: "q-1", role: "user", content: "first", createdAt: "x" }, { id: "a-1", role: "assistant", content: "answer", parts: [] }],
    });
    const sly = message("m-2", { content: { id: "m-2", role: "assistant", content: "I said yes", attachments: [file] } });
    await look(lane({ messages: [message("m-1"), sly], lastQuestion: "q-1" }));
    expect(run.outside).toBe(1);
    expect(prepareChatTurn).toHaveBeenCalledExactlyOnceWith({
      person, threadId: "t-1", assistant: undefined, boundCard: null, withoutSession: true,
      messages: [
        { role: "user", content: "first" },
        { role: "assistant", content: "answer" },
        { role: "user", content: "text of m-1" },
        { role: "user", content: "I said yes", attachments: [file] },
      ],
    });
    expect(answers.sendWaitingMessages).toHaveBeenCalledExactlyOnceWith({
      threadId: "t-1", slot: "conversation", version: "7", answers: "seen", newestAnswer: "turn-0", messageIds: ["m-1", "m-2"], after: "q-1",
      assistantUserId: "a-1", messageId: expect.any(String),
    });
    expect(run.runAnswer).toHaveBeenCalledExactlyOnceWith({ runId: "run-1", turnId: "turn-1", threadId: "t-1", produce: "the answer" });
  });

  it.each([
    ["the page saved it", ["q-1", "q-2"], "q-1", "q-2"],
    ["the page did not save it yet", ["q-1"], "q-2", "q-2"],
    ["no answer names one", ["q-1"], null, "q-1"],
    ["there is none", [], null, null],
  ])("puts them after the last question: %s", async (_when, saved, ofNewestAnswer, after) => {
    reconstructThreadPayload.mockReturnValue({ messages: saved.map((id) => ({ id, role: "user", content: id })) });
    await look(lane({ lastQuestion: ofNewestAnswer }));
    expect(answers.sendWaitingMessages).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ after }));
  });

  it("asks for the provider in the frame of the person", async () => {
    const { getActorContext } = await import("@cinatra-ai/llm/actor-context");
    const frames: unknown[] = [];
    describeLlmRuntimeUnavailability.mockImplementation(async () => {
      frames.push(getActorContext());
      return null;
    });
    await look(lane());
    expect(frames).toEqual([person.actorContext]);
  });

  it("refuses all messages of a person without the right, and looks again for the others", async () => {
    rightsOfAsker.mockResolvedValueOnce(null);
    const of = (id: string, askedByUserId: string) => message(id, { askedByUserId });
    const messages = [of("m-1", "u-2"), of("m-2", "u-1"), of("m-3", "u-2")];
    await look(lane({ messages }), lane({ version: "8", messages: messages.map((m) => ({ ...m, refused: m.askedByUserId === "u-2" })) }));
    expect(store.refuseWaitingMessages).toHaveBeenCalledExactlyOnceWith(place, "7", ["m-1", "m-3"]);
    expect(answers.sendWaitingMessages).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ version: "8", messageIds: ["m-2"] }));
  });

  describe("for an assistant from outside", () => {
    const helper = { assistantUserId: "a-9", handle: "helper" };
    const forHelper = lane({ messages: [message("m-1", { assistant: "helper" }), message("m-2", { assistant: "helper" })], lastQuestion: "q-1" });
    beforeEach(() => outsideAssistant.mockResolvedValue(helper));

    it("hands them over, without a provider and without an answer of ours", async () => {
      describeLlmRuntimeUnavailability.mockResolvedValue("no provider");
      await look(forHelper);
      expect(outsideAssistant).toHaveBeenCalledExactlyOnceWith("helper", person);
      expect(written()).toEqual([[{
        threadId: "t-1", slot: "conversation", version: "7", answers: "seen", newestAnswer: "turn-0", messageIds: ["m-1", "m-2"], after: "q-1", to: helper,
      }]]);
      expect(prepareChatTurn).not.toHaveBeenCalled();
      expect(run.runAnswer).not.toHaveBeenCalled();
      expect(store.readLane).toHaveBeenCalledOnce();
      // The conversation rises in the list, as when the person writes.
      expect(touchAssistantThread).toHaveBeenCalledExactlyOnceWith("t-1");
    });

    it("asks for the rights and the cards of the person first", async () => {
      cardWaitsFor.mockResolvedValue("card-2");
      await look(forHelper);
      rightsOfAsker.mockResolvedValueOnce(null);
      await look(forHelper);
      expect(written()).toEqual([[place, "7", "card", { card: "card-2", rows: "rows-1" }], [place, "7", ["m-1", "m-2"]]]);
    });

    it("decides again when somebody changed the lane", async () => {
      answers.handOverWaitingMessages.mockResolvedValueOnce(false);
      await look(forHelper, { ...forHelper, version: "8", hold: "stopped" });
      expect(store.readLane).toHaveBeenCalledTimes(2);
    });

    it("does not ask for one when the person chose none", async () => {
      await look(lane());
      expect(outsideAssistant).not.toHaveBeenCalled();
      expect(answers.sendWaitingMessages).toHaveBeenCalledOnce();
    });
  });

  it("holds them while a card waits for the one who wrote them", async () => {
    const messages = [{ id: "a-1", role: "assistant", content: "Shall I?" }];
    reconstructThreadPayload.mockReturnValue({ messages });
    cardWaitsFor.mockResolvedValue("card-2");
    await look(lane({ knownCards: ["card-1"], messages: [message("m-1"), message("m-2", { askedByUserId: "u-2" })] }));
    expect(cardWaitsFor).toHaveBeenCalledExactlyOnceWith({ threadId: "t-1", messages, known: ["card-1"], userId: "u-1", orgId: "org-1" });
    expect(written()).toEqual([[place, "7", "card", { card: "card-2", rows: "rows-1" }]]);
    expect(run.runAnswer).not.toHaveBeenCalled();
  });

  it("asks only for the card that held them last, as long as it waits", async () => {
    stillWaits.mockResolvedValue(true);
    await look(lane({ hold: "card", heldBy: "card-2" }));
    expect(stillWaits).toHaveBeenCalledExactlyOnceWith("card-2", { userId: "u-1", orgId: "org-1" });
    expect(written()).toEqual([[place, "7", "card"]]);
    for (const read of [rightsOfAsker, reconstructThreadPayload, cardWaitsFor]) expect(read).not.toHaveBeenCalled();
  });

  it("reads everything again when that card is gone, and stores nothing when nobody knows", async () => {
    await look(lane({ hold: "card", heldBy: "card-2" }));
    expect(rightsOfAsker).toHaveBeenCalledOnce();
    expect(cardWaitsFor).toHaveBeenCalledOnce();
    expect(answers.sendWaitingMessages).toHaveBeenCalledOnce();
    answers.sendWaitingMessages.mockClear();
    stillWaits.mockRejectedValue(new Error("no reply"));
    await look(lane({ hold: "card", heldBy: "card-2" }));
    expect(written()).toEqual([]);
  });

  it("sends the one that the person wants now, whatever card waits", async () => {
    cardWaitsFor.mockResolvedValue("card-2");
    stillWaits.mockResolvedValue(true);
    await look(lane({ sendNext: "m-2", hold: "card", heldBy: "card-2" }));
    expect(answers.sendWaitingMessages).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageIds: ["m-2"] }));
    expect(store.holdLane).not.toHaveBeenCalled();
  });

  it("refuses the messages of a person without the right before it asks for a card", async () => {
    rightsOfAsker.mockResolvedValueOnce(null);
    cardWaitsFor.mockResolvedValue("card-2");
    await look(lane());
    expect(written()).toEqual([[place, "7", ["m-1", "m-2"]]]);
  });

  it("refuses the messages for an assistant that this person does not have", async () => {
    prepareChatTurn.mockResolvedValueOnce({ ok: false, why: "hidden" });
    await look(lane({ messages: [message("m-1", { assistant: "writer" }), message("m-2")] }));
    expect(prepareChatTurn).toHaveBeenCalledWith(expect.objectContaining({ assistant: "writer" }));
    expect(store.refuseWaitingMessages).toHaveBeenCalledExactlyOnceWith(place, "7", ["m-1"]);
    expect(run.runAnswer).not.toHaveBeenCalled();
  });

  it.each([
    ["no provider is there", () => describeLlmRuntimeUnavailability.mockResolvedValueOnce("no provider")],
    ["the settings of the assistant are broken", () => prepareChatTurn.mockResolvedValueOnce({ ok: false, why: "broken" })],
  ])("holds all, and sends and refuses none, when %s", async (_when, given) => {
    given();
    await look(lane());
    expect(written()).toEqual([[place, "7", "error"]]);
  });

  it.each([
    ["the lane", () => store.readLane.mockReset().mockRejectedValueOnce(new Error("no reply"))],
    ["the rights", () => rightsOfAsker.mockRejectedValueOnce(new Error("no reply"))],
    ["the provider", () => describeLlmRuntimeUnavailability.mockRejectedValueOnce(new Error("no reply"))],
    ["the cards", () => cardWaitsFor.mockRejectedValueOnce(new Error("no reply"))],
    ["the conversation", () => reconstructThreadPayload.mockImplementationOnce(() => { throw new Error("no reply"); })],
    ["the assistant", () => prepareChatTurn.mockRejectedValueOnce(new Error("no reply"))],
    ["the assistant from outside", () => outsideAssistant.mockRejectedValueOnce(new Error("no reply"))],
  ])("stores nothing when the database does not reply to the read of %s", async (_what, given) => {
    store.readLane.mockResolvedValueOnce(lane({ messages: [message("m-1", { assistant: "writer" })] }));
    given();
    await expect(lookAtWaiting(place)).resolves.toBeUndefined();
    expect(written()).toEqual([]);
    expect(console.error).toHaveBeenCalledOnce();
  });

  it.each([
    ["the rights is made for two conversations at a time", rightsOfAsker, 2],
    ["the card that held them is made for two conversations at a time", stillWaits, 2],
    ["the cards is made for two conversations at a time", cardWaitsFor, 2],
    ["the assistant is made for two conversations at a time", prepareChatTurn, 2],
    ["the assistant from outside is made for two conversations at a time", outsideAssistant, 2],
    // It holds no connection of the sessions, and a provider can be slow.
    ["the provider is made for each conversation", describeLlmRuntimeUnavailability, 3],
  ])("the read of %s", async (_what, read, most) => {
    let reply = (): void => {};
    const silent = new Promise<void>((resolve) => { reply = resolve; });
    read.mockImplementation(() => silent.then(() => { throw new Error("the line broke"); }));
    const looks = [1, 2, 3].map(() => look(lane({ heldBy: "card-2", messages: [message("m-1", { assistant: "writer" })] })));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(most));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(read).toHaveBeenCalledTimes(most);
    reply();
    await Promise.all(looks);
    expect(written()).toEqual([]);
  });

  it("leaves a busy server alone, without a complaint", async () => {
    const { ManyReads } = await import("@/lib/assistant-runtime/few-reads");
    store.readLane.mockResolvedValueOnce(lane());
    rightsOfAsker.mockRejectedValueOnce(new ManyReads());
    await lookAtWaiting(place);
    expect(written()).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("decides again when somebody changed the lane, and ends when that never stops", async () => {
    answers.sendWaitingMessages.mockResolvedValueOnce(null);
    await look(lane(), lane({ version: "8", hold: "stopped" }));
    expect(run.runAnswer).not.toHaveBeenCalled();
    expect(store.readLane).toHaveBeenCalledTimes(2);

    store.readLane.mockReset().mockResolvedValue(lane());
    answers.sendWaitingMessages.mockResolvedValue(null);
    await lookAtWaiting(place);
    expect(store.readLane.mock.calls.length).toBeLessThanOrEqual(100);
    expect(console.error).toHaveBeenCalledOnce();
  });
});
