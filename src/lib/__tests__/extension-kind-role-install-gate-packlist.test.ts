// The install gate starts no process. Manifest rules judge every store file
// for both registry packages and whole repositories (cinatra#7010).

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { enforceKindRoleRulesInertly, readKindRoleFindingsFromStore } from "@/lib/extension-kind-role-install-gate";
import { captureOutput } from "./helpers/captured-output";

// Every way to start a process records its name and starts nothing.
const processes = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const record = (name: string) => () => {
    processes.push(name);
    throw new Error(`a process was started (${name})`);
  };
  const names = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;
  const fakes = Object.fromEntries(names.map((name) => [name, record(name)]));
  return { ...real, ...fakes, default: { ...real, ...fakes } };
});

// A made-up failure of `lstat` for each path that ends in a key of this map.
const lstatFailures = vi.hoisted(() => new Map<string, string>());
// A made-up folder, by the end of its path, that lists this many files without
// one of them being written.
const madeUpFolders = vi.hoisted(() => new Map<string, number>());
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((target: string) => {
    const code = [...lstatFailures].find(([end]) => String(target).endsWith(end))?.[1];
    if (code) throw Object.assign(new Error(`made-up ${code}`), { code });
    const folder = [...madeUpFolders.keys()].find((end) => String(target).endsWith(end) || String(target).includes(`${end}/`));
    if (!folder) return real.lstatSync(target);
    const isFile = !String(target).endsWith(folder);
    return { size: 0, isFile: () => isFile, isDirectory: () => !isFile };
  }) as typeof real.lstatSync;
  const readdirSync = ((target: string, ...options: unknown[]) => {
    const count = [...madeUpFolders].find(([end]) => String(target).endsWith(end))?.[1];
    if (count === undefined) return (real.readdirSync as (...args: unknown[]) => unknown)(target, ...options);
    return Array.from({ length: count }, (_, i) => `${i}.txt`);
  }) as typeof real.readdirSync;
  return { ...real, lstatSync, readdirSync, default: { ...real, lstatSync, readdirSync } };
});
// The thread of the reading has modules of its own, which these mocks do not reach.
vi.mock("node:worker_threads", async (importOriginal) => (await import("./helpers/reading-in-place")).withReadingInPlace(await importOriginal<typeof import("node:worker_threads")>()));

const ORIGINAL_PATH = process.env.PATH;
const temps: string[] = [];

afterEach(() => {
  process.env.PATH = ORIGINAL_PATH;
  processes.length = 0;
  lstatFailures.clear();
  madeUpFolders.clear();
});
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function storeDir(files: Record<string, string>): string {
  const dir = tempDir("install-packlist-pkg-");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

// The made-up `npm`: a fixed text. It prints the report in `fake-npm.json`
// beside it and appends a line to `runs.txt` beside it.
const FAKE_NPM = [
  "#!/usr/bin/env node",
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'fs.appendFileSync(path.join(__dirname, "runs.txt"), "run\\n");',
  'process.stdout.write(JSON.parse(fs.readFileSync(path.join(__dirname, "fake-npm.json"), "utf8")).report);',
  "",
].join("\n");

/** A made-up `npm` first on PATH; returns how many times it ran. */
function fakeNpm(ships: string[]): () => number {
  const bin = tempDir("install-packlist-bin-");
  const record = join(bin, "runs.txt");
  writeFileSync(join(bin, "fake-npm.json"), JSON.stringify({ report: JSON.stringify([{ files: ships.map((path) => ({ path })) }]) }));
  writeFileSync(join(bin, "npm"), FAKE_NPM);
  chmodSync(join(bin, "npm"), 0o755);
  process.env.PATH = `${bin}${delimiter}${ORIGINAL_PATH}`;
  return () => (existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean).length : 0);
}

const agent = (more: Record<string, unknown> = {}) => ({ name: "@example-org/made-up-agent", version: "1.0.0", files: ["cinatra"], ...more, cinatra: { kind: "agent" } });
const connector = { name: "@example-org/made-up-connector", version: "1.0.0", cinatra: { kind: "connector", sdkAbiRange: "^2" } };
const rulesAtInstall = async (dir: string, wholeTree = false) =>
  (await readKindRoleFindingsFromStore(dir, undefined, wholeTree)).map((f) => f.rule);

