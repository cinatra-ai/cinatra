// The outcomes of scripts/extensions/connector-behaviour-against-base.mjs (cinatra#7378), each with its text, and what
// it does with the files of the checkout. The connectors here are made up, and no connector is run.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../connector-behaviour-against-base.mjs", import.meta.url));
const load = async () => {
  expect(existsSync(SCRIPT), "the script exists").toBe(true);
  return import(SCRIPT);
};

const name = "@sample/ink-connector";
const run = (change = () => {}) => {
  const observed = {
    administrator: {
      "first save": {
        answer: { status: 200, body: { saved: true } },
        requests: [{ method: "GET", address: "https://api.ink.invalid/v1/me", headers: { "x-ink": ["blue"] }, body: "" }],
        database: [{ table: "metadata", change: "inserted", row: { key: "ink", value: "1" } }],
      },
      "refused save": { answer: { status: 400, body: null }, requests: [], database: [] },
    },
    member: { "first save": { answer: { status: 403, body: null }, requests: [], database: [] } },
  };
  change(observed);
  return { observed };
};
const firstLine = (report) => report.split("\n")[0];

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const folderWith = (files) => {
  const root = mkdtempSync(join(tmpdir(), "against-base-"));
  roots.push(root);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
};

describe("the report on two runs", () => {
  it("says that nothing changed only after two whole runs without a difference", async () => {
    const { reportOf } = await load();
    const report = reportOf(name, run(), run());
    expect(firstLine(report)).toBe(`No difference: ${name} behaves at the head as at the base.`);
    expect(report).toContain("sees only what happens when a connection is saved, when a save is refused, and when it is disconnected");
  });

  it("names the connector, the situation, what changed, and its value before and after", async () => {
    const { reportOf } = await load();
    const report = reportOf(name, run(), run((observed) => {
      const first = observed.administrator["first save"];
      first.requests[0].headers = { "x-paper": ["blue"] };
      first.database[0].row.value = null;
      observed.administrator["refused save"].answer.status = 500;
      observed.member["first save"].requests.push({ method: "GET" });
    }));
    expect(report.split("\n\n").slice(0, 4)).toEqual([
      `Changed behaviour: ${name}, 5 differences between the base and the head.`,
      [
        "An administrator saves the connection",
        "  request 1, headers: x-ink", '    before: ["blue"]', "    after: nothing",
        "  request 1, headers: x-paper", "    before: nothing", '    after: ["blue"]',
        "  database change 1, row: value", '    before: "1"', "    after: null",
      ].join("\n"),
      ["An administrator saves it and the save is refused", "  the answer, status", "    before: 400", "    after: 500"].join("\n"),
      ["A member saves the connection", "  request 1", "    before: nothing", '    after: {"method":"GET"}'].join("\n"),
    ]);
    expect(report).toContain("needs a maintainer's approval");
  });

  it.each([
    ["an address of a known host", `${name} first save: Error: No answer for GET https://api.ink.invalid/v2/me\nChild exit 0`, "GET https://api.ink.invalid/v2/me"],
    ["a host that no answer names", `${name} first save: Error: Blocked api.paper.invalid:443\n\nChild exit 0`, "api.paper.invalid:443"],
  ])("names a request without a made-up answer: %s", async (_, error, asked) => {
    const { reportOf } = await load();
    const report = reportOf(name, run(), { error });
    expect(firstLine(report)).toBe(`No answer for ${asked}: ${name} was not compared. This does not say that nothing changed.`);
    expect(report).toContain("At the head it asks");
    expect(report).toContain("connector-behaviour/outside-answers.ts. Add one");
  });

  it("names the file of the connection service for a request to it", async () => {
    const { reportOf } = await load();
    const report = reportOf(name, run(), { error: "No answer for GET http://connection-service.invalid/environment" });
    expect(report).toContain("connector-behaviour/service.ts. Add one");
    expect(report).not.toContain("outside-answers.ts");
  });

  it("says that it could not run, at which side and why", async () => {
    const { reportOf } = await load();
    const error = "Child exit 1 without an answer\nError: no such module";
    const title = `Could not run: ${name} was not compared. This does not say that nothing changed.`;
    const blocked = "Child exit 1 without an answer\nError: Blocked by a rule";
    expect(reportOf(name, run(), { error: blocked })).toBe(`${title}\n\nAt the head:\n${blocked}\n`);
    expect(reportOf(name, run(), { error })).toBe(`${title}\n\nAt the head:\n${error}\n`);
    expect(reportOf(name, { error }, run())).toBe(`${title}\n\nAt the base:\n${error}\n`);
    expect(reportOf(name, { error }, { error })).toBe(`${title}\n\nAt the base and at the head:\n${error}\n`);
  });

  it("says that it could not run when one side fails and the other has no answer, and names both", async () => {
    const { reportOf } = await load();
    const report = reportOf(name, { error: "Child exit 1" }, { error: "No answer for GET https://api.ink.invalid/v2/me" });
    expect(firstLine(report)).toMatch(/^Could not run: /);
    expect(report).toContain("At the base:\nChild exit 1");
    expect(report).toContain("At the head, no answer for:\nGET https://api.ink.invalid/v2/me");
  });
});

