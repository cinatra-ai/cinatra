// cinatra#7964: an answer stores its own end, and the response to the page only reads its log.
// Each case runs the real response with its real run. The log, the reading of it and the
// database are small ones of this file, so that each can refuse, fall silent or be slow.
import { access } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ claimAnswer: vi.fn(), renewAnswer: vi.fn(), endAnswer: vi.fn() }));
const log = vi.hoisted(() => ({ xaddRunEvent: vi.fn(), expireRunStream: vi.fn() }));
const reading = vi.hoisted(() => ({ subscribeToAgUiEventsWithId: vi.fn() }));
vi.mock("@/lib/assistant-answer-store", () => ({ ANSWER_RENEW_MS: 3_000, ...store }));
vi.mock("@/lib/assistant-thread-store", () => ({
  // The route wrote the row of an answer with this before the claim.
  appendAssistantTurn: () => ({ id: "turn-1" }),
  bindThreadContainerIfUnbound: vi.fn(), createAssistantThread: vi.fn(), freezeAssistantThreadAssignmentScopeIfAbsent: vi.fn(),
  getAssistantThread: vi.fn(), touchAssistantThread: vi.fn(),
}));
vi.mock("@/lib/chat-thread-store", () => ({ isActorTeamMemberForChat: vi.fn(), readChatThreadOwnershipById: vi.fn() }));
vi.mock("@cinatra-ai/a2a", () => log);
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => reading);

import { streamAgUiChatTurn } from "@/lib/assistant-runtime/ag-ui-stream-route";

type Event = { type: string; delta?: string; message?: string };
type End = { status: string; content?: { content: string } };

const FAILED = "error(The assistant stream failed. Please try again.)";
/** Each step, and what it brings: first what the server does, in its order, then what the page gets.
 *  The events that only frame a text are left out, except where they take time. So are the
 *  renewals, except where they are the point. */
