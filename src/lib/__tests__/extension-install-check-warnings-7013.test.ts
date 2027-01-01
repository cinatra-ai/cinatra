// cinatra#7013: what the common check finds beyond the refusals of an installation
// is returned as warnings and written to the server log, and a look for warnings that
// fails stops no installation.
// Each package is one tarball. The real store unpacks and verifies it, and the readers
// of the production pipeline read the same files. Replaced are the registry, the database,
// the trust policy (these packages are not signed), the activation and the removal.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as tar from "tar";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What stands in for the look for warnings (the call that leaves no rule out); the refusing call always runs as it is. */
// The entry of a package at which the file system fails, by the function that reads it.
const broken = vi.hoisted(() => ({ lstat: "", readdir: "" }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const failing = (name: "lstat" | "readdir") => (...args: unknown[]) => {
    if (broken[name] && String(args[0]).endsWith(broken[name])) throw Object.assign(new Error("made-up failure"), { code: "EIO", path: args[0] });
    return (real[`${name}Sync`] as (...args: unknown[]) => unknown)(...args);
  };
  const changed = { ...real, lstatSync: failing("lstat"), readdirSync: failing("readdir") };
  return { ...changed, default: changed };
});
const second = vi.hoisted(() => ({ run: null as null | ((tree: { readText: (path: string) => string }) => unknown) }));
vi.mock("../../../packages/extensions/check/src/index.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../packages/extensions/check/src/index.mjs")>();
  // The reading that refuses leaves many rules out, and the second one at most one.
  const packageFindings = ((tree: never, pkg: never, options?: { unusedRules?: ReadonlySet<string> }) =>
    second.run && (options?.unusedRules?.size ?? 0) < 2 ? second.run(tree) : real.packageFindings(tree, pkg, options as never)) as typeof real.packageFindings;
  return { ...real, packageFindings };
});
// A thread has modules of its own, so what a test puts in place of the rules runs here. Each other test starts the real thread.
const thread = vi.hoisted(() => ({ limit: null as null | number, code: null as null | string, started: 0, said: null as unknown, given: {} as { timeoutMs?: number; resourceLimits?: unknown } }));
vi.mock("node:worker_threads", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:worker_threads")>();
  const inPlace = (await import("./helpers/reading-in-place")).withReadingInPlace(real);
  function Worker(file: URL, options: never) {
    thread.given.resourceLimits = (options as { resourceLimits?: unknown }).resourceLimits;
    thread.started += 1;
    if (second.run || broken.lstat || broken.readdir) return new inPlace.Worker(file, options);
    const started = new real.Worker(thread.code === null ? file : new URL(`data:text/javascript,${encodeURIComponent(thread.code)}`), options);
    return started.once("message", (message) => void (thread.said = message));
  }
  return { ...real, Worker, default: { ...real, Worker } };
});
vi.mock("../../../packages/extensions/check/src/supervise.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../packages/extensions/check/src/supervise.mjs")>();
  return { ...real, superviseThread: ((prepare, options) => {
    thread.given.timeoutMs = options.timeoutMs;
    return real.superviseThread(prepare, { ...options, timeoutMs: thread.limit ?? options.timeoutMs });
  }) as typeof real.superviseThread };
});

