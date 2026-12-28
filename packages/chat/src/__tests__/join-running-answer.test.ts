// cinatra#7964: which running answers a page joins, and where they stand.
import { describe, expect, it } from "vitest";

import type { JoinableAnswer, UiMessage, UiThread } from "../types";

// Loaded here, so a missing module is a failed test and not a file that does not load.
const join = (await import("../join-running-answer").catch(() => ({}))) as typeof import("../join-running-answer");

const asked = (id: string): UiMessage => ({ id, role: "user", content: `question ${id}` });
const said = (id: string, content = "", error?: string): UiMessage => ({ id, role: "assistant", content, ...(error ? { error } : {}) });
const running = (messageId: string, promptMessageId: string | null): JoinableAnswer =>
  ({ runId: `r-${messageId}`, messageId, promptMessageId, authorUserId: null });
const thread = (messages: UiMessage[], runningAnswers?: JoinableAnswer[], more: Partial<UiThread> = {}): UiThread =>
  ({ id: "t-1", title: "", createdAt: "", updatedAt: "", messages, ...(runningAnswers ? { runningAnswers } : {}), ...more });
const never = () => false;

function joins() {
  expect(join.createAnswerJoins, "answers can be joined").toBeTypeOf("function");
  let found: import("../join-running-answer").AnswersToJoin | null = null;
  const page = join.createAnswerJoins((answers) => { found = answers; });
  return {
    opened: page.opened,
    next: (...read: Parameters<typeof page.next>) => {
      found = null;
      page.next(...read);
      return found as import("../join-running-answer").AnswersToJoin | null;
    },
  };
}

describe("the answers to join", () => {
  it("are the running ones, once each until the conversation is opened again", () => {
    const page = joins();
    const messages = [asked("q1"), said("a1", "one"), asked("q2")];
    const read = thread(messages, [running("a2", "q2")]);
    expect(page.next(read, messages, never)).toEqual({ threadId: "t-1", answers: [running("a2", "q2")] });
    expect(page.next(read, messages, never)).toBeNull();
    page.opened();
    expect(page.next(read, messages, never)?.answers).toHaveLength(1);
  });

  it.each([
    ["nothing runs", thread([asked("q1")])],
    ["the question is gone", thread([asked("q2")], [running("a1", "q1")])],
    ["the question is not known", thread([asked("q1")], [running("a1", null)])],
    ["the question has another answer", thread([asked("q1"), said("a1-new", "new")], [running("a1", "q1")])],
    ["several assistants answer", thread([asked("q1")], [running("a1", "q1")], { slackMode: true })],
    ["several assistants answer, in an old conversation", thread([asked("q1")], [running("a1", "q1")], { taggedAssistantUserIds: ["x"] })],
  ])("are none when %s", (_name, read) => {
    expect(joins().next(read, read.messages, never)).toBeNull();
  });

  it("leave out one that this page reads already, or shows without an error", () => {
    const read = thread([asked("q1")], [running("a1", "q1")]);
    expect(joins().next(read, read.messages, (id) => id === "a1")).toBeNull();
    // The person pressed "Stop", and the server does not know it yet.
    expect(joins().next(read, [asked("q1"), said("a1", "Half")], never)).toBeNull();
    expect(joins().next(read, [asked("q1"), said("a1", "Half", "The connection was lost.")], never)?.answers).toHaveLength(1);
  });

  it("take one that broke off here, also when the page has saved it so", () => {
    const lost = [asked("q1"), said("a1", "Half", "The connection was lost.")];
    expect(joins().next(thread(lost, [running("a1", "q1")]), lost, never)?.answers).toHaveLength(1);
  });
});

describe("a joined answer", () => {
  it("stands behind its question, or in place of its own copy", () => {
    joins();
    const bubble = { ...said("a1", ""), liveStatus: "Thinking" };
    expect(join.placeJoinedAnswer([asked("q1"), asked("q2")], bubble, "q1").map((m) => m.id)).toEqual(["q1", "a1", "q2"]);
    // The text that the person has seen stays, and the error of the connection goes.
    expect(join.placeJoinedAnswer([asked("q1"), said("a1", "Half", "lost"), asked("q2")], bubble, "q1"))
      .toEqual([asked("q1"), { ...said("a1", "Half"), liveStatus: "Thinking" }, asked("q2")]);
    expect(join.placeJoinedAnswer([asked("q2")], bubble, "q1").map((m) => m.id)).toEqual(["q2", "a1"]);
  });

  it("takes over as soon as it has come as far as the copy", () => {
    joins();
    for (const text of ["Hal.", "Half of it"]) {
      expect(join.placeJoinedAnswer([asked("q1"), said("a1", "Half", "lost")], said("a1", text), "q1"))
        .toEqual([asked("q1"), said("a1", text)]);
    }
  });
});

describe("a page that lost its connection", () => {
  it("takes the whole answer of the server, and touches nothing else", () => {
    joins();
    const whole = said("a1", "The first and the second.");
    const broken = said("a1", "The first", "The connection was lost.");
    expect(join.repairBrokenAnswers([asked("q1"), broken], [asked("q1"), whole])).toEqual([asked("q1"), whole]);
    // It broke off at the server too, but later and for another reason.
    const later = said("a1", "The first and the", "The provider failed.");
    expect(join.repairBrokenAnswers([asked("q1"), broken], [asked("q1"), later])).toEqual([asked("q1"), later]);
    for (const [shown, stored] of [
      [said("a1", "The first"), whole],
      [broken, said("a1", "The first", "The connection was lost.")],
      [broken, said("a1", "Something else")],
      [broken, said("a2", "The first and the second.")],
    ]) {
      const messages = [asked("q1"), shown!];
      expect(join.repairBrokenAnswers(messages, [asked("q1"), stored!])).toBe(messages);
    }
  });
});
