// @vitest-environment jsdom
//
// The stream of a turn closes or breaks before its first event (cinatra#7964).
//
// One table. Each case runs in both layouts: with one assistant, and with several, where a turn
// appears only as a whole. The real driver of a turn talks to a server of replies, and the real
// list draws the result. So a case records what a person READS, not what the message holds: the
// list hides the words of a message that has an error.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgUiEvent } from "@cinatra-ai/agent-ui-protocol";

vi.mock("../../../agents/src/run-recommendation-actions", () => ({}));
vi.mock("../../../agents/src/agent-hitl-screen-actions", () => ({}));
vi.mock("../../../agents/src/hitl-actions", () => ({}));
vi.mock("../../../agents/src/server-actions", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({}),
  usePathname: () => "/chat",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../pending-call-actions", () => ({ listPendingToolConfirmations: async () => ({ rows: [] }) }));
vi.mock("../undo-actions", () => ({ recentUndoableChangeSetForRunAction: async () => null }));
vi.mock("@/components/data-safety/undo-toast", () => ({}));
vi.mock("../inline-agent-run-card", () => ({ InlineAgentRunCard: () => null }));

import { driveAssistantChatTurn } from "../ag-ui-chat-client";
import { ChatMessagesView, type ChatMessagesViewProps } from "../chat-messages-view";
import type { UiMessage } from "../types";
import { createChatWidgetRuntime } from "../widget-runtime";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Events = AgUiEvent[];
type Reply = () => Response;

const started: AgUiEvent = { type: "RUN_STARTED", threadId: "th1", runId: "r1" };
const part: Events = [
  started,
  { type: "TEXT_MESSAGE_START", messageId: "m1" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Hello" },
];
const whole: Events = [...part, { type: "TEXT_MESSAGE_END", messageId: "m1" }, { type: "RUN_FINISHED", threadId: "th1", runId: "r1" }];
const tool: Events = [
  started,
  { type: "TOOL_CALL_START", toolCallId: "t1", toolCallName: "web_search" },
  { type: "TOOL_CALL_END", toolCallId: "t1" },
];
/** A card that stands at its step. The list names a kind of card that it does not know. */
const card: Events = [...tool, { type: "DATA_PART", toolCallId: "t1", data: { viewType: "a_card" } } as unknown as AgUiEvent];
/** A card that stands in the message itself: both layouts draw it. */
const ownCard: Events = [started, { type: "DATA_PART", data: { viewType: "a_card" } } as unknown as AgUiEvent];
const end: AgUiEvent = { type: "RUN_FINISHED", threadId: "th1", runId: "r1" };
/** A run that the answer started. Its card hangs on the run, and both layouts draw it. */
const ownRun: Events = [
  { type: "TOOL_CALL_START", toolCallId: "t1", toolCallName: "agent_run" },
  { type: "TOOL_CALL_END", toolCallId: "t1" },
  { type: "DATA_PART", data: { kind: "agent_run", toolCallId: "t1", runId: "x9" } } as unknown as AgUiEvent,
];
/** The log keeps about its last 1000 events: of a long answer it has only the last ones. */
const withoutStart: Events = [{ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "last words" }, { type: "TEXT_MESSAGE_END", messageId: "m1" }];
const blank: Events = [started, { type: "TEXT_MESSAGE_START", messageId: "m1" }, { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: " \n" }];
const endedWithoutWords: Events = [started, end];
const endedBadly: Events = [started, { type: "RUN_ERROR", threadId: "th1", runId: "r1", message: "The assistant failed." }];

const named = { "X-Cinatra-Run-Id": "r1" };
const bytes = (text: string) => new TextEncoder().encode(text);
/** Gives the events, and then closes, or breaks. */
const reply = (events: Events, headers: Record<string, string>, breaks: boolean): Reply => () => {
  const left = events.map((event) => bytes(`data: ${JSON.stringify(event)}\n\n`));
  return new Response(new ReadableStream({
    pull: (body) => {
      const next = left.shift();
      if (next) body.enqueue(next);
      else if (breaks) body.error(new TypeError("network error"));
      else body.close();
    },
  }), { status: 200, headers });
};
const gives = (events: Events, headers: Record<string, string> = {}) => reply(events, headers, false);
const breaksAfter = (events: Events, headers: Record<string, string> = {}) => reply(events, headers, true);
const onlyComments: Reply = () => new Response(": keepalive\n\n", { status: 200, headers: named });
const refuses = (status: number): Reply => () => new Response("No", { status });
const noNetwork: Reply = () => { throw new TypeError("Failed to fetch"); };

const error = "Chat request failed.";
const drawnCard = "card: This assistant view (a_card) can’t be displayed on this surface.";
const publicWindow = { authHeaders: () => ({ Authorization: "Bearer cit" }), credentialsMode: "omit" as const };

/** The replies of the server in their order; `asks` is each request of the page, and when. */
const CASES: Array<{
  name: string; replies: Reply[]; options?: typeof publicWindow; stops?: boolean;
  asks: string[]; reads: string | { one: string; several: string };
}> = [
  { name: "the log has the whole answer", replies: [gives([], named), gives(whole)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "only comments came", replies: [onlyComments, gives(whole)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "the log says that the answer failed", replies: [gives([], named), gives(endedBadly)], asks: ["turn", "log r1"], reads: "error: The assistant failed." },
  { name: "the log has a part and no end", replies: [gives([], named), gives(part)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "the log has a part, and its reading breaks", replies: [gives([], named), breaksAfter(part)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "the log has only the start", replies: [gives([], named), gives([started])], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "the log has a tool call and no words", replies: [gives([], named), breaksAfter(tool)], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "the log has white space and no words", replies: [gives([], named), gives(blank)], asks: ["turn", "log r1"], reads: `error: ${error}` },
  {
    name: "the log has a card at a step and no words", replies: [gives([], named), gives(card)], asks: ["turn", "log r1"],
    // With several assistants the list draws no card of a step, also in a finished answer.
    reads: { one: `error: ${error} + ${drawnCard}`, several: `error: ${error}` },
  },
  // The answer is over, and it has no words. A stream that reaches the page shows the same.
  { name: "the log says that the answer ended without words", replies: [gives([], named), gives(endedWithoutWords)], asks: ["turn", "log r1"], reads: { one: "an empty message", several: "no message" } },
  { name: "the answer was too long for the log", replies: [gives([], named), gives([...withoutStart, end])], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "the answer was too long for the log, and the log breaks", replies: [gives([], named), breaksAfter(withoutStart)], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "the answer was too long for the log, and it failed", replies: [gives([], named), gives([...withoutStart, endedBadly[1]!])], asks: ["turn", "log r1"], reads: "error: The assistant failed." },
  { name: "the answer was too long for the log, and it started a run", replies: [gives([], named), gives([...withoutStart, ...ownRun, end])], asks: ["turn", "log r1"], reads: "card of the run x9" },
  { name: "the log has only an error", replies: [gives([], named), gives(endedBadly.slice(1))], asks: ["turn", "log r1"], reads: "error: The assistant failed." },
  { name: "the log is gone", replies: [gives([], named), gives([])], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "the server does not let this person read it", replies: [gives([], named), refuses(404)], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "no network for the log: the turn is not asked again", replies: [gives([], named), noNetwork], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "it breaks, and the log has the answer", replies: [breaksAfter([], named), gives(whole)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "it breaks, and the log has a part and no end", replies: [breaksAfter([], named), gives(part)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "it breaks, and the reading of the log breaks after a part", replies: [breaksAfter([], named), breaksAfter(part)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "it breaks, and the log has only the start", replies: [breaksAfter([], named), breaksAfter([started])], asks: ["turn", "log r1"], reads: `error: ${error}` },
  // The server stopped the answer because its connection broke, and the log has its end.
  { name: "it breaks, and the answer ended without words", replies: [breaksAfter([], named), gives(endedWithoutWords)], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "it breaks, and the answer ended after white space", replies: [breaksAfter([], named), gives([...blank, end])], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "it breaks, and the answer ended after a tool call", replies: [breaksAfter([], named), gives([...tool, end])], asks: ["turn", "log r1"], reads: `error: ${error}` },
  {
    name: "it breaks, and the answer ended after a card at a step", replies: [breaksAfter([], named), gives([...card, end])], asks: ["turn", "log r1"],
    reads: { one: `error: ${error} + ${drawnCard}`, several: `error: ${error}` },
  },
  { name: "it breaks, and the whole answer is a card", replies: [breaksAfter([], named), gives([...ownCard, end])], asks: ["turn", "log r1"], reads: drawnCard },
  { name: "it breaks, and the whole answer is a run", replies: [breaksAfter([], named), gives([started, ...ownRun, end])], asks: ["turn", "log r1"], reads: "card of the run x9" },
  { name: "it breaks, and the answer was too long for the log: the turn is not asked again", replies: [breaksAfter([], named), gives([...withoutStart, end])], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "it breaks, and the log says that the answer failed", replies: [breaksAfter([], named), gives(endedBadly)], asks: ["turn", "log r1"], reads: "error: The assistant failed." },
  { name: "it breaks, and no network for the log: the turn is asked again", replies: [breaksAfter([], named), noNetwork, gives(whole)], asks: ["turn", "log r1", "3 s later: turn"], reads: "Hello" },
  { name: "it breaks, and the log closes without an event: the turn is asked again", replies: [breaksAfter([], named), gives([]), gives(whole)], asks: ["turn", "log r1", "3 s later: turn"], reads: "Hello" },
  { name: "it breaks, and so does the log: the turn is asked again", replies: [breaksAfter([], named), breaksAfter([]), gives(whole)], asks: ["turn", "log r1", "3 s later: turn"], reads: "Hello" },
  { name: "the second try breaks too", replies: [breaksAfter([], named), noNetwork, breaksAfter([], named), noNetwork], asks: ["turn", "log r1", "3 s later: turn", "3 s later: log r1"], reads: "error: network error" },
  { name: "a proxy took the header away", replies: [gives([])], asks: ["turn"], reads: `error: ${error}` },
  {
    name: "the window on a public site: its keys do not go to the log", options: publicWindow, replies: [gives([], named), refuses(401)],
    asks: ["turn omit Bearer cit", "log r1 omit"], reads: `error: ${error}`,
  },
  {
    name: "the window on a public site, and it breaks: the turn is asked again", options: publicWindow, replies: [breaksAfter([], named), refuses(401), gives(whole)],
    asks: ["turn omit Bearer cit", "log r1 omit", "3 s later: turn omit Bearer cit"], reads: "Hello",
  },
  { name: "the person stops while the log is read", replies: [gives([], named), gives([])], stops: true, asks: ["turn", "log r1"], reads: { one: "an empty message", several: "no message" } },
  { name: "a part, and the answer was too long for the log: the part stays", replies: [gives(part, named), gives([...withoutStart, end])], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "a part, and the answer was too long for the log and failed", replies: [gives(part, named), gives([...withoutStart, endedBadly[1]!])], asks: ["turn", "log r1"], reads: "error: The assistant failed." },
  { name: "a part, and the answer was too long for the log and started a run", replies: [gives(part, named), gives([...withoutStart, ...ownRun, end])], asks: ["turn", "log r1"], reads: "card of the run x9" },
  {
    name: "a part, and the answer was too long for the log and has a card at a step", replies: [gives(part, named), gives([...withoutStart, ...card.slice(1), end])], asks: ["turn", "log r1"],
    // As today: with several assistants the card of a step is not drawn.
    reads: { one: drawnCard, several: "an empty message" },
  },
  { name: "it breaks after a part, and the answer was too long for the log", replies: [breaksAfter(part, named), gives([...withoutStart, end])], asks: ["turn", "log r1"], reads: "error: network error" },
  // As before.
  { name: "as before: one event, then the log", replies: [gives([started], named), gives(whole)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "as before: a part, and the log cannot be read", replies: [gives(part, named), noNetwork], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "as before: it breaks, and nothing names the run: the turn is asked again", replies: [breaksAfter([]), gives(whole)], asks: ["turn", "3 s later: turn"], reads: "Hello" },
  { name: "as before: the turn did not reach the server", replies: [noNetwork, gives(whole)], asks: ["turn", "3 s later: turn"], reads: "Hello" },
];

const view = (messages: UiMessage[], isSlackMode: boolean): ChatMessagesViewProps => ({
  messages, isSlackMode, animating: false, theme: "light" as ChatMessagesViewProps["theme"], activeThreadId: "th1",
  assistantHandleMap: new Map(), taggedAssistantUserIds: [], mentionables: [], pausedParticipants: [], onTogglePause: () => {},
  requestEditMessageId: null, onRequestEditMessage: () => {}, onEditStarted: () => {}, hasActiveStream: false, isStreaming: () => false,
  onEditAndResend: () => {}, onActivateResource: () => {}, widgetRuntime: createChatWidgetRuntime([], []), widgetSubmitRef: { current: null },
  widgetRefreshKey: 0, onActiveGateChange: () => {}, pendingExternalHandle: null, typingIndicators: new Map(), chatViews: {},
});

/** The words, the errors and the cards that the list draws, in their order on the page. */
function readPage(messages: UiMessage[], several: boolean): string {
  if (messages.length === 0) return "no message";
  expect(messages).toHaveLength(1);
  const { container, unmount } = render(<ChatMessagesView {...view(messages, several)} />);
  const drawn = [...container.querySelectorAll("[data-embed-content], [data-chat-error-card] p + p, [data-view-type], [data-agent-run-slot]")].map((element) =>
    element.matches("[data-agent-run-slot]") ? `card of the run ${element.getAttribute("data-agent-run-slot")}` :
    `${element.matches("p") ? "error: " : element.matches("[data-view-type]") ? "card: " : ""}${element.textContent?.trim()}`);
  unmount();
  return drawn.join(" + ") || "an empty message";
}

describe("a turn whose stream gives no event (cinatra#7964)", () => {
  it.each([{ layout: "one", several: false }, { layout: "several", several: true }] as const)(
    "shows what its log gives, or an error: $layout",
    async ({ layout, several }) => {
      vi.useFakeTimers();
      const found: unknown[] = [];
      for (const { name, replies, options, stops } of CASES) {
        const stop = new AbortController();
        const asks: string[] = [];
        const began = Date.now();
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
          const later = (Date.now() - began) / 1000;
          const log = /^\/api\/assistants\/runs\/(.+)\/stream$/.exec(url);
          const keys = new Headers(init.headers).get("Authorization");
          asks.push([...(later ? [`${later} s later:`] : []), log ? `log ${log[1]}` : "turn", ...(init.credentials === "omit" ? ["omit"] : []), ...(keys ? [keys] : [])].join(" "));
          if (log && stops) stop.abort();
          init.signal?.throwIfAborted();
          return replies[asks.length - 1]();
        });
        let messages: UiMessage[] = [];
        const typing: boolean[] = [];
        const turn = driveAssistantChatTurn({
          threadId: "th1", assistantId: "a1", messages: [], slack: several, signal: stop.signal, ...options,
          ui: {
            updateMessages: (change) => { messages = change(messages); },
            setTypingIndicator: (on) => { typing.push(on); },
            isWidgetRefreshTool: () => false,
            onWidgetRefresh: () => {},
          },
        });
        await vi.advanceTimersByTimeAsync(3000);
        await turn;
        expect(typing).toEqual(several ? [true, false] : []);
        found.push({ name, asks, reads: readPage(messages, several) });
      }
      expect(found).toEqual(CASES.map(({ name, asks, reads }) => ({ name, asks, reads: typeof reads === "string" ? reads : reads[layout] })));
    },
  );
});
