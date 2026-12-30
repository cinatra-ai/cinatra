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

// Bind the verb and its object together. Captures supply the concrete parts
// of the repair. For omissions the fixture supplies the reported item.
function instruction(pattern, build = () => ({})) {
  return text => {
    const match = pattern.exec(text);
    expect(match, text).not.toBeNull();
    return build(...match.slice(1));
  };
}

function without(object, ...keys) {
  const copy = { ...object };
  for (const key of keys) delete copy[key];
  return copy;
}

const repairs = new Map();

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
  function repair(rule, before, bind, variant = "") {
    if (typeof bind !== "function") throw new Error("Missing advice binding for " + rule);
    const verify = text => {
      const after = bind(text);
      expect(after).toBeTypeOf("object");
      expect(check(after)).toEqual([]);
    };
    it(`${kind} repairs ${rule}${variant}`, () => {
      expect(check(before).map(row => row.rule)).toContain(rule);
      verify(FIXES[rule]);
    });
    if (!variant) repairs.set(kind + " " + rule, verify);
  }

  if (kind !== "artifact") {
    repair("roles.artifact-display-outside-artifact", { artifact: { ui: {} } }, instruction(/^Remove cinatra\.artifact from this package and declare the display in an artifact extension\.$/));
    repair("roles.artifact-claim-outside-artifact", { artifact }, instruction(/^Move the cinatra\.artifact type claim to an artifact extension\.$/));
    repair("roles.dashboard-contribution-outside-artifact", { dashboardContribution: {} }, instruction(/^Move cinatra\.dashboardContribution to an artifact extension\.$/));
    repair("manifest.sdk-abi-range-missing", { sdkAbiRange: "*" },
      instruction(/^Declare the SDK major version the package supports in cinatra\.(sdkAbiRange), for example (\S+)\.$/, (key, value) => ({ [key]: value })));
  }
  if (kind !== "connector") {
    repair("roles.setup-surface-outside-connector", { uiSurface: "bundled-react" }, instruction(/^Remove cinatra\.uiSurface from this package\.$/));
    repair("roles.setup-page-file-outside-connector", { files: { "src/setup-page.tsx": "" } }, instruction(/^Move the setup page path out of this package and into a connector\.$/));
    const exports = { "./setup-page": "./page.js" };
    repair("roles.setup-page-export-outside-connector", { pkg: { exports } },
      instruction(/^List explicit subpaths in (exports) without patterns or folder mappings\. Omit (\.\/setup-page), (\.\/settings-page) and (\.\/skills-settings-page)\.$/,
        (key, ...paths) => ({ pkg: { [key]: without(exports, ...paths) } })));
  }
  const stripComponent = (field, key) => ({ [field]: renderers.map(entry => without(entry, key)) });
  if (agent) {
    if (kind === "agent") repair("manifest.agent-missing-oas", { files: { [oas]: undefined } },
      instruction(/\. With no definition at all, ship valid JSON at (cinatra\/oas\.json) or declare an assistant in cinatra\/config\.json\.$/, path => ({ files: { [oas]: undefined, [path]: {} } })));
    for (const old of ["agent.json", "cinatra/agent.json"]) {
      const definition = { name: "kept" };
      repair("manifest.agent-missing-oas", { files: { [oas]: undefined, [old]: definition } },
        instruction(/^Move an old definition in (cinatra\/agent\.json) or (agent\.json) to (cinatra\/oas\.json); do not only delete it\./,
          (nested, root, path) => ({ files: { [oas]: undefined, [old === root ? root : nested]: undefined, [path]: definition } })), " (" + old + ")");
    }
    const host = "roles.host-run-code-declared-in-agent";
    repair(host, { fieldRenderers: renderers }, instruction(/\. In a reported (fieldRenderers) entry, remove only the (component) key\./, stripComponent));
    repair(host, { tools: {}, fieldRenderers: {} }, instruction(/^Remove the reported tools, serverEntry or views declaration\..*\. If fieldRenderers is not a list, remove the malformed declaration\.$/), " (non-lists)");
    repair(host, { tools: [{}], serverEntry: "./index.js", views: {} }, instruction(/^Remove the reported tools, serverEntry or views declaration\./), " (code)");
    repair("roles.migrations-dir-declared-in-agent", { migrationsDir: "db" }, instruction(/^Remove cinatra\.migrationsDir from the agent\.$/));
    repair("manifest.agent-llm-requirements-malformed", { llmRequirements: [] },
      instruction(/^List one or more objects in cinatra\.(llmRequirements) with only (preferredProvider) \(a lowercase id like ([^)]+)\), capabilityRequired from the listed options, or both\.$/,
        (field, key, value) => ({ [field]: [{ [key]: value }] })));
    repair("manifest.agent-oas-invalid-json", { files: { [oas]: "{" } },
      instruction(/^Write (cinatra\/oas\.json) as a valid JSON file\.$/, path => ({ files: { [path]: {} } })));
    repair("manifest.agent-assistant-config-invalid", { files: { [config]: "{" } },
      instruction(/^Repair the JSON in (cinatra\/config\.json)\. For an assistant adapt (\{.*\})\.$/,
        (path, json) => ({ files: { [path]: kind === "assistant" ? JSON.parse(json) : {} } })));
    const mixed = { ...assistant, ...access };
    repair("manifest.agent-assistant-executor-exclusive", { files: { [config]: mixed } },
      instruction(/^Remove the (access) block from the assistant’s (cinatra\/config\.json)\.$/, (key, path) => ({ files: { [path]: without(mixed, key) } })));
  } else {
    repair(kind === "artifact" ? "roles.step-screen-component-in-artifact" : "roles.step-screen-component-declared", { fieldRenderers: renderers },
      instruction(/^Remove cinatra\.fieldRenderers from this package\. The step belongs to an agent\.$/));
    if (kind !== "artifact") repair("roles.hitl-declaration-outside-agent", steps, instruction(/^Remove cinatra\.fieldRenderers from this package\. Declare the step in an agent without a screen component\.$/));
  }
  if (kind === "skill") repair("roles.screen-file-in-skill-or-workflow", { files: { "screen.tsx": "" } }, instruction(/^Remove the reported screen file from the skill or workflow\.$/));
  const stray = needsStrayOas ? { [oas]: {} } : {};
  const uiRepair = (original, normal) => needsStrayOas
    ? instruction(/^In a connector or artifact, remove the stray (cinatra\/oas\.json)\./, path => ({ ...original, files: without(original.files, path) }))
    : normal;
  const ui = { files: { ...stray, "ui.js": 'import "react"' } };
  repair("roles.ui-import-in-agent-skill-or-workflow", ui, uiRepair(ui, agent
    ? instruction(/\. Otherwise leave the program file out of an agent\./)
    : instruction(/\. In a skill or workflow, remove imports and re-exports of the named UI package\.$/, () => ({ files: { "ui.js": "" } }))));
  const react = { pkg: { dependencies: { react: "*" } }, files: stray };
  repair("roles.ui-dependency-in-agent-skill-or-workflow", react, uiRepair(react, instruction(/\. Otherwise use dependency objects and bundle name lists that omit UI packages and their aliases\.$/)));
  const primitive = { files: { "src/components/ui/button.md": "", ...stray } };
  repair("roles.primitive-copy-in-agent-skill-or-workflow", primitive, uiRepair(primitive, instruction(/\. Otherwise remove the copied design primitive from the package\.$/)));
  const program = { ...code, ...(!agent && { [oas]: {} }) };
  repair("roles.program-file-in-agent", { files: program }, agent ? instruction(/\. Otherwise leave the reported file out of the package\.$/)
    : instruction(/^If the package is not an agent, remove (cinatra\/oas\.json)\./, path => ({ files: without(program, path) })));
  const flow = tool => ({ files: { "cinatra/flow.json": { data: { tool } } } });
  repair("roles.extension-tool-step", flow("extension_tool"),
    instruction(/^Use valid JSON for the flow and step data, give tools plain names and replace extension_tool calls with host steps or connector tools\.$/, () => flow("connector_tool")));

  const marked = { files: { [config]: kind === "connector" ? { ...assistant, ...access } : assistant } };
  repair("assistant.chat-manifest-field", { ...marked, views: {}, fieldRenderers: renderers }, agent
    ? instruction(/^Remove cinatra\.views\. In an agent, remove only the (component) key from each reported (fieldRenderers) entry\./,
      (key, field) => ({ ...marked, ...stripComponent(field, key) }))
    : instruction(/^Remove cinatra\.views\..*\. In a connector, skill or artifact, remove cinatra\.fieldRenderers\.$/, () => marked));
  repair("assistant.chat-port", { ...marked, requestedHostPorts: ["db", "db"] }, kind === "artifact"
    ? instruction(/^Remove cinatra\.requestedHostPorts from artifacts\./, () => marked)
    : instruction(/\. Elsewhere remove every occurrence of the named port from cinatra\.(requestedHostPorts)\.$/, key => ({ ...marked, [key]: [] })));
  repair("assistant.chat-provider", { files: { ...marked.files, "register.js": 'ctx.registerProvider("chat-user-context")' } }, agent
    ? instruction(/^In an agent, leave the reported program file out of the package\./, () => marked)
    : instruction(/\. Elsewhere remove every registration of the named capability from the reported file\.$/, () => ({ files: { ...marked.files, "register.js": "" } })));

  repair("manifest.missing", { pkg: { cinatra: undefined } },
    instruction(/^Add a (cinatra) object to (package\.json) with the appropriate (kind) and its required settings\.$/,
      (block, path, key) => ({ files: { [path]: { name: "example", license: "MIT", [block]: { [key]: agent ? "agent" : kind, ...base } } } })));
  const setKind = instruction(/^Set cinatra\.(kind) to (agent), (connector), (artifact) or (skill) and include the files and settings required for that kind\.$/,
    (key, ...choices) => ({ [key]: choices.find(value => value === (agent ? "agent" : kind)) }));
  repair("manifest.kind-missing-or-unknown", { kind: "unknown" }, setKind);
  repair("manifest.kind-retired", { kind: "workflow" }, setKind);
  if (agent) repair("manifest.file-name-case", { files: { "README.md": undefined, "readme.md": readme } }, instruction(/^Rename a permitted file or folder to match the exact path shown, including capitals\./));
  else repair("manifest.file-name-case", { files: { ...code, "cinatra/OAS.json": {} } },
    instruction(/\. Omit forbidden files and remove a misnamed (cinatra\/oas\.json) if the package is not an agent\.$/,
      path => ({ files: Object.fromEntries(Object.entries({ ...code, "cinatra/OAS.json": {} }).filter(([file]) => file.toLowerCase() !== path)) })));
  const license = { files: { LICENSE: MIT_TEXT } };
  repair("manifest.license-missing", { pkg: { license: undefined } },
    instruction(/^Set (license) in package\.json to the package’s license and include its matching text in (LICENSE)\.$/, (key, file) => ({ pkg: { [key]: "MIT" }, files: { [file]: MIT_TEXT } })));
  repair("manifest.license-list", { pkg: { license: ["MIT", "ISC"] } },
    instruction(/^Write the licenses as one expression in package\.json, such as (MIT OR ISC)\.$/, value => ({ pkg: { license: value } })));
  repair("manifest.license-file-missing", { pkg: { license: "SEE LICENSE IN LICENSE" } },
    instruction(/^Include a nonblank (LICENSE) file at the package root and point any (SEE LICENSE IN) reference to it\.$/,
      (file, prefix) => ({ files: { [file]: MIT_TEXT }, pkg: { license: prefix + " " + file } })));
  repair("manifest.license-text-not-confirmed", { files: { LICENSE: "unknown" } },
    instruction(/^Put the unchanged standard text of the declared license in a top-level (LICENSE) file\.$/, file => ({ files: { [file]: MIT_TEXT } })));
  repair("manifest.license-text-of-another-license", { ...license, pkg: { license: "ISC" } },
    instruction(/^Make the (license) name in package\.json and the standard text in (LICENSE) agree\.$/, (key, file) => ({ pkg: { [key]: "MIT" }, files: { [file]: MIT_TEXT } })));
  repair("manifest.sdk-abi-range-malformed", { sdkAbiRange: "bad" }, kind === "artifact"
    ? instruction(/^Remove cinatra\.sdkAbiRange from artifacts\./)
    : instruction(/^Remove cinatra\.(sdkAbiRange) from artifacts\. For other kinds use a supported range such as (\S+)\.$/, (key, range) => ({ [key]: range })));
  repair("manifest.dependencies-malformed", { dependencies: [false] },
    instruction(/^List each dependency once in cinatra\.(dependencies) and exclude this package\. Use entries like (\{.*\})\.$/, (key, json) => ({ [key]: [JSON.parse(json)] })));
  const retired = { ...dependency, kind: "workflow" };
  repair("manifest.dependency-kind-retired", { dependencies: [retired] },
    instruction(/^Remove the optional retired (kind) from the dependency or replace it with its current kind\.$/, key => ({ dependencies: [without(retired, key)] })));
  repair("manifest.requested-host-ports-unknown", { requestedHostPorts: ["bad"] }, kind === "artifact"
    ? instruction(/^Remove cinatra\.requestedHostPorts from artifacts\./)
    : instruction(/^Remove cinatra\.(requestedHostPorts) from artifacts\. Elsewhere list only ports allowed for the package, using (\[\]) for none\.$/,
      (field, list) => ({ [field]: JSON.parse(list) })));
  repair("manifest.server-entry-unresolved", { serverEntry: "./missing.js", files: stray }, agent || kind === "artifact"
    ? instruction(/^Remove cinatra\.serverEntry from agents and artifacts\./, () => ({ files: stray }))
    : instruction(/\. In a connector or skill, remove any stray (cinatra\/oas\.json) and point (serverEntry) and any matching export directly to a shipped code file such as (\.\/src\/index\.js)\.$/,
      (path, key, entry) => ({ [key]: entry, files: without({ ...stray, ...code }, path) })));
  const deps = { dependencies: { "@cinatra-ai/mcp-client": "*" } };
  repair("manifest.first-party-dependency", { pkg: deps },
    instruction(/^Remove the package from (dependencies), (peerDependencies) and (optionalDependencies)\./, (...keys) => ({ pkg: without(deps, ...keys) })));
  const sdk = { dependencies: { "@cinatra-ai/sdk-ui": "*" } };
  if (kind === "artifact") {
    const item = { name: "card", entry: "./src/item.tsx", type: "registry:ui", description: "A card." };
    const withItems = (registryItems) => ({ artifact: { ...artifact, ui: { abiVersion: 1, sdkAbiRange: "^2.26.0", registryItems } }, files: { "src/item.tsx": "export default 1" } });
    const repaired = (name, entry, type) => withItems([{ ...item, name, entry, type }]);
    repair("manifest.artifact-ui-registry-items-shape", withItems("none"), instruction(
      /^List at least one item with a unique name such as (\S+) \(lowercase letters or digits, joined by single hyphens\), an entry like (\S+) for a shipped file, type (registry:ui) or registry:lib and a description\.$/, repaired));
    repair("manifest.artifact-ui-registry-item-shape", withItems(["none"]), instruction(
      /^Give the item a unique name such as (\S+) \(lowercase letters or digits, joined by single hyphens\), an entry like (\S+) for a shipped file, type (registry:ui) or registry:lib and a description\.$/, repaired));
  }
  repair("manifest.sdk-copy-in-package", { pkg: sdk },
    instruction(/^Remove the host package from (dependencies) and exclude bundled copies\. Use a peer declaration only for permitted SDK packages\. Agents, skills, workflows and any package with a cinatra\/oas\.json must omit UI dependencies even as peers\.$/,
      key => ({ pkg: without(sdk, key) })));
  const serverEntry = "./src/index.js", empty = { "src/index.js": "" };
  const peer = { files: { "src/index.js": 'import "@cinatra-ai/sdk-extensions"' } };
  repair("imports.host-peer-value-import", { serverEntry, ...peer }, agent || kind === "artifact"
    ? instruction(/^Remove cinatra\.serverEntry from agents and artifacts and omit program files from agents\./, () => agent ? {} : peer)
    : instruction(/\. In connectors and skills, remove runtime imports, re-exports and require calls for this package\./, () => ({ serverEntry, files: empty })));
  repair("imports.sharing-panels-in-extension", { files: { "src/index.js": 'import "@cinatra-ai/sdk-ui/connector-sharing-panels"' } }, agent
    ? instruction(/^In an agent, omit the program file\./)
    : instruction(/\. Elsewhere remove all imports, re-exports and require calls for the sharing panels\./, () => ({ files: empty })));
  const slots = (value, key = "contextSlots") => ({ files: { [oas]: { metadata: { cinatra: { [key]: value } } } } });
  repair("manifest.context-slots-invalid", slots(true), instruction(/^Use a (contextSlots) list and correct the reported slot or remove it from the list\.$/, key => slots([], key)));
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>';
  const logo = { logo: "logo.svg", files: { "logo.svg": svg } };
  const logoActions = {
    malformed: /^Set cinatra\.(logo) to a nonblank relative path to an SVG file\.$/,
    "not-svg": /^Export the logo as SVG and point cinatra\.(logo) to the (\.svg) file\.$/,
    "escapes-package": /^Place the logo inside the package and point cinatra\.(logo) directly to it\.$/,
    unresolved: /^Ship a readable SVG file at the exact path in cinatra\.(logo)\.$/,
  };
  for (const [fault, path] of Object.entries({ malformed: "", "not-svg": "a.png", "escapes-package": "../a.svg", unresolved: "missing.svg" }))
    repair("manifest.logo-" + fault, { ...logo, logo: path }, instruction(logoActions[fault], (key, suffix = ".svg") =>
      fault === "unresolved" ? { [key]: path, files: { [path]: svg } } : { [key]: "logo" + suffix, files: logo.files }));
  repair("manifest.logo-too-large", { ...logo, files: { "logo.svg": " ".repeat(16385) } },
    instruction(/^Shrink the SVG logo to at most (16) KiB\.$/, limit => ({ ...logo, files: { "logo.svg": svg.padEnd(Number(limit) * 1024) } })));
  repair("manifest.logo-not-shown", { ...logo, files: { "logo.svg": "bad" } },
    instruction(/^Export a valid SVG using only supported shapes, gradients and attributes without external references\.$/, () => logo));

  const view = { viewType: "chart", entry: "./src/index.js", propsApiVersion: 1 };
  const views = { abiVersion: 1, entries: [view] };
  const viewCases = {
    shape: false, "extraneous-key": { ...views, extra: 1 }, "abi-version": { ...views, abiVersion: 0 },
    empty: { ...views, entries: [] }, "entry-shape": { ...views, entries: [false] }, "duplicate-viewtype": { ...views, entries: [view, view] },
  };
  for (const [fault, patch] of Object.entries({ "entry-extraneous-key": { extra: 1 }, viewtype: { viewType: "A" },
    "entry-path": { entry: "/" }, "entry-unresolved": { entry: "./missing" }, "props-api-version": { propsApiVersion: 0 } }))
    viewCases[fault] = { ...views, entries: [{ ...view, ...patch }] };
  const removeViews = instruction(/^Remove cinatra\.views from agents and assistants\./, () => agent ? {} : marked);
  const updateView = patch => ({ views: { ...views, entries: [{ ...view, ...patch }] }, files: code });
  const viewActions = {
    shape: instruction(/\. Elsewhere use an object with (abiVersion) (\d+) and a nonempty (entries) list of views\.$/,
      (abi, n, list) => ({ views: { [abi]: Number(n), [list]: [view] }, files: code })),
    "extraneous-key": instruction(/\. Elsewhere keep only (abiVersion) and (entries) in cinatra\.(views)\.$/,
      (abi, list, key) => ({ [key]: { [abi]: 1, [list]: [view] }, files: code })),
    "abi-version": instruction(/\. Elsewhere set cinatra\.(views)\.(abiVersion) to the number (\d+)\.$/,
      (key, abi, n) => ({ [key]: { ...views, [abi]: Number(n) }, files: code })),
    empty: instruction(/\. Elsewhere list at least one view with a unique (viewType), a shipped (entry) and (propsApiVersion) (\d+)\.$/,
      (type, entry, api, n) => updateView({ [type]: "chart", [entry]: serverEntry, [api]: Number(n) })),
    "entry-shape": instruction(/\. Elsewhere use an object with a unique (viewType) like (chart), an (entry) like (\.\/src\/chart\.js) for a shipped file and (propsApiVersion) (\d+)\.$/,
      (type, value, entry, path, api, n) => ({ views: { ...views, entries: [{ [type]: value, [entry]: path, [api]: Number(n) }] }, files: { [path.slice(2)]: "" } })),
    "entry-extraneous-key": instruction(/\. Elsewhere keep only (viewType), (entry) and (propsApiVersion) on the view\.$/,
      (...keys) => ({ views: { ...views, entries: [Object.fromEntries(keys.map(key => [key, view[key]]))] }, files: code })),
    "entry-path": instruction(/\. Elsewhere point the view (entry) directly to a shipped file such as (\.\/src\/chart\.js)\.$/,
      (key, path) => ({ ...updateView({ [key]: path }), files: { [path.slice(2)]: "" } })),
    "entry-unresolved": instruction(/\. Elsewhere point the view (entry) to an existing file in the package\.$/, key => updateView({ [key]: serverEntry })),
    "props-api-version": instruction(/\. Elsewhere set the view’s (propsApiVersion) to a positive integer\.$/, key => updateView({ [key]: 1 })),
    viewtype: instruction(/\. Elsewhere use a unique (viewType) made of lowercase letters or digits with single underscores between groups\.$/, key => updateView({ [key]: "chart" })),
  };
  viewActions["duplicate-viewtype"] = viewActions.viewtype;
  for (const [fault, bad] of Object.entries(viewCases)) {
    const rule = "manifest.chat-views-" + fault;
    if (kind === "skill") it(rule + " avoids skill screen files", () => expect(FIXES[rule]).not.toMatch(/\.[jt]sx/));
    repair(rule, { views: bad, files: agent ? {} : code }, agent ? removeViews : viewActions[fault]);
    if (!agent) repair(rule, { ...marked, views: bad }, removeViews, " (assistant config)");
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
  const update = patch => ({ llmProvider: { ...provider, ...patch } });
  const caps = patch => update({ capabilities: { ...capabilities, ...patch } });
  const native = patch => caps({ native_mcp: { ...native_mcp, ...patch } });
  const flags = (wizard, value, capable) => update({ [wizard]: JSON.parse(value), [capable]: false });
  const capabilityFields = (media, tools, mcp, status, value) => update({ capabilities: { [media]: true, [tools]: true, [mcp]: { [status]: value } } });
  const providerActions = {
    shape: instruction(/\. Elsewhere omit an unused cinatra\.(llmProvider) or use an object with (abiVersion) (\d+), (provider), (capabilities), (models) and boolean (defaultCapable) and (wizardEligible) flags\.$/,
      (field, abi, n, ...keys) => ({ [field]: { [abi]: Number(n), ...Object.fromEntries(keys.map(key => [key, provider[key]])) } })),
    "extraneous-key": instruction(/\. Elsewhere remove the listed unexpected keys from cinatra\.(llmProvider)\.$/, key => ({ [key]: provider })),
    "abi-version": instruction(/\. Elsewhere set cinatra\.(llmProvider)\.(abiVersion) to the number (\d+)\.$/, (key, abi, n) => ({ [key]: { ...provider, [abi]: Number(n) } })),
    "flag-type": instruction(/\. Elsewhere use booleans for both flags and set (wizardEligible) to (false) unless (defaultCapable) is true\.$/, flags),
    "wizard-subset": instruction(/\. Elsewhere set (wizardEligible) to (false) unless (defaultCapable) is true\.$/, flags),
    "skill-delivery-transport": instruction(/\. Elsewhere choose (\w+), system_prompt_inline or provider_container for (skillDeliveryTransport)\.$/, (value, key) => update({ [key]: value })),
    provider: instruction(/\. Elsewhere use 1–64 characters in total for (provider), with lowercase letters or digits in groups separated by single hyphens\.$/, key => update({ [key]: "demo" })),
    "capabilities-shape": instruction(/\. Elsewhere set capabilities to an object with boolean (media_input) and (function_tools) flags and a (native_mcp) object with (status) (\w+), unsupported or dormant\.$/, capabilityFields),
    "capabilities-missing": instruction(/\. Elsewhere supply the missing boolean (media_input) or (function_tools) flags and any missing (native_mcp) object with (status) (\w+), unsupported or dormant\.$/, capabilityFields),
    "capabilities-extraneous-key": instruction(/\. Elsewhere remove the unexpected keys from the provider’s (capabilities) object\.$/, key => update({ [key]: capabilities })),
    "capability-flag": instruction(/\. Elsewhere set (media_input) and (function_tools) to boolean values\.$/, (media, tools) => caps({ [media]: true, [tools]: true })),
    "native-mcp-shape": instruction(/\. Elsewhere give (native_mcp) an object with (status) set to (\w+), unsupported or dormant\.$/, (key, status, value) => caps({ [key]: { [status]: value } })),
    "native-mcp-extraneous-key": instruction(/\. Elsewhere keep only (status) and optional (transports) and (approval) in (native_mcp)\.$/,
      (status, transports, approval, key) => caps({ [key]: { [status]: "native", [transports]: ["http"], [approval]: "auto_execute" } })),
    "native-mcp-status": instruction(/\. Elsewhere set (native_mcp)\.(status) to (\w+), unsupported or dormant\.$/, (key, status, value) => caps({ [key]: { [status]: value } })),
    "native-mcp-transports": instruction(/\. Elsewhere list at least one transport in (native_mcp)\.(transports) and use nonempty strings throughout\.$/, (key, field) => caps({ [key]: { ...native_mcp, [field]: ["http"] } })),
    "native-mcp-approval": instruction(/\. Elsewhere set native_mcp\.(approval) to (\w+), approval_required or unsupported\.$/, (key, value) => native({ [key]: value })),
    "models-shape": instruction(/\. Elsewhere use a (models) object with a nonempty (allowed) list of nonempty model ids and a (default) from that list\.$/, (key, list, field) => update({ [key]: { [list]: ["a"], [field]: "a" } })),
    "models-extraneous-key": instruction(/\. Elsewhere keep only (default) and (allowed) in (models)\.$/, (field, list, key) => update({ [key]: { [list]: ["a"], [field]: "a" } })),
    "models-allowed": instruction(/\. Elsewhere list nonempty model id strings in (models)\.(allowed) and include the (default) model\.$/, (key, list, field) => update({ [key]: { ...models, [list]: [models[field]] } })),
    "models-default": instruction(/\. Elsewhere choose a nonempty model id string from models\.(allowed) for (models)\.(default)\.$/, (list, key, field) => update({ [key]: { ...models, [field]: models[list][0] } })),
    "models-default-not-allowed": instruction(/\. Elsewhere choose a (default) model from (models)\.(allowed)\.$/, (field, key, list) => update({ [key]: { ...models, [field]: models[list][0] } })),
  };
  for (const [fault, patch] of Object.entries(providerCases))
    repair("manifest.llm-provider-" + fault, { llmProvider: patch && { ...provider, ...patch } },
      kind === "artifact" ? instruction(/^Remove cinatra\.llmProvider from artifacts\./) : providerActions[fault]);

  if (kind === "connector") {
    repair("manifest.config-schema-invalid", { uiSurface: "schema-config", configSchema: {} },
      instruction(/^Correct the setting named in the message\. A minimal valid schema is (\{.*\})\. If no settings form is needed, remove both cinatra\.(configSchema) and cinatra\.(uiSurface)\.$/,
        (json, schema, surface) => ({ [schema]: JSON.parse(json), [surface]: "schema-config", settingsOwner: "person" })));
    const scope = (path, version, n, block, field, key) => ({ files: { [path]: { [version]: Number(n), [block]: { [field]: { [key]: "user" } } } } });
    repair("manifest.connector-missing-access-config", { files: { [config]: undefined } },
      instruction(/^Ship (cinatra\/config\.json) with (formatVersion) (\d+) and exactly one of (access)\.(scope)\.(default) or access\.scope\.only\.$/, scope));
    repair("manifest.connector-access-config-invalid-json", { files: { [config]: "{" } },
      instruction(/^Write (cinatra\/config\.json) as a JSON object with (formatVersion) (\d+) and exactly one of (access)\.(scope)\.(default) or access\.scope\.only\.$/, scope));
    repair("manifest.connector-access-config-format-version", { files: { [config]: { ...access, formatVersion: 0 } } },
      instruction(/^Set (formatVersion) to the number (\d+) in (cinatra\/config\.json)\.$/, (key, n, path) => ({ files: { [path]: { ...access, [key]: Number(n) } } })));
    repair("manifest.connector-access-config-scope-xor", { files: { [config]: { ...access, access: { scope: {} } } } },
      instruction(/^Give (access)\.(scope) exactly one of (default) or only\.$/, (block, field, key) => scope(config, "formatVersion", 1, block, field, key)));
    repair("manifest.connector-connection-fields", { settingsOwner: [], uiSurface: "bundled-react" },
      instruction(/\. For setup pages keep a valid (settingsOwner) such as (\w+)\.$/, (key, value) => ({ uiSurface: "bundled-react", [key]: value })));
    repair("manifest.connector-settings-owner-advisory", { uiSurface: "bundled-react" },
      instruction(/^Declare who owns the settings in cinatra\.(settingsOwner), for example (\w+)\.$/, (key, value) => ({ uiSurface: "bundled-react", [key]: value })));
    repair("manifest.webhooks-shape", { webhooks: {} },
      instruction(/^List one or more objects in cinatra\.(webhooks)\.(hooks) with distinct kebab-case (id)s, (handler) paths like (\.\/src\/post) and (factory) identifiers\.$/,
        (field, hooks, id, handler, path, factory) => ({ [field]: { [hooks]: [{ [id]: "post", [handler]: path, [factory]: "post" }] } })));
    const files = { "skills/read/SKILL.md": "Read" };
    repair("connector.undeclared-skill", { capabilities: ["read"], files },
      instruction(/^Put the skill at (skills\/<name>\/SKILL\.md) and include <name> as a value in the cinatra\.(capabilities) object\.$/,
        (path, key) => ({ files: { [path.replace("<name>", "read")]: "Read" }, [key]: { tool: "read" } })));
  }
  if (kind === "artifact") {
    repair("manifest.artifact-extraneous-keys", { bad: true }, instruction(/^Remove the listed keys from the artifact’s cinatra object\.$/));
    repair("manifest.artifact-sdk-abi-range-present", { sdkAbiRange: "^2" }, instruction(/^Remove sdkAbiRange from the top level of the artifact’s cinatra object\.$/));
    repair("manifest.artifact-descriptor-invalid", { artifact: {} },
      instruction(/^Set cinatra\.(artifact)\.(accepts) to match the content, such as (\{.*\}) or (\{.*\})\. Remove unknown keys and repair or omit invalid optional sections such as objectTypes\.$/,
        (field, key, file, dashboard) => ({ [field]: { [key]: { ...JSON.parse(file), ...JSON.parse(dashboard) } } })));
  }
  if (kind === "agent") {
    repair("flow.environment-placeholder", { files: { [oas]: { input: "{{NAME}}" } } },
      instruction(/^Keep only \{\{CINATRA_BASE_URL\}\} as an environment placeholder\. Pass other values as flow inputs such as (\{\{\w+\}\})\. An input written in all capitals as \{\{NAME\}\} still counts as an environment placeholder\.$/,
        input => ({ files: { [oas]: { input } } })));
    repair("flow.catch-node-or-reserved-name", { files: { [oas]: { component_type: "CatchExceptionNode" } } },
      instruction(/^Remove runtime catch nodes\. To allow a step to fail, declare (metadata)\.(cinatra)\.(optional) on the step\. Rename ids and component keys that start with cinatra_optional_\.$/,
        (metadata, block, optional) => ({ files: { [oas]: { [metadata]: { [block]: { [optional]: { tolerates: ["could_not_run"], defaults: {} } } } } } })));
  }
}

