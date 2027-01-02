// What an installation refuses that only the package shows (cinatra#7704), said at a submission.
// Each finding stands for a refusal of an installation, named at its function. Only a run of the
// check calls this module (run-findings.mjs): the check of a repository and the installation read as
// before.
//
// Read: `name` and the `cinatra` block of package.json; of an agent also cinatra/oas.json (for a
// regenerate declaration) and cinatra/project-template.json; and the exports of the start file
// (start-file-exports.mjs). Not read: anything that stands in another package or in an instance.

import { regenerateFlowProblem, requiredArtifactDependencies } from "./agent-declarations.mjs";
import { AGENT_MANIFEST_RULES, declaredServerEntry, dependencyEntryProblems, INSTALLATION_REFUSAL_RULES as RULES, loadTypeScriptParser } from "./conformance-rules.mjs";
import { declaredTablesProblem } from "./declared-tables.mjs";
import { checkTemplateWorkerRefsAgainstDependencies, validateProjectTemplate } from "./project-template.mjs";
import { startFileCanRegister } from "./start-file-exports.mjs";

const OAS = "cinatra/oas.json";
const TEMPLATE = "cinatra/project-template.json";
const TEMPLATE_FINDINGS = 20;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value !== "";
const cut = (text, signs) => (text.length > signs ? `${text.slice(0, signs)}...` : text);
/** A value as a finding quotes it, cut after 80 signs. */
const quoted = (value) => cut(JSON.stringify(value) ?? "nothing", 80);
const found = (rule, file, detail, item) => ({ rule, file, detail, item });
const json = (bytes) => {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return undefined;
  }
};

/** A name of the form that an agent can be installed with (`STRICT_PACKAGE_NAME_RE`, packages/agents/src/package-name-alias.ts). */
const AGENT_NAME = /^@([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)$/;

const nameFindings = (pkg) =>
  typeof pkg.name === "string" && AGENT_NAME.test(pkg.name)
    ? []
    : [found(RULES.agentName, "package.json", `name is ${quoted(pkg.name)}. The name of an agent is @vendor/name in lower case letters, digits and hyphens: an upload refuses another, and an installation from the registry does not run it.`, "name")];

// The fields of an agent that have members of their own: `cinatraAgentPackageMetadataSchema`,
// packages/agents/src/verdaccio/package-contract.ts, which the installation runs.
// src/lib/__tests__/extension-installation-refusals-7704.test.ts holds the two in agreement on what
// they refuse.
const REVIEW_POINTS = ["recommendation", "review", "verification"];
const RESERVED_INPUTS = new Set(["lifecycleRepairRequest", ...Object.getOwnPropertyNames(Object.prototype)]);
const isInput = (value) => typeof value === "string" && value.length <= 128 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) && !RESERVED_INPUTS.has(value);
const listOf = (fits) => (value) => Array.isArray(value) && value.every(fits);
/** An object with no other key than those of `shape`, each of which fits its check; a check gets `undefined` for a key that is not there. */
const exactly = (shape) => (value) => isObject(value) && Object.keys(value).every((key) => Object.hasOwn(shape, key)) && Object.entries(shape).every(([key, fits]) => fits(value[key]));
const optional = (fits) => (value) => value === undefined || fits(value);
const once = (values) => new Set(values).size === values.length;

const consumed = (entry) => isObject(entry) && typeof entry.primitive === "string" && entry.primitive.trim() !== "" && ["required", "optional"].includes(entry.requirement);
const produced = exactly({ extension: isText, objectTypeId: optional((value) => typeof value === "string" && /^@[\w-]+\/[\w-]+:[\w-]+$/.test(value)) });
const regenerated = exactly({ artifactNode: isText, step: isText, noteInput: isInput });

