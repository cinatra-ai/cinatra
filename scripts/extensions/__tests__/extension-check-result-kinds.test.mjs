import { expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { MIT_TEXT } from "../../../packages/extensions/check/src/license-standard-texts.mjs";
import { FIXES } from "../../../packages/extensions/check/src/result.mjs";

const config = "cinatra/config.json", oas = "cinatra/oas.json";
const assistant = JSON.parse(FIXES["manifest.agent-assistant-config-invalid"].match(/\{.*\}/)[0]);
const access = { formatVersion: 1, access: { scope: { default: "user" } } };
const renderers = [{ id: "a", component: "./s.js" }, { id: "b" }];
const steps = { fieldRenderers: [{ id: "a" }, { id: "b" }] };
const readme = "# Example\n\n" + "A description of the extension. ".repeat(8) + "\n\n## Capabilities\n\n- Read\n- Write";
const code = { "src/index.js": "export default 1" };
const artifact = { accepts: { dashboard: true } };
const dependency = JSON.parse(FIXES["manifest.dependencies-malformed"].match(/\{.*\}/)[0]);

for (const kind of ["agent", "assistant", "connector", "artifact", "skill"]) {
  const agent = kind === "agent" || kind === "assistant";
  // Only a stray definition subjects connectors and artifacts to the agent UI rules.
  const needsStrayOas = kind === "artifact" || kind === "connector";
  const base = kind === "artifact" ? { artifact } : { sdkAbiRange: "^2" };
  const required = { agent: { [oas]: {} }, assistant: { [config]: assistant }, connector: { [config]: access } }[kind];
  function check({ files, pkg, ...fields } = {}) {
    const cinatra = { kind: agent ? "agent" : kind, ...base, ...fields };
    const manifest = { name: "example", license: "MIT", cinatra, ...pkg };
    const contents = { "package.json": manifest, "README.md": readme, ...required, ...files };
    return checkExtensionFiles(Object.entries(contents).filter(([, v]) => v !== undefined).map(([path, v]) =>
      ({ path, bytes: Buffer.from(typeof v === "string" ? v : JSON.stringify(v)) }))).findings;
  }
  // Both variants overlay the same package. Omitted overrides restore the original files and fields.
  function repair(rule, before, after = {}, advice, variant = "") {
    it(`${kind} repairs ${rule}${variant}`, () => {
      expect(check(before).map((row) => row.rule)).toContain(rule);
      expect(check(after)).toEqual([]);
      if (advice) expect(FIXES[rule]).toMatch(advice);
    });
  }

  if (kind !== "artifact") {
    repair("roles.artifact-display-outside-artifact", { artifact: { ui: {} } });
    repair("roles.artifact-claim-outside-artifact", { artifact });
    repair("roles.dashboard-contribution-outside-artifact", { dashboardContribution: {} });
    repair("manifest.sdk-abi-range-missing", { sdkAbiRange: "*" });
  }
  if (kind !== "connector") {
    repair("roles.setup-surface-outside-connector", { uiSurface: "bundled-react" });
    repair("roles.setup-page-file-outside-connector", { files: { "src/setup-page.tsx": "" } });
    repair("roles.setup-page-export-outside-connector", { pkg: { exports: { "./setup-page": "./page.js" } } });
  }
  if (agent) {
    repair("manifest.agent-missing-oas", { files: kind === "agent" ? { [oas]: undefined } : { "agent.json": {} } }, {}, /assistant/);
    const host = "roles.host-run-code-declared-in-agent";
    repair(host, { fieldRenderers: renderers }, steps, /reported fieldRenderers entry.*only the component key/);
    repair(host, { tools: {}, fieldRenderers: {} }, {}, /fieldRenderers is not a list/, " (non-lists)");
    repair(host, { tools: [{}], serverEntry: "./index.js", views: {} }, {}, /tools, serverEntry or views/, " (code)");
    repair("roles.migrations-dir-declared-in-agent", { migrationsDir: "db" });
    repair("manifest.agent-llm-requirements-malformed", { llmRequirements: [] }, { llmRequirements: [{ preferredProvider: "example-ai" }] });
    repair("manifest.agent-oas-invalid-json", { files: { [oas]: "{" } }, { files: { [oas]: {} } });
    repair("manifest.agent-assistant-config-invalid", { files: { [config]: "{" } }, { files: { [config]: kind === "assistant" ? assistant : {} } });
    repair("manifest.agent-assistant-executor-exclusive", { files: { [config]: { ...assistant, ...access } } }, { files: { [config]: assistant } });
  } else {
    repair(kind === "artifact" ? "roles.step-screen-component-in-artifact" : "roles.step-screen-component-declared", { fieldRenderers: renderers });
    if (kind !== "artifact") repair("roles.hitl-declaration-outside-agent", steps);
  }
  if (kind === "skill") repair("roles.screen-file-in-skill-or-workflow", { files: { "screen.tsx": "" } });
  const stray = needsStrayOas ? { [oas]: {} } : {};
  repair("roles.ui-import-in-agent-skill-or-workflow", { files: { ...stray, "ui.js": 'import "react"' } },
    agent ? {} : { files: { "ui.js": needsStrayOas ? 'import "react"' : "" } }, /cinatra\/oas.json/);
  const react = { pkg: { dependencies: { react: "*" } } };
  repair("roles.ui-dependency-in-agent-skill-or-workflow", { ...react, files: stray }, needsStrayOas ? react : {}, /cinatra\/oas.json/);
  const primitive = { "src/components/ui/button.md": "" };
  repair("roles.primitive-copy-in-agent-skill-or-workflow", { files: { ...primitive, ...stray } }, needsStrayOas ? { files: primitive } : {}, /cinatra\/oas.json/);
  repair("roles.program-file-in-agent", { files: { ...code, ...(!agent && { [oas]: {} }) } }, agent ? {} : { files: code }, /cinatra\/oas.json/);
  const flow = (tool) => ({ files: { "cinatra/flow.json": { data: { tool } } } });
  repair("roles.extension-tool-step", flow("extension_tool"), flow("connector_tool"));

  const marked = { files: { [config]: kind === "connector" ? { ...assistant, ...access } : assistant } };
  repair("assistant.chat-manifest-field", { ...marked, views: {}, fieldRenderers: renderers },
    agent ? { ...marked, ...steps } : marked, /agent.*only the component key.*connector.*skill.*artifact.*remove cinatra.fieldRenderers/i);
  repair("assistant.chat-port", { ...marked, requestedHostPorts: ["db", "db"] },
    kind === "artifact" ? marked : { ...marked, requestedHostPorts: [] }, /artifact/i);
  repair("assistant.chat-provider", { files: { ...marked.files, "register.js": 'ctx.registerProvider("chat-user-context")' } },
    agent ? marked : { files: { ...marked.files, "register.js": "" } }, /agent/i);

  repair("manifest.missing", { pkg: { cinatra: undefined } });
  repair("manifest.kind-missing-or-unknown", { kind: "unknown" });
  repair("manifest.kind-retired", { kind: "workflow" });
  if (agent) repair("manifest.file-name-case", { files: { "README.md": undefined, "readme.md": readme } });
  else repair("manifest.file-name-case", { files: { ...code, "cinatra/OAS.json": {} } }, { files: code }, /cinatra\/oas.json/);
  const license = { files: { LICENSE: MIT_TEXT } };
  repair("manifest.license-missing", { pkg: { license: undefined } }, license);
  repair("manifest.license-list", { pkg: { license: ["MIT", "ISC"] } }, { pkg: { license: "MIT OR ISC" } });
  repair("manifest.license-file-missing", { pkg: { license: "SEE LICENSE IN LICENSE" } }, { ...license, pkg: { license: "SEE LICENSE IN LICENSE" } });
  repair("manifest.license-text-not-confirmed", { files: { LICENSE: "unknown" } }, license);
  repair("manifest.license-text-of-another-license", { ...license, pkg: { license: "ISC" } }, license);
  repair("manifest.sdk-abi-range-malformed", { sdkAbiRange: "bad" });
  repair("manifest.dependencies-malformed", { dependencies: [false] }, { dependencies: [dependency] });
  repair("manifest.dependency-kind-retired", { dependencies: [{ ...dependency, kind: "workflow" }] }, { dependencies: [dependency] });
  repair("manifest.requested-host-ports-unknown", { requestedHostPorts: ["bad"] }, kind === "artifact" ? {} : { requestedHostPorts: [] });
  repair("manifest.server-entry-unresolved", { serverEntry: "./missing.js", files: stray },
    agent || kind === "artifact" ? { files: stray } : { serverEntry: "./src/index.js", files: code }, /cinatra\/oas.json/);
  repair("manifest.first-party-dependency", { pkg: { dependencies: { "@cinatra-ai/mcp-client": "*" } } });
  repair("manifest.sdk-copy-in-package", { pkg: { dependencies: { "@cinatra-ai/sdk-ui": "*" } } }, {}, /agents.*skills/i);
  const serverEntry = "./src/index.js", empty = { "src/index.js": "" };
  const peer = { files: { "src/index.js": 'import "@cinatra-ai/sdk-extensions"' } };
  repair("imports.host-peer-value-import", { serverEntry, ...peer },
    agent ? {} : kind === "artifact" ? peer : { serverEntry, files: empty }, /agents.*artifacts/i);
  repair("imports.sharing-panels-in-extension", { files: { "src/index.js": 'import "@cinatra-ai/sdk-ui/connector-sharing-panels"' } },
    agent ? {} : { files: empty }, /agent/);
  const slots = (contextSlots) => ({ files: { [oas]: { metadata: { cinatra: { contextSlots } } } } });
  repair("manifest.context-slots-invalid", slots(true), slots([]));
  const logo = { logo: "logo.svg", files: { "logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>' } };
  for (const [fault, path] of Object.entries({ malformed: "", "not-svg": "a.png", "escapes-package": "../a.svg", unresolved: "missing.svg" }))
    repair("manifest.logo-" + fault, { ...logo, logo: path }, logo);
  repair("manifest.logo-too-large", { ...logo, files: { "logo.svg": " ".repeat(16385) } }, logo);
  repair("manifest.logo-not-shown", { ...logo, files: { "logo.svg": "bad" } }, logo);

  const view = { viewType: "chart", entry: "./src/index.js", propsApiVersion: 1 };
  const views = { abiVersion: 1, entries: [view] };
  const viewCases = {
    shape: false, "extraneous-key": { ...views, extra: 1 }, "abi-version": { ...views, abiVersion: 0 },
    empty: { ...views, entries: [] }, "entry-shape": { ...views, entries: [false] }, "duplicate-viewtype": { ...views, entries: [view, view] },
  };
  for (const [fault, patch] of Object.entries({ "entry-extraneous-key": { extra: 1 }, viewtype: { viewType: "A" },
    "entry-path": { entry: "/" }, "entry-unresolved": { entry: "./missing" }, "props-api-version": { propsApiVersion: 0 } }))
    viewCases[fault] = { ...views, entries: [{ ...view, ...patch }] };
  for (const [fault, bad] of Object.entries(viewCases)) {
    const rule = "manifest.chat-views-" + fault;
    if (kind === "skill") it(rule + " avoids skill screen files", () => expect(FIXES[rule]).not.toMatch(/\.[jt]sx/));
    repair(rule, { views: bad, files: agent ? {} : code }, agent ? {} : { views, files: code }, /agents.*assistants/i);
    if (!agent) repair(rule, { ...marked, views: bad }, marked, /agents.*assistants/i, " (assistant config)");
  }

  const native_mcp = { status: "native", transports: ["http"], approval: "auto_execute" }, models = { allowed: ["a"], default: "a" };
  const capabilities = { native_mcp, media_input: true, function_tools: true };
  const provider = { abiVersion: 2, provider: "demo", skillDeliveryTransport: "hosted_shell", defaultCapable: false, wizardEligible: false, capabilities, models };
  const providerCases = {
    shape: null, "extraneous-key": { extra: 1 }, "abi-version": { abiVersion: 0 }, "flag-type": { wizardEligible: 1 },
    "wizard-subset": { wizardEligible: true }, "skill-delivery-transport": { skillDeliveryTransport: "bad" }, provider: { provider: "" },
    "capabilities-shape": { capabilities: false }, "capabilities-missing": { capabilities: {} },
    "capabilities-extraneous-key": { capabilities: { ...capabilities, extra: 1 } }, "capability-flag": { capabilities: { ...capabilities, media_input: 1 } },
    "models-shape": { models: false }, "models-extraneous-key": { models: { ...models, extra: 1 } },
    "models-allowed": { models: { ...models, allowed: [] } }, "models-default": { models: { ...models, default: "" } },
    "models-default-not-allowed": { models: { ...models, default: "b" } },
  };
  for (const [fault, bad] of Object.entries({ shape: false, "extraneous-key": { ...native_mcp, extra: 1 }, status: {},
    transports: { ...native_mcp, transports: [] }, approval: { ...native_mcp, approval: "bad" } }))
    providerCases["native-mcp-" + fault] = { capabilities: { ...capabilities, native_mcp: bad } };
  for (const [fault, patch] of Object.entries(providerCases))
    repair("manifest.llm-provider-" + fault, { llmProvider: patch && { ...provider, ...patch } },
      kind === "artifact" ? {} : { llmProvider: provider }, /remove cinatra.llmProvider from artifacts/i);

  if (kind === "connector") {
    repair("manifest.config-schema-invalid", { uiSurface: "schema-config", configSchema: {} }, {}, /remove both cinatra.configSchema and cinatra.uiSurface/i);
    repair("manifest.connector-missing-access-config", { files: { [config]: undefined } });
    repair("manifest.connector-access-config-invalid-json", { files: { [config]: "{" } });
    repair("manifest.connector-access-config-format-version", { files: { [config]: { ...access, formatVersion: 0 } } });
    repair("manifest.connector-access-config-scope-xor", { files: { [config]: { ...access, access: { scope: {} } } } });
    repair("manifest.connector-connection-fields", { settingsOwner: [] });
    repair("manifest.connector-settings-owner-advisory", { uiSurface: "bundled-react" }, { uiSurface: "bundled-react", settingsOwner: "person" });
    repair("manifest.webhooks-shape", { webhooks: {} }, { webhooks: { hooks: [{ id: "post", handler: "./src/post", factory: "post" }] } });
    const files = { "skills/read/SKILL.md": "Read" };
    repair("connector.undeclared-skill", { capabilities: ["read"], files }, { capabilities: { tool: "read" }, files }, /object/);
  }
  if (kind === "artifact") {
    repair("manifest.artifact-extraneous-keys", { bad: true });
    repair("manifest.artifact-sdk-abi-range-present", { sdkAbiRange: "^2" });
    repair("manifest.artifact-descriptor-invalid", { artifact: {} });
  }
  if (kind === "agent") {
    repair("flow.environment-placeholder", { files: { [oas]: { input: "{{NAME}}" } } }, { files: { [oas]: { input: "{{name}}" } } }, /{{NAME}}/);
    repair("flow.catch-node-or-reserved-name", { files: { [oas]: { component_type: "CatchExceptionNode" } } },
      { files: { [oas]: { metadata: { cinatra: { optional: { tolerates: ["could_not_run"], defaults: {} } } } } } }, /metadata.cinatra.optional on the step/);
  }
}

it("also directs agents and assistants to omit unpublished views", () => {
  expect(FIXES["manifest.chat-views-entry-out-of-scope"]).toMatch(/agents.*assistants/i);
});
