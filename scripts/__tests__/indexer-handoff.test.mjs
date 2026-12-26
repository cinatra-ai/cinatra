import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";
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

async function attempt(reply, options = {}) {
  const output = [];
  let container;
  const requests = [];
  vi.stubGlobal("fetch", async (url, init) => {
    requests.push({ url, ...init });
    return reply();
  });
  const result = await generateGraphitiEnv({
    baseEnv, command: ["docker", "compose", "up"], sweepDir: import.meta.filename,
    log: line => output.push(line), warn: line => output.push(line),
    run: (_, args, env) => { container = env; return 0; },
    ...options,
  });
  for (const request of requests) {
    assert.equal(request.url, "http://127.0.0.1:4567/api/knowledge-graph/indexer-key");
    assert.equal(request.redirect, "manual");
    assert.equal(request.cache, "no-store");
    assert.equal(new Headers(request.headers).get("x-cinatra-bridge-token"), token);
  }
  assert.ok(!output.join().includes(key) && !output.join().includes(token));
  return { container, output, status: result.status, requests };
}

process.env.CINATRA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
const configured = (value = key, aad = purpose) =>
  Response.json({ state: "configured", provider, apiKey: encryptSecret(value, aad) });

test("one local request supplies the extraction key", async () => {
  const result = await attempt(configured);
  assert.equal(result.requests.length, 1);
  assert.equal(result.container.OPENAI_API_KEY, key);
  assert.equal(result.container.CINATRA_BRIDGE_TOKEN, undefined);
});

for (const state of ["absent", "unsupported"]) {
  test(state, async () => {
    const result = await attempt(() => Response.json({ state, provider: null }));
    assert.equal(result.status, 0);
    assert.equal(result.container.OPENAI_API_KEY, undefined);
  });
}

for (const [label, reply] of Object.entries({
  redirect: () => Response.redirect("https://example.invalid"),
  refused: () => { throw new TypeError(key); },
  denied: () => new Response(null, {status: 404}),
  unreadable: () => Response.json({state: "unreadable"}),
  control: () => configured(key + "\n"),
  purpose: () => configured(key, "other:" + provider),
  provider: () => configured(key, "knowledge-graph-indexer-key:other"),
  token: configured,
})) {
  test(label + " leaves the container alone", async () => {
    const missing = label === "token";
    const result = await attempt(reply, missing ? {baseEnv: {}} : {});
    assert.equal(result.requests.length, missing ? 0 : 1);
    assert.equal(result.container, undefined);
    assert.equal(result.status, 1);
    assert.equal(result.output.length, 1);
    assert.match(result.output[0], /npm run kg:refresh/);
  });
}

// pnpm hands the arguments of a script to its last command. npm keeps them from the indexer script.
test("lets the setup take an argument", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.match(scripts["setup:dev"], /&& npm run kg:sweep$/);
  assert.match(scripts["kg:sweep"], /--sweep-only$/);
});

test("names the production command after a production start", async () => {
  const command = ["docker", "compose", "-f", "docker-compose.yml", "up", "-d", "graphiti"];
  for (const reply of [() => new Response(null, {status: 404}), () => Response.json({state: "absent", provider: null})]) {
    const { output } = await attempt(reply, { command });
    assert.match(output.join(), /npm run kg:up:prod/);
  }
});

for (const late of [true, false]) {
  test(late ? "late application" : "ten minute limit", async () => {
    let now = 0;
    const result = await attempt(() => late && now >= 6000 ? configured() :
      new Response(null, {status: 503}), {
      waitForApplication: true, now: () => now, sleep: async ms => { now += ms; },
    });
    assert.equal(now, late ? 6000 : 600000);
    assert.equal(result.status, late ? 0 : 1);
    assert.equal(result.output.length, 1);
    if (!late) assert.match(result.output[0], /npm run kg:refresh/);
  });
}

test("stopping dev ends the waiting child", async () => {
  const { startIndexerHandoff } = await import("../lib/dev-indexer.mjs").catch(() => ({}));
  let child;
  const stop = startIndexerHandoff({}, (_, args, options) => {
    assert.ok(args.includes("--wait-for-application"));
    child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], options);
    return child;
  });
  child.ref();
  const exited = once(child, "exit");
  stop();
  await exited;
  assert.throws(() => process.kill(child.pid, 0), {code: "ESRCH"});
});

test("only a numeric loopback port receives a request", async () => {
  const result = await attempt(configured, {baseEnv: {...baseEnv, PORT: "4567@example.invalid"}});
  assert.equal(result.requests.length, 0);
  assert.equal(result.status, 1);
});

test("stops waiting when the process that started it is gone", async () => {
  let now = 0;
  const result = await attempt(() => new Response(null, {status: 503}), {
    waitForApplication: true, now: () => now, sleep: async ms => { now += ms; },
    started: () => now < 6000,
  });
  assert.equal(now, 6000);
  assert.equal(result.container, undefined);
});

test("waits through refusal and timeout, then stops at an unreadable answer", async () => {
  let now = 0;
  const result = await attempt(() => {
    if (!now) throw new TypeError("fetch failed", {cause: {code: "ECONNREFUSED"}});
    if (now === 3000) throw new DOMException("timeout", "TimeoutError");
    return Response.json({state: "unreadable", provider});
  }, {waitForApplication: true, now: () => now, sleep: async ms => { now += ms; }});
  assert.equal(now, 6000);
  assert.equal(result.output.length, 1);
  assert.equal(result.container, undefined);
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
  assert.equal((await exited)[0], 0);
  assert.throws(() => process.kill(pid, 0), {code: "ESRCH"});
});
