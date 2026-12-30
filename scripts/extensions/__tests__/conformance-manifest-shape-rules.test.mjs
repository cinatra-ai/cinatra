// What the install or the loader refuses in a package of any kind, in the shared
// rules (cinatra#3828): until now only the check script each extension repository
// copied read it. Every package is made up.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import * as rules from "../lib/conformance-rules.mjs";
import * as claims from "../artifact-objecttypes-claims.mjs";
import * as generator from "../generate-extension-manifest.mjs";
import { HOST_PEERS } from "../../audit/host-peer-value-import-ban.mjs";
import { validateExtensionDependencyShape } from "../../../packages/extensions/src/manifest-dependencies";
import { semanticArtifactManifestSchema } from "../../../packages/objects/src/semantic-manifest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TIMEOUT = 60_000;
const NAME = "@example-org/sample";

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

/** The blocking findings of one rule over a made-up package, as their details. */
function details(rule, { kind = "connector", pkg = {}, cinatra = {}, tree = {} }) {
  const root = mkdtempSync(join(tmpdir(), "conformance-manifest-shape-"));
  temps.push(root);
  const all = {
    "package.json": JSON.stringify({ name: NAME, version: "0.0.1", license: "Apache-2.0", files: ["cinatra", "src"], ...pkg, cinatra: { kind, apiVersion: "cinatra.ai/v1", dependencies: [], ...cinatra } }),
    "README.md": "# Sample\n",
    ...tree,
  };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const result = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  return result.blocking.filter((f) => f.rule === rule).map((f) => f.detail);
}

const edge = (over = {}) => ({ packageName: "@example-org/other", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "semver-range", range: "^1.0.0" }, ...over });

const EDGES = [
  ["a well-formed entry", edge(), true],
  ["an exact version", edge({ versionConstraint: { kind: "exact", version: "1.0.0" } }), true],
  ["a git reference", edge({ versionConstraint: { kind: "git-ref", ref: "main" } }), true],
  ["a skill entry with a role", edge({ kind: "skill", role: "matcher" }), true],
  ["a role on another kind", edge({ kind: "agent", role: "matcher" }), false],
  ["an unknown role", edge({ kind: "skill", role: "reader" }), false],
  ["an unknown kind", edge({ kind: "plugin" }), false],
  ["an unknown edge type", edge({ edgeType: "build" }), false],
  ["no requirement", edge({ requirement: undefined }), false],
  ["no version constraint", edge({ versionConstraint: undefined }), false],
  ["an empty range", edge({ versionConstraint: { kind: "semver-range", range: "" } }), false],
  ["a constraint named like an object method", edge({ versionConstraint: { kind: "toString" } }), false],
  ["the package itself", edge({ packageName: NAME }), false],
  ["a string", "@example-org/other", false],
];

describe("cinatra.dependencies", () => {
  const RULE = "manifest.dependencies-malformed";

  it("takes exactly the entries an install takes", () => {
    for (const [label, dep, ok] of EDGES) {
      expect(validateExtensionDependencyShape(dep, NAME).length === 0, `the install: ${label}`).toBe(ok);
      expect(details(RULE, { cinatra: { dependencies: [dep] } }).length === 0, label).toBe(ok);
    }
  }, TIMEOUT);

  it("a package twice, null and an object are findings; a missing key is none", () => {
    expect(details(RULE, { cinatra: { dependencies: [edge(), edge()] } })).toEqual([expect.stringContaining("declared twice")]);
    expect(details(RULE, { cinatra: { dependencies: null } })).toHaveLength(1);
    expect(details(RULE, { cinatra: { dependencies: {} } })).toHaveLength(1);
    expect(details(RULE, { cinatra: { dependencies: undefined } })).toEqual([]);
  }, TIMEOUT);
});

describe("cinatra.requestedHostPorts", () => {
  it("an unknown port and a form that is no list are findings", () => {
    const RULE = "manifest.requested-host-ports-unknown";
    expect(details(RULE, { cinatra: { requestedHostPorts: ["db", "settings"] } })).toEqual([]);
    expect(details(RULE, { cinatra: { requestedHostPorts: ["db", "filesystem"] } })).toEqual([expect.stringContaining('"filesystem"')]);
    expect(details(RULE, { cinatra: { requestedHostPorts: "db" } })).toHaveLength(1);
  }, TIMEOUT);
});