const CASES: Array<[name: string, steps: Array<[step: string, server: string, page: string]>]> = [
  // The end is stored, and then heard.
  ["a whole answer", [
    ["asks", "log begin", "begin"],
    ["says Hi", "log Hi", "Hi"],
    ["is done", "row completed Hi, log end, expire", "end, closed"],
  ]],
  ["an assistant that returns without a word for its end", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"],
    ["returns", "row completed Hi, log end, expire", "end, closed"],
  ]],
  ["an answer without a word", [["asks", "log begin", "begin"], ["is done", "row completed, log end, expire", "end, closed"]]],
  ["an assistant that fails after a word", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"],
    ["fails", "log error(It broke), row error Hi, expire", "error(It broke), closed"],
  ]],
  ["an assistant that fails before a word", [
    ["asks", "log begin", "begin"], ["fails", "log error(It broke), row error, expire", "error(It broke), closed"],
  ]],
  // The database.
  ["the database refuses the text", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], ["the database refuses a text", "", ""],
    ["is done", `no row completed Hi, row error, log ${FAILED}, expire`, `${FAILED}, closed`],
  ]],
  ["the database refuses the text of an answer that failed", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], ["the database refuses a text", "", ""],
    ["fails", "log error(It broke), no row error Hi, row error, expire", "error(It broke), closed"],
  ]],
  ["the database refuses the text, and needs 20 seconds to say so", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], ["the database refuses a text late", "", ""],
    ["is done", "", ""], ["19 s", "", ""], ["1 s", `no row completed Hi, row error, log ${FAILED}, expire`, `${FAILED}, closed`],
  ]],
  // The data is refused, or its size: so it will be again.
  ...["22P02", "22P05", "54000"].map((code): (typeof CASES)[number] => [`the database says ${code} to the text`, [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], [`the database says ${code} once`, "", ""],
    ["is done", `no row completed Hi, row error, log ${FAILED}, expire`, `${FAILED}, closed`],
  ]]),
  // Anything else can go away.
  ...["57P01", "40P01", "23503"].map((code): (typeof CASES)[number] => [`the database says ${code} to the text`, [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], [`the database says ${code} once`, "", ""],
    ["is done", "no row completed Hi", ""], ["2 s", "row completed Hi, log end, expire", "end, closed"],
  ]]),
  ["the database cannot be reached for three seconds", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], ["the database is away", "", ""],
    ["is done", "no row completed Hi", ""], ["2 s", "no row completed Hi", ""], ["the database is back", "", ""],
    ["1 s", "", ""], ["1 s", "row completed Hi, log end, expire", "end, closed"],
  ]],
  ["the database takes the end, and its reply is lost", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], ["the next reply of the database is lost", "", ""],
    ["is done", "row completed Hi", ""], ["2 s", "row completed Hi, log end, expire", "end, closed"],
  ]],
  ["the database stays away", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], ["the database is away", "", ""],
    ["is done", "no row completed Hi", ""], ["2 s", "no row completed Hi", ""],
    ["2 s", `no row completed Hi, no row error, log ${FAILED}, expire`, `${FAILED}, closed`],
  ]],
  ["the database stays away, and the answer has no word", [
    ["asks", "log begin", "begin"], ["the database is away", "", ""],
    ["is done", "no row completed", ""], ["2 s", "no row completed", ""],
    ["2 s", `no row completed, log ${FAILED}, expire`, `${FAILED}, closed`],
  ]],
  ["the database does not reply", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], ["the database is silent", "", ""],
    ["is done", "", ""], ["30 s", "no row completed Hi", ""], ["32 s", "no row completed Hi", ""],
    ["32 s", "no row completed Hi", ""], ["30 s", `no row error, log ${FAILED}, expire`, `${FAILED}, closed`],
  ]],
  ["the conversation is deleted while its answer runs", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], ["the conversation is deleted", "", ""],
    ["is done", `nowhere completed Hi, log ${FAILED}, expire`, `${FAILED}, closed`],
  ]],
  ["the conversation is deleted while its answer runs, and the answer fails", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], ["the conversation is deleted", "", ""],
    ["fails", "log error(It broke), nowhere error Hi, expire", "error(It broke), closed"],
  ]],
  // The log.
  ["a slow log takes six seconds for each event, and nothing is lost", [
    ["the log is slow", "", ""], ["asks", "", ""], ["says A", "", ""], ["is done", "", ""],
    ["6 s", "log begin", "begin"], ["6 s", "log (text", ""], ["6 s", "log A", "A"],
    ["6 s", "log text), row completed A", ""], ["6 s", "log end, expire", "end, closed"],
  ]],
  ["the process stands still while the log takes its time, and that does not count", [
    ["asks", "log begin", "begin"], ["the log takes 10.5 s once", "", ""], ["says A", "", ""], ["9 s", "", ""],
    ["the process stands still for 10 s", "", ""], ["1 s", "", ""], ["1 s", "log A", "A"],
    ["is done", "row completed A, log end, expire", "end, closed"],
  ]],
  ["the log refuses a word, and the assistant does not listen", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the log refuses", "", ""],
    ["says B", "no log B, told to stop, row error AB, expire", `${FAILED}, closed`],
    ["says C", "", ""], ["is done", "", ""],
  ]],
  ["the log does not reply to a word, and the assistant does not listen", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the log is silent", "", ""],
    ["says B", "", ""], ["9 s", "", ""],
    ["1 s", "told to stop, row error AB, expire", `${FAILED}, closed`],
    ["is done", "", ""],
  ]],
  ["the log takes a word too late, and nothing happens twice", [
    ["asks", "log begin", "begin"], ["the log takes 12 s", "", ""], ["says A", "", ""], ["9 s", "", ""],
    ["1 s", "told to stop, row error A, expire", `${FAILED}, closed`],
    ["2 s", "log (text, expire", ""], ["is done", "", ""],
  ]],
  ["the log takes the first event too late: it is told again how long it is kept", [
    ["the log takes 12 s", "", ""], ["asks", "", ""], ["9 s", "", ""],
    ["1 s", "told to stop, row error, expire", `${FAILED}, closed`],
    ["2 s", "log begin, expire", ""], ["is done", "", ""],
  ]],
  ["the log refuses the end of a text, before the word for a failure", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the log refuses", "", ""],
    ["fails", "no log text), told to stop, row error A, expire", `${FAILED}, closed`],
  ]],
  ["the log refuses the word for a failure", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the log refuses an error", "", ""],
    ["fails", "no log error(It broke), told to stop, row error A, expire", `${FAILED}, closed`],
  ]],
  ["the log does not reply to the word for a failure", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the log is silent at an error", "", ""],
    ["fails", "", ""], ["9 s", "", ""], ["1 s", "told to stop, row error A, expire", `${FAILED}, closed`],
  ]],
  ["the database refuses the text, and the log refuses the word for that", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the database refuses a text", "", ""], ["the log refuses an error", "", ""],
    ["is done", `no row completed A, row error, no log ${FAILED}, expire`, `${FAILED}, closed`],
  ]],
  ["the log refuses a word, and the database stays away", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the log refuses", "", ""], ["the database is away", "", ""],
    ["says B", "no log B, told to stop, no row error AB", ""], ["2 s", "no row error AB", ""],
    ["2 s", "no row error AB, no row error, expire", `${FAILED}, closed`],
  ]],
  ["the log refuses a word of an answer that is done", [
    ["asks", "log begin", "begin"], ["the log refuses", "", ""],
    ["says A and is done", "no log (text, told to stop, row error A, expire", `${FAILED}, closed`],
  ]],
  ["the log refuses the word for the end", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the log refuses the end", "", ""],
    ["is done", "row completed A, no log end, expire", `${FAILED}, closed`],
  ]],
  ["the log does not reply to the word for the end", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the log is silent at the end", "", ""],
    ["is done", "row completed A", ""], ["9 s", "", ""], ["1 s", "expire", `${FAILED}, closed`],
  ]],
  ["the log does not reply when it is told how long it is kept", [
    ["asks", "log begin", "begin"], ["the log is silent at its limit", "", ""],
    ["is done", "row completed, log end, no expire", "end, closed"],
  ]],
  // The reading of the page.
  ["the reading breaks, and goes on after its last event", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the reading breaks", "", ""],
    ["says B", "log B", ""], ["1 s", "", "B"],
    ["says C", "log C", "C"], ["is done", "row completed ABC, log end, expire", "end, closed"],
  ]],
  ["the reading ends because the assistant was silent for long", [
    ["asks", "log begin", "begin"], ["the reading ends", "", ""], ["1 s", "", ""],
    ["says A", "log A", "A"], ["is done", "row completed A, log end, expire", "end, closed"],
  ]],
  ["the reading breaks just before the end", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the reading breaks", "", ""],
    ["is done", "row completed A, log end, expire", ""], ["1 s", "", "end, closed"],
  ]],
  ["no reading works: the answer is stored, and the page reads the log itself", [
    ["each reading breaks", "", ""], ["asks", "log begin", ""], ["says A", "log A", ""],
    ["is done", "row completed A, log end, expire", ""], ["9 s", "", ""], ["1 s", "", "closed"],
  ]],
  ["the reading hangs", [
    ["the reading hangs", "", ""], ["asks", "log begin", ""], ["says A", "log A", ""],
    ["is done", "row completed A, log end, expire", ""], ["9 s", "", ""], ["1 s", "", "closed"],
  ]],
  ["the reading hangs, and the log refuses a word", [
    ["the reading hangs", "", ""], ["asks", "log begin", ""], ["the log refuses", "", ""],
    ["says A", "no log (text, told to stop, row error A, expire", `${FAILED}, closed`],
  ]],
  ["a slow reading takes six seconds for each event, and gets all of them", [
    ["the reading is slow", "", ""], ["asks", "log begin", ""], ["says A", "log A", ""], ["is done", "row completed A, log end, expire", ""],
    ["6 s", "", "begin"], ["6 s", "", ""], ["6 s", "", "A"], ["6 s", "", ""], ["6 s", "", "end, closed"],
  ]],
  ["a slow reading hangs in the middle, and gets ten seconds from its last event", [
    ["the reading is slow", "", ""], ["asks", "log begin", ""], ["says A", "log A", ""], ["is done", "row completed A, log end, expire", ""],
    ["6 s", "", "begin"], ["6 s", "", ""], ["6 s", "", "A"], ["the reading hangs", "", ""], ["6 s", "", ""], ["9 s", "", ""], ["1 s", "", "closed"],
  ]],
  // The page goes away. The answer is told to stop, and ends when its assistant does.
  ...["its request breaks", "it closes its stream"].flatMap((goes): typeof CASES => [
    [`the page goes away, and the assistant listens: ${goes}`, [
      ["asks", "log begin", "begin"], ["says A", "log A", "A"], [goes, "gives up its place, told to stop", "closed"],
      ["1 s", "", ""], ["fails", "log error(It broke), row error A, expire", ""],
    ]],
    [`the page goes away, and the assistant does not listen: ${goes}`, [
      ["asks", "log begin", "begin"], ["says A", "log A", "A"], [goes, "gives up its place, told to stop", "closed"],
      ["says B", "log B", ""], ["is done", "row completed AB, log end, expire", ""],
    ]],
    [`the page goes away while its reading hangs: ${goes}`, [
      ["the reading hangs", "", ""], ["asks", "log begin", ""], [goes, "gives up its place, told to stop", "closed"],
      ["says B", "log B", ""], ["is done", "row completed B, log end, expire", ""],
    ]],
    [`the page goes away, and then the log refuses a word: ${goes}`, [
      ["asks", "log begin", "begin"], [goes, "gives up its place, told to stop", "closed"], ["the log refuses", "", ""],
      ["says A", "no log (text, row error A, expire", ""],
    ]],
  ]),
  ["the page goes away during the look that gets the place", [
    ["its request breaks", "", ""], ["asks", "log begin, gives up its place, log error(This operation was aborted), row error, expire", "closed"],
  ]],
  // The place in the conversation.
  ["an answer renews its place, and not after its end", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["3 s", "renewed", ""], ["3 s", "renewed", ""],
    ["is done", "row completed, log end, expire", "end, closed"], ["6 s", "", ""],
  ]],
  ["a renewal that fails costs nothing", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["the renewals fail", "", ""], ["3 s", "not renewed", ""],
    ["the renewals work", "", ""], ["3 s", "renewed", ""], ["says A", "log A", "A"], ["is done", "row completed A, log end, expire", "end, closed"],
  ]],
  ["the renewals get no reply: after five seconds the next one does not wait for it", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["the renewals hang", "", ""],
    ["3 s", "asked to renew", ""], ["3 s", "", ""], ["3 s", "asked to renew", ""], ["3 s", "", ""],
    ["the renewals work", "", ""], ["3 s", "renewed", ""], ["3 s", "renewed", ""],
    ["is done", "row completed, log end, expire", "end, closed"],
  ]],
  ["the answer was closed while its server stood still, and its assistant does not listen", [
    ["asks", "log begin", "begin"], ["says A", "log A", "A"], ["the answer is closed", "", ""],
    ["3 s", `told to stop, log ${FAILED}, nowhere error A, expire`, `${FAILED}, closed`],
    ["says B", "", ""], ["is done", "", ""],
  ]],
  ["the place is renewed while the end is given again", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], ["2 s", "", ""], ["the database is away", "", ""],
    ["is done", "no row completed Hi", ""], ["the renewals work", "", ""], ["the database is back", "", ""],
    ["2 s", "renewed, row completed Hi, log end, expire", "end, closed"], ["6 s", "", ""],
  ]],
  ["a renewal finds the stored end before its reply was given again", [
    ["asks", "log begin", "begin"], ["says Hi", "log Hi", "Hi"], ["2 s", "", ""], ["the next reply of the database is lost", "", ""],
    ["is done", "row completed Hi", ""], ["2 s", "told to stop, row completed Hi, log end, expire", "end, closed"],
  ]],
  ["the page goes away, and the database does not hear it at once", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["the renewals fail", "", ""],
    ["its request breaks", "does not give up its place, told to stop", "closed"], ["the renewals work", "", ""],
    ["3 s", "gives up its place", ""], ["says A", "log A", ""], ["is done", "row completed A, log end, expire", ""],
  ]],
  // The question before the model and before each tool: may the answer go on?
  ["it may go on, and the question renews its place", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["asks to go on", "renewed, may go on", ""],
    ["asks to go on", "renewed, may go on", ""],
  ]],
  ["it may not go on after its answer was closed", [
    ["asks", "log begin", "begin"], ["the answer is closed", "", ""],
    ["asks to go on", `told to stop, log ${FAILED}, may not go on (assistant answer closed), nowhere error, expire`, `${FAILED}, closed`],
  ]],
  ["it may not go on after its page went away, and nobody asks the database", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["its request breaks", "gives up its place, told to stop", "closed"],
    ["asks to go on", "may not go on (assistant chat request aborted)", ""],
  ]],
  ["it may not go on when its page goes away while the question is open", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["the renewals take 2 s", "", ""], ["asks to go on", "", ""], ["1 s", "", ""],
    ["its request breaks", "told to stop", "closed"], ["1 s", "renewed, may not go on (assistant chat request aborted)", ""], ["1 s", "gives up its place", ""],
  ]],
  ["it may not go on when its log breaks while the question is open", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["the renewals take 2 s", "", ""], ["asks to go on", "", ""], ["the log refuses", "", ""],
    ["says A", "no log (text, told to stop, row error A, expire", `${FAILED}, closed`], ["2 s", "may not go on (assistant chat durable publish failed)", ""],
  ]],
  ["it asks again after a question that failed", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["the renewals fail", "", ""], ["asks to go on", "not renewed", ""],
    ["the renewals work", "", ""], ["1 s", "renewed, may go on", ""],
  ]],
  ["it asks again when its process stood still before it read the yes", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["the process stands still after the next renewal", "", ""],
    ["asks to go on", "renewed", ""], ["1 s", "renewed, may go on", ""],
  ]],
  ["it may not go on when its answer was closed while the process stood still in front of a yes", [
    ["renewals count", "", ""], ["asks", "log begin", "begin"], ["the process stands still after the next renewal", "", ""],
    ["asks to go on", "renewed", ""], ["the answer is closed", "", ""],
    ["1 s", `told to stop, log ${FAILED}, may not go on (assistant answer closed), nowhere error, expire`, `${FAILED}, closed`],
  ]],
  ["it may not go on when the database says nothing for 24 seconds", [
    ["asks", "log begin", "begin"], ["the renewals hang", "", ""], ["asks to go on", "asked to renew", ""],
    // Each question, and each renewal that does not wait for one any more.
    ["23 s", Array(6).fill("asked to renew").join(", "), ""], ["1 s", "asked to renew, may not go on (The assistant could not go on. Please try again.)", ""],
  ]],
];