const LIFECYCLE = Object.freeze({
  requestedSkips: { form: 'a list of "recommendation", "review" and "verification"', fits: listOf((value) => REVIEW_POINTS.includes(value)) },
  producedTypes: { form: "a list of texts that are not empty", fits: listOf(isText) },
  repairCapable: { form: "true or false", fits: (value) => typeof value === "boolean" },
  repairFindingsInput: { form: 'an object with "input" alone, the name of one input of the flow', fits: exactly({ input: isInput }) },
  regenerate: {
    form: 'a list of 1 to 16 entries, each with "artifactNode", "step" and "noteInput" alone, each artifactNode once',
    fits: (value) => listOf(regenerated)(value) && value.length >= 1 && value.length <= 16 && once(value.map((entry) => entry.artifactNode)),
  },
});

const FIELDS = Object.freeze({
  consumes: { form: 'a list of entries that each hold "primitive", a text that is not blank, and "requirement", "required" or "optional", each primitive once', fits: (value) => listOf(consumed)(value) && once(value.map((entry) => entry.primitive)) },
  produces: { form: 'a list of entries that each hold "extension", the name of a package, and at most "objectTypeId" of the form @scope/package:name', fits: listOf(produced) },
  // Which provider a text names is not judged: the check would hold a second closed set of provider names.
  executionProvider: { form: "a text that is not empty, or leave it out", fits: isText },
});

const fieldFinding = (field, value, form) => found(AGENT_MANIFEST_RULES.field, "package.json", `cinatra.${field} is ${quoted(value)}. Write ${form}.`, `cinatra.${field}`);

/** Each of these fields that has another form, the members of `lifecycle` one by one. */
function fieldFindings({ lifecycle, ...block }) {
  const wrong = Object.entries(FIELDS)
    .filter(([name, { fits }]) => block[name] !== undefined && !fits(block[name]))
    .map(([name, { form }]) => fieldFinding(name, block[name], form));
  if (lifecycle === undefined) return wrong;
  if (!isObject(lifecycle)) return [...wrong, fieldFinding("lifecycle", lifecycle, `an object with at most ${Object.keys(LIFECYCLE).join(", ")}`)];
  const members = Object.entries(lifecycle).flatMap(([key, value]) => {
    if (!Object.hasOwn(LIFECYCLE, key)) return [found(AGENT_MANIFEST_RULES.field, "package.json", `cinatra.lifecycle names ${quoted(key)}, and it has at most ${Object.keys(LIFECYCLE).join(", ")}.`, `cinatra.lifecycle.${cut(key, 80)}`)];
    return LIFECYCLE[key].fits(value) ? [] : [fieldFinding(`lifecycle.${key}`, value, LIFECYCLE[key].form)];
  });
  return [...wrong, ...members];
}

/** A regenerate declaration of the right form fits the flow (`checkRegenerateDeclaration`, package-contract.ts, which the compile of an installation runs). */
function regenerateFindings({ lifecycle }, files) {
  const entries = isObject(lifecycle) ? lifecycle.regenerate : undefined;
  if (entries === undefined || !LIFECYCLE.regenerate.fits(entries) || !files.has(OAS)) return [];
  const flow = json(files.get(OAS));
  const problem = flow === undefined ? null : regenerateFlowProblem(flow, entries);
  return problem === null ? [] : [found(AGENT_MANIFEST_RULES.field, "package.json", `cinatra.lifecycle.regenerate does not fit the flow in ${OAS}: ${cut(problem, 300)}.`, "cinatra.lifecycle.regenerate")];
}

/** Each produced type has its artifact among the required dependencies (`resolveTypedProducesContract`, package-contract.ts). Whether that package declares the type stands in that package and is not read. */
function producedTypeFindings({ produces, dependencies }) {
  if (produces === undefined || !FIELDS.produces.fits(produces)) return [];
  const required = new Set(requiredArtifactDependencies(dependencies).map((dependency) => dependency.packageName));
  const missing = [...new Set(produces.map((entry) => entry.extension))].filter((extension) => !required.has(extension));
  return missing.map((extension) =>
    found(RULES.producedType, "package.json", `cinatra.produces names ${quoted(extension)}, and no required dependency of the kind artifact in cinatra.dependencies names it. An installation refuses the package: add the dependency with "kind": "artifact" and "requirement": "required".`, `cinatra.produces[${quoted(extension)}]`));
}

