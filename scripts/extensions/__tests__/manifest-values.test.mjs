// What package.json and cinatra/config.json say alone, and an installation refuses
// (cinatra#7704). Every package is made up. A case that says how the installation reads a
// value asks the installation's own function about it, too.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import { extractFrozenObjectConst, loadLiveRules } from "../lib/conformance-rules.mjs";
import { builtInRules, checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES, formatFindings } from "../../../packages/extensions/check/src/result.mjs";
import { resolveSuppliedPackageTree } from "../../../packages/extension-types/src/index";
import { createArtifactExtensionHandler } from "../../../packages/extensions/src/artifact-handler";
import { checkConnectorRealpathMatch, createConnectorExtensionHandler } from "../../../packages/extensions/src/connector-handler";
import { parseManifestDependencyEdges } from "../../../packages/extensions/src/manifest-dependencies";
import { isAutoInstallableEdge } from "../../../packages/extensions/src/dependency-closure";
import { CONNECTOR_ACCESS_SCOPES, connectorAccessSlugFromPackageName, parseConnectorAccessConfig, PROTECTED_CONNECTOR_SLUGS } from "../../../packages/sdk-extensions/src/access-config";
import { planDependencyInstall } from "../../../src/lib/extension-dependency-plan";
import { preflightExtensionMigrationsFromStore } from "../../../src/lib/extension-migration-host";
import { readKindRoleFindingsFromStore } from "../../../src/lib/extension-kind-role-install-gate";
import { computeSkillPackagingSignals } from "../../../src/lib/skill-packaging-install-gate";

// The real function, with a count of its calls.
vi.mock("../../../packages/extensions/check/src/manifest-values.mjs", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, manifestValueFindings: vi.fn(real.manifestValueFindings) };
});

const IDENTITY = "manifest.package-identity";
const AGENTS = "manifest.agent-dependencies-invalid";
const GIT = "manifest.dependency-git-reference";
const ACCESS = "manifest.connector-access-config-invalid";
const RETIRED = "manifest.migrations-retired";
const FOLDER = "manifest.migrations-folder-invalid";
const FIXED = "manifest.connector-fixed-scope";
const START = "manifest.connector-start-file-missing";
const VISIBILITY = "manifest.connector-visibility";
const SKILL = "manifest.skill-not-in-package";
const MORE = "manifest.skill-more-than-one";
const STRAY = "manifest.skill-file-at-another-place";
const NEW = [IDENTITY, AGENTS, GIT, ACCESS, RETIRED, FOLDER, FIXED, START, VISIBILITY, SKILL, MORE, STRAY];
const [FIXED_SLUG] = Object.keys(PROTECTED_CONNECTOR_SLUGS);
const TIMEOUT = 60_000;
const sdkRoot = fileURLToPath(new URL("../../../", import.meta.url));
const NAME = "@example-org/sample";
const CONFIG = { formatVersion: 1, access: { scope: { default: "user" } } };

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

const SKILL_FILE = "skills/sample/SKILL.md";
const SKILL_TEXT = "---\nname: sample\ndescription: Say what is made up.\n---\n\n# Sample\n";
/** A made-up package. One of kind skill holds a skill, unless `skill` is false. */
const packageOf = ({ pkg = {}, cinatra = {}, kind = "connector", config = CONFIG, files = {}, skill = kind === "skill" } = {}) => ({
  "package.json": JSON.stringify({ name: NAME, version: "0.1.0", license: "MIT", files: ["src", "cinatra", "skills"], cinatra: { kind, apiVersion: "cinatra.ai/v1", ...(kind === "connector" ? { serverEntry: "./src/index.ts" } : {}), ...cinatra }, ...pkg }),
  "src/index.ts": "export const made = 1;\n",
  ...(config === null ? {} : { "cinatra/config.json": typeof config === "string" ? config : JSON.stringify(config) }),
  ...(skill ? { [SKILL_FILE]: SKILL_TEXT } : {}),
  ...files,
});

function onDisk(files) {
  const root = mkdtempSync(join(tmpdir(), "manifest-values-"));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const bytesOf = (files) => Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }));