type Asked = Parameters<typeof streamAgUiChatTurn>[0];
const ask = (runProducer: Asked["runProducer"], signal?: AbortSignal) => streamAgUiChatTurn({
  request: new Request("https://app.test/api/assistants/chat", { method: "POST", signal }),
  threadId: "t-1", mirrorOrgId: null, needsStructuredRow: false, checked: { ownerUserId: "u-1", teamId: null }, userId: "u-1", isAdmin: false,
  container: { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null } as Asked["container"], runProducer,
});

/** Plays one case, and gives what each step brought. */
async function play(steps: string[]): Promise<Array<[string, string, string]>> {
  const kept: Event[] = [];
  /** The readings that are open. */
  const readings = new Set<AbortSignal>();
  const page = new AbortController();
  const does = { append: "takes", reads: "well", expires: true, rows: "takes", renews: "well", counts: false };
  const clock = performance.now.bind(performance);
  let stoodStill = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock() + stoodStill);
  let server: string[] = [];
  let gets: string[] = [];
  let woken: Array<() => void> = [];
  const wake = () => { for (const go of woken.splice(0)) go(); };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** One word for an event. The frame of a text counts only where the log is slow or refuses. */
  const name = ({ type, delta, message }: Event) => ({
    RUN_STARTED: "begin", RUN_FINISHED: "end", RUN_ERROR: `error(${message})`, TEXT_MESSAGE_START: "(text", TEXT_MESSAGE_END: "text)",
  })[type] ?? delta ?? type;
  const frames = (event: Event) => /^TEXT_MESSAGE_(START|END)$/.test(event.type);

  log.xaddRunEvent.mockImplementation(async (_run: string, event: Event) => {
    const end = event.type === "RUN_FINISHED";
    const error = event.type === "RUN_ERROR";
    if (does.append === "silent" || (does.append === "silent at the end" && end) || (does.append === "silent at an error" && error)) await new Promise(() => {});
    if (does.append === "slow") await wait(6_000);
    if (does.append === "late") await wait(12_000);
    if (does.append === "late once") {
      does.append = "takes";
      await wait(10_500);
    }
    if (does.append === "refuses" || (does.append === "refuses the end" && end) || (does.append === "refuses an error" && error)) {
      server.push(`no log ${name(event)}`);
      throw new Error("redis away");
    }
    if (!frames(event) || ["slow", "late"].includes(does.append)) server.push(`log ${name(event)}`);
    kept.push(event);
    wake();
    return `${kept.length}-0`;
  });
  log.expireRunStream.mockImplementation(async () => {
    server.push(does.expires ? "expire" : "no expire");
    if (!does.expires) await new Promise(() => {});
  });
  reading.subscribeToAgUiEventsWithId.mockImplementation(async function* (_run: string, { signal, fromId }: { signal: AbortSignal; fromId?: string }) {
    let at = Number.parseInt(fromId ?? "0", 10);
    signal.addEventListener("abort", wake, { once: true });
    readings.add(signal);
    if (signal.aborted) gets.push("read again");
    try {
      for (;;) {
        if (does.reads === "never") throw new Error("redis away");
        if (does.reads === "hangs") await new Promise(() => {});
        if (signal.aborted) return;
        if (does.reads === "breaks" || does.reads === "ends") {
          const how = does.reads;
          does.reads = "well";
          if (how === "breaks") throw new Error("redis away");
          return;
        }
        if (at === kept.length) {
          await new Promise<void>((resolve) => { woken = [...woken, resolve]; });
          continue;
        }
        if (does.reads === "slow") await wait(6_000);
        const event = kept[at]!;
        at += 1;
        yield { id: `${at}-0`, event };
        if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") return;
      }
    } finally {
      readings.delete(signal);
    }
  });
  store.claimAnswer.mockResolvedValue({ kind: "started", runId: "r-1", turnId: "turn-1" });
  let ended = false;
  store.renewAnswer.mockImplementation(async (_run: string, { left }: { left: boolean }) => {
    if (does.renews === "hangs") server.push("asked to renew");
    if (does.renews === "hangs" || does.rows === "silent") await new Promise(() => {});
    if (does.renews === "slow") await wait(2_000);
    if (does.renews === "fails") server.push(left ? "does not give up its place" : "not renewed");
    if (does.renews === "fails" || does.rows === "away") throw new Error("the database is away");
    if (does.rows === "gone" || ended) return false;
    if (left) server.push("gives up its place");
    else if (does.counts) server.push("renewed");
    if (does.renews === "well, and the process stands still") {
      does.renews = "well";
      vi.setSystemTime(Date.now() + 30_000);
    }
    return true;
  });
  /** The row of the answer. False: it is not there, or somebody closed it. */
  const takes = ({ status, content }: End): boolean => {
    const end = [status, ...(content ? [content.content] : [])].join(" ");
    if (does.rows === "gone") return server.push(`nowhere ${end}`) === 0;
    const refused = does.rows.startsWith("refuses a text") && content !== undefined;
    if (refused || ["away", "silent"].includes(does.rows)) {
      server.push(`no row ${end}`);
      // Only a database that replies gives the error a code.
      throw Object.assign(new Error("the database did not take it"), refused ? { code: "22P05" } : {});
    }
    if (/^\w{5}$/.test(does.rows) && does.rows !== "takes") {
      const code = does.rows;
      does.rows = "takes";
      server.push(`no row ${end}`);
      throw Object.assign(new Error("the database did not take it"), { code });
    }
    server.push(`row ${end}`);
    ended = true;
    if (does.rows === "takes, and its reply is lost") {
      does.rows = "takes";
      throw new Error("Connection terminated unexpectedly");
    }
    return true;
  };
  store.endAnswer.mockImplementation(async (end: End) => {
    if (does.rows === "silent") await wait(30_000);
    if (does.rows === "refuses a text late" && end.content) await wait(20_000);
    return takes(end);
  });

  let send: (event: string, data: unknown) => void = () => {};
  let mayGoOn: () => Promise<void> = async () => {};
  let leaves: { well: () => void; badly: (reason: Error) => void } = { well: () => {}, badly: () => {} };
  let body: ReadableStreamDefaultReader<Uint8Array>;
  const asks = async () => {
    const response = await ask((say, signal, _identity, question = mayGoOn) => {
      [send, mayGoOn] = [say, question];
      signal.addEventListener("abort", () => server.push("told to stop"), { once: true });
      return new Promise<void>((well, badly) => { leaves = { well, badly }; });
    }, page.signal);
    body = response.body!.getReader();
    void (async () => {
      for (;;) {
        const { done, value } = await body.read();
        if (done) return void gets.push([...readings].every((signal) => signal.aborted) ? "closed" : "closed, and read further");
        for (const line of new TextDecoder().decode(value).split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const event = JSON.parse(line.slice(6)) as Event;
          if (!frames(event)) gets.push(name(event));
        }
      }
    })();
  };
  const done = () => { send("done", {}); leaves.well(); };
  const mode = (change: Partial<typeof does>) => () => { Object.assign(does, change); wake(); };
  const fixed: Record<string, () => unknown> = {
    asks,
    "is done": done,
    "says A and is done": () => { send("text", { content: "A" }); done(); },
    returns: () => leaves.well(),
    "asks to go on": () => void mayGoOn().then(() => server.push("may go on"), (err: Error) => server.push(`may not go on (${err.message})`)),
    fails: () => leaves.badly(new Error("It broke")),
    "its request breaks": () => page.abort(),
    "it closes its stream": () => body.cancel(),
    "the log refuses": mode({ append: "refuses" }),
    "the log is silent": mode({ append: "silent" }),
    "the log is slow": mode({ append: "slow" }),
    "the log takes 12 s": mode({ append: "late" }),
    "the log takes 10.5 s once": mode({ append: "late once" }),
    "the process stands still for 10 s": () => { stoodStill += 10_000; },
    "the log refuses the end": mode({ append: "refuses the end" }),
    "the log is silent at the end": mode({ append: "silent at the end" }),
    "the log refuses an error": mode({ append: "refuses an error" }),
    "the log is silent at an error": mode({ append: "silent at an error" }),
    "the log is silent at its limit": mode({ expires: false }),
    "the reading breaks": mode({ reads: "breaks" }),
    "the reading ends": mode({ reads: "ends" }),
    "each reading breaks": mode({ reads: "never" }),
    "the reading hangs": mode({ reads: "hangs" }),
    "the reading is slow": mode({ reads: "slow" }),
    "the database refuses a text": mode({ rows: "refuses a text" }),
    "the database refuses a text late": mode({ rows: "refuses a text late" }),
    "the database is away": mode({ rows: "away" }),
    "the database is back": mode({ rows: "takes" }),
    "the next reply of the database is lost": mode({ rows: "takes, and its reply is lost" }),
    "the database is silent": mode({ rows: "silent" }),
    "the conversation is deleted": mode({ rows: "gone" }),
    "the answer is closed": mode({ rows: "gone" }),
    "renewals count": mode({ counts: true }),
    "the renewals fail": mode({ renews: "fails" }),
    "the renewals hang": mode({ renews: "hangs" }),
    "the renewals work": mode({ renews: "well" }),
    "the renewals take 2 s": mode({ renews: "slow" }),
    "the process stands still after the next renewal": mode({ renews: "well, and the process stands still" }),
  };
  const found: Array<[string, string, string]> = [];
  for (const step of steps) {
    const [, words] = /^says (\w+)$/.exec(step) ?? [];
    const [, seconds] = /^(\d+) s$/.exec(step) ?? [];
    const [, code] = /^the database says (\w+) once$/.exec(step) ?? [];
    if (words) send("text", { content: words });
    else if (code) does.rows = code;
    else if (seconds) await vi.advanceTimersByTimeAsync(Number(seconds) * 1_000);
    else await fixed[step]!();
    // What needs no time happens now. The fake clock runs an immediate one millisecond later.
    for (let turn = 0; turn < 20; turn += 1) await vi.advanceTimersByTimeAsync(1);
    found.push([step, server.join(", "), gets.join(", ")]);
    [server, gets] = [[], []];
  }
  return found;
}

