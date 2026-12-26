import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { GRAPHITI_KEY_NAMES, GRAPHITI_NO_LLM_SENTINEL, generateGraphitiEnv, parseArgs } from "../gen-graphiti-env.mjs";
import { encryptSecret } from "../../src/lib/instance-secrets.ts";

const token = "pretend bridge pass";
const key = "pretend extraction password";
const provider = "openai";
const purpose = "knowledge-graph-indexer-key:" + provider;
const baseEnv = { PORT: "4567", CINATRA_BRIDGE_TOKEN: token, [GRAPHITI_KEY_NAMES[0]]: "ignored" };

beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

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
    expect(request.url).toBe("http://127.0.0.1:4567/api/knowledge-graph/indexer-key");
    expect(request.redirect).toBe("manual");
    expect(request.cache).toBe("no-store");
    expect(new Headers(request.headers).get("x-cinatra-bridge-token")).toBe(token);
  }
  expect(!output.join().includes(key) && !output.join().includes(token)).toBe(true);
  return { container, output, status: result.status, requests };
}

const configured = (value = key, aad = purpose) =>
  Response.json({ state: "configured", provider, apiKey: encryptSecret(value, aad) });

test("passes the extraction key after one request", async () => {
  const result = await attempt(configured);
  expect(result.requests).toHaveLength(1);
  expect(result.container[GRAPHITI_KEY_NAMES[0]]).toBe(key);
  expect(result.container.CINATRA_BRIDGE_TOKEN).toBe(undefined);
});

for (const state of ["absent", "unsupported"]) {
  test(state, async () => {
    const result = await attempt(() => Response.json({ state, provider: null }));
    expect(result.status).toBe(0);
    expect(result.container[GRAPHITI_KEY_NAMES[0]]).toBe(GRAPHITI_NO_LLM_SENTINEL);
  });
}

for (const [label, reply] of Object.entries({
  redirect: () => Response.redirect("https://example.invalid"),
  refused: () => { throw new TypeError(key); },
  unavailable: () => new Response(null, {status: 503}),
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
  expect(parseArgs(["--sweep-only", "extra"]).sweepOnly).toBe(true);
  expect(parseArgs(["--sweep-only", "--production"]).production).toBe(true);
  expect(scripts["setup:prod"]).toMatch(/&& npm run kg:sweep -- --production$/);
  expect(scripts["kg:sweep"]).toMatch(/--sweep-only$/);
});

test("names the production command after a production start", async () => {
  const command = ["docker", "compose", "-f", "docker-compose.yml", "up", "-d", "graphiti"];
  for (const reply of [() => new Response(null, {status: 404}), () => Response.json({state: "absent", provider: null})]) {
    const { output } = await attempt(reply, { command });
    expect(output.join()).toMatch(/npm run kg:up:prod/);
  }
});

test("only a numeric loopback port receives a request", async () => {
  const result = await attempt(configured, {baseEnv: {...baseEnv, PORT: "4567@example.invalid"}});
  expect(result.requests.length).toBe(0);
  expect(result.status).toBe(1);
});

test("returns the failed command status", async () => {
  const result = await attempt(configured, { run: () => 17 });
  expect(result.status).toBe(17);
  expect(result.requests).toHaveLength(1);
});
