import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GRAPHITI_KEY_NAMES, GRAPHITI_NO_LLM_SENTINEL, generateGraphitiEnv, imageProviders, parseArgs } from "../gen-graphiti-env.mjs";
import { decryptSecret, encryptSecret } from "../../src/lib/instance-secrets.ts";

const token = "pretend bridge pass";
const key = "pretend extraction password";
const provider = "openai";
const purpose = "knowledge-graph-indexer-key:answer:";
const header = "x-cinatra-indexer-request";
const opened = headers => JSON.parse(decryptSecret(JSON.parse(headers[header]), "knowledge-graph-indexer-key:request"));
const open = headers => opened(headers).value;
const baseEnv = { PORT: "4567", CINATRA_BRIDGE_TOKEN: token, [GRAPHITI_KEY_NAMES[0]]: "ignored" };

const instanceKey = Buffer.alloc(32, 7).toString("base64");
beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", instanceKey);
});
const sent = { requests: [], output: [] };
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", instanceKey);
  const output = sent.output.splice(0).join();
  for (const request of sent.requests.splice(0)) {
    expect(request.url).toBe("http://127.0.0.1:4567/api/knowledge-graph/indexer-key");
    expect(request.redirect).toBe("manual");
    expect(request.cache).toBe("no-store");
    const value = open(request.headers);
    expect(value).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(request.headers)).toEqual([header]);
    expect(JSON.stringify(request)).not.toContain(token);
    expect(JSON.stringify(request)).not.toContain(value);
    for (const part of [value, JSON.parse(request.headers[header]).ciphertext]) expect(output).not.toContain(part);
  }
  vi.unstubAllEnvs();
});

async function attempt(reply, options = {}) {
  const output = [];
  let container;
  const requests = [];
  const log = line => { output.push(line); sent.output.push(line); };
  vi.stubGlobal("fetch", async (url, init) => {
    requests.push({ url, ...init });
    sent.requests.push({ url, ...init });
    return reply(open(init.headers));
  });
  const result = await generateGraphitiEnv({
    baseEnv, command: ["docker", "compose", "up"], sweepDir: import.meta.filename,
    log, warn: log,
    run: (_, args, env) => { container = env; return 0; },
    ...options,
  });
  expect(!output.join().includes(key) && !output.join().includes(token)).toBe(true);
  return { container, output, status: result.status, requests };
}

const seal = (value, answer) => Response.json(encryptSecret(JSON.stringify(answer), purpose + value));
const configured = value => seal(value, { state: "configured", provider, key });

test("passes the extraction key after one request", async () => {
  const result = await attempt(configured, { baseEnv: { ...baseEnv, CINATRA_ENCRYPTION_KEY: process.env.CINATRA_ENCRYPTION_KEY } });
  expect(result.requests).toHaveLength(1);
  expect(opened(result.requests[0].headers).providers).toEqual(await imageProviders());
  expect(result.container[GRAPHITI_KEY_NAMES[0]]).toBe(key);
  expect(result.container.CINATRA_ENCRYPTION_KEY).toBeUndefined();
  expect(result.container.CINATRA_BRIDGE_TOKEN).toBe(undefined);
});

test("uses a fresh value for each request", async () => {
  const first = await attempt(configured);
  const second = await attempt(configured);
  expect(open(first.requests[0].headers)).not.toBe(open(second.requests[0].headers));
});

for (const state of ["absent", "unsupported"]) {
  test(state, async () => {
    const result = await attempt(value => seal(value, { state, provider: null }));
    expect(result.status).toBe(0);
    expect(result.container[GRAPHITI_KEY_NAMES[0]]).toBe(GRAPHITI_NO_LLM_SENTINEL);
  });
}

