// cinatra#7013: what the common check finds beyond the refusals of an installation
// is returned as warnings and written to the server log. The look for warnings
// never changes whether a package installs, whatever it gives or throws.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { format } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What stands in for the look for warnings (the call that leaves no rule out); the refusing call always runs as it is. */
const second = vi.hoisted(() => ({ run: null as null | (() => unknown) }));
vi.mock("../../../packages/extensions/check/src/index.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../packages/extensions/check/src/index.mjs")>();
  const packageFindings = ((tree: never, pkg: never, options?: { unusedRules?: unknown }) =>
    second.run && options?.unusedRules === undefined ? second.run() : real.packageFindings(tree, pkg, options as never)) as typeof real.packageFindings;
  return { ...real, packageFindings };
});

import { installExtensionFromRegistry, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { enforceKindRoleRulesInertly, KindRoleRuleError, RULES_THAT_ONLY_WARN_AT_INSTALL } from "@/lib/extension-kind-role-install-gate";
import { sriForBytes } from "@/lib/extension-package-store-core";

type Checked = { state: string; warnings?: Array<{ rule: string; severity: string; file?: string; line?: number; message: string; fix: string }> };

const roots: string[] = [];
const streams = (["log", "info", "debug", "warn", "error", "trace"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
const warn = vi.spyOn(console, "warn");
/** Everything that was printed with a method of the console, in every form. No line is left out: a test here also says what is not printed. */
const logged = () => streams.flatMap((stream) => stream.mock.calls.map((call) => format(...call)));
beforeEach(() => {
  second.run = null;
  streams.forEach((stream) => stream.mockClear());
});
afterEach(() => warn.mockReset().mockImplementation(() => {}));
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

function store(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "check-warnings-"));
  roots.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

const NAME = "@made-up/warned";
const manifest = (kind: string, more: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => JSON.stringify({ name: NAME, version: "1.2.3", ...top, cinatra: { kind, ...more } });
const access = JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } });
const connector = (source: string) => ({ "package.json": manifest("connector", { sdkAbiRange: "^2" }), "cinatra/config.json": access, "src/a.ts": source });

/** Runs only the gate, for what an installation does not show: a repository, and the lines in the log. */
const gated = (files: Record<string, string>, wholeTree = false) =>
  enforceKindRoleRulesInertly({}, { storeDir: store(files), packageName: NAME, isLiveDigest: () => false, wholeTree }) as unknown as Promise<Checked>;

/** Runs the whole install pipeline over a package that stands in the store, shows that it is installed, and gives its warnings. */
async function install(files: Record<string, string>) {
  const calls = { begun: 0, removed: 0 };
  const integrity = sriForBytes(Buffer.from("made-up-tarball"));
  const { name, version } = JSON.parse(files["package.json"]) as { name: string; version: string };
  const result = await installExtensionFromRegistry(
    { packageName: name, version, orgId: null },
    {
      ...makeTestInstallPipelineDeps(),
      resolveIntegrity: async () => ({ integrity, registryUrl: "https://registry.cinatra.ai" }),
      materialize: async () => ({ storeDir: store(files), digest: "dgst", integrity, contentHash: "ch" }),
      beginInstallOp: async () => void (calls.begun += 1),
      gcStoreDir: async () => void (calls.removed += 1),
    },
  );
  // A refusal after the check, too, would leave no result, begin nothing or remove the package.
  expect({ ...calls, installed: result.installed }).toEqual({ begun: 1, removed: 0, installed: true });
  return (result as typeof result & { checkWarnings?: Checked }).checkWarnings as Checked;
}