/** With the list that the SDK hands over: the check package itself names no connector. */
const RULES = { ...builtInRules(), protectedConnectorSlugs: PROTECTED_CONNECTOR_SLUGS };
const listed = (files, options) => checkExtensionFiles(bytesOf(files), { rules: RULES, ...options }).findings;
function gate(files) {
  const result = runConformanceGate({ packageDir: onDisk(files), sdkRoot, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  return result.blocking;
}
const ofNew = (findings) => findings.filter((f) => NEW.includes(f.rule)).map((f) => ({ rule: f.rule, file: f.file, ...(f.severity ? { severity: f.severity } : {}) }));
const countOf = (findings, rule) => findings.filter((f) => f.rule === rule).length;
const one = (rule, file = "package.json") => [{ rule, file }];
const edge = (more = {}) => ({ packageName: "@example-org/other", kind: "agent", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "semver-range", range: "^1.0.0" }, ...more });

describe.each([["file list", listed], ["repository check", gate]])("%s: each rule once", (_, check) => {
  it.each([
    ["no version", { pkg: { version: undefined } }, one(IDENTITY), '"version"'],
    ["a map that is no map", { kind: "agent", cinatra: { agentDependencies: [] } }, one(AGENTS), "write it as a map"],
    ["a Git reference", { cinatra: { dependencies: [edge({ versionConstraint: { kind: "git-ref", ref: "main" } })] } }, one(GIT), "Name a version or a range"],
    ["an unknown scope", { config: { formatVersion: 1, access: { scope: { only: "planet" } } } }, one(ACCESS, "cinatra/config.json"), 'access.scope.only is "planet"'],
    ["the retired field for migrations", { cinatra: { migrations: [] } }, one(RETIRED), "Take it out"],
    ["a folder for migrations that is not there", { cinatra: { migrationsDir: "cinatra/migrations" } }, one(FOLDER), "no file of the package lies in"],
    ["another scope than the fixed one", { pkg: { name: `@example-org/${FIXED_SLUG}-connector` } }, one(FIXED, "cinatra/config.json"), 'must be {"only":"admin"}, and it is {"default":"user"}'],
    ["a connector without a start file", { cinatra: { serverEntry: undefined } }, one(START), "the connector names no start file"],
    ["a connector with a scope in package.json", { cinatra: { visibility: "admin" } }, one(VISIBILITY), 'cinatra.visibility is "admin"'],
    ["a skill package without a skill", { kind: "skill", skill: false }, one(SKILL), "must ship exactly one skill bundle (found 0)"],
    ["a skill package with two skills", { kind: "skill", files: { "skills/other/SKILL.md": SKILL_TEXT } }, one(MORE), "(found 2). The package holds skills/other, skills/sample."],
    ["a skill package with a SKILL.md at another place", { kind: "skill", files: { "src/SKILL.md": SKILL_TEXT } }, one(STRAY, "src/SKILL.md"), "src/SKILL.md is not at skills/<name>/SKILL.md"],
    ["nothing wrong", {}, []],
  ])("%s", (_name, parts, expected, says = "") => {
    const found = check(packageOf(parts));
    expect(ofNew(found)).toEqual(expected);
    if (says) expect(found.find((f) => NEW.includes(f.rule)).detail).toContain(says);
  }, TIMEOUT);
});

/** The plan of an installation from a registry in memory, in which the package has these dependencies: the names it installs, or the code of its refusal. */
async function planOf(name, dependencies = []) {
  const cinatraOf = (of) => (of === name ? { kind: "connector", dependencies } : { kind: "agent", dependencies: [] });
  try {
    const plan = await planDependencyInstall(
      { root: { packageName: name, version: "0.1.0" }, orgId: null, closure: null },
      {
        fetchSummary: async (of) => ({ resolvedVersion: of === name ? "0.1.0" : "1.2.3", kind: cinatraOf(of).kind, manifest: { name: of, cinatra: cinatraOf(of) } }),
        parseEdges: (manifest, packageName) => parseManifestDependencyEdges(manifest, { packageName }).edges,
        isAutoInstallableEdge,
        readInstalledRows: async () => [],
      },
    );
    return plan.ordered.map((member) => member.packageName);
  } catch (err) {
    return err.code;
  }
}

describe("name and version", () => {
  it.each([
    ["no name", { name: undefined }, "skill", "declares no name"],
    ["a name of white space", { name: " " }, "skill", "declares no name"],
    ["a name that is no text", { name: 1 }, "agent", "declares no name"],
    ["no version", { version: undefined }, "skill", "declares no version"],
    ["a version of white space", { version: " " }, "agent", "declares no version"],
    ["a version that is no text", { version: 1 }, "artifact", "declares no version"],
  ])("refuses %s, as an uploaded package is refused", async (_, pkg, kind, says) => {
    const files = packageOf({ pkg, kind });
    expect(ofNew(listed(files))).toEqual(one(IDENTITY));
    await expect(resolveSuppliedPackageTree(new Map(bytesOf(files).map(({ path, bytes }) => [path, bytes])))).rejects.toThrow(says);
  });

  it.each(["connector", "artifact"])("refuses a name without a scope for kind %s, as an installation from a registry does", async (kind) => {
    expect(ofNew(listed(packageOf({ pkg: { name: "sample" }, kind })))).toEqual(one(IDENTITY));
    expect(await planOf("sample")).toBe("DEPENDENCY_SCOPE");
  });

  const HANDLERS = { connector: createConnectorExtensionHandler(), artifact: createArtifactExtensionHandler() };
  it.each(Object.keys(HANDLERS).flatMap((kind) => ["sample", "@example-org/Sample", "@example.org/sample", "@example-org/sam.ple"].map((name) => [kind, name])))("refuses for kind %s the name %s: the form that the handler of the kind states", async (kind, name) => {
    const says = async (as) => (await HANDLERS[kind].validate({ name: as, cinatra: { kind } })).errors?.join() ?? "";
    expect(ofNew(listed(packageOf({ pkg: { name }, kind })))).toEqual(one(IDENTITY));
    expect(await says(name)).toContain("not a well-formed scoped package name");
    expect(await says(NAME)).not.toContain("scoped package name");
  });

  it("the loader of the extensions folder refuses such a name for a connector", () => {
    const inFolder = (name) => checkConnectorRealpathMatch({ packageName: name, packageRealpath: `/extensions/${name.slice(1)}`, extensionsRootRealpath: "/extensions" }).valid;
    expect(inFolder("@example-org/sam.ple")).toBe(false);
    expect(inFolder(NAME)).toBe(true);
  });
});

describe("each kind that a rule names", () => {
  const ALL = ["agent", "artifact", "connector", "skill"];
  it.each([
    ["version", ALL, { pkg: { version: undefined } }, one(IDENTITY)],
    ["agentDependencies", ["agent", "connector", "skill"], { cinatra: { agentDependencies: null } }, one(AGENTS)],
    ["a Git reference", ALL, { cinatra: { dependencies: [edge({ versionConstraint: { kind: "git-ref", ref: "main" } })] } }, one(GIT)],
    ["cinatra/config.json", ["connector"], { config: { ...CONFIG, protected: 1 } }, one(ACCESS, "cinatra/config.json")],
    ["migrations", ["agent", "connector", "skill"], { cinatra: { migrations: [] } }, one(RETIRED)],
  ])("%s: refused for %s, and for no other", (_, kinds, parts, expected) => {
    for (const kind of ALL) expect(ofNew(listed(packageOf({ ...parts, kind }))), kind).toEqual(kinds.includes(kind) ? expected : []);
  });
});

describe("what a message says to write", () => {
  it.each([
    ["no name", { pkg: { name: undefined } }, "Write the name of the package"],
    ["a name of another form", { pkg: { name: "sample" } }, "@<vendor>/<name>. Write both parts with small letters, digits and hyphens only"],
    ["no version", { pkg: { version: undefined } }, 'Write one, such as "0.1.0"'],
    ["a wrong map", { cinatra: { agentDependencies: { "@example-org/other": "" } } }, "correct the map or leave it out"],
    ["a Git reference", { cinatra: { dependencies: [edge({ versionConstraint: { kind: "git-ref", ref: "main" } })] } }, "Name a version or a range in versionConstraint"],
    ["an unknown key", { config: { ...CONFIG, acess: {} } }, "only formatVersion, access, protected can stand"],
    ["an unknown scope", { config: { formatVersion: 1, access: { scope: { only: "planet" } } } }, `it must be one of ${CONNECTOR_ACCESS_SCOPES.join(", ")}`],
    ["a wrong protected", { config: { ...CONFIG, protected: 1 } }, "it must be true or false"],
    ["the retired field", { cinatra: { migrations: [] } }, "Take it out"],
  ])("%s", (_, parts, says) => {
    const found = listed(packageOf(parts)).filter((f) => NEW.includes(f.rule));
    expect(found.map((f) => f.detail)).toEqual([expect.stringContaining(says)]);
  });
});

describe("which package is asked for a name", () => {
  it("is not asked of a package without a cinatra block, also with the kind the caller accepted it as", () => {
    const files = { "package.json": "{}", "src/index.ts": "export const made = 1;\n" };
    for (const options of [undefined, { expectedKind: "connector" }]) {
      const found = listed(files, options);
      expect(ofNew(found)).toEqual([]);
      expect(found.map((f) => f.rule)).toContain("manifest.missing");
    }
  });

  it("names both when both are missing", () => {
    expect(ofNew(listed(packageOf({ pkg: { name: undefined, version: undefined } })))).toEqual([...one(IDENTITY), ...one(IDENTITY)]);
  });

  it.each(["agent", "skill"])("does not judge the form of a name for kind %s", (kind) => {
    expect(ofNew(listed(packageOf({ pkg: { name: "sample" }, kind })))).toEqual([]);
  });

  it("asks for the scope and the start file by the kind the caller accepted the package as", () => {
    const files = packageOf({ pkg: { name: "sample" }, kind: "skill" });
    expect(ofNew(listed(files, { expectedKind: "connector" }))).toEqual([...one(IDENTITY), ...one(START)]);
  });
});

describe("dependencies", () => {
  const refuses = (cinatra) => {
    try {
      parseManifestDependencyEdges({ name: NAME, cinatra });
      return false;
    } catch {
      return true;
    }
  };
  const other = edge().packageName;

  it.each([
    ["null", { agentDependencies: null }],
    ["a text", { agentDependencies: "x" }],
    ["a range that is no text", { agentDependencies: { [other]: 1 } }],
    ["an empty range", { agentDependencies: { [other]: "" } }],
    ["an empty name", { agentDependencies: { "": "^1.0.0" } }],
    ["the package itself", { agentDependencies: { [NAME]: "^1.0.0" } }],
    ["one the list does not have", { agentDependencies: { [other]: "^1.0.0" }, dependencies: [] }],
    ["one that is optional in the list", { agentDependencies: { [other]: "^1.0.0" }, dependencies: [edge({ requirement: "optional" })] }],
    ["one that is a peer in the list", { agentDependencies: { [other]: "^1.0.0" }, dependencies: [edge({ edgeType: "peer" })] }],
  ])("cinatra.agentDependencies refuses %s, as the installation does", (_, cinatra) => {
    expect(refuses(cinatra)).toBe(true);
    expect(ofNew(listed(packageOf({ kind: "agent", cinatra })))).toEqual(one(AGENTS));
  });

  it.each([
    ["an empty map", { agentDependencies: {}, dependencies: [] }],
    ["the map alone", { agentDependencies: { [other]: "^1.0.0" } }],
    ["the same package in both, with another range", { agentDependencies: { [other]: "^2.0.0" }, dependencies: [edge()] }],
    ["one that is needed at the installation", { agentDependencies: { [other]: "^1.0.0" }, dependencies: [edge({ edgeType: "install-time" })] }],
    ["a list that has more", { agentDependencies: {}, dependencies: [edge()] }],
  ])("cinatra.agentDependencies takes %s, as the installation does", (_, cinatra) => {
    expect(refuses(cinatra)).toBe(false);
    expect(ofNew(listed(packageOf({ kind: "agent", cinatra })))).toEqual([]);
  });

  it.each([
    ["not also a difference to the map", { agentDependencies: { [other]: "^1.0.0" }, dependencies: [edge({ requirement: "maybe" })] }],
    ["not also a Git reference", { dependencies: [edge({ edgeType: undefined, versionConstraint: { kind: "git-ref", ref: "main" } })] }],
  ])("a malformed list is one finding, %s", (_, cinatra) => {
    const found = listed(packageOf({ kind: "agent", cinatra }));
    expect(ofNew(found)).toEqual([]);
    expect(countOf(found, "manifest.dependencies-malformed")).toBe(1);
  });

  it.each([
    ["runtime", "required", true],
    ["install-time", "required", true],
    ["peer", "required", false],
    ["runtime", "optional", false],
    ["install-time", "optional", false],
    ["peer", "optional", false],
  ])("a Git reference in a dependency %s, %s: refused is %s, as the installation plans it", async (edgeType, requirement, isRefused) => {
    const dep = edge({ edgeType, requirement, versionConstraint: { kind: "git-ref", ref: "main" } });
    expect(await planOf(NAME, [dep])).toEqual(isRefused ? "UNSUPPORTED_CONSTRAINT" : [NAME]);
    expect(ofNew(listed(packageOf({ cinatra: { dependencies: [dep] } })))).toEqual(isRefused ? one(GIT) : []);
    // The same dependency with a range: the installation takes it, and so does the check.
    const ranged = edge({ edgeType, requirement });
    expect(await planOf(NAME, [ranged])).toEqual(isRefused ? [ranged.packageName, NAME] : [NAME]);
    expect(ofNew(listed(packageOf({ cinatra: { dependencies: [ranged] } })))).toEqual([]);
  });
});

describe("the access declaration of a connector", () => {
  const refuses = (config) => {
    try {
      parseConnectorAccessConfig(config, { packageName: NAME });
      return false;
    } catch {
      return true;
    }
  };
  const scope = (value, more = {}) => ({ formatVersion: 1, access: { scope: value }, ...more });

  it.each([
    ["an unknown key", scope({ only: "admin" }, { acess: {} })],
    ["an unknown key in access", { formatVersion: 1, access: { scope: { only: "admin" }, scpoe: {} } }],
    ["an unknown key in access.scope", scope({ only: "admin", also: "team" })],
    ["a scope that is null", scope({ default: null })],
    ["a scope that is a list", scope({ default: ["user"] })],
    ["protected that is no true or false", scope({ only: "admin" }, { protected: "yes" })],
  ])("refuses %s, as the installation does", (_, config) => {
    expect(refuses(config)).toBe(true);
    expect(ofNew(listed(packageOf({ config })))).toEqual(one(ACCESS, "cinatra/config.json"));
  });

  it.each(CONNECTOR_ACCESS_SCOPES.flatMap((token) => [["default", token], ["only", token]]))("takes %s: %s, as the installation does", (key, token) => {
    const config = scope({ [key]: token }, { protected: false });
    expect(refuses(config)).toBe(false);
    expect(ofNew(listed(packageOf({ config })))).toEqual([]);
  });

  it.each([
    ["a file that is no JSON", "{", ["manifest.connector-access-config-invalid-json"]],
    ["a file that is no object", "[]", ["manifest.connector-access-config-format-version", "manifest.connector-access-config-scope-xor"]],
    ["no file", null, ["manifest.connector-missing-access-config"]],
    ["access that is no object", { formatVersion: 1, access: "user" }, ["manifest.connector-access-config-scope-xor"]],
  ])("%s has the findings it had already, and no other", (_, config, before) => {
    const found = listed(packageOf({ config }));
    expect(ofNew(found)).toEqual([]);
    expect(found.filter((f) => f.file === "cinatra/config.json").map((f) => f.rule)).toEqual(before);
  });

  it("is read for a connector only", () => {
    expect(ofNew(listed(packageOf({ kind: "skill", config: { made: "up" } })))).toEqual([]);
  });

  it("the scopes are the ones of the SDK", () => {
    expect(builtInRules().connectorAccessScopes).toEqual([...CONNECTOR_ACCESS_SCOPES]);
  });
});

describe("the fixed scope of a connector", () => {
  const withScope = (name, scope, kind = "connector") => packageOf({ kind, pkg: { name }, config: { formatVersion: 1, access: { scope } } });
  const sdkAccepts = (name, scope) => {
    try {
      parseConnectorAccessConfig({ formatVersion: 1, access: { scope } }, { packageName: name });
      return true;
    } catch (err) {
      expect(err.message).toContain("protected slug");
      return false;
    }
  };
  const SCOPES = CONNECTOR_ACCESS_SCOPES.flatMap((scope) => [{ default: scope }, { only: scope }]);
  const slugs = Object.keys(PROTECTED_CONNECTOR_SLUGS);

  it("the repository check reads the list of the SDK; the package names none, and without the list the rule does not run", () => {
    expect(loadLiveRules(sdkRoot).protectedConnectorSlugs).toEqual(PROTECTED_CONNECTOR_SLUGS);
    expect(builtInRules()).not.toHaveProperty("protectedConnectorSlugs");
    const files = withScope(`@example-org/${FIXED_SLUG}-connector`, { default: "user" });
    expect(ofNew(checkExtensionFiles(bytesOf(files)).findings)).toEqual([]);
    expect(ofNew(listed(files))).toEqual(one(FIXED, "cinatra/config.json"));
  });

  it.each(slugs)("of %s: each declaration passes or fails as the SDK decides, and exactly one passes", (slug) => {
    const name = `@example-org/${slug}-connector`;
    const passing = SCOPES.filter((scope) => ofNew(listed(withScope(name, scope))).length === 0);
    expect(passing).toEqual(SCOPES.filter((scope) => sdkAccepts(name, scope)));
    const { mode, scope } = PROTECTED_CONNECTOR_SLUGS[slug];
    expect(passing).toEqual([{ [mode]: scope }]);
  });

  it.each([
    ["the full name", (slug) => `@example-org/${slug}-connector`, true],
    ["a name without the ending", (slug) => `@example-org/${slug}`, true],
    ["the ending twice", (slug) => `@example-org/${slug}-connector-connector`, false],
    ["a longer name", (slug) => `@example-org/${slug}-two-connector`, false],
    ["the name as the scope", (slug) => `@${slug}/sample-connector`, false],
  ])("is asked by the name as the SDK reads it: %s", (_, of, asked) => {
    const name = of(FIXED_SLUG);
    expect(Object.hasOwn(PROTECTED_CONNECTOR_SLUGS, connectorAccessSlugFromPackageName(name))).toBe(asked);
    expect(sdkAccepts(name, { default: "user" })).toBe(!asked);
    expect(ofNew(listed(withScope(name, { default: "user" })))).toEqual(asked ? one(FIXED, "cinatra/config.json") : []);
  });

  it.each([
    ["no scope", {}],
    ["both", { default: "user", only: "admin" }],
    ["an unknown scope", { only: "planet" }],
  ])("a declaration with %s has the finding it had already, and not this one", (_, scope) => {
    const found = listed(withScope(`@example-org/${FIXED_SLUG}-connector`, scope)).filter((f) => f.file === "cinatra/config.json");
    expect(found).toHaveLength(1);
    expect(found[0].rule).not.toBe(FIXED);
  });

  it("is asked of a connector only", () => {
    expect(ofNew(listed(withScope(`@example-org/${FIXED_SLUG}`, { default: "user" }, "skill")))).toEqual([]);
  });
});

describe("the list of fixed scopes in the source of the SDK", () => {
  const read = (body) => extractFrozenObjectConst(`export const LIST: Readonly<Record<string, X>> = Object.freeze(${body});`, "LIST");

  it("is read with names in quotes and without", () => {
    expect(read('{\n  one: { mode: "only", scope: "admin" },\n  "two-three": { mode: "only", scope: "team" },\n}')).toEqual({ one: { mode: "only", scope: "admin" }, "two-three": { mode: "only", scope: "team" } });
  });

  it.each([["a call", "{ one: made() }"], ["a spread", "{ ...others }"], ["a list by name", "OTHERS"]])("is not read, instead of read in part, with %s", (_, body) => {
    expect(read(body)).toBeNull();
  });
});

describe("the retired field for migrations", () => {
  it.each([["null", null], ["a list", []], ["a text", "x"]])("is refused with %s, as the installation does", async (_, migrations) => {
    const files = packageOf({ cinatra: { migrations } });
    await expect(preflightExtensionMigrationsFromStore({ storeDir: onDisk(files) })).rejects.toThrow("is retired");
    expect(ofNew(listed(files))).toEqual(one(RETIRED));
  });

  it("an artifact has one finding that names this key and agentDependencies already", () => {
    const artifact = listed(packageOf({ kind: "artifact", cinatra: { migrations: [], agentDependencies: null } }));
    expect(ofNew(artifact)).toEqual([]);
    expect(artifact.filter((f) => f.rule === "manifest.artifact-extraneous-keys").map((f) => f.detail)).toEqual([expect.stringContaining("unexpected key(s): migrations, agentDependencies.")]);
  });
});

describe("the folder for migrations", () => {
  const DIR = "cinatra/migrations";
  const FIRST = "ext_example-org_sample__0001_first.mjs";
  const BACKSLASH = "has a backslash; write the path with forward slashes";
  const withFolder = (names, migrationsDir = DIR, more = {}) => packageOf({ ...more, cinatra: { migrationsDir }, files: Object.fromEntries(names.map((name) => [`${DIR}/${name}`, "export const up = () => {};\n"])) });
  const installed = (files) => preflightExtensionMigrationsFromStore({ storeDir: onDisk(files) });

  it.each([
    ["null", [FIRST], null, "non-empty package-relative path"],
    ["a number", [FIRST], 1, "non-empty package-relative path"],
    ["a list", [FIRST], [DIR], "non-empty package-relative path"],
    ["an empty text", [FIRST], "", "non-empty package-relative path"],
    ["white space", [FIRST], " ", "non-empty package-relative path"],
    ["a path from the root", [FIRST], `/${DIR}`, "unsafe"],
    ["a path from the root, after ./", [FIRST], `.//${DIR}`, "unsafe"],
    ["a backslash", [FIRST], "cinatra\\migrations", BACKSLASH],
    ["a backslash after ./", [FIRST], "./cinatra\\migrations", BACKSLASH],
    ["a backslash at the end", [FIRST], `${DIR}\\`, BACKSLASH],
    ["a path out of the package with a backslash", [FIRST], "..\\migrations", BACKSLASH],
    ["a path from a Windows drive", [FIRST], "C:\\cinatra\\migrations", BACKSLASH],
    ["a path from the root of a Windows drive", [FIRST], "\\cinatra\\migrations", BACKSLASH],
    ["a path from a Windows share", [FIRST], "\\\\plum\\pear\\migrations", BACKSLASH],
    ["a path from a Windows drive, with slashes", [FIRST], `C:/${DIR}`, "no file of the package lies in", "resolves outside"],
    ["a path out of the package", [FIRST], "../migrations", "unsafe"],
    ["a path that goes up and comes back", [FIRST], `src/../${DIR}`, "unsafe"],
    ["a folder that is not there", [], DIR, "no file of the package lies in", "resolves outside"],
    ["a file", [FIRST], "src/index.ts", "is not a directory"],
    ["the package itself", [FIRST], ".", "filename contract"],
    ["the package itself, with a slash", [FIRST], "./", "filename contract"],
    ["a README.md beside a migration", [FIRST, "README.md"], DIR, "README.md does not match"],
    ["a folder in it", [FIRST, "lib/helper.mjs"], DIR, "lib does not match"],
    ["a folder with the name of a migration", [`${FIRST}/a.mjs`], DIR, "does not match"],
    ["the name of another package", ["ext_example-org_other__0001_first.mjs"], DIR, "does not match"],
    ["the prefix of core", ["core__0001_first.mjs"], DIR, "does not match"],
    ["no prefix", ["0001_first.mjs"], DIR, "does not match"],
    ["a number of three digits", ["ext_example-org_sample__001_first.mjs"], DIR, "does not match"],
    ["a capital in the description", ["ext_example-org_sample__0001_First.mjs"], DIR, "does not match"],
    ["an underscore in the description", ["ext_example-org_sample__0001_first_one.mjs"], DIR, "does not match"],
    ["the ending .js", ["ext_example-org_sample__0001_first.js"], DIR, "does not match"],
    ["the ending .ts", ["ext_example-org_sample__0001_first.ts"], DIR, "does not match"],
    ["a number twice", [FIRST, "ext_example-org_sample__0001_second.mjs"], DIR, "sequence number 0001"],
  ])("is refused with %s, as the installation does", async (_, names, migrationsDir, says, installedSays = says) => {
    const files = withFolder(names, migrationsDir);
    await expect(installed(files)).rejects.toThrow(installedSays);
    const found = listed(files);
    expect(ofNew(found)).toEqual(one(FOLDER));
    expect(found.find((f) => f.rule === FOLDER).detail).toContain(says);
  });

  it("is refused with a folder in other capitals; the installation says what its file system does", async () => {
    const files = withFolder([FIRST], "cinatra/Migrations");
    const found = listed(files);
    expect(ofNew(found)).toEqual(one(FOLDER));
    expect(found.find((f) => f.rule === FOLDER).detail).toContain("no file of the package lies in");
    const storeDir = onDisk(files);
    const reading = preflightExtensionMigrationsFromStore({ storeDir });
    if (existsSync(join(storeDir, "cinatra/Migrations"))) expect((await reading).files).toEqual([FIRST]);
    else await expect(reading).rejects.toThrow("resolves outside");
  });

  it("passes in every form that the installation takes", async () => {
    const SECOND = "ext_example-org_sample__0007_second-step.mjs";
    for (const [names, dir] of [[[FIRST], DIR], [[FIRST], `./${DIR}`], [[FIRST], `${DIR}/`], [[FIRST], "cinatra//migrations"], [[FIRST], "cinatra/./migrations"], [[FIRST, SECOND, ".keep"], DIR], [[".keep"], DIR]]) {
      const files = withFolder(names, dir);
      expect(ofNew(listed(files)), dir).toEqual([]);
      expect((await installed(files)).files, dir).toEqual(names.filter((name) => name !== ".keep"));
    }
    // The same list is judged: one more file of another name fails.
    expect(ofNew(listed(withFolder([FIRST, SECOND, "notes.txt"])))).toEqual(one(FOLDER));
  });

  it("needs a package name with a scope, also for a kind whose name has no rule", async () => {
    const files = withFolder([FIRST], DIR, { kind: "skill", pkg: { name: "sample" } });
    await expect(installed(files)).rejects.toThrow("cannot derive a migration namespace");
    const found = listed(files);
    expect(ofNew(found)).toEqual(one(FOLDER));
    expect(found.find((f) => f.rule === FOLDER).detail).toContain("cannot derive a migration namespace");
  });

  it("is judged for a connector and a skill; an agent and an artifact have a rule that refuses the field", () => {
    const broken = (kind) => listed(withFolder(["notes.txt"], DIR, { kind }));
    for (const kind of ["connector", "skill"]) expect(ofNew(broken(kind)), kind).toEqual(one(FOLDER));
    for (const [kind, rule] of [["agent", "roles.migrations-dir-declared-in-agent"], ["artifact", "manifest.artifact-extraneous-keys"]]) {
      expect(ofNew(broken(kind)), kind).toEqual([]);
      expect(countOf(broken(kind), rule), kind).toBe(1);
    }
  });

  it("the repository check reads the files that the package ships", () => {
    const files = withFolder([FIRST]);
    expect(ofNew(gate(files))).toEqual([]);
    const shipped = JSON.parse(files["package.json"]);
    const left = { ...files, "package.json": JSON.stringify({ ...shipped, files: ["src", "cinatra/config.json"] }) };
    expect(ofNew(gate(left))).toEqual(one(FOLDER));
  }, TIMEOUT);

  it("the check and the runner have the same reading, byte for byte", () => {
    const [ofRunner, ofCheck] = ["packages/migrations/src", "packages/extensions/check/src"].map((dir) => join(sdkRoot, dir, "migration-files.mjs"));
    expect(existsSync(ofRunner)).toBe(true);
    expect(readFileSync(ofCheck, "utf8")).toBe(readFileSync(ofRunner, "utf8"));
  });
});

describe("the start file of a connector", () => {
  // What reads an uploaded archive before an installation starts. It asks that the field names a
  // file of the archive; whether that file can run is a later question of the installation.
  const supplied = (files) => resolveSuppliedPackageTree(new Map(bytesOf(files).map(({ path, bytes }) => [path, bytes])));
  const NO_FIELD = 'a package.json "cinatra.serverEntry"';
  const UNRESOLVED = "manifest.server-entry-unresolved";

  it.each([["absent", undefined], ["null", null]])("is missing when the field is %s; an uploaded archive is refused, too", async (_, serverEntry) => {
    const files = packageOf({ cinatra: { serverEntry } });
    expect(ofNew(listed(files))).toEqual(one(START));
    await expect(supplied(files)).rejects.toThrow(NO_FIELD);
  });

  it("is not missing in a connector that names one; an uploaded archive with it is taken in", async () => {
    const files = packageOf();
    expect(ofNew(listed(files))).toEqual([]);
    await expect(supplied(files)).resolves.toBeDefined();
  });

  it.each([["an empty name", ""], ["a file that is not there", "./src/other.ts"]])("%s has the rule about a named file, and only that one", (_, serverEntry) => {
    const found = listed(packageOf({ cinatra: { serverEntry } }));
    expect(ofNew(found)).toEqual([]);
    expect(countOf(found, UNRESOLVED)).toBe(1);
  });

  it.each([
    ["bundled-react", []],
    ["schema-config", one(START)],
    ["Bundled-React", one(START)],
    [true, one(START)],
  ])("without one, a connector with the setup surface %s", (uiSurface, expected) => {
    expect(ofNew(listed(packageOf({ cinatra: { serverEntry: undefined, uiSurface } })))).toEqual(expected);
  });

  it.each(["agent", "artifact", "skill"])("is not asked of kind %s", (kind) => {
    expect(ofNew(listed(packageOf({ kind })))).toEqual([]);
  });
});

describe("cinatra.visibility", () => {
  const says = async (cinatra) => (await createConnectorExtensionHandler().validate({ name: NAME, cinatra: { kind: "connector", ...cinatra } })).errors?.join() ?? "";

  it.each(["admin", "workspace", "", false, null].map((value) => [JSON.stringify(value), value]))("is refused with the value %s, as the handler of the kind refuses it", async (shown, visibility) => {
    const found = listed(packageOf({ cinatra: { visibility } }));
    expect(ofNew(found)).toEqual(one(VISIBILITY));
    expect(found.find((f) => f.rule === VISIBILITY).detail).toContain(`cinatra.visibility is ${shown},`);
    expect(await says({ visibility })).toContain("`cinatra.visibility` is not accepted");
  });

  it("a connector without the field passes both", async () => {
    expect(ofNew(listed(packageOf()))).toEqual([]);
    expect(await says({})).toBe("");
  });

  it.each(["agent", "artifact", "skill"])("is not judged by this rule for kind %s", (kind) => {
    expect(ofNew(listed(packageOf({ kind, cinatra: { visibility: "admin" } })))).toEqual([]);
  });
});

describe("the skill of a skill package", () => {
  const holding = (paths, more = {}) => packageOf({ kind: "skill", skill: false, files: Object.fromEntries(paths.map((path) => [path, SKILL_TEXT])), ...more });
  const CODES = { "not-exactly-one-bundle": "count", "stray-skill-md": "stray" };
  /** What the installation refuses about the number of skills, and about each SKILL.md at another place. */
  const installation = async (files) => {
    const { violations } = await computeSkillPackagingSignals(onDisk(files), { allowlistPolicy: { entries: [] }, ledger: { exceptions: [] }, legacyEmbeddedSkillKeys: new Set() });
    return violations.filter((v) => CODES[v.code]).map((v) => [CODES[v.code], v.path ?? Number(/\(found (\d+)/.exec(v.message)[1])]).sort();
  };
  /** The same two facts in the findings of the check. */
  const checked = (files) =>
    listed(files).filter((f) => [SKILL, MORE, STRAY].includes(f.rule))
      .map((f) => (f.rule === STRAY ? ["stray", f.file] : ["count", Number(/\(found (\d+)\)/.exec(f.detail)[1])])).sort();
  const none = ["count", 0];
  const stray = (path) => ["stray", path];

  it.each([
    ["no SKILL.md", [], [none]],
    ["a file with a longer name only", ["skills/a/SKILL.md.txt"], [none]],
    ["a file in other capitals only", ["skills/a/skill.md"], [none]],
    ["one skill", [SKILL_FILE], []],
    ["one skill with files beside it", [SKILL_FILE, "skills/sample/references/guide.md", "skills/README.md"], []],
    ["one skill, and a file with a longer name", [SKILL_FILE, "docs/MY-SKILL.md", "docs/SKILL.md.txt"], []],
    ["two skills", [SKILL_FILE, "skills/other/SKILL.md"], [["count", 2]]],
    ["three skills, one with a blank and one with a letter outside ASCII", ["skills/a/SKILL.md", "skills/\u00e4/SKILL.md", "skills/a b/SKILL.md"], [["count", 3]]],
    ["a SKILL.md at the root", [SKILL_FILE, "SKILL.md"], [stray("SKILL.md")]],
    ["a SKILL.md at the root only", ["SKILL.md"], [none, stray("SKILL.md")]],
    ["a SKILL.md beside the folders of skills", [SKILL_FILE, "skills/SKILL.md"], [stray("skills/SKILL.md")]],
    ["a SKILL.md below the skill", [SKILL_FILE, "skills/sample/examples/SKILL.md"], [stray("skills/sample/examples/SKILL.md")]],
    ["a SKILL.md in another folder", [SKILL_FILE, "src/skills/a/SKILL.md"], [stray("src/skills/a/SKILL.md")]],
    // Alone: beside a folder skills, a disk that takes both names for one would merge the two.
    ["a SKILL.md in a folder Skills only", ["Skills/a/SKILL.md"], [none, stray("Skills/a/SKILL.md")]],
    ["two skills and two files at another place", [SKILL_FILE, "skills/other/SKILL.md", "SKILL.md", "docs/SKILL.md"], [["count", 2], stray("SKILL.md"), stray("docs/SKILL.md")]],
    ["one skill, and one in a folder dist", [SKILL_FILE, "skills/dist/SKILL.md"], []],
    ["a skill named build only", ["skills/build/SKILL.md"], [none]],
    ["a skill named Build", ["skills/Build/SKILL.md"], []],
    ["a SKILL.md of a library", [SKILL_FILE, "node_modules/made-up/SKILL.md", "node_modules/made-up/skills/a/SKILL.md"], []],
    ["a SKILL.md in a folder that is not entered, deeper", [SKILL_FILE, "src/coverage/a/SKILL.md", ".turbo/SKILL.md", ".next/SKILL.md"], []],
  ])("with %s the check says what the installation refuses", async (_, paths, expected) => {
    const files = holding(paths);
    expect(checked(files)).toEqual(expected);
    expect(await installation(files)).toEqual(expected);
  });

  it("each finding is an error that names what to do", () => {
    const told = formatFindings(listed(holding([SKILL_FILE, "skills/other/SKILL.md", "SKILL.md"]))).filter((f) => [MORE, STRAY].includes(f.rule));
    expect(told).toEqual([
      { rule: STRAY, severity: "error", file: "SKILL.md", message: "SKILL.md is not at skills/<name>/SKILL.md, the one place of a skill, and an installation refuses the package. Take it out, or give it another name.", fix: FIXES[STRAY] },
      { rule: MORE, severity: "error", file: "package.json", message: `${NAME}: a kind:"skill" extension must ship exactly one skill bundle (found 2). The package holds skills/other, skills/sample. Keep one of them, and publish each other skill as an extension of its own.`, fix: FIXES[MORE] },
    ]);
  });

  it("the content of the file is not judged", () => {
    expect(ofNew(listed(packageOf({ kind: "skill", files: { [SKILL_FILE]: "" } })))).toEqual([]);
  });

  it("the check of a repository reads the files that npm publishes", () => {
    expect(ofNew(gate(holding([SKILL_FILE])))).toEqual([]);
    expect(ofNew(gate(holding([SKILL_FILE], { pkg: { files: ["src", "cinatra"] } })))).toEqual(one(SKILL));
    expect(ofNew(gate(holding([SKILL_FILE, "tests/SKILL.md"])))).toEqual([]);
  }, TIMEOUT);

  it("a package without a name is told so without one", () => {
    const [, found] = listed(holding([], { pkg: { name: undefined } })).filter((f) => NEW.includes(f.rule));
    expect(found.detail).toMatch(/^the package: a kind:"skill" extension must ship/);
  });

  it.each(["agent", "artifact", "connector"])("is not asked of kind %s", (kind) => {
    expect(ofNew(listed(packageOf({ kind })))).toEqual([]);
    expect(ofNew(listed(packageOf({ kind, files: { "skills/a/SKILL.md": SKILL_TEXT, "skills/b/SKILL.md": SKILL_TEXT, "SKILL.md": SKILL_TEXT } })))).toEqual([]);
  });

  it("is asked by the kind the caller accepted the package as", () => {
    expect(ofNew(listed(packageOf({ kind: "agent" }), { expectedKind: "skill" }))).toEqual(one(SKILL));
  });
});

it("the kind rules of the installation do not call these rules", async () => {
  const { manifestValueFindings } = await import("../../../packages/extensions/check/src/manifest-values.mjs");
  const wrong = packageOf({ pkg: { version: undefined }, cinatra: { migrations: [], agentDependencies: null, serverEntry: undefined, visibility: "admin" }, config: { formatVersion: 1, access: { scope: { only: "planet" } } } });
  manifestValueFindings.mockClear();
  expect(ofNew(listed(wrong))).toHaveLength(6);
  expect(manifestValueFindings).toHaveBeenCalledTimes(1);
  manifestValueFindings.mockClear();
  expect(ofNew(await readKindRoleFindingsFromStore(onDisk(wrong), "connector"))).toEqual([]);
  expect(manifestValueFindings).not.toHaveBeenCalled();
}, TIMEOUT);
