// The last parts of the agent flow validator that read only the document
// (cinatra#7021): the form of the model settings, a call of an agent of the same
// application, and the form of an optional step. The roads on which an agent is
// written refuse by them, and the check warns with the same sentence. Then the
// parts of that validator that stay in the application, each with its reason.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { builtInRules, checkExtensionFiles, RULES_BY_PART } from "../../../packages/extensions/check/src/index.mjs";
import { LLM_NEED_RULES } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { MODEL_SETTINGS_CODES, modelSettingsFindings } from "../../../packages/extensions/check/src/agent-flow-structure.mjs";
import { validateOasAgentJson } from "../../../packages/agents/src/validate-agent-json";
import { LLM_CAPABILITIES, LLM_PROVIDERS, OasCinatraLlmSchema } from "../../../packages/agents/src/llm-provider-policy";
import { madeUpLlmProviderDeclaration, recordLlmProviderDeclarations } from "../../../packages/agents/src/__tests__/helpers/activated-llm-provider-declarations";
import { runConformanceGate } from "../conformance-gate.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
// Empty where the package has no such codes yet, so that each test fails by itself there.
const CODE = MODEL_SETTINGS_CODES ?? {};
const GOOD_AGENT = join(REPO_ROOT, "packages/extensions/check/test-packages/agent-good");
const SETTINGS = "flow.model-settings-form";
const A2A = "flow.agent-called-over-a2a";
const OPTIONAL = "flow.optional-step-form";

