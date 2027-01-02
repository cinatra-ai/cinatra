// What an installation refuses that only the package shows, said at a submission (cinatra#7704).
// Every package is made up. The installation's own reading judges each case beside the check, and
// for each kind the good test package of the check passes a submission and installs.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as tar from "tar";
import { afterAll, describe, expect, it } from "vitest";

import { normalizeServerModule } from "@cinatra-ai/sdk-extensions";
import { parseDeclaredTables } from "@cinatra-ai/sdk-extensions/manifest";

import { installExtensionFromRegistry, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { makeDefaultSuppliedInstallPipelineDeps } from "@/lib/extension-install-pipeline-deps";
import { materializePackageToStore } from "@/lib/extension-package-store";
import { sriForBytes } from "@/lib/extension-package-store-core";

import { STRICT_PACKAGE_NAME_RE } from "../../../packages/agents/src/package-name-alias";
import { enforceProjectTemplateInstallContract } from "../../../packages/agents/src/project-template-install-gate";
import {
  checkRegenerateDeclaration,
  cinatraAgentPackageMetadataSchema,
  resolveTypedProducesContract,
} from "../../../packages/agents/src/verdaccio/package-contract";
import { parseManifestDependencyEdges } from "../../../packages/extensions/src/manifest-dependencies";
import { KNOWN_KINDS, RULE_DAYS } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES } from "../../../packages/extensions/check/src/result.mjs";
import { findingsOf } from "../../../packages/extensions/check/src/run-findings.mjs";

