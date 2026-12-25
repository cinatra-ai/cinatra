// @vitest-environment jsdom
//
// A long link in an answer must not make the chat scroll sideways
// (cinatra#6942). jsdom lays nothing out, so no width can be measured here:
// what is read is the wrap rule at the element that draws the assistant's text
// (the same `break-words` the person's own bubble carries), and `min-w-0` on the
// one flex child the markdown renderer writes around a list item, without which
// the rule cannot shrink that item below its longest word.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, waitFor } from "@testing-library/react";

// The recommendation card's own graph. The shared column now mounts that card
// at the `agent_run` slot on BOTH of its arms — the cookie `/chat` transcript
// (cinatra#2794, S9b) and the site widget (cinatra#2790, S9f) — and the card
// statically imports its cookie-bound server actions, which reach a database.
// Replaced here for the same reason the pending-call and undo actions above
// are: none of them is part of what this file measures, and without these the
// column does not mount at all — an empty column would look like a passing
// negative arm. Any test that mounts the conversation column needs both.
vi.mock("../../../agents/src/run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: async () => ({ state: "none" }),
  confirmRunRecommendationAction: async () => ({ ok: true, dispatched: true }),
  skipRunRecommendationAction: async () => ({ ok: true, dispatched: true }),
}));
const hitlScreenStateMock = vi.fn(async () => ({ state: "none" }) as Record<string, unknown>);
// The HITL screen card's own server-only entry, stubbed for the same reason
// (cinatra#2930, lifecycle-b W3): the column mounts that card beside the §V one
// now, and an unstubbed `"use server"` module fails the whole lazy chat chunk.
// The default answer is "no screen", so a suite that is not about this kind sees
// exactly what it saw before the card existed.
vi.mock("../../../agents/src/agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: () => hitlScreenStateMock(),
}));
vi.mock("../../../agents/src/hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => undefined),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../../../agents/src/server-actions", () => ({
  getRunRecommendedSkillsAction: async () => [],
  getSkillsForAgentAction: async () => [],
  getFieldRendererContextForAgentBuilderAction: async () => ({}),
  confirmRunSkillSelectionAction: async () => ({ ok: true }),
}));
vi.mock("../pending-call-actions", () => ({
  listPendingToolConfirmations: async () => ({ rows: [] }),
  decidePendingToolCall: async () => ({ ok: true }),
}));
vi.mock("../undo-actions", () => ({
  recentUndoableChangeSetForRunAction: async () => null,
}));
vi.mock("@/components/data-safety/undo-toast", () => ({
  undoDeepLink: (id: string) => `/objects?undo=${id}`,
}));
vi.mock("../inline-agent-run-card", () => ({ InlineAgentRunCard: () => null }));

import { mountSurface } from "./conversation-column-harness";
import type { UiMessage } from "../types";

afterEach(cleanup);

const URL_200 = `https://example.com/${"a".repeat(180)}`;
const ANSWER = [
  URL_200,
  "",
  "b".repeat(200),
  "",
  `- [a link](${URL_200}) and \`${"c".repeat(200)}\``,
  "",
  `1. ${URL_200}`,
].join("\n");

const SHAPES: { name: string; message: UiMessage; slackMode?: boolean }[] = [
  { name: "a flat answer", message: { id: "a1", role: "assistant", content: ANSWER } },
  {
    name: "an answer drawn from its ordered parts",
    message: {
      id: "a1",
      role: "assistant",
      content: ANSWER,
      parts: [{ kind: "text", content: ANSWER }],
    },
  },
  {
    name: "a flat answer in the two-mention layout",
    message: { id: "a1", role: "assistant", content: ANSWER },
    slackMode: true,
  },
];

describe("a long address in an answer wraps inside the column (cinatra#6942)", () => {
  it.each(SHAPES)("$name carries the wrap rule", async ({ message, slackMode }) => {
    expect(URL_200).toHaveLength(200);
    const { container } = await mountSurface("chat", { messages: [message], slackMode });
    await waitFor(() => expect(container.querySelector("[data-embed-content]")).not.toBeNull());
    const content = container.querySelector<HTMLElement>("[data-embed-content]")!;

    expect(content.querySelector(`a[href="${URL_200}"]`)).not.toBeNull();
    expect(content.classList.contains("break-words")).toBe(true);
    // The column is a flex item of the chat page's row: without `min-w-0` it is
    // never narrower than the longest word, and the wrap rule has no edge to act on.
    const column = container.querySelector("[data-conversation-stream]")!.parentElement!;
    expect(column.classList.contains("min-w-0")).toBe(true);

    const items = Array.from(content.querySelectorAll(":scope > div.flex > span:last-child"));
    expect(items).toHaveLength(2);
    for (const item of items) expect(item.classList.contains("min-w-0")).toBe(true);
  });
});
