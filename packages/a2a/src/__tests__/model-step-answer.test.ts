import { randomUUID } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import {
  __disconnectModelStepAnswer,
  MODEL_STEP_ANSWER_LIMIT_MS,
  openModelStepAnswer,
  readModelStepAnswer,
  rememberModelStepAnswer,
} from "../model-step-answer";

const step = ["context", "attempt", "author"] as const;
const open = () => openModelStepAnswer(...step);
const fill = (id: string = randomUUID()) => rememberModelStepAnswer(...step, id, { draft: "a".repeat(64) });
const read = () => readModelStepAnswer(...step);

let server: net.Server;
const sockets: net.Socket[] = [];
const commands: string[] = [];

afterEach(() => {
  __disconnectModelStepAnswer();
  for (const socket of sockets) socket.destroy();
  if (server?.listening) server.close();
  sockets.length = commands.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// These commands have no embedded CRLF. Wait for all the bulk strings,
// including when a packet ends partway through a command.
async function listen(mode: "silent" | "ready" | "open" | "recover" | "store") {
  let record = '{"answers":{}}';
  server = net.createServer((socket) => {
    const connection = sockets.push(socket);
    let pending = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      pending += chunk.toString();
      while (pending) {
        const lines = pending.split("\r\n");
        const end = 1 + 2 * Number(lines[0]!.slice(1));
        if (lines.length <= end) break;
        const args = lines.slice(2, end).filter((_, i) => i % 2 === 0);
        pending = lines.slice(end).join("\r\n");
        const command = args[0]!.toUpperCase();
        commands.push(command);
        if (mode === "silent") continue;
        if (command === "CLIENT") socket.write("+OK\r\n");
        if (command === "INFO") socket.write("$11\r\nloading:0\r\n\r\n");
        if (command === "SET" && (mode === "open" || mode === "store")) {
          record = args[2]!;
          socket.write("+OK\r\n");
        }
        if (command === "EVAL" && mode === "store") {
          const matches = record === args[4];
          if (matches) record = args[5]!;
          socket.write(matches ? ":1\r\n" : ":0\r\n");
        }
        if (command === "GET" && (mode === "store" || (mode === "recover" && connection > 1))) {
          socket.write(`$${Buffer.byteLength(record)}\r\n${record}\r\n`);
        }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  vi.stubEnv("REDIS_URL", `redis://127.0.0.1:${port}`);
}

// The call must end before a second timer of 1900 ms. Both run in this event loop, so on a slow
// runner they are late together and keep their order.
async function rejectsInTime(call: () => Promise<unknown>, minimum = MODEL_STEP_ANSWER_LIMIT_MS - 100) {
  const start = performance.now();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, 1_900, "still waiting after 1900 ms"); });
  const ended = call().then(() => "resolved", (error: Error) => error.message);
  expect(await Promise.race([ended, late])).toBe("Model step answer store unavailable");
  clearTimeout(timer);
  expect(performance.now() - start).toBeGreaterThanOrEqual(minimum);
}

for (const [name, command, call] of [["open", "SET", open], ["fill", "EVAL", fill], ["read", "GET", read]] as const) {
  // red-first-expect: Cannot find module
  it(`${name} times out when the store accepts but never answers`, async () => {
    await listen("silent");
    await rejectsInTime(call);
    expect(sockets.length).toBeGreaterThan(0);
    expect(commands).not.toContain(command);
  });

  // red-first-expect: Cannot find module
  it(`${name} times out after the ready check`, async () => {
    await listen("ready");
    await rejectsInTime(call);
    expect(commands).toContain(command);
  });
}

// red-first-expect: Cannot find module
it("bounds the fill when the store goes silent after opening", async () => {
  await listen("open");
  const id = await open();
  await rejectsInTime(() => fill(id));
  expect(commands).toContain("EVAL");
});

// red-first-expect: Cannot find module
it("bounds a connection that never completes", async () => {
  vi.stubEnv("REDIS_URL", "redis://127.0.0.1:6379");
  const socket = new net.Socket();
  sockets.push(socket);
  Object.defineProperty(socket, "connecting", { value: true, writable: true });
  const connect = vi.spyOn(net, "createConnection").mockReturnValue(socket);
  await rejectsInTime(open);
  expect(connect).toHaveBeenCalled();
});

// red-first-expect: Cannot find module
it("rejects promptly when nobody listens", async () => {
  await listen("silent");
  server.close();
  await once(server, "close");
  await rejectsInTime(open, 0);
});

// red-first-expect: Cannot find module
it("reads on a new connection after a silent one", async () => {
  await listen("recover");
  await rejectsInTime(read);
  await expect(read()).resolves.toEqual(new Map());
  expect(sockets.length).toBeGreaterThan(1);
});

// red-first-expect: Cannot find module
it("rejects a bad digest before EVAL and leaves the opening usable", async () => {
  await listen("store");
  const id = await open();
  for (const draft of ["text", "A".repeat(64), "a".repeat(63)]) {
    await expect(rememberModelStepAnswer(...step, id, { other: "b".repeat(64), draft }))
      .rejects.toThrow(/^Invalid model step answer digest$/);
  }
  expect(commands).not.toContain("EVAL");
  expect(await fill(id)).toBe(true);
  expect(commands).toContain("EVAL");
});

// red-first-expect: Cannot find module
it("cannot fill again with the digest of an output named open", async () => {
  await listen("store");
  const digest = "b".repeat(64);
  expect(await rememberModelStepAnswer(...step, await open(), { open: digest })).toBe(true);
  expect(await fill(digest)).toBe(false);
  expect(await read()).toEqual(new Map([["open", digest]]));
});

// red-first-expect: Cannot find module
it("does not fill with the id of an earlier opening, nor without an id", async () => {
  await listen("store");
  const earlier = await open();
  const last = await open();
  expect(await fill(earlier)).toBe(false);
  expect(await fill("")).toBe(false);
  expect(await read()).toBeNull();
  expect(await fill(last)).toBe(true);
});

// red-first-expect: Cannot find module
it("does not fill a filled record again with the id that filled it", async () => {
  await listen("store");
  const id = await open();
  expect(await fill(id)).toBe(true);
  expect(await rememberModelStepAnswer(...step, id, { draft: "b".repeat(64) })).toBe(false);
  expect(commands.filter((command) => command === "EVAL")).toHaveLength(2);
  expect(await read()).toEqual(new Map([["draft", "a".repeat(64)]]));
});

// red-first-expect: Cannot find module
it("reads open, answers and __proto__ as output names", async () => {
  await listen("store");
  const outputs = { open: "a".repeat(64), answers: "b".repeat(64), ["__proto__"]: "c".repeat(64) };
  expect(await rememberModelStepAnswer(...step, await open(), outputs)).toBe(true);
  expect(await read()).toEqual(new Map(Object.entries(outputs)));
});
