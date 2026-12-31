/**
 * cinatra#7964: three rules for the reader of a run log.
 *
 * - An abort ends it, also while it waits for a Redis that does not reply.
 * - It says when the entry after which it goes on is not kept any more, because
 *   entries behind that one can be lost too.
 * - It misses no entry, also when the word of it comes while it still works on others.
 *
 * The real client talks to a small server in this file. So the server can stay
 * silent at any command, and can forget entries when the test wants it.
 */
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __disconnectSharedEventLogPublisher, readRunEvents } from "../event-log";

const text = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
const list = (items: string[]) => `*${items.length}\r\n${items.join("")}`;

let server: Server;
const sockets = new Set<Socket>();
/** The command at which the server falls silent, and stays so. */
let silentAt: string | null;
/** The entries that the log keeps now. */
let kept: number[];
let asked: string[];
let wake: () => void;
/** What happens before the server takes a subscription. */
let beforeSubscribe: () => Promise<void>;
const before = process.env.REDIS_URL;

function reply(socket: Socket, [command, ...args]: string[]): string | null {
  asked.push(command!);
  if (command === silentAt) return null;
  if (command === "subscribe") {
    wake = () => void socket.write(list([text("message"), text(args[0]!), text("x")]));
    return list([text("subscribe"), text(args[0]!), ":1\r\n"]);
  }
  if (command === "unsubscribe") return list([text("unsubscribe"), text(args[0]!), ":0\r\n"]);
  if (command === "xrange") {
    const after = args[1]!.startsWith("(");
    const from = args[1] === "-" ? 0 : Number.parseInt(args[1]!.replace("(", ""), 10);
    const found = kept.filter((n) => (after ? n > from : n >= from));
    return list(found.map((n) => list([text(`${n}-0`), list([text("data"), text(JSON.stringify({ n }))])])));
  }
  if (command === "quit") setTimeout(() => socket.end(), 10);
  return "+OK\r\n";
}

