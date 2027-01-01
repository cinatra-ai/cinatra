import { expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { MIT_TEXT } from "../../../packages/extensions/check/src/license-standard-texts.mjs";
import { FIXES } from "../../../packages/extensions/check/src/result.mjs";
import { compilableFlow, ENDS } from "./compilable-flow.mjs";

// Tries the literal examples in the advice texts, and nothing else of them. A
// row builds one package twice, with a wrong value and with the value its
// pattern takes from the text. Texts without a literal have no row.

const config = "cinatra/config.json", oas = "cinatra/oas.json";
/** A flow without a fault in its build; a row adds its own part. */
const FLOW = compilableFlow();
const access = { formatVersion: 1, access: { scope: { default: "user" } } };
const assistant = {
  formatVersion: 1,
  assistant: {
    abiVersion: 1, displayName: "Guide", preferredTag: "guide", persona: "Guide", skillBundle: [],
    launch: { kind: "local" }, delivery: { kind: "host-runtime" },
  },
};
const readme = "# Example\n\n" + "A description of the extension. ".repeat(8);
const capabilities = "\n\n## Capabilities\n\n- Read\n- Write";
/** The fields that each agent has in its manifest. */
const AGENT_FIELDS = { packageType: "agent", manifestVersion: 1, sourceTemplateId: "made-up", sourceVersionId: "made-up-1", sourceVersionNumber: 1, riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null };
const bases = {
  skill: [{ kind: "skill", sdkAbiRange: "^2" }, { "skills/sample/SKILL.md": "# Sample\n" }],
  agent: [{ ...AGENT_FIELDS, kind: "agent", sdkAbiRange: "^2" }, { [oas]: FLOW }],
  connector: [{ kind: "connector", sdkAbiRange: "^2", serverEntry: "./register.mjs" }, { [config]: access, "register.mjs": "export const register = () => {};\n" }],
  artifact: [{ kind: "artifact", artifact: { accepts: { dashboard: true } } }, {}],
};

function make(kind, cinatra = {}, files = {}, pkg = {}) {
  const [fields, shipped] = bases[kind];
  const manifest = { name: "@example-org/sample", version: "0.1.0", license: "MIT", cinatra: { ...fields, ...cinatra }, ...pkg };
  return { "package.json": manifest, "README.md": readme + capabilities, ...shipped, ...files };
}

function rules(contents) {
  const files = Object.entries(contents).filter(([, value]) => value !== undefined).map(([path, value]) =>
    ({ path, bytes: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) }));
  return checkExtensionFiles(files).findings.map((finding) => finding.rule);
}

// [advice id, rule that judges the value, build(value), wrong value, pattern]
const rows = [];
const row = (advice, judges, build, wrong, pattern) =>
  rows.push([`manifest.${advice}`, `manifest.${judges}`, build, wrong, pattern]);
const same = (advice, build, wrong, pattern) => row(advice, advice, build, wrong, pattern);

same("sdk-abi-range-missing", (v) => make("skill", { sdkAbiRange: v }), "*", /for example (\S+)\.$/);
same("sdk-abi-range-malformed", (v) => make("skill", { sdkAbiRange: v }), "bad", /such as (\S+)\.$/);
same("license-list", (v) => make("skill", {}, {}, { license: v }), ["MIT", "ISC"], /such as (.+)\.$/);
same("license-missing", (v) => make("skill", {}, {}, { license: undefined, [v]: "MIT" }), "licence", /^Set (\S+) in package\.json/);
const licenseFile = (v) => make("skill", {}, { [v]: MIT_TEXT }, { license: "SEE LICENSE IN LICENSE" });
row("license-missing", "license-file-missing", licenseFile, "NOTICE", /matching text in (\S+)\.$/);
same("license-file-missing", licenseFile, "NOTICE", /nonblank (\S+) file/);
row("license-text-not-confirmed", "license-file-missing", licenseFile, "NOTICE", /a top-level (\S+) file\.$/);
same("dependencies-malformed", (v) => make("skill", { dependencies: [JSON.parse(v)] }), "false", /entries like (\{.*\})\.$/);
same("requested-host-ports-unknown", (v) => make("skill", { requestedHostPorts: JSON.parse(v) }), '["bad"]', /using (\S+) for none\.$/);
same("server-entry-unresolved", (v) => make("connector", { serverEntry: v }, { "src/index.js": "" }),
  "./src/missing.js", /such as (\S+)\.$/);

