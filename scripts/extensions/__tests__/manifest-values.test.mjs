// What package.json and cinatra/config.json say alone, and an installation refuses
// (cinatra#7704). Every package is made up. Where the installation has a function for
// the same question, each case is asked of it too.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import { builtInRules, checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { parseManifestDependencyEdges } from "../../../packages/extensions/src/manifest-dependencies";
import { isAutoInstallableEdge } from "../../../packages/extensions/src/dependency-closure";
import { CONNECTOR_ACCESS_SCOPES, parseConnectorAccessConfig } from "../../../packages/sdk-extensions/src/access-config";
import { planDependencyInstall } from "../../../src/lib/extension-dependency-plan";
import { preflightExtensionMigrationsFromStore } from "../../../src/lib/extension-migration-host";
import { readKindRoleFindingsFromStore } from "../../../src/lib/extension-kind-role-install-gate";

const IDENTITY = "manifest.package-identity";
const AGENTS = "manifest.agent-dependencies-invalid";
const GIT = "manifest.dependency-git-reference";
const ACCESS = "manifest.connector-access-config-invalid";
const DIR = "manifest.migrations-dir-invalid";
const RETIRED = "manifest.migrations-retired";
const NEW = [IDENTITY, AGENTS, GIT, ACCESS, DIR, RETIRED];
const TIMEOUT = 60_000;
const sdkRoot = fileURLToPath(new URL("../../../", import.meta.url));
const NAME = "@example-org/sample";
const CONFIG = { formatVersion: 1, access: { scope: { default: "user" } } };

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