describe("install road: no process (cinatra#7010)", () => {
  it("installs an agent package and starts no process", async () => {
    const runs = fakeNpm(["package.json", "cinatra/oas.json"]);
    const dir = storeDir({ "package.json": JSON.stringify(agent()), "cinatra/oas.json": "{}\n" });

    const install = (wholeTree: boolean) =>
      enforceKindRoleRulesInertly({}, { storeDir: dir, packageName: "@example-org/made-up-agent", isLiveDigest: () => false, wholeTree });
    await install(false);
    await install(true);
    writeFileSync(join(dir, "cinatra/oas.json"), "{");
    await expect(install(false)).rejects.toThrow("manifest.agent-oas-invalid-json");
    await expect(install(true)).rejects.toThrow("manifest.agent-oas-invalid-json");

    expect(runs()).toBe(0);
    expect(processes).toEqual([]);
  });

  it("does not start the dry-run pack for the logo rule", async () => {
    const runs = fakeNpm(["package.json"]);
    const pkg = { name: "@example-org/made-up-skill", version: "1.0.0", files: ["src"], cinatra: { kind: "skill", logo: "./assets/logo.svg" } };
    const dir = storeDir({ "package.json": JSON.stringify(pkg), "assets/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>', "src/setup-page.tsx": "export default null;" });

    expect(await rulesAtInstall(dir)).toEqual(["roles.setup-page-file-outside-connector"]);
    expect(runs()).toBe(0);
    expect(processes).toEqual([]);
  });

  it("judges the definition of a registry install, every file of which ships", async () => {
    const dir = storeDir({ "package.json": JSON.stringify(agent()), "cinatra/oas.json": "{" });

    expect(await rulesAtInstall(dir)).toEqual(["manifest.agent-oas-invalid-json"]);
    expect(processes).toEqual([]);
  });

  it.each([
    ["there is no files field", undefined],
    ["files lists the folder", ["cinatra"]],
    ["files lists the folder with ./", ["./cinatra/"]],
    ["files uses a pattern", ["cinatra/**"]],
    ["files excludes cinatra/oas.json", ["src"]],
  ])("finds manifest.agent-oas-invalid-json in a whole tree when %s", async (_label, listed) => {
    const dir = storeDir({ "package.json": JSON.stringify(agent({ files: listed })), "cinatra/oas.json": "{", "src/notes.txt": "" });

    expect(await rulesAtInstall(dir, true)).toEqual(["manifest.agent-oas-invalid-json"]);
    expect(processes).toEqual([]);
  });

  it("judges an assistant declaration excluded by files in a whole tree", async () => {
    const dir = storeDir({
      "package.json": JSON.stringify(agent({ files: ["src"] })),
      "cinatra/config.json": JSON.stringify({ formatVersion: 1, assistant: {} }),
      "src/notes.txt": "",
    });
    expect(await rulesAtInstall(dir, true)).toEqual(["manifest.agent-assistant-config-invalid"]);
    expect(processes).toEqual([]);
  });

  // red-first-expect: expected [ Array(1) ] to deeply equal
  it("warns about a file list beyond the limits, refuses nothing and prints no file name", async () => {
    const dir = storeDir({ "package.json": JSON.stringify(agent()), "cinatra/oas.json": "{}", "notes\n[install] success.md": "" });
    const output = captureOutput();
    try {
      const checked = await enforceKindRoleRulesInertly({}, { storeDir: dir, packageName: "@example-org/made-up-agent", packageVersion: "1.0.0", isLiveDigest: () => false });
      // No part of the name, whatever wrote it. Only then the line that is expected.
      expect(output.all()).not.toMatch(/notes|success/);
      expect(output.lines().filter((line) => line.includes("[files."))).toEqual(["[extension-check] @example-org/made-up-agent@1.0.0: warning [files.unsafe-path]"]);
      expect(checked).toMatchObject({ state: "checked", warnings: expect.arrayContaining([expect.objectContaining({ rule: "files.unsafe-path" })]) });
    } finally {
      output.restore();
    }
  });

  it.each([".npmignore", ".gitignore"])("finds manifest.agent-oas-invalid-json in a whole tree when %s excludes cinatra/oas.json", async (ignoreFile) => {
    const dir = storeDir({ "package.json": JSON.stringify(agent({ files: undefined })), "cinatra/oas.json": "{", [ignoreFile]: "cinatra/oas.json\n" });

    expect(await rulesAtInstall(dir, true)).toEqual(["manifest.agent-oas-invalid-json"]);
    expect(processes).toEqual([]);
  });
});

describe("a name that differs from an expected one only in capitals (cinatra#7010)", () => {
  const assistant = JSON.stringify({
    formatVersion: 1,
    assistant: { abiVersion: 1, displayName: "Made up", preferredTag: "made-up", persona: "Helps.", skillBundle: ["made-up"], launch: { kind: "local" }, delivery: { kind: "host-runtime" } },
  });

  it.each([
    ["cinatra/OAS.json", "cinatra/oas.json"],
    ["cinatra/Agent.json", "cinatra/agent.json"],
  ])("refuses an agent with a valid assistant beside %s", async (spelled, exact) => {
    const files = { "package.json": JSON.stringify(agent()), "cinatra/config.json": assistant };
    const gate = (storeFiles: Record<string, string>, wholeTree: boolean) =>
      enforceKindRoleRulesInertly({}, { storeDir: storeDir(storeFiles), packageName: "@example-org/made-up-agent", isLiveDigest: () => false, wholeTree });
    for (const wholeTree of [false, true]) {
      await expect(gate({ ...files, [spelled]: "{}" }, wholeTree)).rejects.toThrow(`[manifest.file-name-case] ${spelled}: "${spelled}" differs only in capitals from "${exact}"`);
      // red-first-expect: expected undefined to match object
      await expect(gate(files, wholeTree)).resolves.toMatchObject({ state: "checked" });
    }
  });

  it("names the spelling of a server entry beside the unresolved one, and judges no README and no license file", async () => {
    const pkg = { ...connector, license: "SEE LICENSE IN Terms.md", cinatra: { ...connector.cinatra, serverEntry: "./src/register.ts" } };
    const files = { "package.json": JSON.stringify(pkg), "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }), "Readme.md": "", "TERMS.md": "" };
    expect(await rulesAtInstall(storeDir({ ...files, "src/Register.ts": "" }))).toEqual(["manifest.file-name-case", "manifest.server-entry-unresolved"]);
    expect(await rulesAtInstall(storeDir({ ...files, "src/register.ts": "" }))).toEqual([]);
  });
});

describe("the listing of the store folder", () => {
  const files = { "package.json": JSON.stringify(agent()), "cinatra/oas.json": "{}", "cinatra/config.json": "{}", "src/setup-page.tsx": "" };

  it.each([
    ["a failed read of a listed entry", "cinatra/config.json", "EIO"],
    ["a listed entry that is gone", "cinatra/config.json", "ENOENT"],
    // The page is in the folder: the gate reads the entries that a folder lists and looks for no other path.
    ["a failed look for a setup page", "setup-page.tsx", "EACCES"],
  ])("refuses the install on %s", async (_, path, code) => {
    lstatFailures.set(path, code);
    await expect(rulesAtInstall(storeDir(files))).rejects.toThrow(`made-up ${code}`);
  });

  it("still checks connector access when a file stands in the way of a setup page", async () => {
    const dir = storeDir({ "package.json": JSON.stringify(connector), src: "a file" });
    expect(await rulesAtInstall(dir)).toEqual(["manifest.connector-missing-access-config"]);
  });
});

// More items than a call takes as arguments.
const VERY_MANY = 200_000;

describe("a package with very many files or entries", () => {
  const packageName = "@example-org/made-up-agent";

  it("installs with a warning when one folder holds them", async () => {
    madeUpFolders.set("/data/many", VERY_MANY);
    const dir = storeDir({ "package.json": JSON.stringify(agent()), "cinatra/oas.json": "{}", "data/many/written.txt": "" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await enforceKindRoleRulesInertly({}, { storeDir: dir, packageName, isLiveDigest: () => false });
      expect(warn.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("files.too-many-entries"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  }, 120_000);

  it("installs a connector with a warning when a setup page folder holds them", async () => {
    madeUpFolders.set("/src/setup-page.tsx", VERY_MANY);
    const dir = storeDir({
      "package.json": JSON.stringify(connector),
      "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }),
      "src/setup-page.tsx/written.txt": "",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await enforceKindRoleRulesInertly({}, { storeDir: dir, packageName: connector.name, isLiveDigest: () => false });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("[files.too-many-entries]"));
    } finally {
      warn.mockRestore();
    }
  }, 120_000);

  it("answers with the rules' finding when the manifest holds them", async () => {
    const accepts = Object.fromEntries(Array.from({ length: VERY_MANY }, (_, i) => [`made-up-${i}`, 1]));
    const pkg = { name: "@example-org/made-up-artifact", version: "1.0.0", cinatra: { kind: "artifact", artifact: { accepts } } };
    const findings = await readKindRoleFindingsFromStore(storeDir({ "package.json": JSON.stringify(pkg) }), "artifact");
    expect(findings.some((f) => f.detail.includes("accepts has the unknown key"))).toBe(true);
  }, 120_000);
});