const PACKAGES = resolve(__dirname, "../../../packages/extensions/check/test-packages");
const NAME = "@example-org/made-up";
const root = mkdtempSync(join(tmpdir(), "installation-refusals-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Files = Record<string, string>;
type Finding = { rule: string; file: string; detail: string; item?: string; severity?: string };

const entries = (files: Files) => Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
const findings = async (files: Files) => (await findingsOf({ files: entries(files) })) as Finding[];

/** A test package of the check, by path. */
function testPackage(folder: string): Files {
  const at = join(PACKAGES, folder);
  const paths = readdirSync(at, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return Object.fromEntries(paths.map((path) => [path.slice(at.length + 1), readFileSync(path, "utf8")]));
}

const GOOD_AGENT = testPackage("agent-good");
const AGENT_BLOCK = (JSON.parse(GOOD_AGENT["package.json"]) as { cinatra: Record<string, unknown> }).cinatra;

/** The good agent with more in its `cinatra` block, under a name, with more files. */
const agent = (cinatra: Record<string, unknown> = {}, files: Files = {}, name: unknown = NAME): Files => ({
  ...GOOD_AGENT,
  "package.json": JSON.stringify({ name, version: "0.1.0", license: "Apache-2.0", cinatra: { ...AGENT_BLOCK, ...cinatra } }),
  ...files,
});

/** The findings of one rule, as [file, item]. */
const of = async (files: Files, rule: string, item = "") =>
  (await findings(files)).filter((finding) => finding.rule === rule && (finding.item ?? "").startsWith(item));

/** A rule that a finding names: an error at a submission, with its way to correct it and its day. */
function expectRule(found: Finding[], rule: string) {
  expect(found.map((finding) => finding.rule)).toContain(rule);
  expect(found.map((finding) => finding.severity ?? "error")).not.toContain("warning");
  expect(FIXES[rule as keyof typeof FIXES]).toMatch(/^[A-Z].*\.$/);
  expect(Object.values(RULE_DAYS).flat()).toContain(rule);
}

const refuses = (read: () => unknown) => {
  try {
    read();
    return false;
  } catch {
    return true;
  }
};

const column = (name: string, more: object = {}) => ({ name, type: "text", notNull: true, ...more });
const table = (more: object = {}) => ({ name: "rows", organizationColumn: "org_id", columns: [column("org_id")], ...more });
const LONG = "a".repeat(64);
const TABLES: Array<[string, unknown, string?]> = [
  ["a good table", [table()]],
  ["no table", []],
  ["null", null],
  ["a table with a run, a scope and an index", [table({ columns: [column("org_id"), column("run_id"), column("kind"), column("scope")], runColumn: "run_id", scopeKindColumn: "kind", scopeIdColumn: "scope", indexes: [{ name: "by_run", columns: ["run_id"], unique: true }] })]],
  ["no list", table()],
  ["a table that is no object", ["rows"]],
  ["a table name in capitals", [table({ name: "Rows" })]],
  ["a table twice", [table(), table()]],
  ["no column", [table({ columns: [] })]],
  ["a column that is no object", [table({ columns: ["org_id"] })]],
  ["a column twice", [table({ columns: [column("org_id"), column("org_id")] })]],
  ["a column name of 64 bytes", [table({ columns: [column("org_id"), column(LONG)] })]],
  ["another type", [table({ columns: [column("org_id"), column("made", { type: "date" })] })]],
  ["a default of free SQL", [table({ columns: [column("org_id"), column("made", { default: "now(); drop table x" })] })]],
  ["a default of the list", [table({ columns: [column("org_id"), column("made", { type: "timestamptz", default: "now()" })] })]],
  ["no organisation column", [table({ organizationColumn: "other" })]],
  ["an organisation column that can be null", [table({ columns: [column("org_id", { notNull: false })] })]],
  ["a run column that is the organisation column", [table({ runColumn: "org_id" })]],
  ["a run column that is no text", [table({ columns: [column("org_id"), column("run_id", { type: "uuid" })], runColumn: "run_id" })]],
  ["a scope kind without a scope id", [table({ columns: [column("org_id"), column("kind")], scopeKindColumn: "kind" })]],
  ["one column for two bindings", [table({ columns: [column("org_id"), column("run_id"), column("kind")], runColumn: "run_id", scopeKindColumn: "run_id", scopeIdColumn: "kind" })]],
  ["indexes that are no list", [table({ indexes: {} })]],
  ["an index on a column that is not declared", [table({ indexes: [{ name: "by_x", columns: ["x"] }] })]],
  ["an index without a column", [table({ indexes: [{ name: "by_x", columns: [] }] })]],
  ["an index twice in two tables", [table({ indexes: [{ name: "by_org", columns: ["org_id"] }] }), table({ name: "more", indexes: [{ name: "by_org", columns: ["org_id"] }] })]],
  ["a table name that is too long behind the prefix", [table({ name: "a".repeat(40) })]],
  ["a name without a scope", [table()], "made-up"],
  ["a name whose database role is too long", [table()], `@example-org/${LONG}`],
];

describe("the declared tables of a package", () => {
  it.each(TABLES)("are judged as the installation judges them: %s", async (_what, declaredTables, name = NAME) => {
    const refused = refuses(() => parseDeclaredTables(declaredTables, name));
    const found = await of(agent({ declaredTables }, {}, name), "manifest.declared-tables-invalid");
    expect(found.length > 0).toBe(refused);
    if (refused) expectRule(found, "manifest.declared-tables-invalid");
  });

  it.each(["artifact", "connector", "skill"])("are read in a package of the kind %s too", async (kind) => {
    const pkg = JSON.parse(testPackage(`${kind}-good`)["package.json"]) as { cinatra: object };
    const files = { ...testPackage(`${kind}-good`), "package.json": JSON.stringify({ ...pkg, cinatra: { ...pkg.cinatra, declaredTables: [table({ organizationColumn: "x" })] } }) };
    expectRule(await of(files, "manifest.declared-tables-invalid"), "manifest.declared-tables-invalid");
  });
});

const entry = (more: object = {}) => ({ artifactNode: "file", step: "write", noteInput: "instructions", ...more });
const FIELDS: Array<[string, unknown]> = [
  ["consumes", []],
  ["consumes", [{ primitive: "a", requirement: "required", note: "kept" }]],
  ["consumes", null],
  ["consumes", {}],
  ["consumes", ["a"]],
  ["consumes", [{ primitive: "  ", requirement: "required" }]],
  ["consumes", [{ primitive: "a", requirement: "always" }]],
  ["consumes", [{ primitive: "a", requirement: "required" }, { primitive: "a", requirement: "optional" }]],
  ["produces", []],
  ["produces", [{ extension: "@example-org/made-up-artifact", objectTypeId: "@example-org/made-up-artifact:note" }]],
  ["produces", {}],
  ["produces", [{ extension: "" }]],
  ["produces", [{ extension: "a", objectTypeId: "note" }]],
  ["produces", [{ extension: "a", more: true }]],
  ["executionProvider", "wayflow"],
  ["executionProvider", ""],
  ["executionProvider", 7],
  ["lifecycle", {}],
  ["lifecycle", { requestedSkips: ["review"], producedTypes: ["note"], repairCapable: true, repairFindingsInput: { input: "instructions" }, regenerate: [entry()] }],
  ["lifecycle", null],
  ["lifecycle", []],
  ["lifecycle", { repair: true }],
  ["lifecycle", { requestedSkips: ["publish"] }],
  ["lifecycle", { producedTypes: [""] }],
  ["lifecycle", { repairCapable: "yes" }],
  ["lifecycle", { repairFindingsInput: { input: "lifecycleRepairRequest" } }],
  ["lifecycle", { repairFindingsInput: { input: "constructor" } }],
  ["lifecycle", { repairFindingsInput: { input: "two words" } }],
  ["lifecycle", { repairFindingsInput: { input: "a".repeat(129) } }],
  ["lifecycle", { repairFindingsInput: { input: "a", more: 1 } }],
  ["lifecycle", { regenerate: [] }],
  ["lifecycle", { regenerate: [entry(), entry()] }],
  ["lifecycle", { regenerate: [entry({ step: "" })] }],
  ["lifecycle", { regenerate: [entry({ more: 1 })] }],
  ["lifecycle", { regenerate: Array.from({ length: 17 }, (_, at) => entry({ artifactNode: `file${at}` })) }],
];

describe("the fields of an agent with members of their own", () => {
  it.each(FIELDS)("cinatra.%s = %j is judged as the installation judges it", async (field, value) => {
    const refused = !cinatraAgentPackageMetadataSchema.safeParse({ ...AGENT_BLOCK, [field]: value }).success;
    // Without a flow file, so that a regenerate declaration is judged by its form alone.
    const files = agent({ [field]: value });
    delete files["cinatra/oas.json"];
    const found = await of(files, "manifest.agent-field-invalid", `cinatra.${field}`);
    expect(found.length > 0).toBe(refused);
    if (refused) expectRule(found, "manifest.agent-field-invalid");
  });

  it("does not judge which provider a text names", async () => {
    expect(cinatraAgentPackageMetadataSchema.safeParse({ ...AGENT_BLOCK, executionProvider: "made-up" }).success).toBe(false);
    expect(await of(agent({ executionProvider: "made-up" }), "manifest.agent-field-invalid", "cinatra.executionProvider")).toEqual([]);
  });

  it("says the graph rule alone of the provider langgraph", async () => {
    const found = await findings(agent({ executionProvider: "langgraph" }));
    expect(found.filter((finding) => finding.rule.startsWith("manifest.agent-")).map((finding) => finding.rule)).toEqual(["manifest.agent-graph-not-in-package"]);
  });
});

const ref = (id: string) => ({ $component_ref: id });
const port = (title: string) => ({ title, type: "string" });
const edge = (from: string, output: string, to: string, input: string) => ({ component_type: "DataFlowEdge", source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input });
const FLOW = {
  component_type: "Flow",
  inputs: [port("note")],
  start_node: ref("start"),
  nodes: [ref("start"), ref("write"), ref("file")],
  data_flow_connections: [edge("start", "note", "write", "instructions"), edge("write", "text", "file", "text")],
  $referenced_components: {
    start: { component_type: "StartNode", inputs: [port("note")] },
    write: { component_type: "AgentNode", inputs: [port("instructions")] },
    file: { component_type: "ApiNode", inputs: [port("text")] },
  },
};

describe("a regenerate declaration and the flow", () => {
  it.each([
    ["fits", [entry()]],
    ["names a step that is none", [entry({ step: "other" })]],
    ["names a port that the step has not", [entry({ noteInput: "text" })]],
    ["files through a node that calls nothing", [entry({ artifactNode: "write", step: "file" })]],
  ])("is judged as the compile of the installation judges it: it %s", async (_what, regenerate) => {
    const refused = !checkRegenerateDeclaration(FLOW, regenerate).ok;
    const found = await of(agent({ lifecycle: { regenerate } }, { "cinatra/oas.json": JSON.stringify(FLOW) }), "manifest.agent-field-invalid", "cinatra.lifecycle");
    expect(found.length > 0).toBe(refused);
    if (refused) {
      expectRule(found, "manifest.agent-field-invalid");
      expect(found[0].detail).toContain("cinatra/oas.json");
    }
  });
});

describe("the name of an agent", () => {
  it.each([NAME, "@example-org/a1", "made-up", "@Example-org/made-up", "@example-org/made_up", "@example-org/made.up", "@example-org/-made", "@example-org/a/b", ""])(
    "%j is judged as an upload judges it",
    async (name) => {
      const found = await of(agent({}, {}, name), "manifest.agent-package-name");
      expect(found.length > 0).toBe(!STRICT_PACKAGE_NAME_RE.test(name));
      if (found.length) expectRule(found, "manifest.agent-package-name");
    },
  );
});

const WORKER = "@example-org/made-up-worker";
const RANGE = { kind: "semver-range", range: "^1.0.0" };
const DEPENDENCY = { packageName: WORKER, kind: "agent", edgeType: "runtime", versionConstraint: RANGE, requirement: "required" };
const template = (more: object = {}) => ({
  formatVersion: "cinatra.ai/project-template@1",
  id: "launch",
  name: "Launch",
  anchor: { id: "launch" },
  tasks: [{ id: "write", title: "Write", worker: { role: "writer", packageName: WORKER, versionConstraint: RANGE } }],
  ...more,
});
const task = (more: object) => ({ id: "write", title: "Write", ...more });
const TEMPLATES: Array<[string, string, Record<string, unknown>]> = [
  ["a good template", JSON.stringify(template()), { dependencies: [DEPENDENCY] }],
  ["a good template beside the former map of agents", JSON.stringify(template()), { agentDependencies: { [WORKER]: "^1.0.0" } }],
  ["a template that is no JSON", "{", { dependencies: [DEPENDENCY] }],
  ["a template that is no object", "[]", {}],
  ["another format", JSON.stringify(template({ formatVersion: "1" })), { dependencies: [DEPENDENCY] }],
  ["no task", JSON.stringify(template({ tasks: [] })), {}],
  ["a task twice", JSON.stringify(template({ tasks: [task({}), task({})] })), {}],
  ["a cycle", JSON.stringify(template({ tasks: [task({ dependsOn: ["more"] }), task({ id: "more", dependsOn: ["write"] })] })), {}],
  ["a due day before the start", JSON.stringify(template({ tasks: [task({ schedule: { startOffsetDays: 2, dueOffsetDays: 1 } })] })), {}],
  ["a worker that is no dependency", JSON.stringify(template()), { dependencies: [] }],
  ["a worker of another version", JSON.stringify(template()), { dependencies: [{ ...DEPENDENCY, versionConstraint: { kind: "exact", version: "1.0.0" } }] }],
];

describe("the project template of an agent", () => {
  it.each(TEMPLATES)("is judged as the installation judges it: %s", async (_what, text, cinatra) => {
    const dir = mkdtempSync(join(root, "template-"));
    mkdirSync(join(dir, "cinatra"));
    writeFileSync(join(dir, "cinatra/project-template.json"), text);
    const dependencyEdges = parseManifestDependencyEdges({ name: NAME, cinatra }, { packageName: NAME }).edges;
    const refused = await enforceProjectTemplateInstallContract({ extractedTempDir: dir, packageName: NAME, dependencyEdges }).then(
      () => false,
      () => true,
    );
    const found = await of(agent(cinatra, { "cinatra/project-template.json": text }), "manifest.agent-project-template-invalid");
    expect(found.length > 0).toBe(refused);
    if (refused) expectRule(found, "manifest.agent-project-template-invalid");
  });
});

const ARTIFACT = "@example-org/made-up-artifact";
const ARTIFACT_EDGE = { packageName: ARTIFACT, kind: "artifact", edgeType: "runtime", versionConstraint: RANGE, requirement: "required" };

describe("a produced type and its artifact", () => {
  it.each([
    ["a required dependency", [ARTIFACT_EDGE]],
    ["no dependency", undefined],
    ["an optional dependency", [{ ...ARTIFACT_EDGE, requirement: "optional" }]],
    ["a peer dependency", [{ ...ARTIFACT_EDGE, edgeType: "peer" }]],
    ["a dependency of another kind", [{ ...ARTIFACT_EDGE, kind: "agent" }]],
    ["a dependency on another package", [{ ...ARTIFACT_EDGE, packageName: "@example-org/other" }]],
  ])("is judged as the installation judges it with %s", async (_what, dependencies) => {
    const produces = [{ extension: ARTIFACT }];
    // The dependency declares whatever is asked of it: what it declares is not read at a submission.
    const refused = (await resolveTypedProducesContract({ produces, cinatraDependencies: dependencies, resolveManifest: async () => ({ cinatra: {} }) })).length > 0;
    const found = await of(agent({ produces, ...(dependencies ? { dependencies } : {}) }), "manifest.agent-produced-type-without-dependency");
    expect(found.length > 0).toBe(refused);
    if (refused) expectRule(found, "manifest.agent-produced-type-without-dependency");
  });
});

// Each start file with whether the check can be certain of it. The installation's reading of the imported module judges each.
const START_FILES: Array<[string, Files, boolean]> = [
  ["a named function", { "register.mjs": "export function register() {}\n" }, true],
  ["a named constant", { "register.mjs": "export const register = () => {};\n" }, true],
  ["a name in a list", { "register.mjs": "const start = () => {};\nexport { start as register };\n" }, true],
  ["a name of a pattern", { "register.mjs": "export const { register } = { register: () => {} };\n" }, true],
  ["a server entry", { "register.mjs": "export const server = { register() {} };\n" }, true],
  ["a default object", { "register.mjs": "export default { register() {} };\n" }, true],
  ["everything of a file of the package", { "register.mjs": 'export * from "./part.mjs";\n', "part.mjs": "export function register() {}\n" }, true],
  ["no export", { "register.mjs": "const register = () => {};\n" }, true],
  ["another name", { "register.mjs": "export function start() {}\n" }, true],
  ["a default function", { "register.mjs": "export default function register() {}\n" }, true],
  ["a default object without it", { "register.mjs": "export default { start() {} };\n" }, true],
  ["everything of a file without it", { "register.mjs": 'export * from "./part.mjs";\n', "part.mjs": "export const start = 1;\nexport default { register() {} };\n" }, true],
  ["a default that is a variable", { "register.mjs": "const entry = { start() {} };\nexport default entry;\n" }, false],
  ["a default object with a spread", { "register.mjs": "export default { ...{ start() {} } };\n" }, false],
];

describe("the start file of a package", () => {
  const connector = (files: Files): Files => ({
    "package.json": JSON.stringify({ name: NAME, version: "0.1.0", license: "Apache-2.0", cinatra: { kind: "connector", serverEntry: "./register.mjs" } }),
    ...files,
  });

  it.each(START_FILES)("is judged as the installation judges the module: %s", async (_what, files, certain) => {
    const dir = mkdtempSync(join(root, "start-"));
    for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
    const imported: unknown = await import(/* @vite-ignore */ pathToFileURL(join(dir, "register.mjs")).href);
    const refused = normalizeServerModule(NAME, imported) === null;
    const found = await of(connector(files), "manifest.start-file-without-register");
    expect(found.length > 0).toBe(certain && refused);
    if (found.length) expectRule(found, "manifest.start-file-without-register");
  });

  it.each([
    ["everything of a library", "export * from \"made-up-library\";\n"],
    ["everything of a file that is not there", "export * from \"./gone.mjs\";\n"],
  ])("is not judged where it takes %s", async (_what, text) => {
    expect(await of(connector({ "register.mjs": text }), "manifest.start-file-without-register")).toEqual([]);
  });
});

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

// The real store unpacks and verifies the tarball and the readers of the production pipeline read
// the same files. Replaced are the registry, the database, the trust policy (the package is not
// signed), the activation and the removal.
describe("the good test package of each kind", () => {
  it.each(KNOWN_KINDS)("of the kind %s passes a submission and installs", async (kind) => {
    const files = testPackage(`${kind}-good`);
    expect(await findings(files)).toEqual([]);

    const { name, version } = JSON.parse(files["package.json"]) as { name: string; version: string };
    const bytes = await pack(files);
    const integrity = sriForBytes(bytes);
    const { readRequestedPorts, readDeclaredCompat, readComposedAgentOas, readDependencyEdges, readAccessDeclaration, readAssistantInstallSignals, readSkillPackagingSignals, readWidgetAuthTokenKeys, readWidgetStreamMetadataClaims, preflightMigrations } =
      await makeDefaultSuppliedInstallPipelineDeps();
    let finalized = 0;
    const result = await installExtensionFromRegistry(
      { packageName: name, version, orgId: null, storeRoot: mkdtempSync(join(root, "store-")) },
      {
        ...makeTestInstallPipelineDeps(),
        readRequestedPorts, readDeclaredCompat, readComposedAgentOas, readDependencyEdges, readAccessDeclaration, readAssistantInstallSignals, readSkillPackagingSignals, readWidgetAuthTokenKeys, readWidgetStreamMetadataClaims, preflightMigrations,
        resolveIntegrity: async () => ({ integrity, registryUrl: "https://registry.cinatra.ai" }),
        materialize: (input: Parameters<typeof materializePackageToStore>[0]) => materializePackageToStore(input, { fetchTarball: async () => ({ bytes, integrity }) }),
        finalizeInstallOp: async () => void (finalized += 1),
      },
    );
    expect({ installed: result.installed, finalized }).toEqual({ installed: true, finalized: 1 });
  });
});