same("missing", (v) => make("skill", {}, {}, { cinatra: undefined, [v]: bases.skill[0] }), "settings", /^Add a (\w+) object/);
row("missing", "kind-missing-or-unknown", (v) => make("skill", { kind: undefined, [v]: "skill" }), "type", /appropriate (\w+) and/);
// One row for each name in the list, at its own place.
for (const [advice, wrong] of [["kind-missing-or-unknown", "unknown"], ["kind-retired", "workflow"]]) {
  ["agent", "connector", "artifact", "skill"].forEach((kind, place) => {
    const list = [0, 1, 2, 3].map((at) => (at === place ? "(\\w+)" : "\\w+"));
    same(advice, (v) => make(kind, { kind: v }), wrong,
      new RegExp(`kind to ${list[0]}, ${list[1]}, ${list[2]} or ${list[3]} `));
  });
}

same("package-identity", (v) => make("skill", {}, {}, { version: v }), "", /such as (\d[\d.]*\d)\./);

const accepts = (v) => make("artifact", { artifact: { accepts: JSON.parse(v) } });
same("artifact-descriptor-invalid", accepts, "{}", /such as (\{.*?\}) or \{/);
same("artifact-descriptor-invalid", accepts, "{}", / or (\{[^.]*\})\. Remove/);
// The flow states the same need, so that the entry does not differ from it.
same("agent-llm-requirements-malformed", (v) => make("agent", { llmRequirements: [{ preferredProvider: v }] },
  { [oas]: { ...FLOW, metadata: { cinatra: { type: "leaf", llm: { preferredProvider: v } } } } }),
  "Example AI", /a lowercase id like ([^)]+)\)/);

// An agent with no flow definition: only the file under test can make it one.
const agent = (path, value) => make("agent", {}, { [oas]: undefined, [path]: value });
row("agent-missing-oas", "agent-missing-oas", (v) => agent(v, FLOW), "cinatra/agent.json", / to (\S+); do not/);
same("agent-missing-oas", (v) => agent(v, FLOW), "cinatra/flow.json", /ship valid JSON at (\S+)\.$/);
row("agent-oas-invalid-json", "agent-missing-oas", (v) => agent(v, FLOW), "cinatra/flow.json", /^Write (\S+) as/);
row("agent-assistant-config-invalid", "agent-missing-oas", (v) => agent(v, assistant),
  "cinatra/assistant.json", /JSON in (\S+)\. For/);
same("agent-assistant-config-invalid", (v) => agent(config, v), "{", /adapt (\{.*\})\.$/);

const accessFile = (path) => (v) => make("connector", {}, { [config]: undefined, [v]: path });
const version = (v) => make("connector", {}, { [config]: { ...access, formatVersion: Number(v) } });
const scope = (v) => make("connector", {}, { [config]: { ...access, access: { scope: { [v]: "user" } } } });
for (const [advice, path] of [["connector-missing-access-config", /^Ship (\S+) with/], ["connector-access-config-invalid-json", /^Write (\S+) as/]]) {
  row(advice, "connector-missing-access-config", accessFile(access), "cinatra/access.json", path);
  row(advice, "connector-access-config-format-version", version, "0", /formatVersion (\d+) and/);
  row(advice, "connector-access-config-scope-xor", scope, "all", /access\.scope\.(\w+) or/);
  row(advice, "connector-access-config-scope-xor", scope, "all", /or access\.scope\.(\w+)\.$/);
}
same("connector-access-config-format-version", version, "0", /to the number (\d+) in/);
row("connector-access-config-format-version", "connector-missing-access-config", accessFile(access),
  "cinatra/access.json", / in (\S+)\.$/);
row("connector-access-config-scope-xor", "connector-access-config-scope-xor", scope, "all", /exactly one of (\w+) or/);
row("connector-access-config-scope-xor", "connector-access-config-scope-xor", scope, "all", / or (\w+)\.$/);

same("config-schema-invalid", (v) => make("connector", { uiSurface: "schema-config", settingsOwner: "person", configSchema: JSON.parse(v) }),
  "{}", /schema is (\{.*\})\. If/);