describe("a connector that is not run", () => {
  const lists = {
    connectors: { [name]: {} },
    nothingToSave: { "@sample/pen-connector": "It stores no settings of its own." },
    exceptions: { note: "A note.", "not recorded yet": { "@sample/glue-connector": "Its page has no save." }, "needs a core page step": {} },
  };

  it.each([
    ["an exception, with its reason", "@sample/glue-connector", "Not recorded yet", "Its page has no save."],
    ["a connector with nothing to save, with its reason", "@sample/pen-connector", "Nothing to save", "It stores no settings of its own."],
    ["a connector that core does not know", "@sample/tape-connector", "Not recorded yet", "Core does not know this connector at the commit that this run uses."],
  ])("names %s", async (_, connector, outcome, reason) => {
    const { notRun } = await load();
    const [title, why] = notRun(connector, lists).trim().split("\n\n");
    expect(title.startsWith(`${outcome}: ${connector} was not run`)).toBe(true);
    expect(why).toBe(reason);
  });

  it("gives no such reason for a recorded connector", async () => {
    const { notRun } = await load();
    expect(notRun(name, lists)).toBeUndefined();
  });

  it("takes the reason from the exceptions of core, and ends with 2 without its two folders", async () => {
    await load();
    const file = fileURLToPath(new URL("../../audit/connector-behaviour.exceptions.json", import.meta.url));
    const [[exception, reason]] = Object.entries(JSON.parse(readFileSync(file, "utf8"))["not recorded yet"]);
    const side = folderWith({ "package.json": { name: exception } });
    const start = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000 });
    const told = start("--base", side, "--head", side);
    expect(told.status, told.stderr).toBe(0);
    expect(firstLine(told.stdout)).toMatch(/^Not recorded yet: /);
    expect(told.stdout).toContain(reason);
    for (const head of [folderWith({ "README.md": "" }), folderWith({ "package.json": "{" }), folderWith({ "package.json": { version: "0.1.0" } })]) {
      const unreadable = start("--base", side, "--head", head);
      expect(unreadable.status, unreadable.stderr).toBe(0);
      expect(firstLine(unreadable.stdout)).toBe("Could not run: the connector was not compared. This does not say that nothing changed.");
      expect(unreadable.stdout).toContain("At the head:\nIts package.json cannot be used: ");
    }
    const wrong = start("--head", side);
    expect([wrong.status, wrong.stdout]).toEqual([2, ""]);
  }, 130_000);
});