for (const [label, reply] of Object.entries({
  redirect: () => Response.redirect("https://example.invalid"),
  refused: () => { throw new TypeError(key); },
  unavailable: () => new Response(null, {status: 503}),
  denied: () => new Response(null, {status: 404}),
  unreadable: value => seal(value, { state: "unreadable", provider }),
  control: value => seal(value, { state: "configured", provider, key: key + "\n" }),
  blank: value => seal(value, { state: "configured", provider, key: " " }),
  provider: value => seal(value, { state: "configured", provider: "other", key }),
  unexpectedKey: value => seal(value, { state: "absent", provider: null, key }),
  invalidProvider: value => seal(value, { state: "unsupported", provider: 1 }),
  plainAbsent: () => Response.json({ state: "absent", provider: null }),
  plainUnsupported: () => Response.json({ state: "unsupported", provider }),
  plainConfigured: () => Response.json({ state: "configured", provider, key }),
  anotherRequest: () => configured("00".repeat(32)),
  anotherInstance: value => {
    const original = process.env.CINATRA_ENCRYPTION_KEY;
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "02".repeat(32));
    const reply = configured(value);
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", original);
    return reply;
  },
  missingInstanceKey: configured,
})) {
  test(label + " leaves the container alone", async () => {
    const missing = label === "missingInstanceKey";
    if (missing) vi.stubEnv("CINATRA_ENCRYPTION_KEY", "");
    const result = await attempt(reply);
    expect(result.requests.length).toBe(missing ? 0 : 1);
    expect(result.container).toBe(undefined);
    expect(result.status).toBe(1);
    expect(result.output.length).toBe(1);
    expect(result.output[0]).toMatch(missing ? /^CINATRA_ENCRYPTION_KEY is not set/ : /npm run kg:refresh/);
    expect(result.output[0]).toMatch(/left untouched/);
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

test("what the setup starts before the first install needs no installed package", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const [before, after] = readFileSync(path.join(root, "scripts/setup.sh"), "utf8").split(/^pnpm install$/m);
  expect(after).toBeDefined();
  const files = [...new Set(before.match(/(?<=\bnode )scripts\/\S+\.mjs/g))];
  expect(files).toContain("scripts/dev-compose-env.mjs");
  const fresh = mkdtempSync(path.join(tmpdir(), "fresh-clone-"));
  try {
    // The scripts and the one folder outside them that they import from.
    for (const folder of ["scripts", "packages/cli/src"]) cpSync(path.join(root, folder), path.join(fresh, folder), { recursive: true, filter: file => !/[\\/](__tests__|node_modules)$/.test(file) });
    const load = name => spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(name)})`],
      { cwd: fresh, env: { PATH: process.env.PATH, HOME: fresh }, encoding: "utf8" });
    expect(load("yaml").stderr).toContain("ERR_MODULE_NOT_FOUND");
    for (const file of files) {
      const { status, stderr } = load(pathToFileURL(path.join(fresh, file)).href);
      expect({ file, status, stderr }).toMatchObject({ file, status: 0 });
    }
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
}, 30_000);

// The last step of scripts/setup.sh, run by the shell with an npm that only says what it was given.
test.each([["production", " -- --production"], ["development", ""]])("the setup ends for %s with its own command", (mode, flag) => {
  const setup = readFileSync(new URL("../setup.sh", import.meta.url), "utf8");
  const steps = setup.match(/^if \[ "\$RESOLVED_MODE" = "production" \]; then\n(?:  .*\n|else\n)*?fi$/gm).filter(step => step.includes("kg:sweep"));
  expect(steps).toHaveLength(1);
  expect(setup.replace(steps[0], "")).not.toMatch(/kg:sweep|--sweep-only/);
  const said = execFileSync("bash", ["-euc", `npm() { echo "$*"; }\n${steps[0]}`], { env: { ...process.env, RESOLVED_MODE: mode }, encoding: "utf8" });
  expect(said).toBe(`run --silent kg:sweep${flag}\n`);
});

test("names both commands when it does not know the kind of installation", async () => {
  for (const reply of [configured, () => new Response(null, {status: 404}), value => seal(value, {state: "absent", provider: null})]) {
    const { output } = await attempt(reply, { command: [] });
    expect(output.join()).toMatch(/npm run kg:refresh.*npm run kg:up:prod/);
  }
});

test("gives the application twenty seconds", async () => {
  const limit = vi.spyOn(AbortSignal, "timeout");
  const { requests } = await attempt(configured);
  expect(limit.mock.calls).toEqual([[20_000]]);
  expect(requests[0].signal).toBe(limit.mock.results[0].value);
  limit.mockRestore();
});

test("names the production command after a production start", async () => {
  const command = ["docker", "compose", "-f", "docker-compose.yml", "up", "-d", "graphiti"];
  for (const reply of [() => new Response(null, {status: 404}), value => seal(value, {state: "absent", provider: null})]) {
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