const owner = (v) => make("connector", { uiSurface: "bundled-react", settingsOwner: v });
row("connector-connection-fields", "connector-connection-fields", owner, "nobody", /such as (\w+)\.$/);
row("connector-settings-owner-advisory", "connector-connection-fields", owner, "nobody", /for example (\w+)\.$/);
same("webhooks-shape", (v) => make("connector", { webhooks: { hooks: [{ id: "new-post", handler: v, factory: "create" }] } }),
  "post", /handler paths like (\S+) and/);

const skillFile = (v) => make("connector", { capabilities: { tool: "read" } }, { [v.replace("<name>", "read")]: "Read" });
rows.push(["connector.undeclared-skill", "connector.undeclared-skill", skillFile, "skill/<name>/SKILL.md", /skill at (\S+) and/]);
rows.push(["connector.undeclared-skill", "connector.undeclared-skill",
  (v) => make("connector", { [v]: { tool: "read" } }, { "skills/read/SKILL.md": "Read" }), "skills", /the cinatra\.(\w+) object\.$/]);

const input = (v) => make("agent", {}, { [oas]: { ...FLOW, input: v } });
rows.push(["flow.environment-placeholder", "flow.environment-placeholder", input, "{{BASE_URL}}", /^Keep only (\{\{\w+\}\}) as/]);
rows.push(["flow.environment-placeholder", "flow.environment-placeholder", input, "{{NAME}}", /inputs such as (\{\{\w+\}\})\./]);

// Where a step stands: the wrong value is the old place, the other comes from the text.
const step = { component_type: "ApiNode", id: "ask", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: { agent_id: "made-up-agent" } };
const modelStep = (place) => {
  const held = { [place === "nested" ? "$referenced_components" : place]: { ask: step } };
  const inner = { component_type: "Flow", nodes: [{ $component_ref: "ask" }], ...(place === "nested" ? held : {}) };
  const components = { ...ENDS, node: { component_type: "AgentNode", id: "node", name: "node", agent: inner } };
  const nodes = [...FLOW.nodes, { $component_ref: "node" }];
  return make("agent", {}, { [oas]: { ...FLOW, nodes, $referenced_components: components, ...(place === "nested" ? {} : { [place]: { ...components, ...held[place] } }) } });
};
rows.push(["flow.model-step-not-read", "flow.model-step-not-read", modelStep, "nested",
  /into the (\$referenced_components) at the top of the file and reference it with \$component_ref\.$/]);

const inputs = [{ title: "topic", type: "string" }];
const start = { component_type: "StartNode", id: "start", inputs, metadata: { cinatra: { required: ["topic"] } } };
const startStep = (place) => make("agent", {}, { [oas]: { ...FLOW, inputs, ...(place === "inline"
  ? { start_node: start }
  : { [place]: { ...ENDS, start } }) } });
rows.push(["flow.visible-input-not-asked", "flow.visible-input-not-asked", startStep, "inline",
  /put the start step in the (\$referenced_components) at the top of the file, point start_node to it with \$component_ref/]);

