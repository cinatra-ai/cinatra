import { expect, it } from "vitest";
import { HOST_PEER_PACKAGES } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES, formatFindings } from "../../../packages/extensions/check/src/result.mjs";

const config = "cinatra/config.json";
const required = {
  agent: { "cinatra/oas.json": { component_type: "Flow", $referenced_components: { start: { component_type: "StartNode" }, end: { component_type: "EndNode" } } } },
  assistant: { [config]: JSON.parse(FIXES["manifest.agent-assistant-config-invalid"].match(/\{.*\}/)[0]) },
  connector: { [config]: { formatVersion: 1, access: { scope: { default: "user" } } } },
  skill: { "skills/sample/SKILL.md": "# Sample\n" },
};
/** The fields that each agent has in its manifest. */
const AGENT_FIELDS = { packageType: "agent", manifestVersion: 1, sourceTemplateId: "made-up", sourceVersionId: "made-up-1", sourceVersionNumber: 1, riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null };
// A connector or an artifact with a flow definition draws no screen either.
const DRAFTS = ["connector with oas", "artifact with oas"];
function check(name, sections) {
  const kind = name.replace(" with oas", "");
  const settings = kind === "artifact" ? { artifact: { accepts: { dashboard: true } } } : { sdkAbiRange: "^2", ...(kind === "connector" ? { uiSurface: "bundled-react", settingsOwner: "person" } : {}) };
  const agent = ["agent", "assistant"].includes(kind);
  const cinatra = { ...(agent ? AGENT_FIELDS : {}), kind: agent ? "agent" : kind, ...settings };
  const files = {
    "package.json": { name: "@example-org/sample", version: "0.1.0", license: "MIT", cinatra, ...sections },
    "README.md": "# Example\n\n" + "A description of the extension. ".repeat(8) + "\n\n## Capabilities\n\n- Read\n- Write",
    ...required[kind],
    ...(name.endsWith(" with oas") ? { "cinatra/oas.json": {} } : {}),
  };
  return formatFindings(checkExtensionFiles(Object.entries(files).map(([path, value]) =>
    ({ path, bytes: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) }))).findings);
}

// Follows what the message of the copied host package says, and nothing else.
function follow({ message }, name, { dependencies, ...rest }) {
  const found = message.match(/^dependencies names (\S+), .*?\. (?:Move it to "(\w+)"|Remove it)[;.]/);
  expect(found?.[1], message).toBe(name);
  const target = found[2];
  if (!target) return rest;
  expect(target, message).toBe("peerDependencies");
  return { ...rest, [target]: dependencies };
}

for (const kind of ["agent", "assistant", "connector", "artifact", "skill", ...DRAFTS]) {
  for (const name of HOST_PEER_PACKAGES) {
    it(`${kind} follows the message for ${name}`, () => {
      const sections = { dependencies: { [name]: "^2" } };
      const entries = check(kind, sections);
      const rules = ["manifest.sdk-copy-in-package"];
      if (["agent", "assistant"].includes(kind)) rules.push("manifest.agent-top-level-dependencies");
      // An agent with only an assistant also gets the warning that it cannot be installed (cinatra#7704).
      if (kind === "assistant") rules.push("manifest.agent-assistant-without-oas");
      if (name === "@cinatra-ai/mcp-client") rules.push("manifest.first-party-dependency");
      if (name === "@cinatra-ai/sdk-ui" && ["agent", "assistant", "skill", ...DRAFTS].includes(kind))
        rules.push("roles.ui-dependency-in-agent-skill-or-workflow");
      expect(entries.map(entry => entry.rule)).toEqual(rules.sort());
      const copied = entries.find(entry => entry.rule === "manifest.sdk-copy-in-package");
      // Following the message leaves that warning.
      const left = kind === "assistant" ? [["manifest.agent-assistant-without-oas", "warning"]] : [];
      expect(check(kind, follow(copied, name, sections)).map((entry) => [entry.rule, entry.severity])).toEqual(left);
    });
  }
}