describe("an answer and its end (cinatra#7964)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(CASES)("%s", async (_name, steps) => {
    expect(await play(steps.map(([step]) => step))).toEqual(steps);
  });

  it("names one conversation, one run and one turn to everybody", async () => {
    store.claimAnswer.mockResolvedValue({ kind: "started", runId: "r-1", turnId: "turn-1" });
    store.renewAnswer.mockResolvedValue(true);
    log.expireRunStream.mockResolvedValue(undefined);
    log.xaddRunEvent.mockReset().mockResolvedValue("1-0");
    // The row is gone, so the run says an error for the end.
    store.endAnswer.mockReset().mockResolvedValue(false);
    reading.subscribeToAgUiEventsWithId.mockReset().mockImplementation(async function* () { await new Promise(() => {}); });
    let turn: unknown;
    const page = new AbortController();
    const response = await ask(async (send, _signal, identity) => { turn = identity; send("done", {}); }, page.signal);
    await vi.advanceTimersByTimeAsync(1);
    // Two clocks of the response, for its keep-alive and its reading. The log took each event
    // at once, so none runs on for an event.
    expect(vi.getTimerCount()).toBe(2);
    page.abort();
    const runId = response.headers.get("X-Cinatra-Run-Id");
    expect(runId).toBe("r-1");
    expect(turn).toEqual({ turnId: "turn-1", runId });
    expect(store.endAnswer.mock.calls).toEqual([[{ runId, status: "completed" }]]);
    expect(log.xaddRunEvent.mock.calls.map(([run, { type, threadId, runId: named }]) => [run, type, threadId, named])).toEqual([
      [runId, "RUN_STARTED", "t-1", runId], [runId, "RUN_ERROR", "t-1", runId],
    ]);
  });

  it("says every 15 seconds that the response is alive, and nothing runs on after its end", async () => {
    store.claimAnswer.mockResolvedValue({ kind: "started", runId: "r-1", turnId: "turn-1" });
    store.renewAnswer.mockResolvedValue(true);
    log.expireRunStream.mockResolvedValue(undefined);
    log.xaddRunEvent.mockReset().mockResolvedValue("1-0");
    store.endAnswer.mockReset().mockResolvedValue(true);
    reading.subscribeToAgUiEventsWithId.mockReset().mockImplementation(async function* () { await new Promise(() => {}); });
    let returns = (): void => {};
    const response = await ask(() => new Promise<void>((resolve) => { returns = resolve; }));
    const heard: string[] = [];
    const body = response.body!.getReader();
    const read = (async () => {
      for (let part = await body.read(); !part.done; part = await body.read()) heard.push(new TextDecoder().decode(part.value));
    })();
    const found: number[] = [];
    for (const seconds of [14, 1, 14, 1]) {
      await vi.advanceTimersByTimeAsync(seconds * 1_000);
      found.push(heard.length);
    }
    returns();
    await vi.advanceTimersByTimeAsync(10_000);
    await read;
    expect(found).toEqual([0, 1, 1, 2]);
    expect(heard).toEqual(Array(2).fill(": keepalive\n\n"));
    expect(vi.getTimerCount()).toBe(0);
  });

  // One slow query blocks the whole process, also for the answers that it has nothing to do with.
  it.each([9, 10.5, 30])("loses no event when the process stands still for %s seconds", async (seconds) => {
    vi.useRealTimers();
    // Everything is a hundred times faster here.
    const [later, every, now] = [globalThis.setTimeout, globalThis.setInterval, performance.now.bind(performance)];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((go: () => void, ms = 0) => later(go, ms / 100)) as typeof setTimeout);
    vi.spyOn(globalThis, "setInterval").mockImplementation(((go: () => void, ms = 0) => every(go, ms / 100)) as typeof setInterval);
    vi.spyOn(performance, "now").mockImplementation(() => now() * 100);
    store.claimAnswer.mockResolvedValue({ kind: "started", runId: "r-1", turnId: "turn-1" });
    store.renewAnswer.mockResolvedValue(true);
    store.endAnswer.mockReset().mockResolvedValue(true);
    log.expireRunStream.mockResolvedValue(undefined);
    // The log is asked twice for one event. The first reply comes from outside of the process
    // while it stands still, and only then can the process ask the second time.
    const asksTheLog = () => access("package.json");
    log.xaddRunEvent.mockReset().mockResolvedValue("2-0").mockImplementationOnce(() => new Promise((resolve) => {
      setImmediate(() => {
        void asksTheLog().then(asksTheLog).then(() => resolve("1-0"));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 10);
      });
    }));
    reading.subscribeToAgUiEventsWithId.mockImplementation(async function* () {});
    await (await ask(async (send) => { send("text", { content: "Hi" }); send("done", {}); })).text();
    expect(store.endAnswer.mock.calls).toEqual([[{ runId: "r-1", status: "completed", content: expect.objectContaining({ content: "Hi" }) }]]);
  });

  it.each([
    ["another answer runs", () => store.claimAnswer.mockResolvedValue({ kind: "taken" }), 409],
    ["the conversation is gone, or somebody else has it now", () => store.claimAnswer.mockResolvedValue({ kind: "gone" }), 404],
    ["the page went away while it waited for its turn", (page: AbortController) => store.claimAnswer.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
      page.abort();
      signal.throwIfAborted();
    }), 499],
  ])("starts nothing when %s", async (_why, finds, status) => {
    const [page, assistant] = [new AbortController(), vi.fn()];
    log.xaddRunEvent.mockReset();
    finds(page);
    expect((await ask(assistant, page.signal)).status).toBe(status);
    expect([assistant.mock.calls, log.xaddRunEvent.mock.calls]).toEqual([[], []]);
    expect(store.claimAnswer).toHaveBeenLastCalledWith({
      threadId: "t-1", checked: { ownerUserId: "u-1", teamId: null }, askedBy: "u-1", assistantUserId: null, signal: expect.any(AbortSignal),
    });
  });
});