describe("a package that breaks a rule which refuses no installation", () => {
  // red-first-expect: expected undefined to be 'checked'
  it.each([
    ["agent", { "package.json": manifest("agent", { sdkAbiRange: "^2" }, { license: undefined }), "cinatra/oas.json": "{}" }, "manifest.license-missing", " package.json"],
    ["connector", connector('// one\nfetch("/api/chat");\n'), "connector.calls-chat-route", " src/a.ts:2"],
    ["artifact", { "package.json": manifest("artifact", { artifact: { accepts: { dashboard: true } } }) }, "manifest.license-missing", " package.json"],
    ["skill", { "package.json": manifest("skill", { sdkAbiRange: "^2" }), "skills/warned/SKILL.md": "---\nname: warned\ndescription: Made up.\n---\n" }, "manifest.license-missing", " package.json"],
  ])("installs as %s, and the warning is returned and logged", async (_kind, files, rule, place) => {
    const checked = await install(files);
    expect(checked?.state).toBe("checked");
    const found = checked.warnings?.find((warning) => warning.rule === rule);
    expect(found).toMatchObject({ severity: "warning", message: expect.stringMatching(/\S/), fix: expect.stringMatching(/\S/) });
    expect(logged()).toContain(`[extension-check] ${NAME}@1.2.3: warning [${rule}]${place}`);
    expect(logged()).toHaveLength(checked.warnings?.length ?? 0);
    expect(new Set(checked.warnings?.map((warning) => warning.severity))).toEqual(new Set(["warning"]));
  });

  // red-first-expect: expected undefined to deeply equal
  it("gives the name in an import that differs in capitals, which refuses nothing at install", async () => {
    const files = { "package.json": manifest("connector", { sdkAbiRange: "^2", serverEntry: "./src/register.ts" }), "cinatra/config.json": access, "src/register.ts": 'import "./Helper";\nexport function register() {}\n', "src/helper.ts": "export {};\n" };
    const checked = await install(files);
    expect(checked?.warnings?.filter((warning) => warning.rule === "manifest.file-name-case").map((warning) => warning.file)).toEqual(["src/helper.ts"]);
  });
});

describe("the rules about a finished package", () => {
  // red-first-expect: expected undefined to deeply equal
  it.each([
    ["judge a package from the registry", false, ["manifest.start-file-not-built"]],
    ["do not judge a repository, which holds the sources", true, []],
  ])("%s", async (_what, wholeTree, rules) => {
    const files = { ...connector("export {};\n"), "package.json": manifest("connector", { sdkAbiRange: "^2", serverEntry: "./src/a.ts" }) };
    const checked = await gated(files, wholeTree);
    expect(checked?.warnings?.map((warning) => warning.rule).filter((rule) => rule === "manifest.start-file-not-built")).toEqual(rules);
  });
});

describe("a rule whose values the installation did not give to the check", () => {
  // red-first-expect: expected undefined to be 'checked'
  it.each([
    ["the port that writes artifacts", { requestedHostPorts: ["objects"] }, access, "border.connector-requests-artifact-writing-port"],
    ["the scopes of the SDK", {}, JSON.stringify({ formatVersion: 1, access: { scope: { default: "nobody" } } }), "manifest.connector-access-config-invalid"],
  ])("warns and does not refuse: %s", async (_what, block, config, rule) => {
    const checked = await install({ ...connector("export {};\n"), "package.json": manifest("connector", { sdkAbiRange: "^2", ...block }), "cinatra/config.json": config });
    expect(checked?.state).toBe("checked");
    expect(checked.warnings?.map((warning) => warning.rule)).toContain(rule);
    expect(RULES_THAT_ONLY_WARN_AT_INSTALL.flatMap(({ rules }) => rules)).toContain(rule);
  });
});

describe("a package that is refused", () => {
  // Each rule id is the one the installation gave before it looked for warnings.
  // red-first-pin: agent-bad is refused by the same rules, and no warning is looked for
  // red-first-pin: artifact-bad is refused by the same rules, and no warning is looked for
  // red-first-pin: connector-bad is refused by the same rules, and no warning is looked for
  // red-first-pin: skill-bad is refused by the same rules, and no warning is looked for
  it.each([
    ["agent-bad", ["roles.program-file-in-agent"]],
    ["artifact-bad", ["manifest.artifact-extraneous-keys"]],
    ["connector-bad", ["manifest.connector-missing-access-config"]],
    ["skill-bad", ["roles.hitl-declaration-outside-agent"]],
  ])("%s is refused by the same rules, and no warning is looked for", async (folder, rules) => {
    second.run = () => {
      throw new Error("the look for warnings ran");
    };
    const removed: string[] = [];
    const dir = store(testPackage(folder));
    const error = await enforceKindRoleRulesInertly({ gcStoreDir: async (gone) => void removed.push(gone) }, { storeDir: dir, packageName: NAME, isLiveDigest: () => false }).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(KindRoleRuleError);
    expect([...new Set((error as KindRoleRuleError).findings.map((finding) => finding.rule))].sort()).toEqual(rules);
    expect(removed).toEqual([dir]);
    expect(logged()).toEqual([]);
  });

  // red-first-pin: agent-good installs
  // red-first-pin: artifact-good installs
  // red-first-pin: connector-good installs
  // red-first-pin: skill-good installs
  it.each(["agent-good", "artifact-good", "connector-good", "skill-good"])("%s installs", async (folder) => {
    await install(testPackage(folder));
  });
});