describe("cinatra.serverEntry", () => {
  const RULE = "manifest.server-entry-unresolved";
  const tree = { "src/register.ts": "export function register() {}\n", "src/notes.md": "notes\n" };

  it("a file of the package passes, directly or through exports", () => {
    expect(details(RULE, { tree, cinatra: { serverEntry: "./src/register.ts" } })).toEqual([]);
    expect(details(RULE, { tree, cinatra: { serverEntry: "./register" }, pkg: { exports: { "./register": "./src/register.ts" } } })).toEqual([]);
    expect(details(RULE, { tree, cinatra: { serverEntry: "./register" }, pkg: { exports: { "./register": { types: "./src/x.d.ts", default: "./src/register.ts" } } } })).toEqual([]);
    expect(details(RULE, { tree })).toEqual([]);
  }, TIMEOUT);

  it("a missing file, a way out of the package, a target the loader does not take and a file that is no code are findings", () => {
    for (const [serverEntry, exports] of [
      ["./src/missing.ts", undefined],
      ["./register", undefined],
      ["../register.mjs", undefined],
      ["./src/../../register.mjs", undefined],
      ["./src/notes.md", undefined],
      ["./src", undefined],
      ["./register", { "./register": "./src" }],
      ["./register", { "./register": { node: { import: "./src/register.ts" } } }],
      ["./register", { "./register": null }],
      [7, undefined],
    ]) {
      expect(details(RULE, { tree, cinatra: { serverEntry }, pkg: { exports } }), JSON.stringify([serverEntry, exports])).toHaveLength(1);
    }
  }, TIMEOUT);
});

describe("first-party packages in package.json", () => {
  it("only the SDK packages and the modules the host serves", () => {
    const RULE = "manifest.first-party-dependency";
    const pkg = { peerDependencies: { "@cinatra-ai/sdk-extensions": "*", "@cinatra-ai/sdk-ui": "*", "@cinatra-ai/design-primitives": "*", zod: "*" } };
    expect(details(RULE, { pkg })).toEqual([]);
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      expect(details(RULE, { pkg: { [field]: { "@cinatra-ai/objects": "*" } } }), field).toEqual([expect.stringContaining("@cinatra-ai/objects")]);
    }
  }, TIMEOUT);
});

describe("the declared setup form", () => {
  const RULE = "manifest.config-schema-invalid";
  const form = { title: "Sample", fields: [{ kind: "secret", key: "apiKey", label: "API key", required: true }] };

  it("a valid form passes; a missing or a malformed one is a finding", () => {
    expect(details(RULE, { cinatra: { uiSurface: "schema-config", configSchema: form } })).toEqual([]);
    expect(details(RULE, { cinatra: { uiSurface: "schema-config" } })).toHaveLength(1);
    expect(details(RULE, { cinatra: { uiSurface: "schema-config", configSchema: { fields: [{ kind: "html", label: "x" }] } } })).toEqual([expect.stringContaining("unknown field kind")]);
    expect(details(RULE, { cinatra: {} })).toEqual([]);
  }, TIMEOUT);

  it("the generator uses the same validators", () => {
    expect(rules.validateConfigSchema).toBeTypeOf("function");
    expect(generator.validateConfigSchema).toBe(rules.validateConfigSchema);
    expect(generator.SCHEMA_CONFIG_FIELD_KEYS).toBe(rules.SCHEMA_CONFIG_FIELD_KEYS);
    expect(claims.validateArtifactObjectTypeClaims).toBe(rules.validateArtifactObjectTypeClaims);
  });
});

const accepts = { file: { mimeTypes: ["text/plain"] } };
const DESCRIPTORS = [
  ["a file form", { accepts }, true],
  ["a dashboard", { accepts: { dashboard: true } }, true],
  ["every key", { accepts: { connectorRef: { resolvedMimeTypes: ["a/b"] } }, satisfies: ["@example-org/voice-artifact"], templates: [{ id: "t", form: "file", mimeType: "a/b", path: "p", default: true }], skills: { matchers: ["@example-org/skills:one"] }, agentDependencies: [], matcherConfidenceThreshold: 0.7 }, true],
  ["no names in satisfies", { accepts, satisfies: [] }, true],
  ...[["voice"], [""], [7], ["@example-org/voice-artifact", "voice"], ["@Example/voice"], ["@example-org/voice-artifact\n"]].map((names) => [`satisfies with ${JSON.stringify(names)}`, { accepts, satisfies: names }, false]),
  ["no accepts", {}, false],
  ["an empty accepts", { accepts: {} }, false],
  ["an empty list of types", { accepts: { file: { mimeTypes: [] } } }, false],
  ["an unknown form", { accepts: { ...accepts, page: true } }, false],
  ["an unknown key in a form", { accepts: { file: { mimeTypes: ["a/b"], max: 1 } } }, false],
  ["a dashboard that is false", { accepts: { dashboard: false } }, false],
  ["a skill by its path", { accepts, skills: { matchers: ["./skills/one/SKILL.md"] } }, false],
  ["an unknown skill facet", { accepts, skills: { readers: [] } }, false],
  ["a template without a path", { accepts, templates: [{ id: "t", form: "file", mimeType: "a/b" }] }, false],
  ["a threshold over 1", { accepts, matcherConfidenceThreshold: 2 }, false],
  ["an unknown key", { accepts, oas: {} }, false],
  ["a claim of its own type", { accepts, objectTypes: [{ type: `${NAME}:note`, claim: "dedicated" }] }, true],
  ["a malformed claim", { accepts, objectTypes: [{ type: "note", claim: "dedicated" }] }, false],
];

