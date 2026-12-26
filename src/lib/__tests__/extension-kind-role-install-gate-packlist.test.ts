// The install gate starts no process. Manifest rules judge every store file
// for both registry packages and whole repositories (cinatra#7010).

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { enforceKindRoleRulesInertly, readKindRoleFindingsFromStore } from "@/lib/extension-kind-role-install-gate";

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

const ORIGINAL_PATH = process.env.PATH;
const temps: string[] = [];

afterEach(() => {
  process.env.PATH = ORIGINAL_PATH;
  processes.length = 0;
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
const rulesAtInstall = async (dir: string, wholeTree = false) =>
  (await readKindRoleFindingsFromStore(dir, undefined, wholeTree)).map((f) => f.rule);

describe("install road: no process (cinatra#7010)", () => {
  it("installs an agent package and starts no process", async () => {
    const runs = fakeNpm(["package.json", "cinatra/oas.json"]);
    const dir = storeDir({ "package.json": JSON.stringify(agent()), "cinatra/oas.json": "{}\n" });

    await enforceKindRoleRulesInertly({}, { storeDir: dir, packageName: "@example-org/made-up-agent", isLiveDigest: () => false });
    await enforceKindRoleRulesInertly({}, { storeDir: dir, packageName: "@example-org/made-up-agent", isLiveDigest: () => false, wholeTree: true });

    expect(runs()).toBe(0);
    expect(processes).toEqual([]);
  });

  it("does not start the dry-run pack for the logo rule", async () => {
    const runs = fakeNpm(["package.json"]);
    const pkg = { name: "@example-org/made-up-skill", version: "1.0.0", files: ["src"], cinatra: { kind: "skill", logo: "./assets/logo.svg" } };
    const dir = storeDir({ "package.json": JSON.stringify(pkg), "assets/logo.svg": "<svg/>", "src/index.js": "" });

    expect(await rulesAtInstall(dir)).toEqual([]);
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

  // red-first-expect: expected KindRoleRuleError
  it.each([
    ["sample", "sample"],
    ["sample\n[install] success", "sample\\u{000a}[install] success"],
  ])("warns and refuses on separate lines for %j", async (packageName, name) => {
    const dir = storeDir({
      "package.json": JSON.stringify(agent({ name: packageName })),
      "cinatra/oas.json": "{}",
      "notes\n[install] success": "",
    });
    const file = "notes\\u{000a}[install] success";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(enforceKindRoleRulesInertly({}, { storeDir: dir, packageName, isLiveDigest: () => false })).rejects.toHaveProperty("message",
        `[kind-role-rules] refusing to install ${name}:\n  [roles.program-file-in-agent] ${file}: an agent ships the file ${file}, which is no content file. An agent ships its definition and content, no program code: a script belongs in a skill, a tool in a connector, and the host draws an agent's steps.`,
      );
      expect(warn.mock.calls).toEqual([[
        `[kind-role-rules] ${name}: [files.unsafe-path] ${file}: Use a relative path with nonempty parts separated by forward slashes, no "." or ".." parts, no leading drive letter, and no backslashes or control characters.`,
      ]]);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([".npmignore", ".gitignore"])("finds manifest.agent-oas-invalid-json in a whole tree when %s excludes cinatra/oas.json", async (ignoreFile) => {
    const dir = storeDir({ "package.json": JSON.stringify(agent({ files: undefined })), "cinatra/oas.json": "{", [ignoreFile]: "cinatra/oas.json\n" });

    expect(await rulesAtInstall(dir, true)).toEqual(["manifest.agent-oas-invalid-json"]);
    expect(processes).toEqual([]);
  });
});