import { PRIVATE_ORG_REPO_SLUGS } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { installExtensionFromRegistry, installExtensionFromSuppliedSnapshot, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { makeDefaultSuppliedInstallPipelineDeps } from "@/lib/extension-install-pipeline-deps";
import { enforceKindRoleRulesInertly, KindRoleRuleError, RULES_THAT_ONLY_WARN_AT_INSTALL } from "@/lib/extension-kind-role-install-gate";
import { materializePackageToStore } from "@/lib/extension-package-store";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { captureOutput } from "./helpers/captured-output";

type Checked = { state: string; warnings?: Array<{ rule: string; severity: string; file?: string; line?: number; message: string; fix: string }> };
type Files = Record<string, string>;
type Manifest = { name: string; version: string; license?: string; cinatra: Record<string, unknown> };

const root = mkdtempSync(join(tmpdir(), "check-warnings-"));
beforeEach(() => {
  second.run = null;
  Object.assign(thread, { limit: null, code: null, started: 0, said: null, given: {} });
  Object.assign(broken, { lstat: "", readdir: "" });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A made-up address of a private network. */
const INTERNAL_ADDRESS = [10, 1, 2, 3].join(".");

/** A test package of the check, with more files and another manifest where a test gives them. */
function testPackage(folder: string, more: Files = {}, change: (manifest: Manifest) => void = () => {}): Files {
  const at = join(__dirname, "../../../packages/extensions/check/test-packages", folder);
  const paths = readdirSync(at, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  const files: Files = Object.fromEntries(paths.map((path) => [path.slice(at.length + 1), readFileSync(path, "utf8")]));
  const manifest = JSON.parse(files["package.json"]) as Manifest;
  change(manifest);
  // With an ignore file the repository says what npm leaves out, so no rule asks for that.
  return { ...files, ".npmignore": "", "package.json": JSON.stringify(manifest), ...more };
}

/** The bytes of a tarball with these files, in the layout of npm. */
async function pack(files: Files): Promise<Buffer> {
  const at = mkdtempSync(join(root, "source-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, "package", path)), { recursive: true });
    writeFileSync(join(at, "package", path), text);
  }
  await tar.c({ gzip: true, portable: true, cwd: at, file: join(at, "package.tgz") }, ["package"]);
  return readFileSync(join(at, "package.tgz"));
}

const repository = { type: "git" as const, host: "github" as const, repo: "example-org/made-up", ref: "main", resolvedSha: "a".repeat(40) };

/** Runs the installation of the package that these files are: from the registry, or supplied as an uploaded archive or a repository. */
async function run(files: Files, supplied: boolean | "repository" = false, change: Record<string, unknown> = {}) {
  const { name, version } = JSON.parse(files["package.json"]) as Manifest;
  const bytes = await pack(files);
  const integrity = sriForBytes(bytes);
  const { readRequestedPorts, readDeclaredCompat, readComposedAgentOas, readDependencyEdges, readAccessDeclaration, readAssistantInstallSignals, readSkillPackagingSignals, readWidgetAuthTokenKeys, readWidgetStreamMetadataClaims, preflightMigrations, materializeSupplied, computeStoreTreeDigest } =
    await makeDefaultSuppliedInstallPipelineDeps();
  const calls = { begun: 0, finalized: 0, removed: 0 };
  const deps = {
    ...makeTestInstallPipelineDeps(),
    readRequestedPorts, readDeclaredCompat, readComposedAgentOas, readDependencyEdges, readAccessDeclaration, readAssistantInstallSignals, readSkillPackagingSignals, readWidgetAuthTokenKeys, readWidgetStreamMetadataClaims, preflightMigrations,
    resolveIntegrity: async () => ({ integrity, registryUrl: "https://registry.cinatra.ai" }),
    materialize: (input: Parameters<typeof materializePackageToStore>[0]) => materializePackageToStore(input, { fetchTarball: async () => ({ bytes, integrity }) }),
    beginInstallOp: async () => void (calls.begun += 1),
    finalizeInstallOp: async () => void (calls.finalized += 1),
    gcStoreDir: async () => void (calls.removed += 1),
    ...change,
  };
  const input = { packageName: name, version, orgId: null, storeRoot: mkdtempSync(join(root, "store-")) };
  if (!supplied) return { attempt: installExtensionFromRegistry(input, deps), calls };
  const unpacked = await materializeSupplied({ packageName: name, version, tarball: bytes, storeRoot: mkdtempSync(join(root, "digest-")) });
  const contentDigest = await computeStoreTreeDigest(unpacked.storeDir);
  const provenance = supplied === "repository" ? { ...repository, contentDigest } : { type: "local" as const, path: "made-up.tgz", contentDigest };
  const attempt = installExtensionFromSuppliedSnapshot({ ...input, supplied: { tarball: bytes, provenance } }, { ...deps, materializeSupplied, computeStoreTreeDigest, recordSuppliedProvenance: async () => undefined, ...change });
  return { attempt, calls };
}

/** Installs the package, shows that it is installed, and gives what the look for warnings answered. */
async function install(files: Files, supplied: boolean | "repository" = false): Promise<Checked> {
  const { attempt, calls } = await run(files, supplied);
  const result = (await attempt) as { installed: boolean; checkWarnings?: Checked };
  expect({ ...calls, installed: result.installed }).toEqual({ begun: 1, finalized: 1, removed: 0, installed: true });
  return result.checkWarnings as Checked;
}

const unlicensed = (manifest: Manifest) => void delete manifest.license;

describe("a package that breaks a rule which refuses no installation", () => {
  // red-first-expect: expected undefined to match object
  it.each([
    ["agent", testPackage("agent-good", {}, unlicensed), { rule: "manifest.license-missing", file: "package.json" }],
    ["artifact", testPackage("artifact-good", {}, unlicensed), { rule: "manifest.license-missing", file: "package.json" }],
    ["skill", testPackage("skill-good", {}, unlicensed), { rule: "manifest.license-missing", file: "package.json" }],
    ["connector", testPackage("connector-good", { "src/a.mjs": '// one\nfetch("/api/chat");\n' }), { rule: "connector.calls-chat-route", file: "src/a.mjs", line: 2 }],
    ["connector that asks for a port that writes artifacts", testPackage("connector-good", {}, (manifest) => void (manifest.cinatra.requestedHostPorts = ["objects"])), { rule: "border.connector-requests-artifact-writing-port" }],
  ])("installs, and the warning is in the result: %s", async (_what, files, warning) => {
    const checked = await install(files);
    expect(checked).toMatchObject({ state: "checked" });
    expect(checked.warnings).toEqual([expect.objectContaining({ ...warning, severity: "warning", message: expect.stringMatching(/\S/), fix: expect.stringMatching(/\S/) })]);
    expect(RULES_THAT_ONLY_WARN_AT_INSTALL.flatMap(({ rules }) => rules)).toContain(warning.rule);
  });

  // red-first-expect: expected undefined to deeply equal
  it.each(["agent-good", "artifact-good", "connector-good", "skill-good"])("installs with no warning when it breaks none: %s", async (folder) => {
    expect(await install(testPackage(folder))).toEqual({ state: "checked", warnings: [] });
  });
});

describe("a rule that refuses for some names only", () => {
  // red-first-expect: expected undefined to match object
  it("does not refuse for an import that differs from a file in capitals, and the warning is in the result", async () => {
    const files = testPackage("connector-good", { "register.mjs": 'import "./Helper.mjs";\nexport function register() {}\n', "helper.mjs": "export {};\n" }, (manifest) => void (manifest.cinatra.serverEntry = "./register.mjs"));
    expect(await install(files)).toMatchObject({ state: "checked", warnings: [{ rule: "manifest.file-name-case", severity: "warning", file: "helper.mjs" }] });
  });
});

// A thread that has said that nothing refuses the package, and one that has not.
const REFUSES_NOTHING = 'import { parentPort } from "node:worker_threads";\nparentPort.postMessage({ part: { refusals: [], files: [] } });\n';
// One that loads and then fails before it has read the package.
const FAILS_AFTER_THE_START = 'import { parentPort } from "node:worker_threads";\nparentPort.postMessage({ part: { loaded: true } });\nthrow new Error("made-up failure");\n';
const USES_UP_ITS_MEMORY = "const kept = [];\nfor (;;) kept.push(new Array(1e6).fill(0.5));";
const ROADS: Array<[string, boolean | "repository"]> = [["the registry", false], ["an uploaded archive", true], ["a repository", "repository"]];

describe("a package that was not read to the end", () => {
  /** What the installation throws. Nothing of it was begun, and only the folder that it placed is removed. */
  async function refusal(supplied: boolean | "repository" = false): Promise<unknown> {
    const { attempt, calls } = await run(testPackage("connector-good"), supplied);
    const thrown = await attempt.then(() => "it installed", (error: unknown) => (error as Error).message);
    expect(calls).toEqual(thrown === "it installed" ? { begun: 1, finalized: 1, removed: 0 } : { begun: 0, finalized: 0, removed: 1 });
    return thrown;
  }

  // red-first-expect: expected 'it installed' to be
  it.each(ROADS)("is not installed from %s when its reading is stopped", async (_road, supplied) => {
    Object.assign(thread, { limit: 200, code: "for (;;);" });
    expect(await refusal(supplied)).toBe("refusing to install @example-org/made-up-connector: the check of its files did not end within 20 seconds.");
  });

  // red-first-expect: expected 'it installed' to be
  it("is not installed when the real reading is stopped", async () => {
    thread.limit = 1;
    expect(await refusal()).toBe("refusing to install @example-org/made-up-connector: the check of its files did not end within 20 seconds.");
  });

  // red-first-expect: expected 'it installed' to be
  it.each([
    ["ends without an answer", "", "did not load"],
    ["does not load", "import 'made-up:module';", "did not load"],
    ["fails after it has loaded", FAILS_AFTER_THE_START, "failed"],
    ["uses up its memory", USES_UP_ITS_MEMORY, "ran out of memory"],
  ])("is not installed when its thread %s", async (_what, code, why) => {
    thread.code = code;
    expect(await refusal()).toBe(`refusing to install @example-org/made-up-connector: the check of its files ${why}.`);
  }, 30_000);
});

describe("an installed version, when a newer one was not read to the end", () => {
  // The update of a package and a second version beside the first both come through this pipeline, each with a journal row of its own.
  // red-first-expect: expected 'it installed' to contain
  it.each([
    ["the update", undefined],
    ["the second version", "sbs:@example-org/made-up-connector@0.2.0:(global)"],
  ])("stays as it is: %s", async (_what, installOpId) => {
    const storeRoot = mkdtempSync(join(root, "store-"));
    const written: string[] = [];
    const place = async (version: string) => {
      const bytes = await pack(testPackage("connector-good", {}, (manifest) => void (manifest.version = version)));
      const integrity = sriForBytes(bytes);
      const deps = {
        ...makeTestInstallPipelineDeps(),
        resolveIntegrity: async () => ({ integrity, registryUrl: "https://registry.cinatra.ai" }),
        materialize: (input: Parameters<typeof materializePackageToStore>[0]) => materializePackageToStore(input, { fetchTarball: async () => ({ bytes, integrity }) }),
        gcStoreDir: async (storeDir: string) => rmSync(storeDir, { recursive: true }),
        beginInstallOp: async () => void written.push(`begin ${version}`),
        recordProvenance: async () => void written.push(`provenance ${version}`),
        finalizeInstallOp: async () => void written.push(`finalize ${version}`),
      };
      return installExtensionFromRegistry({ packageName: "@example-org/made-up-connector", version, orgId: null, storeRoot, ...(installOpId ? { installOpId } : {}) }, deps);
    };
    const listed = () => readdirSync(storeRoot, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.endsWith(".tgz")).map((entry) => join(entry.parentPath, entry.name)).sort();
    expect((await place("0.1.0")).installed).toBe(true);
    const [filesBefore, writtenBefore] = [listed(), [...written]];
    expect(filesBefore.length).toBeGreaterThan(0);

    Object.assign(thread, { limit: 200, code: "for (;;);" });
    expect(await place("0.2.0").then(() => "it installed", (error: unknown) => (error as Error).message)).toContain("did not end within 20 seconds");
    expect({ files: listed(), written }).toEqual({ files: filesBefore, written: writtenBefore });
  });
});

describe("the two readings of a package", () => {
  // red-first-pin: start one thread for a package that installs
  it("start one thread for a package that installs", async () => {
    await install(testPackage("connector-good"));
    expect(thread.started).toBe(1);
  });

  // red-first-expect: to deeply equal
  it("start one thread also for a package that is refused, and it says first that it has loaded", async () => {
    const { attempt } = await run(testPackage("agent-bad"));
    expect(await attempt.then(() => null, (thrown: unknown) => thrown)).toBeInstanceOf(KindRoleRuleError);
    expect({ started: thread.started, said: thread.said }).toEqual({ started: 1, said: { part: { loaded: true } } });
  });
});

describe("a package that is refused", () => {
  // Each rule id is the one the installation gave before it looked for warnings.
  // red-first-pin: is refused by the same rule, and no warning is looked for: agent
  // red-first-pin: is refused by the same rule, and no warning is looked for: artifact
  // red-first-pin: is refused by the same rule, and no warning is looked for: connector
  // red-first-pin: is refused by the same rule, and no warning is looked for: skill
  it.each([
    ["agent", testPackage("agent-bad"), "roles.program-file-in-agent"],
    ["artifact", testPackage("artifact-bad"), "manifest.artifact-extraneous-keys"],
    ["connector", testPackage("connector-good", {}, (manifest) => void (manifest.cinatra.fieldRenderers = [{ id: "made-up-step" }])), "roles.hitl-declaration-outside-agent"],
    ["skill", testPackage("skill-bad"), "roles.hitl-declaration-outside-agent"],
  ])("is refused by the same rule, and no warning is looked for: %s", async (_kind, files, rule) => {
    const looked = vi.fn(() => []);
    second.run = looked;
    const { attempt, calls } = await run(files);
    const error = await attempt.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(KindRoleRuleError);
    expect([...new Set((error as KindRoleRuleError).findings.map((finding) => finding.rule))]).toEqual([rule]);
    expect(calls).toEqual({ begun: 0, finalized: 0, removed: 1 });
    expect(looked).not.toHaveBeenCalled();
  });

  // red-first-pin: is refused for a sign-in method that this application does not know
  it("is refused for a sign-in method that this application does not know", async () => {
    const { attempt, calls } = await run(testPackage("connector-good", {}, (manifest) => void (manifest.cinatra.signInMethods = ["google", "made-up"])));
    expect(await attempt.then(() => "it installed", (thrown: unknown) => (thrown as Error).message)).toBe(
      '[kind-role-rules] refusing to install @example-org/made-up-connector:\n  [manifest.connector-connection-fields] package.json: "made-up" is not a sign-in method this Cinatra knows.',
    );
    expect(calls).toEqual({ begun: 0, finalized: 0, removed: 1 });
  });
});

describe("the rules about a finished package", () => {
  // A path that npm packs. The roads for a repository and for an upload pack the files again and
  // refuse this one there, so the second half shows the setting of the pipeline and no such upload.
  const long = `src/${"a".repeat(120)}.txt`;

  // red-first-expect: expected [ undefined, undefined ] to deeply equal
  it("run for a package from the registry, and not for a supplied one", async () => {
    const files = testPackage("connector-good", { [long]: "" });
    expect([await install(files), await install(files, true)]).toEqual([
      { state: "checked", warnings: [expect.objectContaining({ rule: "files.path-too-long", severity: "warning", file: long })] },
      { state: "checked", warnings: [] },
    ]);
  });
});

describe("a rule that the installation took into its look last", () => {
  const road = "artifact_materialize";
  const send = { component_type: "ApiNode", id: "send", name: "send", metadata: { cinatra: { publishes: true, publishRows: [{ label: "Text", input: "text" }] } } };
  // red-first-expect: expected { state: 'checked', warnings: [] } to match object
  it.each<[string, string, Files, string]>([
    ["an import of the application", "imports.core-internal", { "src/a.mjs": 'import a from "@/lib/made-up";\n' }, "src/a.mjs"],
    ["a port that the host does not have", "ctx-ports.undocumented-access", { "register.mjs": "export function register(ctx) { ctx.madeUp(); }\n" }, "register.mjs"],
    ["a read of the file system", "fs-ban.direct-filesystem-access", { "src/a.mjs": 'import { readFileSync } from "node:fs";\n' }, "src/a.mjs"],
    ["a read of the environment", "env-ban.direct-process-env-access", { "src/a.mjs": "export const key = process.env.MADE_UP;\n" }, "src/a.mjs"],
    ["a road that creates an artifact", "border.connector-creates-artifact", { "src/a.mjs": `export const road = "${road}";\n` }, "src/a.mjs"],
    ["a log file", "packlist.forbidden-file", { "src/made-up.log": "a line\n" }, "src/made-up.log"],
    ["a file with the name of a folder that no package has", "packlist.forbidden-file", { "src/node_modules": "a line\n" }, "src/node_modules"],
    ["an internal host", "hygiene.internal-hostname-reference", { "src/notes.md": `Ask ${INTERNAL_ADDRESS} for more.\n` }, "src/notes.md"],
    ["a publish step without an item", "flow.publish-step-without-item", { "cinatra/made-up.json": JSON.stringify({ component_type: "Flow", nodes: [{ $component_ref: "send" }], $referenced_components: { send } }) }, "cinatra/made-up.json"],
  ])("warns of %s, and the package is installed", async (_what, rule, files, file) => {
    const entry = "register.mjs" in files ? "./register.mjs" : undefined;
    const given = testPackage("connector-good", files, (manifest) => void (entry && (manifest.cinatra.serverEntry = entry)));
    for (const supplied of [false, true]) expect(await install(given, supplied)).toMatchObject({ state: "checked", warnings: [{ rule, severity: "warning", file }] });
  });

  // red-first-expect: to match object
  it("reads no comment as code, and no library that the package brings as its own", async () => {
    const files = { "src/a.mjs": '// import a from "@/lib/made-up"; process.env\nexport {};\n', "node_modules/made-up/index.js": "module.exports = process.env.MADE_UP;\n", "node_modules/made-up/package.json": '{"name":"made-up","version":"1.0.0"}' };
    expect(await install(testPackage("connector-good", files))).toEqual({ state: "checked", warnings: [] });
    const started = { "src/register.mjs": 'export * from "../node_modules/made-up/index.js";\nexport * from "./own.mjs";\n', "src/own.mjs": "export const own = (ctx) => ctx.own();\n", "node_modules/made-up/index.js": "export const help = (ctx) => ctx.madeUp();\n" };
    expect(await install(testPackage("connector-good", started, (manifest) => void (manifest.cinatra.serverEntry = "./src/register.mjs")))).toMatchObject({ state: "checked", warnings: [{ rule: "ctx-ports.undocumented-access", file: "src/own.mjs" }] });
    const named = { "src/register.mjs": 'export * from "./node_modules";\n', "src/node_modules": "export const help = (ctx) => ctx.madeUp();\n" };
    expect((await install(testPackage("connector-good", named, (manifest) => void (manifest.cinatra.serverEntry = "./src/register.mjs")))).warnings?.map(({ rule, file }) => [rule, file]).sort()).toEqual([["ctx-ports.undocumented-access", "src/node_modules"], ["packlist.forbidden-file", "src/node_modules"]]);
  });

  // red-first-expect: to include
  it.each<[string, unknown, string, string, string]>([
    ["an import in a file that a pattern publishes", ["dist/**"], "dist/ask.mjs", 'import a from "@/lib/made-up";\n', "imports.core-internal"],
    ["a private repository that a file of data names", ["cinatra"], "cinatra/words.json", JSON.stringify({ note: PRIVATE_ORG_REPO_SLUGS[0] }), "hygiene.private-repo-reference"],
  ])("warns of %s, from each road", async (_what, names, file, text, rule) => {
    const given = testPackage("connector-good", { [file]: text }, (manifest) => void Object.assign(manifest, { files: names }));
    for (const supplied of [false, true, "repository"] as const) {
      const { state, warnings } = await install(given, supplied);
      expect(state).toBe("checked");
      expect(warnings?.map((w) => `${w.rule} ${w.file}`)).toContain(`${rule} ${file}`);
    }
  });

  // The host reads the definition of an agent from the repository, published or not.
  // red-first-pin: warns of the flow of an agent that its repository does not publish
  it("warns of the flow of an agent that its repository does not publish", async () => {
    const flow = JSON.stringify({ component_type: "Flow", name: "f", nodes: [{ name: "a" }, { name: "a" }] });
    const given = testPackage("agent-good", { "cinatra/oas.json": flow }, (manifest) => void Object.assign(manifest, { files: ["src"] }));
    const { warnings } = await install(given, "repository");
    expect(warnings?.map((w) => w.rule)).toEqual(["flow.end-step-not-one", "flow.start-step-not-one"]);
  });

  // red-first-pin: reads of a repository only what npm would publish
  it("reads of a repository only what npm would publish", async () => {
    const files = { "tools/a.mjs": 'import "node:fs/promises";\nexport const key = process.env.MADE_UP;\n', "tools/made-up.log": `http://${INTERNAL_ADDRESS}/\n` };
    expect(await install(testPackage("connector-good", files, (manifest) => void Object.assign(manifest, { files: ["src"] })), "repository")).toEqual({ state: "checked", warnings: [] });
  });
});

describe("a look for warnings that fails", () => {
  const thrower = (thrown: unknown) => () => {
    throw thrown;
  };
  const hostile = new Proxy({}, { get: () => { throw new Error("no property can be read"); } });

  // red-first-expect: expected undefined to deeply equal
  it.each<[string, () => unknown]>([
    ["throws an error", thrower(new Error("made up"))],
    ["runs out of stack", () => { const again = (): number => again() + 1; return again(); }],
    ["throws null", thrower(null)],
    ["throws undefined", thrower(undefined)],
    ["throws a text", thrower("made up")],
    ["throws an object whose properties cannot be read", thrower(hostile)],
    ["gives a rejected promise", () => Promise.reject(new Error("made up"))],
    ["gives a promise that does not settle", () => new Promise(() => {})],
    ["gives nothing", () => undefined],
    ["gives an object", () => ({ findings: [] })],
    ["gives what cannot be read", () => hostile],
  ])("lets the package install, and says that it could not run: it %s", async (_what, look) => {
    second.run = look;
    expect(await install(testPackage("connector-good"))).toEqual({ state: "could-not-run" });
  });

  // red-first-expect: expected 'it installed' to contain
  it("lets a connector install whose file only that look parses", async () => {
    // Outside what `files` publishes: a published file is parsed by the connector model rule too, and that one refuses (cinatra#7999).
    const publishes = (manifest: Manifest) => void ((manifest as Record<string, unknown>).files = ["src", "cinatra"]);
    const broken = 'fetch("/api/chat"';
    expect(await install(testPackage("connector-good", { "tools/a.mjs": broken }, publishes))).toEqual({ state: "could-not-run" });
    const published = await install(testPackage("connector-good", { "src/a.mjs": broken }, publishes)).then(() => "it installed", String);
    expect(published).toContain("src/a.mjs does not parse");
  });
});

describe("a look for warnings that would open more than 4 MiB of files", () => {
  // Such files could use up the memory of the server, which no catch stops.
  const LIMIT = 4 * 1024 * 1024;
  const text = (size: number) => `//${"a".repeat(size - 2)}`;
  const license = (name: string) => (manifest: Manifest) => void (manifest.license = `SEE LICENSE IN ${name}`);

  // red-first-expect: expected undefined to deeply equal
  it.each([
    ["one code file", testPackage("connector-good", { "src/a.mjs": text(LIMIT) })],
    ["code files that are too large together", testPackage("connector-good", { "src/a.mjs": text(LIMIT / 2), "src/b.mjs": text(LIMIT / 2) })],
    ["the license file that package.json names, a PDF", testPackage("connector-good", { "LICENSE.pdf": text(LIMIT) }, license("LICENSE.pdf"))],
    ["a license file", testPackage("connector-good", { LICENSE: text(LIMIT) })],
    // The limit held for this file before too: red-first-pin: an agent's license file that package.json names
    ["an agent's license file that package.json names", testPackage("agent-good", { LICENSE: text(LIMIT) }, license("LICENSE"))],
    ["the README", testPackage("connector-good", { "README.md": text(LIMIT) })],
    ["the README, the last file that is opened", testPackage("skill-good", { "README.md": text(LIMIT) })],
    ["the connection settings", testPackage("connector-good", { "cinatra/config.json": testPackage("connector-good")["cinatra/config.json"] + " ".repeat(LIMIT) })],
    ["the definition of an agent", testPackage("agent-good", { "cinatra/oas.json": testPackage("agent-good")["cinatra/oas.json"] + " ".repeat(LIMIT) })],
    ["package.json", testPackage("connector-good", {}, (manifest) => void ((manifest as Record<string, unknown>).description = text(LIMIT)))],
  ])("lets the package install, and says that it could not run: %s", async (_what, files) => {
    expect(await install(files)).toEqual({ state: "could-not-run" });
  });

  // red-first-expect: expected undefined to deeply equal
  it.each([
    ["a code file a little below the limit", testPackage("connector-good", { "src/a.mjs": text(LIMIT - 64 * 1024) })],
    ["large files that no rule opens", testPackage("connector-good", { "picture.png": text(LIMIT), "data.json": text(LIMIT), "src/data-package.json": text(LIMIT), "LICENSE.pdf": text(LIMIT), "notes.txt": text(LIMIT) })],
  ])("runs all the same with %s", async (_what, files) => {
    expect(await install(files)).toEqual({ state: "checked", warnings: [] });
  });
});

describe("the server log", () => {
  let output: ReturnType<typeof captureOutput>;
  beforeEach(() => {
    output = captureOutput();
  });
  afterEach(() => output.restore());

  const NAME = "@example-org/made-up-connector";
  const LINE = `[extension-check] ${NAME}@0.1.0: `;
  // Published and below a folder `tests`: only the second look parses it. Another file of a connector that does not parse refuses the package (cinatra#7999).
  const unread = () =>
    testPackage("connector-good", { "tests/a.mjs": 'export {};\nfetch("/api/chat"' }, (manifest) => void Object.assign(manifest, { files: ["src", "cinatra", "tests"] }));
  const roads = ROADS;

  // red-first-pin: has no line for a package without warnings from the registry
  // red-first-pin: has no line for a package without warnings from an uploaded archive
  // red-first-pin: has no line for a package without warnings from a repository
  it.each(roads)("has no line for a package without warnings from %s", async (_road, supplied) => {
    expect(await install(testPackage("connector-good"), supplied)).toEqual({ state: "checked", warnings: [] });
    expect(output.ofTheCheck()).toEqual([]);
  });

  // red-first-expect: expected [] to deeply equal
  it.each(roads.flatMap(([road, supplied]) => (["agent", "artifact", "connector", "skill"] as const).map((kind) => [kind, road, supplied] as const)))("has the warning about a package of kind %s from %s, and returns it", async (kind, _road, supplied) => {
    const files = testPackage(`${kind}-good`, {}, unlicensed);
    const { name, version } = JSON.parse(files["package.json"]) as Manifest;
    expect(output.ofTheCheck()).toEqual([]);
    const checked = await install(files, supplied);
    expect(output.ofTheCheck()).toEqual([`[extension-check] ${name}@${version}: warning [manifest.license-missing] package.json`]);
    expect(checked).toMatchObject({ state: "checked", warnings: [{ rule: "manifest.license-missing", severity: "warning", file: "package.json" }] });
  });

  // red-first-expect: expected [] to deeply equal
  it.each(roads)("has one line for each warning about a package from %s", async (_road, supplied) => {
    const checked = await install(testPackage("connector-good", { "src/a.mjs": '// one\nfetch("/api/chat");\n' }, unlicensed), supplied);
    expect(checked.warnings?.map(({ rule }) => rule).sort()).toEqual(["connector.calls-chat-route", "manifest.license-missing"]);
    expect(output.ofTheCheck().sort()).toEqual([`${LINE}warning [connector.calls-chat-route] src/a.mjs:2`, `${LINE}warning [manifest.license-missing] package.json`]);
  });

  // red-first-pin: has no warning about a package from the registry that is refused
  // red-first-pin: has no warning about a package from an uploaded archive that is refused
  // red-first-pin: has no warning about a package from a repository that is refused
  it.each(roads)("has no warning about a package from %s that is refused", async (_road, supplied) => {
    const { attempt, calls } = await run(testPackage("connector-good", {}, (manifest) => {
      unlicensed(manifest);
      manifest.cinatra.fieldRenderers = [{ id: "made-up-step" }];
    }), supplied);
    const error = await attempt.then(() => null, (thrown: unknown) => thrown);
    expect((error as KindRoleRuleError).findings.map(({ rule }) => rule)).toEqual(["roles.hitl-declaration-outside-agent"]);
    expect(calls.begun).toBe(0);
    expect(output.ofTheCheck()).toEqual([]);
  });

  // A line says what the check found. It is no word about the installation, which a later step can still refuse.
  // red-first-expect: expected [] to deeply equal
  it.each(roads)("keeps the line about a package from %s that a later step refuses", async (_road, supplied) => {
    const refuse = async () => {
      throw new Error("made-up refusal");
    };
    const { attempt } = await run(testPackage("connector-good", {}, unlicensed), supplied, { finalizeInstallOp: refuse });
    await expect(attempt).rejects.toThrow("made-up refusal");
    expect(output.ofTheCheck()).toEqual([`${LINE}warning [manifest.license-missing] package.json`]);
    expect(output.all()).not.toMatch(/installed/i);
  });

  // red-first-expect: expected [] to deeply equal
  it.each(roads)("says that the look could not run, with the file it stopped at, for a package from %s", async (_road, supplied) => {
    expect(await install(unread(), supplied)).toEqual({ state: "could-not-run" });
    expect(output.ofTheCheck()).toEqual([`${LINE}could not run (failed) at tests/a.mjs:2; this is no clean result`]);
  });

  // The thread answers nothing for as long as it runs. It is ended, and the installation goes on.
  // red-first-expect: to deeply equal { state: 'stopped-after-20-seconds' }
  it.each(roads)("says that the look was stopped, and installs the package from %s", async (_road, supplied) => {
    Object.assign(thread, { limit: 500, code: `${REFUSES_NOTHING}for (;;);` });
    expect(await install(testPackage("connector-good", {}, unlicensed), supplied)).toEqual({ state: "stopped-after-20-seconds" });
    expect(output.ofTheCheck()).toEqual([`${LINE}stopped after 20 seconds; this is no clean result`]);
  });

  // red-first-expect: expected {} to deeply equal
  it("gives its thread 20 seconds and 512 MB", async () => {
    await install(testPackage("connector-good"));
    expect(thread.given).toEqual({ timeoutMs: 20_000, resourceLimits: { maxOldGenerationSizeMb: 512 } });
  });

  // red-first-expect: to deeply equal { state: 'could-not-run' }
  it.each([
    ["ends without an answer", "", "failed"],
    ["fails", 'throw new Error("a text of a file");', "failed"],
    ["uses up its memory", USES_UP_ITS_MEMORY, "out of memory"],
  ])("says that the look could not run when its thread %s, and why in a fixed word", async (_what, code, why) => {
    thread.code = REFUSES_NOTHING + code;
    expect(await install(testPackage("connector-good"))).toEqual({ state: "could-not-run" });
    expect(output.ofTheCheck()).toEqual([`${LINE}could not run (${why}); this is no clean result`]);
    expect(output.all()).not.toContain("a text of a file");
  }, 30_000);

  // Only the reading that refuses knows which steps of a flow are calls. Without that, this data reads as one.
  // red-first-pin: does not read the steps of a flow a second time
  it("does not read the steps of a flow a second time", async () => {
    const data = JSON.stringify({ id: "made-up", data: { tool: "extension_tool" } });
    expect(await install(testPackage("connector-good", { "cinatra/made-up.json": data }))).toEqual({ state: "checked", warnings: [] });
  });

  const big = `//${"a".repeat(4 * 1024 * 1024)}`;
  const half = `//${"a".repeat(2 * 1024 * 1024)}`;
  // Also where package.json, which holds the version, is itself the file that is too large.
  // red-first-expect: expected [] to deeply equal
  it.each([
    ["a code file", "src/a.mjs", testPackage("connector-good", { "src/a.mjs": big })],
    ["the first of two code files that are too large", "src/a.mjs", testPackage("connector-good", { "src/a.mjs": big, "src/b.mjs": big })],
    ["the second of two code files that are too large together", "src/b.mjs", testPackage("connector-good", { "src/a.mjs": half, "src/b.mjs": half })],
    ["the license file", "LICENSE", testPackage("connector-good", { LICENSE: big })],
    ["the README", "README.md", testPackage("connector-good", { "README.md": big })],
    ["the connection settings", "cinatra/config.json", testPackage("connector-good", { "cinatra/config.json": testPackage("connector-good")["cinatra/config.json"] + " ".repeat(big.length) })],
    ["package.json", "package.json", testPackage("connector-good", {}, (manifest) => void ((manifest as Record<string, unknown>).description = big))],
  ])("names the file with which the look became too large: %s", async (_what, path, files) => {
    expect(await install(files)).toEqual({ state: "could-not-run" });
    expect(output.ofTheCheck()).toEqual([`${LINE}could not run (failed) at ${path}; this is no clean result`]);
  });

  // red-first-expect: expected [] to deeply equal
  it("names that file also where a rule takes the failure and gives one of its own", async () => {
    second.run = (tree) => {
      try {
        tree.readText("src/a.mjs");
      } catch {
        throw Object.assign(new Error("a failure of the rule"), { file: "package.json" });
      }
    };
    expect(await install(testPackage("connector-good", { "src/a.mjs": big }))).toEqual({ state: "could-not-run" });
    expect(output.ofTheCheck()).toEqual([`${LINE}could not run (failed) at src/a.mjs; this is no clean result`]);
  });

  // red-first-expect: expected [] to deeply equal
  it.each(["src/a.mjs", "LICENSE"])("names the file that cannot be read: %s", async (path) => {
    second.run = (tree) => {
      for (const folder of readdirSync(root)) rmSync(join(root, folder, path), { force: true });
      return [tree.readText(path)];
    };
    expect(await gated(testPackage("connector-good", { "src/a.mjs": "export {};\n", LICENSE: "made up\n" }))).toEqual({ state: "could-not-run" });
    expect(output.ofTheCheck()).toEqual([`${LINE}could not run (failed) at ${path}; this is no clean result`]);
  });

  // The rules that refuse have nothing to read there, and the skill packaging verdict refuses such a package before.
  // red-first-expect: to deeply equal [ Array(1) ]
  it("names package.json when it is not there", async () => {
    expect(await gated({})).toEqual({ state: "could-not-run" });
    expect(output.ofTheCheck()).toEqual([`${LINE}could not run (failed) at package.json; this is no clean result`]);
  });

  // red-first-expect: expected 'it passed' to be 'EIO'
  it.each([
    ["file", { lstat: "/src/a.mjs" }],
    ["folder", { readdir: "/src" }],
  ])("refuses a package with a %s that cannot be listed", async (_what, at) => {
    Object.assign(broken, at);
    const thrown = await gated(testPackage("connector-good", { "src/a.mjs": "" })).then(() => "it passed", (error: unknown) => (error as Error & { code?: string }).code);
    expect(thrown).toBe("EIO");
    expect(output.ofTheCheck()).toEqual([]);
  });

  // red-first-expect: expected [] to deeply equal
  it("names the file that is nested too deep for the parser", async () => {
    const nested = `fetch("/api/chat"); ${"(".repeat(10_000)}1${")".repeat(10_000)};`;
    expect(await install(testPackage("connector-good", { "tools/a.mjs": nested }, (manifest) => void Object.assign(manifest, { files: ["src", "cinatra"] })))).toEqual({ state: "could-not-run" });
    expect(output.ofTheCheck()).toEqual([`${LINE}could not run (failed) at tools/a.mjs; this is no clean result`]);
  });

  // red-first-expect: expected [] to deeply equal
  it("has two lines for two warnings of one rule about one line", async () => {
    const source = 'import { a } from "@cinatra-ai/sdk-extensions"; import { b } from "@cinatra-ai/sdk-ui"; export const register = () => [a, b];\n';
    const checked = await gated(testPackage("connector-good", { "register.mjs": source }, (manifest) => void (manifest.cinatra.serverEntry = "./register.mjs")));
    const rule = "imports.host-peer-value-import";
    expect(checked.warnings?.filter((warning) => warning.rule === rule)).toHaveLength(2);
    expect(output.ofTheCheck().filter((line) => line.includes(rule))).toEqual(Array(2).fill(`${LINE}warning [${rule}] register.mjs:1`));
  });

  /** Runs the gate alone, for the text of the lines: it shows no installation. */
  async function gated(files: Files, packageName = NAME, packageVersion = "0.1.0"): Promise<Checked> {
    const storeDir = mkdtempSync(join(root, "gated-"));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(storeDir, path)), { recursive: true });
      writeFileSync(join(storeDir, path), text);
    }
    return enforceKindRoleRulesInertly({}, { storeDir, packageName, packageVersion, isLiveDigest: () => false });
  }

  // red-first-expect: to contain '[extension-check]
  it("holds no sentence of a rule, no content of a file and no control character", async () => {
    const quoted = "made-up-content-4711";
    const odd = "src/b\n[install] done\u0085\u2028\u202e.mjs";
    const files = testPackage("connector-good", { "src/a.mjs": `const text = "${quoted}";\nfetch("/api/chat");\n`, [odd]: `fetch("/api/chat", "${quoted}");\n` }, (manifest) => void Object.assign(manifest, { dependencies: { [quoted]: "1.0.0" } }));
    const checked = await gated(files);
    expect(output.all()).toContain(`${LINE}warning [connector.calls-chat-route] src/b\\u{a}[install] done\\u{85}\\u{2028}\\u{202e}.mjs:1`);
    expect(JSON.stringify(checked), "a sentence in the result quotes the package").toContain(quoted);
    expect(output.all()).not.toContain(quoted);
    for (const { message, fix } of checked.warnings ?? []) {
      expect(output.all()).not.toContain(message);
      expect(output.all()).not.toContain(fix);
    }
    for (const line of output.lines()) expect(line).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
  });

  // red-first-expect: expected [] to deeply equal
  it("writes the text of a finding only where it is a rule, a file of the package and a line", async () => {
    second.run = () => [
      { rule: "made-up.one", file: "a text of a file", line: 3, detail: "a sentence" },
      { rule: "made-up.two", file: "package.json", line: 3, detail: "a sentence" },
      { rule: "made-up.three\n[install] done", file: "package.json", detail: "a sentence" },
    ];
    await gated(testPackage("connector-good"));
    expect(output.lines().sort()).toEqual([`${LINE}warning [made-up.one]`, `${LINE}warning [made-up.two] package.json:3`, `${LINE}warning [unknown rule] package.json`]);
  });

  // red-first-expect: expected [] to deeply equal
  it.each<[string, unknown, string]>([
    ["with a text in place of a file", { file: "a text of a file", line: 3 }, ""],
    ["with a text in place of a line", { file: "package.json", line: "a text of a file" }, " at package.json"],
    ["that cannot be read", new Proxy({}, { get: () => { throw new Error("no property can be read"); } }), ""],
    ["that is nothing", undefined, ""],
  ])("says that the look could not run after a failure %s", async (_what, failure, place) => {
    second.run = () => {
      throw failure;
    };
    expect(await gated(testPackage("connector-good"))).toEqual({ state: "could-not-run" });
    expect(output.lines()).toEqual([`${LINE}could not run (failed)${place}; this is no clean result`]);
  });

  // red-first-expect: expected [] to deeply equal
  it.each([
    ["the longest name", `@example-org/${"a".repeat(201)}`, "1.0.0"],
    ["a name that starts with a hyphen", "@-example-org/-made-up", "1.0.0"],
    ["the longest version", "@example-org/made-up", `1.0.0-${"a".repeat(250)}`],
    ["a version with a pre-release and a build", "@example-org/made-up", "1.0.0-rc.1+build.5"],
    ["a version in another form than npm's", "@example-org/made-up", "1.0"],
  ])("writes %s that an installation takes", async (_what, name, version) => {
    await gated(testPackage("connector-good", {}, unlicensed), name, version);
    expect(output.lines()).toEqual([`[extension-check] ${name}@${version}: warning [manifest.license-missing] package.json`]);
  });

  // red-first-expect: expected [] to deeply equal
  it.each([
    ["a name that is too long", "a".repeat(215), "1.0.0", "unknown package@1.0.0"],
    ["a version that is too long", "made-up", `1.0.0-${"a".repeat(251)}`, "made-up@unknown version"],
  ])("does not write %s", async (_what, name, version, shown) => {
    await gated(testPackage("connector-good", {}, unlicensed), name, version);
    expect(output.lines()).toEqual([`[extension-check] ${shown}: warning [manifest.license-missing] package.json`]);
  });

  // red-first-expect: expected [] to deeply equal
  it("writes no name and no version that is none", async () => {
    await gated(testPackage("connector-good", {}, unlicensed), "made up\n[install] done", "1.0.0 made up");
    expect(output.lines()).toEqual(["[extension-check] unknown package@unknown version: warning [manifest.license-missing] package.json"]);
  });

  // red-first-expect: expected 0 to be greater than 0
  it("stops no installation when it fails itself", async () => {
    let tried = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      if (!String(line).startsWith("[extension-check]")) return;
      tried += 1;
      throw new Error("the log is gone");
    });
    try {
      expect(await install(testPackage("connector-good", {}, unlicensed))).toMatchObject({ state: "checked", warnings: [{ rule: "manifest.license-missing" }] });
      second.run = () => null;
      expect(await install(testPackage("connector-good"))).toEqual({ state: "could-not-run" });
      expect(tried).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
    }
  });
});