describe("the artifact descriptor", () => {
  const RULE = "manifest.artifact-descriptor-invalid";

  it("takes exactly the descriptors an install takes", () => {
    for (const [label, artifact, ok] of DESCRIPTORS) {
      expect(semanticArtifactManifestSchema.safeParse(artifact).success, `the install: ${label}`).toBe(ok);
      expect(details(RULE, { kind: "artifact", cinatra: { artifact } }).length === 0, label).toBe(ok);
    }
  }, TIMEOUT);

  it("an artifact without one is a finding, and so is a claim of a type nobody describes; another kind is not read", () => {
    expect(details(RULE, { kind: "artifact" })).toHaveLength(1);
    expect(details(RULE, { kind: "artifact", cinatra: { artifact: { accepts, objectTypes: [{ type: "@example-org/other:note", claim: "default" }] } } })).toEqual([expect.stringContaining("no schema source")]);
    expect(details(RULE, { kind: "skill" })).toEqual([]);
  }, TIMEOUT);
});

describe("a host peer at run time", () => {
  const RULE = "imports.host-peer-value-import";
  const cinatra = { serverEntry: "./src/register.ts" };
  const entry = (text, more = {}) => details(RULE, { cinatra, tree: { "src/register.ts": text, ...more } });

  it("names the packages core's own check names", () => {
    expect([...(rules.HOST_PEER_PACKAGES ?? [])].sort()).toEqual([...HOST_PEERS].sort());
  });

  it("a type-only import passes, and so does a value import the server entry never loads", () => {
    expect(entry('import type { X } from "@cinatra-ai/sdk-extensions";\nexport type { Y } from "@cinatra-ai/sdk-ui";\n', { "src/page.ts": 'import { z } from "@cinatra-ai/sdk-extensions";\nexport default z;\n' })).toEqual([]);
  }, TIMEOUT);

  it("is found behind the index file of a folder and behind the package's own name, in the form that loads it", () => {
    const peer = 'import { x } from "@cinatra-ai/sdk-extensions";\n';
    expect(entry('require("./sub/loads");\n', { "src/sub/loads.ts": 'require("..");\n', "src/index.ts": peer })).toHaveLength(1);
    const own = (text) => details(RULE, { cinatra, pkg: { exports: { "./part": { import: "./src/clean.ts", require: "./src/part.ts" } } }, tree: { "src/register.ts": text, "src/clean.ts": "export default 1;\n", "src/part.ts": peer } });
    expect(own('require("@example-org/sample/part");\n')).toHaveLength(1);
    expect(own('import "@example-org/sample/part";\n')).toEqual([]);
    expect(entry('import "@cinatra-ai/sdk-ui";\nrequire("@cinatra-ai/sdk-ui");\n')).toHaveLength(1);
  }, TIMEOUT);

  it("every form that loads the package is a finding", () => {
    for (const text of [
      'import { x } from "@cinatra-ai/sdk-extensions";',
      'import { type X } from "@cinatra-ai/sdk-extensions";',
      'import "@cinatra-ai/sdk-ui";',
      'export { x } from "@cinatra-ai/sdk-extensions/artifact-contract";',
      'const x = require("@cinatra-ai/mcp-client");',
      'const x = import("@cinatra-ai/sdk-ui");',
    ]) {
      expect(entry(`${text}\n`), text).toHaveLength(1);
    }
  }, TIMEOUT);

  it("it follows the package's own files, in every way they name each other", () => {
    const deep = { "src/deep.ts": 'import { x } from "@cinatra-ai/sdk-extensions";\nexport { x };\n' };
    for (const spec of ["./deep", "./deep.ts", "./deep.js"]) expect(entry(`export * from "${spec}";\n`, deep), spec).toEqual([expect.stringContaining("src/deep.ts")]);
    expect(entry('export * from "./lib";\n', { "src/lib/index.ts": 'export * from "../deep";\n', ...deep })).toHaveLength(1);
    expect(details(RULE, { cinatra, pkg: { exports: { "./deep": "./src/deep.ts" } }, tree: { "src/register.ts": `export * from "${NAME}/deep";\n`, ...deep } })).toHaveLength(1);
    expect(entry('export type * from "./deep";\n', deep)).toEqual([]);
  }, TIMEOUT);
});

describe("a manifest without a cinatra block", () => {
  it("stays the one finding it was", () => {
    const root = mkdtempSync(join(tmpdir(), "conformance-manifest-shape-"));
    temps.push(root);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: NAME, version: "0.0.1", files: ["src"] }));
    const result = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} });
    expect(result.blocking.map((f) => f.rule)).toEqual(["manifest.missing"]);
  }, TIMEOUT);
});