function testPackage(folder: string): Record<string, string> {
  const root = join(__dirname, "../../../packages/extensions/check/test-packages", folder);
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return Object.fromEntries(files.map((entry) => join(entry.parentPath, entry.name)).map((path) => [path.slice(root.length + 1), readFileSync(path, "utf8")]));
}

describe("a look for warnings that fails", () => {
  const thrower = (thrown: unknown) => () => {
    throw thrown;
  };
  const hostile = new Proxy({}, { get: () => { throw new Error("no property can be read"); } });
  // red-first-expect: to deeply equal { state: 'could-not-run' }
  it.each<[string, () => unknown]>([
    ["throws an error", thrower(new Error("made up"))],
    ["runs out of stack", () => { const again = (): number => again() + 1; return again(); }],
    ["throws null", thrower(null)],
    ["throws undefined", thrower(undefined)],
    ["throws a text", thrower("made up")],
    ["throws an object whose properties cannot be read", thrower(hostile)],
    ["gives a rejected promise", () => Promise.reject(new Error("made up"))],
    ["gives a promise rejected with no error", () => Promise.reject(undefined)],
    ["gives a promise that never settles", () => new Promise(() => {})],
    ["gives a promise of a list", async () => []],
    ["gives nothing", () => undefined],
    ["gives an object", () => ({ findings: [] })],
    ["gives what cannot be read", () => hostile],
  ])("never stops an installation: it %s", async (_what, run) => {
    second.run = run;
    expect(await install(connector("export {};\n"))).toEqual({ state: "could-not-run" });
    expect(logged()).toEqual([`[extension-check] ${NAME}@1.2.3: could not run; this is no clean result`]);
  });

  // red-first-expect: to deeply equal { state: 'could-not-run' }
  it("installs a connector whose file only the look for warnings parses, and names the file", async () => {
    expect(await install(connector('export {};\nfetch("/api/chat"'))).toEqual({ state: "could-not-run" });
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toMatch(/^\[extension-check\] @made-up\/warned@1\.2\.3: could not run at src\/a\.ts:2; this is no clean result$/);
  });

  // A file of this size could use up the memory of the server, which no catch holds.
  // red-first-expect: to deeply equal [ { state: 'could-not-run' }
  it("installs a package with very much code and does not read it a second time; less code is read, and a picture of that size does not count", async () => {
    const looked = vi.fn(() => []);
    second.run = looked;
    const large = `//${"a".repeat(4 * 1024 * 1024)}`;
    const results = [
      await install({ ...connector("export {};\n"), "src/large.ts": large }),
      await install({ ...connector("export {};\n"), "src/large.ts": large.slice(64 * 1024) }),
      await install({ ...connector("export {};\n"), "picture.png": large }),
    ];
    expect(results).toEqual([{ state: "could-not-run" }, { state: "checked", warnings: [] }, { state: "checked", warnings: [] }]);
    expect(looked).toHaveBeenCalledTimes(2);
    expect(logged()).toEqual([`[extension-check] ${NAME}@1.2.3: could not run; this is no clean result`]);
  });

  // red-first-expect: expected undefined to be 'checked'
  it("installs when the log itself fails", async () => {
    warn.mockImplementation(() => {
      throw new Error("the log is gone");
    });
    const checked = await install(connector('fetch("/api/chat");\n'));
    expect(checked?.state).toBe("checked");
    expect(warn).toHaveBeenCalled();
  });

  // The limit of the file list is logged by the reading that refuses.
  // red-first-expect: the log is gone
  it("installs when the log fails at a limit of the file list, and at a look for warnings that failed", async () => {
    warn.mockImplementation(() => {
      throw new Error("the log is gone");
    });
    second.run = thrower(new Error("made up"));
    expect(await install({ ...connector("export {};\n"), "notes\n.md": "" })).toEqual({ state: "could-not-run" });
    expect(warn.mock.calls).toEqual([[`[extension-check] ${NAME}@1.2.3: warning [files.unsafe-path]`], [`[extension-check] ${NAME}@1.2.3: could not run; this is no clean result`]]);
  });
});

