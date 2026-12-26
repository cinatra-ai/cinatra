import { afterEach, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { generateGraphitiEnv } from "../gen-graphiti-env.mjs";
import { encryptSecret } from "../../src/lib/instance-secrets.ts";

const token = "pretend bridge pass";
const key = "pretend extraction password";
const provider = "openai";
const purpose = "knowledge-graph-indexer-key:" + provider;
const baseEnv = { PORT: "4567", CINATRA_BRIDGE_TOKEN: token, OPENAI_API_KEY: "ignored" };

afterEach(() => vi.unstubAllGlobals());

async function attempt(reply, options = {}, confirm = () => new Response(null, { status: 204 })) {
  const output = [];
  let container;
  const requests = [];
  vi.stubGlobal("fetch", async (url, init) => {
    requests.push({ url, ...init });
    return init.method === "POST" ? confirm() : reply();
  });
  const result = await generateGraphitiEnv({
    baseEnv, command: ["docker", "compose", "up"], sweepDir: import.meta.filename,
    log: line => output.push(line), warn: line => output.push(line),
    run: (_, args, env) => { container = env; return 0; },
    ...options,
  });
  for (const request of requests) {
    expect(request.url).toBe("http://127.0.0.1:4567/api/knowledge-graph/indexer-key");
    expect(request.redirect).toBe("manual");
    expect(request.cache).toBe("no-store");
    expect(new Headers(request.headers).get("x-cinatra-bridge-token")).toBe(token);
  }
  expect(!output.join().includes(key) && !output.join().includes(token)).toBe(true);
  return { container, output, status: result.status, requests };
}

process.env.CINATRA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
const mark = "pretend mark";
const configured = (value = key, aad = purpose) =>
  Response.json({ state: "configured", provider, mark, apiKey: encryptSecret(value, aad) });

test("confirms the provider after passing the extraction key", async () => {
  const result = await attempt(configured);
  expect(result.requests).toHaveLength(2);
  expect(result.requests[1]).toMatchObject({ method: "POST", body: JSON.stringify({ provider, mark }) });
  expect(result.container.OPENAI_API_KEY).toBe(key);
  expect(result.container.CINATRA_BRIDGE_TOKEN).toBe(undefined);
});

for (const state of ["absent", "unsupported"]) {
  test(state, async () => {
    const result = await attempt(() => Response.json({ state, provider: null, mark }));
    expect(result.status).toBe(0);
    expect(result.container.OPENAI_API_KEY).toBe(undefined);
    expect(result.requests[1].body).toBe(JSON.stringify({ provider: null, mark }));
  });
}

for (const [label, reply] of Object.entries({
  redirect: () => Response.redirect("https://example.invalid"),
  refused: () => { throw new TypeError(key); },
  denied: () => new Response(null, {status: 404}),
  unreadable: () => Response.json({state: "unreadable"}),
  unmarked: () => Response.json({state: "absent", provider: null}),
  control: () => configured(key + "\n"),
  purpose: () => configured(key, "other:" + provider),
  provider: () => configured(key, "knowledge-graph-indexer-key:other"),
  token: configured,
})) {
  test(label + " leaves the container alone", async () => {
    const missing = label === "token";
    const result = await attempt(reply, missing ? {baseEnv: {}} : {});
    expect(result.requests.length).toBe(missing ? 0 : 1);
    expect(result.container).toBe(undefined);
    expect(result.status).toBe(1);
    expect(result.output.length).toBe(1);
    expect(result.output[0]).toMatch(/npm run kg:refresh/);
  });
}

// pnpm hands the arguments of a script to its last command. npm keeps them from the indexer script.
test("lets the setup take an argument", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  expect(scripts["setup:dev"]).toMatch(/&& npm run kg:sweep$/);
  expect(scripts["kg:sweep"]).toMatch(/--sweep-only$/);
});

test("names the production command after a production start", async () => {
  const command = ["docker", "compose", "-f", "docker-compose.yml", "up", "-d", "graphiti"];
  for (const reply of [() => new Response(null, {status: 404}), () => Response.json({state: "absent", provider: null, mark})]) {
    const { output } = await attempt(reply, { command });
    expect(output.join()).toMatch(/npm run kg:up:prod/);
  }
});

