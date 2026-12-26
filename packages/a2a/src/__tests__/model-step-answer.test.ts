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
const fill = (id = "invocation") => rememberModelStepAnswer(...step, id, { draft: "a".repeat(64) });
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

// Only the RESP array header and first bulk string matter. Keep partial
// headers across packets and answer both CLIENT SETINFO commands before INFO.
async function listen(mode: "silent" | "ready" | "open" | "recover") {
  server = net.createServer((socket) => {
    const connection = sockets.push(socket);
    let pending = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      pending += chunk.toString();
      const header = /\*\d+\r\n\$\d+\r\n(\w+)\r\n/i;
      let match;
      while ((match = header.exec(pending))) {
        pending = pending.slice(match.index + match[0].length);
        const command = match[1]!.toUpperCase();
        commands.push(command);
        if (mode === "silent") continue;
        if (command === "CLIENT") socket.write("+OK\r\n");
        if (command === "INFO") socket.write("$11\r\nloading:0\r\n\r\n");
        if (command === "SET" && mode === "open") socket.write("+OK\r\n");
        if (command === "GET" && mode === "recover" && connection > 1) socket.write("$2\r\n{}\r\n");
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  vi.stubEnv("REDIS_URL", `redis://127.0.0.1:${port}`);
}

async function rejectsInTime(call: () => Promise<unknown>, minimum = MODEL_STEP_ANSWER_LIMIT_MS - 100) {
  const start = performance.now();
  await expect(call()).rejects.toThrow("Model step answer store unavailable");
  expect(performance.now() - start).toBeGreaterThanOrEqual(minimum);
  expect(performance.now() - start).toBeLessThanOrEqual(MODEL_STEP_ANSWER_LIMIT_MS + 1_000);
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
