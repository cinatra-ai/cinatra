// cinatra#7013: an installation reads a package once, in a thread with a time limit, with the
// rules that refuse it. A package that was not read is not installed. What the common check
// would say beyond the refusals is neither in the result nor in the server log.
// Each package is one tarball. The real store unpacks and verifies it, and the readers
// of the production pipeline read the same files. Replaced are the registry, the database,
// the trust policy (these packages are not signed), the activation and the removal.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as tar from "tar";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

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
// A thread has modules of its own, so a file system that a test breaks is read here. Each other test starts the real thread.
const thread = vi.hoisted(() => ({ limit: null as null | number, code: null as null | string, started: 0, said: null as unknown, given: {} as { timeoutMs?: number; resourceLimits?: unknown } }));
vi.mock("node:worker_threads", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:worker_threads")>();
  const inPlace = (await import("./helpers/reading-in-place")).withReadingInPlace(real);
  function Worker(file: URL, options: never) {
    thread.given.resourceLimits = (options as { resourceLimits?: unknown }).resourceLimits;
    thread.started += 1;
    if (broken.lstat || broken.readdir) return new inPlace.Worker(file, options);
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

import { installExtensionFromRegistry, installExtensionFromSuppliedSnapshot, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { makeDefaultSuppliedInstallPipelineDeps } from "@/lib/extension-install-pipeline-deps";
import { enforceKindRoleRulesInertly, KindRoleRuleError } from "@/lib/extension-kind-role-install-gate";
import { materializePackageToStore } from "@/lib/extension-package-store";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { captureOutput } from "./helpers/captured-output";

type Files = Record<string, string>;
type Manifest = { name: string; version: string; license?: string; cinatra: Record<string, unknown> };

const root = mkdtempSync(join(tmpdir(), "install-reading-"));
beforeEach(() => {
  Object.assign(thread, { limit: null, code: null, started: 0, said: null, given: {} });
  Object.assign(broken, { lstat: "", readdir: "" });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A test package of the check, with more files and another manifest where a test gives them. */
function testPackage(folder: string, more: Files = {}, change: (manifest: Manifest) => void = () => {}): Files {
  const at = join(__dirname, "../../../packages/extensions/check/test-packages", folder);
  const paths = readdirSync(at, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  const files: Files = Object.fromEntries(paths.map((path) => [path.slice(at.length + 1), readFileSync(path, "utf8")]));
  const manifest = JSON.parse(files["package.json"]) as Manifest;
  change(manifest);
  return { ...files, "package.json": JSON.stringify(manifest), ...more };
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

/** Installs the package, shows that it is installed, and gives the result. */
async function install(files: Files, supplied: boolean | "repository" = false) {
  const { attempt, calls } = await run(files, supplied);
  const result = await attempt;
  expect({ ...calls, installed: result.installed }).toEqual({ begun: 1, finalized: 1, removed: 0, installed: true });
  return result;
}

const unlicensed = (manifest: Manifest) => void delete manifest.license;
const ROADS: Array<[string, boolean | "repository"]> = [["the registry", false], ["an uploaded archive", true], ["a repository", "repository"]];

describe("a package with findings that refuse no installation", () => {
  const LARGE = `//${"a".repeat(4 * 1024 * 1024)}`;
  const capitals = { "register.mjs": 'import "./Helper.mjs";\nexport function register() {}\n', "helper.mjs": "export {};\n" };
  const oldField = JSON.stringify({ ...JSON.parse(testPackage("agent-good")["cinatra/oas.json"]), componentType: "Flow" });
  // Outside what `files` publishes: a published file is parsed by a rule that refuses (cinatra#7999).
  const publishes = (manifest: Manifest) => void Object.assign(manifest, { files: ["src", "cinatra"] });

  /** Installs the package and shows that neither the result nor the output says what the check finds. */
  async function installsInSilence(files: Files, supplied: boolean | "repository" = false) {
    const output = captureOutput();
    try {
      const result = await install(files, supplied);
      expect(result).not.toHaveProperty("checkWarnings");
      expect(output.all()).not.toMatch(/extension-check|kind-role-rules|no clean result/);
    } finally {
      output.restore();
    }
  }

  // red-first-expect: to not have property "checkWarnings"
  it.each([
    ["an agent without a license", testPackage("agent-good", {}, unlicensed)],
    ["an agent whose flow has an old field", testPackage("agent-good", { "cinatra/oas.json": oldField })],
    ["an artifact without a license", testPackage("artifact-good", {}, unlicensed)],
    ["a skill without a license", testPackage("skill-good", {}, unlicensed)],
    ["a connector that calls the chat route", testPackage("connector-good", { "src/a.mjs": 'fetch("/api/chat");\n' })],
    ["a connector that asks for a port that writes artifacts", testPackage("connector-good", {}, (manifest) => void (manifest.cinatra.requestedHostPorts = ["objects"]))],
    ["an import that differs from a file in capitals", testPackage("connector-good", capitals, (manifest) => void (manifest.cinatra.serverEntry = "./register.mjs"))],
    ["a path that is too long to publish", testPackage("connector-good", { [`src/${"a".repeat(120)}.txt`]: "" })],
    ["a file that does not parse and is not published", testPackage("connector-good", { "tools/a.mjs": 'fetch("/api/chat"' }, publishes)],
    ["an import of the application", testPackage("connector-good", { "src/a.mjs": 'import a from "@/lib/made-up";\n' })],
    ["a read of the environment", testPackage("connector-good", { "src/a.mjs": "export const key = process.env.MADE_UP;\n" })],
    ["a log file", testPackage("connector-good", { "src/made-up.log": "a line\n" })],
    ["no list of the published files", testPackage("connector-good", {}, (manifest) => void Object.assign(manifest, { files: undefined }))],
    ["a README of more than 4 MiB", testPackage("connector-good", { "README.md": LARGE })],
  ])("installs, and nothing is said of it: %s", async (_what, files) => installsInSilence(files));

  // red-first-expect: to not have property "checkWarnings"
  it.each(ROADS)("installs in silence from %s", async (_road, supplied) => installsInSilence(testPackage("connector-good", {}, unlicensed), supplied));
});

// A thread that loads and then fails before it has read the package.
const FAILS_AFTER_THE_START = 'import { parentPort } from "node:worker_threads";\nparentPort.postMessage({ part: { loaded: true } });\nthrow new Error("made-up failure");\n';
const USES_UP_ITS_MEMORY = "const kept = [];\nfor (;;) kept.push(new Array(1e6).fill(0.5));";
describe("a package that was not read to the end", () => {
  /** What the installation throws. Nothing of it was begun, and only the folder that it placed is removed. */
  async function refusal(supplied: boolean | "repository" = false): Promise<unknown> {
    const { attempt, calls } = await run(testPackage("connector-good"), supplied);
    const thrown = await attempt.then(() => "it installed", (error: unknown) => (error as Error).message);
    expect(calls).toEqual(thrown === "it installed" ? { begun: 1, finalized: 1, removed: 0 } : { begun: 0, finalized: 0, removed: 1 });
    return thrown;
  }

  it.each(ROADS)("is not installed from %s when its reading is stopped", async (_road, supplied) => {
    Object.assign(thread, { limit: 200, code: "for (;;);" });
    expect(await refusal(supplied)).toBe("refusing to install @example-org/made-up-connector: the check of its files did not end within 20 seconds.");
  });

  it("is not installed when the real reading is stopped", async () => {
    thread.limit = 1;
    expect(await refusal()).toBe("refusing to install @example-org/made-up-connector: the check of its files did not end within 20 seconds.");
  });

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

describe("the reading of a package", () => {
  it("starts one thread for a package that installs", async () => {
    await install(testPackage("connector-good"));
    expect(thread.started).toBe(1);
  });

  it("gives its thread 20 seconds and 512 MB", async () => {
    await install(testPackage("connector-good"));
    expect(thread.given).toEqual({ timeoutMs: 20_000, resourceLimits: { maxOldGenerationSizeMb: 512 } });
  });

  it("starts one thread also for a package that is refused, and it says first that it has loaded", async () => {
    const { attempt } = await run(testPackage("agent-bad"));
    expect(await attempt.then(() => null, (thrown: unknown) => thrown)).toBeInstanceOf(KindRoleRuleError);
    expect({ started: thread.started, said: thread.said }).toEqual({ started: 1, said: { part: { loaded: true } } });
  });
});

describe("a package that is refused", () => {
  it.each([
    ["agent", testPackage("agent-bad"), "roles.program-file-in-agent"],
    ["artifact", testPackage("artifact-bad"), "manifest.artifact-extraneous-keys"],
    ["connector", testPackage("connector-good", {}, (manifest) => void (manifest.cinatra.fieldRenderers = [{ id: "made-up-step" }])), "roles.hitl-declaration-outside-agent"],
    ["skill", testPackage("skill-bad"), "roles.hitl-declaration-outside-agent"],
  ])("is refused by the rule: %s", async (_kind, files, rule) => {
    const { attempt, calls } = await run(files);
    const error = await attempt.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(KindRoleRuleError);
    expect([...new Set((error as KindRoleRuleError).findings.map((finding) => finding.rule))]).toEqual([rule]);
    expect(calls).toEqual({ begun: 0, finalized: 0, removed: 1 });
  });

  it("is refused for a sign-in method that this application does not know", async () => {
    const { attempt, calls } = await run(testPackage("connector-good", {}, (manifest) => void (manifest.cinatra.signInMethods = ["google", "made-up"])));
    expect(await attempt.then(() => "it installed", (thrown: unknown) => (thrown as Error).message)).toBe(
      '[kind-role-rules] refusing to install @example-org/made-up-connector:\n  [manifest.connector-connection-fields] package.json: "made-up" is not a sign-in method this Cinatra knows.',
    );
    expect(calls).toEqual({ begun: 0, finalized: 0, removed: 1 });
  });

  it("is refused for a published file that does not parse", async () => {
    const { attempt } = await run(testPackage("connector-good", { "src/a.mjs": 'fetch("/api/chat"' }));
    await expect(attempt).rejects.toThrow("src/a.mjs does not parse");
  });

  it.each([
    ["file", { lstat: "/src/a.mjs" }],
    ["folder", { readdir: "/src" }],
  ])("is refused when a %s of it cannot be listed", async (_what, at) => {
    const storeDir = mkdtempSync(join(root, "gated-"));
    for (const [path, text] of Object.entries(testPackage("connector-good", { "src/a.mjs": "" }))) {
      mkdirSync(dirname(join(storeDir, path)), { recursive: true });
      writeFileSync(join(storeDir, path), text);
    }
    Object.assign(broken, at);
    await expect(enforceKindRoleRulesInertly({}, { storeDir, packageName: "@example-org/made-up-connector", isLiveDigest: () => false })).rejects.toMatchObject({ code: "EIO" });
  });
});