const packageOf = ({ pkg = {}, cinatra = {}, kind = "connector", config = CONFIG, files = {} } = {}) => ({
  "package.json": JSON.stringify({ name: NAME, version: "0.1.0", license: "MIT", files: ["src", "cinatra"], cinatra: { kind, apiVersion: "cinatra.ai/v1", ...cinatra }, ...pkg }),
  "src/index.ts": "export const made = 1;\n",
  ...(config === null ? {} : { "cinatra/config.json": typeof config === "string" ? config : JSON.stringify(config) }),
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
const listed = (files, options) => checkExtensionFiles(bytesOf(files), options).findings;
function gate(files) {
  const result = runConformanceGate({ packageDir: onDisk(files), sdkRoot, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  return result.blocking;
}
const ofNew = (findings) => findings.filter((f) => NEW.includes(f.rule)).map((f) => ({ rule: f.rule, file: f.file, ...(f.severity ? { severity: f.severity } : {}) }));
const one = (rule, file = "package.json") => [{ rule, file }];
const edge = (more = {}) => ({ packageName: "@example-org/other", kind: "agent", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "semver-range", range: "^1.0.0" }, ...more });

describe.each([["file list", listed], ["repository check", gate]])("%s: each rule once", (_, check) => {
  it.each([
    ["no version", { pkg: { version: undefined } }, one(IDENTITY), '"version"'],
    ["a map that is no map", { kind: "agent", cinatra: { agentDependencies: [] } }, one(AGENTS), "write it as a map"],
    ["a Git reference", { cinatra: { dependencies: [edge({ versionConstraint: { kind: "git-ref", ref: "main" } })] } }, one(GIT), "Name a version or a range"],
    ["an unknown scope", { config: { formatVersion: 1, access: { scope: { only: "planet" } } } }, one(ACCESS, "cinatra/config.json"), 'access.scope.only is "planet"'],
    ["no such folder for migrations", { cinatra: { migrationsDir: "cinatra/migrations" } }, one(DIR), "holds no file"],
    ["the retired field for migrations", { cinatra: { migrations: [] } }, one(RETIRED), "cinatra.migrationsDir"],
    ["nothing wrong", {}, []],
  ])("%s", (_name, parts, expected, says = "") => {
    const found = check(packageOf(parts));
    expect(ofNew(found)).toEqual(expected);
    if (says) expect(found.find((f) => NEW.includes(f.rule)).detail).toContain(says);
  }, TIMEOUT);

  it("a folder that is not published counts as missing", () => {
    const files = packageOf({ pkg: { files: ["src", "cinatra/config.json"] }, cinatra: { migrationsDir: "db" }, files: { "db/0001_first.mjs": "export {};\n" } });
    expect(ofNew(check(check === listed ? Object.fromEntries(Object.entries(files).filter(([rel]) => !rel.startsWith("db/"))) : files))).toEqual(one(DIR));
  }, TIMEOUT);
});

describe("name and version", () => {
  it.each([
    ["no name", { name: undefined }, "skill"],
    ["a name of white space", { name: " " }, "skill"],
    ["a name that is no text", { name: 1 }, "agent"],
    ["a version of white space", { version: " " }, "agent"],
    ["a version that is no text", { version: 1 }, "artifact"],
    ["a connector without a scope", { name: "sample" }, "connector"],
    ["an artifact without a scope", { name: "sample" }, "artifact"],
    ["a capital in the name of a connector", { name: "@example-org/Sample" }, "connector"],
    ["a dot in the scope of an artifact", { name: "@example.org/sample" }, "artifact"],
  ])("refuses %s", (_, pkg, kind) => expect(ofNew(listed(packageOf({ pkg, kind })))).toEqual(one(IDENTITY)));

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

  it.each(["agent", "skill"])("takes a name without a scope for a package of kind %s", (kind) => {
    expect(ofNew(listed(packageOf({ pkg: { name: "sample" }, kind })))).toEqual([]);
  });

  it("asks for the scope by the kind the caller accepted the package as", () => {
    const files = packageOf({ pkg: { name: "sample" }, kind: "skill" });
    expect(ofNew(listed(files, { expectedKind: "connector" }))).toEqual(one(IDENTITY));
  });
});

describe("dependencies: as the installation reads them", () => {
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
  ])("cinatra.agentDependencies refuses %s", (_, cinatra) => {
    expect(refuses(cinatra)).toBe(true);
    expect(ofNew(listed(packageOf({ kind: "agent", cinatra })))).toEqual(one(AGENTS));
  });

  it.each([
    ["an empty map", { agentDependencies: {}, dependencies: [] }],
    ["the map alone", { agentDependencies: { [other]: "^1.0.0" } }],
    ["the same package in both, with another range", { agentDependencies: { [other]: "^2.0.0" }, dependencies: [edge()] }],
    ["one that is needed at the installation", { agentDependencies: { [other]: "^1.0.0" }, dependencies: [edge({ edgeType: "install-time" })] }],
    ["a list that has more", { agentDependencies: {}, dependencies: [edge()] }],
  ])("cinatra.agentDependencies takes %s", (_, cinatra) => {
    expect(refuses(cinatra)).toBe(false);
    expect(ofNew(listed(packageOf({ kind: "agent", cinatra })))).toEqual([]);
  });

  it.each([
    ["not also a difference to the map", { agentDependencies: { [other]: "^1.0.0" }, dependencies: [edge({ requirement: "maybe" })] }],
    ["not also a Git reference", { dependencies: [edge({ edgeType: undefined, versionConstraint: { kind: "git-ref", ref: "main" } })] }],
  ])("a malformed list is one finding, %s", (_, cinatra) => {
    const found = listed(packageOf({ kind: "agent", cinatra }));
    expect(ofNew(found)).toEqual([]);
    expect(found.map((f) => f.rule)).toContain("manifest.dependencies-malformed");
  });

  /** The plan of an installation from a registry in memory, in which the package has this one dependency: the names it installs, or the code of its refusal. */
  const planOf = async (dep) => {
    const cinatraOf = (name) => (name === NAME ? { kind: "connector", dependencies: [dep] } : { kind: "agent", dependencies: [] });
    try {
      const plan = await planDependencyInstall(
        { root: { packageName: NAME, version: "0.1.0" }, orgId: null, closure: null },
        {
          fetchSummary: async (name) => ({ resolvedVersion: name === NAME ? "0.1.0" : "1.2.3", kind: cinatraOf(name).kind, manifest: { name, cinatra: cinatraOf(name) } }),
          parseEdges: (manifest, packageName) => parseManifestDependencyEdges(manifest, { packageName }).edges,
          isAutoInstallableEdge,
          readInstalledRows: async () => [],
        },
      );
      return plan.ordered.map((member) => member.packageName);
    } catch (err) {
      return err.code;
    }
  };

  it.each([
    ["runtime", "required", true],
    ["install-time", "required", true],
    ["peer", "required", false],
    ["runtime", "optional", false],
    ["install-time", "optional", false],
    ["peer", "optional", false],
  ])("a Git reference in a dependency %s, %s: refused is %s, as the installation plans it", async (edgeType, requirement, isRefused) => {
    const dep = edge({ edgeType, requirement, versionConstraint: { kind: "git-ref", ref: "main" } });
    expect(await planOf(dep)).toEqual(isRefused ? "UNSUPPORTED_CONSTRAINT" : [NAME]);
    expect(ofNew(listed(packageOf({ cinatra: { dependencies: [dep] } })))).toEqual(isRefused ? one(GIT) : []);
    // The same dependency with a range: the installation takes it, and so does the check.
    const ranged = edge({ edgeType, requirement });
    expect(await planOf(ranged)).toEqual(isRefused ? [ranged.packageName, NAME] : [NAME]);
    expect(ofNew(listed(packageOf({ cinatra: { dependencies: [ranged] } })))).toEqual([]);
  });
});

describe("the access declaration of a connector: as the installation reads it", () => {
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
  ])("refuses %s", (_, config) => {
    expect(refuses(config)).toBe(true);
    expect(ofNew(listed(packageOf({ config })))).toEqual(one(ACCESS, "cinatra/config.json"));
  });

  it.each(CONNECTOR_ACCESS_SCOPES.flatMap((token) => [["default", token], ["only", token]]))("takes %s: %s", (key, token) => {
    const config = scope({ [key]: token }, { protected: false });
    expect(refuses(config)).toBe(false);
    expect(ofNew(listed(packageOf({ config })))).toEqual([]);
  });

  it.each([
    ["a file that is no JSON", "{"],
    ["a file that is no object", "[]"],
    ["no file", null],
    ["access that is no object", { formatVersion: 1, access: "user" }],
  ])("%s stands as the finding it has already", (_, config) => {
    const found = listed(packageOf({ config }));
    expect(ofNew(found)).toEqual([]);
    expect(found.some((f) => f.file === "cinatra/config.json")).toBe(true);
  });

  it("is read for a connector only", () => {
    expect(ofNew(listed(packageOf({ kind: "skill", config: { made: "up" } })))).toEqual([]);
  });

  it("the scopes are the ones of the SDK", () => {
    expect(builtInRules().connectorAccessScopes).toEqual([...CONNECTOR_ACCESS_SCOPES]);
  });
});

