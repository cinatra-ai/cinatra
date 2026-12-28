// @vitest-environment jsdom
/** Whose messages the chat page holds, for each order of the changes (cinatra#8212). */
import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";

import { useConversationOnPage } from "../conversation-on-page";

describe("the messages on the page and whose they are", () => {
  /** The value after these changes, all of them made before it is drawn. */
  function after(change: (page: { openConversation: (id: string | null) => void; setMessages: (id: string, next: string[] | ((list: string[]) => string[])) => void }) => void) {
    const { result } = renderHook(() => useConversationOnPage<string>("A", () => ["a1"]));
    act(() => change(result.current));
    return result.current.onPage;
  }
  it.each([
    ["another one is opened: the messages stay those of the one before", (p) => p.openConversation("B"), { open: "B", of: "A", list: ["a1"] }],
    ["a new chat has none", (p) => p.openConversation(null), { open: null, of: null, list: [] }],
    ["a load, then the switch", (p) => { p.setMessages("A", ["a1", "a2"]); p.openConversation("B"); }, { open: "B", of: "A", list: ["a1", "a2"] }],
    ["the switch, then a load of the one before", (p) => { p.openConversation("B"); p.setMessages("A", ["a1", "a2"]); }, { open: "B", of: "A", list: ["a1"] }],
    ["the switch, then a line of the one before", (p) => { p.openConversation("B"); p.setMessages("A", (list) => [...list, "a2"]); }, { open: "B", of: "A", list: ["a1"] }],
    ["the switch and back, then a line", (p) => { p.openConversation("B"); p.openConversation("A"); p.setMessages("A", (list) => [...list, "a2"]); }, { open: "A", of: "A", list: ["a1", "a2"] }],
    ["the load of the opened one, then a line of the one before", (p) => { p.openConversation("B"); p.setMessages("B", ["b1"]); p.setMessages("A", (list) => [...list, "a2"]); }, { open: "B", of: "B", list: ["b1"] }],
    ["a line of the one before, then the load of the opened one", (p) => { p.openConversation("B"); p.setMessages("A", (list) => [...list, "a2"]); p.setMessages("B", ["b1"]); }, { open: "B", of: "B", list: ["b1"] }],
  ] as Array<[string, Parameters<typeof after>[0], unknown]>)("%s", (_name, change, expected) => {
    expect(after(change)).toEqual(expected);
  });
});