it("also directs agents and assistants to omit unpublished views", () => {
  expect(FIXES["manifest.chat-views-entry-out-of-scope"]).toMatch(/^Remove cinatra\.views from agents and assistants\./);
});

it.each([
  ["skill", "manifest.sdk-abi-range-missing", "^2", "*"],
  ["assistant", "roles.setup-surface-outside-connector", "Remove", "Keep"],
  ["connector", "roles.dashboard-contribution-outside-artifact", "dashboardContribution", "views"],
  ["agent", "manifest.agent-missing-oas", "ship valid JSON at cinatra/oas.json", "ship valid JSON at cinatra/agent.json"],
  ["assistant", "manifest.agent-llm-requirements-malformed", "example-ai", "INVALID"],
  ["connector", "manifest.connector-access-config-format-version", "number 1", "number 9"],
  ["connector", "manifest.connector-settings-owner-advisory", "person", "nobody"],
  ["artifact", "manifest.artifact-descriptor-invalid", '"dashboard"', '"unknown"'],
  ["agent", "assistant.chat-manifest-field", "remove only the component", "keep only the component"],
  ["skill", "manifest.chat-views-entry-path", "./src/chart.js", "./missing.js"],
  ["connector", "manifest.llm-provider-native-mcp-approval", "auto_execute", "never"],
  ["agent", "flow.environment-placeholder", "{{name}}", "{{OTHER}}"],
  ["artifact", "manifest.license-file-missing", "nonblank LICENSE", "nonblank NOTICE"],
  ["skill", "manifest.dependencies-malformed", '"runtime"', '"unknown"'],
])("%s rejects misleading advice for %s", (kind, rule, from, to) => {
  const verify = repairs.get(kind + " " + rule);
  expect(verify).toBeTypeOf("function");
  const wrong = FIXES[rule].replace(from, to);
  expect(wrong).not.toBe(FIXES[rule]);
  expect(() => verify(wrong)).toThrow();
});