const section = (before, after) => (v) => make("skill", {}, { "README.md": readme + before + v + after });
rows.push(["readme.section-contract", "readme.section-contract",
  section("\n\n", "\n\n- Mail" + capabilities), "## Uses", /optional (## [\w ]+?) \(/]);
rows.push(["readme.section-contract", "readme.section-contract",
  section("\n\n", "\n\n- Read\n- Write"), "## Features", / and (## \w+) \(/]);

// Chat views of a skill: one view, one value of it from the text.
const view = { viewType: "chart", entry: "./src/view.js", propsApiVersion: 1 };
const chart = { "src/view.js": "", "src/chart.js": "" };
const views = (fields = {}, entry = {}) => make("skill", { views: { abiVersion: 1, entries: [{ ...view, ...entry }], ...fields } }, chart);
const viewAbi = (v) => views({ abiVersion: Number(v) });
const propsVersion = (v) => views({}, { propsApiVersion: Number(v) });
const viewType = (v) => views({}, { viewType: v });
const viewEntry = (v) => views({}, { entry: v });
row("chat-views-shape", "chat-views-abi-version", viewAbi, "0", /with abiVersion (\d+) and/);
row("chat-views-shape", "chat-views-empty", (v) => make("skill", { views: { abiVersion: 1, [v]: [view] } }, chart),
  "views", /a nonempty (\w+) list/);
same("chat-views-abi-version", viewAbi, "0", /to the number (\d+)\.$/);
row("chat-views-empty", "chat-views-props-api-version", propsVersion, "0", /propsApiVersion (\d+)\.$/);
row("chat-views-entry-shape", "chat-views-viewtype", viewType, "Chart", /viewType like (\w+),/);
row("chat-views-entry-shape", "chat-views-entry-unresolved", viewEntry, "./src/missing.js", /entry like (\S+) for/);
row("chat-views-entry-shape", "chat-views-props-api-version", propsVersion, "0", /propsApiVersion (\d+)\.$/);
row("chat-views-entry-path", "chat-views-entry-unresolved", viewEntry, "./src/missing.js", /such as (\S+)\.$/);

// The model provider of a skill.
const models = { allowed: ["a"], default: "a" };
const mcp = { status: "native", transports: ["http"], approval: "auto_execute" };
const flags = { media_input: true, function_tools: true };
const provider = (fields = {}, native = {}) => make("skill", {
  llmProvider: {
    abiVersion: 2, provider: "demo", skillDeliveryTransport: "hosted_shell", defaultCapable: false,
    wizardEligible: false, capabilities: { native_mcp: { ...mcp, ...native }, ...flags }, models, ...fields,
  },
});
const providerAbi = (v) => provider({ abiVersion: Number(v) });
const wizard = (v) => provider({ wizardEligible: JSON.parse(v) });
const transport = (v) => provider({ skillDeliveryTransport: v });
const status = (v) => provider({}, { status: v });
const approval = (v) => provider({}, { approval: v });
row("llm-provider-shape", "llm-provider-abi-version", providerAbi, "1", /with abiVersion (\d+),/);
same("llm-provider-abi-version", providerAbi, "1", /to the number (\d+)\.$/);
row("llm-provider-flag-type", "llm-provider-flag-type", wizard, "0", /wizardEligible to (\w+) unless/);
same("llm-provider-wizard-subset", wizard, "true", /wizardEligible to (\w+) unless/);
for (const pattern of [/choose (\w+),/, /, (\w+) or \w+ for/, / or (\w+) for/])
  same("llm-provider-skill-delivery-transport", transport, "shell", pattern);
for (const advice of ["capabilities-shape", "capabilities-missing", "native-mcp-shape", "native-mcp-status"]) {
  const lead = advice === "native-mcp-shape" ? "status set to" : advice === "native-mcp-status" ? "status to" : "status";
  for (const pattern of [`${lead} (\\w+),`, `${lead} \\w+, (\\w+) or`, ` or (\\w+)\\.$`])
    row(`llm-provider-${advice}`, "llm-provider-native-mcp-status", status, "active", new RegExp(pattern));
}
for (const pattern of [/approval to (\w+),/, /, (\w+) or \w+\.$/, / or (\w+)\.$/])
  same("llm-provider-native-mcp-approval", approval, "never", pattern);

// The display of an artifact.
const shipped = { "src/detail.tsx": "export default 1", "src/card.tsx": "export default 1", "src/item.tsx": "export default 1" };
const display = (ui, pkg = {}) => make("artifact",
  { artifact: { accepts: { dashboard: true }, ui: { abiVersion: 1, sdkAbiRange: "^2.26.0", ...ui } } }, shipped, pkg);
const renderer = { entry: "./src/detail.tsx", propsApiVersion: 1 };
const exportsDetail = { exports: { "./src/detail": "./src/detail.tsx" } };
const detail = (fields) => display({ renderers: { detail: { ...renderer, ...fields } } }, exportsDetail);
const slot = (v) => display({ renderers: { [v]: renderer } }, exportsDetail);
const rendererVersion = (v) => detail({ propsApiVersion: Number(v) });
const rendererEntry = (v) => detail({ entry: v });
const subpath = (v) => display({ renderers: { detail: renderer } }, { exports: { [v]: "./src/detail.tsx" } });
const item = { name: "card", entry: "./src/card.tsx", type: "registry:ui", description: "A card." };
const registry = (key) => (v) => display({ registryItems: [{ ...item, [key]: v }] });
const uiAbi = (v) => display({ abiVersion: Number(v), renderers: { detail: renderer } }, exportsDetail);
const uiRange = (v) => display({ sdkAbiRange: v, renderers: { detail: renderer } }, exportsDetail);

row("artifact-ui-shape", "artifact-ui-abi-version", uiAbi, "0", /abiVersion (\d+),/);
row("artifact-ui-shape", "artifact-ui-sdk-abi-range", uiRange, "^1", /sdkAbiRange "([^"]+)"/);
same("artifact-ui-abi-version", uiAbi, "0", /to the number (\d+)\.$/);
same("artifact-ui-sdk-abi-range", uiRange, "^1", /such as (\S+)\.$/);
row("artifact-ui-renderers-empty", "artifact-ui-unknown-slot", slot, "page", /slot such as (\w+) to/);
row("artifact-ui-renderers-empty", "artifact-ui-props-api-version", rendererVersion, "0", /propsApiVersion (\d+)\.$/);
for (const pattern of [/^Use (\w+),/, /, (\w+) or/, / or (\w+) for/]) same("artifact-ui-unknown-slot", slot, "page", pattern);
row("artifact-ui-unknown-slot", "artifact-ui-props-api-version", rendererVersion, "0", /propsApiVersion (\d+)\.$/);
row("artifact-ui-renderer-shape", "artifact-ui-props-api-version", rendererVersion, "0", /propsApiVersion (\d+) and/);
row("artifact-ui-renderer-shape", "artifact-ui-entry-unresolved", rendererEntry, "./src/missing.tsx", /file like (\S+) exported/);
row("artifact-ui-renderer-shape", "artifact-ui-entry-not-exported", subpath, "./detail", /exported as (\S+)\.$/);
same("artifact-ui-entry-uncontained", rendererEntry, "../detail.tsx", /file like (\S+) and/);
same("artifact-ui-entry-unresolved", rendererEntry, "./src/missing.tsx", /file like (\S+) and/);
same("artifact-ui-entry-not-exported", subpath, "./detail", /such as (\S+) for/);
row("artifact-ui-entry-not-exported", "artifact-ui-entry-unresolved", rendererEntry, "./src/missing.tsx", / for (\S+)\.$/);
for (const [advice, judges] of [["registry-items-shape", "registry-item-"], ["registry-item-shape", "registry-item-"]]) {
  row(`artifact-ui-${advice}`, `artifact-ui-${judges}name`, registry("name"), "My Item", /such as (\S+) \(/);
  row(`artifact-ui-${advice}`, `artifact-ui-${judges}entry-unresolved`, registry("entry"), "./src/missing.tsx", /entry like (\S+) for/);
  row(`artifact-ui-${advice}`, `artifact-ui-${judges}type`, registry("type"), "registry:page", /type (\S+) or/);
  row(`artifact-ui-${advice}`, `artifact-ui-${judges}type`, registry("type"), "registry:page", / or (\S+) and/);
}
same("artifact-ui-registry-item-type", registry("type"), "registry:page", /to (\S+) or/);
same("artifact-ui-registry-item-type", registry("type"), "registry:page", / or (\S+)\.$/);
same("artifact-ui-registry-item-entry-uncontained", registry("entry"), "../item.tsx", /such as (\S+)\.$/);

it.each(rows)("row %#: %s, judged by %s", (advice, judges, build, wrong, pattern) => {
  const value = pattern.exec(FIXES[advice])?.[1];
  expect(value, `no literal in: ${FIXES[advice]}`).toBeDefined();
  expect(rules(build(wrong))).toContain(judges);
  // An agent with only an assistant keeps that warning, whatever its config holds (cinatra#7704).
  expect(rules(build(value)).filter((rule) => rule !== "manifest.agent-assistant-without-oas"), value).toEqual([]);
});

it("imports.host-peer-value-import: the advice reaches a package of another kind", () => {
  const rule = "imports.host-peer-value-import";
  const form = /\. Elsewhere, remove runtime imports, .* Use (import type) for types/.exec(FIXES[rule])?.[1];
  expect(form, FIXES[rule]).toBeDefined();
  const built = (load) => rules(make("skill", { kind: "workflow", serverEntry: "./src/index.js" },
    { "src/index.js": `${load} { a } from "@cinatra-ai/sdk-extensions";` }));
  expect(built("import")).toContain(rule);
  expect(built(form)).not.toContain(rule);
});