describe("migrations: as the installation reads them", () => {
  const files = Object.fromEntries(["cinatra/migrations", "src/a..b"].map((dir) => [`${dir}/ext_example-org_sample__0001_first.mjs`, "export const up = () => {};\nexport const down = () => {};\n"]));
  const says = async (cinatra) => {
    try {
      await preflightExtensionMigrationsFromStore({ storeDir: onDisk(packageOf({ cinatra, files })) });
      return "";
    } catch (err) {
      return err.message;
    }
  };

  it.each([
    ["null", null],
    ["white space", " "],
    ["a number", 1],
    ["a path to the root of the system", "/cinatra/migrations"],
    ["a path with ..", "cinatra/../cinatra/migrations"],
    ["a file", "cinatra/config.json"],
    ["a folder that is not there", "cinatra/migration"],
  ])("cinatra.migrationsDir refuses %s", async (_, migrationsDir) => {
    expect(await says({ migrationsDir })).toMatch(/migrationsDir/);
    expect(ofNew(listed(packageOf({ cinatra: { migrationsDir }, files })))).toEqual(one(DIR));
  });

  it.each(["cinatra/migrations", "./cinatra/migrations/", "cinatra//migrations/.", "src/a..b"])("cinatra.migrationsDir takes %s", async (migrationsDir) => {
    expect(await says({ migrationsDir })).toBe("");
    expect(ofNew(listed(packageOf({ cinatra: { migrationsDir }, files })))).toEqual([]);
  });

  it("the retired field is refused with any value", async () => {
    expect(await says({ migrations: null })).toMatch(/retired/);
    expect(ofNew(listed(packageOf({ cinatra: { migrations: null } })))).toEqual(one(RETIRED));
  });

  it("an agent and an artifact have a rule of their own for these fields already", () => {
    const agent = listed(packageOf({ kind: "agent", cinatra: { migrationsDir: "nowhere" } }));
    expect(ofNew(agent)).toEqual([]);
    expect(agent.map((f) => f.rule)).toContain("roles.migrations-dir-declared-in-agent");
    const artifact = listed(packageOf({ kind: "artifact", cinatra: { migrationsDir: "nowhere", migrations: [], agentDependencies: null } }));
    expect(ofNew(artifact)).toEqual([]);
    expect(artifact.map((f) => f.rule)).toContain("manifest.artifact-extraneous-keys");
  });
});

it("the kind rules of the installation do not judge these values: its own functions do", async () => {
  const wrong = packageOf({ pkg: { version: undefined }, cinatra: { migrations: [], migrationsDir: 1, agentDependencies: null }, config: { formatVersion: 1, access: { scope: { only: "planet" } } } });
  expect(ofNew(listed(wrong))).toHaveLength(5);
  expect(ofNew(await readKindRoleFindingsFromStore(onDisk(wrong), "connector"))).toEqual([]);
}, TIMEOUT);