beforeAll(async () => {
  server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let last = Promise.resolve();
    socket.on("data", (data) => {
      const parts = data.toString().split("\r\n");
      while (parts[0]?.startsWith("*")) {
        const count = Number(parts.shift()!.slice(1));
        const command = Array.from({ length: count }, () => parts.splice(0, 2)[1]!);
        last = last.then(async () => {
          const name = command[0]!.toLowerCase();
          if (name === "subscribe") await beforeSubscribe();
          const says = reply(socket, [name, ...command.slice(1)]);
          if (says !== null) socket.write(says);
        });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.REDIS_URL = `redis://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
  if (before === undefined) delete process.env.REDIS_URL;
  else process.env.REDIS_URL = before;
});
// Each test begins with new connections, so a silent one holds up no other test.
afterEach(async () => {
  silentAt = null;
  for (const socket of sockets) socket.destroy();
  await __disconnectSharedEventLogPublisher();
});
beforeEach(() => {
  kept = [1, 2, 3];
  asked = [];
  beforeSubscribe = async () => {};
});

/** Read until the reader ends. `each` is called with every entry. */
async function read(options: Parameters<typeof readRunEvents>[1], each: (n: number) => void = () => {}): Promise<"ended"> {
  for await (const { event } of readRunEvents("r-1", { inactivityMs: 60_000, ...options })) each(event.n as number);
  return "ended";
}
const within = (ms: number, work: Promise<unknown>) =>
  Promise.race([work, new Promise((resolve) => setTimeout(resolve, ms, "still waiting"))]);

describe("the reader of a run log (cinatra#7964)", () => {
  it.each(["subscribe", "xrange", "unsubscribe", "quit"])("ends when it is aborted, also when Redis does not reply to %s", async (command) => {
    silentAt = command;
    const abort = new AbortController();
    const reading = read({ signal: abort.signal });
    // It is at the silent command, or it waits for the next entry.
    await vi.waitFor(() => expect(asked).toContain(command === "subscribe" ? "subscribe" : "xrange"));
    abort.abort();
    expect(await within(1_000, reading)).toBe("ended");
    // Its own connection is closed too.
    await vi.waitFor(() => expect(sockets.size).toBeLessThanOrEqual(1));
  });

  it.each(["subscribe", "xrange"])("fails when Redis does not reply to %s within the time that its caller gives", async (command) => {
    silentAt = command;
    const reading = read({ replyMs: 200 }).catch((err: Error) => err.message);
    expect(await within(2_500, reading)).toMatch(/did not reply/);
    await vi.waitFor(() => expect(sockets.size).toBeLessThanOrEqual(1));
  });

  it.each(["unsubscribe", "quit"])("comes to its end, and closes its connection, when Redis does not reply to %s", async (command) => {
    silentAt = command;
    expect(await within(2_500, read({ inactivityMs: 100 }))).toBe("ended");
    await vi.waitFor(() => expect(sockets.size).toBeLessThanOrEqual(1));
  });

  it("does not begin when it was aborted before", async () => {
    silentAt = "subscribe";
    const seen: number[] = [];
    expect(await within(1_000, read({ signal: AbortSignal.abort() }, (n) => seen.push(n)))).toBe("ended");
    expect(seen).toEqual([]);
  });

  it.each<[string, { fromId?: string; kept: number[] }, number[], number]>([
    ["from the beginning", { kept: [1, 2, 3] }, [1, 2, 3], 0],
    ["from the beginning, as the cursor 0-0 says it", { fromId: "0-0", kept: [1, 2, 3] }, [1, 2, 3], 0],
    ["after an entry that is kept", { fromId: "1-0", kept: [1, 2, 3] }, [2, 3], 0],
    ["after an entry that is not kept any more", { fromId: "1-0", kept: [5, 6] }, [5, 6], 1],
  ])("says that entries can be missing only when it is so: %s", async (_name, { fromId, kept: now }, entries, gaps) => {
    kept = now;
    const onGap = vi.fn();
    const abort = new AbortController();
    const seen: number[] = [];
    const reading = read({ fromId, onGap, signal: abort.signal }, (n) => seen.push(n));
    await vi.waitFor(() => expect(seen).toEqual(entries));
    abort.abort();
    await reading;
    expect(onGap).toHaveBeenCalledTimes(gaps);
  });

  it("says it also when the log moves on faster than it reads", async () => {
    const onGap = vi.fn();
    const abort = new AbortController();
    const seen: number[] = [];
    const reading = read({ onGap, signal: abort.signal }, (n) => seen.push(n));
    await vi.waitFor(() => expect(seen).toEqual([1, 2, 3]));
    kept = [2, 3, 4];
    wake();
    await vi.waitFor(() => expect(seen).toEqual([1, 2, 3, 4]));
    expect(onGap).not.toHaveBeenCalled();
    kept = [8, 9];
    wake();
    await vi.waitFor(() => expect(seen).toEqual([1, 2, 3, 4, 8, 9]));
    expect(onGap).toHaveBeenCalledOnce();
    abort.abort();
    await reading;
  });

  it("reads an entry whose word came while it handed on the ones before", async () => {
    const abort = new AbortController();
    const seen: number[] = [];
    const reading = (async () => {
      for await (const { event } of readRunEvents("r-1", { inactivityMs: 60_000, signal: abort.signal })) {
        seen.push(event.n as number);
        if (event.n !== 3) continue;
        // The last entry comes now, and nothing after it.
        kept = [1, 2, 3, 4];
        wake();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })();
    await vi.waitFor(() => expect(seen).toEqual([1, 2, 3, 4]));
    // No word: it waits, and does not ask again and again.
    const before = asked.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(asked.length - before).toBeLessThanOrEqual(1);
    abort.abort();
    await reading;
  });

  it("misses nothing when its connection broke, and goes on live after that", async () => {
    const abort = new AbortController();
    const seen: number[] = [];
    const reading = read({ signal: abort.signal }, (n) => seen.push(n));
    await vi.waitFor(() => expect(seen).toEqual([1, 2, 3]));
    // One entry comes while the connection is broken, and one when it is there again but has
    // not subscribed yet. Nobody hears of them.
    kept = [1, 2, 3, 4];
    beforeSubscribe = async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (kept.length === 4) kept = [...kept, 5];
    };
    for (const socket of sockets) socket.destroy();
    await vi.waitFor(() => expect(seen).toEqual([1, 2, 3, 4, 5]), { timeout: 5_000 });
    // Later entries come one after the other, each with its word.
    for (const next of [6, 7]) {
      kept = [...kept, next];
      wake();
      await vi.waitFor(() => expect(seen.at(-1)).toBe(next));
    }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
    abort.abort();
    await reading;
  });
});
