/**
 * cinatra#7964: the reader of a run log reads an entry when it comes, and it ends when it must.
 *
 * The real client talks to a small server in this file. So the server can fall silent at any
 * command, a connection can break, and a word can come at any moment.
 */
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __disconnectSharedEventLogPublisher, readRunEvents } from "../event-log";

type Step =
  | "it begins" | "an entry" | "an entry, no word" | "a word, no entry" | "abort" | "a second"
  | "the connection breaks" | "it breaks, and an entry comes" | "it breaks and is back";
type Case = {
  name: string;
  /** The server does not reply to this command. */
  silentAt?: "subscribe" | "xrange" | "unsubscribe" | "quit";
  /** The server refuses to read. */
  refuses?: boolean;
  /** The step that happens while the caller works on this entry. */
  during?: Record<number, Step>;
  /** The step that happens once at the server: after it looked for entries and before it
   *  replies, or before it takes the subscription of a connection that came back. */
  at?: { read?: Step; again?: Step };
  /** The same at every read, so each takes 40 ms or more: one step for each, the last again and again. */
  atEachRead?: Step[];
  /** The caller does not read on after this entry. */
  leavesAfter?: number;
  quietMs?: number;
  /** Each step, and what is so after it: how often it asked for entries, the entries that it gave,
   *  its state, and the connections that are open. One of them is shared and stays. */
  steps: Array<[Step, string]>;
};

