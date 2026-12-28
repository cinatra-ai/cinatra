/** cinatra#7964: which stored answer a reader gets, and where it stands. */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { StoredAnswer } from "@/lib/assistant-answer-read";

// Loaded here, so a missing module is a failed test and not a file that does not load.
const read = (await import("@/lib/assistant-answer-read").catch(() => ({}))) as typeof import("@/lib/assistant-answer-read");
const showStoredAnswers: typeof read.showStoredAnswers = (...args) => {
  expect(read.showStoredAnswers, "stored answers can be shown").toBeTypeOf("function");
  return read.showStoredAnswers(...args);
};

const question = (id: string) => ({ id, role: "user", content: `question ${id}` });
const said = (id: string, content: string, more: Record<string, unknown> = {}) => ({ id, role: "assistant", content, ...more });
const stored = (messageId: string, promptMessageId: string | null, content: string, more: Record<string, unknown> = {}, stopped = false) => ({
  answer: { turnId: `turn-${messageId}`, messageId, promptMessageId, stopped } satisfies StoredAnswer,
  message: said(messageId, content, more),
});
const ids = (messages: Array<Record<string, unknown>>) => messages.map((message) => message.id);

describe("an answer that no page saved", () => {
  it("stands behind the message that it answers", () => {
    const shown = showStoredAnswers([question("q1"), said("a1", "one"), question("q2")], [stored("a2", "q2", "two")], false);
    expect(ids(shown)).toEqual(["q1", "a1", "q2", "a2"]);
    expect(shown[3]).toMatchObject({ content: "two" });
  });

  it("stands behind its own message, not at the end", () => {
    const shown = showStoredAnswers([question("q1"), question("q2"), said("a2", "two")], [stored("a1", "q1", "one")], false);
    expect(ids(shown)).toEqual(["q1", "a1", "q2", "a2"]);
  });

  it("is not added when its message is gone", () => {
    const messages = [question("q2"), said("a2", "two")];
    expect(showStoredAnswers(messages, [stored("a1", "q1", "one"), stored("a0", null, "zero")], false)).toEqual(messages);
  });

  it("is not added when its message has another answer", () => {
    const messages = [question("q1"), said("a1-new", "new")];
    expect(showStoredAnswers(messages, [stored("a1", "q1", "old")], false)).toEqual(messages);
  });

  it("is not added when another assistant of ours has answered its message since", () => {
    const messages = [question("q1"), said("a2", "new", { authorUserId: "second" })];
    expect(showStoredAnswers(messages, [stored("a1", "q1", "old", { authorUserId: "first" })], false)).toEqual(messages);
  });

  it.each([
    ["an earlier message", { "q-0": "helper", q1: undefined }],
    ["the same message", { "q-0": undefined, q1: "helper" }],
  ])("is added behind the late reply of an assistant from outside to %s", (_what, to) => {
    const ask = (id: "q-0" | "q1") => ({ ...question(id), ...(to[id] ? { mentionState: { [to[id]]: "handled" } } : {}) });
    const reply = said("reply", "late", { authorUserId: "helper" });
    const messages = [ask("q-0"), ask("q1"), reply, question("q2")];
    const own = stored("a1", "q1", "one", { authorUserId: "first" });
    expect(ids(showStoredAnswers(messages, [own], false))).toEqual(["q-0", "q1", "reply", "a1", "q2"]);
    // An answer that the page saved still counts.
    const saved = said("a1-new", "new");
    expect(ids(showStoredAnswers([ask("q-0"), ask("q1"), reply, saved], [own], false))).toEqual(["q-0", "q1", "reply", "a1-new"]);
  });

  it("is added beside a card that the server put behind the same message", () => {
    const shown = showStoredAnswers([question("q1"), said("turn-old", "")], [stored("a1", "q1", "one")], false, new Set(["q1"]));
    expect(ids(shown)).toEqual(["q1", "turn-old", "a1"]);
  });

  it("is added in front of a card whose own question is gone", () => {
    const card = stored("a2", "q-gone", "");
    const messages = [question("q1"), card.message, question("q3")];
    const shown = showStoredAnswers(messages, [stored("a1", "q1", "one"), card], false, new Set(["q1", "q3"]));
    expect(ids(shown)).toEqual(["q1", "a1", "a2", "q3"]);
  });

  it("where several assistants answer, stands behind the answers of the others", () => {
    const messages = [question("q1"), said("a1", "one", { authorUserId: "first" }), question("q2")];
    const shown = showStoredAnswers(messages, [
      stored("b1", "q1", "two", { authorUserId: "second" }),
      stored("c1", "q1", "again", { authorUserId: "first" }),
    ], true);
    expect(ids(shown)).toEqual(["q1", "a1", "b1", "q2"]);
  });
});

describe("an answer that the page saved", () => {
  it("gets the rest when the server heard more, and loses the error of the lost connection", () => {
    const page = said("a1", "The first", { error: "The connection was lost.", errorRaw: "network", authorUserId: "first" });
    const [, shown] = showStoredAnswers([question("q1"), page], [stored("a1", "q1", "The first and the second.")], false);
    expect(shown).toEqual(said("a1", "The first and the second.", { authorUserId: "first" }));
  });

  it("loses the error also when it has every word", () => {
    const page = said("a1", "All of it.", { error: "The connection was lost." });
    const [, shown] = showStoredAnswers([question("q1"), page], [stored("a1", "q1", "All of it.")], false);
    expect(shown).toEqual(said("a1", "All of it."));
  });

  it("keeps its error when the answer of the server broke off too", () => {
    const messages = [question("q1"), said("a1", "Half", { error: "The provider refused." })];
    expect(showStoredAnswers(messages, [stored("a1", "q1", "Half", { error: "The provider refused." })], false)).toEqual(messages);
  });

  it("stays as the person saw it after Stop", () => {
    const messages = [question("q1"), said("a1", "The first")];
    expect(showStoredAnswers(messages, [stored("a1", "q1", "The first and the second.", {}, true)], false)).toEqual(messages);
  });

  it("stays when its words are others or more", () => {
    const messages = [question("q1"), said("a1", "Something else"), question("q2"), said("a2", "Two and more")];
    expect(showStoredAnswers(messages, [stored("a1", "q1", "The first and the second."), stored("a2", "q2", "Two")], false)).toEqual(messages);
  });
});

it("a row without the id of a message is not an answer of a message", () => {
  const row = { prompt_message_id: "q1", stopped: false };
  expect(read.storedAnswersOf, "stored answers can be read").toBeTypeOf("function");
  expect([...read.storedAnswersOf([{ ...row, id: "t1", message_id: null }, { ...row, id: "t2", message_id: "a1" }]).values()]).toEqual([
    { turnId: "t2", messageId: "a1", promptMessageId: "q1", stopped: false },
  ]);
});