describe("the two runs", () => {
  const manifest = { name, dependencies: { zod: "^4.0.0" } };
  const checkout = () => folderWith({
    "extensions/sample/ink-connector/package.json": manifest,
    "extensions/sample/ink-connector/src/pinned.ts": "pinned",
    "extensions/sample/ink-connector/node_modules/zod/index.js": "zod",
  });
  const side = (word, other = {}) => folderWith({ "package.json": { ...manifest, ...other }, [`src/${word}.ts`]: word, "node_modules/own.js": "own" });
  const both = async (base, head, change = {}) => {
    const { runBoth } = await load();
    const root = checkout();
    const folder = join(root, "extensions/sample/ink-connector");
    const files = () => [readdirSync(join(folder, "src")), readdirSync(join(folder, "node_modules"))].flat();
    const seen = [];
    const generate = () => seen.push(["maps", ...files()]);
    const observe = () => ({ observed: files() });
    const result = runBoth(name, { base, head }, { root, generate, observe, ...change });
    return { result, seen, left: files() };
  };

  it("runs the files of each side with the installed packages, and puts the checkout back", async () => {
    const { result, seen, left } = await both(side("base"), side("head"));
    expect(result).toEqual({ base: { observed: ["base.ts", "zod"] }, head: { observed: ["head.ts", "zod"] } });
    expect(seen).toEqual([["maps", "base.ts", "zod"], ["maps", "head.ts", "zod"], ["maps", "pinned.ts", "zod"]]);
    expect(left).toEqual(["pinned.ts", "zod"]);
  });

  it("loads the file that each side exports, and puts the aliases back byte for byte", async () => {
    const { generateIn, runBoth } = await load();
    const repo = fileURLToPath(new URL("../../..", import.meta.url));
    const root = folderWith({});
    // The generators of this repository, over a checkout whose only extension is the made-up one.
    for (const path of ["scripts", "config", "packages/connectors-catalog/src", "packages/extensions/check/src", "src/lib/generated", "tsconfig.json", "next.config.ts"]) {
      cpSync(join(repo, path), join(root, path), { recursive: true, filter: (file) => basename(file) !== "__tests__" });
    }
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ cinatra: { extensions: [name], systemExtensions: [name], devExtensions: {} } }));
    const connector = (exported, files) => ({
      "package.json": {
        name, version: "0.1.0", type: "module", exports: { ...exported, "./package.json": "./package.json" },
        cinatra: { apiVersion: "cinatra.ai/v1", kind: "connector", displayName: "Ink", serverEntry: "./register", dependencies: [] },
      },
      ...files,
    });
    const old = { "src/register.ts": "old" };
    const pinned = connector({ "./register": "./src/register.ts" }, old);
    for (const [file, content] of Object.entries(pinned)) {
      const path = join(root, "extensions/sample/ink-connector", file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
    }
    generateIn(root);
    // The generator keeps an alias where it stands, and puts a new one at another line.
    const config = join(root, "tsconfig.json");
    const line = /^ *"@sample\/ink-connector\/register": .*\n/m.exec(readFileSync(config, "utf8"))[0];
    writeFileSync(config, readFileSync(config, "utf8").replace(line, "").replace('"paths": {\n', (open) => open + line));
    const configs = () => ["tsconfig.json", "next.config.ts"].map((file) => readFileSync(join(root, file), "utf8"));
    const before = configs();
    const observe = () => {
      const [, target] = /"@sample\/ink-connector\/register": \["([^"]+)"\]/.exec(configs()[0]);
      return { observed: [target, readFileSync(join(root, target), "utf8")] };
    };
    const head = folderWith(connector({ "./register": "./src/server/register.ts" }, { ...old, "src/server/register.ts": "new" }));
    expect(runBoth(name, { base: folderWith(pinned), head }, { root, generate: () => generateIn(root), observe })).toEqual({
      base: { observed: ["./extensions/sample/ink-connector/src/register.ts", "old"] },
      head: { observed: ["./extensions/sample/ink-connector/src/server/register.ts", "new"] },
    });
    expect(configs()).toEqual(before);
    const bare = connector({ ".": "./src/index.ts" }, { "src/index.ts": "export {}" });
    delete bare["package.json"].cinatra.serverEntry;
    const aliases = () => ({ observed: configs()[0].includes("@sample/ink-connector/register") });
    expect(runBoth(name, { base: folderWith(pinned), head: folderWith(bare) }, { root, generate: () => generateIn(root), observe: aliases })).toEqual({
      base: { observed: true }, head: { observed: false },
    });
    expect(configs()).toEqual(before);
  }, 60_000);

  it("gives the error of a side as its result, and puts the checkout back", async () => {
    const observe = () => { throw new Error("no database"); };
    const { result, left } = await both(side("base"), side("head"), { observe });
    expect(result).toEqual({ base: { error: "no database" }, head: { error: "no database" } });
    expect(left).toEqual(["pinned.ts", "zod"]);
  });

  it("does not run a side with other dependencies, with another name or without a readable manifest", async () => {
    const { result } = await both(side("base", { name: "@sample/pen-connector" }), side("head", { dependencies: { zod: "^5.0.0" } }));
    expect(result.base.error).toBe("Its name is @sample/pen-connector.");
    expect(result.head.error).toContain('Its "dependencies" in package.json are others');
    const { result: bare } = await both(folderWith({ "README.md": "" }), side("head"));
    expect(bare).toEqual({ base: { error: "It has no package.json." }, head: { observed: ["head.ts", "zod"] } });
    const { result: broken, left } = await both(folderWith({ "package.json": "{" }), side("head"));
    expect(broken).toEqual({ base: { error: expect.stringContaining("JSON") }, head: { observed: ["head.ts", "zod"] } });
    expect(left).toEqual(["pinned.ts", "zod"]);
  });

  it("does not run a connector that the checkout does not hold", async () => {
    const { runBoth } = await load();
    const root = folderWith({ "extensions/sample/pen-connector/package.json": { name: "@sample/pen-connector" } });
    const { base, head } = runBoth(name, { base: side("base"), head: side("head") }, { root });
    expect(base.error).toContain("not in the extensions folder");
    expect(head).toEqual(base);
  });
});