const CASES: Case[] = [
  // An entry is read when it comes.
  {
    name: "entries that are there, and one after them",
    steps: [["it begins", "1 read, 1 2 3, goes on, 2 open"], ["an entry", "2 reads, 1 2 3 4, goes on, 2 open"], ["abort", "2 reads, 1 2 3 4, ended, 1 open"]],
  },
  {
    name: "a word without an entry",
    steps: [["it begins", "1 read, 1 2 3, goes on, 2 open"], ["a word, no entry", "2 reads, 1 2 3, goes on, 2 open"], ["an entry", "3 reads, 1 2 3 4, goes on, 2 open"]],
  },
  {
    name: "the last entry comes while the caller works",
    during: { 3: "an entry" },
    steps: [["it begins", "2 reads, 1 2 3 4, goes on, 2 open"], ["an entry", "3 reads, 1 2 3 4 5, goes on, 2 open"]],
  },
  {
    name: "the last entry comes just after Redis looked",
    at: { read: "an entry" },
    steps: [["it begins", "2 reads, 1 2 3 4, goes on, 2 open"], ["an entry", "3 reads, 1 2 3 4 5, goes on, 2 open"]],
  },
  {
    name: "an entry while the connection is broken",
    steps: [
      ["it begins", "1 read, 1 2 3, goes on, 2 open"], ["it breaks, and an entry comes", "2 reads, 1 2 3 4, goes on, 2 open"],
      ["an entry", "3 reads, 1 2 3 4 5, goes on, 2 open"], ["it breaks, and an entry comes", "4 reads, 1 2 3 4 5 6, goes on, 2 open"],
    ],
  },
  {
    name: "an entry when it is back and not subscribed",
    at: { again: "an entry, no word" },
    steps: [["it begins", "1 read, 1 2 3, goes on, 2 open"], ["the connection breaks", "2 reads, 1 2 3 4, goes on, 2 open"], ["an entry", "3 reads, 1 2 3 4 5, goes on, 2 open"]],
  },
  {
    name: "it breaks while the caller works, no entry",
    during: { 2: "the connection breaks" },
    steps: [["it begins", "2 reads, 1 2 3, goes on, 2 open"], ["an entry", "3 reads, 1 2 3 4, goes on, 2 open"]],
  },
  // It ends when nothing comes, and a broken connection does not make the time longer.
  {
    name: "the quiet time, and it breaks in it",
    quietMs: 2_200,
    steps: [
      ["it begins", "1 read, 1 2 3, goes on, 2 open"], ["a second", "1 read, 1 2 3, goes on, 2 open"],
      ["the connection breaks", "2 reads, 1 2 3, goes on, 2 open"], ["a second", "2 reads, 1 2 3, ended, 1 open"],
    ],
  },
  // The third read begins after the quiet time. It is the last one, when it finds nothing.
  {
    name: "a word without an entry in every read", quietMs: 30, atEachRead: ["a word, no entry"],
    steps: [["it begins", "3 reads, 1 2 3, ended, 1 open"]],
  },
  {
    name: "a new connection in every read", quietMs: 30, atEachRead: ["it breaks and is back"],
    steps: [["it begins", "3 reads, 1 2 3, ended, 1 open"]],
  },
  {
    name: "an entry in the read at the end of the quiet time", quietMs: 30, atEachRead: ["a word, no entry", "an entry", "a word, no entry"],
    steps: [["it begins", "5 reads, 1 2 3 4, ended, 1 open"]],
  },
  // An abort ends it at once, whatever it waits for.
  { name: "abort before it begins", steps: [["abort", "0 reads, nothing, not begun, 0 open"], ["it begins", "0 reads, nothing, ended, 1 open"]] },
  { name: "abort before it begins, Redis is silent", silentAt: "subscribe", steps: [["abort", "0 reads, nothing, not begun, 0 open"], ["it begins", "0 reads, nothing, ended, 1 open"]] },
  { name: "abort while the caller works", during: { 2: "abort" }, steps: [["it begins", "1 read, 1 2, ended, 1 open"]] },
  { name: "abort, no reply to subscribe", silentAt: "subscribe", steps: [["it begins", "0 reads, nothing, goes on, 2 open"], ["abort", "0 reads, nothing, ended, 1 open"]] },
  { name: "abort, no reply to the read", silentAt: "xrange", steps: [["it begins", "1 read, nothing, goes on, 2 open"], ["abort", "1 read, nothing, ended, 1 open"]] },
  { name: "abort, no reply to unsubscribe", silentAt: "unsubscribe", steps: [["it begins", "1 read, 1 2 3, goes on, 2 open"], ["abort", "1 read, 1 2 3, ended, 1 open"]] },
  { name: "abort, no reply to quit", silentAt: "quit", steps: [["it begins", "1 read, 1 2 3, goes on, 2 open"], ["abort", "1 read, 1 2 3, ended, 1 open"]] },
  // The caller stopped reading, for example after the last event of a run.
  { name: "the caller leaves", leavesAfter: 2, steps: [["it begins", "1 read, 1 2, ended, 1 open"]] },
  {
    name: "the caller leaves, no reply to unsubscribe", silentAt: "unsubscribe", leavesAfter: 3,
    steps: [["it begins", "1 read, 1 2 3, goes on, 2 open"], ["a second", "1 read, 1 2 3, ended, 1 open"]],
  },
  {
    name: "the caller leaves, no reply to quit", silentAt: "quit", leavesAfter: 3,
    steps: [["it begins", "1 read, 1 2 3, goes on, 2 open"], ["a second", "1 read, 1 2 3, ended, 1 open"]],
  },
  {
    name: "the quiet time is over, no reply to quit", silentAt: "quit", quietMs: 1,
    steps: [["it begins", "1 read, 1 2 3, goes on, 2 open"], ["a second", "1 read, 1 2 3, ended, 1 open"]],
  },
  { name: "Redis refuses the read", refuses: true, steps: [["it begins", "1 read, nothing, failed: ERR it refuses, 1 open"]] },
  {
    name: "Redis refuses the read, no reply to quit", refuses: true, silentAt: "quit",
    steps: [["it begins", "1 read, nothing, goes on, 2 open"], ["a second", "1 read, nothing, failed: ERR it refuses, 1 open"]],
  },
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
const list = (items: string[]) => `*${items.length}\r\n${items.join("")}`;

/** Plays one case with a server of its own, and gives what is so after each step. */
async function play({ silentAt, refuses, during, at, atEachRead, leavesAfter, quietMs = 60_000, steps }: Case): Promise<Case["steps"]> {
  const sockets = new Set<Socket>();
  const kept = [1, 2, 3];
  const given: number[] = [];
  const abort = new AbortController();
  let happens = { ...at };
  let subscribed: Socket | null = null;
  let subscriptions = 0;
  let reads = 0;
  let state = "not begun";

  const word = () => subscribed?.write(list([text("message"), text("cinatra:a2a:notify:r-1"), text("x")]));
  const add = () => void kept.push(kept.length + 1);
  const read = async () => {
    state = "goes on";
    for await (const { event } of readRunEvents("r-1", { inactivityMs: quietMs, signal: abort.signal })) {
      const entry = event.n as number;
      given.push(entry);
      if (during?.[entry]) await slowly(during[entry]);
      if (leavesAfter === entry) return;
    }
  };
  const does: Record<Step, () => unknown> = {
    "it begins": () => void read().then(() => (state = "ended"), (err: Error) => (state = `failed: ${err.message}`)),
    "an entry": () => (add(), word()),
    "an entry, no word": add,
    "a word, no entry": word,
    "abort": () => abort.abort(),
    "a second": () => sleep(1_000),
    "the connection breaks": () => subscribed?.destroy(),
    "it breaks, and an entry comes": () => (subscribed?.destroy(), add()),
    // The client subscribes twice when it is back: by itself, and for the reader.
    "it breaks and is back": async () => {
      const both = subscriptions + 2;
      subscribed?.destroy();
      while (subscriptions < both) await sleep(5);
    },
  };
  /** What is on its way arrives before the step, and the word of the step before the end of it. */
  const slowly = async (step: Step) => {
    await sleep(20);
    await does[step]();
    await sleep(20);
  };
  const now = () => `${reads} ${reads === 1 ? "read" : "reads"}, ${given.join(" ") || "nothing"}, ${state}, ${sockets.size} open`;

  const reply = async (socket: Socket, [command, ...args]: string[]): Promise<string | null> => {
    if (command === "xrange") reads += 1;
    if (command === silentAt) return null;
    let says = "+OK\r\n";
    let step: Step | undefined;
    if (command === "subscribe") {
      if (++subscriptions > 1) ({ again: step, ...happens } = happens);
      subscribed = socket;
      says = list([text("subscribe"), text(args[0]!), ":1\r\n"]);
    } else if (command === "unsubscribe") {
      says = list([text("unsubscribe"), text(args[0]!), ":0\r\n"]);
    } else if (command === "xrange") {
      const after = args[1] === "-" ? 0 : Number.parseInt(args[1]!.slice(1), 10);
      const found = kept.filter((n) => n > after);
      ({ read: step, ...happens } = happens);
      step ??= atEachRead?.[Math.min(reads, atEachRead.length) - 1];
      says = refuses ? "-ERR it refuses\r\n" : list(found.map((n) => list([text(`${n}-0`), list([text("data"), text(JSON.stringify({ n }))])])));
    } else if (command === "quit") {
      setTimeout(() => socket.end(), 10);
    }
    if (step) await slowly(step);
    return says;
  };
  // Like Redis, it sends each reply at once. Linux holds a second small one back for 40 ms.
  const server = createServer({ noDelay: true }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let last = Promise.resolve();
    socket.on("data", (data) => {
      const parts = data.toString().split("\r\n");
      while (parts[0]?.startsWith("*")) {
        const count = Number(parts.shift()!.slice(1));
        const [name, ...args] = Array.from({ length: count }, () => parts.splice(0, 2)[1]!);
        last = last.then(async () => {
          const says = await reply(socket, [name!.toLowerCase(), ...args]);
          if (says !== null && !socket.destroyed) socket.write(says);
        });
      }
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  vi.stubEnv("REDIS_URL", `redis://127.0.0.1:${(server.address() as AddressInfo).port}`);

  const found: Case["steps"] = [];
  for (const [step, expected] of steps) {
    await does[step]();
    // Until it is so, and then it must stay so.
    for (const until = performance.now() + 700; now() !== expected && performance.now() < until; ) await sleep(5);
    await sleep(40);
    found.push([step, now()]);
  }
  abort.abort();
  silentAt = undefined;
  await __disconnectSharedEventLogPublisher();
  for (const socket of sockets) socket.destroy();
  server.close();
  return found;
}

describe("the reader of a run log (cinatra#7964)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(CASES)("$name", async (one) => {
    expect(await play(one)).toEqual(one.steps);
  }, 20_000);
});