/** The dependencies as the installation reads them (`parseManifestDependencyEdges`, packages/extensions/src/manifest-dependencies.ts); null where it refuses them, which rules of their own report. */
function dependencyEdges(pkg) {
  const { dependencies, agentDependencies } = pkg.cinatra;
  if (dependencies !== undefined) return Array.isArray(dependencies) && dependencies.every((entry) => dependencyEntryProblems(entry, pkg.name).length === 0) ? dependencies : null;
  if (agentDependencies === undefined) return [];
  if (!isObject(agentDependencies) || !Object.entries(agentDependencies).every((entry) => entry.every(isText))) return null;
  return Object.entries(agentDependencies).map(([packageName, range]) => ({ packageName, versionConstraint: { kind: "semver-range", range } }));
}

/** The project template of an agent (`enforceProjectTemplateInstallContract`, packages/agents/src/project-template-install-gate.ts). */
function templateFindings(pkg, files) {
  if (!files.has(TEMPLATE)) return [];
  const say = (detail, item) => found(RULES.projectTemplate, TEMPLATE, detail, item);
  const template = json(files.get(TEMPLATE));
  if (template === undefined) return [say(`${TEMPLATE} is not valid JSON. An installation refuses the package.`, "json")];
  const validation = validateProjectTemplate(template);
  const edges = validation.valid ? dependencyEdges(pkg) : null;
  const violations = validation.valid ? (edges === null ? [] : checkTemplateWorkerRefsAgainstDependencies(validation.template, edges)) : validation.violations;
  return violations.slice(0, TEMPLATE_FINDINGS).map(({ code, path, message }) =>
    say(`[${code}] ${cut(path || "(root)", 80)}: ${cut(message, 300)}. An installation refuses the package.`, `${code} ${cut(path, 80)}`.trim()));
}

/** The start file exports `register` (`normalizeServerModule`, packages/sdk-extensions/src/register.ts). */
function registerFindings(pkg, files) {
  const entry = declaredServerEntry(pkg);
  if (!entry?.rel || !files.has(entry.rel) || !/\.m?js$/.test(entry.rel)) return [];
  if (startFileCanRegister(loadTypeScriptParser(), entry.rel, pkg, files)) return [];
  return [found(RULES.startFileRegister, entry.rel, "The start file exports no register function, and an installation refuses the package. Export register(ctx) from the file that cinatra.serverEntry names.", "cinatra.serverEntry")];
}

/** The first reason for which the installation refuses the declared tables (`parseDeclaredTables`, packages/sdk-extensions/src/manifest.ts). */
function tableFindings(pkg) {
  const problem = declaredTablesProblem(pkg.cinatra.declaredTables, pkg.name);
  return problem === null ? [] : [found(RULES.declaredTables, "package.json", `cinatra.declaredTables: ${problem}. An installation refuses the package.`, "cinatra.declaredTables")];
}

const agentFindings = (pkg, files) => [
  ...nameFindings(pkg),
  ...fieldFindings(pkg.cinatra),
  ...regenerateFindings(pkg.cinatra, files),
  ...producedTypeFindings(pkg.cinatra),
  ...templateFindings(pkg, files),
];

/** The findings of these rules for the files of a submitted package (`{ path, bytes }`). A package without a `cinatra` block has none: it is refused for that. */
export function installationRefusalFindings(list) {
  const files = new Map(list.map(({ path, bytes }) => [path, bytes]));
  const pkg = files.has("package.json") ? json(files.get("package.json")) : undefined;
  if (!isObject(pkg) || !isObject(pkg.cinatra)) return [];
  return [...tableFindings(pkg), ...(pkg.cinatra.kind === "agent" ? agentFindings(pkg, files) : []), ...registerFindings(pkg, files)];
}
