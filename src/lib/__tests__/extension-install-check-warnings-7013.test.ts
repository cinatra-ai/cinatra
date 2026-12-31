// cinatra#7013: what the common check finds beyond the refusals of an installation
// is returned as warnings, and a look for warnings that fails stops no installation.
// Each package is one tarball. The real store unpacks and verifies it, and the readers
// of the production pipeline read the same files. Replaced are the registry, the database,
// the trust policy (these packages are not signed), the activation and the removal.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as tar from "tar";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/** What stands in for the look for warnings (the call that leaves no rule out); the refusing call always runs as it is. */
const second = vi.hoisted(() => ({ run: null as null | (() => unknown) }));
vi.mock("../../../packages/extensions/check/src/index.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../packages/extensions/check/src/index.mjs")>();
  const packageFindings = ((tree: never, pkg: never, options?: { unusedRules?: unknown }) =>
    second.run && options?.unusedRules === undefined ? second.run() : real.packageFindings(tree, pkg, options as never)) as typeof real.packageFindings;
  return { ...real, packageFindings };
});

import { installExtensionFromRegistry, installExtensionFromSuppliedSnapshot, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { makeDefaultSuppliedInstallPipelineDeps } from "@/lib/extension-install-pipeline-deps";
import { KindRoleRuleError, RULES_THAT_ONLY_WARN_AT_INSTALL } from "@/lib/extension-kind-role-install-gate";
import { materializePackageToStore } from "@/lib/extension-package-store";
import { sriForBytes } from "@/lib/extension-package-store-core";

type Checked = { state: string; warnings?: Array<{ rule: string; severity: string; file?: string; line?: number; message: string; fix: string }> };
type Files = Record<string, string>;
type Manifest = { name: string; version: string; license?: string; cinatra: Record<string, unknown> };

const root = mkdtempSync(join(tmpdir(), "check-warnings-"));
beforeEach(() => {
  second.run = null;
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

/** Runs the installation of the package that these files are: from the registry, or supplied as a file. */
async function run(files: Files, supplied = false) {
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
  };
  const input = { packageName: name, version, orgId: null, storeRoot: mkdtempSync(join(root, "store-")) };
  if (!supplied) return { attempt: installExtensionFromRegistry(input, deps), calls };
  const unpacked = await materializeSupplied({ packageName: name, version, tarball: bytes, storeRoot: mkdtempSync(join(root, "digest-")) });
  const provenance = { type: "local" as const, path: "made-up.tgz", contentDigest: await computeStoreTreeDigest(unpacked.storeDir) };
  const attempt = installExtensionFromSuppliedSnapshot({ ...input, supplied: { tarball: bytes, provenance } }, { ...deps, materializeSupplied, computeStoreTreeDigest, recordSuppliedProvenance: async () => undefined });
  return { attempt, calls };
}

/** Installs the package, shows that it is installed, and gives what the look for warnings answered. */
async function install(files: Files, supplied = false): Promise<Checked> {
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
    ["large files that no rule opens", testPackage("connector-good", { "picture.png": text(LIMIT), "LICENSE.pdf": text(LIMIT), "notes.txt": text(LIMIT) })],
  ])("runs all the same with %s", async (_what, files) => {
    expect(await install(files)).toEqual({ state: "checked", warnings: [] });
  });
});