for (const late of [true, false]) {
  test(late ? "late application" : "ten minute limit", async () => {
    let now = 0;
    const result = await attempt(() => late && now >= 6000 ? configured() :
      new Response(null, {status: 503}), {
      waitForApplication: true, now: () => now, sleep: async ms => { now += ms; },
    });
    expect(now).toBe(late ? 6000 : 600000);
    expect(result.status).toBe(late ? 0 : 1);
    expect(result.output.length).toBe(1);
    if (!late) expect(result.output[0]).toMatch(/npm run kg:refresh/);
  });
}

test("stopping dev ends the waiting child", async () => {
  const { startIndexerHandoff } = await import("../lib/dev-indexer.mjs").catch(() => ({}));
  let child;
  const stop = startIndexerHandoff({}, (_, args, options) => {
    expect(args.includes("--wait-for-application")).toBe(true);
    child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], options);
    return child;
  });
  child.ref();
  const exited = once(child, "exit");
  stop();
  await exited;
  expect(() => process.kill(child.pid, 0)).toThrow(expect.objectContaining({code: "ESRCH"}));
});

test("only a numeric loopback port receives a request", async () => {
  const result = await attempt(configured, {baseEnv: {...baseEnv, PORT: "4567@example.invalid"}});
  expect(result.requests.length).toBe(0);
  expect(result.status).toBe(1);
});

test("stops waiting when the process that started it is gone", async () => {
  let now = 0;
  const result = await attempt(() => new Response(null, {status: 503}), {
    waitForApplication: true, now: () => now, sleep: async ms => { now += ms; },
    started: () => now < 6000,
  });
  expect(now).toBe(6000);
  expect(result.container).toBe(undefined);
});

test("waits through refusal and timeout, then stops at an unreadable answer", async () => {
  let now = 0;
  const result = await attempt(() => {
    if (!now) throw new TypeError("fetch failed", {cause: {code: "ECONNREFUSED"}});
    if (now === 3000) throw new DOMException("timeout", "TimeoutError");
    return Response.json({state: "unreadable", provider});
  }, {waitForApplication: true, now: () => now, sleep: async ms => { now += ms; }});
  expect(now).toBe(6000);
  expect(result.output.length).toBe(1);
  expect(result.container).toBe(undefined);
});

test("stopping dev ends a running compose child too", async () => {
  const { startIndexerHandoff } = await import("../lib/dev-indexer.mjs").catch(() => ({}));
  let child;
  const stop = startIndexerHandoff({}, (_, args, options) => {
    child = spawn(process.execPath, ["-e", `
      const compose = require("node:child_process").spawn(process.execPath,
        ["-e", "setInterval(()=>{},1000)"]);
      process.on("SIGTERM", () => {});
      compose.on("exit", (_, signal) => process.exit(signal === "SIGTERM" ? 0 : 1));
      process.send(compose.pid);
    `], {...options, stdio: ["ignore", "ignore", "inherit", "ipc"]});
    return child;
  });
  const [pid] = await once(child, "message");
  const exited = once(child, "exit");
  stop();
  expect((await exited)[0]).toBe(0);
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({code: "ESRCH"}));
});

test("the launcher exits during the request", async () => {
  let alive = true;
  const result = await attempt(() => {
    alive = false;
    return configured();
  }, { waitForApplication: true, started: () => alive });
  expect(result.status).toBe(1);
  expect(result.container).toBeUndefined();
  expect(result.output).toEqual([]);
  expect(result.requests).toHaveLength(1);
});

test("a failed command sends no confirmation", async () => {
  const result = await attempt(configured, { run: () => 17 });
  expect(result.status).toBe(17);
  expect(result.requests).toHaveLength(1);
});

for (const [label, confirm] of Object.entries({
  "no answer": async () => { throw Error(token); },
  refused: () => new Response(null, { status: 409 }),
})) {
  test("a failed report leaves success unchanged and is said once: " + label, async () => {
    const result = await attempt(configured, {}, confirm);
    expect(result.status).toBe(0);
    expect(result.requests).toHaveLength(2);
    expect(result.output.filter(line => /could not record this start.*npm run kg:refresh/.test(line))).toHaveLength(1);
    expect(result.output).toHaveLength((await attempt(configured)).output.length + 1);
  });
}