const root = mkdtempSync(join(tmpdir(), "parts-in-the-app-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ref = (id) => ({ $component_ref: id });
const node = (component_type, id, more = {}) => ({ component_type, id, name: id, ...more });
/** A sound flow with these steps besides its own, and with this `metadata.cinatra`. */
const flow = (steps = {}, cinatra = {}, id = "made-up-agent") => ({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id,
  name: "Made up",
  metadata: { cinatra: { packageName: "@example-org/made-up-agent", type: "leaf", ...cinatra } },
  inputs: [],
  outputs: [],
  start_node: ref("start"),
  nodes: ["start", ...Object.keys(steps), "end"].map(ref),
  control_flow_connections: [],
  data_flow_connections: [],
  $referenced_components: { start: node("StartNode", "start", { inputs: [] }), end: node("EndNode", "end", { outputs: [] }), ...steps },
});
const COMPONENTS = "$.$referenced_components";
const inside = (steps) => flow({ inner: node("FlowNode", "inner", { subflow: flow(steps, {}, "sub") }) });
const llm = (value) => flow({}, { llm: value });
const a2a = (id, agent_url) => node("A2AAgent", id, { agent_url });
const asks = (agent) => ({ ask: node("AgentNode", "ask", { agent }) });
const optional = (value, id = "read") => ({ [id]: node("ApiNode", id, { url: "{{CINATRA_BASE_URL}}/api/example", http_method: "GET", data: {}, inputs: [], outputs: [], metadata: { cinatra: { riskClass: "read_only", optional: value } } }) });
const INSTANCE = "{{CINATRA_BASE_URL}}/api/a2a/agents/example/one";
const FORM = { tolerates: ["could_not_run"], defaults: {} };

/** The files of a made-up agent package with this flow, and with these fields of `cinatra` in its manifest besides. */
function filesOf(oas, stated = {}) {
  const manifest = JSON.parse(readFileSync(join(GOOD_AGENT, "package.json"), "utf8"));
  return { "package.json": JSON.stringify({ ...manifest, name: "@example-org/made-up-agent", cinatra: { ...manifest.cinatra, ...stated } }), "README.md": readFileSync(join(GOOD_AGENT, "README.md"), "utf8"), "cinatra/oas.json": JSON.stringify(oas) };
}
const ofFlow = (findings) => findings.filter((f) => RULES_BY_PART.agentFlow.includes(f.rule));
/** The findings in a list of files, with the names of the providers that the application gives, as at the import of an agent file. */
const fromList = (oas, rules = { ...builtInRules(), llmProviders: [...LLM_PROVIDERS] }, stated) => checkExtensionFiles(Object.entries(filesOf(oas, stated)).map(([path, text]) => ({ path, bytes: Buffer.from(text) })), { rules }).findings;
function fromGate(oas) {
  const at = mkdtempSync(join(root, "package-"));
  for (const [rel, text] of Object.entries(filesOf(oas))) {
    mkdirSync(dirname(join(at, rel)), { recursive: true });
    writeFileSync(join(at, rel), text);
  }
  const result = runConformanceGate({ packageDir: at, sdkRoot: REPO_ROOT, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  expect(ofFlow(result.advisory).filter((f) => f.rule !== LLM_NEED_RULES.missing)).toEqual([]);
  return result.blocking;
}

/** One finding: its rule, its place, its code and the begin of its sentence. */
const settings = (code, field, words) => [SETTINGS, `metadata.cinatra.llm${field && `.${field}`}`, code, words];
const called = (id, place) => [A2A, `${COMPONENTS}.${place}`, "OAS-RUNTIME-008", `A2AAgent "${id}" at ${COMPONENTS}.${place} targets an internal URL`];
const form = (id, why, place = id) => [OPTIONAL, `${COMPONENTS}.${place}`, "OPTIONAL_MALFORMED", `node "${id}" declares metadata.cinatra.optional that ${why}`];
const FAULTS = [
  ["model settings in one text", llm("openai"), [settings(CODE.form, "", "metadata.cinatra.llm structural error: ")]],
  ["a provider that is not known", llm({ preferredProvider: "made-up" }), [settings(CODE.form, "preferredProvider", `Unknown preferredProvider: Invalid option: expected one of ${LLM_PROVIDERS.map((name) => JSON.stringify(name)).join("|")}`)]],
  ["an empty model", llm({ preferredProvider: "openai", preferredModel: "" }), [settings(CODE.form, "preferredModel", "metadata.cinatra.llm structural error: Too small")]],
  ["a capability that is not known, and another field", llm({ capabilityRequired: "vision", model: "a" }), [settings(CODE.form, "capabilityRequired", 'Unknown capabilityRequired: Invalid option: expected one of "media_input"'), settings(CODE.form, "", 'Unknown field in metadata.cinatra.llm: Unrecognized key: "model"')]],
  ["a model without a provider", llm({ preferredModel: "a-model" }), [settings(CODE.modelAlone, "preferredModel", "metadata.cinatra.llm.preferredModel requires preferredProvider")]],
  ["a model and media input without a provider", llm({ preferredModel: "a-model", capabilityRequired: "media_input" }), [settings(CODE.modelAlone, "preferredModel", "metadata.cinatra.llm.preferredModel requires preferredProvider"), settings(CODE.mediaInput, "capabilityRequired", 'metadata.cinatra.llm.capabilityRequired "media_input" requires a preferredProvider')]],
  ["an agent of the same application", flow({ ...asks(ref("other")), other: a2a("other", INSTANCE) }), [called("other", "other")]],
  ["an agent of the same application, written in place", flow(asks(a2a("other", INSTANCE))), [called("other", "ask.agent")]],
  ["an agent of the same application in a flow inside the flow", inside({ other: a2a("other", INSTANCE) }), [called("other", "inner.subflow.$referenced_components.other")]],
  ["an optional step without a form", flow(optional(true)), [form("read", "is not an object")]],
  ["an optional step without defaults in a flow inside the flow", inside(optional({ tolerates: ["could_not_run"] })), [form("read", "has no object defaults", "inner.subflow.$referenced_components.read")]],
];
const SOUND = [
  ["a flow without model settings", flow()],
  ["model settings with a provider and a model", llm({ preferredProvider: "openai", preferredModel: "a-model" })],
  ["a capability without a provider", llm({ capabilityRequired: "function_tools" })],
  ["empty model settings", llm({})],
  ["an agent of another application", flow({ other: a2a("other", "https://agents.example.com/one") })],
  ["an optional step with its form", flow(optional(FORM))],
];
const MINE = [SETTINGS, A2A, OPTIONAL];
const mine = (findings) => findings.filter((f) => MINE.includes(f.rule));

describe("the last rules on a flow that are refused only where an agent is written", () => {
  it.each(FAULTS)("are reported with the place, in a list of files and in the gate: %s", (_, oas, expected) => {
    const listed = mine(fromList(oas));
    expect(listed.map((f) => [f.rule, f.item])).toEqual(expected.map(([rule, place]) => [rule, place]));
    listed.forEach((f, i) => expect(f.detail).toContain(`The application refuses this flow when an agent is written or changed there (${expected[i][2]}): ${expected[i][3]}`));
    for (const f of listed) expect([f.severity, f.file]).toEqual([undefined, "cinatra/oas.json"]);
    expect(mine(fromGate(oas))).toEqual(listed);
  });

  it.each(FAULTS)("give the sentence of the refusal: %s", (_, oas, expected) => {
    const said = validateOasAgentJson(oas);
    const listed = mine(fromList(oas));
    expect(listed.length).toBe(expected.length);
    for (const [i, f] of listed.entries()) {
      const code = expected[i][2];
      const words = f.detail.slice(f.detail.indexOf(`(${code}): `) + code.length + 4);
      expect(said).toContain(code === "OPTIONAL_MALFORMED" ? `${code}: ${words}` : `${code} at ${f.item}: ${words}`);
    }
  });

  it.each(SOUND)("say nothing for %s", (_, oas) => {
    expect(mine(fromList(oas))).toEqual([]);
  });

  it("read the names of the providers and the capabilities from the rules they are given", () => {
    const rules = { ...builtInRules(), llmProviders: ["made-up"], llmCapabilities: ["vision"] };
    expect(mine(fromList(llm({ preferredProvider: "made-up", capabilityRequired: "vision" }), rules))).toEqual([]);
    expect(mine(fromList(llm({ preferredProvider: "openai", capabilityRequired: "media_input" }), rules)).map((f) => f.item)).toEqual(["metadata.cinatra.llm.preferredProvider", "metadata.cinatra.llm.capabilityRequired"]);
  });
});

describe("a check that is given no names of providers", () => {
  const place = [[SETTINGS, "metadata.cinatra.llm.preferredProvider"]];
  it.each([["made-up", []], ["Made Up", place], ["", place], [1, place]])("judges the form of the name alone: %j", (preferredProvider, expected) => {
    const found = mine(fromList(llm({ preferredProvider }), builtInRules()));
    expect(found.map((f) => [f.rule, f.item])).toEqual(expected);
    for (const f of found) expect(f.detail).toContain("the name of a provider has 1 to 64 characters in lowercase kebab case");
  });
});

describe("the form of the model settings", () => {
  const FIELDS = ["preferredProvider", "preferredModel", "capabilityRequired"];
  const VALUES = [
    ...[null, true, 1, "openai", [], {}],
    ...[null, 1, "", "openai", "gemini", "made-up", "media_input", ["openai"], {}].flatMap((value) => FIELDS.map((field) => ({ [field]: value }))),
    ...[{ one: 1 }, { one: 1, two: 2, preferredProvider: "made-up" }, { preferredModel: 1, preferredProvider: 1, capabilityRequired: 1, one: 1 }],
  ];
  it.each(VALUES.map((value) => [JSON.stringify(value), value]))("is the one by which a run reads them: %s", (_, value) => {
    const read = OasCinatraLlmSchema.safeParse(value);
    const expected = (read.success ? [] : read.error.issues).map(({ path, message }) => [["metadata.cinatra.llm", ...path].join("."), message]);
    const found = modelSettingsFindings(llm(value), { llmProviders: LLM_PROVIDERS, llmCapabilities: LLM_CAPABILITIES }).filter((f) => f.code === CODE.form);
    expect(found.map((f) => [f.location, f.message.replace(/^(metadata\.cinatra\.llm structural error|Unknown (preferredProvider|capabilityRequired|field in metadata\.cinatra\.llm)): /, "")])).toEqual(expected);
  });
});

/** Each part with rules of its own that stays in the application, and the reason. */
const STAYS = {
  checkOptionalSteps: "Whether an optional step only reads depends on what the tools of the instance do. The form of the declaration is read by the package.",
  scanOasForLiteralSecrets: "The search for passwords and keys stays until the one rule on them for every extension is there (cinatra#7703).",
  scanOasForLlmMetadata: "The models a provider allows, and whether its connector declares media input, are known from the connectors that are active in the instance. The form of the settings is read by the package.",
};
/** What the validator calls besides. Each puts the findings of others together, hands on those of the package, writes one as a text, or looks up a record. */
const WITHOUT_RULES = ["addEach", "formatFindingAsError", "isExemptFromUnsatisfiableInputCheck", "scanOasForRuntimeInvariantFindings", "scanOasForVisibleInputContractFindings", "validateOasFlowStructural"];

/** The functions that a file declares, and the file from which each imported name comes. */
function readFile(rel) {
  const source = ts.createSourceFile(rel, readFileSync(join(REPO_ROOT, rel), "utf8"), ts.ScriptTarget.Latest, true);
  const functions = new Map();
  const imported = new Map();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) functions.set(statement.name.text, statement);
    if (!ts.isImportDeclaration(statement)) continue;
    for (const { name } of statement.importClause?.namedBindings?.elements ?? []) imported.set(name.text, statement.moduleSpecifier.text);
  }
  return { functions, imported };
}
const FILES = Object.fromEntries(["./validate-agent-json", "./validate-oas-runtime-invariants", "./oas-compiler"].map((name) => [name, readFile(join("packages/agents/src", `${name}.ts`))]));

/** The functions of the application that a function calls, at any depth, and those of the package. A part in STAYS is not entered. */
function partsOf(name, from, parts = { app: new Set(), package: new Set() }) {
  const { functions, imported } = FILES[from];
  const visit = (at) => {
    if (ts.isCallExpression(at) && ts.isIdentifier(at.expression)) {
      const called = at.expression.text;
      const source = functions.has(called) ? from : imported.get(called);
      if (source?.includes("/extensions/check/src/")) parts.package.add(called);
      else if (source !== undefined && !parts.app.has(called)) {
        parts.app.add(called);
        if (!Object.hasOwn(STAYS, called) && FILES[source]?.functions.has(called)) partsOf(called, source, parts);
      }
    }
    ts.forEachChild(at, visit);
  };
  visit(functions.get(name));
  return parts;
}

describe("the parts of the validator that stay in the application", () => {
  it("are those named here with their reasons; every other rule is called from the package", () => {
    const parts = partsOf("validateOasAgentJson", "./validate-agent-json");
    expect([...parts.app].sort()).toEqual([...Object.keys(STAYS), ...WITHOUT_RULES].sort());
    for (const reason of Object.values(STAYS)) expect(reason).toMatch(/^.{40,}\.$/);
    for (const rule of ["flowShapeErrors", "flowStructureErrors", "scanOasForLlmBridgeWiring", "scanForInternalA2aAgentMisuse", "scanForCinatraLlmInSource", "reviewTargetFindings", "visibleInputFindings", "scanEndNodeOutputSources", "modelStepPlaceFindings"]) {
      expect(parts.package).toContain(rule);
    }
  });

  describe("with a provider that is active in the instance", () => {
    let clear = () => {};
    beforeAll(() => {
      clear = recordLlmProviderDeclarations([{ packageName: "@example-org/made-up-llm-connector", declaration: madeUpLlmProviderDeclaration("openai", { native_mcp: "native", models: ["a-model"] }) }]);
    });
    afterAll(() => clear());

    it.each([
      ["checkOptionalSteps", flow(optional(FORM)), /^OPTIONAL_NOT_READ_ONLY: /],
      ["scanOasForLiteralSecrets", flow({ call: node("ApiNode", "call", { url: "{{CINATRA_BASE_URL}}/api/example", data: { note: `gho_${"a1".repeat(12)}` } }) }), /^literal_credential_detected /],
      ["scanOasForLlmMetadata, a model that the provider does not allow", llm({ preferredProvider: "openai", preferredModel: "another-model" }), /^OAS-LLM-002 /, { llmRequirements: [{ preferredProvider: "openai" }] }],
      ["scanOasForLlmMetadata, a provider without media input", llm({ preferredProvider: "openai", capabilityRequired: "media_input" }), new RegExp(`^${CODE.mediaInput} `), { llmRequirements: [{ preferredProvider: "openai", capabilityRequired: "media_input" }] }],
    ])("refuse what the check does not name: %s", (_, oas, refusal, stated) => {
      expect(validateOasAgentJson(oas).filter((text) => refusal.test(text))).toHaveLength(1);
      // No finding of any rule. The manifest states the need for a model, so that the rules which compare the two say nothing.
      expect(fromList(oas, undefined, stated).map((f) => [f.rule, f.detail])).toEqual([]);
    });
  });
});
