import { expect, it } from "vitest";
import { HOST_PEER_PACKAGES } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES, formatFindings } from "../../../packages/extensions/check/src/result.mjs";

const config = "cinatra/config.json";
const required = {
  agent: { "cinatra/oas.json": {} },
  assistant: { [config]: JSON.parse(FIXES["manifest.agent-assistant-config-invalid"].match(/\{.*\}/)[0]) },
  connector: { [config]: { formatVersion: 1, access: { scope: { default: "user" } } } },
};
// A connector or an artifact with a flow definition draws no screen either.
const DRAFTS = ["connector with oas", "artifact with oas"];
function check(name, sections, flow = name.endsWith(" with oas")) {
  const kind = name.replace(" with oas", "");
  const settings = kind === "artifact" ? { artifact: { accepts: { dashboard: true } } } : { sdkAbiRange: "^2" };
  const cinatra = { kind: kind === "assistant" ? "agent" : kind, ...settings };
  const files = {
    "package.json": { name: "example", license: "MIT", cinatra, ...sections },
    "README.md": "# Example\n\n" + "A description of the extension. ".repeat(8) + "\n\n## Capabilities\n\n- Read\n- Write",
    ...required[kind],
    ...(flow ? { "cinatra/oas.json": {} } : {}),
  };
  return formatFindings(checkExtensionFiles(Object.entries(files).map(([path, value]) =>
    ({ path, bytes: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) }))).findings);
}

// Each applicable instruction must work independently. A later removal must
// never hide a move to a forbidden peer section.
function apply({ rule, message, fix }, section, name, sections) {
  expect(message).toContain(name);
  if (rule === "manifest.sdk-copy-in-package") {
    const [, source, subject, action, target] = message.match(/^(\w+) names (\S+), .*?\. (Move it to "(\w+)"|Remove it)[;.]/);
    expect([source, subject]).toEqual([section, name]);
    const [, removeFrom, destination] = fix.match(/^Remove the host package from (\w+) and exclude bundled copies\. Use a (peer) declaration only for permitted SDK packages\. Agents, skills, workflows and any package with a cinatra\/oas\.json must omit UI dependencies even as peers\.$/);
    expect(removeFrom).toBe(source);
    const { [removeFrom]: deps, ...rest } = sections;
    if (action === "Remove it") return rest;
    expect(target).toBe(destination + "Dependencies");
    return { ...rest, [target]: deps };
  }
  if (rule === "manifest.first-party-dependency") {
    expect(message).toContain(`package.json depends on ${name}.`);
    const [, fields] = fix.match(/^Remove the package from (.+?)\./);
    expect(fields.split(/, | and /)).toContain(section);
  } else {
    expect(rule).toBe("roles.ui-dependency-in-agent-skill-or-workflow");
    expect(message).toContain(` in ${section}.`);
    expect(message).toContain("depends on no UI package");
    expect(fix).toMatch(/Otherwise use dependency objects and bundle name lists that omit UI packages and their aliases\.$/);
  }
  const result = structuredClone(sections);
  if (Array.isArray(result[section])) result[section] = result[section].filter(item => item !== name);
  else delete result[section][name];
  return result;
}

for (const kind of ["agent", "assistant", "connector", "artifact", "skill", ...DRAFTS]) {
  for (const name of HOST_PEER_PACKAGES) {
    for (const section of ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies", "bundleDependencies", "bundledDependencies"]) {
      it(`${kind} ${section} ${name}`, () => {
        const sections = { [section]: section.startsWith("bundle") ? [name] : { [name]: "^2" } };
        const entries = check(kind, sections);
        const rules = [];
        if (section === "dependencies") rules.push("manifest.sdk-copy-in-package");
        if (name === "@cinatra-ai/mcp-client" && ["dependencies", "peerDependencies", "optionalDependencies"].includes(section))
          rules.push("manifest.first-party-dependency");
        if (name === "@cinatra-ai/sdk-ui" && ["agent", "assistant", "skill", ...DRAFTS].includes(kind))
          rules.push("roles.ui-dependency-in-agent-skill-or-workflow");
        expect(entries.map(entry => entry.rule)).toEqual(rules.sort());
        for (const entry of entries) {
          // The advice for a UI dependency beside a stray definition is to remove the definition.
          if (entry.rule === "roles.ui-dependency-in-agent-skill-or-workflow" && DRAFTS.includes(kind)) {
            expect(entry.fix).toMatch(/^In a connector or artifact, remove the stray cinatra\/oas\.json\./);
            expect(check(kind, sections, false).map(row => row.rule)).not.toContain(entry.rule);
            continue;
          }
          expect(check(kind, apply(entry, section, name, sections))).toEqual([]);
        }
      });
    }
  }
}
