// What an installation asks of the manifest of an agent (cinatra#7704). It refuses the package
// for each of these; the function stands at each rule.
//
// Read: `dependencies` of `package.json`, `cinatra.entrypoint`, and the fields of `cinatra` in
// the two lists below. Of `cinatra.executionProvider` only "langgraph" is read. Not read here:
// `produces`, `consumes`, `lifecycle` and the list `cinatra.dependencies`, whose members have
// forms of their own.

import { AGENT_MANIFEST_RULES as RULES } from "./conformance-rules.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value !== "";
/** A value as a finding quotes it, cut after 80 signs. */
const quoted = (value) => {
  const text = JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 80)}...` : text;
};
const oneOf = (...values) => ({ form: values.map((value) => JSON.stringify(value)).join(", ").replace(/, ([^,]*)$/, " or $1"), fits: (value) => values.includes(value) });
const found = (rule, detail, item) => ({ rule, file: "package.json", detail, item });

/** The fields that each agent has. A field that is not there does not fit. */
const REQUIRED = Object.freeze({
  packageType: oneOf("agent"),
  manifestVersion: oneOf(1),
  sourceTemplateId: { form: "a text that is not empty", fits: isText },
  sourceVersionId: { form: "a text that is not empty", fits: isText },
  sourceVersionNumber: { form: "a whole number from 1", fits: (value) => Number.isSafeInteger(value) && value >= 1 },
  riskLevel: oneOf("low", "medium", "high", "critical"),
  hasApprovalGates: oneOf(true, false),
  toolAccess: { form: "a list of texts", fits: (value) => Array.isArray(value) && value.every((item) => typeof item === "string") },
  ownerOrgId: { form: "a text or null", fits: (value) => value === null || typeof value === "string" },
});

/** The fields that an agent can leave out. */
const OPTIONAL = Object.freeze({
  type: oneOf("leaf", "proxy", "orchestrator", "parallel", "supervisor", "iterative", "node", "flow"),
  uiAdapter: oneOf("ag-ui"),
  apiVersion: { form: "a text", fits: (value) => typeof value === "string" },
  connectorDependencies: { form: "a map from names of packages to versions", fits: (value) => isObject(value) && Object.entries(value).every((entry) => entry.every(isText)) },
});

/** The one file that holds the definition of an agent. */
const DEFINITION = "cinatra/oas.json";

/** Each field that is missing or has another form (`parseAgentPackageManifestForInstall`, packages/agents/src/verdaccio/package-contract.ts). */
function fieldFindings(block) {
  const wrong = [
    ...Object.entries(REQUIRED).filter(([name, { fits }]) => !fits(block[name])),
    ...Object.entries(OPTIONAL).filter(([name, { fits }]) => block[name] !== undefined && !fits(block[name])),
  ];
  return wrong.map(([name, { form }]) =>
    found(RULES.field, block[name] === undefined ? `cinatra.${name} is missing. Write ${form}.` : `cinatra.${name} is ${quoted(block[name])}. Write ${form}.`, `cinatra.${name}`));
}

/** An agent has no `dependencies` of its own, not even an empty map (the same function). */
const librariesFindings = (pkg) =>
  "dependencies" in pkg
    ? [found(RULES.libraries, 'an agent has no "dependencies" in package.json: it brings no program that could load a library. The extensions that it needs stand in cinatra.dependencies.')]
    : [];

/** `cinatra.entrypoint` names the definition or is left out (`resolveSuppliedPackageTree`, packages/extension-types/src/index.ts). A value that is no text is not read there. */
function entrypointFindings({ entrypoint }) {
  if (typeof entrypoint !== "string" || ["", "./", DEFINITION, `./${DEFINITION}`].includes(entrypoint)) return [];
  return [found(RULES.entrypoint, `cinatra.entrypoint names ${quoted(entrypoint)}. The definition of an agent is ${DEFINITION} and no other file.`)];
}

/** The definition cannot say the graph that this provider runs (`buildAgentTemplateInstallSeed`, packages/agents/src/build-agent-template-seed.ts). */
const graphFindings = ({ executionProvider }) =>
  executionProvider === "langgraph"
    ? [found(RULES.graph, `cinatra.executionProvider is "langgraph". An agent package holds its flow in ${DEFINITION}, and that file cannot bring a LangGraph graph, so an installation refuses the agent.`)]
    : [];

/** The findings of these rules for a package with a `cinatra` block; of another kind it has none. */
export function agentManifestFindings(pkg) {
  if (pkg.cinatra.kind !== "agent") return [];
  return [...fieldFindings(pkg.cinatra), ...librariesFindings(pkg), ...entrypointFindings(pkg.cinatra), ...graphFindings(pkg.cinatra)];
}