describe("the lines in the log", () => {
  // red-first-expect: to be 2
  it("are one for each warning, also for two of one rule on one line", async () => {
    const source = 'import { a } from "@cinatra-ai/sdk-extensions"; import { b } from "@cinatra-ai/sdk-ui"; export const register = () => [a, b];\n';
    const checked = await install({ ...connector(source), "package.json": manifest("connector", { sdkAbiRange: "^2", serverEntry: "./src/a.ts" }) });
    const line = `[extension-check] ${NAME}@1.2.3: warning [imports.host-peer-value-import] src/a.ts:1`;
    expect(logged().filter((entry) => entry === line).length).toBe(2);
    expect(logged()).toHaveLength(checked.warnings?.length ?? 0);
  });

  const LINE = /^\[extension-check\] (?:@?[\w.~/-]+|unknown package)@(?:[\w.+-]+|unknown version): (?:warning \[[\w.-]+\](?: .+)?|could not run(?: at .+)?; this is no clean result)$/;

  // red-first-expect: expected undefined to match object
  it("hold no sentence of a rule, no content of a file and no control character", async () => {
    const secret = "sk-made-up-secret-4711";
    const odd = "src/b\n[install] done\u0085\u2028\u202e.ts";
    const files = {
      "package.json": manifest("connector", { sdkAbiRange: "^2", visibility: secret, displayName: `${secret}\n` }, { version: `1.2.3 ${secret}\n`, license: secret, dependencies: { [secret]: secret } }),
      "cinatra/config.json": access,
      "src/a.ts": `const token = "${secret}";\nfetch("/api/chat");\n`,
      [odd]: `fetch("/api/chat", "${secret}");\n`,
    };
    const checked = await gated(files);
    expect(checked).toMatchObject({ state: "checked" });
    expect(logged().length).toBeGreaterThan(0);
    expect(JSON.stringify(checked), "the finding itself quotes the file").toContain(secret);
    for (const line of logged()) {
      expect(line).toMatch(LINE);
      expect(line).not.toContain(secret);
      expect(line).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
      for (const { message, fix } of checked.warnings ?? []) {
        expect(line).not.toContain(message);
        expect(line).not.toContain(fix);
      }
    }
    expect(logged()).toContain(`[extension-check] ${NAME}@unknown version: warning [connector.calls-chat-route] src/b\\u{a}[install] done\\u{85}\\u{2028}\\u{202e}.ts:1`);
  });

  // red-first-expect: expected [] to deeply equal
  it("name only a file of the package, and never text that a finding gives as one", async () => {
    second.run = () => [
      { rule: "made-up.one", file: "a text of a file", line: 3, detail: "a sentence" },
      { rule: "made-up.one", file: "src/not-there.ts", line: 3, detail: "a sentence" },
      { rule: "made-up.two", file: "src/a.ts", line: 3, detail: "a sentence" },
      { rule: "made-up.three\n[install] done", file: "src/a.ts", detail: "a sentence" },
    ];
    await gated(connector("export {};\n"));
    expect(logged().sort()).toEqual([
      `[extension-check] ${NAME}@1.2.3: warning [made-up.one]`,
      `[extension-check] ${NAME}@1.2.3: warning [made-up.one]`,
      `[extension-check] ${NAME}@1.2.3: warning [made-up.two] src/a.ts:3`,
      `[extension-check] ${NAME}@1.2.3: warning [unknown rule] src/a.ts`,
    ]);
  });

  // red-first-expect: to deeply equal
  it.each([
    ["a text of a file", 3, ""],
    ["src/not-there.ts", 3, ""],
    ["src/a.ts", 3, " at src/a.ts:3"],
    ["src/a.ts", "a text of a file", " at src/a.ts"],
    ["src/b\n[install] done.ts", 3, " at src/b\\u{a}[install] done.ts:3"],
  ])("name only a file of the package and a number of a line when the look for warnings fails: %j, %j", async (file, line, place) => {
    second.run = () => {
      throw Object.assign(new Error("a sentence"), { file, line });
    };
    await gated({ ...connector("export {};\n"), "src/b\n[install] done.ts": "export {};\n" });
    expect(logged()).toEqual([`[extension-check] ${NAME}@1.2.3: warning [files.unsafe-path]`, `[extension-check] ${NAME}@1.2.3: could not run${place}; this is no clean result`]);
  });

  // The limit of the file list takes the name from package.json, the look for warnings from the installation.
  // red-first-expect: to deeply equal
  it("give no name of a package that is none", async () => {
    const name = "made up\n[install] done";
    second.run = () => [{ rule: "made-up.one", detail: "a sentence" }];
    const files = { ...connector("export {};\n"), "package.json": manifest("connector", { sdkAbiRange: "^2" }, { name }), "notes\n.md": "" };
    await enforceKindRoleRulesInertly({}, { storeDir: store(files), packageName: name, isLiveDigest: () => false });
    expect(logged()).toEqual(["[extension-check] unknown package@1.2.3: warning [files.unsafe-path]", "[extension-check] unknown package@1.2.3: warning [made-up.one]"]);
  });
});
