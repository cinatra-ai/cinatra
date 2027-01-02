// @vitest-environment jsdom
//
// The stream of a turn closes or breaks before its first event, or before its first word, and the
// log of a long answer has lost its start (cinatra#7964).
//
// Two tables. Each case runs in both layouts: with one assistant, and with several, where a turn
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
type Reply = (stop: AbortController) => Response;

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
  { type: "TOOL_CALL_START", toolCallId: "t2", toolCallName: "agent_run" },
  { type: "TOOL_CALL_END", toolCallId: "t2" },
  { type: "DATA_PART", data: { kind: "agent_run", toolCallId: "t2", runId: "x9" } } as unknown as AgUiEvent,
];
/** The middle of a message, whose start the log lost. */
const middle: Events = [{ type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "more words" }, { type: "TEXT_MESSAGE_END", messageId: "m1" }];
/** The log keeps about its last 1000 events: of a long answer it has only the last ones. */
const withoutStart: Events = [
  ...middle,
  { type: "TEXT_MESSAGE_START", messageId: "m2" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: "m2", delta: "last paragraph" },
  { type: "TEXT_MESSAGE_END", messageId: "m2" },
];
const longer: Events = [...part, { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: " and more" }];
const otherWords: Events = [started, { type: "TEXT_MESSAGE_START", messageId: "m1" }, { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Good morning to you" }];
const changesWidget: Events = [{ type: "TOOL_CALL_START", toolCallId: "t3", toolCallName: "change_widget" }, { type: "TOOL_CALL_END", toolCallId: "t3" }];
const sources = { type: "DATA_PART", data: { kind: "citations", citations: [{ url: "https://a.example/x", title: "Page A" }] } } as unknown as AgUiEvent;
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
/** Gives the events, and the person presses stop one second later. */
const stopsAfter = (events: Events): Reply => (stop) => {
  setTimeout(() => stop.abort(), 1000);
  return new Response(new ReadableStream({
    start: (body) => {
      for (const event of events) body.enqueue(bytes(`data: ${JSON.stringify(event)}\n\n`));
      stop.signal.addEventListener("abort", () => body.error(stop.signal.reason));
    },
  }), { status: 200 });
};
const onlyComments: Reply = () => new Response(": keepalive\n\n", { status: 200, headers: named });
const refuses = (status: number): Reply => () => new Response("No", { status });
const noNetwork: Reply = () => { throw new TypeError("Failed to fetch"); };

const error = "Chat request failed.";
const ERR = `error: ${error}`;
const used = "Used 1 tool";
const refreshedOnce = "1 widget refreshed";
/** The page took words away at some time, or put others in their place. */
const otherNow = "other words than before";
const SOURCE = "source: Page A(a.example)";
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
  { name: "the log has a tool call and no words", replies: [gives([], named), breaksAfter(tool)], asks: ["turn", "log r1"], reads: `${used} + error: ${error}` },
  { name: "the log has white space and no words", replies: [gives([], named), gives(blank)], asks: ["turn", "log r1"], reads: `error: ${error}` },
  {
    name: "the log has a card at a step and no words", replies: [gives([], named), gives(card)], asks: ["turn", "log r1"],
    // With several assistants the list draws no card of a step, also in a finished answer.
    reads: { one: `${used} + error: ${error} + ${drawnCard}`, several: `${used} + error: ${error}` },
  },
  // The answer is over, and it has no words. A stream that reaches the page shows the same.
  { name: "the log says that the answer ended without words", replies: [gives([], named), gives(endedWithoutWords)], asks: ["turn", "log r1"], reads: { one: "an empty message", several: "no message" } },
  { name: "the log says that the answer ended after a step with sources", replies: [gives([], named), gives([...tool, sources, end])], asks: ["turn", "log r1"], reads: { one: SOURCE, several: used } },
  { name: "the log has a step with sources and no end", replies: [gives([], named), gives([...tool, sources])], asks: ["turn", "log r1"], reads: { one: SOURCE, several: `${used} + ${ERR}` } },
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
  { name: "it breaks, and the answer ended after a tool call", replies: [breaksAfter([], named), gives([...tool, end])], asks: ["turn", "log r1"], reads: `${used} + error: ${error}` },
  {
    name: "it breaks, and the answer ended after a card at a step", replies: [breaksAfter([], named), gives([...card, end])], asks: ["turn", "log r1"],
    reads: { one: `${used} + error: ${error} + ${drawnCard}`, several: `${used} + error: ${error}` },
  },
  { name: "it breaks, and the whole answer is a card", replies: [breaksAfter([], named), gives([...ownCard, end])], asks: ["turn", "log r1"], reads: drawnCard },
  { name: "it breaks, and the whole answer is a run", replies: [breaksAfter([], named), gives([started, ...ownRun, end])], asks: ["turn", "log r1"], reads: { one: "card of the run x9", several: `${used} + card of the run x9` } },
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
  // The first word did not come yet: the same as without any event.
  { name: "only the start came, and the log cannot be read", replies: [gives([started]), refuses(404)], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "only the start came, and the reading of the log breaks after a part", replies: [gives([started]), breaksAfter(part)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "only the start came, and the person stops after a part of the log", replies: [gives([started]), stopsAfter(part)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "it breaks after the start, and the log cannot be read: the turn is not asked again", replies: [breaksAfter([started]), refuses(404)], asks: ["turn", "log r1"], reads: "error: network error" },
  { name: "it breaks after the start, and so does the log after a part", replies: [breaksAfter([started]), breaksAfter(part)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "it breaks after the start, and the answer ended without words", replies: [breaksAfter([started]), gives(endedWithoutWords)], asks: ["turn", "log r1"], reads: "error: network error" },
  { name: "a part, and the log is gone", replies: [gives(part), gives([])], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "it breaks after a part, and the log is gone", replies: [breaksAfter(part), gives([])], asks: ["turn", "log r1"], reads: "Hello" },
  // The log has its start, and is cut short: the page keeps what it has.
  { name: "the page has more than the log, which breaks", replies: [gives(longer), breaksAfter(part)], asks: ["turn", "log r1"], reads: "Hello and more" },
  { name: "the page has more than the log, which closes without its end", replies: [gives(longer), gives(part)], asks: ["turn", "log r1"], reads: "Hello and more" },
  { name: "it breaks, and the page has more than the log, which closes without its end", replies: [breaksAfter(longer), gives(part)], asks: ["turn", "log r1"], reads: "Hello and more" },
  { name: "the page has words, and the log breaks right after its start", replies: [gives(part), breaksAfter([started])], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "the page has words, and the person stops right after the start of the log", replies: [gives(part), stopsAfter([started])], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "the page has words and a card, and the log breaks before the card", replies: [gives([...part, ownCard[1]!]), breaksAfter(part)], asks: ["turn", "log r1"], reads: `Hello + ${drawnCard}` },
  { name: "the log has a card more, and breaks", replies: [gives(part), breaksAfter([...part, ownCard[1]!])], asks: ["turn", "log r1"], reads: `Hello + ${drawnCard}` },
  { name: "the log has more words and a card, and breaks", replies: [gives(part), breaksAfter([...longer, ownCard[1]!])], asks: ["turn", "log r1"], reads: `Hello and more + ${drawnCard}` },
  // A log with its start and its end is the answer of the server, also when it says other words.
  { name: "the log says other words, and breaks", replies: [gives(longer), breaksAfter(otherWords)], asks: ["turn", "log r1"], reads: "Hello and more" },
  { name: "the log says other words, and has its end", replies: [gives(longer), gives([...otherWords, end])], asks: ["turn", "log r1"], reads: { one: `Good morning to you + ${otherNow}`, several: "Good morning to you" } },
  { name: "white space came, and the log cannot be read", replies: [gives(blank), refuses(404)], asks: ["turn", "log r1"], reads: `error: ${error}` },
  { name: "it breaks after white space, and so does the log after a part", replies: [breaksAfter(blank), breaksAfter(part)], asks: ["turn", "log r1"], reads: "Hello" },
  { name: "a card came, and the log breaks before it", replies: [gives(ownCard), breaksAfter([started])], asks: ["turn", "log r1"], reads: `error: ${error} + ${drawnCard}` },
  { name: "a card came, and the log breaks after a part, before the card", replies: [gives(ownCard), breaksAfter(part)], asks: ["turn", "log r1"], reads: `Hello + ${drawnCard}` },
  { name: "a step came, and the log cannot be read", replies: [gives(tool), refuses(404)], asks: ["turn", "log r1"], reads: `${used} + error: ${error}` },
  { name: "it breaks after a step, and the log cannot be read", replies: [breaksAfter(tool), refuses(404)], asks: ["turn", "log r1"], reads: `${used} + error: network error` },
  // Sources stay without words where a finished answer shows them, and not beside two readings that broke.
  { name: "only the start came, and the log breaks after a step with sources", replies: [gives([started]), breaksAfter([...tool.slice(1), sources])], asks: ["turn", "log r1"], reads: { one: SOURCE, several: `${used} + ${ERR}` } },
  { name: "it breaks after the start, and so does the log after a step with sources", replies: [breaksAfter([started]), breaksAfter([...tool.slice(1), sources])], asks: ["turn", "log r1"], reads: `${used} + error: network error` },
  { name: "a step with sources came, and the log is gone", replies: [gives([...tool, sources]), gives([])], asks: ["turn", "log r1"], reads: { one: SOURCE, several: `${used} + ${ERR}` } },
  { name: "a step with sources came, and the log breaks before the sources", replies: [gives([...tool, sources]), breaksAfter(tool)], asks: ["turn", "log r1"], reads: { one: SOURCE, several: `${used} + ${ERR}` } },
  {
    name: "the log has only the end of a step that changes a widget", replies: [gives([started, changesWidget[0]!]), gives([changesWidget[1]!, end])],
    asks: ["turn", "log r1"], reads: `${used} + error: ${error} + ${refreshedOnce}`,
  },
  // As before.
  { name: "as before: it breaks after a part, and so does the log", replies: [breaksAfter(part), breaksAfter(part)], asks: ["turn", "log r1"], reads: "error: network error" },
  { name: "as before: it breaks after a part, and the log has the answer", replies: [breaksAfter(part), gives(whole)], asks: ["turn", "log r1"], reads: "Hello" },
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

/** The words, the errors, the cards, the sources and the line on the steps that the list draws, in
 *  their order on the page. */
function readPage(messages: UiMessage[], several: boolean): string {
  if (messages.length === 0) return "no message";
  expect(messages).toHaveLength(1);
  const { container, unmount } = render(<ChatMessagesView {...view(messages, several)} />);
  const drawn = [...container.querySelectorAll("button, [data-embed-content], [data-chat-error-card] p + p, [data-view-type], [data-agent-run-slot], ol a")].map((element) =>
    element.matches("button") ? /^Used .*/.exec(element.textContent ?? "")?.[0] :
    element.matches("[data-agent-run-slot]") ? `card of the run ${element.getAttribute("data-agent-run-slot")}` :
    `${element.matches("p") ? "error: " : element.matches("[data-view-type]") ? "card: " : element.matches("a") ? "source: " : ""}${element.textContent?.trim()}`);
  unmount();
  return drawn.filter(Boolean).join(" + ") || "an empty message";
}

/** One turn with these replies, until the page is at rest. */
async function play(replies: Reply[], several: boolean, { options, stops }: { options?: typeof publicWindow; stops?: boolean } = {}) {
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
    return replies[asks.length - 1](stop);
  });
  let messages: UiMessage[] = [];
  let refreshed = 0;
  let other = false;
  const typing: boolean[] = [];
  const turn = driveAssistantChatTurn({
    threadId: "th1", assistantId: "a1", messages: [], slack: several, signal: stop.signal, ...options,
    ui: {
      updateMessages: (change) => {
        const before = messages[0]?.content ?? "";
        messages = change(messages);
        other ||= !messages[0]!.content.startsWith(before);
      },
      setTypingIndicator: (on) => { typing.push(on); },
      isWidgetRefreshTool: (name) => name === "change_widget",
      onWidgetRefresh: () => { refreshed += 1; },
    },
  });
  await vi.advanceTimersByTimeAsync(3000);
  await turn;
  expect(typing).toEqual(several ? [true, false] : []);
  return { asks, reads: readPage(messages, several) + (refreshed === 1 ? ` + ${refreshedOnce}` : "") + (other ? ` + ${otherNow}` : "") };
}

const LAYOUTS = [{ layout: "one", several: false }, { layout: "several", several: true }] as const;

describe("a turn whose stream gives no event (cinatra#7964)", () => {
  it.each(LAYOUTS)("shows what its log gives, or an error: $layout", async ({ layout, several }) => {
    vi.useFakeTimers();
    const found: unknown[] = [];
    for (const { name, replies, ...how } of CASES) found.push({ name, ...(await play(replies, several, how)) });
    expect(found).toEqual(CASES.map(({ name, asks, reads }) => ({ name, asks, reads: typeof reads === "string" ? reads : reads[layout] })));
  });
});

const logCard = { type: "DATA_PART", data: { viewType: "log_card" } } as unknown as AgUiEvent;
const cardAtStep: Events = [...tool.slice(1), { ...logCard, toolCallId: "t1" } as AgUiEvent];
const LAST = "last paragraph";
const BROKE = "error: network error";
const FAILED = "error: The assistant failed.";
const RUN = "card of the run x9";
const LOG_CARD = drawnCard.replace("a_card", "log_card");
type Cell = (typeof CASES)[number]["reads"];
/** What the page had when the response closed or broke. The last one has words of its own. */
const PAGE: Events[] = [[], [started, { type: "TEXT_MESSAGE_START", messageId: "m1" }], tool, ownCard, part];
/** Two more pages without words, for the logs that say something about them. */
const MORE = {
  /** A step that started a run, and a card at this step. Both layouts draw the run and the card. */
  run: [
    started, { type: "TOOL_CALL_START", toolCallId: "t1", toolCallName: "agent_run" }, ...cardAtStep.slice(1),
    { type: "DATA_PART", data: { kind: "agent_run", toolCallId: "t1", runId: "x9" } } as unknown as AgUiEvent,
  ] as Events,
  sources: [...tool, sources],
};
/** What the log of a long answer has after its lost start. */
const LOST_START: Array<{
  name: string; log: Reply; reads: [nothing: Cell, start: Cell, step: Cell, card: Cell, wordsClosed: Cell, wordsBroke: Cell];
  run?: Cell; sources?: [closed: Cell, broke: Cell];
}> = [
  { name: "its end", log: gives([...withoutStart, end]), reads: [LAST, LAST, { one: LAST, several: `${used} + ${LAST}` }, `${LAST} + ${drawnCard}`, "Hello", "Hello"] },
  { name: "nothing more, and it breaks", log: breaksAfter(withoutStart), reads: [LAST, LAST, { one: LAST, several: `${used} + ${LAST}` }, `${LAST} + ${drawnCard}`, "Hello", BROKE] },
  { name: "an error", log: gives([...withoutStart, endedBadly[1]!]), reads: [FAILED, FAILED, `${used} + ${FAILED}`, `${FAILED} + ${drawnCard}`, FAILED, FAILED] },
  {
    name: "a card", log: gives([...withoutStart, logCard, end]),
    reads: [`${LAST} + ${LOG_CARD}`, `${LAST} + ${LOG_CARD}`, { one: `${LAST} + ${LOG_CARD}`, several: `${used} + ${LAST} + ${LOG_CARD}` }, `${LAST} + ${drawnCard} + ${LOG_CARD}`, `Hello + ${LOG_CARD}`, `Hello + ${LOG_CARD}`],
  },
  {
    name: "a card, and it breaks", log: breaksAfter([...withoutStart, logCard]),
    reads: [`${LAST} + ${LOG_CARD}`, `${LAST} + ${LOG_CARD}`, { one: `${LAST} + ${LOG_CARD}`, several: `${used} + ${LAST} + ${LOG_CARD}` }, `${LAST} + ${drawnCard} + ${LOG_CARD}`, `Hello + ${LOG_CARD}`, `${BROKE} + ${LOG_CARD}`],
  },
  {
    name: "a card, and the person presses stop", log: stopsAfter([...withoutStart, logCard]),
    reads: [`${LAST} + ${LOG_CARD}`, `${LAST} + ${LOG_CARD}`, { one: `${LAST} + ${LOG_CARD}`, several: `${used} + ${LAST} + ${LOG_CARD}` }, `${LAST} + ${drawnCard} + ${LOG_CARD}`, `Hello + ${LOG_CARD}`, `${BROKE} + ${LOG_CARD}`],
  },
  {
    name: "the card that the page can have already", log: gives([...withoutStart, ownCard[1]!, end]),
    reads: [`${LAST} + ${drawnCard}`, `${LAST} + ${drawnCard}`, { one: `${LAST} + ${drawnCard}`, several: `${used} + ${LAST} + ${drawnCard}` }, `${LAST} + ${drawnCard}`, `Hello + ${drawnCard}`, `Hello + ${drawnCard}`],
  },
  {
    // With several assistants the list draws no card of a step, also in a finished answer.
    name: "a card at a step", log: gives([...withoutStart, ...cardAtStep, end]),
    reads: [
      { one: `${LAST} + ${LOG_CARD}`, several: `${used} + ${LAST}` }, { one: `${LAST} + ${LOG_CARD}`, several: `${used} + ${LAST}` }, { one: `${LOG_CARD} + ${LAST}`, several: `${used} + ${LAST}` },
      { one: `${LAST} + ${LOG_CARD} + ${drawnCard}`, several: `${used} + ${LAST} + ${drawnCard}` }, { one: `Hello + ${LOG_CARD}`, several: `${used} + Hello` }, { one: `Hello + ${LOG_CARD}`, several: `${used} + Hello` },
    ],
  },
  {
    // The page can know the step. With several assistants the card is one of the message all the same.
    name: "a card of a step whose start it lost", log: gives([cardAtStep[2]!, cardAtStep[1]!, ...withoutStart, end]),
    reads: [
      `${LAST} + ${LOG_CARD}`, `${LAST} + ${LOG_CARD}`, { one: `${LOG_CARD} + ${LAST}`, several: `${used} + ${LAST} + ${LOG_CARD}` },
      `${LAST} + ${drawnCard} + ${LOG_CARD}`, `Hello + ${LOG_CARD}`, `Hello + ${LOG_CARD}`,
    ],
    // The page has this card at the step of a run already: it stands there once.
    run: { one: `${RUN} + ${LOG_CARD} + ${LAST}`, several: `${used} + ${LAST} + ${RUN} + ${LOG_CARD}` },
  },
  {
    name: "a run", log: gives([...withoutStart, ...ownRun, end]),
    reads: [
      { one: `${LAST} + ${RUN}`, several: `${used} + ${LAST} + ${RUN}` }, { one: `${LAST} + ${RUN}`, several: `${used} + ${LAST} + ${RUN}` }, { one: `${LAST} + ${RUN}`, several: `Used 2 tools + ${LAST} + ${RUN}` },
      { one: `${LAST} + ${RUN} + ${drawnCard}`, several: `${used} + ${LAST} + ${RUN} + ${drawnCard}` }, { one: `Hello + ${RUN}`, several: `${used} + Hello + ${RUN}` }, { one: `Hello + ${RUN}`, several: `${used} + Hello + ${RUN}` },
    ],
  },
  {
    name: "a step that changes a widget", log: gives([...withoutStart, ...changesWidget, end]),
    reads: [
      { one: `${LAST} + ${refreshedOnce}`, several: `${used} + ${LAST} + ${refreshedOnce}` }, { one: `${LAST} + ${refreshedOnce}`, several: `${used} + ${LAST} + ${refreshedOnce}` }, { one: `${LAST} + ${refreshedOnce}`, several: `Used 2 tools + ${LAST} + ${refreshedOnce}` },
      { one: `${LAST} + ${drawnCard} + ${refreshedOnce}`, several: `${used} + ${LAST} + ${drawnCard} + ${refreshedOnce}` }, { one: `Hello + ${refreshedOnce}`, several: `${used} + Hello + ${refreshedOnce}` }, { one: `Hello + ${refreshedOnce}`, several: `${used} + Hello + ${refreshedOnce}` },
    ],
  },
  // The middle of a message is never shown: nobody can say what stood before it.
  {
    name: "no whole paragraph, and its end", log: gives([...middle, end]), reads: [ERR, ERR, `${used} + ${ERR}`, drawnCard, "Hello", "Hello"],
    // With several assistants the list draws no sources without words, so the error stands there.
    sources: [{ one: SOURCE, several: `${used} + ${ERR}` }, { one: SOURCE, several: `${used} + ${BROKE}` }],
  },
  {
    name: "no whole paragraph, and it breaks", log: breaksAfter(middle), reads: [ERR, ERR, `${used} + ${ERR}`, `${ERR} + ${drawnCard}`, "Hello", BROKE],
    sources: [{ one: SOURCE, several: `${used} + ${ERR}` }, `${used} + ${BROKE}`],
  },
  {
    name: "no whole paragraph, a card, and it breaks", log: breaksAfter([...middle, logCard]),
    reads: [`${ERR} + ${LOG_CARD}`, `${ERR} + ${LOG_CARD}`, `${used} + ${ERR} + ${LOG_CARD}`, `${ERR} + ${drawnCard} + ${LOG_CARD}`, `Hello + ${LOG_CARD}`, `${BROKE} + ${LOG_CARD}`],
  },
  {
    name: "no whole paragraph, and a step with its sources", log: gives([...middle, ...tool.slice(1), sources, end]),
    reads: [{ one: SOURCE, several: `${used} + ${ERR}` }, { one: SOURCE, several: `${used} + ${ERR}` }, { one: SOURCE, several: `${used} + ${ERR}` }, { one: `${drawnCard} + ${SOURCE}`, several: `${used} + ${drawnCard}` }, { one: `Hello + ${SOURCE}`, several: `${used} + Hello + ${SOURCE}` }, { one: `Hello + ${SOURCE}`, several: `${used} + Hello + ${SOURCE}` }],
  },
  { name: "no whole paragraph, and sources without their step", log: gives([...middle, sources, end]), reads: [ERR, ERR, { one: SOURCE, several: `${used} + ${ERR}` }, drawnCard, `Hello + ${SOURCE}`, `Hello + ${SOURCE}`] },
];

describe("a long answer whose log lost its start (cinatra#7964)", () => {
  it.each(LAYOUTS)("adds the log to what the page has, and its words to a page without words: $layout", async ({ layout, several }) => {
    vi.useFakeTimers();
    const found: unknown[] = [];
    for (const { name, log, run, sources: cited } of LOST_START) for (const [how, response] of [["closed", gives], ["broke", breaksAfter]] as const) {
      const reads: string[] = [];
      for (const had of [...PAGE, ...(run ? [MORE.run] : []), ...(cited ? [MORE.sources] : [])]) {
        // The header names the run only for the page that has no event.
        const turn = await play([response(had, had.length ? {} : named), log], several);
        expect(turn.asks).toEqual(["turn", "log r1"]);
        reads.push(turn.reads);
      }
      found.push({ name, how, reads });
    }
    const cells = (reads: Cell[]) => reads.map((cell) => (typeof cell === "string" ? cell : cell[layout]));
    // After an event the page names the error of the connection, and not its own.
    const broken = (read: string, page: number) => (page ? read.replace(ERR, BROKE) : read);
    expect(found).toEqual(LOST_START.flatMap(({ name, reads: [nothing, start, step, card, closed, broke], run, sources: cited = [] }) => [
      { name, how: "closed", reads: cells([nothing, start, step, card, closed, ...(run ? [run] : []), ...cited.slice(0, 1)]) },
      { name, how: "broke", reads: cells([nothing, start, step, card, broke, ...(run ? [run] : []), ...cited.slice(1)]).map(broken) },
    ]));
  });
});
